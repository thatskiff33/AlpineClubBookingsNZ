-- #5535 (INV-PAY-176): one live answer per Stripe refund made outside the app.
-- Old code never names this table. The partial unique index is one live row
-- per Stripe refund; Prisma cannot express it, so it is also in
-- prisma/partial-unique-indexes.tsv.
-- Financial history (INV-MONEY-043): the payment and the charge are RESTRICT,
-- as PaymentRefund's are, so neither is deleted while an answer names it. The
-- debt it names is CASCADE: a deleted debt has nothing left to answer. The
-- member who answered is kept (SET NULL) when that member is removed.
-- `answered` false is an open question and names no debt (CHECK).
CREATE TYPE "CardRefundDashboardAnswerSource" AS ENUM ('automatic', 'officer', 'undo');

CREATE TABLE "CardRefundDashboardAnswer" (
    "id" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "paymentTransactionId" TEXT NOT NULL,
    "stripeRefundId" TEXT NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "paymentRecoveryOperationId" TEXT,
    "sliceIndex" INTEGER,
    "answered" BOOLEAN NOT NULL DEFAULT false,
    "source" "CardRefundDashboardAnswerSource" NOT NULL,
    "answeredByMemberId" TEXT,
    "undoneAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CardRefundDashboardAnswer_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "CardRefundDashboardAnswer_question_names_no_debt" CHECK ("answered" OR ("paymentRecoveryOperationId" IS NULL AND "sliceIndex" IS NULL))
);

CREATE INDEX "CardRefundDashboardAnswer_paymentId_idx" ON "CardRefundDashboardAnswer"("paymentId");

CREATE INDEX "CardRefundDashboardAnswer_paymentTransactionId_idx" ON "CardRefundDashboardAnswer"("paymentTransactionId");

CREATE INDEX "CardRefundDashboardAnswer_paymentRecoveryOperationId_idx" ON "CardRefundDashboardAnswer"("paymentRecoveryOperationId");

CREATE INDEX "CardRefundDashboardAnswer_answeredByMemberId_idx" ON "CardRefundDashboardAnswer"("answeredByMemberId");

CREATE UNIQUE INDEX "CardRefundDashboardAnswer_live_refund" ON "CardRefundDashboardAnswer" ("stripeRefundId") WHERE "undoneAt" IS NULL;

ALTER TABLE "CardRefundDashboardAnswer" ADD CONSTRAINT "CardRefundDashboardAnswer_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE "CardRefundDashboardAnswer" ADD CONSTRAINT "CardRefundDashboardAnswer_paymentTransactionId_fkey" FOREIGN KEY ("paymentTransactionId") REFERENCES "PaymentTransaction"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE "CardRefundDashboardAnswer" ADD CONSTRAINT "CardRefundDashboardAnswer_paymentRecoveryOperationId_fkey" FOREIGN KEY ("paymentRecoveryOperationId") REFERENCES "PaymentRecoveryOperation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "CardRefundDashboardAnswer" ADD CONSTRAINT "CardRefundDashboardAnswer_answeredByMemberId_fkey" FOREIGN KEY ("answeredByMemberId") REFERENCES "Member"("id") ON DELETE SET NULL ON UPDATE CASCADE;
