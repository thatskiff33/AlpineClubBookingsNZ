-- ALP-814 (#4620, INV-AUTH-012): whether the browser sign-in that approved an
-- AI app connection answered a required officer's challenge (an app, passkey
-- or recovery code, never an emailed code). Expand only: one column with a
-- constant default and no backfill, so every existing connection reads false
-- and a required officer connects again. The deployed code never names it.

-- AlterTable
ALTER TABLE "McpGrant" ADD COLUMN     "officerChallengeAnswered" BOOLEAN NOT NULL DEFAULT false;
