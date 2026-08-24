-- The overlay preview now honours the dashboard's voice selection, and a
-- "Random" selection is resolved to a concrete voice ONCE, when the toggle is
-- switched on. Persisting the resolved id is what keeps the sample card on the
-- same voice across the widget reloads a streamer triggers while resizing the
-- OBS source -- rebuilding the item on every SSE reconnect would otherwise
-- reroll the voice underneath them.
ALTER TABLE "ChannelSettings" ADD COLUMN "previewVoiceId" TEXT;
