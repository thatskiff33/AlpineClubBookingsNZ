BEGIN;

-- Ledger M7 (#4519; INV-INT-040, owner decision 31 Dec 2026): a membership charge
-- confirmed while the Xero module is off is billed in the app only. The flag keeps
-- every invoice sender away from it for good, including after Xero is switched on.
--
-- EXPAND ONLY. One column with a constant default (no table rewrite) and one CHECK
-- every existing row passes, because each is false. No DML and no backfill. The
-- draining release never names the column, and the charges it writes default to false.
ALTER TABLE "MembershipSubscriptionCharge"
  ADD COLUMN "appOnly" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "MembershipSubscriptionCharge"
  ADD CONSTRAINT "MembershipCharge_app_only_has_no_invoice"
  CHECK (NOT "appOnly" OR "xeroInvoiceId" IS NULL);

COMMIT;
