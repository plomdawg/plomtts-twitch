import { Registry, collectDefaultMetrics, Counter, Gauge, Histogram } from "prom-client";
import { env } from "../env.js";

export const registry = new Registry();

// service+env on every series. `instance`/`job` come from Prometheus itself —
// setting them here would collide under honor_labels.
registry.setDefaultLabels({ service: "plomtts-twitch", env: env.NODE_ENV });

collectDefaultMetrics({
  register: registry,
  // Default 10ms precision is too coarse to see the small event-loop stalls
  // that precede a big one — and this process pairs a serialized worker with a
  // blocking dependency, which is exactly the shape that produces them.
  eventLoopMonitoringPrecision: 5,
});

// ── bucket sets ────────────────────────────────────────────────────────────

/** HTTP + event handling. Sub-second resolution is what matters here. */
export const HTTP_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

/**
 * TTS generation. The distribution is trimodal across three orders of
 * magnitude, so prom-client's defaults (top bucket 10s) would dump every long
 * generation into +Inf and make p95 unrecoverable exactly when it matters.
 *
 * Roughly-Fibonacci spacing (ratio ~1.6) gives ~±25% relative quantile error
 * uniformly, with boundaries landing ON the modes rather than between them:
 *   0.5–8    short utterances, the common case
 *   13, 21   a couple of sentences
 *   34, 55   straddles the "long / multi-voice ≈ 45s" mode
 *   90, 150  the "contended by HA voice or the Discord bot" band
 *   300      the Fish Audio S2 cold start (~5 min) — a dedicated boundary makes
 *            increase(le=300) - increase(le=150) an exact cold-start counter
 *   600      pathological; past this the client timeout should have fired
 */
export const TTS_BUCKETS = [0.5, 1, 2, 3, 5, 8, 13, 21, 34, 55, 90, 150, 300, 600];

/** Enqueue → playback start. Minutes are normal on a busy stream. */
export const QUEUE_WAIT_BUCKETS = [1, 5, 15, 30, 60, 120, 300, 600, 1800];

// ── HTTP ───────────────────────────────────────────────────────────────────

export const httpRequests = new Counter({
  name: "plomtts_twitch_http_requests_total",
  help: "HTTP requests by route pattern, method and status code",
  labelNames: ["method", "route", "status_code"] as const,
  registers: [registry],
});

export const httpDuration = new Histogram({
  name: "plomtts_twitch_http_request_duration_seconds",
  help: "HTTP request duration",
  labelNames: ["method", "route", "status_code"] as const,
  buckets: HTTP_BUCKETS,
  registers: [registry],
});

export const httpInFlight = new Gauge({
  name: "plomtts_twitch_http_requests_in_flight",
  help: "In-flight HTTP requests; a rising floor means the event loop is stalling",
  labelNames: ["route"] as const,
  registers: [registry],
});

// ── queue ──────────────────────────────────────────────────────────────────

export const queueDepth = new Gauge({
  name: "plomtts_twitch_queue_depth",
  help: "Messages per non-terminal state",
  labelNames: ["channel", "state"] as const,
  registers: [registry],
});

export const queueOldestAge = new Gauge({
  name: "plomtts_twitch_queue_oldest_age_seconds",
  help: "Age of the oldest non-terminal message. The stall detector.",
  labelNames: ["channel"] as const,
  registers: [registry],
});

export const queueWait = new Histogram({
  name: "plomtts_twitch_queue_wait_duration_seconds",
  help: "Enqueue to playback start",
  labelNames: ["channel"] as const,
  buckets: QUEUE_WAIT_BUCKETS,
  registers: [registry],
});

export const messagesTotal = new Counter({
  name: "plomtts_twitch_messages_total",
  help: "Messages by terminal outcome",
  labelNames: ["channel", "source", "outcome", "reason"] as const,
  registers: [registry],
});

export const bitsTotal = new Counter({
  name: "plomtts_twitch_bits_total",
  help: "Bits cheered into TTS",
  labelNames: ["channel"] as const,
  registers: [registry],
});

// ── TTS ────────────────────────────────────────────────────────────────────

export const ttsDuration = new Histogram({
  name: "plomtts_twitch_tts_duration_seconds",
  help: "Wall time of a real plomtts generation. Cache hits are NOT observed here — including them would drag p50 to ~0 and hide regressions.",
  labelNames: ["voice", "result"] as const,
  buckets: TTS_BUCKETS,
  registers: [registry],
});

export const ttsContention = new Histogram({
  name: "plomtts_twitch_tts_contention_seconds",
  help: "Time waiting on our own gate before the plomtts call. Separates 'plomtts is slow' from 'we are backed up'.",
  buckets: TTS_BUCKETS,
  registers: [registry],
});

export const ttsRequests = new Counter({
  name: "plomtts_twitch_tts_requests_total",
  help: "plomtts generation attempts",
  labelNames: ["voice", "result", "reason"] as const,
  registers: [registry],
});

export const ttsInFlight = new Gauge({
  name: "plomtts_twitch_tts_inflight",
  help: "Must never exceed 1 — plomtts is single-worker and blocks its own event loop",
  registers: [registry],
});

export const ttsLastSuccess = new Gauge({
  name: "plomtts_twitch_tts_last_success_timestamp_seconds",
  help: "Unix ts of the last successful generation. Passive plomtts health — we never probe it, because its /health is static and probing causes contention.",
  registers: [registry],
});

export const ttsConsecutiveFailures = new Gauge({
  name: "plomtts_twitch_tts_consecutive_failures",
  help: "Circuit-breaker state",
  registers: [registry],
});

export const backendReady = new Gauge({
  name: "plomtts_twitch_backend_ready",
  help: "1 when Fish Audio S2 /v1/health answers; 0 while cold-starting",
  registers: [registry],
});

// ── cache & disk ───────────────────────────────────────────────────────────

export const cacheLookups = new Counter({
  name: "plomtts_twitch_cache_lookups_total",
  help: "Audio cache lookups",
  labelNames: ["result"] as const,
  registers: [registry],
});

export const audioFiles = new Gauge({
  name: "plomtts_twitch_audio_files",
  help: "Cached audio files on disk",
  registers: [registry],
});

export const audioBytes = new Gauge({
  name: "plomtts_twitch_audio_bytes",
  help: "Bytes of cached audio on disk",
  registers: [registry],
});

export const audioEvicted = new Counter({
  name: "plomtts_twitch_audio_evicted_total",
  help: "Audio assets evicted",
  labelNames: ["reason"] as const,
  registers: [registry],
});

// ── EventSub ───────────────────────────────────────────────────────────────

export const eventsubReceived = new Counter({
  name: "plomtts_twitch_eventsub_received_total",
  help: "EventSub notifications by handling result",
  labelNames: ["channel", "event_type", "result"] as const,
  registers: [registry],
});

export const eventsubSubscriptions = new Gauge({
  name: "plomtts_twitch_eventsub_subscriptions",
  help: "EventSub subscriptions by status. Zero enabled is a totally silent failure — cheers just stop arriving.",
  labelNames: ["channel", "type", "status"] as const,
  registers: [registry],
});

export const eventsubLastNotification = new Gauge({
  name: "plomtts_twitch_eventsub_last_notification_timestamp_seconds",
  help: "Unix ts of the last EventSub notification",
  labelNames: ["channel"] as const,
  registers: [registry],
});

export const eventsubReconnects = new Counter({
  name: "plomtts_twitch_eventsub_reconnects_total",
  help: "EventSub WebSocket reconnects",
  labelNames: ["reason"] as const,
  registers: [registry],
});

// ── widget ─────────────────────────────────────────────────────────────────

export const widgetLastHeartbeat = new Gauge({
  name: "plomtts_twitch_widget_last_heartbeat_timestamp_seconds",
  help: "Unix ts of the last widget heartbeat. Alert on THIS, not on connection count: a suspended OBS tab holds its socket open for minutes.",
  labelNames: ["channel"] as const,
  registers: [registry],
});

export const widgetPlayback = new Counter({
  name: "plomtts_twitch_widget_playback_total",
  help: "Widget playback outcomes; autoplay_blocked is the #1 real-world OBS failure",
  labelNames: ["channel", "outcome"] as const,
  registers: [registry],
});

export const channelLive = new Gauge({
  name: "plomtts_twitch_channel_live",
  help: "1 when the channel is streaming. Gates every alert so they stay actionable.",
  labelNames: ["channel"] as const,
  registers: [registry],
});

// ── build info ─────────────────────────────────────────────────────────────

export const buildInfo = new Gauge({
  name: "plomtts_twitch_build_info",
  help: "Always 1; the labels carry the deployed build",
  labelNames: ["version", "commit", "node"] as const,
  registers: [registry],
});
buildInfo.set({ version: env.APP_VERSION, commit: env.GIT_COMMIT, node: process.versions.node }, 1);
