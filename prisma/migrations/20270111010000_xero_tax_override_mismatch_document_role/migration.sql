-- #5473: the journal's GST is now sent on supplementary invoices and edit
-- credit notes too, behind the same safeguard as the primary invoice (#5208).
-- A mismatch row names which document it was found on. Expand only: one
-- nullable column, no default, no DML, no index. The deployed release never
-- names the column; a new-colour server reads NULL as the primary invoice.

-- AlterTable
ALTER TABLE "XeroTaxOverrideMismatch" ADD COLUMN "documentRole" "MemberMoneyExportDocumentRole";
