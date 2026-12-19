import { prisma } from "../db.js";
import { env } from "../env.js";
import { logger } from "../log/logger.js";
import { withMessage, log } from "../log/context.js";
import { gate, sleep } from "./gate.js";
import { generate, probeBackend, VoiceNotFound, BadRequest } from "./client.js";
import { newAssetId, stageAudio, commitStaged, discardStaged, newMediaKey } from "./store.js";
import { judge, expectedMaxSeconds } from "./duration.js";
import { forTts } from "./prompt.js";
import { recordEvent } from "../analytics/events.js";
import { voiceLabel, channelLabel } from "../metrics/labels.js";
import {
  ttsDuration, ttsRequests, ttsLastSuccess, ttsConsecutiveFailures,
  backendReady, messagesTotal,
} from "../metrics/registry.js";
import { bus } from "../realtime/bus.js";

const WORKER_LOCK = 0x70746f74n; // arbitrary constant
let consecutiveFailures = 0;
let stopping = false;

export function stopWorker(): void {
  stopping = true;
}

/**
 * The TTS worker. One per process, and only one process may run it.
 *
 * plomtts is single-concurrency and blocks its own event loop, AND it is shared
 * with Home Assistant's voice assistant and the Discord voicebot. Concurrency 1
 * alone does not protect them — it just means we hold the only slot 100% of the
 * time. The politeness gap after every generation is the actual control.
 */
export async function runWorker(): Promise<void> {
  // The politeness gate is in-process, so a second instance would silently
  // double the pressure on the shared GPU. Refuse to run rather than misbehave.
  const [lock] = await prisma.$queryRaw<{ ok: boolean }[]>`
    SELECT pg_try_advisory_lock(${WORKER_LOCK}) AS ok`;
  if (!lock?.ok) {
    logger.warn("worker advisory lock held elsewhere — not starting the TTS worker");
    return;
  }
  logger.info("tts worker started");

  while (!stopping) {
    let claimed;
    try {
      claimed = await claimNext();
    } catch (err) {
      logger.error({ err }, "claim failed");
      await sleep(2_000);
      continue;
    }
    if (!claimed) {
      await sleep(500);
      continue;
    }

    await withMessage(
      { messageId: claimed.id, channel: claimed.channelLogin, voice: claimed.voiceId ?? undefined },
      () => processOne(claimed!),
    );
  }

  await prisma.$queryRaw`SELECT pg_advisory_unlock(${WORKER_LOCK})`;
  logger.info("tts worker stopped");
}

interface Claimed {
  id: string;
  channelId: string;
  channelLogin: string;
  text: string;
  voiceId: string | null;
  attempts: number;
}

/**
 * Claim the oldest PENDING message, but only if the play head isn't already
 * well supplied. Prefetch depth keeps a 25-deep queue from becoming 25
 * back-to-back GPU jobs with no gap for anyone else.
 */
async function claimNext(): Promise<Claimed | null> {
  const rows = await prisma.$queryRaw<Claimed[]>`
    UPDATE "Message" m
       SET status = 'GENERATING',
           "lockedBy" = ${process.pid}::text,
           "lockedAt" = now(),
           "generationStartedAt" = now(),
           attempts = m.attempts + 1
     WHERE m.id = (
       SELECT q.id FROM "Message" q
        WHERE q.status = 'PENDING'
          AND (q."notBefore" IS NULL OR q."notBefore" <= now())
          AND q."expiresAt" > now()
          AND (
            SELECT count(*) FROM "Message" r
             WHERE r."channelId" = q."channelId" AND r.status = 'READY'
          ) < ${env.TTS_PREFETCH_DEPTH}
        ORDER BY q.priority DESC, q.seq ASC
        LIMIT 1
        FOR UPDATE SKIP LOCKED
     )
    RETURNING m.id, m."channelId", '' AS "channelLogin", m.text, m."voiceId", m.attempts`;

  const row = rows[0];
  if (!row) return null;
  const ch = await prisma.channel.findUnique({
    where: { id: row.channelId },
    select: { login: true },
  });
  return { ...row, channelLogin: ch?.login ?? "unknown" };
}

async function processOne(msg: Claimed): Promise<void> {
  const voiceId = msg.voiceId;
  if (!voiceId) {
    await fail(msg, "no_voice", "no voice resolved");
    return;
  }

  // No caching, by design: every delivery is a fresh take. See newAssetId().
  const hash = newAssetId(msg.id);

  // Park rather than fail while the GPU is cold. A naive retry here would stack
  // three invisible 5-minute jobs behind each other.
  if (!(await probeBackend(2_000))) {
    backendReady.set(0);
    bus.broadcast(msg.channelId, { type: "backend", state: "warming" });
    log().warn("tts backend cold — parking message");
    await requeue(msg, 30_000);
    return;
  }
  backendReady.set(1);

  const settings = await prisma.channelSettings.findUnique({ where: { channelId: msg.channelId } });
  const hardCap = settings?.maxTtsSeconds ?? 60;

  const startedAt = Date.now();
  try {
    // gate.run() is a TOP-LEVEL entry — do not nest another gate call inside it
    // (see gate.ts; nesting self-deadlocks). Coalescing is gone with the cache:
    // two viewers cheering the same text now get two distinct takes.
    // Terminal punctuation is what stops the model running on (see prompt.ts).
    // Only the PROMPT is padded — msg.text stays exactly what the viewer typed,
    // so the overlay shows their words, not ours.
    const prompt = forTts(msg.text);
    const audio = await gate.run(() => generate(prompt, voiceId));
    const elapsedMs = Date.now() - startedAt;

    /**
     * Validate BEFORE storing.
     *
     * The plomtts TTS backend runs on with short prompts and emits a long clip that echoes the
     * reference speaker. Storing first would cache that garbage under the
     * content hash, so every future cheer of the same text — and every replay —
     * would serve it forever without ever calling the model again. That is
     * exactly how "it plays the source mp3" became reproducible.
     */
    // Render + measure first; publish only if it is sane.
    const staged = await stageAudio(audio.bytes);
    const verdict = judge(staged.durationSec, msg.text, hardCap);
    if (verdict.tooLong || verdict.degenerate) {
      ttsDuration.observe({ voice: voiceLabel(voiceId), result: "error" }, elapsedMs / 1000);
      ttsRequests.inc({
        voice: voiceLabel(voiceId),
        result: "error",
        reason: verdict.tooLong ? "too_long" : "degenerate",
      });
      gate.observe(elapsedMs);
      await discardStaged(staged);
      log().warn(
        {
          seconds: Number(verdict.seconds.toFixed(2)),
          expectedMax: Number(expectedMaxSeconds(msg.text).toFixed(1)),
          hardCap,
          textLen: msg.text.length,
          attempt: msg.attempts,
        },
        verdict.tooLong ? "tts output exceeds the hard cap — discarding" : "tts run-on detected — discarding",
      );

      if (!verdict.tooLong && msg.attempts < env.TTS_MAX_ATTEMPTS) {
        // Generation is stochastic (plomtts seeds randomly when seed=0), so a
        // plain retry usually produces a sane clip. Short delay, not the full
        // backoff — nothing is wrong with the backend.
        await requeue(msg, 2_000);
        return;
      }
      await fail(msg, verdict.tooLong ? "too_long" : "degenerate_output",
        `generated ${verdict.seconds.toFixed(1)}s for ${msg.text.length} chars`);
      return;
    }

    ttsDuration.observe({ voice: voiceLabel(voiceId), result: "ok" }, elapsedMs / 1000);
    ttsRequests.inc({ voice: voiceLabel(voiceId), result: "ok", reason: "" });
    ttsLastSuccess.setToCurrentTime();
    consecutiveFailures = 0;
    ttsConsecutiveFailures.set(0);

    const stored = await commitStaged(hash, voiceId, staged);
    await markReady(msg, hash, stored.durationSec);

    log().info(
      { hash, elapsedMs, audioSeconds: stored.durationSec, bytes: stored.bytes },
      "tts generated",
    );
    recordEvent({
      type: "message.generated",
      channelId: msg.channelId,
      messageId: msg.id,
      value: elapsedMs / 1000,
      props: { voice: voiceId, source: "plomtts", audioSeconds: stored.durationSec, bytes: stored.bytes },
    });
    gate.observe(elapsedMs);
  } catch (err) {
    await handleFailure(msg, voiceId, err, Date.now() - startedAt);
  } finally {
    // The politeness gap. This is what leaves room for an HA "turn off the
    // lights" between two cheers.
    await sleep(gate.currentGapMs);
  }
}

async function handleFailure(
  msg: Claimed,
  voiceId: string,
  err: unknown,
  elapsedMs: number,
): Promise<void> {
  consecutiveFailures++;
  ttsConsecutiveFailures.set(consecutiveFailures);
  gate.observe(elapsedMs);

  const isTimeout = err instanceof Error && /timed?\s*out|abort/i.test(err.message);

  if (err instanceof VoiceNotFound) {
    // Non-retryable for this voice, but the message is paid — retry once on the
    // channel default before giving up.
    ttsRequests.inc({ voice: voiceLabel(voiceId), result: "error", reason: "voice_not_found" });
    await prisma.voice.update({ where: { id: voiceId }, data: { available: false } }).catch(() => undefined);
    const settings = await prisma.channelSettings.findUnique({ where: { channelId: msg.channelId } });
    if (settings?.defaultVoiceId && settings.defaultVoiceId !== voiceId) {
      log().warn({ voiceId, fallback: settings.defaultVoiceId }, "voice missing — retrying with default");
      // Guarded like every other transition here: an unguarded update would
      // un-skip a message a moderator had just killed, or resurrect one the
      // reaper had already expired, while we were awaiting the voice lookup.
      const moved = await prisma.message.updateMany({
        where: { id: msg.id, status: "GENERATING" },
        data: { status: "PENDING", voiceId: settings.defaultVoiceId, lockedBy: null, lockedAt: null },
      });
      if (moved.count === 0) log().info("voice fallback skipped — message already moved on");
      return;
    }
    await fail(msg, "voice_not_found", err.message);
    return;
  }

  if (err instanceof BadRequest) {
    // Our bug — we clamp before sending, so a 400 means the clamp is wrong.
    ttsRequests.inc({ voice: voiceLabel(voiceId), result: "error", reason: "bad_request" });
    await fail(msg, "bad_request", String(err.message));
    return;
  }

  ttsDuration.observe({ voice: voiceLabel(voiceId), result: "error" }, elapsedMs / 1000);
  ttsRequests.inc({
    voice: voiceLabel(voiceId),
    result: isTimeout ? "timeout" : "error",
    reason: isTimeout ? "timeout" : "upstream",
  });

  if (msg.attempts >= env.TTS_MAX_ATTEMPTS) {
    await fail(msg, isTimeout ? "timeout" : "upstream_error", String((err as Error)?.message ?? err));
    return;
  }

  // A timeout freed OUR socket but did NOT cancel plomtts's GPU job — it is
  // still running and still blocking. Back off hard rather than immediately
  // queueing another one behind the invisible job.
  const delayMs = isTimeout ? 90_000 : Math.min(120_000, 5_000 * 2 ** (msg.attempts - 1));
  log().warn({ err, attempts: msg.attempts, delayMs, isTimeout }, "tts failed — requeueing");
  await requeue(msg, delayMs);
}

async function markReady(msg: Claimed, hash: string, durationSec: number): Promise<void> {
  await prisma.message.updateMany({
    where: { id: msg.id, status: "GENERATING" },
    data: {
      status: "READY",
      audioId: hash,
      durationSec,
      mediaKey: newMediaKey(),
      readyAt: new Date(),
      lockedBy: null,
      lockedAt: null,
      error: null,
    },
  });
  bus.broadcast(msg.channelId, { type: "wake", reason: "ready" });
  bus.broadcast(msg.channelId, { type: "queue-changed" });
}

async function requeue(msg: Claimed, delayMs: number): Promise<void> {
  await prisma.message.updateMany({
    where: { id: msg.id, status: "GENERATING" },
    data: {
      status: "PENDING",
      notBefore: new Date(Date.now() + delayMs),
      lockedBy: null,
      lockedAt: null,
    },
  });
}

async function fail(msg: Claimed, reason: string, error: string): Promise<void> {
  await prisma.message.updateMany({
    where: { id: msg.id, status: "GENERATING" },
    data: { status: "FAILED", error: error.slice(0, 500), lockedBy: null, lockedAt: null },
  });
  messagesTotal.inc({
    channel: channelLabel(msg.channelLogin),
    source: "",
    outcome: "failed",
    reason,
  });
  recordEvent({
    type: "message.generation_failed",
    channelId: msg.channelId,
    messageId: msg.id,
    value: msg.attempts,
    props: { voice: msg.voiceId ?? undefined, reason },
  });
  log().error({ reason, error }, "tts permanently failed");
  // Still surface it: the viewer paid, so the overlay shows the text even
  // though we could not synthesize it.
  bus.broadcast(msg.channelId, { type: "queue-changed" });
}
