import { prisma } from "../db.js";
import { logger } from "../log/logger.js";
import { gate } from "./gate.js";
import { listVoices } from "./client.js";
import { isHiddenVoice } from "./hiddenVoices.js";
import { slugify } from "../domain/parse.js";
import { setKnownVoices } from "../metrics/labels.js";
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
    const hidden = isHiddenVoice(v.id);
    await prisma.voice.upsert({
      where: { id: v.id },
      create: {
        id: v.id,
        slug: slugify(v.id),
        name: v.name,
        hidden,
        avatarPath: v.avatar_url,
        hasTranscript: v.has_transcript,
        audioFormat: v.audio_format,
        available: true,
        lastSeenAt: new Date(),
      },
      update: {
        name: v.name,
        // Re-applied on every sync so editing hiddenVoices.ts takes effect on
        // restart rather than needing a manual DB fix.
        hidden,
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

/** The voices a viewer may select. Hidden voices are absent, not disabled. */
export async function listSelectableVoices(): Promise<PublicVoice[]> {
  const rows = await prisma.voice.findMany({
    where: { available: true, hidden: false },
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

/** Uniform pick from an already-fetched list. Null on an empty list. */
export function pickRandom<T>(items: T[]): T | null {
  if (items.length === 0) return null;
  return items[Math.floor(Math.random() * items.length)]!;
}

/**
 * Uniform random pick over the selectable catalogue.
 *
 * Fetches ids and picks in JS rather than `ORDER BY random()`: the catalogue is
 * a few dozen rows, and this keeps the available/hidden filter in exactly one
 * place instead of duplicating it into raw SQL where a future edit could miss
 * it and start offering a private voice.
 */
export async function randomSelectableVoice(): Promise<{ id: string; name: string } | null> {
  return pickRandom(
    await prisma.voice.findMany({
      where: { available: true, hidden: false },
      select: { id: true, name: true },
    }),
  );
}
