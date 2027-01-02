BEGIN;

-- ALP-1394 (INV-MONEY-063): one row per member's joining fee, so a payment, a
-- void and a later invoice have something to lock and a merge something to move.
--
-- EXPAND ONLY. One new enum and one new, empty table. No DML and no backfill: a
-- fee an earlier release charged gets its row from its journal event when the app
-- next meets it. The draining release never names the table.
CREATE TYPE "MemberJoiningFeeChargeSource" AS ENUM ('APPROVAL', 'LATER_INVOICE', 'LEDGER', 'HISTORY');

CREATE TABLE "MemberJoiningFeeCharge" (
    "id" TEXT NOT NULL,
    "memberId" TEXT NOT NULL,
    "chargedCents" INTEGER,
    "source" "MemberJoiningFeeChargeSource" NOT NULL,
    "chargedAt" TIMESTAMP(3) NOT NULL,
    "createdByMemberId" TEXT,
    "xeroInvoiceId" TEXT,
    "invoiceReadAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MemberJoiningFeeCharge_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "JoiningFeeCharge_amount_positive" CHECK ("chargedCents" > 0),
    CONSTRAINT "JoiningFeeCharge_exempt_has_no_invoice" CHECK ("chargedCents" IS NOT NULL OR "xeroInvoiceId" IS NULL)
);

CREATE UNIQUE INDEX "MemberJoiningFeeCharge_xeroInvoiceId_key" ON "MemberJoiningFeeCharge"("xeroInvoiceId");
CREATE INDEX "MemberJoiningFeeCharge_memberId_idx" ON "MemberJoiningFeeCharge"("memberId");
CREATE INDEX "MemberJoiningFeeCharge_createdByMemberId_idx" ON "MemberJoiningFeeCharge"("createdByMemberId");

ALTER TABLE "MemberJoiningFeeCharge" ADD CONSTRAINT "MemberJoiningFeeCharge_memberId_fkey" FOREIGN KEY ("memberId") REFERENCES "Member"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MemberJoiningFeeCharge" ADD CONSTRAINT "MemberJoiningFeeCharge_createdByMemberId_fkey" FOREIGN KEY ("createdByMemberId") REFERENCES "Member"("id") ON DELETE SET NULL ON UPDATE CASCADE;

COMMIT;
