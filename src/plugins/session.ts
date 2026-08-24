import fp from "fastify-plugin";
import cookie from "@fastify/cookie";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { prisma } from "../db.js";
import { env } from "../env.js";
import { sha256, randomToken, safeEqual } from "../twitch/crypto.js";

export const SESSION_COOKIE = "ttv_session";
export const CSRF_COOKIE = "ttv_csrf";
const SESSION_DAYS = 30;

export interface SessionUser {
  twitchUserId: string;
  login: string;
  displayName: string;
  isAdmin: boolean;
}

declare module "fastify" {
  interface FastifyRequest {
    session?: SessionUser;
  }
}

export async function createSession(
  reply: FastifyReply,
  user: SessionUser,
  meta: { ip?: string; userAgent?: string },
): Promise<void> {
  const raw = randomToken(32);
  const csrf = randomToken(32);
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 86_400_000);

  await prisma.session.create({
    data: {
      // Only the HASH is stored: a database leak must not hand over live sessions.
      tokenHash: sha256(raw),
      twitchUserId: user.twitchUserId,
      login: user.login,
      displayName: user.displayName,
      isAdmin: user.isAdmin,
      csrfToken: csrf,
      ip: meta.ip ?? null,
      userAgent: meta.userAgent?.slice(0, 300) ?? null,
      expiresAt,
    },
  });

  const base = {
    path: "/",
    secure: true,
    // NO `domain`: a host-only cookie. Setting `.plom.one` would ship this
    // session to every other homelab subdomain.
    sameSite: "lax" as const,
    expires: expiresAt,
  };
  // SameSite=Lax, not Strict: Strict withholds the cookie on the top-level
  // navigation back from Twitch's OAuth redirect, which breaks login in a way
  // that is maddening to debug.
  reply.setCookie(SESSION_COOKIE, raw, { ...base, httpOnly: true, signed: true });
  // Readable by the SPA on purpose — it echoes this in X-CSRF-Token.
  reply.setCookie(CSRF_COOKIE, csrf, { ...base, httpOnly: false });
}

export async function destroySession(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const raw = readSessionCookie(req);
  if (raw) await prisma.session.deleteMany({ where: { tokenHash: sha256(raw) } });
  reply.clearCookie(SESSION_COOKIE, { path: "/" });
  reply.clearCookie(CSRF_COOKIE, { path: "/" });
}

function readSessionCookie(req: FastifyRequest): string | null {
  const raw = req.cookies[SESSION_COOKIE];
  if (!raw) return null;
  const un = req.unsignCookie(raw);
  return un.valid ? un.value : null;
}

export default fp(async function sessionPlugin(app: FastifyInstance) {
  if (!env.COOKIE_SECRET) {
    app.log.warn("COOKIE_SECRET unset — dashboard sessions are disabled");
  }
  await app.register(cookie, { secret: env.COOKIE_SECRET ?? randomToken(32) });

  app.decorateRequest("session", undefined);

  app.addHook("onRequest", async (req) => {
    const raw = readSessionCookie(req);
    if (!raw) return;
    const row = await prisma.session.findUnique({ where: { tokenHash: sha256(raw) } });
    if (!row || row.expiresAt < new Date()) return;
    req.session = {
      twitchUserId: row.twitchUserId,
      login: row.login,
      displayName: row.displayName,
      isAdmin: row.isAdmin,
    };
    // Rolling expiry, but at most one write per hour — otherwise every request
    // is a DB write.
    if (Date.now() - row.lastSeenAt.getTime() > 3_600_000) {
      await prisma.session
        .update({
          where: { tokenHash: row.tokenHash },
          data: {
            lastSeenAt: new Date(),
            expiresAt: new Date(Date.now() + SESSION_DAYS * 86_400_000),
          },
        })
        .catch(() => undefined);
    }
  });
});

/** Guard for session-authed routes. */
export async function requireSession(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (!req.session) {
    await reply.code(401).send({ error: "not_authenticated" });
  }
}

/**
 * CSRF for non-GET session-authed routes. SameSite=Lax already blocks
 * cross-site POSTs in every browser we care about; this is the second layer,
 * because a session here can change what a live stream says out loud.
 */
export async function requireCsrf(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (req.method === "GET" || req.method === "HEAD") return;
  if (!req.session) return; // requireSession handles it

  // Reject an explicit cross-site origin outright.
  const origin = req.headers.origin;
  if (origin && origin !== env.PUBLIC_URL) {
    await reply.code(403).send({ error: "bad_origin" });
    return;
  }
  if (req.headers["sec-fetch-site"] === "cross-site") {
    await reply.code(403).send({ error: "cross_site" });
    return;
  }

  const header = String(req.headers["x-csrf-token"] ?? "");
  const cookieVal = req.cookies[CSRF_COOKIE] ?? "";
  if (!header || !cookieVal || !safeEqual(header, cookieVal)) {
    await reply.code(403).send({ error: "bad_csrf" });
  }
}
