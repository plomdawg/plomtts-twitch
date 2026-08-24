import { slugify } from "../domain/parse.js";

/**
 * Voices that are never offered to viewers. These are private people, not
 * characters — they didn't sign up for a Twitch audience. Everything else
 * plomtts exposes is fair game, including new voices, which show up on the
 * next sync without any bookkeeping here.
 */
const HIDDEN_VOICES = ["Cam", "Justin", "Lisa", "Sam"];

/** Slug-matched, so spacing and capitalisation in the plomtts id don't matter. */
const HIDDEN_SLUGS: ReadonlySet<string> = new Set(HIDDEN_VOICES.map(slugify));

export function isHiddenVoice(id: string): boolean {
  return HIDDEN_SLUGS.has(slugify(id));
}
