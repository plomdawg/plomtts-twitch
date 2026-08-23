import Fastify, { type FastifyInstance } from "fastify";
import { ulid } from "ulid";
import { logger } from "./log/logger.js";
import metricsHttpPlugin from "./metrics/httpPlugin.js";
import { registerHealthRoute } from "./health/basic.js";

/**
 * Builds the public-facing app. Kept separate from index.ts so tests can build
 * an instance without starting the worker, the metrics server, or a listener.
 *
 * FROZEN: the signature is part of the Phase-0 contract.
 */
export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    logger,
    // ULIDs: sortable and short. The prefix makes a grep for req_ vs msg_
    // unambiguous when both appear on one line.
    genReqId: () => `req_${ulid()}`,
    // Trust ONLY loopback. Caddy runs on the host network and proxies to
    // 127.0.0.1, so without this every req.ip is the proxy. With `true` we
    // would trust an attacker-supplied X-Forwarded-For and defeat per-IP
    // rate limiting.
    trustProxy: "127.0.0.1",
    // Fastify logs two lines per request by default. At widget-heartbeat rates
    // that is most of the log volume and none of the value; completions are
    // logged selectively instead.
    disableRequestLogging: true,
  });

  await app.register(metricsHttpPlugin);
  registerHealthRoute(app);

  app.get("/api/version", async () => ({
    version: process.env.APP_VERSION ?? "dev",
    commit: process.env.GIT_COMMIT ?? "unknown",
    startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
  }));

  return app;
}
