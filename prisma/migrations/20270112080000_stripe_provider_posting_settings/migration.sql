-- #4520: the Stripe fee and payout postings stay off until turned on.
-- No row means off. payoutsFrom is frozen the first time they are turned on.
CREATE TABLE "StripeProviderPostingSettings" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "payoutsFrom" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StripeProviderPostingSettings_pkey" PRIMARY KEY ("id")
);
