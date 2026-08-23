/**
 * FROZEN CONTRACT — the shared shapes every workstream codes against.
 *
 * This file exists so parallel agents cannot invent three incompatible queue
 * item shapes. Changing anything here is a cross-cutting decision, not a local
 * edit. The dashboard SPA and the OBS widget both import from here.
 */

export const PROTOCOL_VERSION = 1;

// ── message lifecycle ──────────────────────────────────────────────────────

export type MessageStatus =
  | "PENDING"
  | "HELD"
  | "REJECTED"
  | "GENERATING"
  | "READY"
  | "PLAYING"
  | "PLAYED"
  | "SKIPPED"
  | "FAILED"
  | "EXPIRED";

/**
 * Legal transitions. Every state change is a conditional
 * `UPDATE ... WHERE status = <expected>`; a caller that loses the race gets
 * zero rows back and moves on. Enforced by assertTransition() in tests.
 */
export const TRANSITIONS: Record<MessageStatus, readonly MessageStatus[]> = {
  PENDING: ["GENERATING", "SKIPPED", "EXPIRED", "REJECTED"],
  HELD: ["PENDING", "SKIPPED", "EXPIRED"],
  REJECTED: [],
  GENERATING: ["READY", "FAILED", "PENDING", "SKIPPED", "EXPIRED"],
  READY: ["PLAYING", "SKIPPED", "EXPIRED", "PENDING"],
  PLAYING: ["PLAYED", "SKIPPED", "READY", "FAILED"],
  PLAYED: [],
  SKIPPED: [],
  FAILED: [],
  EXPIRED: [],
} as const;

export const isTerminal = (s: MessageStatus): boolean => TRANSITIONS[s].length === 0;
export const canTransition = (from: MessageStatus, to: MessageStatus): boolean =>
  TRANSITIONS[from].includes(to);

export type MessageSource = "BITS_USE" | "CHEER" | "CHAT_COMMAND" | "DASHBOARD_TEST";

export type RejectionReason =
  | "below_min_bits"
  | "cooldown"
  | "queue_full"
  | "too_many_queued"
  | "blocked_word"
  | "blocked_user"
  | "automod"
  | "empty_after_strip"
  | "channel_disabled"
  | "voice_unavailable";

// ── widget-facing shapes ───────────────────────────────────────────────────

/**
 * What the OBS widget is allowed to see.
 *
 * Note what is ABSENT and must stay absent: viewer user id, viewer login, and
 * the bits amount. The widget token lives in an OBS config that will eventually
 * be shown on stream, so its blast radius is bounded here, at the type level.
 */
export interface WidgetItem {
  id: string;
  /** Display name only. */
  author: string | null;
  isAnonymous: boolean;
  text: string;
  voiceId: string | null;
  voiceName: string | null;
  avatarUrl: string | null;
  durationSec: number | null;
  /** Present only once claimed. Opaque 128-bit key, never a path. */
  audioUrl?: string;
  /** Set when synthesis failed — the overlay shows text so the paid message is not lost. */
  textOnly?: boolean;
}

export interface ClaimedItem extends WidgetItem {
  audioUrl: string;
  leaseSeq: number;
  leaseTtlMs: number;
}

/** Strict subset of ChannelSettings. Must never carry blocklist or pricing. */
export interface WidgetSettings {
  volume: number;
  interItemGapMs: number;
  showText: boolean;
  showAvatar: boolean;
  showAuthor: boolean;
  anchor: "tl" | "tc" | "tr" | "ml" | "mc" | "mr" | "bl" | "bc" | "br";
  scale: number;
  maxWidthRem: number;
  padRem: number;
  lines: number;
  theme: string;
}

// ── realtime protocol (SSE) ────────────────────────────────────────────────

export type WidgetEvent =
  | { type: "hello"; v: number; ts: number; clientId: string; role: "player" | "observer"; leaseTtlMs: number; heartbeatMs: number; serverTime: number }
  | { type: "settings"; v: number; ts: number; settings: WidgetSettings }
  | { type: "queue"; v: number; ts: number; paused: boolean; items: WidgetItem[] }
  | { type: "wake"; v: number; ts: number; reason: "ready" | "resumed" | "bumped" }
  | { type: "control"; v: number; ts: number; action: "skip" | "stop" | "replay"; itemId?: string; nonce: string }
  | { type: "backend"; v: number; ts: number; state: "ready" | "warming" | "down" }
  | { type: "ping"; v: number; ts: number }
  | { type: "reload"; v: number; ts: number; reason: "deploy" | "protocol" }
  | { type: "revoked"; v: number; ts: number; graceUntil: number };

export type PlaybackOutcome = "played" | "skipped" | "interrupted" | "error";

export interface ClaimRequest { clientId: string }
export interface HeartbeatRequest {
  itemId: string;
  leaseSeq: number;
  positionMs: number;
  audioUnlocked: boolean;
  hidden: boolean;
}
export interface CompleteRequest {
  itemId: string;
  leaseSeq: number;
  outcome: PlaybackOutcome;
  playedMs: number;
  error?: string;
}

// ── voice policy ───────────────────────────────────────────────────────────

export type VoiceRisk =
  | "fictional"
  | "real_public_figure"
  | "real_private"
  | "political"
  | "channel_owner"
  | "unknown";

/**
 * v1 exposes ONLY this set through the public voices API. Real people are
 * absent from the response entirely rather than toggled off — the exposure
 * (Twitch enforcement, right of publicity) lands on the streamer, and a toggle
 * is a toggle that gets flipped at 2am.
 */
export const SELECTABLE_RISKS: readonly VoiceRisk[] = ["fictional"] as const;

/** No toggle path. Ever. */
export const PERMANENTLY_DENIED_RISKS: readonly VoiceRisk[] = ["political"] as const;
