/**
 * parse.ts — turning a Twitch bits event into "which voice" + "what words".
 *
 * The governing rule of this file: THE VIEWER PAID. Every ambiguous branch
 * resolves toward saying *something* rather than dropping the message. If we
 * cannot work out which voice they meant, we speak the whole thing in the
 * default voice — including the colon — because a viewer who typed
 * `Xyzzy: hello` and heard silence assumes the feature is broken and that we
 * kept their money.
 *
 * Everything here is a pure function: no I/O, no clock, no randomness.
 */

// ── fragments ──────────────────────────────────────────────────────────────

/**
 * A fragment of a Twitch message. `channel.bits.use` v1 pre-splits the message
 * into typed fragments; the index signature keeps the extra per-type payloads
 * (`cheermote`, `emote`, `mention`) reachable without modelling all of them.
 */
export interface Fragment {
  type: string;
  text: string;
  [k: string]: unknown;
}

/** Fragment types that carry no speakable words. */
const NON_SPEECH_FRAGMENTS = new Set(["cheermote", "emote"]);

/**
 * Drop cheermote/emote fragments and keep the text.
 *
 * Falls back to the raw string when fragments are absent — `channel.cheer`
 * (the older event we also subscribe to) has no fragments at all, only a flat
 * message string. An EMPTY fragments array is also treated as absent: a
 * present-but-empty array alongside a non-empty message would be a Twitch
 * payload shape we do not understand, and inventing silence from it would lose
 * a paid message.
 *
 * When the fragments ARE present and every one of them is a cheermote/emote,
 * this correctly returns "" — the viewer genuinely typed no words, and the
 * caller should treat that as empty rather than re-injecting "Cheer100".
 *
 * Interior whitespace is collapsed, since dropping a fragment from the middle
 * of a message leaves a double space behind.
 */
export function textFromFragments(
  fragments: Fragment[] | undefined | null,
  fallback: string,
): string {
  if (!Array.isArray(fragments) || fragments.length === 0) {
    return collapseSpaces(fallback);
  }
  const kept = fragments
    .filter((f) => f !== null && typeof f === "object" && !NON_SPEECH_FRAGMENTS.has(f.type))
    .map((f) => (typeof f.text === "string" ? f.text : ""));
  return collapseSpaces(kept.join(""));
}

function collapseSpaces(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

// ── cheermotes in raw strings ──────────────────────────────────────────────

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Strip cheermote tokens (`Cheer100`, `Corgo50`) out of a raw message string.
 *
 * `channel.cheer` has no fragments, so this is the only way to get them out —
 * and it MUST be driven by the channel's real cheermote prefix list, fetched
 * from the Twitch API. The tempting `/[A-Za-z]+\d+/` shortcut silently eats
 * "cyberpunk2077", "half life 2", "blink182", "deus ex 2" and every other
 * word-then-number a viewer might legitimately pay to have spoken.
 *
 * Both edges require a non-alphanumeric boundary, matching Twitch's own rule
 * that a cheermote is only worth bits when it is a standalone token. That
 * means "Cheer100Cheer100" (not a real bits payload) is left alone — the safe
 * direction, since the alternative is eating fragments of ordinary words.
 */
export function stripCheermotes(text: string, prefixes: string[]): string {
  const usable = prefixes
    .filter((p) => typeof p === "string" && p.trim().length > 0)
    // Longest first: with prefixes ["Cheer", "Cheerwhal"], alternation must try
    // the longer one or "Cheerwhal100" strips as "Cheer" + leftover "whal100".
    .sort((a, b) => b.length - a.length)
    .map((p) => escapeRegExp(p.trim()));

  if (usable.length === 0) return collapseSpaces(text);

  const re = new RegExp(
    `(?<![A-Za-z0-9])(?:${usable.join("|")})[0-9]+(?![A-Za-z0-9])`,
    "gi",
  );
  return collapseSpaces(text.replace(re, " "));
}

// ── voice resolution ───────────────────────────────────────────────────────

export interface VoiceCandidate {
  id: string;
  slug: string;
}

export interface ParseContext {
  /** Selectable voices only — hidden voices must not be here. */
  voices: VoiceCandidate[];
  /** slug -> voice id. Keys are re-slugified defensively; unknown ids are ignored. */
  aliases: Record<string, string>;
  /**
   * Used when the input names no voice. Named "fallback", not "default",
   * because the caller supplies a fresh RANDOM pick per message — an unprefixed
   * cheer is meant to be a surprise voice, not a house voice. This function
   * stays pure: the randomness lives in the caller.
   */
  fallbackVoiceId: string | null;
}

export interface ParsedCheer {
  voiceId: string | null;
  text: string;
  /** true = the user named a voice and we matched it. */
  voiceExplicit: boolean;
  parseResult: "voice_matched" | "voice_fuzzy" | "no_voice_default" | "unparseable";
}

/**
 * Canonical voice key: NFKD, lowercase, strip everything that is not an ASCII
 * alphanumeric. Voice ids contain spaces and apostrophes ("Crystal Maiden",
 * "Conan O'Brien"), so their slugs are "crystalmaiden" and "conanobrien".
 *
 * NFKD before the strip is what folds accents for free: "Beyoncé" decomposes to
 * "Beyonce" + a combining acute, and the combining mark is then stripped as a
 * non-alphanumeric.
 *
 * Non-Latin names (CJK, Cyrillic) would slug to "" under the ASCII rule, so
 * they fall back to a unicode-alphanumeric strip instead of becoming unusable.
 */
export function slugify(s: string): string {
  const decomposed = s.normalize("NFKD").toLowerCase();
  const ascii = decomposed.replace(/[^a-z0-9]/g, "");
  if (ascii.length > 0) return ascii;
  return decomposed.replace(/[^\p{L}\p{N}]/gu, "");
}

/**
 * Levenshtein distance with an early-exit bound. Returns `max + 1` as soon as
 * the true distance is known to exceed `max`, so the common case (a candidate
 * that looks nothing like this voice) costs one row instead of the full matrix.
 * No dependency: this is 30 lines and pulling `fastest-levenshtein` into a
 * service that speaks on a monetised stream is not worth the supply chain.
 */
export function levenshtein(a: string, b: string, max: number = Number.POSITIVE_INFINITY): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > max) return max + 1;

  // Keep the DP row short.
  const short = a.length <= b.length ? a : b;
  const long = a.length <= b.length ? b : a;
  const n = short.length;
  const m = long.length;
  if (n === 0) return m > max ? max + 1 : m;

  const prev = new Array<number>(n + 1);
  const cur = new Array<number>(n + 1);
  for (let i = 0; i <= n; i++) prev[i] = i;

  for (let j = 1; j <= m; j++) {
    cur[0] = j;
    let rowMin = j;
    for (let i = 1; i <= n; i++) {
      const cost = short[i - 1] === long[j - 1] ? 0 : 1;
      const v = Math.min((prev[i] ?? 0) + 1, (cur[i - 1] ?? 0) + 1, (prev[i - 1] ?? 0) + cost);
      cur[i] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    for (let i = 0; i <= n; i++) prev[i] = cur[i] ?? 0;
  }

  const d = prev[n] ?? 0;
  return d > max ? max + 1 : d;
}

/** A colon further into the message than this is punctuation, not a voice prefix. */
export const MAX_COLON_INDEX = 40;

/** Shortest candidate that may resolve by unique-prefix match. */
export const MIN_PREFIX_LEN = 3;

/**
 * Shortest candidate that may resolve by edit distance. Below this, a distance
 * of 2 matches essentially any short voice name ("abc" is 2 edits from "abcde",
 * "xbc", "abd"...), which turns a typo-forgiveness feature into a random voice
 * picker on a paid message.
 */
export const MIN_FUZZY_LEN = 4;

/** Maximum forgiven edit distance. */
export const MAX_FUZZY_DISTANCE = 2;

interface Resolution {
  voiceId: string;
  parseResult: "voice_matched" | "voice_fuzzy";
}

function resolveVoice(candidate: string, ctx: ParseContext): Resolution | null {
  if (candidate.length === 0) return null;

  // 1. exact slug
  for (const v of ctx.voices) {
    if (v.slug === candidate) return { voiceId: v.id, parseResult: "voice_matched" };
  }

  // 2. alias. Keys are re-slugified so a hand-edited config entry like
  //    "Crystal Maiden" still works. An alias pointing at a voice that is not
  //    selectable right now is ignored rather than honoured — ctx.voices is the
  //    authority on what may be spoken.
  for (const [key, target] of Object.entries(ctx.aliases)) {
    if (slugify(key) !== candidate) continue;
    const hit = ctx.voices.find((v) => v.id === target || v.slug === slugify(target));
    if (hit) return { voiceId: hit.id, parseResult: "voice_matched" };
  }

  // 3. unique prefix. Deterministic, but still an inference rather than
  //    something the user typed, so it reports as fuzzy for the dashboard.
  if (candidate.length >= MIN_PREFIX_LEN) {
    const starts = ctx.voices.filter((v) => v.slug.startsWith(candidate));
    if (starts.length === 1 && starts[0]) {
      return { voiceId: starts[0].id, parseResult: "voice_fuzzy" };
    }
    // Ambiguous prefix deliberately falls through rather than picking a winner.
  }

  // 4. edit distance, only when unambiguous.
  if (candidate.length >= MIN_FUZZY_LEN) {
    let best = MAX_FUZZY_DISTANCE + 1;
    let bestVoice: VoiceCandidate | null = null;
    let tied = false;
    for (const v of ctx.voices) {
      const d = levenshtein(candidate, v.slug, MAX_FUZZY_DISTANCE);
      if (d > MAX_FUZZY_DISTANCE) continue;
      if (d < best) {
        best = d;
        bestVoice = v;
        tied = false;
      } else if (d === best) {
        tied = true;
      }
    }
    if (bestVoice && !tied) return { voiceId: bestVoice.id, parseResult: "voice_fuzzy" };
  }

  return null;
}

/**
 * Find the colon that could plausibly separate a voice name from the message.
 * Skips scheme colons ("https://") so a pasted link does not shadow a real
 * voice prefix later in the line. Returns -1 when there is no usable colon.
 */
function findVoiceColon(s: string): number {
  for (let i = 0; i < s.length && i < MAX_COLON_INDEX; i++) {
    if (s[i] !== ":") continue;
    if (s.startsWith("//", i + 1)) continue; // "https://" — not a voice prefix
    return i;
  }
  return -1;
}

/**
 * Split `Kratos: hello chat` into a voice and a message.
 *
 * Resolution ladder, first hit wins: exact slug -> alias -> unique prefix
 * (>= 3 chars) -> edit distance <= 2 (unambiguous only).
 *
 * `parseResult` distinguishes how sure we are:
 *   - `voice_matched`  the user typed a name (or a configured alias) we know
 *   - `voice_fuzzy`    we INFERRED the voice from a prefix or a typo; the
 *                      dashboard should surface these so the streamer can add
 *                      an alias for whatever people keep mistyping
 *   - `no_voice_default` no voice resolved; the whole input is the message
 *   - `unparseable`    there was nothing here at all
 *
 * Failure is never silent-drop. If the voice does not resolve, the entire
 * input — colon included — becomes the text and the default voice speaks it.
 */
export function parseVoiceAndText(input: string, ctx: ParseContext): ParsedCheer {
  const whole = collapseSpaces(input);

  if (whole.length === 0) {
    return {
      voiceId: ctx.fallbackVoiceId,
      text: "",
      voiceExplicit: false,
      parseResult: "unparseable",
    };
  }

  const fallback: ParsedCheer = {
    voiceId: ctx.fallbackVoiceId,
    text: whole,
    voiceExplicit: false,
    parseResult: "no_voice_default",
  };

  const colon = findVoiceColon(whole);
  if (colon < 0) return fallback;

  const candidate = slugify(whole.slice(0, colon));
  const rest = whole.slice(colon + 1).trim();

  const resolved = resolveVoice(candidate, ctx);
  if (resolved === null) return fallback;

  // Matched a voice but they typed nothing after it ("Kratos:"). They paid, so
  // say the whole thing in the default voice rather than generating silence.
  if (rest.length === 0) return fallback;

  return {
    voiceId: resolved.voiceId,
    text: rest,
    voiceExplicit: true,
    parseResult: resolved.parseResult,
  };
}
