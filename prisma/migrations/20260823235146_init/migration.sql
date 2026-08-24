-- CreateEnum
CREATE TYPE "ChannelStatus" AS ENUM ('PENDING', 'ACTIVE', 'PAUSED', 'REVOKED', 'DISABLED');

-- CreateEnum
CREATE TYPE "CostMode" AS ENUM ('FLAT', 'PER_CHAR');

-- CreateEnum
CREATE TYPE "TokenPurpose" AS ENUM ('BROADCASTER', 'BOT');

-- CreateEnum
CREATE TYPE "VoiceRisk" AS ENUM ('fictional', 'real_public_figure', 'real_private', 'political', 'channel_owner', 'unknown');

-- CreateEnum
CREATE TYPE "MessageSource" AS ENUM ('BITS_USE', 'CHEER', 'CHAT_COMMAND', 'DASHBOARD_TEST');

-- CreateEnum
CREATE TYPE "MessageStatus" AS ENUM ('PENDING', 'HELD', 'REJECTED', 'GENERATING', 'READY', 'PLAYING', 'PLAYED', 'SKIPPED', 'FAILED', 'EXPIRED');

-- CreateTable
CREATE TABLE "Channel" (
    "id" TEXT NOT NULL,
    "twitchUserId" TEXT NOT NULL,
    "login" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "profileImageUrl" TEXT,
    "status" "ChannelStatus" NOT NULL DEFAULT 'PENDING',
    "timezone" TEXT NOT NULL DEFAULT 'America/Los_Angeles',
    "widgetTokenHash" TEXT,
    "widgetTokenPrefix" TEXT,
    "widgetTokenIssuedAt" TIMESTAMP(3),
    "widgetPrevTokenHash" TEXT,
    "widgetPrevExpiresAt" TIMESTAMP(3),
    "widgetLastSeenAt" TIMESTAMP(3),
    "widgetLastSeenIp" TEXT,
    "lastEventAt" TIMESTAMP(3),
    "isLive" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Channel_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ChannelSettings" (
    "channelId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "requireApproval" BOOLEAN NOT NULL DEFAULT false,
    "queueEnabled" BOOLEAN NOT NULL DEFAULT true,
    "costMode" "CostMode" NOT NULL DEFAULT 'FLAT',
    "minBits" INTEGER NOT NULL DEFAULT 100,
    "charsPerBit" DOUBLE PRECISION NOT NULL DEFAULT 3,
    "maxChars" INTEGER NOT NULL DEFAULT 200,
    "maxTtsSeconds" INTEGER NOT NULL DEFAULT 60,
    "stripUrls" BOOLEAN NOT NULL DEFAULT true,
    "collapseRepeats" BOOLEAN NOT NULL DEFAULT true,
    "blockedWords" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "blockedUserIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "allowAnonymous" BOOLEAN NOT NULL DEFAULT true,
    "useAutoMod" BOOLEAN NOT NULL DEFAULT true,
    "autoModFailClosed" BOOLEAN NOT NULL DEFAULT false,
    "defaultVoiceId" TEXT,
    "allowVoiceSelection" BOOLEAN NOT NULL DEFAULT true,
    "enabledVoiceIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "voiceAliases" JSONB NOT NULL DEFAULT '{}',
    "maxQueueLength" INTEGER NOT NULL DEFAULT 25,
    "maxQueuedPerUser" INTEGER NOT NULL DEFAULT 3,
    "perUserCooldownSec" INTEGER NOT NULL DEFAULT 30,
    "globalCooldownSec" INTEGER NOT NULL DEFAULT 0,
    "modBypassCooldown" BOOLEAN NOT NULL DEFAULT true,
    "messageTtlSec" INTEGER NOT NULL DEFAULT 600,
    "testCommandEnabled" BOOLEAN NOT NULL DEFAULT true,
    "testCommandName" TEXT NOT NULL DEFAULT '!tts',
    "testCommandRoles" TEXT[] DEFAULT ARRAY['broadcaster', 'moderator']::TEXT[],
    "readUsername" BOOLEAN NOT NULL DEFAULT true,
    "usernameTemplate" TEXT NOT NULL DEFAULT '{user} says',
    "volume" DOUBLE PRECISION NOT NULL DEFAULT 1.0,
    "interItemGapMs" INTEGER NOT NULL DEFAULT 350,
    "overlay" JSONB NOT NULL DEFAULT '{}',
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ChannelSettings_pkey" PRIMARY KEY ("channelId")
);

-- CreateTable
CREATE TABLE "TwitchToken" (
    "id" TEXT NOT NULL,
    "channelId" TEXT NOT NULL,
    "purpose" "TokenPurpose" NOT NULL,
    "twitchUserId" TEXT NOT NULL,
    "accessTokenEnc" TEXT NOT NULL,
    "refreshTokenEnc" TEXT NOT NULL,
    "scopes" TEXT[],
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "lastRefreshedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "refreshFailures" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TwitchToken_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Voice" (
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "riskTag" "VoiceRisk" NOT NULL DEFAULT 'unknown',
    "avatarPath" TEXT,
    "hasTranscript" BOOLEAN NOT NULL DEFAULT false,
    "audioFormat" TEXT,
    "available" BOOLEAN NOT NULL DEFAULT true,
    "gain" DOUBLE PRECISION NOT NULL DEFAULT 1.0,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Voice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Message" (
    "id" TEXT NOT NULL,
    "seq" BIGSERIAL NOT NULL,
    "channelId" TEXT NOT NULL,
    "source" "MessageSource" NOT NULL,
    "eventId" TEXT,
    "requesterUserId" TEXT,
    "requesterLogin" TEXT,
    "requesterDisplayName" TEXT,
    "isAnonymous" BOOLEAN NOT NULL DEFAULT false,
    "isModerator" BOOLEAN NOT NULL DEFAULT false,
    "isBroadcaster" BOOLEAN NOT NULL DEFAULT false,
    "bits" INTEGER NOT NULL DEFAULT 0,
    "rawText" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "voiceId" TEXT,
    "voiceExplicit" BOOLEAN NOT NULL DEFAULT false,
    "truncated" BOOLEAN NOT NULL DEFAULT false,
    "status" "MessageStatus" NOT NULL DEFAULT 'PENDING',
    "rejectionReason" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "notBefore" TIMESTAMP(3),
    "error" TEXT,
    "lockedBy" TEXT,
    "lockedAt" TIMESTAMP(3),
    "leaseOwner" TEXT,
    "leaseSeq" INTEGER NOT NULL DEFAULT 0,
    "leaseExpiresAt" TIMESTAMP(3),
    "playedMs" INTEGER NOT NULL DEFAULT 0,
    "audioId" TEXT,
    "durationSec" DOUBLE PRECISION,
    "mediaKey" TEXT,
    "redactedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "generationStartedAt" TIMESTAMP(3),
    "readyAt" TIMESTAMP(3),
    "playStartedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Message_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ChannelPlayer" (
    "channelId" TEXT NOT NULL,
    "owner" TEXT NOT NULL,
    "acquiredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ChannelPlayer_pkey" PRIMARY KEY ("channelId")
);

-- CreateTable
CREATE TABLE "AudioAsset" (
    "id" TEXT NOT NULL,
    "voiceId" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "bytes" INTEGER NOT NULL,
    "durationSec" DOUBLE PRECISION NOT NULL,
    "normalized" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastUsedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "useCount" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "AudioAsset_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EventSubSubscription" (
    "id" TEXT NOT NULL,
    "channelId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "condition" JSONB NOT NULL,
    "sessionId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "verifiedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "revokeReason" TEXT,

    CONSTRAINT "EventSubSubscription_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EventLog" (
    "id" BIGSERIAL NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "type" VARCHAR(64) NOT NULL,
    "channelId" TEXT,
    "actorId" VARCHAR(32),
    "messageId" VARCHAR(32),
    "value" DECIMAL(14,3),
    "props" JSONB,
    "release" VARCHAR(40),

    CONSTRAINT "EventLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DailyStat" (
    "channelId" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "messagesQueued" INTEGER NOT NULL DEFAULT 0,
    "messagesPlayed" INTEGER NOT NULL DEFAULT 0,
    "messagesFailed" INTEGER NOT NULL DEFAULT 0,
    "messagesSkipped" INTEGER NOT NULL DEFAULT 0,
    "bitsTotal" INTEGER NOT NULL DEFAULT 0,
    "uniqueCheerers" INTEGER NOT NULL DEFAULT 0,
    "ttsSecondsTotal" DECIMAL(12,3) NOT NULL DEFAULT 0,
    "cacheHits" INTEGER NOT NULL DEFAULT 0,
    "cacheMisses" INTEGER NOT NULL DEFAULT 0,
    "liveSeconds" INTEGER NOT NULL DEFAULT 0,
    "voiceCounts" JSONB,

    CONSTRAINT "DailyStat_pkey" PRIMARY KEY ("channelId","day")
);

-- CreateTable
CREATE TABLE "Session" (
    "tokenHash" TEXT NOT NULL,
    "twitchUserId" TEXT NOT NULL,
    "login" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "isAdmin" BOOLEAN NOT NULL DEFAULT false,
    "csrfToken" TEXT NOT NULL,
    "userAgent" TEXT,
    "ip" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Session_pkey" PRIMARY KEY ("tokenHash")
);

-- CreateTable
CREATE TABLE "OAuthState" (
    "state" TEXT NOT NULL,
    "codeVerifier" TEXT NOT NULL,
    "redirectTo" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OAuthState_pkey" PRIMARY KEY ("state")
);

-- CreateIndex
CREATE UNIQUE INDEX "Channel_twitchUserId_key" ON "Channel"("twitchUserId");

-- CreateIndex
CREATE UNIQUE INDEX "Channel_login_key" ON "Channel"("login");

-- CreateIndex
CREATE UNIQUE INDEX "Channel_widgetTokenHash_key" ON "Channel"("widgetTokenHash");

-- CreateIndex
CREATE INDEX "Channel_status_idx" ON "Channel"("status");

-- CreateIndex
CREATE INDEX "TwitchToken_expiresAt_idx" ON "TwitchToken"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "TwitchToken_channelId_purpose_key" ON "TwitchToken"("channelId", "purpose");

-- CreateIndex
CREATE UNIQUE INDEX "Voice_slug_key" ON "Voice"("slug");

-- CreateIndex
CREATE INDEX "Voice_available_riskTag_idx" ON "Voice"("available", "riskTag");

-- CreateIndex
CREATE UNIQUE INDEX "Message_mediaKey_key" ON "Message"("mediaKey");

-- CreateIndex
CREATE INDEX "Message_channelId_status_seq_idx" ON "Message"("channelId", "status", "seq");

-- CreateIndex
CREATE INDEX "Message_status_lockedAt_idx" ON "Message"("status", "lockedAt");

-- CreateIndex
CREATE INDEX "Message_status_leaseExpiresAt_idx" ON "Message"("status", "leaseExpiresAt");

-- CreateIndex
CREATE INDEX "Message_status_notBefore_idx" ON "Message"("status", "notBefore");

-- CreateIndex
CREATE INDEX "Message_channelId_requesterUserId_createdAt_idx" ON "Message"("channelId", "requesterUserId", "createdAt");

-- CreateIndex
CREATE INDEX "Message_channelId_createdAt_idx" ON "Message"("channelId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "Message_channelId_eventId_key" ON "Message"("channelId", "eventId");

-- CreateIndex
CREATE INDEX "ChannelPlayer_expiresAt_idx" ON "ChannelPlayer"("expiresAt");

-- CreateIndex
CREATE INDEX "AudioAsset_lastUsedAt_idx" ON "AudioAsset"("lastUsedAt");

-- CreateIndex
CREATE INDEX "EventSubSubscription_status_idx" ON "EventSubSubscription"("status");

-- CreateIndex
CREATE UNIQUE INDEX "EventSubSubscription_channelId_type_version_key" ON "EventSubSubscription"("channelId", "type", "version");

-- CreateIndex
CREATE INDEX "EventLog_channelId_type_occurredAt_idx" ON "EventLog"("channelId", "type", "occurredAt");

-- CreateIndex
CREATE INDEX "EventLog_occurredAt_idx" ON "EventLog"("occurredAt");

-- CreateIndex
CREATE INDEX "EventLog_channelId_occurredAt_actorId_idx" ON "EventLog"("channelId", "occurredAt", "actorId");

-- CreateIndex
CREATE INDEX "Session_twitchUserId_idx" ON "Session"("twitchUserId");

-- CreateIndex
CREATE INDEX "Session_expiresAt_idx" ON "Session"("expiresAt");

-- CreateIndex
CREATE INDEX "OAuthState_expiresAt_idx" ON "OAuthState"("expiresAt");

-- AddForeignKey
ALTER TABLE "ChannelSettings" ADD CONSTRAINT "ChannelSettings_channelId_fkey" FOREIGN KEY ("channelId") REFERENCES "Channel"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TwitchToken" ADD CONSTRAINT "TwitchToken_channelId_fkey" FOREIGN KEY ("channelId") REFERENCES "Channel"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Message" ADD CONSTRAINT "Message_channelId_fkey" FOREIGN KEY ("channelId") REFERENCES "Channel"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Message" ADD CONSTRAINT "Message_audioId_fkey" FOREIGN KEY ("audioId") REFERENCES "AudioAsset"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ChannelPlayer" ADD CONSTRAINT "ChannelPlayer_channelId_fkey" FOREIGN KEY ("channelId") REFERENCES "Channel"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EventSubSubscription" ADD CONSTRAINT "EventSubSubscription_channelId_fkey" FOREIGN KEY ("channelId") REFERENCES "Channel"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EventLog" ADD CONSTRAINT "EventLog_channelId_fkey" FOREIGN KEY ("channelId") REFERENCES "Channel"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DailyStat" ADD CONSTRAINT "DailyStat_channelId_fkey" FOREIGN KEY ("channelId") REFERENCES "Channel"("id") ON DELETE CASCADE ON UPDATE CASCADE;
