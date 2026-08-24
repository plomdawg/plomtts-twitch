import { describe, it, expect } from "vitest";
import {
  textFromFragments,
  stripCheermotes,
  parseVoiceAndText,
  slugify,
  levenshtein,
  MAX_COLON_INDEX,
} from "../../src/domain/parse.js";
import type { Fragment, ParseContext, VoiceCandidate, ParsedCheer } from "../../src/domain/parse.js";

// ── fixtures ───────────────────────────────────────────────────────────────

const VOICES: VoiceCandidate[] = [
  { id: "Kratos", slug: "kratos" },
  // Shares the "kra" prefix with Kratos on purpose, so prefix ambiguity is real.
  { id: "Krabs", slug: "krabs" },
  { id: "Crystal Maiden", slug: "crystalmaiden" },
  { id: "Conan O'Brien", slug: "conanobrien" },
  { id: "Spongebob", slug: "spongebob" },
  // One edit apart from each other, so fuzzy ties are real.
  { id: "Lina", slug: "lina" },
  { id: "Luna", slug: "luna" },
  // 42 characters, i.e. longer than MAX_COLON_INDEX. See the limitation test.
  {
    id: "The Announcer From Dota Two Long Name Here",
    slug: "theannouncerfromdotatwolongnamehere",
  },
];

const ALIASES: Record<string, string> = {
  cm: "Crystal Maiden",
  gordon: "Kratos",
  // Points at a voice that is not selectable — must be ignored, not honoured.
  ghost: "Nonexistent Voice",
};

const CTX: ParseContext = { voices: VOICES, aliases: ALIASES, fallbackVoiceId: "Default" };

const CHEERMOTE_PREFIXES = ["Cheer", "Kappa", "Corgo"];

function parse(input: string, ctx: ParseContext = CTX): ParsedCheer {
  return parseVoiceAndText(input, ctx);
}

// ── textFromFragments ──────────────────────────────────────────────────────

describe("textFromFragments", () => {
  it("strips the leading Cheer100 fragment from a real channel.bits.use payload", () => {
    const fragments: Fragment[] = [
      { type: "cheermote", text: "Cheer100", cheermote: { prefix: "Cheer", bits: 100, tier: 1 } },
      { type: "text", text: " Kratos: hello chat" },
    ];
    expect(textFromFragments(fragments, "Cheer100 Kratos: hello chat")).toBe("Kratos: hello chat");
  });

  it("strips multiple cheermotes and rejoins the surviving text", () => {
    const fragments: Fragment[] = [
      { type: "cheermote", text: "Cheer100" },
      { type: "text", text: " hi " },
      { type: "cheermote", text: "Corgo50" },
      { type: "text", text: " there" },
    ];
    expect(textFromFragments(fragments, "raw")).toBe("hi there");
  });

  it("drops emote fragments", () => {
    const fragments: Fragment[] = [
      { type: "text", text: "wow " },
      { type: "emote", text: "PogChamp", emote: { id: "88", emote_set_id: "0" } },
      { type: "text", text: " nice" },
    ];
    expect(textFromFragments(fragments, "raw")).toBe("wow nice");
  });

  it("keeps mention fragments — an @name is speakable text", () => {
    const fragments: Fragment[] = [
      { type: "mention", text: "@streamer" },
      { type: "text", text: " you rock" },
    ];
    expect(textFromFragments(fragments, "raw")).toBe("@streamer you rock");
  });

  it("returns '' when every fragment is a cheermote (the viewer typed no words)", () => {
    const fragments: Fragment[] = [
      { type: "cheermote", text: "Cheer100" },
      { type: "cheermote", text: "Cheer100" },
    ];
    expect(textFromFragments(fragments, "Cheer100 Cheer100")).toBe("");
  });

  it("falls back to the raw string when fragments are undefined (channel.cheer)", () => {
    expect(textFromFragments(undefined, "Cheer100 Kratos: hi")).toBe("Cheer100 Kratos: hi");
  });

  it("falls back to the raw string when fragments are null", () => {
    expect(textFromFragments(null, "hello")).toBe("hello");
  });

  it("falls back to the raw string when fragments are an empty array", () => {
    expect(textFromFragments([], "hello")).toBe("hello");
  });

  it("tolerates fragments with a missing text field", () => {
    const fragments = [{ type: "text" }, { type: "text", text: "ok" }] as unknown as Fragment[];
    expect(textFromFragments(fragments, "raw")).toBe("ok");
  });
});

// ── stripCheermotes ────────────────────────────────────────────────────────

describe("stripCheermotes", () => {
  const cases: Array<{ name: string; input: string; expected: string }> = [
    { name: "leading cheermote", input: "Cheer100 hi", expected: "hi" },
    { name: "lowercase cheermote", input: "cheer100 hi", expected: "hi" },
    { name: "uppercase cheermote", input: "CHEER1 hi", expected: "hi" },
    { name: "several different prefixes", input: "Cheer100 Kappa50 Corgo1 hi", expected: "hi" },
    { name: "cheermote in the middle", input: "I love Cheer100 bits", expected: "I love bits" },
    { name: "cheermote only", input: "Cheer100", expected: "" },
    { name: "trailing punctuation still strips", input: "Cheer100, hi", expected: ", hi" },
    // The whole reason this takes a prefix list.
    { name: "cyberpunk2077 survives", input: "cyberpunk2077 is good", expected: "cyberpunk2077 is good" },
    { name: "half life 2 survives", input: "half life 2", expected: "half life 2" },
    { name: "blink182 survives", input: "blink182 rules", expected: "blink182 rules" },
    { name: "a prefix without digits survives", input: "Cheerio 100 times", expected: "Cheerio 100 times" },
    { name: "a prefix glued to a word survives", input: "superCheer100 thing", expected: "superCheer100 thing" },
    { name: "unknown prefix survives", input: "Bitboss50 hello", expected: "Bitboss50 hello" },
  ];

  for (const c of cases) {
    it(c.name, () => {
      expect(stripCheermotes(c.input, CHEERMOTE_PREFIXES)).toBe(c.expected);
    });
  }

  it("is a no-op when the prefix list is empty (never guess)", () => {
    expect(stripCheermotes("Cheer100 hi", [])).toBe("Cheer100 hi");
  });

  it("ignores blank prefixes instead of matching every number", () => {
    expect(stripCheermotes("I have 100 bits", ["", "   "])).toBe("I have 100 bits");
  });

  it("escapes regex metacharacters in prefixes", () => {
    expect(stripCheermotes("C+r100 hi", ["C+r"])).toBe("hi");
  });

  it("prefers the longest matching prefix", () => {
    expect(stripCheermotes("Cheerwhal100 hi", ["Cheer", "Cheerwhal"])).toBe("hi");
  });
});

// ── parseVoiceAndText: happy paths ─────────────────────────────────────────

describe("parseVoiceAndText — exact and alias matches", () => {
  const cases: Array<{
    name: string;
    input: string;
    voiceId: string;
    text: string;
    parseResult: ParsedCheer["parseResult"];
  }> = [
    { name: "simple voice prefix", input: "Kratos: hi", voiceId: "Kratos", text: "hi", parseResult: "voice_matched" },
    { name: "lowercase voice", input: "kratos: hi", voiceId: "Kratos", text: "hi", parseResult: "voice_matched" },
    { name: "uppercase, no space after colon", input: "KRATOS:hi", voiceId: "Kratos", text: "hi", parseResult: "voice_matched" },
    { name: "sloppy whitespace everywhere", input: "  kratos : hi  ", voiceId: "Kratos", text: "hi", parseResult: "voice_matched" },
    { name: "two-word voice name", input: "Crystal Maiden: hi", voiceId: "Crystal Maiden", text: "hi", parseResult: "voice_matched" },
    { name: "two-word voice, slug form", input: "crystalmaiden: hi", voiceId: "Crystal Maiden", text: "hi", parseResult: "voice_matched" },
    { name: "two-word voice, shouting", input: "CRYSTAL MAIDEN: hi", voiceId: "Crystal Maiden", text: "hi", parseResult: "voice_matched" },
    { name: "apostrophe in the voice name", input: "Conan O'Brien: nice", voiceId: "Conan O'Brien", text: "nice", parseResult: "voice_matched" },
    { name: "apostrophe voice, slug form", input: "conanobrien: nice", voiceId: "Conan O'Brien", text: "nice", parseResult: "voice_matched" },
    { name: "alias", input: "cm: hello", voiceId: "Crystal Maiden", text: "hello", parseResult: "voice_matched" },
    { name: "alias, mixed case", input: "GORDON: hello", voiceId: "Kratos", text: "hello", parseResult: "voice_matched" },
    { name: "unique prefix", input: "krat: hi", voiceId: "Kratos", text: "hi", parseResult: "voice_fuzzy" },
    { name: "longer unique prefix", input: "sponge: hi", voiceId: "Spongebob", text: "hi", parseResult: "voice_fuzzy" },
    { name: "one typo is forgiven", input: "kratoss: hi", voiceId: "Kratos", text: "hi", parseResult: "voice_fuzzy" },
    { name: "two edits are still within the stated bound", input: "krxtoss: hi", voiceId: "Kratos", text: "hi", parseResult: "voice_fuzzy" },
    { name: "everything after the first colon is the text", input: "Kratos: hey what: up", voiceId: "Kratos", text: "hey what: up", parseResult: "voice_matched" },
    { name: "CJK body with a matched voice", input: "Kratos: こんにちは", voiceId: "Kratos", text: "こんにちは", parseResult: "voice_matched" },
    { name: "emoji body with a matched voice", input: "Kratos: 🔥🔥", voiceId: "Kratos", text: "🔥🔥", parseResult: "voice_matched" },
  ];

  for (const c of cases) {
    it(c.name, () => {
      const got = parse(c.input);
      expect(got.voiceId).toBe(c.voiceId);
      expect(got.text).toBe(c.text);
      expect(got.voiceExplicit).toBe(true);
      expect(got.parseResult).toBe(c.parseResult);
    });
  }
});

// ── parseVoiceAndText: fallbacks (never drop a paid message) ───────────────

describe("parseVoiceAndText — falls back to the default voice with the FULL text", () => {
  const cases: Array<{ name: string; input: string; text: string }> = [
    { name: "no colon at all", input: "hello chat how are you", text: "hello chat how are you" },
    {
      name: "unknown voice keeps the colon in the spoken text",
      input: "Xyzzy: hello",
      text: "Xyzzy: hello",
    },
    { name: "ambiguous prefix picks no winner", input: "kra: hi", text: "kra: hi" },
    { name: "three edits away is not a typo", input: "kraken: hi", text: "kraken: hi" },
    { name: "a fuzzy tie picks no winner", input: "lona: hi", text: "lona: hi" },
    {
      name: "an alias pointing at a non-selectable voice is ignored",
      input: "ghost: hi",
      text: "ghost: hi",
    },
    {
      name: "a colon inside a URL is not a voice prefix",
      input: "check https://x.com/a: hi",
      text: "check https://x.com/a: hi",
    },
    { name: "a clock time is not a voice prefix", input: "12:30 stream time", text: "12:30 stream time" },
    { name: "emoji before the colon is not a voice", input: "🔥: hi", text: "🔥: hi" },
    { name: "matched voice but nothing after the colon", input: "Kratos:", text: "Kratos:" },
    { name: "matched voice with only spaces after the colon", input: "Kratos:    ", text: "Kratos:" },
    { name: "emoji only", input: "🔥🔥🔥", text: "🔥🔥🔥" },
    { name: "CJK only", input: "こんにちは世界", text: "こんにちは世界" },
    { name: "bare punctuation", input: "!!!", text: "!!!" },
  ];

  for (const c of cases) {
    it(c.name, () => {
      const got = parse(c.input);
      expect(got.voiceId).toBe("Default");
      expect(got.text).toBe(c.text);
      expect(got.voiceExplicit).toBe(false);
      expect(got.parseResult).toBe("no_voice_default");
    });
  }
});

describe("parseVoiceAndText — colon position guard", () => {
  it("honours a colon at the last allowed index", () => {
    const input = "Kratos" + "!".repeat(MAX_COLON_INDEX - 7) + ": hi";
    expect(input.indexOf(":")).toBe(MAX_COLON_INDEX - 1);
    const got = parse(input);
    expect(got.voiceId).toBe("Kratos");
    expect(got.text).toBe("hi");
  });

  it("ignores a colon one character past the limit", () => {
    const input = "Kratos" + "!".repeat(MAX_COLON_INDEX - 6) + ": hi";
    expect(input.indexOf(":")).toBe(MAX_COLON_INDEX);
    const got = parse(input);
    expect(got.voiceId).toBe("Default");
    expect(got.text).toBe(input);
    expect(got.parseResult).toBe("no_voice_default");
  });

  it("ignores a colon deep inside a sentence", () => {
    const input = "this is a really long message from a viewer who says: kratos rules";
    expect(input.indexOf(":")).toBeGreaterThan(MAX_COLON_INDEX);
    expect(parse(input).text).toBe(input);
  });

  it("KNOWN LIMITATION: a voice whose name is longer than the colon limit is unaddressable", () => {
    const got = parse("The Announcer From Dota Two Long Name Here: hi");
    expect(got.voiceId).toBe("Default");
    expect(got.parseResult).toBe("no_voice_default");
  });
});

describe("parseVoiceAndText — degenerate input", () => {
  it("reports empty input as unparseable, not as a message", () => {
    const got = parse("");
    expect(got).toEqual({
      voiceId: "Default",
      text: "",
      voiceExplicit: false,
      parseResult: "unparseable",
    });
  });

  it("reports whitespace-only input as unparseable", () => {
    expect(parse("   \t  ").parseResult).toBe("unparseable");
  });

  it("returns a null voice when there is no default configured", () => {
    const ctx: ParseContext = { voices: VOICES, aliases: {}, fallbackVoiceId: null };
    const got = parse("hello there", ctx);
    expect(got.voiceId).toBeNull();
    expect(got.text).toBe("hello there");
  });

  it("survives an empty voice list", () => {
    const ctx: ParseContext = { voices: [], aliases: {}, fallbackVoiceId: "Default" };
    expect(parse("Kratos: hi", ctx)).toEqual({
      voiceId: "Default",
      text: "Kratos: hi",
      voiceExplicit: false,
      parseResult: "no_voice_default",
    });
  });
});

// ── end-to-end shape, including an anonymous cheer ─────────────────────────

describe("full event payload", () => {
  it("handles a channel.bits.use payload end to end", () => {
    const payload = {
      user_id: "1234",
      user_login: "cool_user",
      user_name: "Cool_User",
      broadcaster_user_id: "5678",
      bits: 100,
      type: "cheer",
      message: {
        text: "Cheer100 Kratos: hello chat",
        fragments: [
          {
            type: "cheermote",
            text: "Cheer100",
            cheermote: { prefix: "Cheer", bits: 100, tier: 1 },
          },
          { type: "text", text: " Kratos: hello chat" },
        ] as Fragment[],
      },
    };

    const text = textFromFragments(payload.message.fragments, payload.message.text);
    expect(parse(text)).toEqual({
      voiceId: "Kratos",
      text: "hello chat",
      voiceExplicit: true,
      parseResult: "voice_matched",
    });
  });

  it("handles an anonymous-style cheer with no user and no fragments", () => {
    // Anonymous cheers arrive with the user fields absent/null and (on
    // channel.cheer) no fragments at all, so cheermotes must be stripped from
    // the raw string. Parsing must not depend on the user existing.
    const payload = {
      is_anonymous: true,
      user_id: null,
      user_login: null,
      user_name: null,
      bits: 500,
      message: "Cheer500 Crystal Maiden: anonymous love",
    };

    const raw = stripCheermotes(payload.message, CHEERMOTE_PREFIXES);
    expect(raw).toBe("Crystal Maiden: anonymous love");
    expect(parse(textFromFragments(undefined, raw))).toEqual({
      voiceId: "Crystal Maiden",
      text: "anonymous love",
      voiceExplicit: true,
      parseResult: "voice_matched",
    });
  });
});

// ── helpers ────────────────────────────────────────────────────────────────

describe("slugify", () => {
  const cases: Array<[string, string]> = [
    ["Kratos", "kratos"],
    ["Crystal Maiden", "crystalmaiden"],
    ["Conan O'Brien", "conanobrien"],
    ["  Spaced  Out  ", "spacedout"],
    ["Beyoncé", "beyonce"],
    ["Voice_42", "voice42"],
    ["!!!", ""],
    ["こんにちは", "こんにちは"],
  ];
  for (const [input, expected] of cases) {
    it(`slugify(${JSON.stringify(input)}) === ${JSON.stringify(expected)}`, () => {
      expect(slugify(input)).toBe(expected);
    });
  }
});

describe("levenshtein", () => {
  const cases: Array<[string, string, number]> = [
    ["", "", 0],
    ["abc", "abc", 0],
    ["kratos", "kratoss", 1],
    ["kratos", "krxtoss", 2],
    ["kratos", "kraken", 3],
    ["", "abc", 3],
    ["kitten", "sitting", 3],
  ];
  for (const [a, b, expected] of cases) {
    it(`d(${JSON.stringify(a)}, ${JSON.stringify(b)}) === ${expected}`, () => {
      expect(levenshtein(a, b)).toBe(expected);
    });
  }

  it("early-exits above the bound instead of computing the true distance", () => {
    // Bounded calls only promise "> max", reported as max + 1.
    expect(levenshtein("kitten", "sitting", 2)).toBe(3);
    expect(levenshtein("a".repeat(200), "b".repeat(200), 2)).toBe(3);
  });

  it("is symmetric", () => {
    expect(levenshtein("spongebob", "sponge")).toBe(levenshtein("sponge", "spongebob"));
  });
});
