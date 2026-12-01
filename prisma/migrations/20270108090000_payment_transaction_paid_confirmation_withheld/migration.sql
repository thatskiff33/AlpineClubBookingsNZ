-- #5470: an officer's "do not notify" choice, on the saved-card charge attempt
-- row it applies to, so whichever settle marks the booking paid (the officer's
-- route or the Stripe webhook) records no owed confirmation. Expand only: one
-- NOT NULL boolean column with a constant default, so every existing row reads
-- false (no choice to withhold) and the deployed code, which never names it,
-- is unaffected. No DML, no enum changes.

-- AlterTable
ALTER TABLE "PaymentTransaction" ADD COLUMN "paidConfirmationWithheld" BOOLEAN NOT NULL DEFAULT false;
