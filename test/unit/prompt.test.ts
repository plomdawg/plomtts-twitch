import { describe, it, expect } from "vitest";
import { forTts } from "../../src/tts/prompt.js";

describe("tts prompt preparation", () => {
  it("adds a terminator to the inputs that measurably ran on", () => {
    // These exact strings produced 47.51s, 47.51s and 24.33s on the live backend.
    expect(forTts("hi")).toBe("hi.");
    expect(forTts("test")).toBe("test.");
    expect(forTts("ok")).toBe("ok.");
  });

  it("leaves existing terminal punctuation alone", () => {
    for (const t of ["hi.", "hi!", "hi?", "wait…", "こんにちは。", "really!?"]) {
      expect(forTts(t)).toBe(t);
    }
  });

  it("respects a terminator behind a closing quote or bracket", () => {
    expect(forTts('he said "stop!"')).toBe('he said "stop!"');
    expect(forTts("(done.)")).toBe("(done.)");
  });

  it("turns a trailing continuation mark into a stop", () => {
    expect(forTts("wait,")).toBe("wait.");
    expect(forTts("so then—")).toBe("so then.");
    expect(forTts("listen:")).toBe("listen.");
  });

  it("trims, and leaves empty input empty", () => {
    expect(forTts("  hi  ")).toBe("hi.");
    expect(forTts("")).toBe("");
    expect(forTts("   ")).toBe("");
  });

  it("does not pad text with no letters or digits", () => {
    // Appending a period to an emoji reads oddly and would not help anyway;
    // the duration guard is the backstop for these.
    expect(forTts("🔥🔥🔥")).toBe("🔥🔥🔥");
    expect(forTts("???")).toBe("???");
  });

  it("leaves normal sentences untouched apart from the terminator", () => {
    expect(forTts("this is a normal length sentence for comparison"))
      .toBe("this is a normal length sentence for comparison.");
  });
});
