import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { env } from "../env.js";
import { logger } from "../log/logger.js";
import { gate } from "./gate.js";
import { sha256 } from "../twitch/crypto.js";

const CACHE_DIR = path.join(env.AUDIO_DIR, "..", "avatars");

/**
 * Negative cache for upstream failures.
 *
 * Without it a voice whose upstream avatar is missing or erroring re-entered
 * the plomtts gate on EVERY request, because a failure wrote nothing to disk.
 * That gate is the single door in front of the server that also answers the
 * house's Home Assistant voice assistant, and the dashboard grid fires one
 * request per voice on a cold load — so one broken avatar turned a single page
 * view into tens of gate entries, each holding it for up to 15s.
 *
 * Keyed by voice id, which the caller reads from our own Voice table before
 * getting here, so this map is bounded by the voice catalogue and never by
 * anything a viewer supplies.
 */
const failedAt = new Map<string, number>();
const FAIL_TTL_MS = 10 * 60_000;
/** Rendered at 96px in the grid and ~72px on the overlay; 192 covers 2x DPI. */
const SIZE = 192;

/**
 * Disk-cached, downscaled avatars.
 *
 * Upstream avatars are raw source images — Kratos is a 1.5 MB PNG. Ten of those
 * in the dashboard grid is ~15 MB per load, and the same images are drawn on
 * the OBS overlay where a multi-megabyte fetch mid-stream is worse than ugly.
 * Every fetch also occupies the plomtts gate, competing with actual TTS.
 *
 * So: fetch once through the gate, resize with ffmpeg (already in the image for
 * loudness normalisation), and serve from disk forever after.
 */
export async function getAvatar(
  voiceId: string,
  upstreamPath: string,
): Promise<{ body: Buffer; contentType: string } | null> {
  const key = sha256(`${voiceId}:${SIZE}`).slice(0, 32);
  const file = path.join(CACHE_DIR, `${key}.png`);

  try {
    return { body: await fs.readFile(file), contentType: "image/png" };
  } catch {
    /* cache miss */
  }

  const lastFailure = failedAt.get(voiceId);
  if (lastFailure !== undefined && Date.now() - lastFailure < FAIL_TTL_MS) return null;

  let raw: Buffer;
  try {
    // dedupe(), not run(): a cold dashboard load requests every voice at once,
    // and several tabs or an overlay reload multiply that. Coalescing collapses
    // concurrent requests for the same voice into one gate entry.
    //
    // The body download lives INSIDE the callback. Awaiting arrayBuffer() after
    // the gate released let the transfer overlap the next holder's generation,
    // which is the contention the gate exists to prevent.
    raw = await gate.dedupe(`avatar:${voiceId}`, async () => {
      const res = await fetch(`${env.PLOMTTS_URL}/voices/${encodeURIComponent(voiceId)}/avatar`, {
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`avatar http ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    });
  } catch (err) {
    logger.warn({ err, voiceId }, "avatar fetch failed");
    failedAt.set(voiceId, Date.now());
    return null;
  }
  failedAt.delete(voiceId);

  let out: Buffer;
  try {
    out = await resize(raw);
  } catch (err) {
    logger.warn({ err, voiceId }, "avatar resize failed; serving original");
    out = raw;
  }

  await fs.mkdir(CACHE_DIR, { recursive: true }).catch(() => undefined);
  // Write-then-rename so a crash never leaves a truncated image that we would
  // then serve from cache forever.
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, out).then(() => fs.rename(tmp, file)).catch(() => undefined);

  return { body: out, contentType: "image/png" };
}

function resize(input: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const ff = spawn("ffmpeg", [
      "-hide_banner", "-loglevel", "error",
      "-i", "pipe:0",
      // Cover-crop to a square without distorting the portrait.
      "-vf", `scale=${SIZE}:${SIZE}:force_original_aspect_ratio=increase,crop=${SIZE}:${SIZE}`,
      "-frames:v", "1",
      "-f", "image2", "-c:v", "png", "-compression_level", "9",
      "pipe:1",
    ]);
    const chunks: Buffer[] = [];
    const errs: Buffer[] = [];
    ff.stdout.on("data", (c) => chunks.push(c));
    ff.stderr.on("data", (c) => errs.push(c));
    ff.on("error", reject);
    ff.on("close", (code) => {
      if (code === 0 && chunks.length) resolve(Buffer.concat(chunks));
      else reject(new Error(`ffmpeg exit ${code}: ${Buffer.concat(errs).toString().slice(0, 200)}`));
    });
    ff.stdin.on("error", () => undefined); // EPIPE if ffmpeg bails early
    ff.stdin.end(input);
  });
}
