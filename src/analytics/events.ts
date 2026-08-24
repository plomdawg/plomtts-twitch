import { prisma } from "../db.js";
import { logger } from "../log/logger.js";
import { env } from "../env.js";

/**
 * Closed vocabulary. Adding a member is intentional friction — this is the
 * durable record that answers "how did June compare to March", long after the
 * Message rows have been redacted.
 */
export type EventType =
  | "message.received"
  | "message.rejected"
  | "message.generated"
  | "message.generation_failed"
  | "message.played"
  | "message.skipped"
  | "message.expired"
  | "stream.online"
  | "stream.offline"
  | "channel.enabled"
  | "channel.disabled"
  | "channel.settings_changed"
  | "channel.installed"
  | "widget.connected"
  | "widget.disconnected"
  | "widget.playback_error"
  | "dashboard.login"
  | "dashboard.action"
  | "eventsub.revoked"
  | "eventsub.reconnected"
  | "tts.unavailable"
  | "tts.recovered"
  | "audio.pruned"
  | "system.alert_fired"
  | "system.boot";

/**
 * Bounded, non-identifying keys only. Before adding one, ask whether it could
 * ever contain something a viewer typed.
 */
export interface EventProps {
  voice?: string;
  source?: string;
  reason?: string;
  outcome?: string;
  action?: string;
  /** Bounded enum-ish setting value, e.g. a BitsMode. Never free text. */
  mode?: string;
  by?: string;
  parse?: string;
  subType?: string;
  via?: string;
  textLen?: number;
  audioSeconds?: number;
  bytes?: number;
  files?: number;
  queueWaitSeconds?: number;
  consecutiveFailures?: number;
  fields?: string[];
}

export interface RecordArgs {
  type: EventType;
  channelId?: string | null;
  /** Twitch NUMERIC user id only. Passing a login here is a privacy bug. */
  actorId?: string | null;
  messageId?: string | null;
  value?: number | null;
  props?: EventProps;
  occurredAt?: Date;
}

const MAX_BUFFER = 500;
const FLUSH_MS = 1_000;
const buffer: RecordArgs[] = [];
let timer: NodeJS.Timeout | null = null;

/**
 * Fire-and-forget. Deliberately not awaited and deliberately never throws:
 * analytics must never be able to fail a cheer. A dropped event is a reporting
 * gap; a thrown event is a viewer who paid 100 bits and heard nothing.
 *
 * Buffered so a bit-bomb does one multi-row INSERT instead of hundreds of
 * round-trips on the same pool the TTS worker needs.
 */
export function recordEvent(args: RecordArgs): void {
  buffer.push({ occurredAt: new Date(), ...args });
  // Bounded: if the DB is down, drop the OLDEST rather than grow until OOM.
  // Losing analytics beats losing the service.
  if (buffer.length > MAX_BUFFER) buffer.splice(0, buffer.length - MAX_BUFFER);
  if (!timer) timer = setTimeout(() => void flushEvents(), FLUSH_MS).unref();
}

export async function flushEvents(): Promise<void> {
  timer = null;
  if (buffer.length === 0) return;
  const batch = buffer.splice(0, buffer.length);
  try {
    await prisma.eventLog.createMany({
      data: batch.map((e) => ({
        occurredAt: e.occurredAt!,
        type: e.type,
        channelId: e.channelId ?? null,
        actorId: e.actorId ?? null,
        messageId: e.messageId ?? null,
        value: e.value ?? null,
        props: (e.props ?? {}) as object,
        release: env.GIT_COMMIT,
      })),
    });
  } catch (err) {
    // Log and move on. Do NOT re-queue: a persistently failing DB would retry
    // forever and bury the real outage under a flood of warnings.
    logger.warn({ err, dropped: batch.length }, "event flush failed");
  }
}

/**
 * Call from the SIGTERM handler BEFORE closing the Prisma pool, or the last
 * second of events — including the shutdown itself — is silently lost.
 */
export async function shutdownEvents(): Promise<void> {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  await flushEvents();
}
