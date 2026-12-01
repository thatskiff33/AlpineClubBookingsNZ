-- #5610: record the time step of the last authenticator-app code accepted for
-- each member, so an authenticator code is accepted once (RFC 6238, section
-- 5.2), as email codes and recovery codes already are.
--
-- Blue/green EXPAND migration (see docs/BLUE_GREEN_MIGRATION_SAFETY.tsv): adds
-- one nullable column to Member. Nothing is dropped, renamed, retyped,
-- backfilled or indexed.

-- AlterTable: nullable, no default, so PostgreSQL records catalog metadata only
-- and rewrites no heap. Every existing row reads NULL, meaning no step recorded
-- yet; the next accepted code sets it. The previous release's Prisma client
-- names its columns explicitly, so it neither reads nor writes this one.
-- IF NOT EXISTS so a re-run after a column added out of band is not failed.
ALTER TABLE "Member" ADD COLUMN IF NOT EXISTS "totpLastAcceptedStep" INTEGER;
