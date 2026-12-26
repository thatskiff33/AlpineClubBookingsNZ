-- #5682 (INV-PAY-186): a finance officer's mark that the overlap between a
-- member's own-money grant and a Xero overpayment or prepayment was settled in
-- Xero, on the two-person credit adjustment request. Expand only: nullable
-- columns with no default and no backfill, three indexes, three foreign keys
-- and two CHECKs that hold at once (every existing row holds NULL in each new
-- column). The previous colour never selects or writes these columns.
--
-- Member is locked first, while this migration holds nothing, so a member merge
-- in progress (which writes Member, then these requests) is simply waited for.
BEGIN;

LOCK TABLE "Member" IN SHARE ROW EXCLUSIVE MODE;

-- AlterTable
ALTER TABLE "AdminCreditAdjustmentRequest" ADD COLUMN "overlapGrantRequestId" TEXT,
ADD COLUMN "overlapXeroCashCreditId" TEXT,
ADD COLUMN "overlapWithdrawnAt" TIMESTAMP(3),
ADD COLUMN "overlapWithdrawnById" TEXT,
ADD COLUMN "overlapWithdrawnReason" TEXT;

-- CreateIndex
CREATE INDEX "AdminCreditAdjustmentRequest_overlapGrantRequestId_idx" ON "AdminCreditAdjustmentRequest"("overlapGrantRequestId");

-- CreateIndex
CREATE INDEX "AdminCreditAdjustmentRequest_overlapXeroCashCreditId_idx" ON "AdminCreditAdjustmentRequest"("overlapXeroCashCreditId");

-- CreateIndex
CREATE INDEX "AdminCreditAdjustmentRequest_overlapWithdrawnById_idx" ON "AdminCreditAdjustmentRequest"("overlapWithdrawnById");

-- AddForeignKey
ALTER TABLE "AdminCreditAdjustmentRequest" ADD CONSTRAINT "AdminCreditAdjustmentRequest_overlapGrantRequestId_fkey" FOREIGN KEY ("overlapGrantRequestId") REFERENCES "AdminCreditAdjustmentRequest"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "AdminCreditAdjustmentRequest" ADD CONSTRAINT "AdminCreditAdjustmentRequest_overlapXeroCashCreditId_fkey" FOREIGN KEY ("overlapXeroCashCreditId") REFERENCES "XeroCashCredit"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "AdminCreditAdjustmentRequest" ADD CONSTRAINT "AdminCreditAdjustmentRequest_overlapWithdrawnById_fkey" FOREIGN KEY ("overlapWithdrawnById") REFERENCES "Member"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- A mark names both the grant and the document, and no source of credit. The
-- previous colour refuses to approve a positive request that names no source,
-- so it never turns a mark into credit. The amount's sign is left open on
-- purpose: this release stores only positive marks and refuses to store or
-- approve a negative request that names a grant, and the next (#5682, a
-- deduction that names its grant) needs no migration to store one.
ALTER TABLE "AdminCreditAdjustmentRequest" ADD CONSTRAINT "admin_credit_request_overlap_names"
  CHECK (("overlapGrantRequestId" IS NULL) = ("overlapXeroCashCreditId" IS NULL)
    AND ("overlapGrantRequestId" IS NULL
      OR ("grantAccount" IS NULL AND "xeroCashCreditId" IS NULL AND "ownMoneyReceiptAccount" IS NULL)));

-- Only an approved mark is withdrawn, always with a reason. Who withdrew it may
-- be null later: their account can be deleted.
ALTER TABLE "AdminCreditAdjustmentRequest" ADD CONSTRAINT "admin_credit_request_overlap_withdrawal"
  CHECK (("overlapWithdrawnAt" IS NULL) = ("overlapWithdrawnReason" IS NULL)
    AND ("overlapWithdrawnById" IS NULL OR "overlapWithdrawnAt" IS NOT NULL)
    AND ("overlapWithdrawnAt" IS NULL OR ("overlapGrantRequestId" IS NOT NULL AND "status" = 'APPROVED')));

COMMIT;
