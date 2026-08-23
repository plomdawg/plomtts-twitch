import { PrismaClient } from "./generated/prisma/index.js";
import { logger } from "./log/logger.js";

export const prisma = new PrismaClient({
  log: [
    { emit: "event", level: "warn" },
    { emit: "event", level: "error" },
  ],
});

prisma.$on("warn" as never, (e: unknown) => logger.warn({ prisma: e }, "prisma warning"));
prisma.$on("error" as never, (e: unknown) => logger.error({ prisma: e }, "prisma error"));
