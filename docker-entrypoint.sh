#!/bin/sh
# Migrations run at CONTAINER START, never at image build time — the build has
# no database, and baking a migration into the image would couple the image to
# one database state.
set -e

echo "▶ prisma migrate deploy"
npx prisma migrate deploy

exec "$@"
