import type { FastifyInstance } from "fastify";
import { prisma } from "../db.js";
import { requireSession, requireCsrf } from "../plugins/session.js";
import { listSelectableVoices, syncVoices } from "../tts/voices.js";
import { gate } from "../tts/gate.js";
import { probeBackend } from "../tts/client.js";
import { env } from "../env.js";
import { recordEvent } from "../analytics/events.js";
import { VOICE_RISK } from "../tts/voiceRisk.js";
import { getAvatar } from "../tts/avatars.js";
import { mintWidgetToken, widgetPresence } from "./widget.js";
import { ingest } from "../domain/ingest.js";
import { bus } from "../realtime/bus.js";

/** Cached so the dashboard polling this never probes the GPU on every request. */
let backendCache = { ready: false, at: 0 };
const BACKEND_TTL_MS = 15_000;

async function backendStatus(): Promise<{ ready: boolean; checkedAt: number }> {
  if (Date.now() - backendCache.at < BACKEND_TTL_MS) {
    return { ready: backendCache.ready, checkedAt: backendCache.at };
  }
  const ready = await probeBackend(2_000);
  backendCache = { ready, at: Date.now() };
  return { ready, checkedAt: backendCache.at };
}

export default async function dashboardRoutes(app: FastifyInstance): Promise<void> {
  // ── voices ──
  // Served from the Postgres mirror, never proxied live: plomtts GET /voices
  // blocks behind any in-flight generation and would hang the picker for 45s.
  app.get("/api/voices", async () => ({ voices: await listSelectableVoices() }));

  app.post(
    "/api/voices/refresh",
    { preHandler: [requireSession, requireCsrf] },
    async () => syncVoices(),
  );

  /**
   * Avatar proxy. Always returns an image — a 404 renders as a broken-image
   * icon, and this is displayed ON STREAM. Falls back to a deterministic
   * monogram so a voice dir without a png still looks intentional.
   */
  app.get<{ Params: { voiceId: string } }>("/api/voices/:voiceId/avatar", async (req, reply) => {
    const voice = await prisma.voice.findUnique({ where: { id: req.params.voiceId } });
    if (voice?.avatarPath) {
      const img = await getAvatar(voice.id, voice.avatarPath);
      if (img) {
        return reply
          .header("content-type", img.contentType)
          .header("cache-control", "public, max-age=604800")
          .send(img.body);
      }
    }
    return reply
      .header("content-type", "image/svg+xml")
      .header("cache-control", "public, max-age=3600")
      .send(monogram(req.params.voiceId));
  });

  // ── channel ──
  app.get("/api/channel", { preHandler: requireSession }, async (req, reply) => {
    const channel = await prisma.channel.findUnique({
      where: { twitchUserId: req.session!.twitchUserId },
      include: { settings: true },
    });
    if (!channel) return reply.code(404).send({ error: "no_channel", pending: true });

    const counts = await prisma.message.groupBy({
      by: ["status"],
      where: { channelId: channel.id },
      _count: { _all: true },
    });

    const presence = widgetPresence(channel.id, env.WIDGET_STALE_MS);
    const readyWaiting = counts.find((c) => c.status === "READY")?._count._all ?? 0;

    return {
      channel: {
        id: channel.id,
        login: channel.login,
        displayName: channel.displayName,
        status: channel.status,
        isLive: channel.isLive,
        lastEventAt: channel.lastEventAt,
        widgetConfigured: Boolean(channel.widgetTokenHash),
      },
      widget: {
        ...presence,
        // The actionable case: audio is generated and waiting, but nothing is
        // connected to play it. This is why "I sent a test and heard nothing".
        starving: !presence.connected && readyWaiting > 0,
        readyWaiting,
      },
      settings: channel.settings,
      queue: Object.fromEntries(counts.map((c) => [c.status, c._count._all])),
    };
  });

  app.get("/api/queue", { preHandler: requireSession }, async (req, reply) => {
    const channel = await prisma.channel.findUnique({
      where: { twitchUserId: req.session!.twitchUserId },
      select: { id: true },
    });
    if (!channel) return reply.code(404).send({ error: "no_channel" });
    const items = await prisma.message.findMany({
      where: {
        channelId: channel.id,
        status: { in: ["PENDING", "HELD", "GENERATING", "READY", "PLAYING"] },
      },
      orderBy: { seq: "asc" },
      take: 50,
      // Explicit select, NOT the whole row: Message.seq is a BigInt and
      // JSON.stringify throws on it, which made this endpoint 500 on every
      // call. Returning only what the UI renders also keeps viewer PII from
      // leaking into a response by accident when a column is added later.
      select: {
        id: true, status: true, text: true, voiceId: true, bits: true,
        requesterDisplayName: true, isAnonymous: true, rejectionReason: true,
        truncated: true, durationSec: true, createdAt: true, playAttempts: true,
      },
    });
    return { items };
  });

  // ── status strip ──
  app.get("/api/status", async () => {
    const backend = await backendStatus();
    const [voiceCount, selectable] = await Promise.all([
      prisma.voice.count({ where: { available: true } }),
      prisma.voice.count({ where: { available: true, riskTag: "fictional" } }),
    ]);
    return {
      backend, // Fish Audio S2 readiness — NOT plomtts /health, which is a static lie
      voices: { total: voiceCount, selectable },
      politenessGapMs: gate.currentGapMs,
      version: env.APP_VERSION,
    };
  });

  /**
   * Rotate the widget token and return the OBS URL.
   *
   * The raw token is shown EXACTLY ONCE — only its sha256 is stored. The
   * previous token keeps working for a grace window so clicking rotate
   * mid-broadcast never dead-airs a live stream.
   */
  app.post("/api/widget/rotate", { preHandler: [requireSession, requireCsrf] }, async (req, reply) => {
    const channel = await prisma.channel.findUnique({
      where: { twitchUserId: req.session!.twitchUserId },
      select: { id: true, widgetTokenHash: true },
    });
    if (!channel) return reply.code(404).send({ error: "no_channel" });

    const { raw, hash, prefix } = mintWidgetToken();
    await prisma.channel.update({
      where: { id: channel.id },
      data: {
        widgetTokenHash: hash,
        widgetTokenPrefix: prefix,
        widgetTokenIssuedAt: new Date(),
        widgetPrevTokenHash: channel.widgetTokenHash,
        widgetPrevExpiresAt: channel.widgetTokenHash ? new Date(Date.now() + 10 * 60_000) : null,
      },
    });
    bus.broadcast(channel.id, { type: "revoked", graceUntil: Date.now() + 10 * 60_000 });
    return {
      // The token lives in the URL FRAGMENT: a fragment is never sent to the
      // server, so it cannot land in an access log or a Referer header.
      url: `${env.PUBLIC_URL}/widget/#${raw}`,
      prefix,
      graceMinutes: channel.widgetTokenHash ? 10 : 0,
    };
  });

  /** Dashboard "Test" button — bypasses the bits minimum, still normalized. */
  app.post<{ Body: { text?: string; voiceId?: string } }>(
    "/api/test-message",
    { preHandler: [requireSession, requireCsrf] },
    async (req, reply) => {
      const channel = await prisma.channel.findUnique({
        where: { twitchUserId: req.session!.twitchUserId },
        select: { id: true, login: true },
      });
      if (!channel) return reply.code(404).send({ error: "no_channel" });
      const text = String(req.body?.text ?? "").trim();
      if (!text) return reply.code(400).send({ error: "empty" });
      const voiceId = req.body?.voiceId;
      const prefixed = voiceId ? `${voiceId}: ${text}` : text;
      return ingest(channel.id, channel.login, {
        source: "DASHBOARD_TEST",
        eventId: null,
        requesterUserId: req.session!.twitchUserId,
        requesterLogin: req.session!.login,
        requesterDisplayName: req.session!.displayName,
        isAnonymous: false,
        isModerator: true,
        isBroadcaster: true,
        bits: 0,
        rawText: prefixed,
      });
    },
  );

  /** Admin-only: the full risk breakdown, so the policy is auditable. */
  app.get("/api/voices/policy", { preHandler: requireSession }, async (req, reply) => {
    if (!req.session!.isAdmin) return reply.code(403).send({ error: "admin_only" });
    const rows = await prisma.voice.findMany({ orderBy: [{ riskTag: "asc" }, { name: "asc" }] });
    return {
      voices: rows.map((v) => ({ id: v.id, name: v.name, riskTag: v.riskTag, available: v.available })),
      classified: Object.keys(VOICE_RISK).length,
    };
  });

  void recordEvent;
}

/** Deterministic hue so a given voice always gets the same colour. */
function monogram(id: string): string {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const hue = (h >>> 0) % 360;
  const initials = id
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0] ?? "")
    .join("")
    .toUpperCase();
  const safe = initials.replace(/[<>&"']/g, "");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96" width="96" height="96">
  <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0" stop-color="hsl(${hue} 70% 42%)"/>
    <stop offset="1" stop-color="hsl(${(hue + 40) % 360} 65% 24%)"/>
  </linearGradient></defs>
  <rect width="96" height="96" rx="20" fill="url(#g)"/>
  <text x="48" y="60" font-family="system-ui,sans-serif" font-size="36" font-weight="700"
        fill="rgba(255,255,255,.92)" text-anchor="middle">${safe}</text>
</svg>`;
}
