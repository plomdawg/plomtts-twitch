import type { FastifyInstance } from "fastify";
import { prisma } from "../db.js";
import type { Prisma } from "../generated/prisma/index.js";
import { requireSession, requireCsrf } from "../plugins/session.js";
import { listSelectableVoices, syncVoices } from "../tts/voices.js";
import { gate } from "../tts/gate.js";
import { probeBackend } from "../tts/client.js";
import { env } from "../env.js";
import { recordEvent } from "../analytics/events.js";
import { getAvatar } from "../tts/avatars.js";
import { mintWidgetToken, widgetPresence, widgetViewport, buildPreviewItem, previewState, overlaySettings } from "./widget.js";
import { newMediaKey } from "../tts/store.js";
import { skipCurrent } from "../tts/player.js";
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
  /**
   * The widget URL is permanent: issued once, pasted into OBS once, never
   * rotated. Provisioned lazily so the streamer never has to press a button to
   * get one.
   */
  async function ensureWidgetToken(channelId: string, existing: string | null): Promise<string> {
    if (existing) return existing;
    const token = mintWidgetToken();
    await prisma.channel.update({ where: { id: channelId }, data: { widgetToken: token } });
    return token;
  }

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
    const preview = await previewState(channel.id);
    const readyWaiting = counts.find((c) => c.status === "READY")?._count._all ?? 0;

    return {
      channel: {
        id: channel.id,
        login: channel.login,
        displayName: channel.displayName,
        status: channel.status,
        isLive: channel.isLive,
        lastEventAt: channel.lastEventAt,
        widgetUrl: `${env.PUBLIC_URL}/widget/#${await ensureWidgetToken(channel.id, channel.widgetToken)}`,
      },
      preview,
      widget: {
        ...presence,
        viewport: widgetViewport(channel.id),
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
      orderBy: [{ priority: "desc" }, { seq: "asc" }],
      take: 50,
      // Explicit select, NOT the whole row: Message.seq is a BigInt and
      // JSON.stringify throws on it, which made this endpoint 500 on every
      // call. Returning only what the UI renders also keeps viewer PII from
      // leaking into a response by accident when a column is added later.
      select: {
        id: true, status: true, text: true, voiceId: true, bits: true,
        requesterDisplayName: true, isAnonymous: true, rejectionReason: true,
        truncated: true, durationSec: true, createdAt: true,
        finishedAt: true, priority: true,
      },
    });
    return { items };
  });

  // ── status strip ──
  app.get("/api/status", async () => {
    const backend = await backendStatus();
    const [voiceCount, selectable] = await Promise.all([
      prisma.voice.count({ where: { available: true } }),
      prisma.voice.count({ where: { available: true, hidden: false } }),
    ]);
    return {
      backend, // Fish Audio S2 readiness — NOT plomtts /health, which is a static lie
      voices: { total: voiceCount, selectable },
      politenessGapMs: gate.currentGapMs,
      version: env.APP_VERSION,
    };
  });

  /**
   * Escape hatch only — NOT part of the normal flow.
   *
   * The widget URL is permanent by design; there is no rotation UI. This exists
   * for the one case that actually warrants it: the URL leaked somewhere it
   * should not have. Issuing a new one immediately breaks the OBS source until
   * it is re-pasted, which is exactly why it is not a button anyone can hit by
   * accident.
   */
  app.post("/api/widget/reset", { preHandler: [requireSession, requireCsrf] }, async (req, reply) => {
    const channel = await prisma.channel.findUnique({
      where: { twitchUserId: req.session!.twitchUserId },
      select: { id: true },
    });
    if (!channel) return reply.code(404).send({ error: "no_channel" });
    const token = mintWidgetToken();
    await prisma.channel.update({ where: { id: channel.id }, data: { widgetToken: token } });
    recordEvent({ type: "dashboard.action", channelId: channel.id, props: { action: "widget_reset" } });
    return { url: `${env.PUBLIC_URL}/widget/#${token}` };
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

  /**
   * Overlay preview: show a silent sample card on the live OBS source so it can
   * be positioned and sized without spending bits or waiting on the GPU.
   *
   * Stored as an EXPIRY, not a flag. Left as a boolean it would eventually be
   * forgotten and sit on a live broadcast; this lapses on its own. It also
   * survives the widget reloads the streamer triggers while resizing.
   */
  app.post<{ Body: { on?: boolean; minutes?: number } }>(
    "/api/overlay/preview",
    { preHandler: [requireSession, requireCsrf] },
    async (req, reply) => {
      const channel = await prisma.channel.findUnique({
        where: { twitchUserId: req.session!.twitchUserId },
        select: { id: true },
      });
      if (!channel) return reply.code(404).send({ error: "no_channel" });

      const on = Boolean(req.body?.on);
      const minutes = Math.min(60, Math.max(1, Number(req.body?.minutes ?? 15)));
      const until = on ? new Date(Date.now() + minutes * 60_000) : null;

      await prisma.channelSettings.update({
        where: { channelId: channel.id },
        data: { previewUntil: until },
      });
      bus.broadcast(channel.id, {
        type: "preview",
        on,
        until: until?.getTime(),
        ...(on ? { item: await buildPreviewItem(channel.id) } : {}),
      });
      recordEvent({
        type: "dashboard.action",
        channelId: channel.id,
        props: { action: on ? "preview_on" : "preview_off" },
      });
      return { on, until: until?.getTime() ?? null };
    },
  );

  /**
   * Live overlay tweaks. Applied to the running OBS source over SSE, so the
   * streamer can resize the card mid-stream without touching OBS.
   */
  app.patch<{ Body: Record<string, unknown> }>(
    "/api/settings/overlay",
    { preHandler: [requireSession, requireCsrf] },
    async (req, reply) => {
      const channel = await prisma.channel.findUnique({
        where: { twitchUserId: req.session!.twitchUserId },
        include: { settings: true },
      });
      if (!channel?.settings) return reply.code(404).send({ error: "no_channel" });

      const body = req.body ?? {};
      const current = (channel.settings.overlay as Record<string, unknown>) ?? {};
      const next: Record<string, unknown> = { ...current };

      // Allowlist + clamp. This JSON reaches a browser source rendering on a
      // live broadcast; an unbounded scale would blank the overlay.
      const num = (k: string, lo: number, hi: number) => {
        if (typeof body[k] === "number" && Number.isFinite(body[k])) {
          next[k] = Math.min(hi, Math.max(lo, body[k] as number));
        }
      };
      const bool = (k: string) => {
        if (typeof body[k] === "boolean") next[k] = body[k];
      };
      num("scale", 0.5, 3);
      num("maxWidthRem", 20, 90);
      num("padRem", 0, 10);
      num("lines", 1, 20);
      bool("showText");
      bool("showAvatar");
      bool("showAuthor");
      if (typeof body.anchor === "string" && /^[tmb][lcr]$/.test(body.anchor)) next.anchor = body.anchor;

      const saved = await prisma.channelSettings.update({
        where: { channelId: channel.id },
        data: { overlay: next as Prisma.InputJsonValue },
      });
      // Push the resolved settings, not a bare "something changed": the SSE
      // event name is the bus type, so a payload-free notification could never
      // reach the widget's `settings` handler and live tweaks only landed on
      // reload.
      bus.broadcast(channel.id, {
        type: "settings",
        settings: overlaySettings(saved.overlay as Record<string, unknown>, {
          volume: saved.volume,
          interItemGapMs: saved.interItemGapMs,
        }),
      });
      return { overlay: next };
    },
  );

  /** Past messages — played, skipped, failed, expired, rejected. */
  app.get<{ Querystring: { limit?: string } }>(
    "/api/history",
    { preHandler: requireSession },
    async (req, reply) => {
      const channel = await prisma.channel.findUnique({
        where: { twitchUserId: req.session!.twitchUserId },
        select: { id: true },
      });
      if (!channel) return reply.code(404).send({ error: "no_channel" });
      const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 50)));
      const items = await prisma.message.findMany({
        where: {
          channelId: channel.id,
          status: { in: ["PLAYED", "SKIPPED", "FAILED", "EXPIRED", "REJECTED"] },
        },
        orderBy: { seq: "desc" },
        take: limit,
        select: {
          id: true, status: true, text: true, voiceId: true, bits: true,
          requesterDisplayName: true, isAnonymous: true, rejectionReason: true,
          truncated: true, durationSec: true, createdAt: true,
          finishedAt: true, priority: true,
        },
      });
      return { items };
    },
  );

  /**
   * Bits: this session, today, and lifetime.
   *
   * "Session" means since the channel last went live. When we have never seen a
   * stream.online we report sessionKnown:false rather than inventing a window —
   * a number the streamer cannot reconcile is worse than no number.
   */
  app.get("/api/stats", { preHandler: requireSession }, async (req, reply) => {
    const channel = await prisma.channel.findUnique({
      where: { twitchUserId: req.session!.twitchUserId },
      select: { id: true, lifetimeBits: true, streamSessionStartedAt: true, isLive: true },
    });
    if (!channel) return reply.code(404).send({ error: "no_channel" });

    const since = channel.streamSessionStartedAt;
    const dayStart = new Date();
    dayStart.setHours(0, 0, 0, 0);

    const [sessionAgg, todayAgg, allAgg] = await Promise.all([
      since
        ? prisma.message.aggregate({
            where: { channelId: channel.id, createdAt: { gte: since } },
            _sum: { bits: true },
            _count: { _all: true },
          })
        : Promise.resolve(null),
      prisma.message.aggregate({
        where: { channelId: channel.id, createdAt: { gte: dayStart } },
        _sum: { bits: true },
        _count: { _all: true },
      }),
      prisma.message.aggregate({
        where: { channelId: channel.id },
        _sum: { bits: true },
        _count: { _all: true },
      }),
    ]);

    return {
      isLive: channel.isLive,
      sessionKnown: Boolean(since),
      sessionStartedAt: since,
      session: { bits: sessionAgg?._sum.bits ?? 0, messages: sessionAgg?._count._all ?? 0 },
      today: { bits: todayAgg._sum.bits ?? 0, messages: todayAgg._count._all },
      lifetime: {
        // The counter is authoritative; the sum is a cross-check that will
        // drift low once old rows are pruned.
        bits: Math.max(channel.lifetimeBits, allAgg._sum.bits ?? 0),
        messages: allAgg._count._all,
      },
    };
  });

  /** Pause / resume queue processing. The streamer's kill switch. */
  app.post<{ Body: { enabled?: boolean } }>(
    "/api/queue/enabled",
    { preHandler: [requireSession, requireCsrf] },
    async (req, reply) => {
      const channel = await prisma.channel.findUnique({
        where: { twitchUserId: req.session!.twitchUserId },
        select: { id: true },
      });
      if (!channel) return reply.code(404).send({ error: "no_channel" });
      const enabled = Boolean(req.body?.enabled);
      await prisma.channelSettings.update({
        where: { channelId: channel.id },
        data: { queueEnabled: enabled },
      });
      // Tell the widget immediately: on resume it should look for work rather
      // than wait for its next idle poll.
      bus.broadcast(channel.id, enabled ? { type: "wake", reason: "resumed" } : { type: "queue-changed" });
      recordEvent({
        type: "dashboard.action",
        channelId: channel.id,
        actorId: req.session!.twitchUserId,
        props: { action: enabled ? "resume" : "pause" },
      });
      return { queueEnabled: enabled };
    },
  );

  /** Skip the currently playing / next queued item. */
  app.post<{ Params: { id: string } }>(
    "/api/messages/:id/skip",
    { preHandler: [requireSession, requireCsrf] },
    async (req, reply) => {
      const channel = await prisma.channel.findUnique({
        where: { twitchUserId: req.session!.twitchUserId },
        select: { id: true },
      });
      if (!channel) return reply.code(404).send({ error: "no_channel" });
      // The server owns playback, so a skip is just a state change plus a stop
      // pushed to every listener.
      const n = await skipCurrent(channel.id, req.params.id);
      recordEvent({ type: "message.skipped", channelId: channel.id, messageId: req.params.id, props: { by: "streamer" } });
      return { skipped: n };
    },
  );

  /**
   * Replay: put a finished message back at the FRONT of the queue.
   *
   * Audio is content-addressed, so if the asset still exists this is instant
   * and costs no GPU. If it was evicted we requeue as PENDING and regenerate.
   */
  app.post<{ Params: { id: string } }>(
    "/api/messages/:id/replay",
    { preHandler: [requireSession, requireCsrf] },
    async (req, reply) => {
      const channel = await prisma.channel.findUnique({
        where: { twitchUserId: req.session!.twitchUserId },
        select: { id: true },
      });
      if (!channel) return reply.code(404).send({ error: "no_channel" });

      const msg = await prisma.message.findFirst({
        where: { id: req.params.id, channelId: channel.id },
      });
      if (!msg) return reply.code(404).send({ error: "not_found" });
      if (msg.redactedAt) return reply.code(410).send({ error: "redacted" });

      const top = await prisma.message.aggregate({
        where: { channelId: channel.id, status: { in: ["PENDING", "HELD", "GENERATING", "READY", "PLAYING"] } },
        _max: { priority: true },
      });
      const priority = (top._max.priority ?? 0) + 1;

      await prisma.message.update({
        where: { id: msg.id },
        data: {
          // Always regenerate. Audio is no longer content-addressed or reused,
          // so a replay is a genuinely new take rather than the same clip —
          // and a replay can never resurrect a degenerate generation.
          status: "PENDING",
          audioId: null,
          mediaKey: null,
          durationSec: null,
          attempts: 0,
          priority,
          expiresAt: new Date(Date.now() + 10 * 60_000),
          finishedAt: null,
          error: null,
        },
      });
      bus.broadcast(channel.id, { type: "wake", reason: "bumped" });
      bus.broadcast(channel.id, { type: "queue-changed" });
      recordEvent({ type: "dashboard.action", channelId: channel.id, props: { action: "replay" } });
      return { replayed: true, regenerating: true, priority };
    },
  );

  /** Admin-only: every cached voice, including the hidden ones. */
  app.get("/api/voices/policy", { preHandler: requireSession }, async (req, reply) => {
    if (!req.session!.isAdmin) return reply.code(403).send({ error: "admin_only" });
    const rows = await prisma.voice.findMany({ orderBy: [{ hidden: "asc" }, { name: "asc" }] });
    return {
      voices: rows.map((v) => ({ id: v.id, name: v.name, hidden: v.hidden, available: v.available })),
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
