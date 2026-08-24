import { prisma } from "../db.js";
import { pickRandom } from "../tts/voices.js";
import { env } from "../env.js";
import { logger } from "../log/logger.js";
import { withMessage, log } from "../log/context.js";
import { recordEvent } from "../analytics/events.js";
import { bus } from "../realtime/bus.js";
import { normalizeForSpeech } from "./normalize.js";
import { parseVoiceAndText, textFromFragments } from "./parse.js";
import { messagesTotal, bitsTotal } from "../metrics/registry.js";
import { channelLabel, voiceLabel } from "../metrics/labels.js";
import type { RejectionReason } from "../contracts/index.js";

export interface TriggerInput {
  source: "BITS_USE" | "CHEER" | "CHAT_COMMAND" | "DASHBOARD_TEST";
  eventId: string | null;
  requesterUserId: string | null;
  requesterLogin: string | null;
  requesterDisplayName: string | null;
  isAnonymous: boolean;
  isModerator: boolean;
  isBroadcaster: boolean;
  bits: number;
  rawText: string;
}

/** Normalize a raw EventSub payload into a TriggerInput, then ingest it. */
export async function handleEvent(
  channelId: string,
  channelLogin: string,
  subType: string,
  event: Record<string, any>,
): Promise<void> {
  if (subType === "channel.bits.use") {
    // `type` also covers power-ups; without this filter every gigantify-emote
    // spend would trigger an empty TTS.
    if (event.type !== "cheer") {
      logger.debug({ bitsUseType: event.type }, "ignoring non-cheer bits use");
      return;
    }
    const text = textFromFragments(event.message?.fragments, event.message?.text ?? "");
    // channel.bits.use has NO is_anonymous field (unlike channel.cheer), so a
    // missing user id is the only signal — never render "undefined donated".
    const anon = !event.user_id;
    await ingest(channelId, channelLogin, {
      source: "BITS_USE",
      eventId: event.message_id ?? `${event.user_id}:${event.bits}:${Date.now()}`,
      requesterUserId: event.user_id ?? null,
      requesterLogin: event.user_login ?? null,
      requesterDisplayName: event.user_name ?? null,
      isAnonymous: anon,
      isModerator: false,
      isBroadcaster: event.user_id === event.broadcaster_user_id,
      bits: Number(event.bits ?? 0),
      rawText: text,
    });
    return;
  }

  if (subType === "channel.chat.message") {
    const settings = await prisma.channelSettings.findUnique({ where: { channelId } });
    if (!settings?.testCommandEnabled) return;
    const body: string = event.message?.text ?? "";
    const cmd = settings.testCommandName.toLowerCase();
    if (!body.toLowerCase().startsWith(cmd)) return;

    const badges: { set_id: string }[] = event.badges ?? [];
    const roles = new Set(badges.map((b) => b.set_id));
    if (event.chatter_user_id === event.broadcaster_user_id) roles.add("broadcaster");
    const allowed = settings.testCommandRoles.some((r) => roles.has(r));
    if (!allowed) return;

    await ingest(channelId, channelLogin, {
      source: "CHAT_COMMAND",
      eventId: event.message_id ?? null,
      requesterUserId: event.chatter_user_id ?? null,
      requesterLogin: event.chatter_user_login ?? null,
      requesterDisplayName: event.chatter_user_name ?? null,
      isAnonymous: false,
      isModerator: roles.has("moderator"),
      isBroadcaster: roles.has("broadcaster"),
      bits: 0,
      rawText: body.slice(cmd.length).trim(),
    });
  }
}

/**
 * The moderation ladder, cheapest check first. Every rejection is RECORDED with
 * a reason so the dashboard can answer "why didn't my cheer play?".
 */
export async function ingest(
  channelId: string,
  channelLogin: string,
  input: TriggerInput,
): Promise<{ status: string; messageId?: string; reason?: RejectionReason }> {
  const channel = await prisma.channel.findUnique({
    where: { id: channelId },
    include: { settings: true },
  });
  const s = channel?.settings;
  if (!channel || !s) return { status: "no_channel" };

  const ch = channelLabel(channelLogin);
  const bypass = input.isBroadcaster || input.isModerator || input.source === "DASHBOARD_TEST";

  const reject = async (reason: RejectionReason, text: string) => {
    await persist(channelId, input, { status: "REJECTED", text, voiceId: null, reason, ttlSec: s.messageTtlSec });
    messagesTotal.inc({ channel: ch, source: input.source, outcome: "rejected", reason });
    recordEvent({
      type: "message.rejected", channelId, actorId: input.requesterUserId,
      value: input.bits, props: { reason, source: input.source },
    });
    return { status: "rejected", reason };
  };

  if (channel.status === "DISABLED" || channel.status === "REVOKED" || !s.enabled) {
    return reject("channel_disabled", input.rawText);
  }
  if (input.requesterUserId && s.blockedUserIds.includes(input.requesterUserId)) {
    return reject("blocked_user", input.rawText);
  }
  if (input.isAnonymous && !s.allowAnonymous) {
    return reject("blocked_user", input.rawText);
  }
  if (!bypass) {
    // AT_LEAST is a floor; EXACT is a price. Distinct reasons because they are
    // different mistakes to make and the fix differs: "cheer more" versus
    // "cheer this precise amount".
    const meets = s.bitsMode === "EXACT" ? input.bits === s.minBits : input.bits >= s.minBits;
    if (!meets) {
      return reject(s.bitsMode === "EXACT" ? "wrong_bits_amount" : "below_min_bits", input.rawText);
    }
  }

  // Cooldown — an indexed max(createdAt) lookup, no separate table.
  if (!bypass && input.requesterUserId && s.perUserCooldownSec > 0) {
    const last = await prisma.message.findFirst({
      where: { channelId, requesterUserId: input.requesterUserId, status: { not: "REJECTED" } },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true },
    });
    if (last && Date.now() - last.createdAt.getTime() < s.perUserCooldownSec * 1000) {
      return reject("cooldown", input.rawText);
    }
    const queuedByUser = await prisma.message.count({
      where: {
        channelId, requesterUserId: input.requesterUserId,
        status: { in: ["PENDING", "HELD", "GENERATING", "READY"] },
      },
    });
    // The defence against message-splitting: ten individually-clean messages
    // that concatenate into something that isn't.
    if (queuedByUser >= s.maxQueuedPerUser) return reject("too_many_queued", input.rawText);
  }

  const depth = await prisma.message.count({
    where: { channelId, status: { in: ["PENDING", "HELD", "GENERATING", "READY"] } },
  });
  if (depth >= s.maxQueueLength) return reject("queue_full", input.rawText);

  // Normalize BEFORE filtering, and speak the normalized form — otherwise every
  // blocklist is defeated by homoglyphs.
  const norm = normalizeForSpeech(input.rawText, {
    maxChars: s.maxChars,
    stripUrls: s.stripUrls,
    collapseRepeats: s.collapseRepeats,
    blockedWords: s.blockedWords,
  });
  if (norm.rejected) {
    const reason: RejectionReason =
      norm.rejected === "blocked_word" ? "blocked_word" : "empty_after_strip";
    return reject(reason, input.rawText);
  }

  // Hidden voices are excluded here too — naming one in chat must not work.
  const voices = await prisma.voice.findMany({
    where: { available: true, hidden: false },
    select: { id: true, slug: true },
  });
  const parsed = parseVoiceAndText(norm.text, {
    voices,
    aliases: (s.voiceAliases as Record<string, string>) ?? {},
    /**
     * No voice named ⇒ a fresh random voice, per message.
     *
     * This was `s.defaultVoiceId ?? voices[0]?.id`, and since defaultVoiceId is
     * null with no way to set it, every unprefixed cheer fell to `voices[0]` —
     * from a findMany with NO orderBy, so it was whatever Postgres returned
     * first. That is not a default, it is an arbitrary voice that silently
     * changes as the catalogue changes. Random is both honest about what is
     * happening and better on stream.
     *
     * defaultVoiceId is deliberately not consulted here. It remains in use for
     * the worker's voice-not-found fallback, where a stable substitute is what
     * you want.
     */
    fallbackVoiceId: pickRandom(voices)?.id ?? null,
  });
  if (!parsed.voiceId) return reject("voice_unavailable", input.rawText);

  const status = s.requireApproval && !bypass ? "HELD" : "PENDING";
  const msg = await persist(channelId, input, {
    status,
    text: parsed.text,
    voiceId: parsed.voiceId,
    voiceExplicit: parsed.voiceExplicit,
    truncated: norm.truncated,
    ttlSec: s.messageTtlSec,
  });
  if (!msg) return { status: "duplicate" };

  bitsTotal.inc({ channel: ch }, input.bits);
  if (input.bits > 0) {
    // Monotonic counter so the lifetime figure survives message pruning.
    await prisma.channel
      .update({ where: { id: channelId }, data: { lifetimeBits: { increment: input.bits } } })
      .catch(() => undefined);
  }
  messagesTotal.inc({ channel: ch, source: input.source, outcome: "queued", reason: "" });
  recordEvent({
    type: "message.received", channelId, actorId: input.requesterUserId, messageId: msg.id,
    value: input.bits,
    props: { voice: parsed.voiceId, source: input.source, textLen: parsed.text.length, parse: parsed.parseResult },
  });

  withMessage({ messageId: msg.id, channel: channelLogin, voice: voiceLabel(parsed.voiceId) }, () => {
    log().info(
      { bits: input.bits, textLen: parsed.text.length, parse: parsed.parseResult, truncated: norm.truncated, status },
      "cheer accepted",
    );
  });

  bus.broadcast(channelId, { type: "queue-changed" });
  return { status: status.toLowerCase(), messageId: msg.id };
}

async function persist(
  channelId: string,
  input: TriggerInput,
  o: {
    status: string; text: string; voiceId: string | null; reason?: RejectionReason;
    voiceExplicit?: boolean; truncated?: boolean; ttlSec: number;
  },
): Promise<{ id: string } | null> {
  try {
    return await prisma.message.create({
      data: {
        channelId,
        source: input.source as never,
        eventId: input.eventId,
        requesterUserId: input.requesterUserId,
        requesterLogin: input.requesterLogin,
        requesterDisplayName: input.requesterDisplayName,
        isAnonymous: input.isAnonymous,
        isModerator: input.isModerator,
        isBroadcaster: input.isBroadcaster,
        bits: input.bits,
        rawText: input.rawText.slice(0, 2000),
        text: o.text,
        voiceId: o.voiceId,
        voiceExplicit: o.voiceExplicit ?? false,
        truncated: o.truncated ?? false,
        status: o.status as never,
        rejectionReason: o.reason ?? null,
        expiresAt: new Date(Date.now() + o.ttlSec * 1000),
      },
      select: { id: true },
    });
  } catch (err: any) {
    // Unique (channelId, eventId) — a redelivered event, already handled.
    if (err?.code === "P2002") return null;
    throw err;
  }
}

void env;
