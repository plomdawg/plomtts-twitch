import { describe, it, expect } from "vitest";
import { expectedMaxSeconds } from "../../src/tts/duration.js";

/**
 * Measured against the live plomtts and its TTS backend with the Kratos voice.
 * Note the inversion: SHORTER input produced LONGER audio, because the model
 * runs on and echoes the reference speaker instead of stopping.
 */
const OBSERVED_RUN_ONS: Array<[string, number]> = [
  ["hi", 14.63],
  ["test", 6.46],
];

const OBSERVED_GOOD: Array<[string, number]> = [
  ["this is a normal length sentence for comparison", 2.55],
  ["the walking skeleton speaks", 2.42],
  ["testing one two three, can you hear me", 2.45],
];

describe("tts run-on detection", () => {
  it("flags every run-on actually observed on the live backend", () => {
    for (const [text, seconds] of OBSERVED_RUN_ONS) {
      expect(seconds, `"${text}" should exceed its bound`).toBeGreaterThan(expectedMaxSeconds(text));
    }
  });

  it("accepts every good generation actually observed", () => {
    for (const [text, seconds] of OBSERVED_GOOD) {
      expect(seconds, `"${text}" must not be flagged`).toBeLessThanOrEqual(expectedMaxSeconds(text));
    }
  });

  it("leaves generous headroom for slow delivery of long text", () => {
    // 200 chars at a natural 13 chars/sec is ~15s; the bound must sit well
    // above that or a legitimate long message gets discarded.
    const bound = expectedMaxSeconds("x".repeat(200));
    expect(bound).toBeGreaterThan(25);
    expect(bound).toBeLessThan(45);
  });

  it("never drops below a floor, so very short text is not judged impossibly", () => {
    // "ok" could legitimately take a beat with a dramatic voice.
    expect(expectedMaxSeconds("ok")).toBeGreaterThanOrEqual(2.5);
    expect(expectedMaxSeconds("")).toBeGreaterThanOrEqual(2.5);
  });

  it("grows monotonically with length", () => {
    let prev = 0;
    for (const n of [0, 5, 20, 50, 100, 200]) {
      const v = expectedMaxSeconds("x".repeat(n));
      expect(v).toBeGreaterThanOrEqual(prev);
      prev = v;
    }
  });
});
