# plomtts-twitch — AI context

Twitch **bits → TTS**. A viewer cheers `cheer100 Kratos: hello chat`; the message is spoken on
stream through an OBS browser source with an on-screen card. Backed by
[plomtts](https://github.com/plomdawg/plomtts) (OmniVoice worker — plomtts's default backend) on the author's homelab.

**This repo is PUBLIC. The deploy config and all secrets live in a separate private repo.**

---

## Layout

```
server/  → src/            Fastify + TypeScript (ESM, NodeNext — relative imports need .js)
  env.ts                   zod-validated config, fails fast at boot, no secret has a default
  contracts/index.ts       FROZEN shared types: state machine, WidgetItem, SSE protocol
  twitch/                  oauth, api, tokens (AES-256-GCM), eventsub (WebSocket)
  domain/                  normalize (moderation), parse (cheer→voice+text), ingest (the ladder)
  tts/                     gate, client, worker, player, store, duration, prompt, voices,
                           hiddenVoices, avatars, reaper
  routes/                  auth, dashboard, widget
  realtime/bus.ts          in-process pub/sub, one topic per channel
  metrics/, log/, alerts/, analytics/
web/                       Vite + React + Tailwind dashboard SPA → public/app
public/widget/             OBS browser source: plain HTML/CSS/JS, NO build step
prisma/schema.prisma
```

```bash
npm install && npx prisma migrate dev && npm run dev
npm run typecheck && npm test && npm run build
```

---

## The five things that will bite you

**1. plomtts is single-concurrency, blocks its own event loop, and is SHARED.**
One in-flight `/tts` stalls every other request to it — including `/voices` and `/health`. The
same server drives the author's Home Assistant voice assistant and a Discord bot, so saturating it
takes out voice control in a house. Everything upstream goes through the one gate in `tts/gate.ts`:
concurrency 1, a mandatory politeness gap after every generation, and AIMD backoff when latency
suggests someone else is using it. **Never call plomtts outside the gate**, and never nest gate
calls — `run()` chains onto its own tail, so a nested call awaits the promise it is running inside
and deadlocks silently (the message sits in GENERATING forever with no error and no log line).

**2. Never probe `plomtts /health`.** It is a hardcoded `{"status":"ok"}` that cannot fail, *and*
probing it hangs behind anyone's in-flight generation — up to ~5 min on a GPU cold start. The real
readiness probe is the OmniVoice worker's own endpoint (`FISH_HEALTH_URL`, port 8080), a separate process
with its own loop. plomtts health is otherwise inferred passively from real traffic.

**3. Short text makes LONGER audio.** The plomtts TTS backend has no stop cue without terminal punctuation, so it
runs on and echoes the reference speaker: `"hi"` → 47s, `"hi."` → 0.5s. `tts/prompt.ts` appends a
period to the PROMPT only (stored text stays what the viewer typed). `tts/duration.ts` is the
backstop — anything beyond `chars/7 + 1.5s` is discarded and retried. Measure duration from a
**file**, never a pipe: `ffprobe -f mp3 pipe:0` cannot determine MP3 duration from a non-seekable
stream and silently returns nothing.

**4. No CONTENT-addressed caching, deliberately — but audio is reused per message.** Keying assets
on voice + text meant one degenerate generation was served forever for that phrase; two viewers
cheering the same words must get two distinct takes, so `newAssetId()` salts with random bytes and
`commitStaged()` only ever `create`s. What an asset *does* do is stay bound to the one message that
produced it: dashboard **Replay** plays that exact clip again — instant, no GPU — via
`canReuseAudio()` in `tts/store.ts`. A bad take can therefore only ever come back on the row the
streamer clicked. When there is no clip (skipped before generation, FAILED, EXPIRED, or the asset
was evicted) replay falls back to regenerating, and the button says **Re-queue** instead, off the
`hasAudio` flag on queue/history rows. Next to it, **Preview** plays the same clip in the
streamer's own browser via `GET /api/messages/:id/audio.mp3` — dashboard-scoped rather than the
widget's mediaKey route (a dashboard session carries no widget cookie, and an admin on `?channel=`
has to reach that channel's audio). It queues nothing and broadcasts nothing, so the stream stays
silent; it is `no-store` because the message id survives a Re-queue onto fresh bytes.

**5. Timestamps are `@db.Timestamptz(3)` everywhere.** Prisma's default maps to `timestamp without
time zone` and writes UTC, while raw SQL `now()` is local (TZ is America/Los_Angeles). Mixing them
silently broke lease expiry and retry backoff by seven hours.

---

## Architecture notes

**Playback is server-driven broadcast** (`tts/player.ts`). The server picks the next `READY`
message, marks it `PLAYING`, and pushes a `play` event to every connected widget; every browser
with the URL open renders and plays it. There is no claim, no lease, and no "which browser is the
real one". The server owns the clock and moves on after roughly `durationSec` regardless of what
any browser does. It only advances when at least one widget is connected, so a paid message is
never marked played into an empty room.

**The widget URL is `/widget/<twitch-login>`** — derived, not stored. Nothing to issue, rotate or
leak. There is no token because playback is broadcast: every connected widget gets every message
and nothing can be claimed, so the URL grants only the ability to watch what the stream is already
saying out loud. Note `/widget/:login` also matches `/widget/widget.js`, so the route hands
anything containing a dot to the static handler (Twitch logins cannot contain one).

**Dashboard scope is a where-clause, and an admin can override it.** Every dashboard route
resolves "whose channel is this" through `channelScope()` in `routes/scope.ts` — normally the
caller's own channel, but an admin (`ADMIN_TWITCH_LOGINS`) may pass `?channel=<login>` to get
another channel's view, which is how you test end to end with someone else's stream. It is real
impersonation, not a read-only peek: Test, Pause, Skip and Replay all act on their broadcast, so
the SPA (`web/src/api.ts` holds the selector for *all* fetches) shows a permanent banner while it
is active. A non-admin sending the param gets a 403 from the instance-level `guardChannelScope`
hook rather than a silent fallback to their own data. New dashboard routes must use
`findFirst({ where: channelScope(...) })` — never `findUnique` on the session's `twitchUserId`,
which is what made the dashboard untestable in the first place.

**Twitch ingestion is EventSub over an outbound WebSocket**, not a webhook: `channel.bits.use`
needs the broadcaster's user token either way, so a public callback would buy nothing while
costing an unauthenticated POST endpoint, HMAC verification, a replay window and a dedup table.
Filter `type === "cheer"` (it also fires for power-ups) and read `message.fragments[]` rather than
the raw string, or TTS says "cheer100 cheer100 hello". `channel.bits.use` has **no
`is_anonymous`** field — a missing user id is the only signal.

**Moderation** (`domain/normalize.ts`) does NFKC, strips combining marks and bidi/zero-width
controls, collapses repeats (anti-grief *and* anti-GPU-bomb), and folds leetspeak so `n1gg3r`,
`n i g g e r` and `ｎｉｇｇｅｒ` all hit one blocklist entry. It states plainly in its header, with
a passing test, that **phonetic evasion is not caught** — the approval switch and the skip button
are the real controls.

**Voice policy** (`tts/hiddenVoices.ts`) is one short list of private voices. Everything else
plomtts exposes is selectable, including voices added later. The list is slug-matched and
re-applied to `Voice.hidden` on every sync, so editing it takes effect on restart; hidden voices
are absent from `GET /api/voices` and from the parser's candidate set, not toggled off.

**Overlay is resolution-independent.** Scale comes off viewport *width* (880px baseline) and the
card is sized as a viewport fraction, so it fills the same share of an 800×600 source as a
1920×1080 one — the OBS default looks right untouched. `vw` is used only for card width; never for
scale. Widget assets are served `no-store` and the shell stamps their URLs with a **content** hash:
they are not content-addressed filenames, and Cloudflare's 4-hour default previously meant a deploy
did not reach a live OBS source for hours.

---

## Conventions

- Secrets come only from `process.env` via `env.ts`. `.env` is gitignored; commit #1 of this repo
  was the ignore rules + a gitleaks pre-commit hook. Enable it per clone:
  `git config core.hooksPath .githooks`.
- Runtime state (database, audio, avatars) lives **outside this tree**, bind-mounted from the
  private deploy repo. A dev database here would contain a broadcaster's Twitch refresh token.
- Never label a Prometheus metric with viewer-derived values — route everything through
  `metrics/labels.ts`. A viewer typing `cheer100 Xyzzy: hi` is hostile input; unvalidated it lets
  anyone mint unbounded series for 100 bits.
- Overlay text is attacker-controlled and renders on a live broadcast: `textContent`, never
  `innerHTML`.
- `Message.seq` is a BigInt. Select fields explicitly in API responses — returning a raw row
  throws in `JSON.stringify` and 500s the endpoint.
