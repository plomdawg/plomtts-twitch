/**
 * Prepare text for the plomtts TTS backend.
 *
 * Without terminal punctuation the model has no stop cue and runs on, echoing
 * the reference speaker for tens of seconds. Measured on the live backend with
 * the Kratos voice:
 *
 *     "hi"        → 47.51s      "hi."       →  0.51s
 *     "test"      → 47.51s      "test."     →  0.56s
 *     "ok"        → 24.33s      "ok, sure." →  1.02s
 *
 * Appending a period is inaudible — it reads as a normal falling cadence — and
 * it converts the entire class of short-message failures into clean output.
 * The duration guard in duration.ts stays as the backstop for whatever this
 * does not catch, but this is what stops most of it happening at all.
 */

/** Terminal punctuation across the scripts we might plausibly see. */
const TERMINAL = /[.!?…。！？」』"'’”\)\]]+$/u;
/** Characters that end a sentence outright (as opposed to a closing quote). */
const HARD_TERMINAL = /[.!?…。！？]/u;

export function forTts(text: string): string {
  const t = text.trim();
  if (!t) return t;

  // Already ends in a sentence terminator (possibly followed by a closing
  // quote or bracket) — leave it alone.
  const tail = t.match(TERMINAL)?.[0] ?? "";
  if (tail && HARD_TERMINAL.test(tail)) return t;

  // Nothing but punctuation/emoji: appending a period would not help and could
  // read oddly. Let the duration guard handle it.
  if (!/[\p{L}\p{N}]/u.test(t)) return t;

  // A trailing comma or similar is a continuation, not a stop — replace it.
  if (/[,;:\-–—]$/u.test(t)) return t.replace(/[,;:\-–—]+$/u, "") + ".";

  return t + ".";
}
