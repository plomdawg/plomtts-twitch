import { prisma } from "../db.js";
import { env } from "../env.js";
import { logger } from "../log/logger.js";
import { recordEvent } from "../analytics/events.js";
import { evictAudio } from "./store.js";
import { bus } from "../realtime/bus.js";

/** Generation lease: longer than plomtts's own 300s upstream timeout. */
const GEN_LEASE_MS = 6 * 60_000;

/**
 * Boot-time recovery: at boot, EVERY GENERATING row is orphaned by definition.
 *
 * `reap()` below only requeues a generation lease older than GEN_LEASE_MS, and
 * that is correct for a running process — a live worker legitimately holds a
 * row for up to plomtts's own 300s timeout, so a tighter sweep would yank a
 * message out from under an in-flight generation. At boot it is wrong in the
 * one case that matters: `runWorker` takes a Postgres advisory lock, so at most
 * one worker can exist, and it has not started yet. Any GENERATING row belongs
 * to a dead process however recent its lease looks.
 *
 * Without this a `make restart` mid-generation left the row GENERATING with a
 * dead pid in lockedBy, and step 3 below reached it first — messageTtlSec
 * defaults to 600s, shorter than the 6-minute lease — so the cheer went
 * straight to EXPIRED and was never spoken. Note shutdown does not await the
 * in-flight generation, so this is the ORDINARY deploy path, not a crash path.
 *
 * The interrupted attempt is refunded. `attempts` exists to stop retrying a
 * message that keeps producing bad audio; a deploy is no evidence of that, and
 * against TTS_MAX_ATTEMPTS of 3 an unrefunded restart silently costs a third of
 * the budget. claimNext() always increments, so the value is >= 1 here.
 */
export async function recoverOrphans(): Promise<void> {
  const orphaned = await prisma.message.updateMany({
    where: { status: "GENERATING" },
    data: {
      status: "PENDING",
      lockedBy: null,
      lockedAt: null,
      generationStartedAt: null,
      attempts: { decrement: 1 },
    },
  });
  if (orphaned.count) {
    logger.warn({ requeued: orphaned.count }, "boot: requeued messages orphaned mid-generation");
  }
}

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

  // 2) A message stuck in PLAYING because the process died mid-clip.
  //     With broadcast playback there is no lease to expire — the server's own
  //     clock is authoritative — so the only stuck case is a restart, and the
  //     budget is simply "well past when it should have finished".
  const stuck = await prisma.message.findMany({
    where: { status: "PLAYING" },
    select: { id: true, playStartedAt: true, durationSec: true, channelId: true },
  });
  for (const m of stuck) {
    const started = m.playStartedAt?.getTime() ?? 0;
    const budget = (m.durationSec ?? 12) * 1000 + 30_000;
    if (Date.now() - started < budget) continue;
    await prisma.message.updateMany({
      where: { id: m.id, status: "PLAYING" },
      data: { status: "PLAYED", finishedAt: now },
    });
    bus.broadcast(m.channelId, { type: "queue-changed" });
  }

  // 3) Anything past its TTL. A cheer read five minutes late is confusing on
  //    stream — better to surface it as unspoken text than to play it stale.
  const expired = await prisma.message.updateMany({
    where: {
      status: { in: ["PENDING", "HELD", "READY", "GENERATING"] },
      expiresAt: { lt: now },
    },
    data: { status: "EXPIRED", finishedAt: now },
  });

  if (staleGen.length || stuck.length || expired.count) {
    logger.info(
      { requeuedGenerating: staleGen.length, reclaimedPlaying: stuck.length, expired: expired.count },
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
