import { env } from "../env.js";
import { logger } from "../log/logger.js";

const ID = "https://id.twitch.tv/oauth2";
const HELIX = "https://api.twitch.tv/helix";

export interface TwitchUser {
  id: string;
  login: string;
  display_name: string;
  profile_image_url: string;
}

export interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  scope?: string[];
  token_type: string;
}

function creds(): { id: string; secret: string } {
  if (!env.TWITCH_CLIENT_ID || !env.TWITCH_CLIENT_SECRET) {
    throw new Error("TWITCH_CLIENT_ID / TWITCH_CLIENT_SECRET are not configured");
  }
  return { id: env.TWITCH_CLIENT_ID, secret: env.TWITCH_CLIENT_SECRET };
}

export const isTwitchConfigured = (): boolean =>
  Boolean(env.TWITCH_CLIENT_ID && env.TWITCH_CLIENT_SECRET);

export const redirectUri = (): string => `${env.PUBLIC_URL}/api/auth/twitch/callback`;

/** Scopes requested from the broadcaster. */
export const SCOPES = [
  "bits:read", // channel.bits.use
  "user:read:chat", // channel.chat.message — the !tts command
  "moderation:read", // AutoMod pre-check
] as const;

export function authorizeUrl(state: string): string {
  const { id } = creds();
  const u = new URL(`${ID}/authorize`);
  u.searchParams.set("client_id", id);
  u.searchParams.set("redirect_uri", redirectUri());
  u.searchParams.set("response_type", "code");
  u.searchParams.set("scope", SCOPES.join(" "));
  u.searchParams.set("state", state);
  return u.toString();
}

export async function exchangeCode(code: string): Promise<TokenResponse> {
  const { id, secret } = creds();
  const res = await fetch(`${ID}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: id,
      client_secret: secret,
      code,
      grant_type: "authorization_code",
      redirect_uri: redirectUri(),
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`twitch token exchange failed: ${res.status} ${await res.text()}`);
  return (await res.json()) as TokenResponse;
}

/**
 * Twitch ROTATES the refresh token on every refresh for confidential clients.
 * The caller must persist the new one or the grant dies in ~4 hours.
 */
export async function refreshToken(refresh: string): Promise<TokenResponse> {
  const { id, secret } = creds();
  const res = await fetch(`${ID}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: id,
      client_secret: secret,
      grant_type: "refresh_token",
      refresh_token: refresh,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`twitch token refresh failed: ${res.status} ${await res.text()}`);
  return (await res.json()) as TokenResponse;
}

export async function getUsers(userAccessToken: string): Promise<TwitchUser[]> {
  const { id } = creds();
  const res = await fetch(`${HELIX}/users`, {
    headers: { Authorization: `Bearer ${userAccessToken}`, "Client-Id": id },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`helix/users failed: ${res.status}`);
  const body = (await res.json()) as { data: TwitchUser[] };
  return body.data ?? [];
}

// ── app access token (client credentials), cached with single-flight ────────

let appToken: { value: string; expiresAt: number } | null = null;
let appTokenInflight: Promise<string> | null = null;

export async function getAppToken(): Promise<string> {
  // 60s safety margin.
  if (appToken && appToken.expiresAt - 60_000 > Date.now()) return appToken.value;
  if (appTokenInflight) return appTokenInflight;

  appTokenInflight = (async () => {
    const { id, secret } = creds();
    const res = await fetch(`${ID}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: id,
        client_secret: secret,
        grant_type: "client_credentials",
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`app token failed: ${res.status}`);
    const body = (await res.json()) as TokenResponse;
    appToken = { value: body.access_token, expiresAt: Date.now() + body.expires_in * 1000 };
    logger.info({ expiresInSec: body.expires_in }, "twitch app token acquired");
    return appToken.value;
  })().finally(() => {
    appTokenInflight = null;
  });

  return appTokenInflight;
}
