import { prisma } from "../db.js";
import { env } from "../env.js";
import { logger } from "../log/logger.js";
import { recordEvent } from "../analytics/events.js";
import { evictAudio } from "./store.js";
import { bus } from "../realtime/bus.js";

/** Generation lease: longer than plomtts's own 300s upstream timeout. */
const GEN_LEASE_MS = 6 * 60_000;

/**
 * Recovery + expiry sweep.
 *
 * Every state transition in this service is a guarded
 * `UPDATE ... WHERE status = <expected>`, so a crash can only ever leave a row
 * stuck in GENERATING or PLAYING. This is what unsticks them.
 */
export async function reap(): Promise<void> {
  const now = new Date();

  // 1) Generation lease expired (worker crashed mid-generation).
  const staleGen = await prisma.message.findMany({
    where: { status: "GENERATING", lockedAt: { lt: new Date(Date.now() - GEN_LEASE_MS) } },
    select: { id: true, attempts: true },
  });
  for (const m of staleGen) {
    await prisma.message.updateMany({
      where: { id: m.id, status: "GENERATING" },
      data:
        m.attempts >= env.TTS_MAX_ATTEMPTS
          ? { status: "FAILED", error: "generation lease expired", lockedBy: null, lockedAt: null }
          : { status: "PENDING", lockedBy: null, lockedAt: null },
    });
  }

  // 2) Playback lease expired (the OBS source died mid-clip).
  //    If ≥90% played, call it done — replaying audio the audience already
  //    heard is worse than dropping the tail of one message.
  const stalePlay = await prisma.message.findMany({
    where: { status: "PLAYING", leaseExpiresAt: { lt: now } },
    select: { id: true, playedMs: true, durationSec: true, playAttempts: true, channelId: true },
  });
  for (const m of stalePlay) {
    const total = (m.durationSec ?? 0) * 1000;
    const nearlyDone = total > 0 && m.playedMs >= total * 0.9;
    await prisma.message.updateMany({
      where: { id: m.id, status: "PLAYING" },
      data: nearlyDone
        ? { status: "PLAYED", finishedAt: now, leaseOwner: null, leaseExpiresAt: null }
        : m.playAttempts >= env.TTS_MAX_ATTEMPTS
          ? { status: "FAILED", error: "playback failed repeatedly", leaseOwner: null, leaseExpiresAt: null }
          : { status: "READY", leaseOwner: null, leaseExpiresAt: null },
    });
    if (!nearlyDone) bus.broadcast(m.channelId, { type: "wake", reason: "ready" });
  }

  // 3) Anything past its TTL. A cheer read five minutes late is confusing on
  //    stream — better to surface it as unspoken text than to play it stale.
  const expired = await prisma.message.updateMany({
    where: {
      status: { in: ["PENDING", "HELD", "READY", "GENERATING"] },
      expiresAt: { lt: now },
    },
    data: { status: "EXPIRED", finishedAt: now, leaseOwner: null, leaseExpiresAt: null },
  });

  // 4) Stale playback floors.
  await prisma.channelPlayer.deleteMany({ where: { expiresAt: { lt: now } } });

  if (staleGen.length || stalePlay.length || expired.count) {
    logger.info(
      { requeuedGenerating: staleGen.length, reclaimedPlaying: stalePlay.length, expired: expired.count },
      "reaper swept",
    );
  }
}

/** Retention + disk. Cheap enough to run hourly. */
export async function housekeep(): Promise<void> {
  const msgCutoff = new Date(Date.now() - env.RETENTION_MESSAGES_DAYS * 86_400_000);
  // Redact viewer PII but keep the row: aggregates and "why didn't my cheer
  // play" history survive, the personal data does not.
  const redacted = await prisma.message.updateMany({
    where: { createdAt: { lt: msgCutoff }, redactedAt: null },
    data: {
      rawText: "",
      text: "",
      requesterLogin: null,
      requesterDisplayName: null,
      redactedAt: new Date(),
    },
  });

  const evCutoff = new Date(Date.now() - env.RETENTION_EVENTLOG_DAYS * 86_400_000);
  const events = await prisma.eventLog.deleteMany({ where: { occurredAt: { lt: evCutoff } } });

  await prisma.session.deleteMany({ where: { expiresAt: { lt: new Date() } } });
  await prisma.oAuthState.deleteMany({ where: { expiresAt: { lt: new Date() } } });

  const { freedBytes, removed } = await evictAudio();

  if (redacted.count || events.count || removed) {
    logger.info({ redacted: redacted.count, eventsPurged: events.count, audioRemoved: removed, freedBytes }, "housekeeping");
    recordEvent({ type: "audio.pruned", value: freedBytes, props: { files: removed, reason: "ttl" } });
  }
}
