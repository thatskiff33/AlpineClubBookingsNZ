-- ALP-1054 (INV-PAY-178): expand only. One index so the card plan's hold-back
-- can read a charge's open refund reservations by paymentTransactionId under
-- lock(1) without scanning the whole reservation table. No DML.
CREATE INDEX IF NOT EXISTS "MemberMoneyRefundReservation_paymentTransactionId_idx" ON "MemberMoneyRefundReservation"("paymentTransactionId");
