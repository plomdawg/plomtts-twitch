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
