/**
 * WHICH PAYMENT A SHARED CREDIT NOTE COUNTS ON (#5466, `INV-PAY-126`,
 * `INV-SSOT`): the one rule both halves of the refunded-total decision apply -
 * the links' decision (`decideLinkedRefundedTotalCents`, a payment's earlier
 * notes) and the inbound recount (`repairRefundedPaymentBusinessState`, the
 * note being synced).
 *
 * A payment counts a note DIRECTLY through its own refund or account-credit
 * row (`COUNTED_NOTE_ROLES`), and an edit's note (one with an active
 * `MODIFICATION_CREDIT_NOTE` link) BY ALLOCATION to the payment's invoice.
 * One note can reach two payments: a direct row on payment A, and an
 * allocation to payment B's invoice. One payment per booking, so A and B are
 * two bookings. The note counts once:
 *
 * - **No payment counts it directly**: every allocation counts, as before.
 * - **An edit's note, raised for one booking** (its `MODIFICATION_CREDIT_NOTE`
 *   anchors, a `BookingModification` or a `Booking`, all on one booking): it
 *   is that booking's refund, so only that booking's payment counts it - by
 *   its own direct row if it has one, else by the allocation to its own
 *   invoice. A direct row or an allocation on any other payment never counts
 *   it: the note's money went back on the booking it was raised for, and no
 *   current writer gives another booking's payment a direct row for an edit's
 *   note (only links from before #4712 and hand edits do). A note whose
 *   booking has no payment counts on none.
 * - **Any other note directly counted** (not an edit's note, or one whose
 *   anchors name two bookings): a direct row outranks an allocation. Every
 *   payment with a counting row counts it, as before; no allocation does.
 *
 * Whether a payment's rows count a note is `countedNoteRowsCents`, the one
 * test both halves read.
 */
import type { Prisma } from "@prisma/client";
import { COUNTED_NOTE_ROLES, countedNoteRowsCount, type CountedNoteRow } from "@/lib/xero-account-credit-note-reading";
import { MODIFICATION_CREDIT_NOTE_ROLE } from "@/lib/xero-booking-credit-note-link-roles";
import { getRefundContributionCentsFromCreditNoteMetadata } from "./amounts";

type Store = Pick<Prisma.TransactionClient, "xeroObjectLink" | "bookingModification" | "payment">;

/**
 * What a payment's own rows for one note count, or null when they count
 * nothing: the rows in `COUNTED_NOTE_ROLES` order (refund row first), counted
 * only while `countedNoteRowsCount` says so (the first row active, no row
 * VOIDED/DELETED), at the first row's amount.
 */
export function countedNoteRowsCents(rows: readonly CountedNoteRow[]): number | null {
  const [first] = rows;
  return first && countedNoteRowsCount(rows) ? getRefundContributionCentsFromCreditNoteMetadata(first.metadata) : null;
}

/**
 * A note's owner as the rule above reads it. `anchorPaymentId`: the payment of
 * the one booking an edit's note was raised for (null when that booking has no
 * payment), or undefined when the note is not an edit's note of one booking.
 * `directPaymentIds`: the payments whose own rows count it.
 */
export type NoteOwner = { anchorPaymentId: string | null | undefined; directPaymentIds: ReadonlySet<string> };

/** Whether this payment counts the note through its own direct row. An absent owner is an unshared note. */
export function countsDirectly(owner: NoteOwner | undefined, paymentId: string): boolean {
  return owner?.anchorPaymentId === undefined || owner.anchorPaymentId === paymentId;
}

/** Whether this payment counts the note through an allocation to its invoice. */
export function countsByAllocation(owner: NoteOwner | undefined, paymentId: string): boolean {
  if (!owner || owner.directPaymentIds.size === 0) return true;
  return owner.anchorPaymentId !== undefined && owner.anchorPaymentId === paymentId && !owner.directPaymentIds.has(paymentId);
}

/**
 * Each note's owner, read on the caller's client: every payment's own rows for
 * it (active or not, so `countedNoteRowsCents` sees a refund row turned off
 * beside an active account-credit row) and its edit anchors. A note with
 * neither is absent (`countsDirectly` and `countsByAllocation` read absent as
 * unshared). Reads only; no lock.
 */
export async function readNoteOwners(creditNoteIds: readonly string[], store: Store): Promise<Map<string, NoteOwner>> {
  const noteIds = [...new Set(creditNoteIds)];
  const owners = new Map<string, NoteOwner>();
  if (noteIds.length === 0) return owners;
  // One statement at a time: a transaction's connection runs one at a time.
  const directRows = await store.xeroObjectLink.findMany({
    where: { localModel: "Payment", xeroObjectType: "CREDIT_NOTE", role: { in: [...COUNTED_NOTE_ROLES] }, xeroObjectId: { in: noteIds } },
    select: { localId: true, xeroObjectId: true, role: true, active: true, metadata: true },
  });
  const anchorLinks = await store.xeroObjectLink.findMany({
    where: { xeroObjectType: "CREDIT_NOTE", role: MODIFICATION_CREDIT_NOTE_ROLE, active: true, xeroObjectId: { in: noteIds } },
    select: { localModel: true, localId: true, xeroObjectId: true },
  });
  const editIds = [...new Set(anchorLinks.filter((link) => link.localModel === "BookingModification").map((link) => link.localId))];
  const edits = editIds.length === 0 ? [] : await store.bookingModification.findMany({ where: { id: { in: editIds } }, select: { id: true, bookingId: true } });
  const bookingOfEdit = new Map(edits.map((edit) => [edit.id, edit.bookingId]));

  const anchorBookingByNote = new Map<string, string | undefined>();
  for (const noteId of noteIds) {
    const bookingIds = new Set<string | undefined>(
      anchorLinks
        .filter((link) => link.xeroObjectId === noteId)
        .map((link) => (link.localModel === "Booking" ? link.localId : link.localModel === "BookingModification" ? bookingOfEdit.get(link.localId) : undefined)),
    );
    const [only, ...more] = bookingIds;
    if (bookingIds.size > 0) anchorBookingByNote.set(noteId, more.length === 0 ? only : undefined);
  }
  const anchorBookingIds = [...new Set([...anchorBookingByNote.values()].filter((id): id is string => id !== undefined))];
  const payments = anchorBookingIds.length === 0 ? [] : await store.payment.findMany({ where: { bookingId: { in: anchorBookingIds } }, select: { id: true, bookingId: true } });
  const paymentOfBooking = new Map(payments.map((payment) => [payment.bookingId, payment.id]));

  for (const noteId of noteIds) {
    const rowsByPayment = new Map<string, CountedNoteRow[]>();
    for (const role of COUNTED_NOTE_ROLES) {
      for (const row of directRows.filter((link) => link.xeroObjectId === noteId && link.role === role)) {
        rowsByPayment.set(row.localId, [...(rowsByPayment.get(row.localId) ?? []), { active: row.active, metadata: row.metadata }]);
      }
    }
    const directPaymentIds = new Set([...rowsByPayment].filter(([, rows]) => countedNoteRowsCents(rows) !== null).map(([paymentId]) => paymentId));
    const anchored = anchorBookingByNote.has(noteId);
    const anchorBookingId = anchorBookingByNote.get(noteId);
    if (directPaymentIds.size === 0 && !anchored) continue;
    owners.set(noteId, {
      anchorPaymentId: anchorBookingId === undefined ? undefined : (paymentOfBooking.get(anchorBookingId) ?? null),
      directPaymentIds,
    });
  }
  return owners;
}
