import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { env } from "../env.js";
import { logger } from "../log/logger.js";
import { prisma } from "../db.js";
import { audioEvicted } from "../metrics/registry.js";

/** Content hash. Bump TTS_PARAM_VERSION to invalidate the whole cache. */
export function contentHash(voiceId: string, text: string): string {
  return createHash("sha256")
    // \x1f separators so ("a","bc") and ("ab","c") can never collide.
    .update(`${voiceId}\x1f${text}\x1f${env.TTS_PARAM_VERSION}`)
    .digest("hex");
}

/** 128-bit opaque key. The widget fetches audio by this, never by a path. */
export const newMediaKey = (): string => randomBytes(16).toString("hex");

/** Sharded so one directory never holds tens of thousands of entries. */
function relPath(hash: string): string {
  return path.join(hash.slice(0, 2), hash.slice(2, 4), `${hash}.mp3`);
}
export const absPath = (rel: string): string => path.join(env.AUDIO_DIR, rel);

export interface StoredAudio {
  hash: string;
  rel: string;
  bytes: number;
  durationSec: number;
  normalized: boolean;
}

export async function storeAudio(
  hash: string,
  voiceId: string,
  raw: Buffer,
  reportedDurationSec: number | null,
): Promise<StoredAudio> {
  const rel = relPath(hash);
  const abs = absPath(rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });

  let out = raw;
  let normalized = false;
  if (env.TTS_NORMALIZE) {
    try {
      out = await loudnorm(raw);
      normalized = true;
    } catch (err) {
      logger.warn({ err, voiceId }, "loudness normalize failed; storing raw audio");
    }
  }

  // Write-then-rename: a crash mid-write must never leave a truncated mp3 that
  // we later serve to a live stream.
  const tmp = `${abs}.${process.pid}.tmp`;
  await fs.writeFile(tmp, out);
  await fs.rename(tmp, abs);

  const durationSec = (await probeDuration(abs)) ?? reportedDurationSec ?? 0;

  await prisma.audioAsset.upsert({
    where: { id: hash },
    create: { id: hash, voiceId, path: rel, bytes: out.length, durationSec, normalized },
    update: { lastUsedAt: new Date(), useCount: { increment: 1 } },
  });

  return { hash, rel, bytes: out.length, durationSec, normalized };
}

export async function touchAsset(hash: string): Promise<void> {
  await prisma.audioAsset
    .update({ where: { id: hash }, data: { lastUsedAt: new Date(), useCount: { increment: 1 } } })
    .catch(() => undefined);
}

/**
 * Loudness-normalize to a broadcast target.
 *
 * plomtts output is quiet. Note we do NOT copy the Discord bot's
 * peak-normalize-to-0-dBFS approach: that boosts a crafted all-caps jumpscare
 * straight to the ceiling. EBU R128 with a true-peak ceiling gives consistent
 * perceived loudness AND caps the peak.
 */
function loudnorm(input: Buffer): Promise<Buffer> {
  return run("ffmpeg", [
    "-hide_banner", "-loglevel", "error",
    "-i", "pipe:0",
    "-af", "loudnorm=I=-16:TP=-1.5:LRA=11",
    "-c:a", "libmp3lame", "-q:a", "4",
    "-f", "mp3", "pipe:1",
  ], input);
}

/** ffprobe the real duration — the server's header is often wrong for VBR mp3. */
async function probeDuration(file: string): Promise<number | null> {
  try {
    const out = await run("ffprobe", [
      "-v", "error", "-show_entries", "format=duration",
      "-of", "default=noprint_wrappers=1:nokey=1", file,
    ]);
    const n = Number(out.toString().trim());
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

function run(cmd: string, args: string[], stdin?: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args);
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    p.stdout.on("data", (c) => out.push(c));
    p.stderr.on("data", (c) => err.push(c));
    p.on("error", reject);
    p.on("close", (code) =>
      code === 0
        ? resolve(Buffer.concat(out))
        : reject(new Error(`${cmd} exit ${code}: ${Buffer.concat(err).toString().slice(0, 300)}`)),
    );
    if (stdin) {
      p.stdin.on("error", () => undefined); // EPIPE if the child bails early
      p.stdin.end(stdin);
    } else {
      p.stdin.end();
    }
  });
}

/**
 * LRU + TTL eviction. The boot disk on this host has filled before and there is
 * an 85% watchdog, so this is not optional housekeeping.
 * Never evicts an asset still referenced by a playable message.
 */
export async function evictAudio(): Promise<{ freedBytes: number; removed: number }> {
  const cutoff = new Date(Date.now() - env.AUDIO_TTL_DAYS * 86_400_000);
  let freed = 0;
  let removed = 0;

  const inUse = new Set(
    (
      await prisma.message.findMany({
        where: { status: { in: ["READY", "PLAYING", "GENERATING"] }, audioId: { not: null } },
        select: { audioId: true },
      })
    ).map((m) => m.audioId!),
  );

  const stale = await prisma.audioAsset.findMany({ where: { lastUsedAt: { lt: cutoff } } });
  for (const a of stale) {
    if (inUse.has(a.id)) continue;
    freed += a.bytes;
    removed++;
    await fs.unlink(absPath(a.path)).catch(() => undefined);
    await prisma.audioAsset.delete({ where: { id: a.id } }).catch(() => undefined);
  }
  if (removed) audioEvicted.inc({ reason: "ttl" }, removed);

  // Then LRU down to the byte quota.
  const agg = await prisma.audioAsset.aggregate({ _sum: { bytes: true } });
  let total = Number(agg._sum.bytes ?? 0);
  if (total > env.AUDIO_MAX_BYTES) {
    const oldest = await prisma.audioAsset.findMany({ orderBy: { lastUsedAt: "asc" }, take: 500 });
    for (const a of oldest) {
      if (total <= env.AUDIO_MAX_BYTES) break;
      if (inUse.has(a.id)) continue;
      total -= a.bytes;
      freed += a.bytes;
      removed++;
      await fs.unlink(absPath(a.path)).catch(() => undefined);
      await prisma.audioAsset.delete({ where: { id: a.id } }).catch(() => undefined);
      audioEvicted.inc({ reason: "quota" });
    }
  }

  if (removed) logger.info({ removed, freedBytes: freed }, "audio cache evicted");
  return { freedBytes: freed, removed };
}
