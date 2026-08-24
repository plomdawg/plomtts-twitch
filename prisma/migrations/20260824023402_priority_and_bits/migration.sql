-- DropIndex
DROP INDEX "Message_channelId_status_seq_idx";

-- AlterTable
ALTER TABLE "Channel" ADD COLUMN     "lifetimeBits" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "streamSessionStartedAt" TIMESTAMPTZ(3);

-- AlterTable
ALTER TABLE "Message" ADD COLUMN     "priority" INTEGER NOT NULL DEFAULT 0;

-- CreateIndex
CREATE INDEX "Message_channelId_status_priority_seq_idx" ON "Message"("channelId", "status", "priority", "seq");
