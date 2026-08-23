import pino from "pino";
import { env } from "../env.js";

/**
 * ONE logger for the whole process (HTTP app, metrics server, worker, alerter)
 * so the redact list is impossible to bypass by logging from the wrong place.
 *
 * NDJSON to stdout always, including in dev — pipe through pino-pretty in a dev
 * shell instead. Pretty output in the container would destroy the one property
 * that makes these greppable with jq today and Loki-ingestible tomorrow with
 * zero application changes.
 */
export const logger = pino({
  level: env.LOG_LEVEL,
  timestamp: pino.stdTimeFunctions.isoTime,
  base: {
    service: "plomtts-twitch",
    env: env.NODE_ENV,
    commit: env.GIT_COMMIT,
  },
  formatters: {
    // "level":"info", not "level":30 — the number is a jq/Loki papercut forever.
    level: (label) => ({ level: label }),
  },
  redact: {
    /**
     * Defence in depth. The primary control is "never pass these to the
     * logger"; this is the net for when someone logs a whole object.
     *
     * The wildcards matter: `err.config.headers.authorization` is exactly how
     * a failed undici/fetch call leaks a bearer token into a log line.
     */
    paths: [
      "req.headers.authorization",
      "req.headers.cookie",
      "res.headers['set-cookie']",
      "*.password",
      "*.token",
      "*.accessToken",
      "*.refreshToken",
      "*.accessTokenEnc",
      "*.refreshTokenEnc",
      "*.clientSecret",
      "*.secret",
      "*.widgetToken",
      "*.csrfToken",
      "*.headers.authorization",
      "*.headers.cookie",
      // Raw event payloads carry the viewer's message text verbatim, and an
      // error thrown while parsing one will happily attach the whole thing.
      "*.rawBody",
      "*.body.event.message",
      "err.config.headers",
      "err.request.headers",
      "*.DATABASE_URL",
      "*.TOKEN_ENCRYPTION_KEY",
      "*.COOKIE_SECRET",
    ],
    censor: "[REDACTED]",
  },
  serializers: {
    // Fastify's defaults log the full URL (query string included) and all
    // headers. Log the route PATTERN and a query-free path instead.
    req(req: any) {
      return {
        id: req.id,
        method: req.method,
        route: req.routeOptions?.url ?? "__unmatched__",
        path: String(req.url ?? "").split("?")[0],
      };
    },
    res(res: any) {
      return { statusCode: res.statusCode };
    },
    err: pino.stdSerializers.err,
  },
});
