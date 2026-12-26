-- ALP-1136 (INV-PAY-186): which Xero payments and which receipt a late bank transfer's
-- refund task was raised for, and what that receipt held when an officer closed the task
-- because the money never arrived. Expand only: three nullable columns with no default and
-- no backfill. Every existing row reads NULL, which means "not recorded". The deployed code
-- never names them.

-- AlterTable
ALTER TABLE "ManualRefundTask" ADD COLUMN     "lateCashReceiptId" TEXT,
ADD COLUMN     "lateCashXeroPaymentIds" TEXT[],
ADD COLUMN     "neverArrivedReceiptCents" INTEGER;
