/** Thin fetch wrapper. Reads the CSRF cookie and echoes it on mutations. */

function csrf(): string {
  const m = document.cookie.match(/(?:^|;\s*)ttv_csrf=([^;]+)/);
  return m ? decodeURIComponent(m[1]!) : "";
}

/**
 * Admin-only "look at someone else's dashboard".
 *
 * Held here rather than threaded through props so that EVERY call picks it up —
 * a panel that fetched a bare path would otherwise read the admin's own channel
 * while the page around it showed a friend's, which is the worst possible
 * failure mode for a page whose buttons talk on a live stream.
 *
 * Survives reloads on purpose (switching channels reloads the page to drop all
 * the per-channel state), and the server echoes it back in `Me.viewingAs` so a
 * stale value can be detected and dropped instead of 403ing forever.
 */
const VIEW_AS_KEY = "ttv_view_as";

function readStored(): string | null {
  try {
    return localStorage.getItem(VIEW_AS_KEY);
  } catch {
    return null; // private mode / storage disabled — just don't persist
  }
}

let viewAs: string | null = readStored();

export function viewingAs(): string | null {
  return viewAs;
}

export function setViewingAs(login: string | null): void {
  viewAs = login;
  try {
    if (login) localStorage.setItem(VIEW_AS_KEY, login);
    else localStorage.removeItem(VIEW_AS_KEY);
  } catch {
    /* not persisted; still applies for this page's lifetime */
  }
}

function scoped(path: string): string {
  if (!viewAs) return path;
  return `${path}${path.includes("?") ? "&" : "?"}channel=${encodeURIComponent(viewAs)}`;
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const method = init?.method ?? "GET";
  const res = await fetch(scoped(path), {
    ...init,
    credentials: "same-origin",
    headers: {
      ...(init?.body ? { "content-type": "application/json" } : {}),
      ...(method !== "GET" ? { "x-csrf-token": csrf() } : {}),
      ...init?.headers,
    },
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw Object.assign(new Error((body as any).error ?? `HTTP ${res.status}`), {
      status: res.status,
      body,
    });
  }
  return (await res.json()) as T;
}

/**
 * URL for a message's own clip, played by the dashboard in this browser only.
 *
 * Goes through `scoped()` like every other call so an admin viewing another
 * channel previews THAT channel's audio rather than 404ing on their own.
 * Returned as a URL, not fetched: it feeds an <audio> element, which streams it
 * itself and sends the session cookie because the request is same-origin.
 */
export function messageAudioUrl(id: string): string {
  return scoped(`/api/messages/${encodeURIComponent(id)}/audio.mp3`);
}

/**
 * A voice's avatar, as served by our own proxy.
 *
 * NOT scoped(): the avatar route is channel-agnostic, so appending ?channel=
 * would only bust the browser cache per viewed channel for identical bytes.
 * Derived from the id rather than read off the /api/voices list so a row whose
 * voice has since been hidden or removed upstream still renders — the proxy
 * answers every id with an image, falling back to a monogram.
 */
export function voiceAvatarUrl(voiceId: string): string {
  return `/api/voices/${encodeURIComponent(voiceId)}/avatar`;
}

export interface Me {
  authenticated: boolean;
  twitchConfigured: boolean;
  user?: { twitchUserId: string; login: string; displayName: string; isAdmin: boolean };
  channel?: {
    id: string;
    login: string;
    displayName: string;
    status: string;
    profileImageUrl: string | null;
  } | null;
  /** Login of the channel being viewed, when an admin is viewing someone else's. */
  viewingAs?: string | null;
}

/** One row of the admin channel switcher (`GET /api/admin/channels`). */
export interface AdminChannel {
  id: string;
  login: string;
  displayName: string;
  status: string;
  isLive: boolean;
  profileImageUrl: string | null;
  lastEventAt: string | null;
}

export interface Voice {
  id: string;
  name: string;
  slug: string;
  avatarUrl: string;
}

export interface Status {
  backend: { ready: boolean; checkedAt: number };
  voices: { total: number; selectable: number };
  politenessGapMs: number;
  version: string;
}

export interface Stats {
  isLive: boolean;
  sessionKnown: boolean;
  sessionStartedAt: string | null;
  session: { bits: number; messages: number };
  today: { bits: number; messages: number };
  lifetime: { bits: number; messages: number };
}

export interface QueueItem {
  id: string;
  status: string;
  text: string;
  voiceId: string | null;
  bits: number;
  requesterDisplayName: string | null;
  isAnonymous: boolean;
  rejectionReason: string | null;
  truncated: boolean;
  durationSec: number | null;
  createdAt: string;
  finishedAt?: string | null;
  playAttempts?: number;
  priority?: number;
  /** True when this row's own clip is still on disk, so Replay reuses it. */
  hasAudio?: boolean;
}

export interface Viewport {
  w: number; h: number; dpr: number; obs: boolean; obsVersion: string | null;
}

export type BitsMode = "AT_LEAST" | "EXACT";

export interface BitsRule { minBits: number; bitsMode: BitsMode }

export interface PreviewState {
  on: boolean;
  until: number | null;
  /** Resolved voice the sample card speaks in; null when preview is off. */
  voiceId?: string | null;
}

export interface WidgetPresence {
  connected: boolean;
  count: number;
  lastSeenMsAgo: number | null;
  connectedForMs?: number | null;
  starving: boolean;
  readyWaiting: number;
  viewport: Viewport | null;
}
