-- #5517: the mailbox a club's mail server sends "delivery failed" messages
-- back to, which the bounce mailbox job reads (INV-INT-046).
--
-- Blue/green EXPAND migration (see docs/BLUE_GREEN_MIGRATION_SAFETY.tsv): two
-- new enums and one new singleton table with its updater index. Nothing
-- existing is altered, dropped, renamed or backfilled, and no row is seeded:
-- no row means no mailbox is set up, and the job does nothing. The password
-- lives in the existing IntegrationCredential table (provider
-- "bounce-mailbox"), which this migration does not touch.

-- CreateEnum
CREATE TYPE "BounceMailboxTls" AS ENUM ('IMPLICIT', 'STARTTLS');

-- CreateEnum
CREATE TYPE "BounceMailboxCheckOutcome" AS ENUM ('OK', 'UNREACHABLE', 'SIGN_IN_FAILED', 'FOLDER_NOT_FOUND', 'FAILED');

-- CreateTable
CREATE TABLE "BounceMailboxSettings" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "host" VARCHAR(253),
    "port" INTEGER,
    "tls" "BounceMailboxTls",
    "username" VARCHAR(320),
    "folder" VARCHAR(200),
    "uidValidity" BIGINT,
    "lastSeenUid" BIGINT,
    "lastCheckedAt" TIMESTAMP(3),
    "lastCheckOutcome" "BounceMailboxCheckOutcome",
    "lastBouncesApplied" INTEGER,
    "nonBounceMessagesSeen" INTEGER NOT NULL DEFAULT 0,
    "updatedByMemberId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BounceMailboxSettings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "BounceMailboxSettings_updatedByMemberId_idx" ON "BounceMailboxSettings"("updatedByMemberId");
