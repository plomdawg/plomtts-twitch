/**
 * The ONLY place viewer-controlled strings become Prometheus label values.
 *
 * Why this file exists: a viewer types `cheer100 Xyzzy: hi`. If that voice name
 * reaches a metric label unvalidated, any viewer can mint an unlimited number
 * of Prometheus time series for 100 bits a pop — a cheap, real denial-of-service
 * against the monitoring host. Everything derived from a cheer is hostile input.
 *
 * Rule: a label value derived from viewer input MUST pass through one of these.
 */

const KNOWN_VOICES = new Set<string>();
const KNOWN_CHANNELS = new Set<string>();

export const UNKNOWN = "__unknown__";
export const UNMATCHED = "__unmatched__";

/** Called at boot and on every voice-cache refresh. */
export function setKnownVoices(ids: Iterable<string>): void {
  KNOWN_VOICES.clear();
  for (const id of ids) KNOWN_VOICES.add(id.toLowerCase());
}

export function setKnownChannels(logins: Iterable<string>): void {
  KNOWN_CHANNELS.clear();
  for (const l of logins) KNOWN_CHANNELS.add(l.toLowerCase());
}

export function voiceLabel(raw: string | null | undefined): string {
  if (!raw) return "default";
  const v = raw.toLowerCase();
  return KNOWN_VOICES.has(v) ? v : UNKNOWN;
}

/**
 * Channel is operator-configured, but bound it anyway — a spoofed or
 * mis-parsed event payload must not be able to introduce a new series.
 */
export function channelLabel(raw: string | null | undefined): string {
  const c = (raw ?? "").toLowerCase();
  return KNOWN_CHANNELS.has(c) ? c : UNKNOWN;
}

/**
 * Route PATTERN, never req.url. Unmatched requests must collapse to a single
 * series or every 404-scanning bot on the internet mints a new one.
 */
export function routeLabel(req: { routeOptions?: { url?: string } }): string {
  return req.routeOptions?.url ?? UNMATCHED;
}
