import { describe, it, expect } from "vitest";
import {
  TRANSITIONS,
  canTransition,
  isTerminal,
  SELECTABLE_RISKS,
  PERMANENTLY_DENIED_RISKS,
  type MessageStatus,
} from "../../src/contracts/index.js";

const ALL = Object.keys(TRANSITIONS) as MessageStatus[];

describe("message state machine", () => {
  it("declares every status", () => {
    expect(ALL).toHaveLength(10);
  });

  it("only lists known statuses as targets", () => {
    for (const from of ALL) {
      for (const to of TRANSITIONS[from]) expect(ALL).toContain(to);
    }
  });

  it("treats PLAYED/SKIPPED/FAILED/EXPIRED/REJECTED as terminal", () => {
    for (const s of ["PLAYED", "SKIPPED", "FAILED", "EXPIRED", "REJECTED"] as MessageStatus[]) {
      expect(isTerminal(s)).toBe(true);
    }
  });

  it("never allows a terminal state to be left", () => {
    for (const from of ALL) {
      if (!isTerminal(from)) continue;
      for (const to of ALL) expect(canTransition(from, to)).toBe(false);
    }
  });

  it("allows the happy path end to end", () => {
    const path: MessageStatus[] = ["PENDING", "GENERATING", "READY", "PLAYING", "PLAYED"];
    for (let i = 0; i < path.length - 1; i++) {
      expect(canTransition(path[i]!, path[i + 1]!)).toBe(true);
    }
  });

  it("allows crash recovery: GENERATING->PENDING and PLAYING->READY", () => {
    // Boot reaper requeues an expired generation lease...
    expect(canTransition("GENERATING", "PENDING")).toBe(true);
    // ...and reclaims a widget that died before finishing the clip.
    expect(canTransition("PLAYING", "READY")).toBe(true);
  });

  it("never replays: PLAYED cannot go back to READY or PLAYING", () => {
    // Re-playing audio the audience already heard is worse than dropping a tail.
    expect(canTransition("PLAYED", "READY")).toBe(false);
    expect(canTransition("PLAYED", "PLAYING")).toBe(false);
  });

  it("routes approval through HELD without skipping generation", () => {
    expect(canTransition("HELD", "PENDING")).toBe(true);
    expect(canTransition("HELD", "READY")).toBe(false);
  });
});

describe("voice policy", () => {
  it("exposes only fictional voices in v1", () => {
    expect([...SELECTABLE_RISKS]).toEqual(["fictional"]);
  });

  it("never exposes real people, including the channel owner's own voice", () => {
    for (const r of ["real_public_figure", "real_private", "channel_owner", "political"] as const) {
      expect(SELECTABLE_RISKS).not.toContain(r);
    }
  });

  it("keeps political voices on a permanent denylist", () => {
    expect([...PERMANENTLY_DENIED_RISKS]).toEqual(["political"]);
  });
});
