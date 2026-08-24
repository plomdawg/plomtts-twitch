import { useEffect, useRef, useState } from "react";
import { api, type Voice, type QueueItem, type Stats, type WidgetPresence, type PreviewState } from "./api";

/* ── Widget URL ─────────────────────────────────────────────── */

export function WidgetPanel({ configured }: { configured: boolean }) {
  const [url, setUrl] = useState<string | null>(null);
  const [revealed, setRevealed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [grace, setGrace] = useState(0);

  async function rotate() {
    if (configured && !confirm("This replaces your current OBS URL. The old one keeps working for 10 minutes so your stream doesn't go silent. Continue?")) return;
    setBusy(true);
    try {
      const r = await api<{ url: string; graceMinutes: number }>("/api/widget/rotate", { method: "POST" });
      setUrl(r.url);
      setGrace(r.graceMinutes);
      setRevealed(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3 rounded-2xl border border-line bg-card p-5">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h3 className="text-sm font-semibold">OBS browser source</h3>
          <p className="mt-0.5 text-xs leading-relaxed text-muted">
            Add this as a Browser Source. Set its Width/Height to your canvas size, and leave
            “Control audio via OBS” on.
          </p>
        </div>
        <button
          onClick={rotate}
          disabled={busy}
          className="shrink-0 rounded-lg border border-line px-3 py-1.5 text-xs transition hover:border-accent/50 disabled:opacity-50"
        >
          {busy ? "…" : configured ? "Rotate" : "Generate"}
        </button>
      </div>

      {url ? (
        <>
          <div className="flex items-center gap-2">
            <code
              className={`min-w-0 flex-1 truncate rounded-lg border border-line bg-bg px-3 py-2 font-mono text-xs transition ${
                revealed ? "" : "blur-sm select-none"
              }`}
            >
              {url}
            </code>
            <button
              onClick={() => setRevealed((v) => !v)}
              className="rounded-lg border border-line px-2.5 py-2 text-xs text-muted hover:text-ink"
            >
              {revealed ? "Hide" : "Reveal"}
            </button>
            <CopyButton value={url} />
          </div>
          <p className="text-[11px] leading-relaxed text-danger">
            Anyone with this URL can watch your queue. Never show this panel — or your source
            properties — on stream. {grace > 0 && `Your previous URL stops working in ${grace} min.`}
          </p>
        </>
      ) : (
        <p className="text-xs text-muted">
          {configured
            ? "A URL already exists. Rotate to see a new one — the token itself is only ever shown once."
            : "No widget URL yet."}
        </p>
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
        ? "bg-danger text-white"
        : "bg-accent text-white hover:brightness-110";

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
  widget, scale, onScale, preview, onPreview,
}: {
  widget: WidgetPresence | null;
  scale: number;
  onScale: (v: number) => void;
  preview: PreviewState | null;
  onPreview: (on: boolean) => void;
}) {
  const vp = widget?.viewport ?? null;
  const small = vp ? vp.h < 900 || vp.w < 1600 : false;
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
          onClick={() => onPreview(!on)}
          className={`relative h-6 w-11 shrink-0 rounded-full transition-colors ${on ? "bg-accent" : "bg-line"}`}
        >
          <span
            className={`absolute top-0.5 size-5 rounded-full bg-white transition-transform ${
              on ? "translate-x-[1.375rem]" : "translate-x-0.5"
            }`}
          />
        </button>
        <div className="min-w-0 flex-1 text-xs leading-relaxed">
          <div className="font-medium text-ink">Show example message</div>
          <div className="text-muted">
            {on ? (
              <>
                A silent sample card is on your stream right now
                {left && <> — hides itself in <span className="font-mono tabular-nums">{left}</span></>}.
                Real messages still play over it.
              </>
            ) : (
              <>Displays a silent sample card so you can position the source. No bits, no audio.</>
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

      {vp ? (
        small ? (
          <div className="rounded-xl border border-warn/40 bg-warn/10 p-3 text-xs leading-relaxed">
            <strong className="font-semibold">Your browser source is {vp.w}×{vp.h}.</strong> OBS
            upscales it to fill your canvas, which is why the overlay looks soft. Set the source’s
            Width and Height to your canvas resolution (usually 1920×1080) and the text will be
            sharp — the size slider above is for taste, not sharpness.
          </div>
        ) : (
          <p className="text-xs text-muted">
            Browser source is {vp.w}×{vp.h}
            {vp.dpr !== 1 && ` @${vp.dpr}×`} — good, that renders 1:1.
            {vp.obsVersion && ` OBS browser ${vp.obsVersion}.`}
          </p>
        )
      ) : (
        <p className="text-xs text-muted">Connect the widget to see its resolution.</p>
      )}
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

export function TestPanel({ voices, onSent }: { voices: Voice[]; onSent: () => void }) {
  const [text, setText] = useState("");
  const [voiceId, setVoiceId] = useState(voices[0]?.id ?? "");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  async function send() {
    if (!text.trim()) return;
    setBusy(true);
    setMsg(null);
    try {
      const r = await api<{ status: string; reason?: string }>("/api/test-message", {
        method: "POST",
        body: JSON.stringify({ text, voiceId }),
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
        <select
          value={voiceId}
          onChange={(e) => setVoiceId(e.target.value)}
          className="rounded-lg border border-line bg-bg px-3 py-2 text-sm outline-none focus:border-accent/60"
        >
          {voices.map((v) => (
            <option key={v.id} value={v.id}>{v.name}</option>
          ))}
        </select>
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
          disabled={busy || !text.trim()}
          className="rounded-lg bg-accent px-4 py-2 text-sm font-medium text-white transition hover:brightness-110 disabled:opacity-40"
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
  return (
    <li className="flex items-start gap-3 rounded-xl border border-line bg-card p-3">
      <span className={`mt-0.5 shrink-0 rounded-full border px-2 py-0.5 text-[10px] uppercase tracking-wide ${STATUS_TONE[m.status] ?? "border-line text-muted"}`}>
        {m.status.toLowerCase()}
      </span>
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
        {onReplay && m.text && (
          <button
            onClick={() => onReplay(m.id)}
            disabled={busy}
            title="Replay — jumps to the front of the queue"
            className="rounded-lg border border-line px-2 py-1 text-[11px] text-muted transition hover:border-accent/50 hover:text-ink disabled:opacity-40"
          >
            {busy ? "…" : "Replay"}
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
