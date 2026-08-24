import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import fs from "node:fs";
import { randomBytes } from "node:crypto";
import { prisma } from "../db.js";
import { env } from "../env.js";
import { sha256, randomToken } from "../twitch/crypto.js";
import { bus, type BusEvent } from "../realtime/bus.js";
import { absPath } from "../tts/store.js";
import { recordEvent } from "../analytics/events.js";
import { channelLabel } from "../metrics/labels.js";
import { widgetLastHeartbeat, widgetPlayback, queueWait } from "../metrics/registry.js";
import { PROTOCOL_VERSION, type WidgetItem, type WidgetSettings } from "../contracts/index.js";

const WSID_COOKIE = "ttv_wsid";
const WSID_PATH = "/api/widget";
const SESSION_TTL_MS = 12 * 3_600_000;

/**
 * Live widget presence, per channel.
 *
 * This is the single most important operational fact for a streamer: a message
 * can be perfectly generated and still never make a sound because nothing is
 * connected to play it. Without it, "nothing happened" is indistinguishable
 * from "it's broken".
 *
 * The OPEN SSE CONNECTION is the liveness signal — not a timestamp. The first
 * version stamped a time on connect and on heartbeat, but heartbeats only fire
 * while an item is PLAYING, so an idle-but-connected widget aged out after 20s
 * and the dashboard wrongly reported "no widget connected". The connection set
 * is authoritative; `lastPingAt` only ages out a half-open socket whose close
 * event never fired, and it is refreshed by the 15s keepalive write, which
 * throws on a dead socket.
 */
interface WidgetConn {
  clientId: string;
  connectedAt: number;
  lastPingAt: number;
}
const connections = new Map<string, Map<string, WidgetConn>>();

export interface Viewport { w: number; h: number; dpr: number; obs: boolean; obsVersion: string | null }
/** Last viewport reported by a widget, per channel. */
const viewports = new Map<string, Viewport>();

function addConn(channelId: string, connId: string, clientId: string): void {
  let m = connections.get(channelId);
  if (!m) connections.set(channelId, (m = new Map()));
  m.set(connId, { clientId, connectedAt: Date.now(), lastPingAt: Date.now() });
}

function pingConn(channelId: string, connId: string): void {
  const c = connections.get(channelId)?.get(connId);
  if (c) c.lastPingAt = Date.now();
}

function dropConn(channelId: string, connId: string): void {
  connections.get(channelId)?.delete(connId);
}

/**
 * The sample card shown while overlay preview is on. Built from the channel's
 * real enabled voices so the avatar and the per-voice hue match what a genuine
 * message will look like — a preview in the wrong colour is worse than none.
 */
export async function buildPreviewItem(channelId: string): Promise<WidgetItem> {
  const settings = await prisma.channelSettings.findUnique({ where: { channelId } });
  const wanted = settings?.defaultVoiceId ?? null;
  const voice =
    (wanted ? await prisma.voice.findUnique({ where: { id: wanted } }) : null) ??
    (await prisma.voice.findFirst({
      where: { available: true, riskTag: "fictional" },
      orderBy: { name: "asc" },
    }));
  return {
    id: "preview",
    author: "YourViewer",
    isAnonymous: false,
    text: "This is what a message looks like on your stream.",
    voiceId: voice?.id ?? null,
    voiceName: voice?.name ?? null,
    avatarUrl: voice ? `/api/voices/${encodeURIComponent(voice.id)}/avatar` : null,
    durationSec: null,
  };
}

export async function previewState(channelId: string): Promise<{ on: boolean; until: number | null }> {
  const s = await prisma.channelSettings.findUnique({
    where: { channelId },
    select: { previewUntil: true },
  });
  const until = s?.previewUntil ?? null;
  const on = Boolean(until && until.getTime() > Date.now());
  return { on, until: on ? until!.getTime() : null };
}

export function widgetViewport(channelId: string): Viewport | null {
  return viewports.get(channelId) ?? null;
}

export function widgetPresence(channelId: string, staleMs: number): {
  connected: boolean;
  count: number;
  lastSeenMsAgo: number | null;
  connectedForMs: number | null;
} {
  const m = connections.get(channelId);
  if (!m || m.size === 0) return { connected: false, count: 0, lastSeenMsAgo: null, connectedForMs: null };
  const now = Date.now();
  // Two and a half missed keepalives (ping is every 15s). The socket close
  // handler is the primary signal and fires immediately; this only catches a
  // half-open socket whose close never arrived, so it should be tight enough
  // that the dashboard does not claim "connected" for a minute after OBS shuts.
  const cutoff = Math.max(staleMs, 40_000);
  let count = 0;
  let newest = 0;
  let oldestConnect = Infinity;
  for (const [id, c] of m) {
    if (now - c.lastPingAt > cutoff) m.delete(id);
    else {
      count++;
      newest = Math.max(newest, c.lastPingAt);
      oldestConnect = Math.min(oldestConnect, c.connectedAt);
    }
  }
  return {
    connected: count > 0,
    count,
    lastSeenMsAgo: newest ? now - newest : null,
    connectedForMs: Number.isFinite(oldestConnect) ? now - oldestConnect : null,
  };
}

/** widget session id -> channel. In-memory: a restart just re-exchanges. */
const sessions = new Map<string, { channelId: string; clientId: string; role: "player" | "observer"; expires: number }>();

export function mintWidgetToken(): { raw: string; hash: string; prefix: string } {
  // Crockford-ish base32, 128 bits. The wgt_ prefix makes a leaked token
  // greppable in logs and pastes.
  const raw = "wgt_" + randomBytes(16).toString("base64url").replace(/[-_]/g, "").slice(0, 26).toUpperCase();
  return { raw, hash: sha256(raw), prefix: raw.slice(0, 10) };
}

function overlaySettings(s: Record<string, unknown> | null | undefined, base: {
  volume: number; interItemGapMs: number;
}): WidgetSettings {
  const o = (s ?? {}) as Record<string, unknown>;
  const num = (k: string, d: number) => (typeof o[k] === "number" ? (o[k] as number) : d);
  const bool = (k: string, d: boolean) => (typeof o[k] === "boolean" ? (o[k] as boolean) : d);
  return {
    volume: base.volume,
    interItemGapMs: base.interItemGapMs,
    showText: bool("showText", true),
    showAvatar: bool("showAvatar", true),
    showAuthor: bool("showAuthor", true),
    anchor: (typeof o.anchor === "string" ? o.anchor : "bl") as WidgetSettings["anchor"],
    scale: num("scale", 1),
    maxWidthRem: num("maxWidthRem", 45),
    padRem: num("padRem", 2.5),
    lines: num("lines", 6),
    theme: typeof o.theme === "string" ? o.theme : "default",
  };
}

async function requireWidget(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const sid = req.cookies[WSID_COOKIE];
  const s = sid ? sessions.get(sid) : undefined;
  if (!s || s.expires < Date.now()) {
    await reply.code(401).send({ error: "widget_session_expired" });
    return;
  }
  (req as unknown as { widget: typeof s }).widget = s;
}

const widgetOf = (req: FastifyRequest) =>
  (req as unknown as { widget: { channelId: string; clientId: string; role: "player" | "observer" } }).widget;

export default async function widgetRoutes(app: FastifyInstance): Promise<void> {
  /**
   * Exchange the URL-fragment token for an httpOnly cookie.
   * The token arrives in the BODY, never a query param: a fragment never
   * reaches the server at all, and a body does not land in the access log.
   */
  app.post<{ Body: { token?: string; viewport?: Partial<Viewport> } }>("/api/widget/session", async (req, reply) => {
    const token = req.body?.token;
    if (!token || typeof token !== "string") {
      return reply.code(400).send({ error: "missing_token" });
    }
    const hash = sha256(token);
    const channel = await prisma.channel.findFirst({
      where: {
        OR: [
          { widgetTokenHash: hash },
          // Grace window after a rotation — never dead-air a live stream
          // because someone clicked rotate mid-broadcast.
          { widgetPrevTokenHash: hash, widgetPrevExpiresAt: { gt: new Date() } },
        ],
      },
      include: { settings: true },
    });
    if (!channel) return reply.code(401).send({ error: "bad_token" });

    const preview = String((req.query as Record<string, unknown>)?.preview ?? "") === "1";
    const sid = randomToken(24);
    const clientId = randomToken(8);
    // preview=1 is enforced HERE, not in the client: one wrong URL in a preview
    // iframe must not be able to steal playback from the live stream.
    const role: "player" | "observer" = preview ? "observer" : "player";
    sessions.set(sid, { channelId: channel.id, clientId, role, expires: Date.now() + SESSION_TTL_MS });

    reply.setCookie(WSID_COOKIE, sid, {
      path: WSID_PATH,
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      maxAge: SESSION_TTL_MS / 1000,
    });
    await prisma.channel.update({
      where: { id: channel.id },
      data: { widgetLastSeenAt: new Date(), widgetLastSeenIp: req.ip },
    });
    const vp = req.body?.viewport;
    if (vp && Number.isFinite(vp.w) && Number.isFinite(vp.h)) {
      viewports.set(channel.id, {
        w: Math.round(vp.w as number),
        h: Math.round(vp.h as number),
        dpr: Number(vp.dpr) || 1,
        obs: Boolean(vp.obs),
        obsVersion: typeof vp.obsVersion === "string" ? vp.obsVersion : null,
      });
    }
    recordEvent({ type: "widget.connected", channelId: channel.id });

    return {
      v: PROTOCOL_VERSION,
      clientId,
      role,
      channel: { login: channel.login, displayName: channel.displayName },
      leaseTtlMs: env.LEASE_TTL_MS,
      heartbeatMs: env.HEARTBEAT_MS,
      settings: overlaySettings(channel.settings?.overlay as Record<string, unknown>, {
        volume: channel.settings?.volume ?? 1,
        interItemGapMs: channel.settings?.interItemGapMs ?? 350,
      }),
    };
  });

  /** SSE. A doorbell, not a delivery truck. */
  app.get("/api/widget/stream", { preHandler: requireWidget }, async (req, reply) => {
    const { channelId } = widgetOf(req);
    req.socket.setTimeout(0);
    req.socket.setNoDelay(true);
    req.socket.setKeepAlive(true, 30_000);

    reply.raw.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      // no-transform so nothing downstream recompresses and buffers the stream.
      "cache-control": "no-cache, no-store, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    reply.raw.write("retry: 3000\n\n");

    const send = (type: string, data: unknown) => {
      reply.raw.write(`event: ${type}\ndata: ${JSON.stringify({ v: PROTOCOL_VERSION, ts: Date.now(), ...(data as object) })}\n\n`);
    };
    send("hello", { channelId });
    // A widget reloads every time the source is resized, which is exactly when
    // preview is in use — so replay the current state on connect rather than
    // waiting for the next toggle.
    void previewState(channelId).then(async (p) => {
      if (!p.on) return;
      send("preview", { on: true, until: p.until, item: await buildPreviewItem(channelId) });
    });

    const { clientId } = widgetOf(req);
    const connId = randomToken(8);
    addConn(channelId, connId, clientId);
    const off = bus.subscribe(channelId, (e: BusEvent) => send(e.type, e));
    // A NAMED ping, not a `: comment` line — comments fire no JS event, so a
    // client stall watchdog would never be reset by them.
    const hb = setInterval(() => {
      // A NAMED ping, not a `: comment` line — comments fire no JS event, so a
      // client stall watchdog would never be reset by them. The write also
      // doubles as the liveness probe.
      if (reply.raw.destroyed || reply.raw.writableEnded) {
        clearInterval(hb);
        dropConn(channelId, connId);
        return;
      }
      try {
        send("ping", {});
        pingConn(channelId, connId);
      } catch {
        clearInterval(hb);
        dropConn(channelId, connId);
      }
    }, 15_000);

    let torndown = false;
    const teardown = () => {
      if (torndown) return;
      torndown = true;
      clearInterval(hb);
      off();
      dropConn(channelId, connId);
      recordEvent({ type: "widget.disconnected", channelId });
    };
    // Listen on both halves: depending on how the peer goes away (browser
    // close, proxy timeout, network drop) only one of these may fire.
    req.raw.on("close", teardown);
    req.raw.on("aborted", teardown);
    reply.raw.on("close", teardown);
    reply.raw.on("error", teardown);
    return reply;
  });

  /**
   * Claim the next ready item. Two locks: the per-channel playback floor, then
   * the item itself with FOR UPDATE SKIP LOCKED.
   */
  app.post("/api/widget/claim", { preHandler: requireWidget }, async (req, reply) => {
    const { channelId, clientId, role } = widgetOf(req);
    if (role !== "player") return reply.code(403).send({ error: "observer" });

    const settings = await prisma.channelSettings.findUnique({ where: { channelId } });
    if (!settings?.queueEnabled || !settings.enabled) return reply.code(423).send({ error: "paused" });

    const expires = new Date(Date.now() + env.LEASE_TTL_MS);
    const floor = await prisma.$queryRaw<{ owner: string }[]>`
      INSERT INTO "ChannelPlayer" ("channelId", owner, "acquiredAt", "expiresAt")
      VALUES (${channelId}, ${clientId}, now(), ${expires})
      ON CONFLICT ("channelId") DO UPDATE
        SET owner = EXCLUDED.owner,
            "expiresAt" = EXCLUDED."expiresAt",
            "acquiredAt" = CASE WHEN "ChannelPlayer".owner = EXCLUDED.owner
                                THEN "ChannelPlayer"."acquiredAt" ELSE now() END
        WHERE "ChannelPlayer"."expiresAt" < now() OR "ChannelPlayer".owner = EXCLUDED.owner
      RETURNING owner`;
    if (!floor[0]) {
      const held = await prisma.channelPlayer.findUnique({ where: { channelId } });
      return reply.code(409).send({ error: "floor_held", holder: held?.owner.slice(0, 4) ?? null });
    }

    const claimed = await prisma.$queryRaw<
      { id: string; text: string; voiceId: string | null; durationSec: number | null; mediaKey: string | null;
        requesterDisplayName: string | null; isAnonymous: boolean; leaseSeq: number; audioId: string | null; createdAt: Date }[]
    >`
      UPDATE "Message" m
         SET status = 'PLAYING',
             "leaseOwner" = ${clientId},
             "leaseSeq" = m."leaseSeq" + 1,
             "leaseExpiresAt" = ${expires},
             "playAttempts" = m."playAttempts" + 1,
             "playStartedAt" = COALESCE(m."playStartedAt", now())
       WHERE m.id = (
         SELECT q.id FROM "Message" q
          WHERE q."channelId" = ${channelId} AND q.status = 'READY' AND q."expiresAt" > now()
            -- Convergence guard: an item whose audio the browser cannot play
            -- would otherwise be re-claimed in a tight loop forever.
            AND q."playAttempts" < ${env.TTS_MAX_ATTEMPTS}
          ORDER BY q.priority DESC, q.seq ASC LIMIT 1 FOR UPDATE SKIP LOCKED
       )
      RETURNING m.id, m.text, m."voiceId", m."durationSec", m."mediaKey",
                m."requesterDisplayName", m."isAnonymous", m."leaseSeq", m."audioId", m."createdAt"`;

    const item = claimed[0];
    if (!item) return reply.code(204).send();

    const voice = item.voiceId
      ? await prisma.voice.findUnique({ where: { id: item.voiceId }, select: { name: true } })
      : null;

    queueWait.observe({ channel: channelLabel("") }, (Date.now() - item.createdAt.getTime()) / 1000);
    widgetPlayback.inc({ channel: channelLabel(""), outcome: "started" });

    const payload: WidgetItem & { audioUrl: string; leaseSeq: number; leaseTtlMs: number } = {
      id: item.id,
      // Display name only — never the viewer id, login, or bits amount. The
      // widget token lives in an OBS config that will end up on screen.
      author: item.isAnonymous ? null : item.requesterDisplayName,
      isAnonymous: item.isAnonymous,
      text: item.text,
      voiceId: item.voiceId,
      voiceName: voice?.name ?? null,
      avatarUrl: item.voiceId ? `/api/voices/${encodeURIComponent(item.voiceId)}/avatar` : null,
      durationSec: item.durationSec,
      audioUrl: `/api/widget/audio/${item.mediaKey}.mp3`,
      leaseSeq: item.leaseSeq,
      leaseTtlMs: env.LEASE_TTL_MS,
      ...(item.audioId ? {} : { textOnly: true }),
    };
    return payload;
  });

  app.post<{ Body: { itemId: string; leaseSeq: number; positionMs: number; audioUnlocked?: boolean; hidden?: boolean } }>(
    "/api/widget/heartbeat",
    { preHandler: requireWidget },
    async (req, reply) => {
      const { channelId, clientId } = widgetOf(req);
      const { itemId, leaseSeq, positionMs } = req.body ?? ({} as never);
      const expires = new Date(Date.now() + env.LEASE_TTL_MS);

      widgetLastHeartbeat.set({ channel: channelLabel("") }, Date.now() / 1000);
      await prisma.channelPlayer.updateMany({
        where: { channelId, owner: clientId },
        data: { expiresAt: expires },
      });

      const n = await prisma.message.updateMany({
        // leaseSeq gate: this is also how a "skip" reaches a widget whose SSE
        // stream happens to be dead.
        where: { id: itemId, leaseOwner: clientId, leaseSeq, status: "PLAYING" },
        data: { leaseExpiresAt: expires, playedMs: Math.max(0, Math.floor(positionMs || 0)) },
      });
      if (n.count === 0) return reply.code(409).send({ revoked: true, reason: "lease_lost" });
      return { ok: true };
    },
  );

  app.post<{ Body: { itemId: string; leaseSeq: number; outcome: string; playedMs?: number; error?: string } }>(
    "/api/widget/complete",
    { preHandler: requireWidget },
    async (req, reply) => {
      const { channelId, clientId } = widgetOf(req);
      const { itemId, leaseSeq, outcome, playedMs = 0, error } = req.body ?? ({} as never);

      const msg = await prisma.message.findUnique({ where: { id: itemId } });
      // Idempotent: a retried complete after a slow 200 must not fall through
      // and affect the NEXT item.
      if (!msg || msg.leaseOwner !== clientId || msg.leaseSeq !== leaseSeq) {
        return reply.code(204).send();
      }

      const total = (msg.durationSec ?? 0) * 1000;
      const nearlyDone = total > 0 && playedMs >= total * 0.9;
      const status =
        outcome === "played" || nearlyDone ? "PLAYED"
        : outcome === "skipped" ? "SKIPPED"
        // Count PLAYBACK attempts, not generation attempts: the audio exists,
        // the browser just could not play it.
        : outcome === "error" ? (msg.playAttempts >= env.TTS_MAX_ATTEMPTS ? "FAILED" : "READY")
        : "READY"; // "interrupted" → back in the queue

      await prisma.message.updateMany({
        where: { id: itemId, status: "PLAYING", leaseSeq },
        data: {
          status,
          playedMs: Math.max(msg.playedMs, Math.floor(playedMs)),
          finishedAt: ["PLAYED", "SKIPPED", "FAILED"].includes(status) ? new Date() : null,
          leaseOwner: null,
          leaseExpiresAt: null,
          ...(error ? { error: String(error).slice(0, 300) } : {}),
        },
      });

      widgetPlayback.inc({ channel: channelLabel(""), outcome: outcome === "played" ? "ended" : outcome });
      if (status === "PLAYED") {
        recordEvent({
          type: "message.played",
          channelId,
          messageId: itemId,
          value: playedMs / 1000,
          props: { voice: msg.voiceId ?? undefined },
        });
      }
      bus.broadcast(channelId, { type: "queue-changed" });
      if (status === "READY") bus.broadcast(channelId, { type: "wake", reason: "ready" });
      return reply.code(204).send();
    },
  );

  /**
   * Audio by opaque 128-bit media key. Never a client-supplied path: the key is
   * looked up in the DB and the path is derived server-side, so there is no
   * traversal surface at all.
   */
  app.get<{ Params: { key: string } }>("/api/widget/audio/:key.mp3", { preHandler: requireWidget }, async (req, reply) => {
    const { channelId } = widgetOf(req);
    const key = req.params.key;
    const msg = await prisma.message.findFirst({
      where: { mediaKey: key, channelId },
      include: { audio: true },
    });
    if (!msg?.audio) return reply.code(404).send({ error: "not_found" });

    const file = absPath(msg.audio.path);
    if (!fs.existsSync(file)) return reply.code(404).send({ error: "audio_missing" });

    return reply
      .header("content-type", "audio/mpeg")
      .header("accept-ranges", "bytes")
      // Content-addressed and single-use — safe to cache hard.
      .header("cache-control", "private, max-age=3600, immutable")
      .send(fs.createReadStream(file));
  });
}
