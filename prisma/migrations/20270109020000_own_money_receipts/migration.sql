-- #5527: a member's own money given as account credit is recorded in Xero as a
-- receive overpayment the app creates, instead of a credit note. Expand only:
-- one enum, nullable columns with no default and no backfill, two unique
-- indexes, one foreign key and two CHECKs that hold at once (every existing
-- row holds NULL in each new column). The previous colour never selects or
-- writes these columns.

-- CreateEnum
CREATE TYPE "OwnMoneyReceiptAccount" AS ENUM ('MEMBER_RECEIPTS_BANK', 'STRIPE_BANK');

-- AlterTable
ALTER TABLE "AdminCreditAdjustmentRequest" ADD COLUMN "ownMoneyReceiptAccount" "OwnMoneyReceiptAccount";
ALTER TABLE "AdminCreditAdjustmentRequest" ADD COLUMN "ownMoneyGrantConfirmation" JSONB;

-- AlterTable
ALTER TABLE "XeroCashCredit" ADD COLUMN "appReceiptMemberCreditId" TEXT,
ADD COLUMN "xeroBankTransactionId" TEXT,
ADD COLUMN "bankReconciled" BOOLEAN,
ADD COLUMN "bankReconciliationCheckedAt" TIMESTAMP(3),
ADD COLUMN "bankTransactionDeletedAt" TIMESTAMP(3);

-- CreateIndex
CREATE UNIQUE INDEX "XeroCashCredit_appReceiptMemberCreditId_key" ON "XeroCashCredit"("appReceiptMemberCreditId");

-- CreateIndex
CREATE UNIQUE INDEX "XeroCashCredit_xeroBankTransactionId_key" ON "XeroCashCredit"("xeroBankTransactionId");

-- AddForeignKey
ALTER TABLE "XeroCashCredit" ADD CONSTRAINT "XeroCashCredit_appReceiptMemberCreditId_fkey" FOREIGN KEY ("appReceiptMemberCreditId") REFERENCES "MemberCredit"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- A receipt request is a positive grant that names no credit-note account and
-- no Xero document to convert. The previous colour refuses to approve a
-- positive request with neither, so it never raises a credit note for one.
ALTER TABLE "AdminCreditAdjustmentRequest" ADD CONSTRAINT "admin_credit_request_own_money_receipt"
  CHECK ("ownMoneyReceiptAccount" IS NULL OR ("amountCents" > 0 AND "grantAccount" IS NULL AND "xeroCashCreditId" IS NULL));

-- The lot and its bank transaction are recorded together, on an overpayment.
ALTER TABLE "XeroCashCredit" ADD CONSTRAINT "xero_cash_credit_app_receipt_identity"
  CHECK (("appReceiptMemberCreditId" IS NULL) = ("xeroBankTransactionId" IS NULL)
    AND ("appReceiptMemberCreditId" IS NULL OR "kind" = 'OVERPAYMENT'));
