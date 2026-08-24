import { useState } from "react";
import { api, type Voice, type QueueItem } from "./api";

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
            <button
              onClick={() => navigator.clipboard.writeText(url)}
              className="rounded-lg bg-accent px-3 py-2 text-xs font-medium text-white hover:brightness-110"
            >
              Copy
            </button>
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
  FAILED: "border-danger/30 bg-danger/10 text-danger",
};

export function QueuePanel({ items }: { items: QueueItem[] }) {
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
        <li key={m.id} className="flex items-start gap-3 rounded-xl border border-line bg-card p-3">
          <span
            className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] uppercase tracking-wide ${
              STATUS_TONE[m.status] ?? "border-line text-muted"
            }`}
          >
            {m.status.toLowerCase()}
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex items-baseline gap-2 text-xs text-muted">
              <span className="font-medium text-ink">
                {m.isAnonymous ? "Anonymous" : (m.requesterDisplayName ?? "—")}
              </span>
              {m.bits > 0 && <span className="text-accent">{m.bits} bits</span>}
              {m.voiceId && <span className="truncate">· {m.voiceId}</span>}
              {m.truncated && <span className="text-warn">· truncated</span>}
            </div>
            <p className="mt-0.5 break-words text-sm">{m.text}</p>
          </div>
        </li>
      ))}
    </ul>
  );
}
