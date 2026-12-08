-- Stripe fee GST treatment (#4520, follow-up to #5777).
-- INPUT_GST is added and not used here: PostgreSQL refuses an enum value
-- added and then used in the same transaction.

CREATE TYPE "StripeFeeTaxTreatment" AS ENUM ('STRIPE_FEES', 'INPUT_GST');

ALTER TABLE "StripeProviderPostingSettings" ADD COLUMN "feeTaxTreatment" "StripeFeeTaxTreatment" NOT NULL DEFAULT 'STRIPE_FEES';

ALTER TYPE "MemberMoneyAccount" ADD VALUE 'INPUT_GST';
