/**
 * normalizeForSpeech — the sanitizer that sits between a paid Twitch cheer and
 * (a) a neural TTS model and (b) an on-stream overlay card.
 *
 * ───────────────────────────────────────────────────────────────────────────
 *  HONEST LIMIT — READ THIS BEFORE YOU TRUST THIS MODULE
 * ───────────────────────────────────────────────────────────────────────────
 *  Text filtering cannot catch phonetic evasion, and this module does not
 *  pretend otherwise.
 *
 *  A neural TTS model does not read the blocklist. It reads phonemes. It will
 *  happily and clearly pronounce a slur spelled in a way no substring matcher
 *  will ever hit: split across two sentences, spelled phonetically, wrapped in
 *  a rhyme, written in another language's orthography, or hidden in an
 *  acrostic that only becomes audible once the words run together. We fold
 *  leetspeak, strip separators and normalise homoglyphs — which kills the lazy
 *  95% — but the determined attacker on a monetised channel is not lazy, and
 *  the output of this function goes into the VOD permanently and can be
 *  clipped.
 *
 *  This module REDUCES the attack surface. It does not close it. The product
 *  closes it with two things this file cannot provide:
 *    1. the hold-for-approval switch (a human reads it before it is spoken),
 *    2. the sub-second skip (a human kills it while it is being spoken).
 *
 *  If you are ever tempted to disable either of those because "the filter
 *  handles it" — it does not. Do not.
 *
 * Everything here is a pure function: no I/O, no clock, no randomness.
 */

// ── tunables ───────────────────────────────────────────────────────────────

/** Combining marks (zalgo) beyond this many in a row are dropped. */
export const MAX_COMBINING_MARKS = 2;

/** Reject when strictly more than this share of non-whitespace chars is non-ASCII. */
export const NON_ASCII_REJECT_RATIO = 0.3;

/**
 * Messages shorter than this (in non-whitespace code points) are EXEMPT from
 * the non-ASCII ratio check.
 *
 * Carve-out rationale: "🔥", "😭😭", "<3 ❤" are extremely common, completely
 * harmless cheer payloads that are 100% non-ASCII by ratio. Applying the ratio
 * test to them would reject a paid message for being short and emoji-flavoured,
 * which reads to the viewer as theft. The ratio check exists to stop *walls* of
 * unspeakable script — a 200-char Cyrillic/zalgo dump the model will either
 * mangle or spend GPU-minutes on — and a wall is by definition not short.
 */
export const SHORT_MESSAGE_EXEMPT_CHARS = 8;

/** Any character or word repeated more than this many times collapses to this many. */
export const MAX_REPEAT_RUN = 3;

/** Truncation cuts back to a word boundary only if one is this close to the end. */
export const WORD_BOUNDARY_LOOKBACK = 20;

/**
 * Blocklist entries at least this long also get an unanchored "squashed"
 * substring check (all separators removed), which catches `xxniggerxx`.
 * Shorter entries get the boundary-anchored check only — an unanchored 3-char
 * entry like `ass` would flag "classic", "grass", "assassin" and "passing", and
 * the streamer would then turn the blocklist off entirely, which is strictly
 * worse than a few misses.
 */
export const SQUASH_MATCH_MIN_LEN = 5;

// ── types ──────────────────────────────────────────────────────────────────

export interface NormalizeOptions {
  /** Hard clamp on the spoken/displayed text. Callers pass 200. */
  maxChars: number;
  stripUrls: boolean;
  collapseRepeats: boolean;
  /** Case- and diacritic-insensitive substrings. Empty entries are ignored. */
  blockedWords: string[];
}

export type NormalizeRejection = "empty_after_strip" | "blocked_word" | "too_much_non_ascii";

export interface NormalizeResult {
  /** The text we will SPEAK and DISPLAY. Best-effort even when rejected. */
  text: string;
  truncated: boolean;
  rejected: null | NormalizeRejection;
  /** Which blocklist entry hit, verbatim as configured, for the dashboard. */
  matchedWord?: string;
}

// ── unicode hygiene ────────────────────────────────────────────────────────

/**
 * C0 controls (minus \t \r \n, which are handled as whitespace), DEL, and C1.
 * Written with explicit escapes so this file stays plain ASCII on disk.
 */
const CONTROL_CHARS = new RegExp("[\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u007F-\\u009F]", "g");

/**
 * Invisible and direction-controlling characters. U+202E RIGHT-TO-LEFT
 * OVERRIDE is the headline: it scrambles the overlay card AND the moderation
 * dashboard, so a moderator approving a held message can be shown something
 * different from what actually gets spoken. Zero-width characters let a viewer
 * smuggle a blocklisted word past the matcher (`n<ZWSP>igger`) or blow out the
 * overlay layout.
 */
const DIRECTIONAL_AND_ZERO_WIDTH = new RegExp(
  "[" +
    "\\u00AD" + // soft hyphen
    "\\u061C" + // arabic letter mark
    "\\u115F\\u1160" + // hangul choseong/jungseong fillers (render as nothing)
    "\\u17B4\\u17B5" + // khmer inherent vowels (invisible)
    "\\u180E" + // mongolian vowel separator
    "\\u200B-\\u200F" + // ZWSP ZWNJ ZWJ LRM RLM
    "\\u202A-\\u202E" + // LRE RLE PDF LRO RLO  <- U+202E lives here
    "\\u2060-\\u2064" + // word joiner + invisible math operators
    "\\u2066-\\u2069" + // LRI RLI FSI PDI
    "\\u3164" + // hangul filler
    "\\uFE00-\\uFE0F" + // variation selectors
    "\\uFEFF" + // BOM / zero-width no-break space
    "\\uFFA0" + // halfwidth hangul filler
    "\\uFFF9-\\uFFFB" + // interlinear annotation anchors
    "]",
  "g",
);

/** Tag characters (U+E0000-U+E007F) — a complete invisible ASCII alphabet. */
const TAG_CHARACTERS = /[\u{E0000}-\u{E007F}]/gu;

/** Anything that should become a plain space rather than vanish. */
const LINE_BREAKS = new RegExp("[\\r\\n\\u0085\\u2028\\u2029]", "g");

/** Runs of combining marks longer than MAX_COMBINING_MARKS (zalgo). */
const COMBINING_RUN = new RegExp(`[\\p{Mn}\\p{Me}]{${MAX_COMBINING_MARKS + 1},}`, "gu");

/**
 * Remove the unicode that breaks layout, breaks moderation, or hides text.
 * Exported so the parser, the dashboard renderer and the tests can all reach
 * for one shared definition of "safe to put in a box".
 *
 * Note: this deliberately strips ZWJ, so emoji ZWJ sequences (family emoji)
 * decompose into their parts. That is fine — TTS cannot say them either way.
 */
export function stripDangerousUnicode(input: string): string {
  return input
    .replace(LINE_BREAKS, " ")
    .replace(CONTROL_CHARS, "")
    .replace(DIRECTIONAL_AND_ZERO_WIDTH, "")
    .replace(TAG_CHARACTERS, "")
    .replace(COMBINING_RUN, (run) => [...run].slice(0, MAX_COMBINING_MARKS).join(""));
}

// ── leetspeak ──────────────────────────────────────────────────────────────

const LEET_MAP: Readonly<Record<string, string>> = {
  "4": "a",
  "@": "a",
  "3": "e",
  "1": "i",
  "!": "i",
  "0": "o",
  "5": "s",
  $: "s",
  "7": "t",
};

/**
 * Lowercase, then fold the common leetspeak substitutions so `n1gg3r` and
 * `f@g` reduce to their plain spellings.
 *
 * Caveat the blocklist matcher works around: folding `!` to `i` destroys a
 * word boundary (`fuck!` folds to `fucki`), so matching is always attempted
 * against BOTH the folded form and the plain lowercase form.
 */
export function foldLeet(s: string): string {
  let out = "";
  for (const ch of s.toLowerCase()) out += LEET_MAP[ch] ?? ch;
  return out;
}

// ── url stripping ──────────────────────────────────────────────────────────

const SCHEME_URL = /\bhttps?:\/\/\S+/gi;
const WWW_URL = /\bwww\.\S+/gi;

/**
 * Bare domains ("example.com/x"). Deliberately TLD-list driven rather than a
 * generic `\w+\.\w+`, because the generic form eats ordinary prose ("Mario.It
 * was fun", "3.5", "e.g.") and eating words out of a paid message is worse
 * than letting an obscure TLD through. This list is INCOMPLETE by design.
 */
const BARE_TLDS = [
  "com", "net", "org", "io", "gg", "tv", "co", "me", "ly", "xyz", "dev", "app",
  "live", "link", "site", "online", "shop", "store", "info", "biz", "club",
  "top", "pw", "tk", "ru", "uk", "de", "fr", "jp", "ca", "watch", "stream",
  "click", "download", "zip", "cam", "fun", "lol",
];

const BARE_DOMAIN = new RegExp(
  `\\b(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.)+(?:${BARE_TLDS.join("|")})\\b(?:\\/\\S*)?`,
  "gi",
);

function stripUrlsFrom(s: string): string {
  return s.replace(SCHEME_URL, " ").replace(WWW_URL, " ").replace(BARE_DOMAIN, " ");
}

// ── repeat collapsing ──────────────────────────────────────────────────────

const CHAR_RUN = new RegExp(`([\\s\\S])\\1{${MAX_REPEAT_RUN},}`, "gu");

/**
 * Collapse `aaaaaaaa` -> `aaa` and `lol lol lol lol lol` -> `lol lol lol`.
 *
 * Anti-grief AND anti-GPU-bomb. A 200-char wall of one repeated character is a
 * multi-minute generation on a GPU shared with the rest of the house; three of
 * them back to back is an outage. Collapsing is cheaper and more honest than a
 * generation timeout that burns the compute anyway.
 */
function collapseRepeatRuns(s: string): string {
  const chars = s.replace(CHAR_RUN, (_m, c: string) => c.repeat(MAX_REPEAT_RUN));

  const tokens = chars.split(/\s+/).filter((t) => t.length > 0);
  const out: string[] = [];
  let runKey = "";
  let runLen = 0;
  for (const token of tokens) {
    const key = token.toLowerCase();
    if (key === runKey) runLen += 1;
    else {
      runKey = key;
      runLen = 1;
    }
    if (runLen <= MAX_REPEAT_RUN) out.push(token);
  }
  return out.join(" ");
}

// ── blocklist ──────────────────────────────────────────────────────────────

/**
 * What is allowed to appear *between* the letters of a blocklisted word, so
 * `n-i-g-g-e-r`, `n i g g e r`, `n.i.g.g.e.r` and `n*i*g*g*e*r` all reduce.
 * Bounded at 3. Separators and letters are disjoint classes, so at most one
 * split point can ever match at a given position — no backtracking blowup.
 */
const SEPARATOR_CLASS = "[^a-z0-9]{0,3}";

interface CompiledEntry {
  /** The entry exactly as the streamer configured it, for the dashboard. */
  original: string;
  boundary: RegExp;
  squashed: string;
}

function compileEntry(entry: string): CompiledEntry | null {
  const letters = [...foldLeet(entry)].filter((c) => /[a-z0-9]/.test(c));
  // An empty entry would match every message. Silently ignore it: a stray
  // blank line in the blocklist textarea must not mute the whole channel.
  if (letters.length === 0) return null;
  return {
    original: entry,
    boundary: new RegExp(`(?<![a-z0-9])${letters.join(SEPARATOR_CLASS)}(?![a-z0-9])`),
    squashed: letters.join(""),
  };
}

function findBlockedWord(text: string, blockedWords: string[]): string | null {
  const variants = [text.toLowerCase(), foldLeet(text)];
  const squashedVariants = variants.map((v) => v.replace(/[^a-z0-9]/g, ""));

  for (const entry of blockedWords) {
    const compiled = compileEntry(entry);
    if (compiled === null) continue;
    if (variants.some((v) => compiled.boundary.test(v))) return compiled.original;
    if (
      compiled.squashed.length >= SQUASH_MATCH_MIN_LEN &&
      squashedVariants.some((v) => v.includes(compiled.squashed))
    ) {
      return compiled.original;
    }
  }
  return null;
}

// ── clamping ───────────────────────────────────────────────────────────────

function clamp(text: string, maxChars: number): { text: string; truncated: boolean } {
  const limit = Math.max(1, Math.floor(maxChars));
  const cps = [...text];
  if (cps.length <= limit) return { text, truncated: false };

  const cut = cps.slice(0, limit);
  let end = cut.length;
  for (let i = cut.length - 1; i >= 0 && cut.length - i <= WORD_BOUNDARY_LOOKBACK; i--) {
    if (cut[i] === " ") {
      end = i;
      break;
    }
  }
  let out = cut.slice(0, end).join("").trimEnd();
  // A word-boundary cut that leaves nothing (one very long first word) is
  // worse than a mid-word cut. Fall back to the hard clamp.
  if (out.length === 0) out = cut.join("").trimEnd();
  return { text: out, truncated: true };
}

// ── main ───────────────────────────────────────────────────────────────────

function countNonAscii(text: string): { total: number; nonAscii: number } {
  let total = 0;
  let nonAscii = 0;
  for (const ch of text) {
    if (/\s/.test(ch)) continue;
    total += 1;
    if ((ch.codePointAt(0) ?? 0) > 127) nonAscii += 1;
  }
  return { total, nonAscii };
}

/**
 * Sanitise a raw cheer message into something safe to speak and to render.
 *
 * Rejection is a last resort. A rejected paid cheer feels like theft to the
 * viewer, so anything fixable by cutting gets cut (see `truncated`) and only
 * three things reject outright: nothing left to say, a blocklist hit, and an
 * unspeakable wall of non-ASCII.
 */
export function normalizeForSpeech(raw: string, opts: NormalizeOptions): NormalizeResult {
  // 1. Unicode hygiene. NFKC folds full-width and other compatibility
  //    homoglyphs (ｎｉｇｇｅｒ -> nigger) so the blocklist sees one canonical
  //    spelling; then strip the invisible/directional/zalgo payloads.
  const stripped = stripDangerousUnicode(raw.normalize("NFKC"));

  // 2. Non-ASCII wall check. It runs here, before repeat collapsing, so note
  //    the interaction: ten identical emoji reject rather than collapsing to
  //    three. That is the specified ordering — if the streamer complains about
  //    emoji spam being rejected, this block moves below step 4.
  const { total, nonAscii } = countNonAscii(stripped);
  if (total >= SHORT_MESSAGE_EXEMPT_CHARS && nonAscii / total > NON_ASCII_REJECT_RATIO) {
    return {
      text: stripped.replace(/\s+/g, " ").trim(),
      truncated: false,
      rejected: "too_much_non_ascii",
    };
  }

  // 3. URLs.
  let text = opts.stripUrls ? stripUrlsFrom(stripped) : stripped;

  // 4. Repeats (anti-grief + anti-GPU-bomb).
  if (opts.collapseRepeats) text = collapseRepeatRuns(text);

  // 5. Blocklist — before clamping, so a slur parked at character 400 of a
  //    500-char cheer still blocks the whole message instead of being cut off
  //    by the clamp and silently allowed.
  const matchedWord = findBlockedWord(text, opts.blockedWords);
  if (matchedWord !== null) {
    return {
      text: text.replace(/\s+/g, " ").trim(),
      truncated: false,
      rejected: "blocked_word",
      matchedWord,
    };
  }

  // 6. Whitespace.
  text = text.replace(/\s+/g, " ").trim();
  if (text.length === 0) {
    return { text: "", truncated: false, rejected: "empty_after_strip" };
  }

  // 7. Clamp — truncate, never reject.
  const clamped = clamp(text, opts.maxChars);
  return { text: clamped.text, truncated: clamped.truncated, rejected: null };
}
