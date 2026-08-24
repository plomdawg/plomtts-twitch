import { logger } from "../log/logger.js";

/**
 * Two independent channels, same rationale as services/service-monitor: if Home
 * Assistant is the thing that is broken, the Discord webhook still lands.
 * Neither may ever block the other or throw into a caller.
 */
export async function notify(title: string, message: string): Promise<void> {
  await Promise.allSettled([notifyHomeAssistant(title, message), notifyDiscord(title, message)]);
}

async function notifyHomeAssistant(title: string, message: string): Promise<void> {
  const { HA_URL, HA_TOKEN, HA_NOTIFY_SERVICE } = process.env;
  if (!HA_URL || !HA_TOKEN || !HA_NOTIFY_SERVICE) return;
  try {
    await fetch(`${HA_URL.replace(/\/$/, "")}/api/services/notify/${HA_NOTIFY_SERVICE}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${HA_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ title, message }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    logger.warn({ err }, "HA notify failed");
  }
}

async function notifyDiscord(title: string, message: string): Promise<void> {
  const url = process.env.DISCORD_WEBHOOK_URL;
  if (!url) return;
  try {
    await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: `**${title}**\n${message}` }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    logger.warn({ err }, "discord notify failed");
  }
}
