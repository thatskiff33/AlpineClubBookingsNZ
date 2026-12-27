import type { XeroCashCreditKind } from "@prisma/client";

/** How a sentence for finance names a document's kind; every #5204 message and screen reads it here (`INV-SSOT`). */
export const XERO_CASH_CREDIT_KIND_WORD: Record<XeroCashCreditKind, string> = { OVERPAYMENT: "overpayment", PREPAYMENT: "prepayment" };

/** The same word on its own, as a table names it. */
export const xeroCashCreditKindLabel = (kind: XeroCashCreditKind): string => {
  const word = XERO_CASH_CREDIT_KIND_WORD[kind];
  return word.charAt(0).toUpperCase() + word.slice(1);
};
