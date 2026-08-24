import { describe, it, expect } from "vitest";
import { isHiddenVoice } from "../../src/tts/hiddenVoices.js";

describe("hidden voices", () => {
  it("hides the private voices regardless of casing", () => {
    for (const id of ["Cam", "justin", "LISA", "Sam"]) expect(isHiddenVoice(id)).toBe(true);
  });

  it("does not hide a voice that merely starts with a hidden name", () => {
    expect(isHiddenVoice("Samuel Jackson")).toBe(false);
  });

  it("offers everything else, including voices nobody has classified", () => {
    for (const id of ["Kratos", "Elon Musk", "Waqas", "Some New Voice"]) {
      expect(isHiddenVoice(id)).toBe(false);
    }
  });
});
