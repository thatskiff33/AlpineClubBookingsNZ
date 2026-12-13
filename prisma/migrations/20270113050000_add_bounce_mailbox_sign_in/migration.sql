-- #5518: how the app signs in to the bounce mailbox: the club's own password
-- (#5517), or Google or Microsoft OAuth through the club's own app
-- (INV-INT-048).
--
-- Blue/green EXPAND migration (see docs/BLUE_GREEN_MIGRATION_SAFETY.tsv): one
-- new enum and three new columns on BounceMailboxSettings, the first NOT NULL
-- with a constant default, so every existing row reads PASSWORD, which is
-- what it is. Nothing is dropped, renamed or backfilled. The OAuth client
-- secret and refresh token live in the existing IntegrationCredential table
-- (provider "bounce-mailbox"), which this migration does not touch.

-- CreateEnum
CREATE TYPE "BounceMailboxSignIn" AS ENUM ('PASSWORD', 'GOOGLE', 'MICROSOFT');

-- AlterTable
ALTER TABLE "BounceMailboxSettings" ADD COLUMN     "oauthClientId" VARCHAR(255),
ADD COLUMN     "oauthTenant" VARCHAR(100),
ADD COLUMN     "signIn" "BounceMailboxSignIn" NOT NULL DEFAULT 'PASSWORD';
