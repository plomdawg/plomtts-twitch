import { describe, it, expect } from "vitest";
import { channelScope, requestedLogin } from "../../src/routes/scope.js";

const admin = { twitchUserId: "1", login: "plomdawg", isAdmin: true };
const streamer = { twitchUserId: "2", login: "waqasu", isAdmin: false };

describe("requestedLogin", () => {
  it("normalises case and whitespace", () => {
    expect(requestedLogin({ channel: "  WaqasU " })).toBe("waqasu");
  });

  it("is null when absent, blank, or not a string", () => {
    expect(requestedLogin({})).toBeNull();
    expect(requestedLogin(undefined)).toBeNull();
    expect(requestedLogin({ channel: "   " })).toBeNull();
    // Fastify hands back an array for a repeated query param.
    expect(requestedLogin({ channel: ["a", "b"] })).toBeNull();
  });
});

describe("channelScope", () => {
  it("scopes to the caller's own channel by default", () => {
    expect(channelScope(admin, {})).toEqual({ twitchUserId: "1" });
    expect(channelScope(streamer, {})).toEqual({ twitchUserId: "2" });
  });

  it("lets an admin target another channel by login", () => {
    expect(channelScope(admin, { channel: "waqasu" })).toEqual({ login: "waqasu" });
  });

  /**
   * The guard hook 403s this request before it reaches a handler; this asserts
   * the second layer, so a route registered outside that plugin scope still
   * cannot read someone else's channel.
   */
  it("ignores the override for a non-admin", () => {
    expect(channelScope(streamer, { channel: "plomdawg" })).toEqual({ twitchUserId: "2" });
  });

  it("never produces an unscoped where clause", () => {
    for (const q of [{}, { channel: "" }, { channel: "x" }, undefined]) {
      for (const s of [admin, streamer]) {
        expect(Object.keys(channelScope(s, q)).length).toBe(1);
      }
    }
  });
});
