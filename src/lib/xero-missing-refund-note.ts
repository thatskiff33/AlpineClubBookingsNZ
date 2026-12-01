import type { REFUND_NOTE_LINK_ROLES } from "@/lib/xero-refund-note-status";

/** The booking sync's missing active refund link, also shown in its confirmation dialog. */
export interface MissingRefundNote {
  creditNoteId: string;
  number: string | null;
  role: (typeof REFUND_NOTE_LINK_ROLES)[number];
  paymentId: string;
  countedCents: number | null;
}
