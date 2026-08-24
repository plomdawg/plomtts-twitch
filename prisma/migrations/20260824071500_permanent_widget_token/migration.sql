-- Widget URL becomes permanent: set once, pasted into OBS once, never rotated.
--
-- Drops the rotation machinery (hash, prefix, previous-token, grace window).
-- The old tokens were stored only as sha256 and cannot be recovered, so every
-- channel is issued a fresh token below and must re-paste its OBS URL ONE more
-- time — after which it never changes again.
ALTER TABLE "Channel" DROP COLUMN IF EXISTS "widgetTokenHash";
ALTER TABLE "Channel" DROP COLUMN IF EXISTS "widgetTokenPrefix";
ALTER TABLE "Channel" DROP COLUMN IF EXISTS "widgetPrevTokenHash";
ALTER TABLE "Channel" DROP COLUMN IF EXISTS "widgetPrevExpiresAt";
ALTER TABLE "Channel" DROP COLUMN IF EXISTS "widgetTokenIssuedAt";

ALTER TABLE "Channel" ADD COLUMN "widgetToken" TEXT;

-- Issue one now so no channel is left without a working overlay URL.
-- Random, not derived from the login: the widget CLAIMS messages, so a
-- guessable URL would let anyone silently consume them before OBS could.
-- md5(random()) rather than gen_random_bytes: pgcrypto is not installed in this
-- database, and the app regenerates a proper CSPRNG token on first use anyway.
UPDATE "Channel"
   SET "widgetToken" = 'wgt_' || upper(substr(md5(random()::text || clock_timestamp()::text), 1, 26))
 WHERE "widgetToken" IS NULL;

CREATE UNIQUE INDEX "Channel_widgetToken_key" ON "Channel"("widgetToken");
