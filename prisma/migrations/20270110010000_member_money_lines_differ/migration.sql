-- #5479 (Ledger M13): one more export manifest conflict reason. A combined
-- group invoice whose lines Xero returns in another order, or with another
-- description, quantity or unit amount, while every cents total agrees, is
-- recorded as LINES_DIFFER rather than as a stay or fee cents conflict.
--
-- Purely additive: one enum value, catalog-only, no table lock, no DML. Nothing
-- in this migration uses the value, so PostgreSQL's refusal to use a label in
-- the transaction that added it does not arise. PostgreSQL cannot drop an enum
-- value; the reverse is to leave it unused.
ALTER TYPE "MemberMoneyExportConflictReason" ADD VALUE IF NOT EXISTS 'LINES_DIFFER';
