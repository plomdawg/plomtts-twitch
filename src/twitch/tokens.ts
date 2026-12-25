import { prisma } from "../db.js";
import { logger } from "../log/logger.js";
import { seal, open } from "./crypto.js";
import { refreshToken } from "./api.js";
import { recordEvent } from "../analytics/events.js";
import { notify } from "../alerts/notify.js";

const inflight = new Map<string, Promise<string | null>>();

/**
 * Return a valid broadcaster access token, refreshing when it is close to
 * expiry. Single-flight per channel so a burst of callers causes one refresh.
 *
 * Twitch ROTATES the refresh token on every refresh for confidential clients —
 * persisting the new one is mandatory or the grant dies in about four hours.
 */
export async function getBroadcasterToken(channelId: string): Promise<string | null> {
  const existing = inflight.get(channelId);
  if (existing) return existing;

  const p = (async (): Promise<string> => {
    const row = await prisma.twitchToken.findUnique({
      where: { channelId_purpose: { channelId, purpose: "BROADCASTER" } },
    });
    if (!row) throw new Error("no_broadcaster_token");

    const aad = `${channelId}:BROADCASTER`;
    if (row.expiresAt.getTime() - 5 * 60_000 > Date.now()) {
      return open(row.accessTokenEnc, aad);
    }

    try {
      const fresh = await refreshToken(open(row.refreshTokenEnc, aad));
      await prisma.twitchToken.update({
        where: { channelId_purpose: { channelId, purpose: "BROADCASTER" } },
        data: {
          accessTokenEnc: seal(fresh.access_token, aad),
          // The ROTATED refresh token. Dropping this is the classic bug.
          ...(fresh.refresh_token ? { refreshTokenEnc: seal(fresh.refresh_token, aad) } : {}),
          expiresAt: new Date(Date.now() + fresh.expires_in * 1000),
          lastRefreshedAt: new Date(),
          refreshFailures: 0,
        },
      });
      logger.info({ channelId }, "twitch token refreshed");
      return fresh.access_token;
    } catch (err) {
      const failures = row.refreshFailures + 1;
      await prisma.twitchToken.update({
        where: { channelId_purpose: { channelId, purpose: "BROADCASTER" } },
        data: { refreshFailures: failures },
      });
      // A dead grant is silent otherwise: everything looks healthy and cheers
      // simply stop arriving. Make it loud.
      if (failures >= 3) {
        await prisma.channel.update({ where: { id: channelId }, data: { status: "REVOKED" } });
        recordEvent({ type: "eventsub.revoked", channelId, props: { reason: "refresh_failed" } });
        await notify(
          "🛑 ttv: Twitch reconnect needed",
          `Refresh token for channel ${channelId} failed ${failures}x. Cheers are no longer arriving until the streamer signs in again.`,
        );
      }
      throw err;
    }
  })()
    .catch((err) => {
      logger.error({ err, channelId }, "could not obtain broadcaster token");
      return null;
    })
    .finally(() => inflight.delete(channelId));

  // Store the catch-attached promise: a concurrent caller must inherit the
  // degraded `null`, not the raw rejection (eventsub awaits this fire-and-
  // forget, and an unhandled rejection kills the process).
  inflight.set(channelId, p);
  return p;
}
