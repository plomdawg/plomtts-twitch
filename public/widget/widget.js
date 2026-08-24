/**
 * plomtts-twitch — OBS browser-source widget.
 *
 * ───────────────────────────────────────────────────────────────────────────
 * THE MODEL: the server BROADCASTS, and the server — not the widget — decides
 * what is playing and for how long.
 * ───────────────────────────────────────────────────────────────────────────
 *
 * The SSE stream is a delivery, not a doorbell. The server pushes `play` with
 * the whole item (text, voice, avatar, audio URL) to EVERY connected widget,
 * and `stop` when it wants the stage cleared. There is nothing to claim, no
 * lease to hold and no completion to report: this file is output-only. It
 * renders what it is told, plays what it is told, and tells the server nothing.
 *
 * Why it is built this way:
 *
 *   1. Duplicate widgets are the normal case, and now they are a FEATURE. A
 *      streamer has the overlay in three scenes, plus a preview tab on a second
 *      monitor. All of them show the same message at the same time, which is
 *      what a person actually expects when they open the URL twice. The old
 *      claim-lease design made exactly one of those windows work and the rest
 *      mysteriously silent.
 *
 *   2. The server owns the clock. It moves the queue on after roughly
 *      `durationSec` no matter what any browser does, so a wedged CEF media
 *      pipeline, a muted deck or a closed laptop cannot stall the queue — and
 *      cannot consume a paid message the stream never heard, either. The
 *      corollary is the rule this file must never break: DO NOT try to hold a
 *      card open, extend anything, or negotiate. When audio ends, clear the
 *      card and wait for the next `play`.
 *
 *   3. Delivery is idempotent by construction. A dropped `play` costs that one
 *      message; a duplicate `play` for an id already on screen is ignored
 *      rather than restarted. Nothing here needs exactly-once semantics.
 *
 * What is left is a consequence: the SSE stall watchdog exists because a
 * half-open socket inside CEF reports "open" for minutes after the peer is
 * gone, and the silent-dwell timer exists only because a card with no audio
 * gets no `ended` event and would otherwise sit on the broadcast forever.
 */

(() => {
  "use strict";

  // ── constants ────────────────────────────────────────────────────────────

  const STALL_MS = 45000; // no SSE event (incl. named `ping`) for this long -> reconnect
  const RECONNECT_BASE_MS = 1000;
  const RECONNECT_CAP_MS = 30000;
  const CARD_EXIT_MS = 280;
  /** Fallback screen time for a card that will never fire `ended`. */
  const SILENT_DWELL_MS = 12000;
  const SILENT_DWELL_MIN_MS = 2000;
  const SILENT_DWELL_MAX_MS = 20000;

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

  // ── channel ──────────────────────────────────────────────────────────────
  /**
   * Channel login from the path: /widget/<login>. No token, no fragment —
   * playback is broadcast, so the URL grants nothing beyond watching what the
   * stream is already saying out loud.
   */
  const channelLogin = (location.pathname.match(/\/widget\/([^/?#]+)/) || [])[1] || "";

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
    // Informational only. `role` no longer gates anything: every widget plays.
    role: "observer",

    conn: "init", // init | opening | open | backoff | revoked | dead
    attempt: 0,
    lastEventAt: 0,
    backend: "unknown",

    sourceActive: true, // obsSourceActiveChanged
    audioUnlocked: true,
    lastError: "",

    current: null, // active Playback, or null
    preview: null, // sample item while overlay preview is on, else null
    previewShown: false,
    cardEl: null,
    progEl: null,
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
   * touches nothing the server cares about.
   *
   * Real messages always win. If something is playing, the sample yields and
   * is restored when the deck frees up, so preview can never mask a paid
   * message.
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
   * routinely lie by seconds. A negative animation-delay resyncs mid-clip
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
   * Open the session for this channel. The login comes from the path, so any
   * later 401 (server restart, cookie eviction) re-exchanges by itself without
   * the streamer touching OBS.
   */
  async function openSession() {
    if (!channelLogin) {
      state.conn = "dead";
      noteError("no channel in URL — expected /widget/<login>");
      return false;
    }
    const res = await api("/api/widget/session", { method: "POST", body: { login: channelLogin, viewport: viewportInfo() } });
    if (res.status === 404) {
      state.conn = "dead";
      noteError("unknown channel: " + channelLogin);
      return false;
    }
    if (res.status === 401) {
      state.conn = "dead";
      noteError("session rejected");
      return false;
    }
    if (!res.ok) throw new Error("session http " + res.status);
    const s = await res.json();
    state.clientId = s.clientId;
    state.channel = s.channel || null;
    state.role = s.role || "observer";
    applySettings(s.settings);
    log("session", state.clientId, state.role);
    return true;
  }

  // ── playback ─────────────────────────────────────────────────────────────
  //
  // One item at a time, and the server picks it. There is no local queue: a
  // `play` that arrives while something is on air REPLACES it, because the
  // server has already decided the previous one is over.

  /** Free the timers, listeners and deck a playback was holding. */
  function teardown(pb) {
    if (!pb) return;
    pb.done = true;
    if (pb.timer) clearTimeout(pb.timer);
    pb.timer = null;
    for (const fn of pb.cleanups.splice(0)) {
      try {
        fn();
      } catch (_) {
        /* noop */
      }
    }
    releaseDeck(pb);
  }

  /**
   * End whatever is on air and give the stage back. `immediate` skips the exit
   * animation, for the cases where the overlay must be gone this frame (an OBS
   * source going off program).
   */
  function stopPlayback(immediate) {
    const pb = state.current;
    state.current = null;
    teardown(pb);
    hideUnlock();
    clearCard(!!immediate);
    // Real messages always take precedence over the sample card; put it back
    // once the stage is free so the streamer can keep positioning.
    if (!immediate) renderPreviewIfIdle();
  }

  /** `play` — the server says this is what is on air right now. */
  function startPlayback(item) {
    if (!item || !item.id) return;
    if (state.current && state.current.item.id === item.id) {
      // A late or duplicated push for the item already on screen. Restarting it
      // would stutter the card and desync the progress bar from the server's
      // clock, so it is dropped.
      log("duplicate play ignored", item.id);
      return;
    }

    const prev = state.current;
    state.current = null;
    teardown(prev);
    hideUnlock();

    const pb = { item, deck: null, cleanups: [], timer: null, done: false };
    state.current = pb;
    state.previewShown = false;

    // A missing audioUrl is the same thing as textOnly as far as the card is
    // concerned; normalise so the progress bar is never drawn for silence.
    showCard(item.audioUrl ? item : Object.assign({}, item, { textOnly: true }));

    if (item.textOnly || !item.audioUrl) {
      // Synthesis failed. The paid message still gets its moment on screen.
      armDwell(pb);
      return;
    }
    startAudio(pb);
  }

  /**
   * A card with no audio never fires `ended`, so it needs its own exit or it
   * sits on the broadcast until the next message — which may be hours. This
   * mirrors the budget the server is already counting down; it does not extend
   * anything, and the next `play` still pre-empts it.
   */
  function armDwell(pb) {
    if (pb.timer) clearTimeout(pb.timer);
    const d = num(pb.item.durationSec, 0);
    const ms = clamp(
      d > 0 ? d * 1000 : SILENT_DWELL_MS,
      SILENT_DWELL_MIN_MS,
      SILENT_DWELL_MAX_MS
    );
    pb.timer = setTimeout(() => {
      if (state.current === pb) stopPlayback(false);
    }, ms);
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

    on("ended", () => {
      if (state.current === pb) stopPlayback(false);
    });
    on("error", () => {
      noteError("media error " + (el.error ? el.error.code : "?"));
      armDwell(pb); // keep the message readable, then get off the stage
    });
    on("loadedmetadata", () => {
      // The decoded duration is the truth; the server's durationSec is a hint.
      setProgress(el.duration, el.currentTime);
    });
    on("play", () => setProgress(el.duration || pb.item.durationSec, el.currentTime));

    setVolume();

    (async () => {
      ensureGraph();
      await resumeContext();
      try {
        await el.play();
        state.audioUnlocked = true;
      } catch (err) {
        handleBlocked(pb, el, err);
      }
    })();
  }

  /**
   * Autoplay was refused.
   *
   * Inside OBS this should be impossible (CEF launches with
   * --autoplay-policy=no-user-gesture-required). If it happens anyway we PAINT
   * NOTHING extra — a "click to enable audio" box burned into a live broadcast
   * is worse than silence. The unlock affordance exists only for real browser
   * tabs.
   *
   * NotAllowedError = the autoplay policy refused us, and a human can fix that.
   * NotSupportedError / decode failures = this file will NEVER play in this
   * browser and no gesture changes that, so there is nothing to offer.
   */
  function handleBlocked(pb, el, err) {
    const name = err && err.name;

    if (name === "NotSupportedError") {
      noteError("unplayable media: " + name);
      armDwell(pb);
      return;
    }

    state.audioUnlocked = false;
    noteError("autoplay blocked: " + name);
    if (IN_OBS) {
      armDwell(pb);
      return;
    }
    showUnlock(async () => {
      await resumeContext();
      try {
        await el.play();
        state.audioUnlocked = true;
        hideUnlock();
        // Audio is running, so `ended` owns the exit again.
        if (pb.timer) {
          clearTimeout(pb.timer);
          pb.timer = null;
        }
      } catch (e2) {
        noteError("unlock retry failed: " + (e2 && e2.name));
      }
    });
    armDwell(pb);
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

  // ── SSE ──────────────────────────────────────────────────────────────────

  let es = null;
  let reconnectTimer = null;

  // Every event name the server can emit is listened for, including the ones
  // with no behaviour: an unhandled NAMED event fires no listener at all, so it
  // would not reset the stall watchdog below.
  const SSE_EVENTS = [
    "hello",
    "settings",
    "play",
    "stop",
    "preview",
    "backend",
    "ping",
    "reload",
    "revoked",
    "wake",
    "queue-changed",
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
    reconnectTimer = setTimeout(async () => {
      reconnectTimer = null;
      // Re-exchange the session BEFORE reconnecting. The stream 401s whenever
      // the cookie is missing, evicted or expired, and EventSource cannot read
      // a status code — it only fires `onerror`. Reconnecting the stream alone
      // reuses the same dead cookie forever, which is precisely how a deploy
      // used to silence the overlay for the rest of the stream with no signal
      // anywhere. openSession() is cheap and idempotent.
      try {
        if (!(await openSession())) return; // terminal — the HUD explains why
      } catch (e) {
        noteError("reconnect session: " + (e && e.message));
        scheduleReconnect();
        return;
      }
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
        if (d.settings) applySettings(d.settings);
        break;

      case "settings":
        applySettings(d.settings || d);
        break;

      case "play":
        startPlayback(d.item);
        break;

      case "stop":
        // An absent itemId means "stop whatever is playing". With nothing on
        // air there is nothing to do — re-clearing would flicker the sample
        // card that is legitimately sitting there.
        if (state.current && (!d.itemId || state.current.item.id === d.itemId)) {
          stopPlayback(false);
        }
        break;

      case "backend":
        state.backend = d.state || "unknown";
        break;

      case "preview":
        setPreview(d);
        break;

      case "reload":
        // Stagger so a fleet of sources doesn't stampede a just-deployed server.
        setTimeout(() => location.reload(), 500 + Math.random() * 4000);
        break;

      case "revoked":
        handleRevoked(d);
        break;

      // `ping`, `wake` and `queue-changed` are liveness only — already touched.
    }
  }

  async function handleRevoked(d) {
    state.conn = "revoked";
    disconnectStream();
    stopPlayback(true);
    const grace = Math.max(0, num(d.graceUntil, 0) - Date.now());
    await sleep(Math.min(grace, 15000));
    // Re-open the session from the path login; if that fails we go quiet.
    try {
      const ok = await openSession();
      if (ok) {
        state.attempt = 0;
        connectStream();
      }
    } catch (e) {
      noteError("re-auth: " + (e && e.message));
      scheduleReconnect();
    }
  }

  // ── OBS source lifecycle ─────────────────────────────────────────────────
  //
  // The same overlay in two scenes means two live copies, and both are supposed
  // to play. A copy that is off program should not still be making noise over
  // the scene the streamer actually cut to, though — so it goes quiet until it
  // is back, and picks up again on the next `play`.

  window.addEventListener("obsSourceActiveChanged", (ev) => {
    const active = !!(ev && ev.detail && ev.detail.active);
    state.sourceActive = active;
    log("obsSourceActiveChanged", active);
    if (!active) {
      stopPlayback(true);
    } else {
      renderPreviewIfIdle();
    }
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
      let playing = "idle";
      if (pb) {
        const el = pb.deck && pb.deck.el;
        playing =
          pb.item.id.slice(0, 10) +
          (el && isFinite(el.currentTime) ? " @" + el.currentTime.toFixed(1) + "s" : " (silent)");
      }
      hud.textContent = [
        "mode      " + (PREVIEW ? "preview" : IN_OBS ? "obs" : "browser"),
        "conn      " + state.conn + "  attempt=" + state.attempt + "  lastEvt=" + age + "s",
        "role      " + state.role + "  client=" + String(state.clientId || "-").slice(0, 12),
        "channel   " + (state.channel ? state.channel.displayName || state.channel.login : "-"),
        "backend   " + state.backend,
        "audio     unlocked=" + state.audioUnlocked + "  ctx=" + (actx ? actx.state : "none"),
        "source    active=" + state.sourceActive + "  hidden=" + document.hidden,
        "playing   " + playing,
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
        return; // unknown channel: stay invisible, the HUD explains why
      } catch (e) {
        noteError("boot session: " + (e && e.message));
        const wait = Math.min(RECONNECT_CAP_MS, RECONNECT_BASE_MS * Math.pow(1.7, attempt));
        await sleep(Math.round(wait * (0.75 + Math.random() * 0.5)));
      }
    }

    connectStream();
  }

  boot();
})();
