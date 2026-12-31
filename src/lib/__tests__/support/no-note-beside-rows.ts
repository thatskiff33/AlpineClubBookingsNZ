/**
 * The `vi.mock("@/lib/xero-inbound/note-only-beside-rows")` body for a mocked
 * suite about something else: no credit note stands beside the payment's rows
 * (ALP-1230, `INV-PAY-195`). `note-only-beside-rows.test.ts` proves the reading.
 */
import { vi } from "vitest";
import type { NoteOnlyBesideRows } from "@/lib/xero-inbound/note-only-beside-rows";

const NO_NOTE: NoteOnlyBesideRows = { rowsCents: 0, provedCents: 0, failedCardNoteCents: 0, unclear: [], unclearCents: 0, heldCents: 0, refundRaisedAt: null };

export const noNoteBesideRows = () => ({ readNoteOnlyBesideRows: async () => NO_NOTE });

/** The same for `vi.mock("@/lib/xero-inbound/uncounted-note-refunds")`: the stored total holds everything the notes show (`uncounted-note-refunds.test.ts` proves the reading). */
export const noUncountedNoteRefunds = () => ({ readUncountedNoteRefundCents: async () => 0, readUncountedNoteRefunds: async () => ({ cents: 0, storedCents: 0, rowsCents: 0 }), countNotesOfDismissedHandBack: async () => undefined, setNotesAgainstReopenedHandBack: vi.fn(async () => false) });

/** For `vi.mock("@/lib/xero-inbound/unproved-note-refund")`: nothing is held or has to be checked, and the rest of the module is real. */
export const nothingHeldForCheck = (actual: unknown) => ({ ...(actual as object), readHeldBankRefund: async () => null });
