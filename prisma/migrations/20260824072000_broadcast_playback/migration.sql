-- Broadcast playback: every open widget plays every message.
--
-- Replaces the single-claimer design. There is no longer a playback "floor" to
-- win and no per-client lease, because no client owns playback — the SERVER
-- decides what is playing and pushes it to everyone connected. That removes the
-- whole class of "which browser is the real one" problems, and means a second
-- monitor or a preview tab is a feature rather than a conflict.
DROP TABLE IF EXISTS "ChannelPlayer";

ALTER TABLE "Message" DROP COLUMN IF EXISTS "leaseOwner";
ALTER TABLE "Message" DROP COLUMN IF EXISTS "leaseSeq";
ALTER TABLE "Message" DROP COLUMN IF EXISTS "leaseExpiresAt";
ALTER TABLE "Message" DROP COLUMN IF EXISTS "playAttempts";

DROP INDEX IF EXISTS "Message_status_leaseExpiresAt_idx";
