import { prisma } from "../db.js";
import { logger } from "../log/logger.js";
import { bus } from "../realtime/bus.js";
import { recordEvent } from "../analytics/events.js";
import { widgetPresence } from "../routes/widget.js";
import { env } from "../env.js";
import { queueWait, widgetPlayback } from "../metrics/registry.js";
import { channelLabel } from "../metrics/labels.js";
import type { WidgetItem } from "../contracts/index.js";

/**
 * Server-driven broadcast playback.
 *
 * Every connected widget plays every message. There is no claim, no lease and
 * no per-channel "floor" to win — the SERVER decides what is playing and pushes
 * it to everyone, so a second monitor or a preview tab is a feature rather than
 * a conflict, and no browser can silently consume a message the stream never
 * heard.
 *
 * The clock lives here because no client owns playback: the widget renders and
 * plays what it is told, and reports nothing back.
 */

const TICK_MS = 500;
/** Grace beyond the clip so a slow fetch or a decode hiccup is not cut off. */
const PLAY_GRACE_MS = 1_500;
/** A clip with no measured duration still has to end sometime. */
const FALLBACK_PLAY_MS = 12_000;

let timer: NodeJS.Timeout | null = null;
/**
 * setInterval does not wait for an async body, so two ticks could overlap on a
 * slow database — and the guarded claim below does NOT save us, because the two
 * ticks race on DIFFERENT rows. Interleaving: tick A reads "nothing playing",
 * finds READY row 1 and claims it; tick B reads "nothing playing" before A's
 * update commits, but runs its READY lookup after it, so it finds row 2 and
 * claims that. Two PLAYING rows, two `play` events, two overlapping clips out
 * of one OBS source — the double audio the deleted ChannelPlayer lease existed
 * to prevent. advance() then picks one of the two arbitrarily (findFirst, no
 * orderBy) and the other waits for the reaper.
 */
let ticking = false;

export function startPlayer(): void {
  if (timer) return;
  timer = setInterval(() => {
    if (ticking) return; // a tick already in flight; skip rather than overlap
    ticking = true;
    void tick()
      .catch((err) => logger.error({ err }, "player tick failed"))
      .finally(() => {
        ticking = false;
      });
  }, TICK_MS);
  timer.unref();
  logger.info("broadcast player started");
}

export function stopPlayer(): void {
  if (timer) clearInterval(timer);
  timer = null;
  // Reset, or stopping mid-tick would leave the guard latched and a later
  // startPlayer() in the same process would never advance the queue again.
  ticking = false;
}

async function tick(): Promise<void> {
  const channels = await prisma.channel.findMany({
    where: { status: { in: ["ACTIVE", "PENDING"] } },
    select: { id: true, login: true, settings: { select: { enabled: true, queueEnabled: true, interItemGapMs: true } } },
  });

  for (const ch of channels) {
    const s = ch.settings;
    if (!s?.enabled || !s.queueEnabled) continue;
    await advance(ch.id, ch.login, s.interItemGapMs);
  }
}

async function advance(channelId: string, login: string, gapMs: number): Promise<void> {
  const playing = await prisma.message.findFirst({
    where: { channelId, status: "PLAYING" },
    select: { id: true, playStartedAt: true, durationSec: true, bits: true, voiceId: true, createdAt: true },
  });

  if (playing) {
    const started = playing.playStartedAt?.getTime() ?? Date.now();
    const budget = playing.durationSec
      ? playing.durationSec * 1000 + PLAY_GRACE_MS
      : FALLBACK_PLAY_MS;
    if (Date.now() - started < budget + gapMs) return; // still on air

    await prisma.message.updateMany({
      where: { id: playing.id, status: "PLAYING" },
      data: { status: "PLAYED", finishedAt: new Date() },
    });
    widgetPlayback.inc({ channel: channelLabel(login), outcome: "ended" });
    recordEvent({
      type: "message.played",
      channelId,
      messageId: playing.id,
      value: playing.durationSec ?? 0,
      props: { voice: playing.voiceId ?? undefined },
    });
    // Tell every widget to clear. Audio items self-clear on `ended`, but a
    // text-only card has no audio event at all and would otherwise stay on
    // screen until the next message — possibly hours.
    bus.broadcast(channelId, { type: "stop", itemId: playing.id });
    bus.broadcast(channelId, { type: "queue-changed" });
    return; // next tick starts the following message
  }

  // Nothing playing. Only advance if somebody is actually listening — otherwise
  // a paid message would be marked played into an empty room. The dashboard
  // surfaces this as "no OBS widget connected".
  if (!widgetPresence(channelId, env.WIDGET_STALE_MS).connected) return;

  const next = await prisma.message.findFirst({
    where: { channelId, status: "READY", expiresAt: { gt: new Date() } },
    orderBy: [{ priority: "desc" }, { seq: "asc" }],
  });
  if (!next) return;

  const claimed = await prisma.message.updateMany({
    // Guarded: the tick could overlap itself on a slow database.
    where: { id: next.id, status: "READY" },
    data: { status: "PLAYING", playStartedAt: new Date() },
  });
  if (claimed.count === 0) return;

  const playable = Boolean(next.audioId && next.mediaKey);

  const voice = next.voiceId
    ? await prisma.voice.findUnique({ where: { id: next.voiceId }, select: { name: true } })
    : null;

  const item: WidgetItem = {
    id: next.id,
    // Display name only — never the viewer id, login, or bits amount.
    author: next.isAnonymous ? null : next.requesterDisplayName,
    isAnonymous: next.isAnonymous,
    text: next.text,
    voiceId: next.voiceId,
    voiceName: voice?.name ?? null,
    avatarUrl: next.voiceId ? `/api/voices/${encodeURIComponent(next.voiceId)}/avatar` : null,
    durationSec: next.durationSec,
    // Both derived from the SAME condition. Deriving audioUrl from mediaKey and
    // textOnly from audioId meant a row with one but not the other produced an
    // item with neither, which the widget then had to guess about.
    ...(playable ? { audioUrl: `/api/widget/audio/${next.mediaKey}.mp3` } : { textOnly: true }),
  };

  queueWait.observe({ channel: channelLabel(login) }, (Date.now() - next.createdAt.getTime()) / 1000);
  widgetPlayback.inc({ channel: channelLabel(login), outcome: "started" });
  bus.broadcast(channelId, { type: "play", item });
  bus.broadcast(channelId, { type: "queue-changed" });
  logger.info({ messageId: next.id, channel: login, durationSec: next.durationSec }, "now playing");
}

/** Stop whatever is on air immediately (dashboard skip). */
export async function skipCurrent(channelId: string, messageId?: string): Promise<number> {
  const n = await prisma.message.updateMany({
    where: {
      channelId,
      status: { in: ["PLAYING", "READY", "PENDING", "HELD", "GENERATING"] },
      ...(messageId ? { id: messageId } : { status: "PLAYING" }),
    },
    data: { status: "SKIPPED", finishedAt: new Date() },
  });
  bus.broadcast(channelId, { type: "stop", itemId: messageId });
  bus.broadcast(channelId, { type: "queue-changed" });
  return n.count;
}
