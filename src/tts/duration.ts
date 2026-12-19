/**
 * Upper bound on plausible speech length for a piece of text.
 *
 * The plomtts TTS backend "runs on" with very short prompts: instead of stopping it keeps
 * generating and echoes the reference speaker, so the OUTPUT GETS LONGER AS THE
 * INPUT GETS SHORTER. Measured against the live server with the Kratos voice:
 *
 *     "hi"                                          (2 chars)  → 14.6s
 *     "test"                                        (4 chars)  →  6.5s
 *     "this is a normal length sentence for …"     (47 chars)  →  2.6s
 *
 * On stream that is 15 seconds of a game character muttering unrelated lines
 * because a viewer cheered "hi". Natural speech runs 13–16 characters/second;
 * 7 c/s is a deliberately slack floor that still leaves ~2x headroom for a slow,
 * dramatic delivery, and the constant keeps very short text from being judged
 * impossibly strictly.
 */
export function expectedMaxSeconds(text: string): number {
  return Math.max(2.5, text.length / 7 + 1.5);
}

export interface DurationVerdict {
  seconds: number;
  /** True when the clip is far longer than the text could plausibly produce. */
  degenerate: boolean;
  /** True when it exceeds the channel's hard ceiling regardless of text. */
  tooLong: boolean;
}

export function judge(seconds: number, text: string, hardCapSeconds: number): DurationVerdict {
  return {
    seconds,
    degenerate: seconds > expectedMaxSeconds(text),
    tooLong: seconds > hardCapSeconds,
  };
}

/*
 * NOTE ON PROBING
 * ---------------
 * There is deliberately no buffer/pipe probe here. `ffprobe -f mp3 pipe:0`
 * cannot determine duration for MP3 from a non-seekable stream — it returns
 * nothing, which silently read as "unmeasurable, allow it" and let a 31s
 * run-on through for the text "hi". Duration is measured from a real file on
 * disk (see store.ts stageAudio), which is seekable and reliable.
 */
