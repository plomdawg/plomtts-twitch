import Fastify, { type FastifyInstance, type FastifyBaseLogger } from "fastify";
import { registry } from "./registry.js";
import { refreshCollectedGauges } from "./collectors.js";
import { logger } from "../log/logger.js";
import { env } from "../env.js";
import { prisma } from "../db.js";

/**
 * Separate HTTP server for /metrics and /internal/*.
 *
 * Two reasons it is not just a route on the main app:
 *  1. Reachability. Prometheus runs in the `monitoring_monitoring` bridge
 *     network and cannot reach the main app's 127.0.0.1 host bind. This server
 *     is published on the LAN IP instead, matching how the existing hardware
 *     exporters are scraped — while the public app stays loopback-only.
 *  2. Isolation from middleware. Keeping metrics off the main route tree means
 *     no global auth / rate-limit / CORS plugin added later can start 401-ing
 *     or 429-ing Prometheus and silently stale the target.
 *
 * It is NOT protection against a blocked event loop — same process, same loop.
 * That is what nodejs_eventloop_lag_seconds is for.
 */
export async function startMetricsServer(): Promise<FastifyInstance> {
  const app = Fastify({
    // Fastify 5: a pre-built logger INSTANCE goes in loggerInstance.
    // `logger:` only accepts a plain config object and throws on an instance.
    loggerInstance: logger.child({ component: "metrics-server" }) as FastifyBaseLogger,
    disableRequestLogging: true, // 4 scrapes/min forever is pure log noise
  });

  app.get("/metrics", async (_req, reply) => {
    try {
      await refreshCollectedGauges();
    } catch (err) {
      // Degrade the scrape, never fail it. Failing loses ALL metrics —
      // including the ones that would tell you the DB is down.
      app.log.warn({ err }, "gauge refresh failed; serving last-known values");
    }
    reply.header("Content-Type", registry.contentType);
    return registry.metrics();
  });

  // Rich health for humans and the in-app alerter. Allowed to be slow.
  // Nothing automated probes this.
  app.get("/internal/health", async (_req, reply) => {
    let database = false;
    try {
      await prisma.$queryRaw`SELECT 1`;
      database = true;
    } catch {
      /* stays false */
    }
    reply.code(database ? 200 : 503);
    return {
      status: database ? "ok" : "fail",
      version: env.APP_VERSION,
      commit: env.GIT_COMMIT,
      uptimeSeconds: Math.round(process.uptime()),
      checks: { database },
    };
  });

  await app.listen({ host: env.METRICS_HOST, port: env.METRICS_PORT });
  return app;
}
