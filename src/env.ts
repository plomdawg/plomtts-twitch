import { z } from "zod";

/**
 * All configuration, validated once at boot. Throws on a bad/missing value so
 * the container dies loudly at startup rather than at 2am mid-stream.
 *
 * No secret has a default. A default would let a misconfigured deploy come up
 * "working" with the wrong credentials.
 */
const Env = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("production"),
  PORT: z.coerce.number().int().default(8000),
  HOST: z.string().default("0.0.0.0"),
  LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
    .default("info"),
  /// Used for the OAuth redirect and for generated widget URLs.
  PUBLIC_URL: z.string().url().default("https://ttv.plom.one"),
  APP_VERSION: z.string().default("dev"),
  GIT_COMMIT: z.string().default("unknown"),

  DATABASE_URL: z.string().min(1),

  // ── metrics ──
  // Separate server on its own port: Prometheus lives in a bridge network and
  // cannot reach a 127.0.0.1 host bind, and /metrics must never be public.
  METRICS_PORT: z.coerce.number().int().default(9101),
  METRICS_HOST: z.string().default("0.0.0.0"),

  // ── plomtts ──
  PLOMTTS_URL: z.string().url().default("http://192.168.8.175:8420"),
  /**
   * The REAL readiness probe. plomtts /health is a hardcoded {"status":"ok"}
   * AND is itself blocked by any in-flight /tts (its handlers call blocking
   * urllib/ffmpeg on the event loop). Fish Audio S2 is a separate process with
   * its own loop, so this answers even while the GPU is busy. Never probe 8420.
   */
  FISH_HEALTH_URL: z.string().url().default("http://192.168.8.175:8082/v1/health"),

  TTS_TIMEOUT_MS: z.coerce.number().int().default(120_000),
  /// Sleep after every generation so HA voice / the Discord bots get a slot.
  TTS_MIN_GAP_MS: z.coerce.number().int().default(1_500),
  TTS_MAX_GAP_MS: z.coerce.number().int().default(15_000),
  /// Latency above this ⇒ assume someone else is using the shared GPU.
  TTS_CONTENTION_MS: z.coerce.number().int().default(20_000),
  TTS_MAX_ATTEMPTS: z.coerce.number().int().default(3),
  /// READY items kept pre-rendered ahead of the play head.
  TTS_PREFETCH_DEPTH: z.coerce.number().int().default(3),
  TTS_COLD_POLL_MS: z.coerce.number().int().default(10_000),
  TTS_COLD_MAX_MS: z.coerce.number().int().default(900_000),
  TTS_REQUIRE_WIDGET: z.coerce.boolean().default(true),
  TTS_NORMALIZE: z.coerce.boolean().default(true),
  /// Bump to invalidate the entire audio cache.
  TTS_PARAM_VERSION: z.string().default("1"),

  // ── audio store ──
  AUDIO_DIR: z.string().default("/data/audio"),
  AUDIO_MAX_BYTES: z.coerce.number().int().default(2 * 1024 ** 3),
  AUDIO_TTL_DAYS: z.coerce.number().int().default(14),

  // ── playback lease ──
  LEASE_TTL_MS: z.coerce.number().int().default(10_000),
  HEARTBEAT_MS: z.coerce.number().int().default(3_000),
  REAPER_TICK_MS: z.coerce.number().int().default(2_000),
  WIDGET_STALE_MS: z.coerce.number().int().default(20_000),

  // ── retention ──
  RETENTION_MESSAGES_DAYS: z.coerce.number().int().default(30),
  RETENTION_EVENTLOG_DAYS: z.coerce.number().int().default(1095),

  // ── Twitch (optional at boot so Phase 0 runs before app registration) ──
  TWITCH_CLIENT_ID: z.string().optional(),
  TWITCH_CLIENT_SECRET: z.string().optional(),
  ALLOWED_TWITCH_LOGINS: z.string().default(""),
  ADMIN_TWITCH_LOGINS: z.string().default(""),

  // ── secrets (optional until the features that need them land) ──
  COOKIE_SECRET: z.string().min(32).optional(),
  /// base64, MUST decode to exactly 32 bytes.
  TOKEN_ENCRYPTION_KEY: z
    .string()
    .optional()
    .refine((v) => v === undefined || Buffer.from(v, "base64").length === 32, {
      message: "TOKEN_ENCRYPTION_KEY must be base64 decoding to exactly 32 bytes",
    }),
});

const parsed = Env.safeParse(process.env);
if (!parsed.success) {
  console.error("❌ Invalid environment:\n" + JSON.stringify(parsed.error.flatten().fieldErrors, null, 2));
  process.exit(1);
}

export const env = parsed.data;

export const csv = (s: string): string[] =>
  s.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);

export const allowedLogins = csv(env.ALLOWED_TWITCH_LOGINS);
export const adminLogins = csv(env.ADMIN_TWITCH_LOGINS);
