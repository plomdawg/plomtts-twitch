-- Voice policy is now a short list of private voices instead of a risk taxonomy.
-- Everything plomtts exposes is selectable except the names in
-- src/tts/hiddenVoices.ts, which the voice sync re-applies on every run.
ALTER TABLE "Voice" ADD COLUMN "hidden" BOOLEAN NOT NULL DEFAULT false;

-- Backfill so private voices stay hidden in the window before the first sync.
UPDATE "Voice" SET "hidden" = true WHERE "slug" IN ('cam', 'justin', 'lisa', 'sam');

DROP INDEX IF EXISTS "Voice_available_riskTag_idx";
ALTER TABLE "Voice" DROP COLUMN "riskTag";
DROP TYPE "VoiceRisk";

CREATE INDEX "Voice_available_hidden_idx" ON "Voice"("available", "hidden");
