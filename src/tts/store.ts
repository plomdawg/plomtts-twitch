import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { env } from "../env.js";
import { logger } from "../log/logger.js";
import { prisma } from "../db.js";
import { audioEvicted } from "../metrics/registry.js";

/**
 * Per-generation asset id. Deliberately NOT a content hash.
 *
 * Content addressing was removed on purpose: keying on voice + text meant one
 * degenerate generation was served forever for that phrase — which is exactly
 * how a run-on clip became permanently attached to the word "test". TTS is
 * stochastic, so two viewers cheering the same words get two distinct takes.
 *
 * Note this is NOT the same thing as never reusing audio. An asset stays bound
 * to the ONE message that produced it, and dashboard Replay plays that clip
 * again (see canReuseAudio below and the replay route). A bad take can only
 * ever come back on the message it belongs to, which is what the streamer
 * asked for by clicking Replay on that row.
 *
 * Cost: a repeated copypasta still costs GPU every time. The duty-cycle
 * controls in gate.ts are what keep that from starving Home Assistant's voice
 * assistant.
 */
export function newAssetId(messageId: string): string {
  return createHash("sha256")
    .update(`${messageId}\x1f${randomBytes(8).toString("hex")}\x1f${env.TTS_PARAM_VERSION}`)
    .digest("hex");
}

/** 128-bit opaque key. The widget fetches audio by this, never by a path. */
export const newMediaKey = (): string => randomBytes(16).toString("hex");

/** Sharded so one directory never holds tens of thousands of entries. */
function relPath(hash: string): string {
  return path.join(hash.slice(0, 2), hash.slice(2, 4), `${hash}.mp3`);
}
export const absPath = (rel: string): string => path.join(env.AUDIO_DIR, rel);

/**
 * Can a replay reuse the clip this message already produced?
 *
 * Per-message reuse, never a content-addressed lookup: the caller passes the
 * message's OWN asset relation, so nothing here can attach one generation to a
 * different phrase.
 *
 * All three fields are required, not just audioId. `audio` is null once the
 * AudioAsset row is evicted (`onDelete: SetNull`), and `durationSec` is what
 * player.ts budgets playback with — a row missing it would fall back to a flat
 * 12s of card, so treat it as a miss and regenerate. `fileExists` is injected
 * so this stays a pure predicate; store.ts holds only the promise-based fs.
 */
export function canReuseAudio(
  m: { audioId: string | null; durationSec: number | null; audio: { path: string } | null },
  fileExists: (abs: string) => boolean,
): boolean {
  if (!m.audioId || !m.audio || !m.durationSec) return false;
  return fileExists(absPath(m.audio.path));
}

export interface StoredAudio {
  hash: string;
  rel: string;
  bytes: number;
  durationSec: number;
  normalized: boolean;
}

/**
 * The model returned something we will not put on a live broadcast.
 *
 * Thrown rather than reported as a duration of 0, so it lands in the worker's
 * handleFailure() and takes the ordinary retry-then-fail path with a real
 * message in Message.error.
 */
export class UnusableAudio extends Error {}

/** Below this it is not a clip — it is an error page, or nothing at all. */
const MIN_AUDIO_BYTES = 2048;

export interface StagedAudio {
  tmpPath: string;
  bytes: number;
  durationSec: number;
  normalized: boolean;
}

/**
 * Render and measure, but do NOT publish.
 *
 * Duration is probed from a real file rather than a pipe: `ffprobe -f mp3
 * pipe:0` cannot determine MP3 duration from a non-seekable stream and returns
 * nothing, which previously read as "unmeasurable, allow" and let a 31-second
 * run-on onto the stream for the text "hi".
 */
export async function stageAudio(raw: Buffer): Promise<StagedAudio> {
  await fs.mkdir(env.AUDIO_DIR, { recursive: true });
  const tmpPath = path.join(env.AUDIO_DIR, `.stage-${process.pid}-${randomBytes(6).toString("hex")}.mp3`);

  let out = raw;
  let normalized = false;
  if (env.TTS_NORMALIZE) {
    try {
      out = await loudnorm(raw);
      normalized = true;
    } catch (err) {
      logger.warn({ err }, "loudness normalize failed; staging raw audio");
    }
  }
  await fs.writeFile(tmpPath, out);

  /**
   * Both guards below used to be a single `?? 0`, which defeated the entire
   * point of the header above. A duration of 0 sails through judge() — it is
   * neither degenerate (0 > 2.5 is false) nor too long — and commits READY, at
   * which point player.ts reads the falsy duration and shows a flat
   * FALLBACK_PLAY_MS of silent card on stream, marked played. So a 0-byte body,
   * a JSON error, or an HTML error page from plomtts became 12 seconds of
   * confident silence. That is "unmeasurable reads as allow", reintroduced one
   * line below the comment warning against it.
   *
   * The two checks catch different things and both are needed: a truncated or
   * empty body fails the size floor, while a large non-mp3 (an HTML error page)
   * passes it and fails to probe.
   */
  if (out.length < MIN_AUDIO_BYTES) {
    await fs.unlink(tmpPath).catch(() => undefined);
    throw new UnusableAudio(`audio too small to be a clip: ${out.length} bytes`);
  }
  const durationSec = await probeDuration(tmpPath);
  if (durationSec === null) {
    await fs.unlink(tmpPath).catch(() => undefined);
    throw new UnusableAudio(`unmeasurable audio (${out.length} bytes) — not a decodable mp3`);
  }
  return { tmpPath, bytes: out.length, durationSec, normalized };
}

export async function discardStaged(st: StagedAudio): Promise<void> {
  await fs.unlink(st.tmpPath).catch(() => undefined);
}

/** Publish a staged clip under its asset id. */
export async function commitStaged(
  assetId: string,
  voiceId: string,
  st: StagedAudio,
): Promise<StoredAudio> {
  const rel = relPath(assetId);
  const abs = absPath(rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  // rename is atomic on the same filesystem, so a crash can never leave a
  // truncated mp3 that we then serve to a live stream.
  await fs.rename(st.tmpPath, abs);

  await prisma.audioAsset.create({
    data: {
      id: assetId, voiceId, path: rel,
      bytes: st.bytes, durationSec: st.durationSec, normalized: st.normalized,
    },
  });
  return { hash: assetId, rel, bytes: st.bytes, durationSec: st.durationSec, normalized: st.normalized };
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
