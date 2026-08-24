import WebSocket from "ws";
import { prisma } from "../db.js";
import { env } from "../env.js";
import { logger } from "../log/logger.js";
import { getBroadcasterToken } from "./tokens.js";
import { recordEvent } from "../analytics/events.js";
import { notify } from "../alerts/notify.js";
import { eventsubReceived, eventsubSubscriptions, eventsubLastNotification, eventsubReconnects, channelLive } from "../metrics/registry.js";
import { channelLabel } from "../metrics/labels.js";
import { handleEvent } from "../domain/ingest.js";

const WS_URL = "wss://eventsub.wss.twitch.tv/ws";
const HELIX = "https://api.twitch.tv/helix";

/** Desired subscriptions per channel. Additive: append to enable more triggers. */
const DESIRED = [
  { type: "channel.bits.use", version: "1" },
  { type: "channel.chat.message", version: "1" },
  { type: "stream.online", version: "1" },
  { type: "stream.offline", version: "1" },
] as const;

interface Session {
  ws: WebSocket;
  sessionId: string | null;
  keepaliveTimer: NodeJS.Timeout | null;
  closed: boolean;
}

export class EventSubClient {
  private session: Session | null = null;
  private backoffMs = 1_000;
  private stopping = false;
  private seen = new Map<string, number>(); // message id -> ts, for dedup

  constructor(
    private channelId: string,
    private broadcasterUserId: string,
    private channelLogin: string,
  ) {}

  start(): void {
    void this.connect(WS_URL);
  }

  stop(): void {
    this.stopping = true;
    this.session?.ws.close();
  }

  private async connect(url: string, isReconnect = false): Promise<void> {
    if (this.stopping) return;
    logger.info({ channel: this.channelLogin, isReconnect }, "eventsub connecting");

    const ws = new WebSocket(url);
    const prev = this.session;
    const session: Session = { ws, sessionId: null, keepaliveTimer: null, closed: false };

    ws.on("message", (raw) => void this.onMessage(session, prev, raw.toString()));

    ws.on("close", (code) => {
      session.closed = true;
      if (session.keepaliveTimer) clearTimeout(session.keepaliveTimer);
      if (this.session !== session || this.stopping) return;
      logger.warn({ code, channel: this.channelLogin }, "eventsub socket closed");
      eventsubReconnects.inc({ reason: String(code) });
      this.scheduleReconnect();
    });

    ws.on("error", (err) => {
      logger.warn({ err, channel: this.channelLogin }, "eventsub socket error");
    });

    if (!isReconnect) this.session = session;
    else this.pendingSession = session;
  }

  private pendingSession: Session | null = null;

  private scheduleReconnect(): void {
    const jitter = Math.random() * 0.3 + 0.85;
    const delay = Math.min(30_000, this.backoffMs) * jitter;
    this.backoffMs = Math.min(30_000, this.backoffMs * 2);
    setTimeout(() => void this.connect(WS_URL), delay).unref();
  }

  private async onMessage(session: Session, prev: Session | null, raw: string): Promise<void> {
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    const type = msg?.metadata?.message_type as string | undefined;
    const msgId = msg?.metadata?.message_id as string | undefined;

    // Reset the keepalive watchdog on ANY message.
    this.armKeepalive(session, msg?.payload?.session?.keepalive_timeout_seconds);

    switch (type) {
      case "session_welcome": {
        session.sessionId = msg.payload.session.id;
        this.backoffMs = 1_000;
        // Only after the NEW socket welcomes may the old one close — otherwise
        // events fall through the gap during a reconnect handoff.
        if (this.pendingSession === session) {
          this.session = session;
          this.pendingSession = null;
          prev?.ws.close();
          logger.info({ channel: this.channelLogin }, "eventsub reconnect handoff complete");
          return; // subscriptions carry over on a reconnect URL
        }
        await this.subscribeAll(session.sessionId!);
        return;
      }
      case "session_keepalive":
        return;
      case "session_reconnect": {
        const url = msg.payload.session.reconnect_url as string;
        logger.info({ channel: this.channelLogin }, "eventsub reconnect requested");
        eventsubReconnects.inc({ reason: "server_requested" });
        void this.connect(url, true);
        return;
      }
      case "revocation": {
        const sub = msg.payload.subscription;
        logger.error({ channel: this.channelLogin, subType: sub?.type, status: sub?.status }, "eventsub revoked");
        await prisma.eventSubSubscription
          .updateMany({
            where: { channelId: this.channelId, type: sub?.type },
            data: { status: sub?.status ?? "revoked", revokedAt: new Date(), revokeReason: sub?.status },
          })
          .catch(() => undefined);
        recordEvent({ type: "eventsub.revoked", channelId: this.channelId, props: { subType: sub?.type, reason: sub?.status } });
        eventsubSubscriptions.set({ channel: channelLabel(this.channelLogin), type: sub?.type ?? "?", status: sub?.status ?? "revoked" }, 1);
        await notify(
          "🛑 ttv: EventSub subscription revoked",
          `${sub?.type} revoked (${sub?.status}) for ${this.channelLogin}. Cheers will silently stop arriving.`,
        );
        return;
      }
      case "notification": {
        const subType = msg.payload.subscription?.type as string;
        // Delivery is at-least-once; a reconnect can redeliver.
        if (msgId) {
          const now = Date.now();
          if (this.seen.has(msgId)) {
            eventsubReceived.inc({ channel: channelLabel(this.channelLogin), event_type: subType, result: "duplicate" });
            return;
          }
          this.seen.set(msgId, now);
          if (this.seen.size > 2000) {
            for (const [k, t] of this.seen) if (now - t > 600_000) this.seen.delete(k);
          }
        }
        eventsubLastNotification.set({ channel: channelLabel(this.channelLogin) }, Date.now() / 1000);
        eventsubReceived.inc({ channel: channelLabel(this.channelLogin), event_type: subType, result: "accepted" });
        await prisma.channel
          .update({ where: { id: this.channelId }, data: { lastEventAt: new Date() } })
          .catch(() => undefined);

        if (subType === "stream.online" || subType === "stream.offline") {
          const live = subType === "stream.online";
          channelLive.set({ channel: channelLabel(this.channelLogin) }, live ? 1 : 0);
          await prisma.channel
            .update({
              where: { id: this.channelId },
              // Stamp the session start on going live so "this session" stats
              // measure an actual stream rather than an arbitrary window.
              data: live
                ? { isLive: true, streamSessionStartedAt: new Date() }
                : { isLive: false },
            })
            .catch(() => undefined);
          recordEvent({ type: live ? "stream.online" : "stream.offline", channelId: this.channelId });
          return;
        }

        try {
          await handleEvent(this.channelId, this.channelLogin, subType, msg.payload.event);
        } catch (err) {
          logger.error({ err, subType }, "event handler threw");
          eventsubReceived.inc({ channel: channelLabel(this.channelLogin), event_type: subType, result: "error" });
        }
        return;
      }
      default:
        logger.debug({ type }, "unhandled eventsub message type");
    }
  }

  private armKeepalive(session: Session, timeoutSec?: number): void {
    if (session.keepaliveTimer) clearTimeout(session.keepaliveTimer);
    // Twitch's keepalive default is 10s; allow 2 misses before assuming the
    // socket is half-open (CEF/NAT can hold a dead socket open for minutes).
    const ms = ((timeoutSec ?? 10) + 10) * 1000;
    session.keepaliveTimer = setTimeout(() => {
      if (session.closed) return;
      logger.warn({ channel: this.channelLogin }, "eventsub keepalive missed — forcing reconnect");
      eventsubReconnects.inc({ reason: "keepalive_timeout" });
      session.ws.terminate();
    }, ms).unref();
  }

  private async subscribeAll(sessionId: string): Promise<void> {
    const token = await getBroadcasterToken(this.channelId);
    if (!token || !env.TWITCH_CLIENT_ID) {
      logger.error({ channel: this.channelLogin }, "cannot subscribe — no broadcaster token");
      return;
    }
    for (const d of DESIRED) {
      // channel.chat.message needs BOTH ids, where user_id is the READING user.
      // Getting that wrong is a 403 with an unhelpful message.
      const condition: Record<string, string> =
        d.type === "channel.chat.message"
          ? { broadcaster_user_id: this.broadcasterUserId, user_id: this.broadcasterUserId }
          : { broadcaster_user_id: this.broadcasterUserId };

      try {
        const res = await fetch(`${HELIX}/eventsub/subscriptions`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Client-Id": env.TWITCH_CLIENT_ID,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            type: d.type,
            version: d.version,
            condition,
            transport: { method: "websocket", session_id: sessionId },
          }),
          signal: AbortSignal.timeout(15_000),
        });
        const body = (await res.json().catch(() => ({}))) as any;
        if (!res.ok) {
          logger.error({ subType: d.type, status: res.status, body }, "eventsub subscribe failed");
          eventsubSubscriptions.set({ channel: channelLabel(this.channelLogin), type: d.type, status: "failed" }, 1);
          continue;
        }
        const sub = body.data?.[0];
        await prisma.eventSubSubscription.upsert({
          where: { channelId_type_version: { channelId: this.channelId, type: d.type, version: d.version } },
          create: {
            id: sub.id, channelId: this.channelId, type: d.type, version: d.version,
            status: sub.status, condition, sessionId, verifiedAt: new Date(),
          },
          update: { id: sub.id, status: sub.status, sessionId, verifiedAt: new Date(), revokedAt: null, revokeReason: null },
        });
        eventsubSubscriptions.set({ channel: channelLabel(this.channelLogin), type: d.type, status: sub.status }, 1);
        logger.info({ subType: d.type, status: sub.status }, "eventsub subscribed");
      } catch (err) {
        logger.error({ err, subType: d.type }, "eventsub subscribe threw");
      }
    }
    await prisma.channel.update({ where: { id: this.channelId }, data: { status: "ACTIVE" } }).catch(() => undefined);
  }
}

const clients = new Map<string, EventSubClient>();

/** Start a client for every channel that has a usable grant. */
export async function startEventSub(): Promise<void> {
  if (!env.TWITCH_CLIENT_ID || !env.TWITCH_CLIENT_SECRET) {
    logger.warn("twitch not configured — eventsub disabled");
    return;
  }
  const channels = await prisma.channel.findMany({
    where: { status: { in: ["PENDING", "ACTIVE", "PAUSED"] } },
    include: { tokens: true },
  });
  for (const ch of channels) {
    if (!ch.tokens.some((t) => t.purpose === "BROADCASTER")) {
      logger.info({ channel: ch.login }, "no broadcaster grant yet — skipping eventsub");
      continue;
    }
    if (clients.has(ch.id)) continue;
    const c = new EventSubClient(ch.id, ch.twitchUserId, ch.login);
    clients.set(ch.id, c);
    c.start();
  }
}

/**
 * Start (or restart) the client for ONE channel.
 *
 * Called from the OAuth callback, so a fresh install — or a re-auth after a
 * revocation — begins ingesting immediately. startEventSub() above only ever
 * runs at boot, which meant a channel created afterwards had no client at all:
 * signing in appeared to work, the dashboard reported ACTIVE, and not a single
 * cheer arrived until somebody restarted the container.
 *
 * It also made REVOKED a trap state. tokens.ts sets REVOKED after three failed
 * refreshes, startEventSub() excludes REVOKED from its query, and the callback
 * did not reset the status — so the "reconnect" repair the schema documents
 * could not work by any route short of hand-editing the database.
 *
 * Idempotent: an existing client is stopped and replaced, so signing in twice
 * cannot leave two sockets subscribed to the same events and double every cheer.
 */
export async function startEventSubForChannel(channelId: string): Promise<void> {
  if (!env.TWITCH_CLIENT_ID || !env.TWITCH_CLIENT_SECRET) {
    logger.warn("twitch not configured — eventsub disabled");
    return;
  }
  const ch = await prisma.channel.findUnique({
    where: { id: channelId },
    include: { tokens: true },
  });
  if (!ch) return;
  if (!ch.tokens.some((t) => t.purpose === "BROADCASTER")) {
    logger.info({ channel: ch.login }, "no broadcaster grant yet — not starting eventsub");
    return;
  }

  const existing = clients.get(channelId);
  if (existing) {
    existing.stop();
    clients.delete(channelId);
  }
  const c = new EventSubClient(ch.id, ch.twitchUserId, ch.login);
  clients.set(ch.id, c);
  c.start();
  logger.info({ channel: ch.login }, "eventsub client started for channel");
}

export function stopEventSub(): void {
  for (const c of clients.values()) c.stop();
  clients.clear();
}
