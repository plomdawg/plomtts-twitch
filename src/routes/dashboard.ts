import fs from "node:fs";
import type { FastifyInstance } from "fastify";
import { prisma } from "../db.js";
import type { Prisma } from "../generated/prisma/index.js";
import { requireSession, requireCsrf } from "../plugins/session.js";
import { channelScope, guardChannelScope } from "./scope.js";
import { listSelectableVoices, syncVoices, randomSelectableVoice } from "../tts/voices.js";
import { gate } from "../tts/gate.js";
import { probeBackend } from "../tts/client.js";
import { env } from "../env.js";
import { recordEvent } from "../analytics/events.js";
import { getAvatar } from "../tts/avatars.js";
import { widgetPresence, widgetViewport, buildPreviewItem, previewState, overlaySettings } from "./widget.js";
import { absPath, canReuseAudio, newMediaKey } from "../tts/store.js";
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

/**
 * Replace the internal asset id with a boolean the UI can render.
 *
 * The dashboard only needs to know whether Replay will reuse this row's clip or
 * have to regenerate; the asset id itself is an implementation detail and the
 * widget audio route is keyed on mediaKey anyway.
 */
function withHasAudio<T extends { audioId: string | null }>(
  m: T,
): Omit<T, "audioId"> & { hasAudio: boolean } {
  const { audioId, ...rest } = m;
  return { ...rest, hasAudio: audioId !== null };
}

export default async function dashboardRoutes(app: FastifyInstance): Promise<void> {
  /**
   * `?channel=<login>` — admin-only override of "whose dashboard is this".
   * Instance-level so it also covers routes added to this plugin later; see
   * scope.ts for why a non-admin gets a 403 rather than their own data.
   */
  app.addHook("preHandler", guardChannelScope);

  // ── voices ──
  // Served from the Postgres mirror, never proxied live: plomtts GET /voices
  // blocks behind any in-flight generation and would hang the picker for 45s.
  app.get("/api/voices", async () => ({ voices: await listSelectableVoices() }));

  app.post(
    "/api/voices/refresh",
    { preHandler: [requireSession, requireCsrf] },
    async (req, reply) => {
      // Authenticated is not authorized. Anyone can complete the Twitch OAuth
      // flow, and this endpoint enters the shared plomtts gate — the one door
      // in front of the server that also drives the house's voice assistant.
      // Every other route here authorizes incidentally by resolving the
      // caller's own channel; this one had no lookup at all.
      const channel = await prisma.channel.findFirst({
        where: channelScope(req.session!, req.query),
        select: { id: true },
      });
      if (!channel) return reply.code(404).send({ error: "no_channel" });
      return syncVoices();
    },
  );

  /**
   * Avatar proxy. Always returns an image — a 404 renders as a broken-image
   * icon, and this is displayed ON STREAM. Falls back to a deterministic
   * monogram so a voice dir without a png still looks intentional.
   */
  app.get<{ Params: { voiceId: string } }>("/api/voices/:voiceId/avatar", async (req, reply) => {
    // `hidden: false` is NOT optional here. This route is unauthenticated, and
    // hiddenVoices.ts names its entries in a PUBLIC repo with the comment that
    // they are private people who did not sign up for a Twitch audience — so
    // the ids needed to request them are published. The filter is applied in
    // listSelectableVoices() and in the parser's candidate set; this was the
    // one place it was missed, and it served their photo to anyone who asked.
    // A hidden voice now falls through to the monogram like any unknown id.
    const voice = await prisma.voice.findFirst({
      where: { id: req.params.voiceId, hidden: false },
    });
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
    const channel = await prisma.channel.findFirst({
      where: channelScope(req.session!, req.query),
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
        // Derived, not stored: nothing to issue, rotate or leak.
        widgetUrl: `${env.PUBLIC_URL}/widget/${channel.login}`,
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
    const channel = await prisma.channel.findFirst({
      where: channelScope(req.session!, req.query),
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
        // Not returned as-is — mapped to the hasAudio boolean below. The
        // dashboard needs to know whether Replay will reuse this row's clip or
        // regenerate, so it can label the button accordingly.
        audioId: true,
      },
    });
    return { items: items.map(withHasAudio) };
  });

  // ── status strip ──
  app.get("/api/status", async () => {
    const backend = await backendStatus();
    const [voiceCount, selectable] = await Promise.all([
      prisma.voice.count({ where: { available: true } }),
      prisma.voice.count({ where: { available: true, hidden: false } }),
    ]);
    return {
      backend, // OmniVoice worker readiness — NOT plomtts /health, which is a static lie
      voices: { total: voiceCount, selectable },
      politenessGapMs: gate.currentGapMs,
      version: env.APP_VERSION,
    };
  });

  /** Dashboard "Test" button — bypasses the bits minimum, still normalized. */
  app.post<{ Body: { text?: string; voiceId?: string } }>(
    "/api/test-message",
    { preHandler: [requireSession, requireCsrf] },
    async (req, reply) => {
      const channel = await prisma.channel.findFirst({
        where: channelScope(req.session!, req.query),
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
  app.post<{ Body: { on?: boolean; minutes?: number; voiceId?: string } }>(
    "/api/overlay/preview",
    { preHandler: [requireSession, requireCsrf] },
    async (req, reply) => {
      const channel = await prisma.channel.findFirst({
        where: channelScope(req.session!, req.query),
        select: { id: true },
      });
      if (!channel) return reply.code(404).send({ error: "no_channel" });

      const on = Boolean(req.body?.on);
      const minutes = Math.min(60, Math.max(1, Number(req.body?.minutes ?? 15)));
      const until = on ? new Date(Date.now() + minutes * 60_000) : null;

      /**
       * Resolve the voice HERE, once, on the way in.
       *
       * The dashboard sends whatever its voice dropdown holds. A concrete id is
       * honoured if it is still selectable; anything else — the "Random"
       * sentinel, an unknown id, a voice that has since gone hidden — becomes a
       * fresh random pick. Resolving at toggle-on rather than at render time is
       * what makes "a new random each time you switch it on" true while keeping
       * the card stable across the widget reloads that resizing an OBS source
       * causes.
       *
       * No 400 for an unrecognised id: this is a positioning aid, and showing
       * some voice always beats erroring out of a preview.
       */
      const requested = typeof req.body?.voiceId === "string" ? req.body.voiceId : "";
      const explicit = requested
        ? await prisma.voice.findFirst({
            where: { id: requested, available: true, hidden: false },
            select: { id: true },
          })
        : null;
      const previewVoiceId = on ? explicit?.id ?? (await randomSelectableVoice())?.id ?? null : null;

      await prisma.channelSettings.update({
        where: { channelId: channel.id },
        data: { previewUntil: until, previewVoiceId },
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
      return { on, until: until?.getTime() ?? null, voiceId: previewVoiceId };
    },
  );

  /**
   * Channel settings the streamer actually needs to change.
   *
   * Deliberately a tight allowlist rather than a passthrough: this row also
   * holds the moderation switches, and a generic "PATCH whatever you send" over
   * a table that gates what a live broadcast says out loud is not a shape worth
   * having. Extend it a field at a time.
   */
  app.patch<{ Body: { minBits?: number; bitsMode?: string } }>(
    "/api/settings",
    { preHandler: [requireSession, requireCsrf] },
    async (req, reply) => {
      const channel = await prisma.channel.findFirst({
        where: channelScope(req.session!, req.query),
        select: { id: true },
      });
      if (!channel) return reply.code(404).send({ error: "no_channel" });

      const data: { minBits?: number; bitsMode?: "AT_LEAST" | "EXACT" } = {};

      if (req.body?.minBits !== undefined) {
        const n = Number(req.body.minBits);
        if (!Number.isFinite(n)) return reply.code(400).send({ error: "bad_min_bits" });
        // Floor of 1, not 0: at 0 an AT_LEAST comparison admits every chat
        // message that reaches ingest, which would put unpaid chat on the GPU.
        data.minBits = Math.min(1_000_000, Math.max(1, Math.round(n)));
      }
      if (req.body?.bitsMode !== undefined) {
        if (req.body.bitsMode !== "AT_LEAST" && req.body.bitsMode !== "EXACT") {
          return reply.code(400).send({ error: "bad_bits_mode" });
        }
        data.bitsMode = req.body.bitsMode;
      }
      if (Object.keys(data).length === 0) return reply.code(400).send({ error: "nothing_to_update" });

      const updated = await prisma.channelSettings.update({
        where: { channelId: channel.id },
        data,
        select: { minBits: true, bitsMode: true },
      });
      recordEvent({
        type: "dashboard.action",
        channelId: channel.id,
        // Bounded values only — the threshold goes in `value`, never a free-text prop.
        value: updated.minBits,
        props: { action: "settings", mode: updated.bitsMode },
      });
      return updated;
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
      const channel = await prisma.channel.findFirst({
        where: channelScope(req.session!, req.query),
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
      const channel = await prisma.channel.findFirst({
        where: channelScope(req.session!, req.query),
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
          audioId: true,
        },
      });
      return { items: items.map(withHasAudio) };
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
    const channel = await prisma.channel.findFirst({
      where: channelScope(req.session!, req.query),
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
      const channel = await prisma.channel.findFirst({
        where: channelScope(req.session!, req.query),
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
      const channel = await prisma.channel.findFirst({
        where: channelScope(req.session!, req.query),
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
   * Local preview: stream a message's own clip to the DASHBOARD, not to stream.
   *
   * Replay is "say it again on stream"; this is "let me hear it first". It
   * touches no queue state, broadcasts nothing on the bus and never enters the
   * plomtts gate — it is a plain read of the file this message already
   * produced, so it costs no GPU and no viewer hears it.
   *
   * Keyed on the message id under `channelScope`, NOT on mediaKey like the
   * widget route next to it: that route authorizes with the widget cookie,
   * which a dashboard session does not carry, and an admin viewing another
   * channel with `?channel=` has to be able to preview that channel's audio.
   */
  app.get<{ Params: { id: string } }>(
    "/api/messages/:id/audio.mp3",
    { preHandler: requireSession },
    async (req, reply) => {
      const channel = await prisma.channel.findFirst({
        where: channelScope(req.session!, req.query),
        select: { id: true },
      });
      if (!channel) return reply.code(404).send({ error: "no_channel" });

      const msg = await prisma.message.findFirst({
        where: { id: req.params.id, channelId: channel.id },
        select: { redactedAt: true, audio: { select: { path: true } } },
      });
      if (!msg) return reply.code(404).send({ error: "not_found" });
      // Same 410 the replay route gives: a redacted row may still have bytes on
      // disk until the reaper runs, and "withdrawn" is not "never existed".
      if (msg.redactedAt) return reply.code(410).send({ error: "redacted" });
      if (!msg.audio) return reply.code(404).send({ error: "no_audio" });

      const file = absPath(msg.audio.path);
      // `hasAudio` on the row the button was drawn from only says the AudioAsset
      // ROW exists; housekeep() can have unlinked the file since that poll.
      if (!fs.existsSync(file)) return reply.code(404).send({ error: "audio_missing" });

      return reply
        .header("content-type", "audio/mpeg")
        .header("content-length", fs.statSync(file).size)
        // Deliberately weaker than the widget route's `immutable, max-age=3600`.
        // That one is keyed on a single-use mediaKey; this one is keyed on the
        // message id, which SURVIVES a Re-queue onto fresh bytes — cache it hard
        // and the streamer previews the take they just replaced.
        .header("cache-control", "private, no-store")
        .send(fs.createReadStream(file));
    },
  );

  /**
   * Replay: put a finished message back at the FRONT of the queue.
   *
   * If this message's own clip is still on disk, replay reuses it: straight to
   * READY, instant, no GPU, and the stream hears exactly what it heard before.
   * That is per-message reuse, NOT the content-addressed cache that was removed
   * — an asset is bound to the one message that generated it, so a degenerate
   * take can never be resurrected for a different phrase, and two viewers
   * cheering identical text still get two distinct takes.
   *
   * If there is no clip — skipped before generation, FAILED, EXPIRED, or the
   * asset was evicted — we requeue as PENDING and regenerate. The dashboard
   * labels that case "Re-queue" rather than "Replay" off the `hasAudio` flag on
   * the queue/history rows, so the button says what it will actually do.
   */
  app.post<{ Params: { id: string } }>(
    "/api/messages/:id/replay",
    { preHandler: [requireSession, requireCsrf] },
    async (req, reply) => {
      const channel = await prisma.channel.findFirst({
        where: channelScope(req.session!, req.query),
        select: { id: true },
      });
      if (!channel) return reply.code(404).send({ error: "no_channel" });

      const msg = await prisma.message.findFirst({
        where: { id: req.params.id, channelId: channel.id },
        include: { audio: true },
      });
      if (!msg) return reply.code(404).send({ error: "not_found" });
      if (msg.redactedAt) return reply.code(410).send({ error: "redacted" });

      const reusable = canReuseAudio(msg, fs.existsSync);

      const top = await prisma.message.aggregate({
        where: { channelId: channel.id, status: { in: ["PENDING", "HELD", "GENERATING", "READY", "PLAYING"] } },
        _max: { priority: true },
      });
      const priority = (top._max.priority ?? 0) + 1;

      const common = {
        priority,
        expiresAt: new Date(Date.now() + 10 * 60_000),
        playStartedAt: null,
        finishedAt: null,
        error: null,
      };

      /**
       * Guarded, and restricted to rows that are actually FINISHED.
       *
       * This was a bare update() on a row fetched at any status, which made
       * two bad things reachable. Replaying a PLAYING row nulled its audioId
       * and mediaKey and set it PENDING, so advance() then saw nothing playing
       * and immediately started the NEXT message over the audio still running
       * in the browser — double audio on a live stream, which is exactly what
       * the deleted ChannelPlayer lease used to prevent. Replaying a
       * GENERATING row orphaned the in-flight GPU pass, because markReady()'s
       * `where status = GENERATING` then matched nothing and its return value
       * is never checked.
       *
       * REJECTED is deliberately excluded: replaying it would launder a
       * message past moderation, which is what an approve route is for.
       */
      const bumped = await prisma.message.updateMany({
        where: { id: msg.id, status: { in: ["PLAYED", "SKIPPED", "FAILED", "EXPIRED"] } },
        data: reusable
          ? {
              // Keep audioId / mediaKey / durationSec: this row already points
              // at its own finished clip, so READY is the whole job. The player
              // picks it up on the next 500ms tick and `playable` is already
              // true. Reusing the mediaKey is deliberate — the widget audio
              // route serves `immutable, max-age=3600`, so an OBS source that
              // heard this within the hour replays it from its own HTTP cache.
              ...common,
              status: "READY",
              readyAt: new Date(),
            }
          : {
              ...common,
              status: "PENDING",
              audioId: null,
              mediaKey: null,
              durationSec: null,
              readyAt: null,
              attempts: 0,
              // A FAILED row can be carrying a retry-backoff stamp minutes into
              // the future, and claimNext() honours it — without this the
              // requeue silently sits there instead of jumping the queue.
              notBefore: null,
            },
      });
      if (bumped.count === 0) {
        return reply.code(409).send({ error: "not_replayable", status: msg.status });
      }

      let regenerating = !reusable;
      if (reusable) {
        // Now that the asset is genuinely being reused, LRU means something:
        // a clip the streamer replays often should outlive one it never does.
        await prisma.audioAsset
          .update({
            where: { id: msg.audioId! },
            data: { lastUsedAt: new Date(), useCount: { increment: 1 } },
          })
          .catch(() => undefined);

        // Eviction skips READY/PLAYING/GENERATING, so the row is safe from here
        // on — but housekeep() could have unlinked the file between the check
        // above and the update. Cheaper to look twice than to hand a live OBS
        // source a 404.
        if (!fs.existsSync(absPath(msg.audio!.path))) {
          await prisma.message.updateMany({
            where: { id: msg.id, status: "READY" },
            data: {
              status: "PENDING", audioId: null, mediaKey: null, durationSec: null,
              readyAt: null, attempts: 0, notBefore: null,
            },
          });
          regenerating = true;
        }
      }

      bus.broadcast(channel.id, { type: "wake", reason: "bumped" });
      bus.broadcast(channel.id, { type: "queue-changed" });
      recordEvent({
        type: "dashboard.action",
        channelId: channel.id,
        // `outcome`, not a new `cached` key: EventProps is a closed vocabulary
        // on purpose and this fits the existing bounded-enum slot.
        props: { action: "replay", outcome: regenerating ? "regenerated" : "cached" },
      });
      return { replayed: true, regenerating, priority };
    },
  );

  /**
   * Admin-only: every installed channel, so the dashboard can offer a switcher.
   * Public-ish profile fields only — no tokens, no viewer data, no message text.
   */
  app.get("/api/admin/channels", { preHandler: requireSession }, async (req, reply) => {
    if (!req.session!.isAdmin) return reply.code(403).send({ error: "admin_only" });
    const channels = await prisma.channel.findMany({
      orderBy: [{ isLive: "desc" }, { login: "asc" }],
      select: {
        id: true, login: true, displayName: true, status: true,
        isLive: true, profileImageUrl: true, lastEventAt: true,
      },
    });
    return { channels };
  });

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
