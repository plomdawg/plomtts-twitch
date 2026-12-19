import { env } from "../env.js";

export class VoiceNotFound extends Error {
  constructor(public voiceId: string) {
    super(`plomtts: unknown voice ${voiceId}`);
  }
}
export class BadRequest extends Error {}
export class UpstreamError extends Error {
  constructor(public status: number, body: string) {
    super(`plomtts ${status}: ${body.slice(0, 200)}`);
  }
}

export interface PlomttsVoice {
  id: string;
  name: string;
  has_transcript: boolean;
  audio_format: string | null;
  created_at: string | null;
  /** Relative, e.g. "/voices/Alan Rickman/avatar". Null when the dir has no image. */
  avatar_url: string | null;
}

/**
 * Raw plomtts HTTP client. Callers MUST go through the gate — nothing here
 * serializes on its own.
 */
export async function listVoices(timeoutMs = 15_000): Promise<PlomttsVoice[]> {
  const res = await fetch(`${env.PLOMTTS_URL}/voices`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new UpstreamError(res.status, await res.text().catch(() => ""));
  const body = (await res.json()) as { voices: PlomttsVoice[]; total: number };
  return body.voices ?? [];
}

export interface GeneratedAudio {
  bytes: Buffer;
  /** plomtts's own X-Audio-Duration header; cross-check with ffprobe. */
  reportedDurationSec: number | null;
}

export async function generate(text: string, voiceId: string): Promise<GeneratedAudio> {
  const res = await fetch(`${env.PLOMTTS_URL}/tts`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    // snake_case: the API takes voice_id, not voiceId.
    body: JSON.stringify({ text, voice_id: voiceId }),
    // Ours is 120s; plomtts's own upstream is 300s. NOTE: aborting here frees
    // OUR socket but does NOT cancel their GPU job, so a timeout must be
    // followed by a long back-off, never an immediate retry.
    signal: AbortSignal.timeout(env.TTS_TIMEOUT_MS),
  });
  if (res.status === 404) throw new VoiceNotFound(voiceId);
  if (res.status === 400) throw new BadRequest(await res.text().catch(() => ""));
  if (!res.ok) throw new UpstreamError(res.status, await res.text().catch(() => ""));

  const dur = Number(res.headers.get("x-audio-duration"));
  return {
    // Complete body — plomtts does not stream.
    bytes: Buffer.from(await res.arrayBuffer()),
    reportedDurationSec: Number.isFinite(dur) ? dur : null,
  };
}

/**
 * Readiness probe. Hits the OmniVoice worker directly, NOT plomtts: plomtts's /health
 * is a hardcoded {"status":"ok"} that cannot fail, and it is itself blocked by
 * any in-flight generation. The worker is a separate process with its own event loop,
 * so it answers honestly even while the GPU is busy.
 */
export async function probeBackend(timeoutMs = 2_000): Promise<boolean> {
  try {
    const res = await fetch(env.FISH_HEALTH_URL, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok;
  } catch {
    return false;
  }
}
