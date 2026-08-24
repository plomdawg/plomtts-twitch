import { env } from "./env.js";
import { logger } from "./log/logger.js";
import { prisma } from "./db.js";
import { buildApp } from "./app.js";
import { startMetricsServer } from "./metrics/server.js";
import { recordEvent, shutdownEvents } from "./analytics/events.js";
import { setKnownChannels } from "./metrics/labels.js";
import { syncVoices } from "./tts/voices.js";
import { runWorker, stopWorker } from "./tts/worker.js";
import { reap, housekeep, recoverOrphans } from "./tts/reaper.js";
import { startPlayer, stopPlayer } from "./tts/player.js";
import { startEventSub, stopEventSub } from "./twitch/eventsub.js";

async function main(): Promise<void> {
  logger.info({ version: env.APP_VERSION, node: process.versions.node }, "starting plomtts-twitch");

  await prisma.$connect();

  const channels = await prisma.channel.findMany({ select: { login: true } });
  setKnownChannels(channels.map((c) => c.login));

  // Recover anything the previous process left mid-flight BEFORE the worker or
  // any widget can claim: every transition is guarded, so only GENERATING or
  // PLAYING can be stranded.
  //
  // recoverOrphans() FIRST, and before reap(): no worker is running yet, so
  // every GENERATING row is orphaned regardless of lease age, and reap()'s TTL
  // sweep would otherwise EXPIRE the message we are trying to rescue.
  await recoverOrphans().catch((err) => logger.error({ err }, "boot orphan recovery failed"));
  await reap().catch((err) => logger.error({ err }, "boot reap failed"));

  const metricsApp = await startMetricsServer();
  logger.info({ port: env.METRICS_PORT }, "metrics server listening");

  const app = await buildApp();
  await app.listen({ host: env.HOST, port: env.PORT });
  logger.info({ port: env.PORT }, "app listening");

  // Deliberately not awaited: plomtts /voices blocks behind any in-flight
  // generation and can take ~5 min during a GPU cold start. The app must serve
  // /api/health regardless.
  void syncVoices().catch((err) => logger.warn({ err }, "initial voice sync failed"));
  void startEventSub().catch((err) => logger.error({ err }, "eventsub startup failed"));
  void runWorker().catch((err) => logger.error({ err }, "tts worker crashed"));
  startPlayer();

  const reaper = setInterval(() => void reap().catch(() => undefined), env.REAPER_TICK_MS);
  const keeper = setInterval(() => void housekeep().catch(() => undefined), 3_600_000);
  reaper.unref();
  keeper.unref();

  recordEvent({ type: "system.boot", props: { reason: "startup" } });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "shutting down");
    clearInterval(reaper);
    clearInterval(keeper);
    stopWorker();
    stopPlayer();
    stopEventSub();
    try {
      await app.close();
      await metricsApp.close();
      // Flush BEFORE closing the pool or the last second of events is lost.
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
