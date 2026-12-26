/**
 * A document this run made in Xero but did not record, already traced
 * (`INV-INT-029`): a refund credit note (#4656), or a failed card refund's
 * reversal invoice (ALP-1102, `INV-INT-054`).
 */
import { RefundNoteNotRecordedError, refundNoteRecordedElsewhere } from "@/lib/xero-refund-note-record";
import { ReversalInvoiceNotRecordedError } from "@/lib/xero-reversal-invoice-record";

/** What the queue logs of it: at info where the document is on record after all. Null for any other error. */
export function createdDocumentNotRecorded(error: unknown): { level: "info" | "warn"; outcome: string; message: string } | null {
  let onRecord: boolean;
  if (error instanceof RefundNoteNotRecordedError) onRecord = refundNoteRecordedElsewhere(error.outcome);
  else if (error instanceof ReversalInvoiceNotRecordedError) onRecord = error.outcome === "same-invoice";
  else return null;
  return { level: onRecord ? "info" : "warn", outcome: error.outcome, message: error.message };
}
