import type { XeroCashCreditQueueRow } from "@/lib/xero-cash-credits";

export const KIND_LABEL: Record<XeroCashCreditQueueRow["kind"], string> = { OVERPAYMENT: "Overpayment", PREPAYMENT: "Prepayment" };

/** The document's kind inside a sentence. */
export const kindWord = (row: Pick<XeroCashCreditQueueRow, "kind">) => KIND_LABEL[row.kind].toLowerCase();
