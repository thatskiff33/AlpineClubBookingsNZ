-- #5682 (INV-PAY-186): a finance officer's mark that the overlap between a
-- member's own-money grant and a Xero overpayment or prepayment was settled in
-- Xero, on the two-person credit adjustment request. Expand only: nullable
-- columns with no default and no backfill, three indexes, two foreign keys
-- and two CHECKs that hold at once (every existing row holds NULL in each new
-- column). The previous colour never selects or writes these columns.
--
-- XeroCashCredit is locked first, while this migration holds nothing: the
-- withdrawal of an own-money receipt writes it and then inserts a credit, whose
-- foreign key opens the requests table even for a null approvalRequestId, and a
-- snapshot refresh can hold it for some time. Either is simply waited for, with
-- the requests still readable. Taking the requests first deadlocked with the
-- withdrawal on a scratch PostgreSQL 17. Reads of XeroCashCredit are never
-- blocked. New writes to it queue behind both waits and this DDL: for up to two
-- lock timeouts, plus the DDL.
--
-- Adding columns then needs the whole requests table, so this waits for every
-- transaction that has read or written a request. None of those goes on to write
-- XeroCashCredit. The key to Member is the next migration's: a member merge or
-- hard delete reads these requests before it writes Member, and one migration
-- that held Member while it waited here could deadlock with it.
BEGIN;

LOCK TABLE "XeroCashCredit" IN SHARE ROW EXCLUSIVE MODE;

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
