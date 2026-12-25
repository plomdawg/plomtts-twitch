import { env } from "../env.js";
import { logger } from "../log/logger.js";
import { ttsContention, ttsInFlight } from "../metrics/registry.js";

/**
 * The ONE door to plomtts. Everything — queue generation, the dashboard test
 * button, /voices refresh, avatar fetches, warm-up pings — goes through here.
 *
 * Why a single object rather than a semaphore at each call site: plomtts runs a
 * single uvicorn worker whose handlers call blocking urllib and ffmpeg on the
 * event loop, so ONE in-flight request stalls every other request to it,
 * including /voices and /health. Without one chokepoint, a dashboard voice
 * refresh would sit behind a 45s generation and hang the UI.
 *
 * And plomtts is SHARED: Home Assistant's voice assistant and the Discord
 * voicebot depend on the same server. Concurrency 1 alone does not protect them
 * — it just means we occupy the only slot 100% of the time. The politeness gap
 * after every call is the actual control, and the AIMD backoff makes us
 * progressively politer the more contended the backend looks.
 */
class PlomttsGate {
  private tail: Promise<unknown> = Promise.resolve();
  private inflight = new Map<string, Promise<unknown>>();
  /** Grows on observed contention, shrinks when the backend is responsive. */
  currentGapMs: number = env.TTS_MIN_GAP_MS;

  /** Serialize. Never more than one in-flight request to plomtts. */
  run<T>(fn: () => Promise<T>): Promise<T> {
    // .then(fn, fn) so a rejected predecessor still lets the next call run.
    const next = this.tail.then(fn, fn) as Promise<T>;
    // Swallow here only; the caller still sees the real rejection via `next`.
    this.tail = next.catch(() => undefined);
    return next;
  }

  /**
   * Coalesce identical work AND serialize it. Two viewers cheering the same
   * copypasta in the same second cost one GPU pass, not two.
   *
   * This is a TOP-LEVEL gate entry: the callback must NOT call run()/dedupe()
   * again. run() chains onto `tail`, so a nested call would await the very
   * promise it is running inside — a self-deadlock that presents as a message
   * stuck in GENERATING forever with no error and no log line.
   */
  dedupe<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const hit = this.inflight.get(key) as Promise<T> | undefined;
    if (hit) return hit;

    const queuedAt = Date.now();
    const p = this.run(async () => {
      ttsContention.observe((Date.now() - queuedAt) / 1000);
      ttsInFlight.inc();
      try {
        return await fn();
      } finally {
        ttsInFlight.dec();
      }
    }).finally(() => this.inflight.delete(key));

    // The map must never hold an unhandled rejection: a caller that forgets
    // to catch would take the whole process down. Attach a no-op handler to
    // the stored promise — but return the ORIGINAL p, because callers (the
    // avatars.ts backoff) rely on catching the failure.
    p.catch(() => undefined);

    this.inflight.set(key, p);
    return p;
  }

  /** AIMD: slow backend ⇒ someone else is using it ⇒ back off. */
  observe(latencyMs: number): void {
    const before = this.currentGapMs;
    this.currentGapMs =
      latencyMs > env.TTS_CONTENTION_MS
        ? Math.min(this.currentGapMs * 2, env.TTS_MAX_GAP_MS)
        : Math.max(env.TTS_MIN_GAP_MS, this.currentGapMs - 500);
    if (this.currentGapMs !== before) {
      logger.debug({ latencyMs, gapMs: this.currentGapMs }, "plomtts politeness gap adjusted");
    }
  }
}

export const gate = new PlomttsGate();

export const sleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));
