import { useEffect, useRef, useState } from "react";
import { api, setViewingAs, viewingAs, type AdminChannel, type Me, type Voice, type Status, type QueueItem, type WidgetPresence, type Stats, type PreviewState, type BitsMode, type BitsRule } from "./api";
import { WidgetPanel, TestPanel, QueuePanel, HistoryPanel, QueueControls, BitsPanel, OverlayPanel, ThresholdPanel, RANDOM_VOICE } from "./panels";

const CHEER_EXAMPLE = "cheer100 Kratos: hey it's me, kratos";

export default function App() {
  const [me, setMe] = useState<Me | null>(null);
  const [voices, setVoices] = useState<Voice[]>([]);
  const [status, setStatus] = useState<Status | null>(null);
  // Null until the admin list has answered, so the bar never claims "nobody
  // else has signed in" while the fetch is still in flight.
  const [channels, setChannels] = useState<AdminChannel[] | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    api<Me>("/api/auth/me")
      .then((m) => {
        /**
         * Drop an override the server did not confirm.
         *
         * `viewingAs` is echoed back by /api/auth/me, so a stored selector that
         * no longer applies — a different user signed in on this browser, admin
         * was removed from ADMIN_TWITCH_LOGINS — clears itself instead of
         * 403ing every poll for the rest of time.
         */
        if (viewingAs() && !m.viewingAs) {
          setViewingAs(null);
          location.reload();
          return;
        }
        setMe(m);
        if (m.user?.isAdmin) {
          api<{ channels: AdminChannel[] }>("/api/admin/channels")
            .then((r) => setChannels(r.channels))
            .catch(() => {});
        }
      })
      .catch((e) => setErr(String(e.message)));
    api<{ voices: Voice[] }>("/api/voices").then((r) => setVoices(r.voices)).catch(() => {});
    const tick = () => api<Status>("/api/status").then(setStatus).catch(() => {});
    tick();
    const t = setInterval(tick, 15_000);
    return () => clearInterval(t);
  }, []);

  if (err) return <Shell><Panel tone="danger">Couldn’t reach the API: {err}</Panel></Shell>;
  if (!me) return <Shell><div className="text-muted">Loading…</div></Shell>;

  /**
   * A full reload, not a re-render: the dashboard holds a channel's worth of
   * state (queue, history, bits rule, overlay scale, in-flight polls) and
   * carrying any of it across a switch would show one channel's numbers under
   * another channel's name.
   */
  const switchTo = (login: string | null) => {
    setViewingAs(login);
    location.reload();
  };

  return (
    <Shell me={me} status={status}>
      {me.authenticated && me.user!.isAdmin && (
        <AdminChannelBar me={me} channels={channels} onSwitch={switchTo} />
      )}
      {!me.authenticated ? (
        <Landing configured={me.twitchConfigured} voices={voices} />
      ) : !me.channel ? (
        me.viewingAs ? (
          <Panel tone="danger" className="max-w-xl space-y-2">
            <h2 className="text-lg font-semibold">No such channel</h2>
            <p className="text-sm leading-relaxed text-muted">
              Nothing is installed for{" "}
              <span className="font-mono text-ink">{me.viewingAs}</span>. They have to sign in
              with Twitch here once before there is a dashboard to look at.
            </p>
          </Panel>
        ) : (
          <Pending login={me.user!.login} />
        )
      ) : (
        <Dashboard me={me} voices={voices} status={status} />
      )}
    </Shell>
  );
}

/**
 * Admin channel switcher.
 *
 * Every control below this bar acts on the selected channel for real — Test
 * speaks on their stream, Pause stops their queue — so while an override is
 * active this renders as a loud banner rather than a quiet dropdown. It is the
 * only affordance that says whose dashboard you are looking at once the header
 * avatar and name have switched too.
 */
function AdminChannelBar({
  me,
  channels,
  onSwitch,
}: {
  me: Me;
  channels: AdminChannel[] | null;
  onSwitch: (login: string | null) => void;
}) {
  const own = me.user!.login;
  const active = me.viewingAs ?? null;
  const others = (channels ?? []).filter((c) => c.login !== own);
  const viewed = (channels ?? []).find((c) => c.login === active);

  const picker = (
    <select
      aria-label="Dashboard to view"
      value={active ?? ""}
      onChange={(e) => onSwitch(e.target.value || null)}
      className="rounded-lg border border-line bg-bg px-3 py-2 text-sm outline-none focus:border-accent/60"
    >
      <option value="">My channel ({own})</option>
      {others.map((c) => (
        <option key={c.id} value={c.login}>
          {c.displayName} ({c.login}){c.isLive ? " • live" : ""}
        </option>
      ))}
      {/* An override can outlive its row (channel pruned, login renamed); keep
          it selectable so the dropdown still reflects the actual scope. */}
      {active && !viewed && <option value={active}>{active}</option>}
    </select>
  );

  if (!active) {
    return (
      <div className="mb-6 flex flex-wrap items-center gap-3 rounded-2xl border border-line bg-card px-4 py-3">
        <span className="rounded-md border border-accent/40 bg-accent/10 px-2 py-0.5 text-[11px] uppercase tracking-[0.12em] text-accent">
          admin
        </span>
        <span className="text-sm text-muted">
          {channels === null
            ? "Loading channels…"
            : others.length > 0
              ? "View another channel’s dashboard to test with them."
              : "No other channels have signed in here yet."}
        </span>
        <div className="ml-auto">{picker}</div>
      </div>
    );
  }

  return (
    <div className="mb-6 space-y-3 rounded-2xl border border-warn/40 bg-warn/10 px-4 py-3.5">
      <div className="flex flex-wrap items-center gap-3">
        <span className="rounded-md border border-warn/50 bg-warn/15 px-2 py-0.5 text-[11px] uppercase tracking-[0.12em] text-warn">
          viewing as admin
        </span>
        <span className="text-sm leading-relaxed">
          This is{" "}
          <strong className="font-semibold">{viewed?.displayName ?? active}</strong>
          ’s dashboard. Test, Pause, Skip and Replay all act on{" "}
          <strong className="font-semibold">their</strong> stream.
        </span>
        <div className="ml-auto flex items-center gap-2">
          {picker}
          <button
            onClick={() => onSwitch(null)}
            className="rounded-lg border border-line px-2.5 py-2 text-xs text-muted transition hover:border-accent/50 hover:text-ink"
          >
            Back to mine
          </button>
        </div>
      </div>
    </div>
  );
}

/* ─────────────────────────── layout ─────────────────────────── */

function Shell({
  children,
  me,
  status,
}: {
  children: React.ReactNode;
  me?: Me;
  status?: Status | null;
}) {
  return (
    <div className="relative min-h-dvh">
      <header className="sticky top-0 z-10 border-b border-line bg-bg/80 backdrop-blur-xl">
        <div className="mx-auto flex max-w-5xl items-center gap-3 px-5 py-3.5">
          <Logo />
          <div className="min-w-0">
            <div className="text-[15px] font-semibold leading-tight tracking-tight">
              plomtts <span className="text-muted">·</span> twitch
            </div>
            <div className="truncate text-[11px] leading-tight text-muted">
              put a chat on
            </div>
          </div>
          <div className="ml-auto flex items-center gap-2">
            {status && <BackendPill ready={status.backend.ready} />}
            {me?.authenticated && (
              <>
                <span className="hidden text-xs text-muted sm:inline">{me.user!.displayName}</span>
                <button
                  onClick={() =>
                    api("/api/auth/logout", { method: "POST" }).then(() => location.reload())
                  }
                  className="rounded-lg border border-line px-2.5 py-1.5 text-xs text-muted transition hover:border-accent/50 hover:text-ink"
                >
                  Sign out
                </button>
              </>
            )}
          </div>
        </div>
      </header>
      <main className="relative mx-auto max-w-5xl px-5 py-8">{children}</main>
      <footer className="mx-auto max-w-5xl px-5 pb-10 text-[11px] text-muted">
        {status && (
          <>
            build <span className="font-mono">{status.version}</span>
          </>
        )}
      </footer>
    </div>
  );
}

function Logo() {
  return (
    <div className="grid size-9 shrink-0 place-items-center rounded-xl bg-gradient-to-br from-accent to-accentdim shadow-[0_6px_18px_-6px] shadow-accent/70">
      <svg viewBox="0 0 24 24" className="size-5 text-on-accent" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
        <path d="M6 9v6M10 5v14M14 8v8M18 11v2" />
      </svg>
    </div>
  );
}

function BackendPill({ ready }: { ready: boolean }) {
  return (
    <span
      title={
        ready
          ? "OmniVoice is warm and answering"
          : "Voice engine cold — first generation takes ~5 minutes while it warms up"
      }
      className={`flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] ${
        ready ? "border-ok/30 bg-ok/10 text-ok" : "border-warn/30 bg-warn/10 text-warn"
      }`}
    >
      <span className={`size-1.5 rounded-full ${ready ? "bg-ok dot-live" : "bg-warn"}`} />
      {ready ? "voice engine ready" : "warming up"}
    </span>
  );
}

function Panel({
  children,
  tone = "default",
  className = "",
}: {
  children: React.ReactNode;
  tone?: "default" | "danger" | "accent";
  className?: string;
}) {
  const tones = {
    default: "border-line bg-card",
    danger: "border-danger/40 bg-danger/10",
    accent: "border-accent/40 bg-accent/10",
  } as const;
  return (
    <div className={`rounded-2xl border p-5 ${tones[tone]} ${className}`}>{children}</div>
  );
}

/* ─────────────────────────── screens ─────────────────────────── */

function Landing({ configured, voices }: { configured: boolean; voices: Voice[] }) {
  return (
    <div className="space-y-8">
      <section className="space-y-4">
        <h1 className="max-w-2xl text-3xl font-semibold leading-[1.15] tracking-tight sm:text-4xl">
          Your chat cheers.
          <br />
          <span className="bg-gradient-to-r from-accent to-accentlight bg-clip-text text-transparent">
            Your stream talks back.
          </span>
        </h1>
        <p className="max-w-xl text-[15px] leading-relaxed text-muted">
          Viewers cheer bits with a message and it’s spoken live on stream in the voice they
          picked, with an on-screen card. You keep a queue, a skip button, and a kill switch.
        </p>
        <div className="inline-flex items-center gap-2 rounded-xl border border-line bg-surface px-3.5 py-2.5 font-mono text-sm">
          <span className="text-accent">{CHEER_EXAMPLE.split(" ")[0]}</span>
          <span className="text-ink">{CHEER_EXAMPLE.split(" ").slice(1).join(" ")}</span>
        </div>
        <div className="pt-2">
          {configured ? (
            <a
              href="/api/auth/twitch/login"
              className="inline-flex items-center gap-2.5 rounded-xl bg-twitch px-5 py-3 text-[15px] font-semibold text-on-accent transition hover:brightness-110"
            >
              <svg viewBox="0 0 24 24" className="size-5" fill="currentColor">
                <path d="M4.3 0 1 3.3v17.4h5.7V24l3.3-3.3h4.7L21 14.4V0H4.3zm14.7 13.4-3.3 3.3h-5.7L7 19.7v-3H3.3V1.7H19v11.7zM15.4 5.7v6h-2v-6h2zm-5 0v6h-2v-6h2z" />
              </svg>
              Sign in with Twitch
            </a>
          ) : (
            <Panel tone="danger" className="max-w-xl text-sm">
              Twitch isn’t configured on this server yet — set{" "}
              <code className="font-mono text-xs">TWITCH_CLIENT_ID</code> and{" "}
              <code className="font-mono text-xs">TWITCH_CLIENT_SECRET</code>.
            </Panel>
          )}
        </div>
      </section>

      {voices.length > 0 && (
        <section className="space-y-3">
          <SectionTitle
            title="Available voices"
            hint={`${voices.length} character voices`}
          />
          <VoiceGrid voices={voices} />
        </section>
      )}
    </div>
  );
}

function Pending({ login }: { login: string }) {
  return (
    <Panel className="max-w-xl space-y-2">
      <h2 className="text-lg font-semibold">Not enabled yet</h2>
      <p className="text-sm leading-relaxed text-muted">
        You’re signed in as <span className="text-ink">{login}</span>, but this channel isn’t on
        the allowlist. The service is running on a single home GPU that also drives a house
        voice assistant, so channels are enabled one at a time.
      </p>
    </Panel>
  );
}

function Dashboard({
  me,
  voices,
  status,
}: {
  me: Me;
  voices: Voice[];
  status: Status | null;
}) {
  const ch = me.channel!;
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [history, setHistory] = useState<QueueItem[]>([]);
  const [stats, setStats] = useState<Stats | null>(null);
  const [widgetUrl, setWidgetUrl] = useState<string | null>(null);
  const [widget, setWidget] = useState<WidgetPresence | null>(null);
  const [queueEnabled, setQueueEnabled] = useState(true);
  const [toggling, setToggling] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [scale, setScale] = useState(1);
  const [preview, setPreview] = useState<PreviewState | null>(null);
  /**
   * One voice selection, shared by the test message and the overlay preview.
   * RANDOM_VOICE is a constant, so there is no initialisation race against the
   * /api/voices fetch — the old per-panel state defaulted to voices[0] and lost
   * that race whenever /api/auth/me resolved first.
   */
  const [voiceId, setVoiceId] = useState(RANDOM_VOICE);
  /**
   * Null until /api/channel answers. ThresholdPanel is mounted only once this
   * is real, so its inputs never start on a placeholder that the streamer could
   * then save as if it were the stored value.
   */
  const [bitsRule, setBitsRule] = useState<BitsRule | null>(null);
  const scaleTimer = useRef<number | undefined>(undefined);
  // A silently-swallowed fetch error is why an empty queue looked "normal"
  // while /api/queue was 500ing on every poll. Never hide a failing poll again.
  const [queueError, setQueueError] = useState<string | null>(null);

  const refresh = () => {
    api<{ items: QueueItem[] }>("/api/queue")
      .then((r) => { setQueue(r.items); setQueueError(null); })
      .catch((e) => setQueueError(e?.message ?? "request failed"));
    api<{ items: QueueItem[] }>("/api/history?limit=30").then((r) => setHistory(r.items)).catch(() => {});
    api<Stats>("/api/stats").then(setStats).catch(() => {});
    api<{
      channel: { widgetUrl: string };
      settings: { queueEnabled: boolean; overlay?: { scale?: number }; minBits: number; bitsMode: BitsMode };
      widget: WidgetPresence;
      preview: PreviewState;
    }>("/api/channel")
      .then((r) => {
        setWidgetUrl(r.channel.widgetUrl);
        setWidget(r.widget);
        setPreview(r.preview);
        setQueueEnabled(r.settings.queueEnabled);
        setBitsRule({ minBits: r.settings.minBits, bitsMode: r.settings.bitsMode });
        // Don't stomp the slider mid-drag.
        if (scaleTimer.current === undefined && typeof r.settings.overlay?.scale === "number") {
          setScale(r.settings.overlay.scale);
        }
      })
      .catch(() => {});
  };

  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 3000);
    return () => clearInterval(t);
  }, []);

  async function toggleQueue(next: boolean) {
    setToggling(true);
    setQueueEnabled(next); // optimistic; the poll reconciles
    try {
      await api("/api/queue/enabled", { method: "POST", body: JSON.stringify({ enabled: next }) });
    } finally {
      setToggling(false);
      refresh();
    }
  }

  function changeScale(v: number) {
    setScale(v);
    // Debounce: a slider drag would otherwise fire a write per pixel, and each
    // one broadcasts a settings event to the live overlay.
    window.clearTimeout(scaleTimer.current);
    scaleTimer.current = window.setTimeout(() => {
      api("/api/settings/overlay", { method: "PATCH", body: JSON.stringify({ scale: v }) })
        .catch(() => {})
        .finally(() => { scaleTimer.current = undefined; });
    }, 350);
  }

  useEffect(() => () => window.clearTimeout(scaleTimer.current), []);

  async function sendPreview(on: boolean, voice: string) {
    // Optimistic, but WITHOUT a voiceId: only the server knows what "Random"
    // resolved to, and guessing here would flash the wrong name on the panel.
    setPreview({ on, until: on ? Date.now() + 15 * 60_000 : null }); // optimistic
    try {
      const r = await api<PreviewState>("/api/overlay/preview", {
        method: "POST",
        body: JSON.stringify({ on, voiceId: voice }),
      });
      setPreview(r);
    } finally {
      refresh();
    }
  }

  const togglePreview = (on: boolean) => void sendPreview(on, voiceId);

  /**
   * Changing the voice while the preview is up re-rolls the card immediately —
   * that is the whole point of honouring the dropdown. While it is off we only
   * remember the choice; switching on is what resolves it.
   */
  function changeVoice(v: string) {
    setVoiceId(v);
    if (preview?.on) void sendPreview(true, v);
  }

  async function act(id: string, path: string) {
    setBusyId(id);
    try {
      await api(`/api/messages/${id}/${path}`, { method: "POST", body: JSON.stringify({}) });
    } finally {
      setBusyId(null);
      refresh();
    }
  }

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-center gap-3">
        {ch.profileImageUrl && (
          <img src={ch.profileImageUrl} alt="" className="size-12 rounded-xl border border-line" />
        )}
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{ch.displayName}</h1>
          <a
            href={`https://twitch.tv/${ch.login}`}
            className="text-xs text-muted hover:underline"
            target="_blank"
            rel="noopener noreferrer"
          >
            twitch.tv/{ch.login}
          </a>
        </div>
        <div className="ml-auto flex items-center gap-2">
          {stats?.isLive && (
            <span className="flex items-center gap-1.5 rounded-full border border-danger/40 bg-danger/10 px-2.5 py-1 text-[11px] text-danger">
              <span className="size-1.5 rounded-full bg-danger dot-live" /> live
            </span>
          )}
          <span
            className={`rounded-full border px-3 py-1 text-xs ${
              ch.status === "ACTIVE"
                ? "border-ok/30 bg-ok/10 text-ok"
                : "border-warn/30 bg-warn/10 text-warn"
            }`}
          >
            {ch.status.toLowerCase()}
          </span>
        </div>
      </div>

      <BitsPanel stats={stats} />

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <Stat label="In queue" value={String(queue.length)} hint="waiting or playing" />
        <Stat
          label="OBS widget"
          value={widget?.connected ? (widget.count > 1 ? String(widget.count) : "on") : "off"}
          hint={widget?.connected ? "connected and listening" : "not connected"}
        />
        <Stat
          label="GPU politeness"
          value={`${((status?.politenessGapMs ?? 1500) / 1000).toFixed(1)}s`}
          hint="gap between generations"
        />
      </div>

      {widget && !widget.connected && (
        <div className={`rounded-2xl border p-4 ${widget.starving ? "border-danger/40 bg-danger/10" : "border-warn/30 bg-warn/10"}`}>
          <div className="flex items-start gap-3">
            <span className="mt-0.5 size-2 shrink-0 rounded-full bg-current opacity-70" />
            <div className="text-sm leading-relaxed">
              <strong className="font-semibold">No OBS widget connected.</strong>{" "}
              {widget.starving ? (
                <>
                  {widget.readyWaiting} message{widget.readyWaiting === 1 ? " is" : "s are"} generated
                  and waiting, but nothing is connected to play{" "}
                  {widget.readyWaiting === 1 ? "it" : "them"}. Add the browser source below to OBS.
                </>
              ) : (
                <>Nothing will be audible until you add the browser source below to OBS.</>
              )}
            </div>
          </div>
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        <WidgetPanel url={widgetUrl} />
        {bitsRule && <ThresholdPanel initial={bitsRule} onSaved={refresh} />}
        <TestPanel voices={voices} voiceId={voiceId} onVoiceId={changeVoice} onSent={refresh} />
        <OverlayPanel
          widget={widget}
          scale={scale}
          onScale={changeScale}
          preview={preview}
          onPreview={togglePreview}
          voices={voices}
        />
      </div>

      <section className="space-y-3">
        <div className="flex items-center gap-3">
          <SectionTitle title="Queue" hint={queue.length ? `${queue.length} waiting` : undefined} />
          <QueueControls enabled={queueEnabled} onToggle={toggleQueue} busy={toggling} />
        </div>
        {queueError ? (
          <div className="rounded-2xl border border-danger/40 bg-danger/10 p-4 text-sm">
            Couldn’t load the queue: <span className="font-mono text-xs">{queueError}</span>
          </div>
        ) : (
          <QueuePanel
            items={queue}
            onSkip={(id) => act(id, "skip")}
            onReplay={(id) => act(id, "replay")}
            busyId={busyId}
          />
        )}
      </section>

      <section className="space-y-3">
        <SectionTitle title="History" hint={history.length ? `last ${history.length}` : undefined} />
        <HistoryPanel items={history} onReplay={(id) => act(id, "replay")} busyId={busyId} />
      </section>

      <section className="space-y-3">
        <SectionTitle title="Voices your chat can pick" hint={`${voices.length} available`} />
        <VoiceGrid voices={voices} />
      </section>
    </div>
  );
}

/* ─────────────────────────── bits ─────────────────────────── */

function SectionTitle({ title, hint }: { title: string; hint?: string }) {
  return (
    <div className="flex flex-1 items-baseline gap-3">
      <h2 className="text-[13px] font-semibold uppercase tracking-[0.14em] text-muted">{title}</h2>
      {hint && <span className="text-xs text-muted/70">{hint}</span>}
      <div className="ml-1 h-px flex-1 bg-line" />
    </div>
  );
}

function Stat({ label, value, hint }: { label: string; value: string; hint: string }) {
  return (
    <div className="rounded-2xl border border-line bg-card p-4">
      <div className="text-[11px] uppercase tracking-[0.12em] text-muted">{label}</div>
      <div className="mt-1 text-2xl font-semibold tabular-nums">{value}</div>
      <div className="text-xs text-muted">{hint}</div>
    </div>
  );
}

function VoiceGrid({ voices }: { voices: Voice[] }) {
  if (voices.length === 0) {
    return <Panel className="text-sm text-muted">No voices available yet.</Panel>;
  }
  return (
    <ul className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-5">
      {voices.map((v) => (
        <li
          key={v.id}
          className="group flex items-center gap-2.5 rounded-xl border border-line bg-card p-2.5 transition hover:border-accent/45 hover:bg-cardhover"
        >
          <img
            src={v.avatarUrl}
            alt=""
            loading="lazy"
            className="size-9 shrink-0 rounded-lg object-cover ring-1 ring-line"
          />
          <div className="min-w-0">
            <div className="truncate text-[13px] font-medium">{v.name}</div>
            <div className="truncate font-mono text-[10px] text-muted">{v.slug}</div>
          </div>
        </li>
      ))}
    </ul>
  );
}
