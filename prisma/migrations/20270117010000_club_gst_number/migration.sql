-- #5291: the club's GST number, for the "Tax invoice" the app makes while Xero
-- is off. One new, empty table. No row, or a NULL number, means not set.
--
-- One transaction, so a failure leaves nothing half made.
BEGIN;

CREATE TABLE "ClubGstNumberSettings" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "gstNumber" TEXT,
    "updatedByMemberId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ClubGstNumberSettings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ClubGstNumberSettings_updatedByMemberId_idx" ON "ClubGstNumberSettings"("updatedByMemberId");

COMMIT;
