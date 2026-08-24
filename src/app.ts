import Fastify, { type FastifyInstance, type FastifyBaseLogger } from "fastify";
import fastifyStatic from "@fastify/static";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ulid } from "ulid";
import { logger } from "./log/logger.js";
import metricsHttpPlugin from "./metrics/httpPlugin.js";
import sessionPlugin from "./plugins/session.js";
import { registerHealthRoute } from "./health/basic.js";
import authRoutes from "./routes/auth.js";
import dashboardRoutes from "./routes/dashboard.js";
import widgetRoutes from "./routes/widget.js";
import { env } from "./env.js";

const here = path.dirname(fileURLToPath(import.meta.url));
/**
 * Static root. dist/app.js → ../public, i.e. the image's /app/public.
 * NOTHING outside this directory is ever servable: no repo root, no .env, no
 * docker-compose.yml. @fastify/static also refuses to escape the root, so
 * traversal attempts resolve inside it or 404.
 */
const PUBLIC_DIR = path.resolve(here, "..", "public");

const bigIntSafe = (_key: string, value: unknown): unknown =>
  typeof value === "bigint" ? value.toString() : value;

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    // Fastify 5: pre-built instance → loggerInstance, not logger. Cast keeps the
    // logger generic at its default FastifyBaseLogger; a concrete pino Logger
    // makes every plugin's FastifyInstance type incompatible with this one.
    loggerInstance: logger as FastifyBaseLogger,
    genReqId: () => `req_${ulid()}`,
    // Trust ONLY loopback. Caddy is on the host network and proxies to
    // 127.0.0.1, so without this every req.ip is the proxy. `true` would trust
    // an attacker-supplied X-Forwarded-For and defeat per-IP rate limiting.
    trustProxy: "127.0.0.1",
    // Fastify logs two lines per request by default. At widget-heartbeat rates
    // that is most of the log volume and none of the value.
    // (Deprecated for logController in Fastify 6; that option is not a partial
    // type, so migrating means supplying all 10 fields. Revisit at v6.)
    disableRequestLogging: true,
  });

  // Prisma returns BigInt for autoincrement columns and JSON.stringify throws
  // on it — that silently 500'd /api/queue on every call. Routes should select
  // explicitly, but this makes the whole class of bug impossible.
  app.setSerializerCompiler(() => (data) => JSON.stringify(data, bigIntSafe));

  await app.register(metricsHttpPlugin);
  await app.register(sessionPlugin);

  registerHealthRoute(app);
  app.get("/api/version", async () => ({
    version: env.APP_VERSION,
    commit: env.GIT_COMMIT,
    startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
  }));

  await app.register(authRoutes);
  await app.register(dashboardRoutes);
  await app.register(widgetRoutes);

  await app.register(fastifyStatic, {
    root: PUBLIC_DIR,
    index: false,
    // @fastify/static applies its own cache-control AFTER setHeaders, which
    // silently clobbered the immutable header below with `max-age=0`. Own it
    // entirely here instead.
    cacheControl: false,
    // Dotfiles are never served, so a stray .env under public/ still 404s.
    dotfiles: "deny",
    setHeaders(res, filePath) {
      // Hashed Vite bundle assets are immutable; HTML must never be cached or
      // an OBS source pins an old widget across a deploy.
      if (filePath.includes(`${path.sep}assets${path.sep}`)) {
        res.setHeader("cache-control", "public, max-age=31536000, immutable");
      } else if (filePath.endsWith(".html")) {
        res.setHeader("cache-control", "no-store");
      }
    },
  });

  const sendSpa = (reply: import("fastify").FastifyReply) =>
    reply.type("text/html").header("cache-control", "no-store").sendFile("app/index.html");

  // @fastify/static with index:false answers a DIRECTORY request with 403
  // rather than falling through to the not-found handler, so every directory
  // entry point needs an explicit route.
  app.get("/", async (_req, reply) => sendSpa(reply));

  // The OBS browser source. Served with no-store so a scene switch always picks
  // up the current build instead of pinning a stale widget across a deploy.
  const sendWidget = (reply: import("fastify").FastifyReply) =>
    reply.type("text/html").header("cache-control", "no-store").sendFile("widget/index.html");
  app.get("/widget", async (_req, reply) => sendWidget(reply));
  app.get("/widget/", async (_req, reply) => sendWidget(reply));

  /**
   * SPA fallback, deliberately narrow.
   *
   * - /api/* returns a JSON 404, so a typo'd endpoint never silently hands
   *   index.html to a fetch() caller that then fails on JSON.parse.
   * - Anything that LOOKS like a file request (has an extension) also 404s.
   *   Without this, /docker-compose.yml and /prisma/schema.prisma answer
   *   200 + HTML. Nothing leaks — it is just index.html — but it reads as a
   *   hit to any scanner or human auditing the surface, and a real missing
   *   asset should fail loudly rather than return a page.
   */
  const LOOKS_LIKE_FILE = /\.[a-z0-9]{1,8}$/i;

  app.setNotFoundHandler(async (req, reply) => {
    const pathOnly = req.url.split("?")[0] ?? "";
    if (req.method !== "GET" || pathOnly.startsWith("/api/") || LOOKS_LIKE_FILE.test(pathOnly)) {
      return reply.code(404).send({ error: "not_found" });
    }
    return sendSpa(reply);
  });

  return app;
}
