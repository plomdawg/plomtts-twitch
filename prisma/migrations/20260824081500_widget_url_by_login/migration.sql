-- The widget URL is now /widget/<twitch-login> — derived, not stored.
--
-- Playback is broadcast: every connected widget receives every message and
-- nothing can be claimed or consumed, so the URL grants only the ability to
-- watch what the stream is already saying out loud. A secret that protects
-- nothing is pure friction, so the token is gone entirely.
DROP INDEX IF EXISTS "Channel_widgetToken_key";
ALTER TABLE "Channel" DROP COLUMN IF EXISTS "widgetToken";
