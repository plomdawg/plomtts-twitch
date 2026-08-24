# syntax=docker/dockerfile:1.7
FROM node:22-alpine AS builder
WORKDIR /app

# Prisma's engines need openssl on musl.
RUN apk add --no-cache openssl

COPY package*.json ./
COPY web/package.json ./web/
COPY prisma ./prisma
# postinstall runs `prisma generate` → src/generated/prisma (NOT node_modules,
# which the prune below would delete).
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
COPY web ./web
# The widget is plain static files (no build step); the dashboard SPA builds
# into public/app.
COPY public ./public
RUN npm run build

# Drop dev deps but keep the generated client (it lives under src/, and the
# `prisma` CLI stays in dependencies so the entrypoint can run migrate deploy).
RUN npm prune --omit=dev


FROM node:22-alpine AS runner
WORKDIR /app
# Stamped at build time so plomtts_twitch_build_info and every log line say
# exactly what is deployed.
ARG APP_VERSION=dev
ARG GIT_COMMIT=unknown
ENV APP_VERSION=$APP_VERSION
ENV GIT_COMMIT=$GIT_COMMIT
ENV NODE_ENV=production
ENV PORT=8000
ENV HOST=0.0.0.0
ENV METRICS_PORT=9101

# openssl: Prisma engines. ffmpeg: loudness-normalize plomtts output, which is
# quiet, and read a trustworthy duration with ffprobe.
RUN apk add --no-cache openssl ffmpeg

COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
# The Prisma client is generated to src/generated/ (outside node_modules, which
# `npm prune` would strip) and tsc excludes it, so it never lands in dist/ on
# its own. Compiled dist/db.js imports ./generated/prisma/index.js — put it there.
COPY --from=builder /app/src/generated ./dist/generated
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/public ./public
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh

EXPOSE 8000 9101
ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["node", "dist/index.js"]
