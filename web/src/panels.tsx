import { useEffect, useRef, useState } from "react";
import { api, messageAudioUrl, voiceAvatarUrl, type Voice, type QueueItem, type Stats, type WidgetPresence, type PreviewState, type BitsMode, type BitsRule } from "./api";

/* ── Widget URL ─────────────────────────────────────────────── */

export function WidgetPanel({ url }: { url: string | null }) {
  return (
    <div className="space-y-3 rounded-2xl border border-line bg-card p-5">
      <div>
        <h3 className="text-sm font-semibold">OBS browser source</h3>
        <p className="mt-0.5 text-xs leading-relaxed text-muted">
          Add this as a Browser Source. Turn on &ldquo;Control audio via OBS&rdquo;.
          Recommended Width is 2000 and Height is 400.
        </p>
      </div>

      {url ? (
        <>
          <div className="flex items-center gap-2">
            <code className="min-w-0 flex-1 truncate rounded-lg border border-line bg-bg px-3 py-2 font-mono text-xs">
              {url}
            </code>
            <CopyButton value={url} />
          </div>
        </>
      ) : (
        <p className="text-xs text-muted">Loading…</p>
      )}
    </div>
  );
}

/**
 * Copy with visible confirmation. A button that silently succeeds is
 * indistinguishable from one that silently failed.
 */
export function CopyButton({ value, label = "Copy" }: { value: string; label?: string }) {
  const [state, setState] = useState<"idle" | "ok" | "fail">("idle");
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  async function copy() {
    window.clearTimeout(timer.current);
    try {
      await navigator.clipboard.writeText(value);
      setState("ok");
    } catch {
      // clipboard API needs a secure context and can be blocked outright
      try {
        const ta = document.createElement("textarea");
        ta.value = value;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
        setState("ok");
      } catch {
        setState("fail");
      }
    }
    timer.current = window.setTimeout(() => setState("idle"), 1800);
  }

  const tone =
    state === "ok"
      ? "bg-ok text-bg"
      : state === "fail"
        ? "bg-danger text-on-accent"
        : "bg-accent text-on-accent hover:bg-accent-hover";

  return (
    <button
      onClick={copy}
      aria-live="polite"
      className={`flex shrink-0 items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-medium transition-all duration-150 ${tone} ${
        state === "ok" ? "scale-105" : ""
      }`}
    >
      {state === "ok" ? (
        <>
          <svg viewBox="0 0 24 24" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
            <path d="M20 6 9 17l-5-5" />
          </svg>
          Copied
        </>
      ) : state === "fail" ? (
        "Copy failed"
      ) : (
        label
      )}
    </button>
  );
}

/* ── Overlay size + source-resolution advice ────────────────── */

/**
 * OBS scales a browser source up to fit the canvas. A source smaller than the
 * canvas therefore renders soft AND proportionally small — and that is
 * invisible from inside the page, so the dashboard is the only place it can be
 * diagnosed. We report the widget's real dimensions rather than telling the
 * streamer to go and check.
 */
export function OverlayPanel({
  widget, scale, onScale, preview, onPreview, voices,
}: {
  widget: WidgetPresence | null;
  scale: number;
  onScale: (v: number) => void;
  preview: PreviewState | null;
  onPreview: (on: boolean) => void;
  /** Only for turning the resolved preview voice id into a name. */
  voices: Voice[];
}) {
  const vp = widget?.viewport ?? null;
  const [left, setLeft] = useState<string>("");

  // Live countdown so it is obvious the sample is on and when it lapses.
  useEffect(() => {
    if (!preview?.on || !preview.until) { setLeft(""); return; }
    const tick = () => {
      const ms = preview.until! - Date.now();
      if (ms <= 0) { setLeft(""); return; }
      const m = Math.floor(ms / 60000);
      const s = Math.floor((ms % 60000) / 1000);
      setLeft(`${m}:${String(s).padStart(2, "0")}`);
    };
    tick();
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, [preview?.on, preview?.until]);

  const on = Boolean(preview?.on);
  // The SERVER's resolved pick. This is why the panel still takes `voices` with
  // no picker of its own: when "Random" is selected the dropdown cannot know
  // which voice was actually chosen, so this readout is the only way to see it.
  const previewVoiceName = preview?.voiceId
    ? voices.find((v) => v.id === preview.voiceId)?.name ?? preview.voiceId
    : null;

  return (
    <div className="space-y-3 rounded-2xl border border-line bg-card p-5">
      <div>
        <h3 className="text-sm font-semibold">Overlay size &amp; preview</h3>
        <p className="mt-0.5 text-xs text-muted">
          Applies to your live OBS source immediately — no need to touch OBS.
        </p>
      </div>

      <div
        className={`flex items-center gap-3 rounded-xl border p-3 ${
          on ? "border-accent/50 bg-accent/10" : "border-line"
        }`}
      >
        <button
          role="switch"
          aria-checked={on}
          aria-label="Show example message"
          onClick={() => onPreview(!on)}
          className={`relative h-6 w-11 shrink-0 rounded-full transition-colors ${on ? "bg-accent" : "bg-line"}`}
        >
          {/*
            left-0.5 is load-bearing. The knob is absolute with `top` but no
            `left`, so its horizontal position fell back to the STATIC position
            — and a <button> has a UA default of text-align: center, which
            Tailwind's preflight does not reset. So the knob sat centred (~14px
            into a 44px track) instead of at 2px, and the "on" transform of
            1.375rem put it at ~34px, hanging 10px outside the pill.

            Anchored at left-0.5, the travel is exactly
            track(2.75rem) - knob(1.25rem) - 2*inset(0.125rem) = 1.25rem,
            which is translate-x-5. Both ends now inset by the same 2px.
          */}
          <span
            className={`absolute left-0.5 top-0.5 size-5 rounded-full bg-white transition-transform ${
              on ? "translate-x-5" : "translate-x-0"
            }`}
          />
        </button>
        <div className="min-w-0 flex-1 text-xs leading-relaxed">
          <div className="font-medium text-ink">Show example message</div>
          <div className="text-muted">
            {on ? (
              <>
                A silent sample card is on your stream right now
                {previewVoiceName && <>, speaking as <span className="text-ink">{previewVoiceName}</span></>}
                {left && <> — hides itself in <span className="font-mono tabular-nums">{left}</span></>}.
                Real messages still play over it.
              </>
            ) : (
              <>Displays a silent sample card, so you can position the source.</>
            )}
          </div>
        </div>
      </div>

      <div className="flex items-center gap-3">
        <input
          type="range" min={0.6} max={2.2} step={0.05} value={scale}
          onChange={(e) => onScale(Number(e.target.value))}
          className="h-1.5 flex-1 cursor-pointer appearance-none rounded-full bg-line accent-accent"
        />
        <span className="w-12 shrink-0 text-right font-mono text-xs tabular-nums text-muted">
          {scale.toFixed(2)}×
        </span>
      </div>
    </div>
  );
}

/* ── Bits ───────────────────────────────────────────────────── */

export function BitsPanel({ stats }: { stats: Stats | null }) {
  if (!stats) return null;
  const fmt = (n: number) => n.toLocaleString();
  return (
    <div className="grid gap-3 sm:grid-cols-3">
      <BitsStat
        label="This session"
        bits={stats.session.bits}
        msgs={stats.session.messages}
        hint={
          stats.sessionKnown
            ? stats.isLive
              ? "since you went live"
              : "since your last stream started"
            : "no stream seen yet"
        }
        dim={!stats.sessionKnown}
        fmt={fmt}
      />
      <BitsStat label="Today" bits={stats.today.bits} msgs={stats.today.messages} hint="since midnight" fmt={fmt} />
      <BitsStat label="Lifetime" bits={stats.lifetime.bits} msgs={stats.lifetime.messages} hint="all time" fmt={fmt} />
    </div>
  );
}

function BitsStat({
  label, bits, msgs, hint, dim, fmt,
}: { label: string; bits: number; msgs: number; hint: string; dim?: boolean; fmt: (n: number) => string }) {
  return (
    <div className={`rounded-2xl border border-line bg-card p-4 ${dim ? "opacity-55" : ""}`}>
      <div className="text-[11px] uppercase tracking-[0.12em] text-muted">{label}</div>
      <div className="mt-1 flex items-baseline gap-1.5">
        <span className="text-2xl font-semibold tabular-nums text-accent">{fmt(bits)}</span>
        <span className="text-xs text-muted">bits</span>
      </div>
      <div className="text-xs text-muted">
        {fmt(msgs)} message{msgs === 1 ? "" : "s"} · {hint}
      </div>
    </div>
  );
}

/* ── Test message ───────────────────────────────────────────── */

/**
 * Sentinel for the Random option. Not a voice id — the server treats any
 * unrecognised value as "pick one at random", so it needs no special case
 * there, and resolving it client-side for the test panel means the queue row
 * names the voice that actually spoke.
 */
export const RANDOM_VOICE = "__random__";

/** The voice picker, shared by the test message and the overlay preview. */
export function VoicePicker({
  voices, voiceId, onVoiceId, className = "",
}: {
  voices: Voice[];
  voiceId: string;
  onVoiceId: (v: string) => void;
  className?: string;
}) {
  return (
    <select
      aria-label="Voice"
      value={voiceId}
      onChange={(e) => onVoiceId(e.target.value)}
      className={`rounded-lg border border-line bg-bg px-3 py-2 text-sm outline-none focus:border-accent/60 ${className}`}
    >
      <option value={RANDOM_VOICE}>Random voice</option>
      {voices.map((v) => (
        <option key={v.id} value={v.id}>{v.name}</option>
      ))}
    </select>
  );
}

export function TestPanel({
  voices, voiceId, onVoiceId, onSent,
}: {
  voices: Voice[];
  voiceId: string;
  onVoiceId: (v: string) => void;
  onSent: () => void;
}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  async function send() {
    if (!text.trim()) return;
    // Resolve Random HERE rather than server-side: `voices` is already the
    // selectable set with hidden voices excluded, and sending a concrete id
    // means the queue row, the history and the overlay all name the voice that
    // actually spoke instead of showing a sentinel.
    const resolved =
      voiceId === RANDOM_VOICE
        ? (voices[Math.floor(Math.random() * voices.length)]?.id ?? "")
        : voiceId;
    if (!resolved) return; // voices not loaded yet; the button is disabled too
    setBusy(true);
    setMsg(null);
    try {
      const r = await api<{ status: string; reason?: string }>("/api/test-message", {
        method: "POST",
        body: JSON.stringify({ text, voiceId: resolved }),
      });
      setMsg(r.status === "rejected" ? `Rejected: ${r.reason}` : `Queued (${r.status})`);
      if (r.status !== "rejected") setText("");
      onSent();
    } catch (e: any) {
      setMsg(e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3 rounded-2xl border border-line bg-card p-5">
      <div>
        <h3 className="text-sm font-semibold">Send a test message</h3>
        <p className="mt-0.5 text-xs text-muted">
          Skips the bits minimum, but goes through the same filters and the same queue.
        </p>
      </div>
      <div className="flex flex-wrap gap-2">
        <VoicePicker voices={voices} voiceId={voiceId} onVoiceId={onVoiceId} />
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && send()}
          placeholder="say something…"
          maxLength={200}
          className="min-w-[12rem] flex-1 rounded-lg border border-line bg-bg px-3 py-2 text-sm outline-none placeholder:text-muted focus:border-accent/60"
        />
        <button
          onClick={send}
          disabled={busy || !text.trim() || voices.length === 0}
          className="rounded-lg bg-accent px-4 py-2 text-sm font-medium text-on-accent transition hover:bg-accent-hover disabled:opacity-40"
        >
          {busy ? "…" : "Speak"}
        </button>
      </div>
      {msg && <p className="text-xs text-muted">{msg}</p>}
    </div>
  );
}

/* ── Queue ──────────────────────────────────────────────────── */

const STATUS_TONE: Record<string, string> = {
  PENDING: "border-muted/30 bg-muted/10 text-muted",
  HELD: "border-warn/30 bg-warn/10 text-warn",
  GENERATING: "border-accent/30 bg-accent/10 text-accent",
  READY: "border-ok/30 bg-ok/10 text-ok",
  PLAYING: "border-ok/40 bg-ok/15 text-ok",
  PLAYED: "border-line bg-line/20 text-muted",
  SKIPPED: "border-line bg-line/20 text-muted",
  EXPIRED: "border-line bg-line/20 text-muted",
  FAILED: "border-danger/30 bg-danger/10 text-danger",
  REJECTED: "border-danger/30 bg-danger/10 text-danger",
};

export function QueueControls({
  enabled, onToggle, busy,
}: { enabled: boolean; onToggle: (v: boolean) => void; busy: boolean }) {
  return (
    <button
      onClick={() => onToggle(!enabled)}
      disabled={busy}
      title={enabled ? "Stop processing the queue" : "Resume processing the queue"}
      className={`flex items-center gap-2 rounded-lg border px-3 py-1.5 text-xs font-medium transition disabled:opacity-50 ${
        enabled
          ? "border-line text-muted hover:border-warn/50 hover:text-warn"
          : "border-warn/50 bg-warn/10 text-warn"
      }`}
    >
      {enabled ? (
        <>
          <svg viewBox="0 0 24 24" className="size-3.5" fill="currentColor"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>
          Pause queue
        </>
      ) : (
        <>
          <svg viewBox="0 0 24 24" className="size-3.5" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
          Queue paused — resume
        </>
      )}
    </button>
  );
}

/**
 * Only one preview may sound at a time, tracked module-side rather than in
 * React state because it has to reach ACROSS rows: two clips overlapping in a
 * streamer's headphones is indistinguishable from the double-audio bug the
 * server-driven player exists to prevent.
 */
let activePreview: { stop: () => void } | null = null;

/**
 * Play this message's clip in the streamer's own browser. Nothing is queued,
 * nothing is broadcast, no widget hears it — the stream-facing sibling is
 * Replay, one button over.
 */
function PreviewButton({ id }: { id: string }) {
  const [state, setState] = useState<"idle" | "playing" | "error">("idle");
  const audioRef = useRef<HTMLAudioElement | null>(null);
  /** Stable identity for the module-level registry; `.stop` is re-pointed at
   *  the current render's closure each time playback starts. */
  const holder = useRef<{ stop: () => void }>({ stop: () => {} });

  function stop(): void {
    const a = audioRef.current;
    audioRef.current = null;
    if (a) {
      a.pause();
      // Pausing alone leaves the element holding the response open; dropping the
      // src is what actually releases it.
      a.removeAttribute("src");
      a.load();
    }
    if (activePreview === holder.current) activePreview = null;
    setState("idle");
  }

  // Rows are remounted on every poll-driven list change and on a channel
  // switch. Without this the element outlives its button and keeps playing with
  // nothing left on screen to stop it.
  useEffect(() => () => { holder.current.stop(); }, []);

  function play(): void {
    activePreview?.stop();
    const a = new Audio(messageAudioUrl(id));
    a.onended = stop;
    a.onerror = () => {
      audioRef.current = null;
      if (activePreview === holder.current) activePreview = null;
      setState("error");
    };
    audioRef.current = a;
    holder.current.stop = stop;
    activePreview = holder.current;
    setState("playing");
    // Autoplay policy: a real click satisfies it, so a rejection here means the
    // clip is gone (evicted between the poll and the click) rather than blocked.
    a.play().catch(() => {
      audioRef.current = null;
      if (activePreview === holder.current) activePreview = null;
      setState("error");
    });
  }

  const playing = state === "playing";
  return (
    <button
      onClick={() => (playing ? stop() : play())}
      title={
        state === "error"
          ? "Could not play — the clip may have been cleaned up. Click to retry."
          : playing
            ? "Stop the preview"
            : "Play it here, in this browser only — the stream hears nothing"
      }
      className={`rounded-lg border px-2 py-1 text-[11px] transition ${
        state === "error"
          ? "border-danger/50 text-danger"
          : playing
            ? "border-accent/50 text-ink"
            : "border-line text-muted hover:border-accent/50 hover:text-ink"
      }`}
    >
      {playing ? "Stop" : state === "error" ? "Retry" : "Preview"}
    </button>
  );
}

function Row({
  m, onSkip, onReplay, busyId,
}: {
  m: QueueItem;
  onSkip?: (id: string) => void;
  onReplay?: (id: string) => void;
  busyId: string | null;
}) {
  const live = ["PENDING", "HELD", "GENERATING", "READY", "PLAYING"].includes(m.status);
  const busy = busyId === m.id;
  /**
   * Same allowlist the replay route enforces. Without it the queue panel shows
   * a Replay button on live rows and history shows one on REJECTED rows, both
   * of which 409 on every click.
   */
  const replayable = ["PLAYED", "SKIPPED", "FAILED", "EXPIRED"].includes(m.status);
  /** No clip on disk — skipped before generation, failed, or evicted. */
  const cached = m.hasAudio === true;
  return (
    <li className="flex items-start gap-3 rounded-xl border border-line bg-card p-3">
      <span className={`mt-0.5 shrink-0 rounded-full border px-2 py-0.5 text-[10px] uppercase tracking-wide ${STATUS_TONE[m.status] ?? "border-line text-muted"}`}>
        {m.status.toLowerCase()}
      </span>
      {/* The same face the overlay puts on stream, at a size that reads at a
          glance rather than needing the id underneath it. Voiceless rows (a
          message rejected before parsing picked one) get an empty frame so the
          column stays aligned down a mixed list. */}
      {m.voiceId ? (
        <img
          src={voiceAvatarUrl(m.voiceId)}
          alt=""
          loading="lazy"
          title={m.voiceId}
          className="size-11 shrink-0 rounded-lg object-cover ring-1 ring-line"
        />
      ) : (
        <div className="size-11 shrink-0 rounded-lg border border-dashed border-line" />
      )}
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs text-muted">
          <span className="font-medium text-ink">
            {m.isAnonymous ? "Anonymous" : (m.requesterDisplayName ?? "—")}
          </span>
          {m.bits > 0 && <span className="font-medium text-accent">{m.bits.toLocaleString()} bits</span>}
          {m.voiceId && <span className="truncate">· {m.voiceId}</span>}
          {m.durationSec ? <span>· {m.durationSec.toFixed(1)}s</span> : null}
          {m.truncated && <span className="text-warn">· truncated</span>}
          {m.rejectionReason && <span className="text-danger">· {m.rejectionReason}</span>}
        </div>
        <p className="mt-0.5 break-words text-sm">{m.text || <span className="italic text-muted">(redacted)</span>}</p>
      </div>
      <div className="flex shrink-0 gap-1">
        {/* Drawn off the same `hasAudio` flag as the Replay/Re-queue label: no
            clip on disk means there is nothing to preview either. */}
        {cached && m.text && <PreviewButton id={m.id} />}
        {onReplay && replayable && m.text && (
          <button
            onClick={() => onReplay(m.id)}
            disabled={busy}
            title={
              cached
                ? "Replay the take that already aired — jumps to the front of the queue, no new generation"
                : "Re-queue — nothing was generated for this one, so it makes a fresh take"
            }
            className="rounded-lg border border-line px-2 py-1 text-[11px] text-muted transition hover:border-accent/50 hover:text-ink disabled:opacity-40"
          >
            {busy ? "…" : cached ? "Replay" : "Re-queue"}
          </button>
        )}
        {live && onSkip && (
          <button
            onClick={() => onSkip(m.id)}
            disabled={busy}
            title="Skip this message"
            className="rounded-lg border border-line px-2 py-1 text-[11px] text-muted transition hover:border-danger/50 hover:text-danger disabled:opacity-40"
          >
            Skip
          </button>
        )}
      </div>
    </li>
  );
}

export function QueuePanel({
  items, onSkip, onReplay, busyId,
}: {
  items: QueueItem[];
  onSkip: (id: string) => void;
  onReplay: (id: string) => void;
  busyId: string | null;
}) {
  if (items.length === 0) {
    return (
      <div className="rounded-2xl border border-dashed border-line p-8 text-center text-sm text-muted">
        Queue is empty. Cheer on stream, or send a test message above.
      </div>
    );
  }
  return (
    <ul className="space-y-2">
      {items.map((m) => (
        <Row key={m.id} m={m} onSkip={onSkip} onReplay={onReplay} busyId={busyId} />
      ))}
    </ul>
  );
}

export function HistoryPanel({
  items, onReplay, busyId,
}: { items: QueueItem[]; onReplay: (id: string) => void; busyId: string | null }) {
  if (items.length === 0) {
    return (
      <div className="rounded-2xl border border-dashed border-line p-6 text-center text-sm text-muted">
        Nothing has played yet.
      </div>
    );
  }
  return (
    <ul className="space-y-2">
      {items.map((m) => (
        <Row key={m.id} m={m} onReplay={onReplay} busyId={busyId} />
      ))}
    </ul>
  );
}

/* ── Bits threshold ─────────────────────────────────────────── */

/**
 * The bits gate. Mounted only once the real values have loaded, so the initial
 * state is never a placeholder that silently becomes the saved value — the same
 * trap the voice dropdown fell into.
 *
 * Local state is intentionally NOT re-seeded from props: the dashboard polls
 * every 3s and would otherwise overwrite whatever is half-typed in the input.
 */
export function ThresholdPanel({ initial, onSaved }: { initial: BitsRule; onSaved: () => void }) {
  const [mode, setMode] = useState<BitsMode>(initial.bitsMode);
  const [bits, setBits] = useState(String(initial.minBits));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const parsed = Math.round(Number(bits));
  const valid = Number.isFinite(parsed) && parsed >= 1;
  const dirty = mode !== initial.bitsMode || parsed !== initial.minBits;

  async function save() {
    if (!valid || !dirty) return;
    setBusy(true);
    setMsg(null);
    try {
      await api<BitsRule>("/api/settings", {
        method: "PATCH",
        body: JSON.stringify({ minBits: parsed, bitsMode: mode }),
      });
      setMsg("Saved");
      onSaved();
    } catch (e: any) {
      setMsg(e.message ?? "failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3 rounded-2xl border border-line bg-card p-5">
      <div>
        <h3 className="text-sm font-semibold">Bits threshold</h3>
        <p className="mt-0.5 text-xs text-muted">
          How much a cheer must be worth before it is spoken on stream.
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <select
          aria-label="Threshold mode"
          value={mode}
          onChange={(e) => setMode(e.target.value as BitsMode)}
          className="rounded-lg border border-line bg-bg px-3 py-2 text-sm outline-none focus:border-accent/60"
        >
          <option value="AT_LEAST">At least</option>
          <option value="EXACT">Exactly</option>
        </select>
        <input
          aria-label="Bits amount"
          type="number"
          min={1}
          step={1}
          value={bits}
          onChange={(e) => setBits(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && save()}
          className="w-28 rounded-lg border border-line bg-bg px-3 py-2 text-sm tabular-nums outline-none focus:border-accent/60"
        />
        <span className="text-xs text-muted">bits</span>
        <button
          onClick={save}
          disabled={busy || !valid || !dirty}
          className="rounded-lg bg-accent px-4 py-2 text-sm font-medium text-on-accent transition hover:bg-accent-hover disabled:opacity-40"
        >
          {busy ? "…" : "Save"}
        </button>
      </div>

      {/* Spell out the rule rather than making the streamer infer it from the
          words "at least" — the boundary is the whole point of this control. */}
      <p className="text-xs text-muted">
        {!valid ? (
          <span className="text-danger">Must be 1 bit or more.</span>
        ) : mode === "EXACT" ? (
          <>
            Only a cheer of <span className="text-ink tabular-nums">exactly {parsed}</span> bits is
            spoken. A bigger cheer is turned away — use this to make TTS a fixed price.
          </>
        ) : (
          <>
            A cheer of <span className="text-ink tabular-nums">{parsed}</span> bits or more is
            spoken; anything smaller is not.
          </>
        )}
        {msg && <span className="ml-1 text-ink">{msg}</span>}
      </p>
    </div>
  );
}
