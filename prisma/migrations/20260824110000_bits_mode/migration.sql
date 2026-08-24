-- CreateEnum
CREATE TYPE "BitsMode" AS ENUM ('AT_LEAST', 'EXACT');

-- AlterTable
ALTER TABLE "ChannelSettings" ADD COLUMN     "bitsMode" "BitsMode" NOT NULL DEFAULT 'AT_LEAST';

