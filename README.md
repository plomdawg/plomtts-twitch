# plomtts-twitch

Twitch **bits → TTS**. A viewer cheers with a message, it is spoken on stream in
an AI voice through an OBS browser source, and the streamer gets a dashboard
with the live queue and skip/pause controls.

```
cheer100 Kratos: hello chat
```

Backed by [plomtts](https://github.com/plomdawg/plomtts) for synthesis.

> **Bits go to the streamer directly through Twitch. This service handles no
> money.** "Cost" is purely a minimum-bits threshold.

## Status

Early. Phase 0 (foundations) is in place: config, logging, metrics, schema,
health. See the deployment repo for the roadmap.

## Architecture

```
Twitch EventSub ──WebSocket(outbound)──▶ Fastify ◀── dashboard SPA + OBS widget (SSE)
                                            │
                                 Postgres  +  TTS worker ──▶ plomtts ──▶ Fish Audio S2 (GPU)
```

- **Outbound WebSocket, not an inbound webhook.** `channel.bits.use` needs the
  broadcaster's user token either way, so a public callback would buy nothing
  while costing an unauthenticated POST endpoint, raw-body HMAC, a replay
  window, and a dedup table.
- **SSE is a doorbell, not a delivery truck.** The stream says "something
  changed"; the widget then claims. Exactly-once playback lives in Postgres, so
  a reconnect or two open OBS sources can never double-play.
- **The TTS backend is shared and single-concurrency.** It also serves a home
  automation voice assistant, so the worker runs at a deliberate duty cycle
  rather than saturating the GPU.

## Development

```bash
npm install
cp .env.example .env        # fill in DATABASE_URL at minimum
npx prisma migrate dev
npm run dev
```

```bash
npm run typecheck
npm test
npm run build
```

### Secret hygiene

This repo is public and the deployment config lives elsewhere, private.

```bash
git config core.hooksPath .githooks   # once per clone
```

The hook refuses to commit `.env`, databases, or generated audio, and runs
`gitleaks` over the staged diff. CI scans the full history on every push.
**All runtime state belongs outside this tree** — a dev database here would
contain the broadcaster's Twitch refresh token.

Configuration is read only from the environment, validated by zod at boot. No
secret has a default.

## License

MIT
