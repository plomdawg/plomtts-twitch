import type { FastifyRequest, FastifyReply } from "fastify";
import type { Prisma } from "../generated/prisma/index.js";

/**
 * Which channel a dashboard request is about.
 *
 * Every dashboard route used to resolve the caller's own channel from the
 * session and nothing else, which made the service impossible to test against
 * a real stream: the only way to see what a friend's dashboard shows — their
 * queue, their widget URL, their OBS presence — was to hold their Twitch
 * credentials.
 *
 * So an admin (`ADMIN_TWITCH_LOGINS`) may name a channel with `?channel=<login>`
 * and get that channel's view instead. This is a genuine impersonation, not a
 * read-only peek: pause, skip, replay and Test all land on their live stream.
 * That is the point — the whole reason to look at someone else's dashboard is
 * to test the thing end to end with them — but it is why the SPA shows a
 * permanent banner while the override is active.
 *
 * Non-admins get their own channel no matter what they send; `guardChannelScope`
 * additionally rejects the attempt outright so it can never silently read as
 * success.
 */
export const CHANNEL_PARAM = "channel";

/** The `?channel=` selector, normalised. Null when absent or blank. */
export function requestedLogin(query: unknown): string | null {
  const raw = (query as Record<string, unknown> | null | undefined)?.[CHANNEL_PARAM];
  if (typeof raw !== "string") return null;
  const login = raw.trim().toLowerCase();
  return login || null;
}

export interface ScopeSession {
  twitchUserId: string;
  login: string;
  isAdmin: boolean;
}

/**
 * Prisma `where` for the channel this request targets.
 *
 * Returned as a where-clause rather than a resolved channel so each route keeps
 * its own `select`/`include` — and so a route that forgets to scope fails to
 * compile against a `findFirst` instead of quietly reading every channel.
 */
export function channelScope(
  session: ScopeSession,
  query: unknown,
): Prisma.ChannelWhereInput {
  const target = requestedLogin(query);
  // The admin check lives HERE as well as in the guard hook: this is the
  // function every route actually calls, and a future route registered outside
  // the guarded plugin scope must not become an authorization hole.
  if (target && session.isAdmin) return { login: target };
  return { twitchUserId: session.twitchUserId };
}

/**
 * Reject `?channel=` from anyone who is not an admin.
 *
 * Registered as an instance-level hook so it covers every route in the plugin,
 * including ones added later. A silent fallback to the caller's own channel
 * would be worse than a 403: a non-admin poking at `?channel=someone_else`
 * would see a working dashboard full of their own data and reasonably conclude
 * the override worked.
 */
export async function guardChannelScope(
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const target = requestedLogin(req.query);
  if (!target) return;
  if (!req.session?.isAdmin) {
    await reply.code(403).send({ error: "admin_only" });
    return;
  }
  // GETs are polled every 3s by the open dashboard; only log the writes, which
  // are the ones that change what someone else's stream says out loud.
  if (req.method !== "GET" && req.method !== "HEAD" && target !== req.session.login) {
    req.log.info(
      { admin: req.session.login, channel: target, route: req.routeOptions?.url ?? req.url },
      "admin acting on another channel",
    );
  }
}
