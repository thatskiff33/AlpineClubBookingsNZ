import type { XeroCashCreditKind } from "@prisma/client";
import type { ClubFormat } from "@/lib/club-format";
import { formatStayDateOrNull } from "@/lib/club-time";
import { formatCents } from "@/lib/utils";

/** How a sentence for finance names a document's kind; every #5204 message and screen reads it here (`INV-SSOT`). */
export const XERO_CASH_CREDIT_KIND_WORD: Record<XeroCashCreditKind, string> = { OVERPAYMENT: "overpayment", PREPAYMENT: "prepayment" };

/** The same word on its own, as a table names it. */
export const xeroCashCreditKindLabel = (kind: XeroCashCreditKind): string => {
  const word = XERO_CASH_CREDIT_KIND_WORD[kind];
  return word.charAt(0).toUpperCase() + word.slice(1);
};

/** Which document it is, for an officer choosing between several: "overpayment of $300.00 dated 1 June 2026". */
export const xeroCashCreditDocumentText = (document: { kind: XeroCashCreditKind; documentDate: string | null; totalCents: number }, format: ClubFormat): string => {
  const date = formatStayDateOrNull(document.documentDate, format);
  return `${XERO_CASH_CREDIT_KIND_WORD[document.kind]} of ${formatCents(document.totalCents, format)}${date ? ` dated ${date}` : ""}`;
};
