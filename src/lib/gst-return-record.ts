import type { GstAccountingBasis, GstReturnFrequency } from "@prisma/client";

/**
 * The words for a GST-registered tax period's return record (ALP-757): how
 * often the club files GST returns and on which accounting basis. The keys are
 * the schema's enums, so a value added there fails to compile here until it has
 * a label. A record only: nothing computes tax from either.
 */
export const GST_RETURN_FREQUENCY_LABELS: Readonly<Record<GstReturnFrequency, string>> = {
  MONTHLY: "Monthly",
  TWO_MONTHLY: "Two-monthly",
  SIX_MONTHLY: "Six-monthly",
};

export const GST_ACCOUNTING_BASIS_LABELS: Readonly<Record<GstAccountingBasis, string>> = {
  PAYMENTS: "Payments basis",
  INVOICE: "Invoice basis",
  HYBRID: "Hybrid basis",
};
