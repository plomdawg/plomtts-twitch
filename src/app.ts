import Fastify, { type FastifyInstance, type FastifyBaseLogger } from "fastify";
import fastifyStatic from "@fastify/static";
import rateLimit from "@fastify/rate-limit";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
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

  /**
   * Rate limiting. @fastify/rate-limit has been a dependency since the first
   * commit and was never registered, so every unauthenticated endpoint was
   * unmetered — including POST /api/widget/session, which writes a Channel row
   * per call, and GET /api/auth/twitch/login, which inserts an OAuthState row
   * per call.
   *
   * The global ceiling is generous on purpose. req.ip is the CLOUDFLARE EDGE
   * address, not the visitor: trustProxy is "127.0.0.1" (Caddy), and Caddy has
   * no trusted_proxies for the Cloudflare ranges, so the walk stops at a CF
   * datacenter IP. Every visitor therefore shares a bucket with every other
   * visitor behind the same edge node. That makes this a total-volume backstop
   * rather than per-visitor fairness — the right trade until Caddy is taught
   * CF-Connecting-IP, because the alternative is throttling the streamer's own
   * dashboard. The tight buckets live on the specific routes that allocate.
   *
   * Loopback is exempt so the container healthcheck and service-monitor can
   * never be 429'd into a false outage. Those arrive without an XFF header, so
   * their req.ip really is 127.0.0.1; anything through Caddy is not.
   */
  await app.register(rateLimit, {
    global: true,
    max: 600,
    timeWindow: "1 minute",
    allowList: ["127.0.0.1", "::1"],
    // Do not add rate-limit headers to every response; they leak the policy and
    // are noise on an overlay fetch.
    addHeadersOnExceeding: { "x-ratelimit-limit": false, "x-ratelimit-remaining": false, "x-ratelimit-reset": false },
  });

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
      const isWidget = filePath.includes(`${path.sep}widget${path.sep}`);
      if (isWidget || filePath.endsWith(".html")) {
        // The widget's filenames are NOT content-hashed, and it runs for hours
        // inside an OBS source that nobody reloads. Sending no explicit header
        // let Cloudflare apply its 4-hour default to widget.js/widget.css, so a
        // deploy silently did not reach a live overlay — the streamer would be
        // running old code with no indication. Correctness beats a few KB.
        res.setHeader("cache-control", "no-store, must-revalidate");
      } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
        // Vite output IS content-hashed, so it is safe to cache forever.
        res.setHeader("cache-control", "public, max-age=31536000, immutable");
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
  /**
   * Serve the widget shell with its asset URLs stamped by build.
   *
   * Belt and braces with the no-store header above: a versioned URL busts any
   * intermediary cache we do not control, so a deploy always reaches a live OBS
   * source even if something upstream ignores cache-control.
   */
  const widgetHtml = (() => {
    let cached: string | null = null;
    return async (): Promise<string> => {
      if (cached && env.NODE_ENV === "production") return cached;
      const dir = path.join(PUBLIC_DIR, "widget");
      const [raw, js, css] = await Promise.all([
        readFile(path.join(dir, "index.html"), "utf8"),
        readFile(path.join(dir, "widget.js")).catch(() => Buffer.alloc(0)),
        readFile(path.join(dir, "widget.css")).catch(() => Buffer.alloc(0)),
      ]);
      // Stamp by CONTENT, not by GIT_COMMIT. A commit hash does not change on a
      // rebuild without a commit, and does change on commits that never touched
      // the widget — so it both failed to bust a stale asset and busted caches
      // pointlessly. A content hash is right in every case.
      const v = createHash("sha256").update(js).update(css).digest("hex").slice(0, 12);
      cached = raw.replace(/(widget\.(?:js|css))(\?[^"']*)?/g, `$1?v=${v}`);
      return cached;
    };
  })();

  const sendWidget = async (reply: import("fastify").FastifyReply) =>
    reply
      .type("text/html")
      .header("cache-control", "no-store, must-revalidate")
      .send(await widgetHtml());
  app.get("/widget", async (_req, reply) => sendWidget(reply));
  app.get("/widget/", async (_req, reply) => sendWidget(reply));

  /**
   * The OBS URL: /widget/<twitch-login>.
   *
   * This route also matches /widget/widget.js and /widget/widget.css, because
   * a param matches any single segment — so anything containing a dot is
   * handed to the static handler instead. Twitch logins are alphanumeric and
   * underscore only, so they can never collide.
   */
  app.get<{ Params: { login: string } }>("/widget/:login", async (req, reply) => {
    const { login } = req.params;
    if (login.includes(".")) return reply.sendFile(`widget/${login}`);
    return sendWidget(reply);
  });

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
