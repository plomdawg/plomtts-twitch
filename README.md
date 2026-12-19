# plomtts-twitch

Twitch **bits → TTS**. A viewer cheers with a message and it's spoken live on your stream in the
voice they picked, with an on-screen card. You get a dashboard with the queue, a pause switch, and
skip/replay.

```
cheer100 Kratos: hello chat
```

Speech comes from [plomtts](https://github.com/plomdawg/plomtts) (OmniVoice worker — plomtts's default backend).

> Bits go to the streamer directly through Twitch — this service handles no money. "Cost" is just
> a minimum-bits threshold.

## How it works

```
Twitch EventSub ──WebSocket──▶ Fastify ──▶ Postgres ──▶ TTS worker ──▶ plomtts (GPU)
                                  │                                        │
                                  └────── SSE ──▶ dashboard + OBS widget ◀──┘
```

- **Ingest** — cheers arrive over an outbound EventSub WebSocket. No public callback, so nothing
  to expose or verify.
- **Moderate** — Unicode normalisation, repeat collapsing, a leetspeak-folding blocklist, per-user
  cooldowns, a length cap, and an optional AutoMod check. Over-long messages are truncated rather
  than rejected; a paid message is never silently dropped.
- **Render** — one generation at a time, with a deliberate gap between them. The TTS backend is
  shared with other services, so the worker is built to stay polite rather than to be fast.
- **Play** — the server pushes the current message to every connected browser. Any browser with
  the widget URL open displays and plays it, so a second monitor just works.

## Setup

1. Sign in with Twitch on the dashboard.
2. Copy the OBS browser source URL and add it as a **Browser Source**. Set its Width and Height to
   your canvas size (usually 1920×1080) and leave *Control audio via OBS* on. The URL never
   changes.
3. Use **Show example message** to position and size the overlay, then turn it off.
4. Pause the queue when you're not streaming.

## Voices

Every plomtts voice is offered except a short list of private ones, which are kept out of the
picker and can't be named in chat either. The list lives in `src/tts/hiddenVoices.ts`.

## Development

```bash
npm install
cp .env.example .env      # DATABASE_URL at minimum
npx prisma migrate dev
npm run dev
```

The `PLOMTTS_URL` and `FISH_HEALTH_URL` defaults point at `127.0.0.1`, which only works when the
app runs on the same host as plomtts. From a bridge-mode container (no `extra_hosts`) that address
is the container itself — override them with `host.docker.internal` or the host's LAN IP.

```bash
npm run typecheck
npm test
npm run build
```

The dashboard is a Vite/React SPA in `web/`. The OBS widget in `public/widget/` is plain
HTML/CSS/JS with no build step — edit and reload.

This repo is public and holds no secrets; deployment config lives separately. Enable the
secret-scanning hook once per clone:

```bash
git config core.hooksPath .githooks
```

See [CLAUDE.md](CLAUDE.md) for architecture notes and the non-obvious constraints.

## License

MIT
