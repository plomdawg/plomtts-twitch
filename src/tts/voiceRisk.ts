import type { VoiceRisk } from "../contracts/index.js";

/**
 * Curated risk classification for every plomtts voice.
 *
 * This map IS the voice policy. v1 serves only `fictional` through the API, so
 * a voice landing in the wrong bucket here is the difference between "Kratos
 * reads a copypasta" and "a cloned real person says something on a monetized
 * channel that ends up in the VOD and a clip".
 *
 * Anything not listed defaults to `unknown`, which is NOT selectable. New voices
 * therefore fail closed: adding one to plomtts does not silently expose it.
 *
 * Note on `fictional`: these are game/cartoon characters, so the residual issue
 * is studio IP (Valve, Sony, Viacom, Capcom, Bethesda) rather than a real
 * person's right of publicity. That is a materially smaller exposure and it
 * falls on us rather than on the streamer's partner status, which is why v1
 * starts here.
 */
export const VOICE_RISK: Readonly<Record<string, VoiceRisk>> = {
  // ── fictional characters — the only bucket selectable in v1 ──
  Axe: "fictional", // Dota 2
  "Crystal Maiden": "fictional", // Dota 2
  Pudge: "fictional", // Dota 2
  Kratos: "fictional", // God of War
  "Leon Kennedy": "fictional", // Resident Evil
  "Easy Pete": "fictional", // Fallout: New Vegas
  "John Halo": "fictional", // Halo
  Kamalo: "fictional",
  Spongebob: "fictional",
  "Squilliam Fancyson": "fictional",

  // ── politicians and political commentators ──
  // Permanent denylist, no toggle path. Synthetic political speech is the
  // single thing every platform enforces hardest and fastest, with no interest
  // in context, and there is no upside here that justifies the risk.
  "Barack Obama": "political",
  "Joe Biden": "political",
  "Ben Shapiro": "political",
  "John Oliver": "political",

  // ── real, identifiable public figures ──
  // Excluded in v1. Right of publicity applies (Tennessee's ELVIS Act,
  // California AB 1836/2602 cover voice replicas explicitly), and for working
  // creators the realistic damage is a takedown plus a viral quote-tweet.
  "Alan Rickman": "real_public_figure",
  "Arnold Schwarzenegger": "real_public_figure",
  "Conan O'Brien": "real_public_figure",
  "David Attenborough": "real_public_figure",
  "Elon Musk": "real_public_figure",
  "Kanye West": "real_public_figure",
  "Oprah Winfrey": "real_public_figure",
  "Samuel Jackson": "real_public_figure",
  RuPaul: "real_public_figure",
  Shaq: "real_public_figure",
  "Marques Brownlee": "real_public_figure", // working creator
  "Nile Red": "real_public_figure", // working creator
  Kurzgesagt: "real_public_figure", // working creator
  "Spotify DJ X": "real_public_figure",

  // ── private individuals ──
  // Arguably HIGHER risk than the celebrities: there is no public-figure
  // defence, and these people did not sign up for a Twitch audience.
  Cam: "real_private",
  Justin: "real_private",
  Lisa: "real_private",
  Sam: "real_private",
  "Reed Smart Home": "real_private",

  // ── the broadcaster's own cloned voice ──
  // The highest-damage, lowest-plausible-deniability option in the whole set: a
  // clip of "Waqas" saying something indefensible is indistinguishable from
  // Waqas saying it. Excluded, and deliberately not behind a toggle.
  Waqas: "channel_owner",
};

export function classifyVoice(id: string): VoiceRisk {
  return VOICE_RISK[id] ?? "unknown";
}

/** NFKD → lowercase → strip non-alphanumerics. The parser's matching key. */
export function slugifyVoice(id: string): string {
  return id
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}
