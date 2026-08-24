/** Thin fetch wrapper. Reads the CSRF cookie and echoes it on mutations. */

function csrf(): string {
  const m = document.cookie.match(/(?:^|;\s*)ttv_csrf=([^;]+)/);
  return m ? decodeURIComponent(m[1]!) : "";
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const method = init?.method ?? "GET";
  const res = await fetch(path, {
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
