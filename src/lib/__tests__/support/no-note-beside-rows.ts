/**
 * The `vi.mock("@/lib/xero-inbound/note-only-beside-rows")` body for a mocked
 * suite about something else: no credit note stands beside the payment's rows
 * (ALP-1230, `INV-PAY-194`). `note-only-beside-rows.test.ts` proves the reading.
 */
import type { NoteOnlyBesideRows } from "@/lib/xero-inbound/note-only-beside-rows";

const NO_NOTE: NoteOnlyBesideRows = { rowsCents: 0, provedCents: 0, unclear: [], unclearCents: 0, heldCents: 0, refundRaisedAt: null };

export const noNoteBesideRows = () => ({ readNoteOnlyBesideRows: async () => NO_NOTE });
