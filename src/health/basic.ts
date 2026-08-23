import type { FastifyInstance } from "fastify";
import { prisma } from "../db.js";
import { env } from "../env.js";

/**
 * Liveness + minimal readiness, consumed by services/service-monitor.
 *
 * THE CONTRACT: service-monitor treats ANY status < 500 as UP, and debounces
 * two consecutive runs (~4 min) before paging a phone. So the status code here
 * IS the alerting policy. Return 503 only when the correct human response is
 * "get up and fix this now".
 *
 * WHAT THIS CHECKS
 *   - the process serves HTTP (implicit — it answered)
 *   - Postgres answers a trivial query → 503 if not, because without the DB we
 *     cannot enqueue, and a cheer arriving now is money taken for nothing.
 *
 * WHAT THIS DELIBERATELY DOES NOT CHECK, AND WHY
 *   plomtts. Three independent disqualifying reasons:
 *     1. Its /health is a hardcoded {"status":"ok"} (plomtts main.py:49). It
 *        cannot fail, so checking it gives false confidence and nothing else.
 *     2. plomtts blocks its own event loop during generation. A probe issued
 *        while ANY generation is in flight — ours, Home Assistant's voice
 *        assistant, or the Discord voicebot — hangs for up to 45s, or ~5 min on
 *        a GPU cold start. That hang propagates into our health response,
 *        service-monitor times out at PROBE_TIMEOUT=6s, and we get paged for a
 *        service that is perfectly fine.
 *     3. plomtts is single-concurrency and SHARED. The probe is not free: every
 *        2 minutes forever, we would enqueue work on the server that also has to
 *        answer the lights in the house. The health check would itself cause the
 *        contention it is meant to detect.
 *   plomtts health is instead inferred PASSIVELY from real traffic
 *   (tts_last_success_timestamp_seconds, tts_consecutive_failures), which costs
 *   nothing and measures the thing we actually care about — can we render a
 *   message — rather than whether a process is listening.
 *
 *   Also not checked: the queue being paused (that is a feature being used), the
 *   widget being disconnected (a streamer problem, normal 20 hours a day, and
 *   paging on it would train the operator to ignore the channel), and disk
 *   (services/disk-monitor already owns the boot disk at 85%).
 */
export function registerHealthRoute(app: FastifyInstance): void {
  app.get("/api/health", async (_req, reply) => {
    const started = process.hrtime.bigint();
    let database: "ok" | "fail" = "fail";
    try {
      // Bounded: a hung DB must not hang the probe into a timeout. A timeout
      // and a 503 page identically, but the 503 carries a reason.
      await Promise.race([
        prisma.$queryRaw`SELECT 1`,
        new Promise((_, rej) => setTimeout(() => rej(new Error("db timeout")), 2_000)),
      ]);
      database = "ok";
    } catch {
      /* database stays "fail" */
    }

    const ok = database === "ok";
    reply.code(ok ? 200 : 503);
    return {
      status: ok ? "ok" : "fail",
      version: env.APP_VERSION,
      commit: env.GIT_COMMIT,
      uptimeSeconds: Math.round(process.uptime()),
      checks: { database },
      checkDurationMs: Number(process.hrtime.bigint() - started) / 1e6,
    };
  });
}
