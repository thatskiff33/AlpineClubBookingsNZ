BEGIN;

-- ALP-1462 (INV-MONEY-063): the member's other live Xero invoices for the season that
-- the membership check saw and did not count as their subscription, so the billing
-- preview can point them out before an officer confirms.
--
-- EXPAND ONLY. One nullable column with no default (catalogue-only, no table rewrite).
-- No DML and no backfill: NULL reads as "not looked at yet", and the next membership
-- check of the member fills it. The draining release never names the column.
ALTER TABLE "MemberSubscription"
  ADD COLUMN "uncountedXeroInvoices" JSONB;

COMMIT;
