import { env } from "./env.js";
import { logger } from "./log/logger.js";
import { prisma } from "./db.js";
import { buildApp } from "./app.js";
import { startMetricsServer } from "./metrics/server.js";
import { recordEvent, shutdownEvents } from "./analytics/events.js";
import { setKnownChannels } from "./metrics/labels.js";

async function main(): Promise<void> {
  logger.info(
    { version: env.APP_VERSION, commit: env.GIT_COMMIT, node: process.versions.node },
    "starting plomtts-twitch",
  );

  await prisma.$connect();

  // Bound the channel metric label before anything can emit one.
  const channels = await prisma.channel.findMany({ select: { login: true } });
  setKnownChannels(channels.map((c) => c.login));

  const metricsApp = await startMetricsServer();
  logger.info({ port: env.METRICS_PORT }, "metrics server listening");

  const app = await buildApp();
  await app.listen({ host: env.HOST, port: env.PORT });
  logger.info({ port: env.PORT }, "app listening");

  recordEvent({ type: "system.boot", props: { reason: "startup" } });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "shutting down");
    try {
      await app.close();
      await metricsApp.close();
      // Flush BEFORE closing the pool, or the last second of events is lost.
      await shutdownEvents();
      await prisma.$disconnect();
    } catch (err) {
      logger.error({ err }, "error during shutdown");
    }
    process.exit(0);
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err) => {
  logger.fatal({ err }, "fatal startup error");
  process.exit(1);
});
