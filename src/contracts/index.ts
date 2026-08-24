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
  /** EXACT mode: they cheered a valid amount, just not THE amount. */
  | "wrong_bits_amount"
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

/**
 * Server → widget, over SSE.
 *
 * Playback is BROADCAST: the server decides what is playing and pushes it to
 * every connected widget. There is no claim, no lease, and no reply channel —
 * the widget renders and plays what it is told and reports nothing back. The
 * server owns the clock and advances after roughly `durationSec` regardless of
 * what any browser does.
 */
export type WidgetEvent =
  | { type: "hello"; v: number; ts: number; clientId: string; serverTime: number }
  | { type: "settings"; v: number; ts: number; settings: WidgetSettings }
  | { type: "play"; v: number; ts: number; item: WidgetItem }
  | { type: "stop"; v: number; ts: number; itemId?: string }
  | { type: "preview"; v: number; ts: number; on: boolean; item?: WidgetItem; until?: number }
  | { type: "backend"; v: number; ts: number; state: "ready" | "warming" | "down" }
  | { type: "ping"; v: number; ts: number }
  | { type: "reload"; v: number; ts: number; reason: "deploy" | "protocol" };