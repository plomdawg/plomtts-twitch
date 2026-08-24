/**
 * plomtts-twitch — OBS browser-source widget.
 *
 * ───────────────────────────────────────────────────────────────────────────
 * THE MODEL: the widget PULLS, and the widget — not the server — decides what
 * is playing.
 * ───────────────────────────────────────────────────────────────────────────
 *
 * The server never pushes an item at us. The SSE stream carries only "something
 * changed" signals (`wake`), settings, and control verbs. To actually get audio
 * we POST /api/widget/claim and the server hands back at most one item together
 * with a short LEASE (10s, refreshed by a 3s heartbeat). Nothing is ours until
 * claim returns it.
 *
 * Why it is built this way:
 *
 *   1. Duplicate widgets are the normal case, not the exception. A streamer has
 *      the overlay in three scenes, plus a preview tab open on a second monitor,
 *      plus the copy OBS kept alive in the scene they switched away from. If the
 *      server pushed items, every one of those would play the same cheer at a
 *      different offset. With a claim-lease, exactly one holds the playback
 *      floor; everyone else gets 409 and stays silent. The floor is transferable
 *      the instant the holder stops heartbeating (lease expiry), so a crashed
 *      OBS costs one lease TTL, not the rest of the stream.
 *
 *   2. Only the client knows whether audio is actually coming out. The server
 *      can see that it wrote bytes; it cannot see a suspended AudioContext, a
 *      muted source, a CEF media pipeline that silently stalled, or a scene that
 *      is not on program. So the client owns the state machine and reports the
 *      truth back: `complete` with played / skipped / interrupted / error, plus
 *      `audioUnlocked` on every heartbeat. The queue advances on our word.
 *
 *   3. Delivery is idempotent under retry. A wake we miss costs nothing (the
 *      idle poll picks it up); a wake we get twice costs nothing (claim returns
 *      204). That is far cheaper to reason about at 3am than an exactly-once
 *      push.
 *
 * Everything else here is a consequence: heartbeat 409 means the lease was taken
 * away and we must stop mid-word; `pagehide` fires a beacon so a scene switch
 * costs ~200ms instead of a 10s lease expiry; the SSE stall watchdog exists
 * because a half-open socket inside CEF reports "open" for minutes after the
 * peer is gone.
 */

(() => {
  "use strict";

  // ── constants ────────────────────────────────────────────────────────────

  const DEFAULT_LEASE_TTL_MS = 10000;
  const DEFAULT_HEARTBEAT_MS = 3000;
  const STALL_MS = 45000; // no SSE event (incl. named `ping`) for this long -> reconnect
  const AUDIBLE_PROBE_MS = 5000; // play() resolved but is currentTime moving?
  const IDLE_POLL_MS = 10000; // belt-and-braces claim poll if a wake was missed
  const RECONNECT_BASE_MS = 1000;
  const RECONNECT_CAP_MS = 30000;
  const CARD_EXIT_MS = 280;
  const TEXT_ONLY_MIN_MS = 2500;
  const TEXT_ONLY_MAX_MS = 12000;
  const TEXT_ONLY_PER_CHAR_MS = 55;
  const HARD_TIMEOUT_PAD_MS = 15000; // beyond the known duration, then give up

  const DEFAULT_SETTINGS = {
    volume: 0.8,
    interItemGapMs: 350,
    showText: true,
    showAvatar: true,
    showAuthor: true,
    anchor: "bl",
    scale: 1,
    maxWidthRem: 26,
    padRem: 1.25,
    lines: 4,
    theme: "plom",
  };

  /** OBS's CEF runs with --autoplay-policy=no-user-gesture-required. */
  const IN_OBS = typeof window.obsstudio === "object" && window.obsstudio !== null;

  /**
   * The browser-source dimensions, reported so the dashboard can tell the
   * streamer their actual numbers. An OBS source smaller than the canvas gets
   * upscaled by OBS, which is what "small and low res" looks like — and it is
   * invisible from inside the page, so only the dashboard can flag it.
   */
  function viewportInfo() {
    return {
      w: window.innerWidth,
      h: window.innerHeight,
      dpr: window.devicePixelRatio || 1,
      obs: IN_OBS,
      obsVersion: IN_OBS ? (window.obsstudio.pluginVersion || null) : null,
    };
  }

  // Read query flags BEFORE the URL is scrubbed below.
  const params = new URLSearchParams(location.search);
  const PREVIEW = params.get("preview") === "1";
  const DEBUG = params.get("debug") === "1";

  // ── token: fragment only, then scrub ─────────────────────────────────────
  //
  // The token arrives in the fragment because fragments are never sent to the
  // server and therefore never land in a reverse-proxy access log. We keep it
  // in a closure variable so a 401 can be re-exchanged, and we wipe it from the
  // visible URL immediately — a streamer will eventually open this source's
  // Interact window on stream.
  // Take only the leading wgt_ token from the fragment. A streamer pasting
  // "…/widget/#wgt_ABC&debug=1" (query after the fragment, an easy mistake)
  // would otherwise send "wgt_ABC&debug=1" and get an opaque 401.
  const rawHash = (location.hash || "").replace(/^#/, "").trim();
  const tokenMatch = rawHash.match(/wgt_[A-Za-z0-9_-]+/);
  const token = tokenMatch ? tokenMatch[0] : rawHash.split(/[&?#]/)[0].trim();
  try {
    history.replaceState(null, "", location.pathname);
  } catch (_) {
    /* about:blank-ish contexts; not fatal */
  }

  // ── DOM ──────────────────────────────────────────────────────────────────

  const root = document.documentElement;
  const body = document.body;
  const stage = document.getElementById("stage");
  const hud = document.getElementById("hud");
  const unlockBox = document.getElementById("unlock");
  const unlockBtn = document.getElementById("unlock-btn");

  // ── state ────────────────────────────────────────────────────────────────

  const state = {
    settings: Object.assign({}, DEFAULT_SETTINGS),
    clientId: null,
    channel: null,
    role: "observer",
    leaseTtlMs: DEFAULT_LEASE_TTL_MS,
    heartbeatMs: DEFAULT_HEARTBEAT_MS,

    conn: "init", // init | opening | open | backoff | revoked | dead
    attempt: 0,
    lastEventAt: 0,
    backend: "unknown",
    paused: false,
    queueLen: 0,

    sourceActive: true, // obsSourceActiveChanged
    audioUnlocked: true, // reported as telemetry every heartbeat
    lastError: "",

    current: null, // active Playback, or null
    preview: null, // sample item while overlay preview is on, else null
    previewShown: false,
    cardEl: null,
    progEl: null,
    seenNonces: new Set(),
  };

  const log = (...a) => {
    if (DEBUG) console.log("[widget]", ...a);
  };
  const noteError = (msg) => {
    state.lastError = String(msg).slice(0, 160);
    if (DEBUG) console.warn("[widget]", msg);
  };

  // ── tiny helpers ─────────────────────────────────────────────────────────

  const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const num = (v, d) => (typeof v === "number" && isFinite(v) ? v : d);

  /**
   * Per-voice hue from a hash of the voice id, restricted to curated arcs so it
   * can never land on mud-yellow or bile-green.
   */
  function hueFor(key) {
    const s = String(key == null ? "default" : key);
    let h = 2166136261 >>> 0; // FNV-1a
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    const arcs = [
      [248, 320], // violet -> magenta
      [175, 205], // cyan -> azure
      [8, 32], // ember -> amber
    ];
    const arc = arcs[h % arcs.length];
    const span = arc[1] - arc[0];
    return arc[0] + ((h >>> 5) % (span + 1));
  }

  // ── settings -> CSS ──────────────────────────────────────────────────────

  function applySettings(next) {
    if (next && typeof next === "object") {
      for (const k of Object.keys(DEFAULT_SETTINGS)) {
        if (next[k] !== undefined && next[k] !== null) state.settings[k] = next[k];
      }
    }
    const s = state.settings;
    const anchor = /^(t|m|b)(l|c|r)$/.test(String(s.anchor)) ? s.anchor : "bl";
    body.setAttribute("data-anchor", anchor);
    root.style.setProperty("--maxw", clamp(num(s.maxWidthRem, 60), 8, 120) + "rem");
    root.style.setProperty("--pad", clamp(num(s.padRem, 1.25), 0, 12) + "rem");
    root.style.setProperty("--lines", String(clamp(Math.round(num(s.lines, 4)), 1, 20)));
    recomputeScale();
    setVolume();
  }

  /**
   * `--scale` is JS-computed because CSS cannot reach innerHeight without vh,
   * and vh in a 640x360 browser source produces nonsense. Everything downstream
   * is rem, so this one number resizes the entire overlay.
   */
  function recomputeScale() {
    // Scale off WIDTH against a 960px design baseline, not height against 1080.
    //
    // An OBS browser source sits on the canvas at its own size — the default is
    // 800x600 and most people never change it. Scaling off 1080 meant that box
    // rendered at the 0.75 floor and the card filled ~39% of it, which reads as
    // "tiny" no matter how the source is then positioned.
    //
    // Width-proportional scaling makes the overlay RESOLUTION-INDEPENDENT: the
    // card occupies the same fraction of the source at 800x600 as at 1920x1080,
    // so the default source looks right with no setup. A larger source is then
    // purely a sharpness win, which is the honest tradeoff to put in front of
    // someone during onboarding.
    const fit = clamp(window.innerWidth / 880, 0.6, 3);
    const user = clamp(num(state.settings.scale, 1), 0.25, 4);
    root.style.setProperty("--scale", (fit * user).toFixed(4));
  }
  window.addEventListener("resize", recomputeScale, { passive: true });

  // ── audio graph ──────────────────────────────────────────────────────────
  //
  // TWO decks, created once at startup and reused for the life of the page.
  // createMediaElementSource() may be called at most ONCE per element, ever —
  // a deck-per-item design throws on item #2 and then never plays again.

  const decks = [
    { el: document.getElementById("deckA"), gain: null, node: null },
    { el: document.getElementById("deckB"), gain: null, node: null },
  ];
  let deckIdx = 0;
  let actx = null;
  let master = null;
  let graphFailed = false;

  function ensureGraph() {
    if (actx || graphFailed) return actx;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) {
      graphFailed = true;
      return null;
    }
    try {
      actx = new AC();
      master = actx.createGain();
      master.connect(actx.destination);
      for (const d of decks) {
        d.node = actx.createMediaElementSource(d.el); // once. ever.
        d.gain = actx.createGain();
        d.gain.gain.value = 1;
        d.node.connect(d.gain);
        d.gain.connect(master);
        d.el.volume = 1; // level lives on the GainNode, not the element
      }
      setVolume();
    } catch (e) {
      graphFailed = true;
      actx = null;
      master = null;
      noteError("audiograph: " + (e && e.message));
    }
    return actx;
  }

  function setVolume() {
    const v = clamp(num(state.settings.volume, 0.8), 0, 1);
    if (master) {
      try {
        master.gain.value = v;
      } catch (_) {
        /* noop */
      }
    } else {
      for (const d of decks) d.el.volume = v;
    }
  }

  /** Resume a suspended context; a suspended context makes play() resolve silently. */
  async function resumeContext() {
    if (!actx) return false;
    if (actx.state === "running") return true;
    try {
      await actx.resume();
    } catch (_) {
      /* needs a gesture */
    }
    return actx.state === "running";
  }

  // ── card rendering (textContent only — this text is attacker-controlled) ──

  function showCard(item) {
    clearCard(true);

    const s = state.settings;
    const card = document.createElement("div");
    card.className = "card" + (item.textOnly ? " text-only" : "");
    card.style.setProperty("--hue", String(hueFor(item.voiceId || item.voiceName)));

    const rail = document.createElement("div");
    rail.className = "rail";
    card.appendChild(rail);

    const bodyEl = document.createElement("div");
    bodyEl.className = "body";
    card.appendChild(bodyEl);

    let step = 0;
    const stagger = (el) => {
      el.classList.add("row");
      el.style.animationDelay = 0.06 + step * 0.055 + "s";
      step++;
      return el;
    };

    const wantAvatar = s.showAvatar && !!item.avatarUrl;
    const wantAuthor = s.showAuthor;
    if (wantAvatar || wantAuthor) {
      const head = document.createElement("div");
      head.className = "head";

      if (wantAvatar) {
        const img = document.createElement("img");
        img.className = "avatar";
        img.alt = "";
        img.decoding = "async";
        img.referrerPolicy = "no-referrer";
        // A dead avatar URL must not leave a broken-image glyph on stream.
        img.addEventListener("error", () => img.remove(), { once: true });
        img.src = item.avatarUrl;
        head.appendChild(img);
      }

      if (wantAuthor) {
        const names = document.createElement("div");
        names.className = "names";

        const author = document.createElement("div");
        author.className = "author" + (item.isAnonymous ? " anon" : "");
        author.textContent = item.isAnonymous
          ? "Anonymous"
          : item.author || "Anonymous";
        names.appendChild(author);

        if (item.voiceName) {
          const voice = document.createElement("div");
          voice.className = "voice";
          voice.textContent = item.voiceName;
          names.appendChild(voice);
        }
        head.appendChild(names);
      }
      bodyEl.appendChild(stagger(head));
    }

    if (s.showText && item.text) {
      const msg = document.createElement("div");
      msg.className = "msg";
      msg.textContent = item.text; // never innerHTML
      bodyEl.appendChild(stagger(msg));
    }

    let prog = null;
    if (!item.textOnly) {
      prog = document.createElement("div");
      prog.className = "prog";
      const fill = document.createElement("i");
      prog.appendChild(fill);
      bodyEl.appendChild(stagger(prog));
      state.progEl = fill;
      // Seed from the server-declared duration; the decoded one replaces it.
      setProgress(num(item.durationSec, 0), 0);
    } else {
      state.progEl = null;
      const badge = document.createElement("div");
      badge.className = "badge";
      badge.textContent = "voice unavailable";
      bodyEl.appendChild(stagger(badge));
    }

    // Drop will-change once the compositor is done with each layer.
    card.addEventListener("animationend", (e) => {
      if (e.target instanceof HTMLElement && !e.target.classList.contains("prog")) {
        e.target.style.willChange = "auto";
      }
    });

    stage.appendChild(card);
    state.cardEl = card;
  }

  /* ── preview ──────────────────────────────────────────────────────────
   *
   * A persistent sample card so the streamer can position and size the source
   * in OBS without spending bits or waiting on the GPU. Deliberately SILENT:
   * it renders the same card the real path renders, but plays no audio and
   * never touches the queue or the playback lease.
   *
   * Real messages always win. If something is playing, the sample yields and
   * is restored when the deck frees up, so preview can never mask or delay a
   * paid message.
   */
  function setPreview(d) {
    state.preview = d && d.on ? (d.item || null) : null;
    if (!state.preview) {
      if (state.previewShown) {
        state.previewShown = false;
        if (!state.current) clearCard(false);
      }
      return;
    }
    renderPreviewIfIdle();
  }

  function renderPreviewIfIdle() {
    if (!state.preview || state.current) return;
    state.previewShown = true;
    showCard(state.preview);
    // No audio, so no real progress. Show a full bar rather than an animating
    // one — a sample that looks like it is playing is confusing.
    if (state.progEl) {
      state.progEl.style.animationName = "none";
      state.progEl.style.transform = "scaleX(1)";
    }
  }

  /**
   * Progress is a pure CSS animation over the DECODED duration; VBR MP3 headers
   * routinely lie by seconds. A negative animation-delay resyncs after a reclaim
   * without a single rAF tick.
   */
  function setProgress(durationSec, positionSec) {
    const fill = state.progEl;
    if (!fill) return;
    const d = num(durationSec, 0);
    if (!(d > 0.05)) {
      fill.style.animationName = "none";
      return;
    }
    const pos = clamp(num(positionSec, 0), 0, d);
    fill.style.setProperty("--dur", d.toFixed(3) + "s");
    fill.style.setProperty("--delay", (-pos).toFixed(3) + "s");
    // Force a restart so the new --dur / --delay take effect.
    fill.style.animationName = "none";
    void fill.offsetWidth;
    fill.style.animationName = "";
  }

  function clearCard(immediate) {
    const card = state.cardEl;
    state.cardEl = null;
    state.progEl = null;
    if (!card) {
      if (immediate) stage.replaceChildren();
      return;
    }
    if (immediate) {
      card.remove();
      return;
    }
    card.classList.add("out");
    setTimeout(() => card.remove(), CARD_EXIT_MS);
  }

  // ── HTTP ─────────────────────────────────────────────────────────────────

  async function api(path, opts) {
    const o = Object.assign({ credentials: "same-origin", cache: "no-store" }, opts || {});
    o.headers = Object.assign({ Accept: "application/json" }, o.headers || {});
    if (o.body !== undefined && typeof o.body !== "string") {
      o.headers["Content-Type"] = "application/json";
      o.body = JSON.stringify(o.body);
    } else if (o.body !== undefined) {
      o.headers["Content-Type"] = "application/json";
    }
    return fetch(path, o);
  }

  /**
   * Exchange the fragment token for the httpOnly session cookie. The token stays
   * in memory so any later 401 (server restart, cookie eviction) can re-exchange
   * without the streamer touching OBS.
   */
  async function openSession() {
    if (!token) {
      state.conn = "dead";
      noteError("no token in URL fragment");
      return false;
    }
    const res = await api("/api/widget/session", { method: "POST", body: { token, viewport: viewportInfo() } });
    if (res.status === 401) {
      state.conn = "dead";
      noteError("session 401 — token rejected");
      return false;
    }
    if (!res.ok) throw new Error("session http " + res.status);
    const s = await res.json();
    state.clientId = s.clientId;
    state.channel = s.channel || null;
    state.role = s.role || "observer";
    state.leaseTtlMs = num(s.leaseTtlMs, DEFAULT_LEASE_TTL_MS);
    state.heartbeatMs = num(s.heartbeatMs, DEFAULT_HEARTBEAT_MS);
    applySettings(s.settings);
    log("session", state.clientId, state.role);
    return true;
  }

  /** Runs `fn`, and on a 401 re-exchanges the token once and retries. */
  async function withSession(fn) {
    let res = await fn();
    if (res && res.status === 401) {
      const ok = await openSession();
      if (!ok) return res;
      res = await fn();
    }
    return res;
  }

  // ── the claim loop ───────────────────────────────────────────────────────
  //
  // Single-flight. `kick()` sets a pending flag and returns if the loop is
  // already turning, so a burst of wakes collapses into one pass.

  let loopRunning = false;
  let pending = false;

  function canClaim() {
    return (
      !PREVIEW &&
      state.clientId !== null &&
      state.role === "player" &&
      state.sourceActive &&
      state.conn !== "dead"
    );
  }

  function kick(why) {
    pending = true;
    if (loopRunning) return;
    loopRunning = true;
    (async () => {
      try {
        while (pending && canClaim()) {
          pending = false;
          const item = await claim();
          if (!item) break; // 204 / 409 / 423 — wait for the next wake
          await playItem(item);
          const gap = clamp(num(state.settings.interItemGapMs, 350), 0, 10000);
          if (gap) await sleep(gap);
          pending = true; // there may be another one ready right now
        }
      } catch (e) {
        noteError("loop: " + (e && e.message));
      } finally {
        loopRunning = false;
      }
    })();
    log("kick", why);
  }

  /** @returns {Promise<object|null>} the claimed item, or null if the floor is not ours. */
  async function claim() {
    const res = await withSession(() =>
      api("/api/widget/claim", { method: "POST", body: { clientId: state.clientId } })
    );
    if (!res) return null;
    if (res.status === 204) return null; // nothing ready
    if (res.status === 423) {
      state.paused = true;
      return null;
    }
    if (res.status === 409) {
      // Another widget holds the playback floor. This is the normal, correct
      // outcome for a duplicate source or a stray preview tab. Stay silent.
      try {
        const j = await res.json();
        log("floor held by", j && j.holder);
      } catch (_) {
        /* body optional */
      }
      return null;
    }
    if (!res.ok) {
      noteError("claim http " + res.status);
      return null;
    }
    state.paused = false;
    const item = await res.json();
    if (!item || !item.id) return null;
    return item;
  }

  // ── playback ─────────────────────────────────────────────────────────────

  function playItem(item) {
    const pb = {
      item,
      startedAt: performance.now(),
      deck: null,
      timers: [],
      cleanups: [],
      finished: false,
      revoked: false,
      outcome: "played",
      error: null,
      playedMs: 0,
      settle: null,
    };
    state.current = pb;

    const done = new Promise((resolve) => {
      pb.settle = (outcome, error) => {
        if (pb.finished) return;
        pb.finished = true;
        pb.outcome = outcome;
        pb.error = error ? String(error).slice(0, 200) : null;
        pb.playedMs = positionMs(pb);
        resolve();
      };
    });

    showCard(item);
    startHeartbeat(pb);

    if (item.textOnly || !item.audioUrl) {
      // Synthesis failed. Show the card for a readable dwell so the paid
      // message is not silently swallowed, then report it as played.
      const dwell = clamp(
        (item.text ? item.text.length : 0) * TEXT_ONLY_PER_CHAR_MS,
        TEXT_ONLY_MIN_MS,
        TEXT_ONLY_MAX_MS
      );
      pb.timers.push(setTimeout(() => pb.settle("played"), dwell));
    } else {
      startAudio(pb);
    }

    return done.then(async () => {
      stopHeartbeat(pb);
      for (const fn of pb.cleanups.splice(0)) {
        try {
          fn();
        } catch (_) {
          /* noop */
        }
      }
      for (const t of pb.timers.splice(0)) clearTimeout(t);
      releaseDeck(pb);
      clearCard(false);
      state.current = null;
      // Real messages always take precedence over the sample card; put it back
      // once the deck is free so the streamer can keep positioning.
      if (state.preview) renderPreviewIfIdle();
      // A revoked lease means the server already moved on; a complete would be
      // rejected on leaseSeq anyway.
      if (!pb.revoked) {
        await postComplete(item, pb.outcome, pb.playedMs, pb.error);
      }
    });
  }

  /**
   * Elapsed audio position, falling back to wall time for text-only items (which
   * have no deck) so `playedMs` is still meaningful in the completion report.
   */
  function positionMs(pb) {
    if (pb.deck && pb.deck.el && isFinite(pb.deck.el.currentTime)) {
      return Math.max(0, Math.round(pb.deck.el.currentTime * 1000));
    }
    return Math.max(0, Math.round(performance.now() - pb.startedAt));
  }

  function startAudio(pb) {
    const d = decks[deckIdx];
    deckIdx = (deckIdx + 1) % decks.length;
    pb.deck = d;
    const el = d.el;

    try {
      el.pause();
    } catch (_) {
      /* noop */
    }
    el.src = pb.item.audioUrl;
    el.load();

    const on = (ev, fn) => {
      el.addEventListener(ev, fn);
      pb.cleanups.push(() => el.removeEventListener(ev, fn));
    };

    on("ended", () => pb.settle("played"));
    on("error", () => {
      const code = el.error ? el.error.code : "?";
      pb.settle("error", "media_error_" + code);
    });
    on("loadedmetadata", () => {
      // The decoded duration is the truth; the server's durationSec is a hint.
      setProgress(el.duration, el.currentTime);
      armHardTimeout(pb, el.duration);
    });
    on("play", () => setProgress(el.duration || pb.item.durationSec, el.currentTime));

    armHardTimeout(pb, pb.item.durationSec);
    setVolume();

    (async () => {
      ensureGraph();
      await resumeContext();
      try {
        await el.play();
        state.audioUnlocked = true;
        armAudibleProbe(pb, el);
      } catch (err) {
        handleBlocked(pb, el, err);
      }
    })();
  }

  /**
   * play() resolving is NOT proof of audible output: once an element is routed
   * through a suspended AudioContext the promise resolves and the clip is
   * silent. If currentTime has not moved within 5s, call it an error and let the
   * queue advance rather than stalling the stream on a dead item.
   */
  function armAudibleProbe(pb, el) {
    const t0 = el.currentTime;
    pb.timers.push(
      setTimeout(() => {
        if (pb.finished || el.ended) return;
        if (el.currentTime - t0 <= 0.05) {
          state.audioUnlocked = false;
          pb.settle("error", "no_audio_progress");
        }
      }, AUDIBLE_PROBE_MS)
    );
  }

  /** Absolute upper bound so a wedged CEF media pipeline can't hold the floor. */
  function armHardTimeout(pb, durationSec) {
    if (pb.hardTimer) clearTimeout(pb.hardTimer);
    const d = num(durationSec, 0);
    const ms = (d > 0 ? d * 1000 : 30000) + HARD_TIMEOUT_PAD_MS;
    pb.hardTimer = setTimeout(() => pb.settle("error", "playback_timeout"), ms);
    pb.timers.push(pb.hardTimer);
  }

  /**
   * Autoplay was refused.
   *
   * Inside OBS this should be impossible (CEF launches with
   * --autoplay-policy=no-user-gesture-required). If it happens anyway we report
   * it as telemetry via `audioUnlocked:false` on the heartbeat and PAINT
   * NOTHING — a "click to enable audio" box burned into a live broadcast is
   * worse than silence. The unlock affordance exists only for real browser tabs.
   */
  function handleBlocked(pb, el, err) {
    var name = err && err.name;

    // NotAllowedError = autoplay policy refused us (a human can fix that).
    // NotSupportedError / decode failures = this file will NEVER play in this
    // browser, and no amount of user gesture changes that. Conflating them
    // reports the wrong telemetry (audioUnlocked:false) and, before the server
    // grew a playback-attempt guard, spun the claim loop. Fail the item.
    if (name === "NotSupportedError") {
      noteError("unplayable media: " + name);
      pb.settle("error", "media_unsupported");
      return;
    }

    state.audioUnlocked = false;
    noteError("autoplay blocked: " + name);
    if (IN_OBS) {
      pb.settle("error", "autoplay_blocked");
      return;
    }
    showUnlock(async () => {
      await resumeContext();
      try {
        await el.play();
        state.audioUnlocked = true;
        hideUnlock();
        armAudibleProbe(pb, el);
      } catch (e2) {
        noteError("unlock retry failed: " + (e2 && e2.name));
      }
    });
    // Don't hold the lease forever waiting on a human.
    pb.timers.push(
      setTimeout(() => pb.settle("error", "autoplay_blocked"), Math.max(15000, state.leaseTtlMs))
    );
  }

  function releaseDeck(pb) {
    if (!pb.deck) return;
    const el = pb.deck.el;
    try {
      el.pause();
      // Drop the buffered media resource; otherwise an 8-hour stream keeps
      // every decoded clip's backing store alive on the element.
      el.removeAttribute("src");
      el.load();
    } catch (_) {
      /* noop */
    }
    pb.deck = null;
  }

  function abortCurrent(outcome, reason) {
    const pb = state.current;
    if (!pb || pb.finished) return false;
    if (pb.deck) {
      try {
        pb.deck.el.pause();
      } catch (_) {
        /* noop */
      }
    }
    pb.settle(outcome, reason);
    return true;
  }

  // ── heartbeat ────────────────────────────────────────────────────────────

  let hbTimer = null;

  function startHeartbeat(pb) {
    stopHeartbeat();
    hbTimer = setInterval(async () => {
      if (pb.finished) return;
      try {
        const res = await withSession(() =>
          api("/api/widget/heartbeat", {
            method: "POST",
            body: {
              itemId: pb.item.id,
              leaseSeq: pb.item.leaseSeq,
              positionMs: positionMs(pb),
              audioUnlocked: state.audioUnlocked,
              hidden: document.hidden || !state.sourceActive,
            },
          })
        );
        if (!res) return;
        if (res.status === 409) {
          // Lease lost. Also how a streamer's "skip" reaches us when the SSE
          // stream is dead. Abort mid-word; do not send a complete.
          let reason = "revoked";
          try {
            const j = await res.json();
            if (j && j.reason) reason = j.reason;
          } catch (_) {
            /* body optional */
          }
          pb.revoked = true;
          abortCurrent("interrupted", reason);
        }
      } catch (e) {
        noteError("heartbeat: " + (e && e.message));
      }
    }, clamp(state.heartbeatMs, 500, 30000));
  }

  function stopHeartbeat() {
    if (hbTimer) clearInterval(hbTimer);
    hbTimer = null;
  }

  // ── complete ─────────────────────────────────────────────────────────────

  function idemKey(item) {
    return state.clientId + ":" + item.id + ":" + item.leaseSeq + ":complete";
  }

  function completeBody(item, outcome, playedMs, error) {
    const b = {
      itemId: item.id,
      leaseSeq: item.leaseSeq,
      outcome,
      playedMs: Math.max(0, Math.round(num(playedMs, 0))),
    };
    if (error) b.error = error;
    return b;
  }

  /**
   * The Idempotency-Key matters: without it, a retry issued after a slow-but-
   * successful 200 completes the NEXT item instead, and the queue eats a cheer.
   */
  async function postComplete(item, outcome, playedMs, error) {
    const headers = { "Idempotency-Key": idemKey(item) };
    const payload = completeBody(item, outcome, playedMs, error);
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await withSession(() =>
          api("/api/widget/complete", { method: "POST", headers, body: payload })
        );
        if (res && (res.status === 204 || res.ok)) return true;
        if (res && res.status >= 400 && res.status < 500 && res.status !== 429) return false;
      } catch (e) {
        noteError("complete: " + (e && e.message));
      }
      await sleep(300 * Math.pow(2, attempt));
    }
    return false;
  }

  /**
   * Page teardown — the common case is an OBS scene switch destroying the
   * source. Reporting "interrupted" synchronously here turns a full lease-expiry
   * stall (~10s of dead air) into ~200ms. `pagehide`, not `beforeunload`:
   * beforeunload is unreliable when CEF tears a browser source down.
   */
  function reportInterrupted() {
    const pb = state.current;
    if (!pb || pb.finished || pb.revoked || !state.clientId) return;
    pb.finished = true;
    const payload = completeBody(pb.item, "interrupted", positionMs(pb), null);
    const url = "/api/widget/complete";
    let sent = false;
    try {
      if (navigator.sendBeacon) {
        sent = navigator.sendBeacon(
          url,
          new Blob([JSON.stringify(payload)], { type: "application/json" })
        );
      }
    } catch (_) {
      sent = false;
    }
    if (!sent) {
      // sendBeacon cannot set headers; the keepalive fetch can, so the fallback
      // is also the path that carries the Idempotency-Key.
      try {
        fetch(url, {
          method: "POST",
          keepalive: true,
          credentials: "same-origin",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": idemKey(pb.item),
          },
          body: JSON.stringify(payload),
        }).catch(() => {});
      } catch (_) {
        /* noop */
      }
    }
  }

  window.addEventListener("pagehide", reportInterrupted);

  // ── SSE ──────────────────────────────────────────────────────────────────

  let es = null;
  let reconnectTimer = null;

  const SSE_EVENTS = [
    "hello",
    "settings",
    "queue",
    "wake",
    "control",
    "backend",
    "preview",
    "ping",
    "reload",
    "revoked",
  ];

  function connectStream() {
    if (PREVIEW) return;
    disconnectStream();
    state.conn = "opening";
    state.lastEventAt = Date.now();
    try {
      es = new EventSource("/api/widget/stream");
    } catch (e) {
      noteError("sse ctor: " + (e && e.message));
      scheduleReconnect();
      return;
    }

    es.onopen = () => {
      state.conn = "open";
      state.attempt = 0;
      state.lastEventAt = Date.now();
      kick("sse-open");
    };
    es.onerror = () => {
      // EventSource retries on its own, but its schedule is fixed and it does
      // not detect a half-open socket. We drive reconnects ourselves.
      state.conn = "backoff";
      scheduleReconnect();
    };
    // Unnamed messages (should not happen) still count as liveness.
    es.onmessage = () => touch();

    for (const name of SSE_EVENTS) {
      es.addEventListener(name, (ev) => {
        touch();
        let data = null;
        try {
          data = ev.data ? JSON.parse(ev.data) : null;
        } catch (_) {
          data = null;
        }
        handleEvent(name, data || {});
      });
    }
  }

  function disconnectStream() {
    if (es) {
      try {
        es.close();
      } catch (_) {
        /* noop */
      }
    }
    es = null;
  }

  function touch() {
    state.lastEventAt = Date.now();
    if (state.conn !== "open") {
      state.conn = "open";
      state.attempt = 0;
    }
  }

  function scheduleReconnect() {
    if (reconnectTimer) return;
    disconnectStream();
    state.attempt++;
    const base = Math.min(RECONNECT_CAP_MS, RECONNECT_BASE_MS * Math.pow(1.7, state.attempt - 1));
    const jitter = base * (0.75 + Math.random() * 0.5); // +/-25%
    const wait = Math.round(Math.min(RECONNECT_CAP_MS, jitter));
    log("reconnect in", wait, "ms (attempt", state.attempt + ")");
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectStream();
    }, wait);
  }

  /**
   * A half-open socket inside CEF reports readyState OPEN for minutes after the
   * peer is gone, so we cannot trust onerror alone. The server sends a NAMED
   * `ping` every 15s precisely because SSE comment lines (`: ping`) fire no JS
   * event at all and would leave this watchdog blind.
   */
  setInterval(() => {
    if (PREVIEW || state.conn === "dead") return;
    if (!state.lastEventAt) return;
    if (Date.now() - state.lastEventAt > STALL_MS) {
      noteError("sse stall — forcing reconnect");
      state.lastEventAt = Date.now();
      state.conn = "backoff";
      scheduleReconnect();
    }
  }, 5000);

  function handleEvent(name, d) {
    switch (name) {
      case "hello":
        if (d.clientId) state.clientId = d.clientId;
        if (d.role) state.role = d.role;
        state.leaseTtlMs = num(d.leaseTtlMs, state.leaseTtlMs);
        state.heartbeatMs = num(d.heartbeatMs, state.heartbeatMs);
        if (d.settings) applySettings(d.settings);
        kick("hello");
        break;

      case "settings":
        applySettings(d.settings || d);
        break;

      case "queue":
        state.paused = !!d.paused;
        state.queueLen = Array.isArray(d.items) ? d.items.length : 0;
        if (!state.paused && state.queueLen > 0) kick("queue");
        break;

      case "wake":
        // "Something changed" — never "this is yours". Only /claim decides.
        kick("wake:" + (d.reason || "?"));
        break;

      case "control":
        handleControl(d);
        break;

      case "backend":
        state.backend = d.state || "unknown";
        if (state.backend === "ready") kick("backend-ready");
        break;

      case "preview":
        setPreview(d);
        break;

      case "ping":
        break; // liveness only, already touched

      case "reload":
        // Stagger so a fleet of sources doesn't stampede a just-deployed server.
        setTimeout(() => location.reload(), 500 + Math.random() * 4000);
        break;

      case "revoked":
        handleRevoked(d);
        break;
    }
  }

  function handleControl(d) {
    if (d.nonce) {
      if (state.seenNonces.has(d.nonce)) return;
      state.seenNonces.add(d.nonce);
      if (state.seenNonces.size > 200) {
        state.seenNonces = new Set(Array.from(state.seenNonces).slice(-50));
      }
    }
    const pb = state.current;
    switch (d.action) {
      case "skip":
        if (pb && (!d.itemId || d.itemId === pb.item.id)) abortCurrent("skipped", "control_skip");
        break;
      case "stop":
        abortCurrent("skipped", "control_stop");
        pending = false;
        break;
      case "replay":
        // The server re-queues; we just go looking for work.
        kick("control-replay");
        break;
    }
  }

  async function handleRevoked(d) {
    state.conn = "revoked";
    disconnectStream();
    const pb = state.current;
    if (pb) {
      pb.revoked = true;
      abortCurrent("interrupted", "session_revoked");
    }
    const grace = Math.max(0, num(d.graceUntil, 0) - Date.now());
    await sleep(Math.min(grace, 15000));
    // Re-exchange the token we kept in memory; if that fails we go quiet.
    try {
      const ok = await openSession();
      if (ok) {
        state.attempt = 0;
        connectStream();
        kick("re-auth");
      }
    } catch (e) {
      noteError("re-auth: " + (e && e.message));
      scheduleReconnect();
    }
  }

  // ── OBS source lifecycle ─────────────────────────────────────────────────
  //
  // The same overlay in two scenes means two live copies. Without this the
  // inactive copy squats on the playback floor and the visible one shows
  // nothing while the audio plays "somewhere".

  window.addEventListener("obsSourceActiveChanged", (ev) => {
    const active = !!(ev && ev.detail && ev.detail.active);
    state.sourceActive = active;
    log("obsSourceActiveChanged", active);
    if (!active) {
      pending = false;
      abortCurrent("interrupted", "source_inactive");
      clearCard(true);
    } else {
      kick("source-active");
    }
  });

  // Visibility is telemetry only (reported on the heartbeat) — an OBS source can
  // be document-hidden while still being rendered to program.
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) kick("visible");
  });

  // ── unlock affordance (browser tabs only) ────────────────────────────────

  let unlockHandler = null;

  function showUnlock(onClick) {
    if (IN_OBS) return; // never, under any circumstance, inside OBS
    unlockHandler = onClick;
    unlockBox.hidden = false;
  }

  function hideUnlock() {
    unlockBox.hidden = true;
    unlockHandler = null;
  }

  if (unlockBtn) {
    unlockBtn.addEventListener("click", async () => {
      ensureGraph();
      await resumeContext();
      const fn = unlockHandler;
      hideUnlock();
      if (fn) await fn();
    });
  }

  // ── debug HUD (?debug=1) ─────────────────────────────────────────────────

  if (DEBUG && hud) {
    hud.hidden = false;
    setInterval(() => {
      const pb = state.current;
      const age = state.lastEventAt ? Math.round((Date.now() - state.lastEventAt) / 1000) : -1;
      hud.textContent = [
        "mode      " + (PREVIEW ? "preview" : IN_OBS ? "obs" : "browser"),
        "conn      " + state.conn + "  attempt=" + state.attempt + "  lastEvt=" + age + "s",
        "role      " + state.role + "  client=" + String(state.clientId || "-").slice(0, 12),
        "channel   " + (state.channel ? state.channel.displayName || state.channel.login : "-"),
        "backend   " + state.backend + "  paused=" + state.paused + "  queue=" + state.queueLen,
        "audio     unlocked=" + state.audioUnlocked + "  ctx=" + (actx ? actx.state : "none"),
        "source    active=" + state.sourceActive + "  hidden=" + document.hidden,
        "lease     " +
          (pb ? pb.item.id.slice(0, 10) + " #" + pb.item.leaseSeq + " @" + positionMs(pb) + "ms" : "idle"),
        "error     " + (state.lastError || "-"),
      ].join("\n");
    }, 500);
  }

  // ── preview mode (?preview=1) — no backend, design iteration only ────────

  const PREVIEW_ITEMS = [
    {
      id: "preview-1",
      author: "kappaRoyale",
      isAnonymous: false,
      text: "shoutout to the chat mods keeping this place civil while you feed mid for the fourth time tonight",
      voiceId: "voice_gigachad",
      voiceName: "Gigachad",
      avatarUrl: null,
      durationSec: 6.4,
      audioUrl: "",
      leaseSeq: 1,
      leaseTtlMs: 10000,
    },
    {
      id: "preview-2",
      author: null,
      isAnonymous: true,
      text: "a very long unbroken token to prove the layout survives it: " + "z".repeat(300),
      voiceId: "voice_narrator",
      voiceName: "Narrator",
      avatarUrl: null,
      durationSec: 9,
      audioUrl: "",
      leaseSeq: 1,
      leaseTtlMs: 10000,
    },
    {
      id: "preview-3",
      author: "plomdawg",
      isAnonymous: false,
      text: "synthesis fell over, but the message still gets its moment on screen",
      voiceId: "voice_ember",
      voiceName: "Ember",
      avatarUrl: null,
      durationSec: null,
      audioUrl: "",
      leaseSeq: 1,
      leaseTtlMs: 10000,
      textOnly: true,
    },
  ];

  async function runPreview() {
    applySettings(DEFAULT_SETTINGS);
    let i = 0;
    for (;;) {
      const item = PREVIEW_ITEMS[i % PREVIEW_ITEMS.length];
      i++;
      showCard(item);
      const secs = item.textOnly ? 4 : num(item.durationSec, 6);
      setProgress(secs, 0);
      await sleep(secs * 1000);
      clearCard(false);
      await sleep(CARD_EXIT_MS + num(state.settings.interItemGapMs, 350) + 500);
    }
  }

  // ── boot ─────────────────────────────────────────────────────────────────

  async function boot() {
    applySettings(state.settings);

    if (PREVIEW) {
      log("preview mode — no backend calls");
      runPreview();
      return;
    }

    // A network hiccup while OBS is starting up is common (the source loads
    // before the box has a route). Retry the exchange on its own backoff rather
    // than giving up; a 401 is different and terminal.
    for (let attempt = 0; ; attempt++) {
      try {
        const ok = await openSession();
        if (ok) break;
        return; // dead token: stay invisible, the HUD explains why
      } catch (e) {
        noteError("boot session: " + (e && e.message));
        const wait = Math.min(RECONNECT_CAP_MS, RECONNECT_BASE_MS * Math.pow(1.7, attempt));
        await sleep(Math.round(wait * (0.75 + Math.random() * 0.5)));
      }
    }

    connectStream();
    kick("boot");

    // If a wake is ever lost (dropped SSE frame, half-open socket we haven't
    // noticed yet), this makes the worst case a 10s delay, not a dead overlay.
    setInterval(() => {
      if (!state.current && canClaim()) kick("idle-poll");
    }, IDLE_POLL_MS);
  }

  boot();
})();
