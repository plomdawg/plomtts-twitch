import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { env } from "../env.js";
import { logger } from "../log/logger.js";
import { gate } from "./gate.js";
import { sha256 } from "../twitch/crypto.js";

const CACHE_DIR = path.join(env.AUDIO_DIR, "..", "avatars");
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

  let raw: Buffer;
  try {
    const res = await gate.run(() =>
      fetch(`${env.PLOMTTS_URL}/voices/${encodeURIComponent(voiceId)}/avatar`, {
        signal: AbortSignal.timeout(15_000),
      }),
    );
    if (!res.ok) return null;
    raw = Buffer.from(await res.arrayBuffer());
  } catch (err) {
    logger.warn({ err, voiceId }, "avatar fetch failed");
    return null;
  }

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
