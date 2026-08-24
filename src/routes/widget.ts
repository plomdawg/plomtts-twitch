import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import fs from "node:fs";
import { randomBytes } from "node:crypto";
import { prisma } from "../db.js";
import { env } from "../env.js";
import { randomToken } from "../twitch/crypto.js";
import { bus, type BusEvent } from "../realtime/bus.js";
import { absPath } from "../tts/store.js";
import { recordEvent } from "../analytics/events.js";
import { randomSelectableVoice } from "../tts/voices.js";
import { channelLabel } from "../metrics/labels.js";
import { widgetLastHeartbeat, widgetPlayback, queueWait } from "../metrics/registry.js";
import { PROTOCOL_VERSION, type WidgetItem, type WidgetSettings } from "../contracts/index.js";

const WSID_COOKIE = "ttv_wsid";
const WSID_PATH = "/api/widget";
/**
 * Cookie lifetime. Long, deliberately: an OBS browser source runs unattended
 * for weeks, and an expiring widget cookie is indistinguishable from a broken
 * overlay. Nothing is protected by a short one — see requireWidget.
 */
const WSID_TTL_MS = 30 * 24 * 3_600_000;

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
  // previewVoiceId is resolved once at toggle-on, so this only READS it — it
  // must not reroll, or every widget reload during positioning would change the
  // voice under the streamer. `hidden: false` re-checked in case a voice became
  // private after the toggle. Null (or a since-hidden voice) picks one now.
  const wanted = settings?.previewVoiceId ?? null;
  const voice =
    (wanted ? await prisma.voice.findFirst({ where: { id: wanted, hidden: false } }) : null) ??
    (await randomSelectableVoice());
  return {
    id: "preview",
    author: "plomdawg",
    isAnonymous: false,
    text: "This is what a message looks like on your stream.",
    voiceId: voice?.id ?? null,
    voiceName: voice?.name ?? null,
    avatarUrl: voice ? `/api/voices/${encodeURIComponent(voice.id)}/avatar` : null,
    durationSec: null,
  };
}

export async function previewState(
  channelId: string,
): Promise<{ on: boolean; until: number | null; voiceId: string | null }> {
  const s = await prisma.channelSettings.findUnique({
    where: { channelId },
    select: { previewUntil: true, previewVoiceId: true },
  });
  const until = s?.previewUntil ?? null;
  const on = Boolean(until && until.getTime() > Date.now());
  return { on, until: on ? until!.getTime() : null, voiceId: on ? s?.previewVoiceId ?? null : null };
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

export function overlaySettings(s: Record<string, unknown> | null | undefined, base: {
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
    maxWidthRem: num("maxWidthRem", 60),
    padRem: num("padRem", 2.5),
    lines: num("lines", 6),
    theme: typeof o.theme === "string" ? o.theme : "default",
  };
}

/**
 * Resolve the widget's channel from a SIGNED cookie carrying the channel id.
 *
 * There is deliberately no session table and no in-memory Map. The previous
 * version kept sessions in a process-local Map, which meant every deploy
 * invalidated every widget cookie at once: /api/widget/stream then answered
 * 401, EventSource cannot read a status code so it only fires `onerror`, and
 * the client reconnected forever with the same dead cookie. The overlay went
 * permanently silent on every single restart until a human manually refreshed
 * the OBS source — and nothing anywhere reported it.
 *
 * A signed cookie is the right shape because a widget session carries no
 * authority: playback is broadcast, nothing can be claimed or consumed, and
 * anyone may open /widget/<login> regardless. The signature buys only the
 * ability to skip a DB lookup on a value the client would otherwise be free
 * to forge. Being self-describing, it survives a restart, which is the whole
 * point.
 */
async function requireWidget(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const raw = req.cookies[WSID_COOKIE];
  const unsigned = raw ? req.unsignCookie(raw) : null;
  if (!unsigned?.valid || !unsigned.value) {
    await reply.code(401).send({ error: "widget_session_expired" });
    return;
  }
  (req as unknown as { widget: { channelId: string } }).widget = { channelId: unsigned.value };
}

const widgetOf = (req: FastifyRequest) =>
  (req as unknown as { widget: { channelId: string } }).widget;

export default async function widgetRoutes(app: FastifyInstance): Promise<void> {
  /**
   * Exchange the URL-fragment token for an httpOnly cookie.
   * The token arrives in the BODY, never a query param: a fragment never
   * reaches the server at all, and a body does not land in the access log.
   */
  /**
   * Open a widget session for a channel, by login.
   *
   * There is no token. Playback is broadcast — every connected widget receives
   * every message and nothing can be claimed or consumed — so the only thing a
   * URL grants is the ability to watch what is already being said out loud on
   * the stream. A memorable /widget/<login> is worth more than a secret that
   * protects nothing and has to be managed.
   */
  app.post<{ Body: { login?: string; viewport?: Partial<Viewport> } }>(
    "/api/widget/session",
    // Writes a Channel row and an EventLog row per call. A widget opens one
    // session on boot and one per reconnect, so 20/min is far above any honest
    // use and still bounds the write amplification.
    { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } },
    async (req, reply) => {
    const login = String(req.body?.login ?? "").trim().toLowerCase();
    if (!login) return reply.code(400).send({ error: "missing_login" });

    const channel = await prisma.channel.findUnique({
      where: { login },
      include: { settings: true },
    });
    if (!channel) return reply.code(404).send({ error: "unknown_channel" });

    const preview = String((req.query as Record<string, unknown>)?.preview ?? "") === "1";
    // clientId is a label for logs and the presence record, not an identity —
    // nothing is looked up by it, so it is minted per call and never stored.
    const clientId = randomToken(8);
    // Playback is broadcast, so there is nothing to steal — a preview tab is
    // just another listener. The flag only suppresses mock cycling client-side.
    const role: "player" | "observer" = preview ? "observer" : "player";

    reply.setCookie(WSID_COOKIE, channel.id, {
      path: WSID_PATH,
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      // Signed, so the channel id can live in the cookie itself and survive a
      // restart. Unsigned would let anyone name any channel — which is not a
      // disclosure risk here (see requireWidget) but would make presence, the
      // one signal the streamer relies on, trivially forgeable from anywhere.
      signed: true,
      maxAge: WSID_TTL_MS / 1000,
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
      settings: overlaySettings(channel.settings?.overlay as Record<string, unknown>, {
        volume: channel.settings?.volume ?? 1,
        interItemGapMs: channel.settings?.interItemGapMs ?? 350,
      }),
    };
  },
  );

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

    const clientId = randomToken(8);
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

  /*
   * There is no claim / heartbeat / complete any more.
   *
   * Playback is server-driven and broadcast: every connected widget receives a
   * `play` event and renders it. Nothing is claimed, so nothing can be consumed
   * by the wrong browser, and a widget that dies mid-clip needs no lease reaper
   * — the server's clock moves on regardless.
   */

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
      // The key is single-use and never reassigned to different bytes, so it
      // is safe to cache hard — and a dashboard Replay reuses the same key on
      // purpose, so an OBS source that heard this within the hour plays it
      // straight from its own cache with no server read at all.
      .header("cache-control", "private, max-age=3600, immutable")
      .send(fs.createReadStream(file));
  });
}
