import { describe, it, expect, vi, beforeEach } from "vitest";

// tokens.ts imports these at module load; mock the whole boundary so the
// suite stays hermetic (no DB, no network, no real crypto key).
vi.mock("../../src/db.js", () => ({
  prisma: {
    twitchToken: { findUnique: vi.fn(), update: vi.fn() },
    channel: { update: vi.fn() },
  },
}));
vi.mock("../../src/log/logger.js", () => ({
  logger: { info: vi.fn(), error: vi.fn() },
}));
vi.mock("../../src/twitch/crypto.js", () => ({
  seal: vi.fn(),
  open: vi.fn(),
}));
vi.mock("../../src/twitch/api.js", () => ({
  refreshToken: vi.fn(),
}));
vi.mock("../../src/analytics/events.js", () => ({
  recordEvent: vi.fn(),
}));
vi.mock("../../src/alerts/notify.js", () => ({
  notify: vi.fn(),
}));

import { getBroadcasterToken } from "../../src/twitch/tokens.js";
import { prisma } from "../../src/db.js";
import { refreshToken } from "../../src/twitch/api.js";
import { open } from "../../src/twitch/crypto.js";

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

/** Collect unhandled rejections for the duration of a test. */
function watchUnhandled(): { list: unknown[]; stop: () => void } {
  const list: unknown[] = [];
  const on = (reason: unknown) => list.push(reason);
  process.on("unhandledRejection", on);
  return { list, stop: () => process.removeListener("unhandledRejection", on) };
}

describe("getBroadcasterToken single-flight", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("REGRESSION: concurrent callers during a failing refresh both degrade to null, no unhandled rejection", async () => {
    // The original bug: the in-flight map held the RAW rejecting promise.
    // The first caller got the log-and-null .catch, but a concurrent caller
    // (eventsub's `void this.onMessage(...)` path) inherited the raw
    // rejection — unhandled, fatal to the process. A bits burst while a
    // refresh flaps took ttv down; viewers' bits got no TTS until restart.
    const { list, stop } = watchUnhandled();
    try {
      (open as ReturnType<typeof vi.fn>).mockReturnValue("fake-refresh-token");
      (refreshToken as ReturnType<typeof vi.fn>).mockRejectedValue(
        new Error("401 invalid_refresh_token"),
      );
      (prisma.twitchToken.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
        channelId: "chan1",
        accessTokenEnc: "sealed-access",
        refreshTokenEnc: "sealed-refresh",
        expiresAt: new Date(Date.now() - 60_000), // expired ⇒ refresh path
        refreshFailures: 0,
      });
      (prisma.twitchToken.update as ReturnType<typeof vi.fn>).mockResolvedValue({});

      // First caller starts the refresh; second caller is fire-and-forget,
      // exactly like eventsub's `void this.onMessage(...)` → `subscribeAll`.
      const first = getBroadcasterToken("chan1");
      void getBroadcasterToken("chan1");

      expect(await first).toBeNull();
      // Single-flight: one refresh for the burst, not two.
      expect(refreshToken).toHaveBeenCalledTimes(1);

      // Give Node a tick to report any unhandled rejection.
      await tick(20);
      expect(list).toEqual([]);
    } finally {
      stop();
    }
  });

  it("a later caller after a failed refresh retries (map entry is released)", async () => {
    (open as ReturnType<typeof vi.fn>).mockReturnValue("fake-refresh-token");
    (refreshToken as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("boom"));
    (prisma.twitchToken.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      channelId: "chan1",
      accessTokenEnc: "sealed-access",
      refreshTokenEnc: "sealed-refresh",
      expiresAt: new Date(Date.now() - 60_000),
      refreshFailures: 0,
    });
    (prisma.twitchToken.update as ReturnType<typeof vi.fn>).mockResolvedValue({});

    expect(await getBroadcasterToken("chan1")).toBeNull();
    expect(refreshToken).toHaveBeenCalledTimes(1);

    // Next burst is a fresh attempt, not a cached failure.
    (refreshToken as ReturnType<typeof vi.fn>).mockResolvedValue({
      access_token: "fresh",
      refresh_token: "rotated",
      expires_in: 3600,
    });
    (prisma.twitchToken.update as ReturnType<typeof vi.fn>).mockResolvedValue({});
    expect(await getBroadcasterToken("chan1")).toBe("fresh");
    expect(refreshToken).toHaveBeenCalledTimes(2);
  });
});
