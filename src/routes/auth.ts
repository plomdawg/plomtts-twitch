import type { FastifyInstance } from "fastify";
import { prisma } from "../db.js";
import { startEventSubForChannel } from "../twitch/eventsub.js";
import { env, allowedLogins, adminLogins } from "../env.js";
import { logger } from "../log/logger.js";
import { recordEvent } from "../analytics/events.js";
import { randomToken, seal } from "../twitch/crypto.js";
import {
  authorizeUrl,
  exchangeCode,
  getUsers,
  isTwitchConfigured,
  SCOPES,
} from "../twitch/api.js";
import { createSession, destroySession, requireCsrf } from "../plugins/session.js";
import { channelScope, requestedLogin } from "./scope.js";

const STATE_TTL_MS = 10 * 60_000;

export default async function authRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    "/api/auth/twitch/login",
    // Inserts an OAuthState row per call, swept only hourly.
    { config: { rateLimit: { max: 15, timeWindow: "1 minute" } } },
    async (req, reply) => {
    if (!isTwitchConfigured()) {
      return reply.code(503).send({ error: "twitch_not_configured" });
    }
    const state = randomToken(24);
    await prisma.oAuthState.create({
      data: {
        state,
        codeVerifier: "", // reserved for PKCE
        redirectTo: typeof (req.query as any)?.next === "string" ? (req.query as any).next : null,
        expiresAt: new Date(Date.now() + STATE_TTL_MS),
      },
    });
    return reply.redirect(authorizeUrl(state), 302);
    },
  );

  app.get("/api/auth/twitch/callback", async (req, reply) => {
    const q = req.query as { code?: string; state?: string; error?: string; error_description?: string };

    if (q.error) {
      logger.warn({ error: q.error }, "twitch oauth denied");
      return reply.redirect(`/?auth=denied`, 302);
    }
    if (!q.code || !q.state) return reply.code(400).send({ error: "missing_code_or_state" });

    // Single-use: consume the state row atomically so a replayed callback fails.
    const consumed = await prisma.oAuthState.deleteMany({
      where: { state: q.state, expiresAt: { gt: new Date() } },
    });
    if (consumed.count !== 1) return reply.code(400).send({ error: "bad_or_expired_state" });

    const tokens = await exchangeCode(q.code);
    const [user] = await getUsers(tokens.access_token);
    if (!user) return reply.code(502).send({ error: "twitch_user_lookup_failed" });

    const login = user.login.toLowerCase();
    const isAdmin = adminLogins.includes(login);
    // v1 gates on an env allowlist so a public app cannot create 500 channels
    // on day one, while the schema stays genuinely multi-channel.
    const allowed = allowedLogins.includes(login) || isAdmin;

    if (allowed) {
      const channel = await prisma.channel.upsert({
        where: { twitchUserId: user.id },
        create: {
          twitchUserId: user.id,
          login,
          displayName: user.display_name,
          profileImageUrl: user.profile_image_url,
          status: "PENDING",
          settings: { create: {} },
        },
        update: {
          login,
          displayName: user.display_name,
          profileImageUrl: user.profile_image_url,
        },
      });

      if (tokens.refresh_token) {
        const aad = `${channel.id}:BROADCASTER`;
        await prisma.twitchToken.upsert({
          where: { channelId_purpose: { channelId: channel.id, purpose: "BROADCASTER" } },
          create: {
            channelId: channel.id,
            purpose: "BROADCASTER",
            twitchUserId: user.id,
            accessTokenEnc: seal(tokens.access_token, aad),
            refreshTokenEnc: seal(tokens.refresh_token, aad),
            scopes: tokens.scope ?? [...SCOPES],
            expiresAt: new Date(Date.now() + tokens.expires_in * 1000),
          },
          update: {
            accessTokenEnc: seal(tokens.access_token, aad),
            refreshTokenEnc: seal(tokens.refresh_token, aad),
            scopes: tokens.scope ?? [...SCOPES],
            expiresAt: new Date(Date.now() + tokens.expires_in * 1000),
            lastRefreshedAt: new Date(),
            refreshFailures: 0,
          },
        });
      }
      /**
       * Clear a terminal status on re-auth.
       *
       * REVOKED is set after three failed token refreshes and is excluded from
       * every startEventSub query, and DISABLED means "was not on the
       * allowlist" — which is no longer true, since we are inside the allowed
       * branch. Without this reset, signing in again left the channel in a
       * state where ingest rejects every cheer as channel_disabled and no
       * restart could recover it.
       */
      if (channel.status === "REVOKED" || channel.status === "DISABLED") {
        await prisma.channel.update({ where: { id: channel.id }, data: { status: "PENDING" } });
        logger.info({ login, from: channel.status }, "channel status cleared on re-auth");
      }

      // Begin ingesting NOW rather than at the next container restart. Only DB
      // reads are awaited; the WebSocket connect itself is fire-and-forget, so
      // this does not hold up the redirect. A failure here must not fail the
      // login — the dashboard is still usable and the boot path will retry.
      await startEventSubForChannel(channel.id).catch((err) =>
        logger.error({ err, login }, "eventsub start after login failed"),
      );

      recordEvent({ type: "channel.installed", channelId: channel.id, actorId: user.id, props: { via: "oauth" } });
    }

    await createSession(
      reply,
      { twitchUserId: user.id, login, displayName: user.display_name, isAdmin },
      { ip: req.ip, userAgent: req.headers["user-agent"] },
    );
    recordEvent({ type: "dashboard.login", actorId: user.id });
    logger.info({ login, allowed, isAdmin }, "twitch login");

    return reply.redirect(allowed ? "/" : "/?auth=pending", 302);
  });

  app.get("/api/auth/me", async (req) => {
    if (!req.session) {
      return { authenticated: false, twitchConfigured: isTwitchConfigured() };
    }
    // Honours the admin `?channel=` override so the whole SPA — header, avatar,
    // widget URL — shows the channel being viewed rather than a mix of both.
    // Null unless an admin is looking at a channel other than their own.
    const requested = requestedLogin(req.query);
    const viewingAs =
      requested && req.session.isAdmin && requested !== req.session.login ? requested : null;
    const channel = await prisma.channel.findFirst({
      where: channelScope(req.session, req.query),
      select: { id: true, login: true, displayName: true, status: true, profileImageUrl: true },
    });
    return {
      authenticated: true,
      twitchConfigured: true,
      user: req.session,
      channel,
      // Set only while an admin is looking at someone else's dashboard. The SPA
      // turns it into a permanent banner, because every control on the page
      // then acts on a stream that is not theirs — and it distinguishes "that
      // channel has never signed in" from the caller's own pending state.
      viewingAs,
      // Present so the SPA can echo it in X-CSRF-Token.
      csrfToken: req.cookies["ttv_csrf"] ?? null,
    };
  });

  app.post("/api/auth/logout", { preHandler: requireCsrf }, async (req, reply) => {
    await destroySession(req, reply);
    return { ok: true };
  });

  void env;
}
