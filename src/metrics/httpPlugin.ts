import fp from "fastify-plugin";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { httpRequests, httpDuration, httpInFlight } from "./registry.js";
import { routeLabel } from "./labels.js";

declare module "fastify" {
  interface FastifyRequest {
    _startNs?: bigint;
  }
}

/**
 * HTTP metrics via hooks rather than a wrapper, so errors and 404s are counted
 * too (onSend does not always fire for those; onResponse does).
 */
export default fp(async function metricsHttpPlugin(app: FastifyInstance) {
  app.addHook("onRequest", async (req: FastifyRequest) => {
    req._startNs = process.hrtime.bigint();
    httpInFlight.inc({ route: routeLabel(req) });
  });

  app.addHook("onResponse", async (req, reply) => {
    const seconds = req._startNs ? Number(process.hrtime.bigint() - req._startNs) / 1e9 : 0;
    const labels = {
      method: req.method,
      route: routeLabel(req),
      status_code: String(reply.statusCode),
    };
    httpRequests.inc(labels);
    httpDuration.observe(labels, seconds);
    httpInFlight.dec({ route: labels.route });
  });

  // A client that hangs up mid-request never reaches onResponse on some paths.
  // Without this, in_flight ratchets upward forever and eventually reads as a
  // permanent stall.
  app.addHook("onRequestAbort", async (req) => {
    httpInFlight.dec({ route: routeLabel(req) });
  });
});
