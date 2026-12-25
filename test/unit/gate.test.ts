import { describe, it, expect } from "vitest";
import { gate } from "../../src/tts/gate.js";

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

describe("plomtts gate", () => {
  it("serializes: never more than one call in flight", async () => {
    let inFlight = 0;
    let maxSeen = 0;
    const job = async () => {
      inFlight++;
      maxSeen = Math.max(maxSeen, inFlight);
      await tick(10);
      inFlight--;
      return 1;
    };
    await Promise.all(Array.from({ length: 6 }, () => gate.run(job)));
    // plomtts is single-worker and blocks its own event loop; 2 would mean we
    // are stalling Home Assistant's voice assistant.
    expect(maxSeen).toBe(1);
  });

  it("keeps running after a rejected job (a failure must not poison the chain)", async () => {
    await expect(gate.run(async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    await expect(gate.run(async () => "still works")).resolves.toBe("still works");
  });

  it("dedupe coalesces identical concurrent work into one call", async () => {
    let calls = 0;
    const job = async () => { calls++; await tick(10); return "audio"; };
    const [a, b, c] = await Promise.all([
      gate.dedupe("same-key", job),
      gate.dedupe("same-key", job),
      gate.dedupe("same-key", job),
    ]);
    expect(calls).toBe(1);
    expect([a, b, c]).toEqual(["audio", "audio", "audio"]);
  });

  it("releases the dedupe key so a later identical request runs again", async () => {
    let calls = 0;
    const job = async () => { calls++; return "x"; };
    await gate.dedupe("k", job);
    await gate.dedupe("k", job);
    expect(calls).toBe(2);
  });

  it("REGRESSION: dedupe completes — it must not be re-entered from inside", async () => {
    // The original bug: worker called gate.dedupe(k, () => gate.timed(...)),
    // and timed() called run() again. run() chains onto `tail`, so the inner
    // call awaited the promise it was running inside. Result: the message sat
    // in GENERATING forever with no error and no log line — the worst kind of
    // failure, because everything looked healthy.
    //
    // This asserts a top-level dedupe settles promptly.
    const result = await Promise.race([
      gate.dedupe("regression", async () => "done"),
      tick(1000).then(() => "TIMED_OUT"),
    ]);
    expect(result).toBe("done");
  });

  it("REGRESSION: a failing dedupe with no awaiting caller leaves no unhandled rejection in the map", async () => {
    // The stored in-flight promise used to be the raw rejecting promise. A
    // caller that forgot to catch (fire-and-forget) would turn a failed
    // avatar fetch into an unhandled rejection — fatal to the process.
    const unhandled: unknown[] = [];
    const on = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", on);
    try {
      void gate.dedupe("fail-key", async () => {
        throw new Error("boom");
      });
      void gate.dedupe("fail-key"); // coalesced onto the same rejecting promise
      await tick(20);
      expect(unhandled).toEqual([]);
    } finally {
      process.removeListener("unhandledRejection", on);
    }
  });

  it("a failing dedupe still rejects for awaiting callers (avatars.ts backoff depends on catching it)", async () => {
    // The fix must not swallow the rejection: avatars.ts catches it to set
    // its failedAt backoff. Swallowing here would silently retry a dead
    // avatar endpoint on every request.
    await expect(
      gate.dedupe("fail-key-2", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
  });

  it("politeness gap grows under contention and decays when responsive", async () => {
    const base = gate.currentGapMs;
    gate.observe(60_000); // way over TTS_CONTENTION_MS
    expect(gate.currentGapMs).toBeGreaterThan(base);
    for (let i = 0; i < 40; i++) gate.observe(100);
    // Never below the floor: that gap is what leaves room for HA voice.
    expect(gate.currentGapMs).toBe(base);
  });
});
