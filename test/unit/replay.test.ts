import { describe, it, expect } from "vitest";
import { canReuseAudio } from "../../src/tts/store.js";

/**
 * Replay reuses a message's OWN clip. These cases are the difference between
 * "instant, no GPU" and "silently hand a live OBS source a 404".
 */
describe("canReuseAudio", () => {
  const present = () => true;
  const missing = () => false;
  const full = { audioId: "abc", durationSec: 4.2, audio: { path: "ab/cd/abc.mp3" } };

  it("reuses a finished clip that is still on disk", () => {
    expect(canReuseAudio(full, present)).toBe(true);
  });

  it("regenerates when the message never produced audio (skipped pre-generation)", () => {
    expect(canReuseAudio({ audioId: null, durationSec: null, audio: null }, present)).toBe(false);
  });

  it("regenerates when the asset row was evicted (onDelete: SetNull)", () => {
    expect(canReuseAudio({ audioId: null, durationSec: 4.2, audio: null }, present)).toBe(false);
  });

  it("regenerates when the relation is missing even though audioId survived", () => {
    expect(canReuseAudio({ ...full, audio: null }, present)).toBe(false);
  });

  /**
   * player.ts budgets playback off durationSec; a null one falls back to a flat
   * 12s of silent card on stream. Better to spend the GPU than to air that.
   */
  it("regenerates when durationSec is missing", () => {
    expect(canReuseAudio({ ...full, durationSec: null }, present)).toBe(false);
  });

  it("regenerates when the row survived but the file is gone from disk", () => {
    expect(canReuseAudio(full, missing)).toBe(false);
  });

  it("checks the sharded absolute path, not the stored relative one", () => {
    const seen: string[] = [];
    canReuseAudio(full, (abs) => {
      seen.push(abs);
      return true;
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatch(/ab\/cd\/abc\.mp3$/);
    expect(seen[0]).not.toBe("ab/cd/abc.mp3");
  });
});
