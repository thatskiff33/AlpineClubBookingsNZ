-- ALP-757 (GitHub #5291, PR 1): a GST-registered tax period records how often
-- the club files its GST returns and on which accounting basis. Two enums and
-- two nullable columns on ClubTaxSettings with no default, and one CHECK: an
-- unregistered period records neither. Expand only: every existing row reads
-- NULL ("not recorded"), which the CHECK allows, so it validates without a
-- backfill. No DML. The deployed code selects named columns only and never
-- names these, and its inserts leave them NULL.

-- CreateEnum
CREATE TYPE "GstReturnFrequency" AS ENUM ('MONTHLY', 'TWO_MONTHLY', 'SIX_MONTHLY');

-- CreateEnum
CREATE TYPE "GstAccountingBasis" AS ENUM ('PAYMENTS', 'INVOICE', 'HYBRID');

-- AlterTable
ALTER TABLE "ClubTaxSettings" ADD COLUMN     "accountingBasis" "GstAccountingBasis",
ADD COLUMN     "returnFrequency" "GstReturnFrequency";

-- An unregistered period files no GST returns, so it records neither.
ALTER TABLE "ClubTaxSettings" ADD CONSTRAINT "club_tax_return_record"
  CHECK ("gstRegistered" OR ("returnFrequency" IS NULL AND "accountingBasis" IS NULL));
