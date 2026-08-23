import { describe, it, expect, beforeEach } from "vitest";
import {
  setKnownVoices,
  setKnownChannels,
  voiceLabel,
  channelLabel,
  routeLabel,
  UNKNOWN,
  UNMATCHED,
} from "../../src/metrics/labels.js";

beforeEach(() => {
  setKnownVoices(["Kratos", "Spongebob"]);
  setKnownChannels(["waqasu"]);
});

describe("metric label cardinality chokepoint", () => {
  it("passes through a known voice, case-insensitively", () => {
    expect(voiceLabel("Kratos")).toBe("kratos");
    expect(voiceLabel("KRATOS")).toBe("kratos");
  });

  it("collapses an unknown voice so a viewer cannot mint series", () => {
    // The attack: `cheer100 Xyzzy: hi` for each of N invented names.
    for (const attack of ["Xyzzy", "aaaa", "'; DROP TABLE", "🔥", "x".repeat(500)]) {
      expect(voiceLabel(attack)).toBe(UNKNOWN);
    }
  });

  it("maps a missing voice to a stable 'default', not to unknown", () => {
    expect(voiceLabel(null)).toBe("default");
    expect(voiceLabel(undefined)).toBe("default");
    expect(voiceLabel("")).toBe("default");
  });

  it("bounds channel labels too", () => {
    expect(channelLabel("waqasu")).toBe("waqasu");
    expect(channelLabel("spoofed")).toBe(UNKNOWN);
  });

  it("uses the route pattern and collapses unmatched requests", () => {
    expect(routeLabel({ routeOptions: { url: "/api/messages/:id" } })).toBe("/api/messages/:id");
    // Every 404-scanning bot would otherwise mint a series.
    expect(routeLabel({})).toBe(UNMATCHED);
  });

  it("drops voices that disappear from a refresh", () => {
    setKnownVoices(["Spongebob"]);
    expect(voiceLabel("Kratos")).toBe(UNKNOWN);
  });
});
