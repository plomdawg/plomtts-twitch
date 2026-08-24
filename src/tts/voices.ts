import { prisma } from "../db.js";
import { logger } from "../log/logger.js";
import { gate } from "./gate.js";
import { listVoices } from "./client.js";
import { classifyVoice, slugifyVoice } from "./voiceRisk.js";
import { setKnownVoices } from "../metrics/labels.js";
import { SELECTABLE_RISKS, type VoiceRisk } from "../contracts/index.js";
import { backendReady } from "../metrics/registry.js";

/**
 * Mirror plomtts's voice list into Postgres.
 *
 * This cache is REQUIRED, not an optimization: GET /voices on plomtts blocks
 * behind any in-flight /tts, so serving the dashboard's voice picker straight
 * from plomtts would hang the UI for 45s mid-generation (or ~5 min during a GPU
 * cold start). Every read path uses the DB; only this function talks upstream.
 */
export async function syncVoices(): Promise<{ synced: number; unavailable: number }> {
  const upstream = await gate.run(() => listVoices());
  backendReady.set(1);

  const seen = new Set<string>();
  for (const v of upstream) {
    seen.add(v.id);
    const risk: VoiceRisk = classifyVoice(v.id);
    if (risk === "unknown") {
      // Fail closed and make it visible: a new plomtts voice is never silently
      // exposed to viewers, but somebody has to classify it.
      logger.warn(
        { voiceId: v.id },
        "unclassified voice — defaulting to unknown (not selectable); add it to VOICE_RISK",
      );
    }
    await prisma.voice.upsert({
      where: { id: v.id },
      create: {
        id: v.id,
        slug: slugifyVoice(v.id),
        name: v.name,
        riskTag: risk,
        avatarPath: v.avatar_url,
        hasTranscript: v.has_transcript,
        audioFormat: v.audio_format,
        available: true,
        lastSeenAt: new Date(),
      },
      update: {
        name: v.name,
        // Re-classify on every sync so editing VOICE_RISK takes effect on
        // restart rather than needing a manual DB fix.
        riskTag: risk,
        avatarPath: v.avatar_url,
        hasTranscript: v.has_transcript,
        audioFormat: v.audio_format,
        available: true,
        lastSeenAt: new Date(),
      },
    });
  }

  // Voices that vanished upstream are marked unavailable, not deleted: played
  // messages still reference them for history and takedown answers.
  const gone = await prisma.voice.updateMany({
    where: { id: { notIn: [...seen] }, available: true },
    data: { available: false },
  });

  // Bound the metric label set to real voice ids.
  setKnownVoices(seen);

  logger.info({ synced: seen.size, markedUnavailable: gone.count }, "voice cache synced");
  return { synced: seen.size, unavailable: gone.count };
}

export interface PublicVoice {
  id: string;
  name: string;
  slug: string;
  avatarUrl: string;
}

/**
 * The voices a viewer may select. Real people are absent from the response
 * entirely rather than returned-and-disabled: a disabled flag is a toggle, and
 * a toggle gets flipped at 2am. The exposure (Twitch enforcement, right of
 * publicity) lands on the streamer, not on us.
 */
export async function listSelectableVoices(): Promise<PublicVoice[]> {
  const rows = await prisma.voice.findMany({
    where: { available: true, riskTag: { in: SELECTABLE_RISKS as unknown as never[] } },
    orderBy: { name: "asc" },
  });
  return rows.map((v) => ({
    id: v.id,
    name: v.name,
    slug: v.slug,
    // Always our own proxy, never plomtts directly: the browser must not be
    // able to reach an unauthenticated LAN service, and avatarPath is null for
    // any voice dir without an image.
    avatarUrl: `/api/voices/${encodeURIComponent(v.id)}/avatar`,
  }));
}
