/**
 * Has an invoice-clearing credit note already been issued (or queued) for this
 * booking's invoice? (#3535)
 *
 * Two shapes answer yes. Before #3535 the internet-banking hold-expiry release
 * raised a payment-anchored refund note, recorded on
 * `payment.xeroRefundCreditNoteId`. Since #3535 it — like the never-captured
 * cancel path and the repair tool's re-queue — raises the booking-anchored
 * `MODIFICATION_CREDIT_NOTE`, which never touches that field; it is known by
 * its active link, or by a clearing operation still in flight or finished.
 * Reading only the payment field silently dropped the "a clearing note was
 * ALREADY issued" warning for every hold released on the new path.
 *
 * Read with the caller's transaction client so the answer is consistent with
 * the lock it holds.
 */
import type { Prisma } from "@prisma/client";
import { MODIFICATION_CREDIT_NOTE_ROLE } from "@/lib/xero-booking-credit-note-link-roles";
import { distinctClearingAllocations } from "@/lib/xero-clearing-allocation-links";
import { asRecord, readNumber } from "@/lib/xero-json";
import { CLEARING_ALLOCATION_LINK_WHERE } from "@/lib/xero-note-allocation-link-roles";
import { XERO_OUTBOX_MODIFICATION_CREDIT_NOTE_TYPE } from "@/lib/xero-operation-outbox-payload";
import { readModificationNoteWording } from "@/lib/xero-refund-method";
import { isRefundCreditNoteLinkCancelledInXero } from "@/lib/xero-refund-note-status";

export async function hasInvoiceClearingNote(
  db: Prisma.TransactionClient,
  payment: { bookingId: string; xeroRefundCreditNoteId: string | null },
): Promise<boolean> {
  if (payment.xeroRefundCreditNoteId) return true;
  const link = await db.xeroObjectLink.findFirst({
    where: {
      localModel: "Booking",
      localId: payment.bookingId,
      xeroObjectType: "CREDIT_NOTE",
      role: "MODIFICATION_CREDIT_NOTE",
      active: true,
    },
    select: { id: true },
  });
  if (link) return true;
  const operation = await db.xeroSyncOperation.findFirst({
    where: {
      localModel: "Booking",
      localId: payment.bookingId,
      entityType: "CREDIT_NOTE",
      operationType: "CREATE",
      // No queueType filter: only the modification-note builder anchors a
      // CREDIT_NOTE create on a Booking, and a retry row written before the
      // builder stamped the column carries none.
      OR: [
        { status: { in: ["PENDING", "RUNNING", "SUCCEEDED", "PARTIAL"] } },
        // #3635 (`INV-INT-025`): a failed note an officer then raised by hand
        // in Xero and resolved - the query-side spelling of `isResolvedInXero`.
        { status: "FAILED", manuallyResolvedAt: { not: null } },
      ],
    },
    select: { id: true },
  });
  return Boolean(operation);
}

/**
 * Real cash arrived for a cancelled booking, so a still-PENDING clearing note
 * (which would say the booking was not paid) is obsolete: retire it in the
 * caller's transaction. Only a pending one - a note already sent is the late
 * payment alert's to call out. The repair tool reads a CANCELLED clearing row
 * as "cash arrived; no note is owed" and does not propose another.
 */
export async function retirePendingClearingNote(
  db: Prisma.TransactionClient,
  bookingId: string,
): Promise<void> {
  await db.xeroSyncOperation.updateMany({
    where: {
      localModel: "Booking",
      localId: bookingId,
      direction: "OUTBOUND",
      entityType: "CREDIT_NOTE",
      operationType: "CREATE",
      status: "PENDING",
      queueType: XERO_OUTBOX_MODIFICATION_CREDIT_NOTE_TYPE,
    },
    data: { status: "CANCELLED" },
  });
}

/** A booking and its payment, as the links of their credit notes name them. */
type ClearedInvoiceCandidate = { bookingId: string; paymentId: string };

/**
 * #5950: the cents of each booking's invoice that the stored records prove were
 * cleared because NOBODY HAD PAID IT. A booking that cannot be proved is absent.
 *
 * Proved only where all of these hold, whatever the amounts suggest:
 * - one credit note is live on the booking and its payment together, and it is
 *   the booking's own clearing note: a second note, or a payment's refund or
 *   account-credit note, may have moved money;
 * - every row that created it says it clears an unpaid invoice
 *   (`clearsUnpaidInvoice`), which the app writes only while no payment is
 *   captured. A note for the unpaid REST of a part-paid booking
 *   (`clearsUnpaidBalance`) and one scoped to a review task are not that;
 * - its allocations to invoices come to the amount it was raised for.
 *
 * A note from before #3535 (on main from 30 Sep 2026) never recorded why it was raised, so
 * it proves nothing here. Reads only, in two statements for any number of
 * bookings, and none for no candidate.
 */
export async function readUnpaidInvoiceClearedCents(
  db: Pick<Prisma.TransactionClient, "xeroObjectLink" | "xeroSyncOperation">,
  candidates: readonly ClearedInvoiceCandidate[],
): Promise<Map<string, number>> {
  const proved = new Map<string, number>();
  if (candidates.length === 0) return proved;
  const bookingIds = candidates.map(({ bookingId }) => bookingId);
  const onBooking = { localModel: "Booking", localId: { in: bookingIds } };
  const links = await db.xeroObjectLink.findMany({
    where: {
      active: true,
      OR: [
        { ...onBooking, xeroObjectType: "CREDIT_NOTE" },
        { localModel: "Payment", localId: { in: candidates.map(({ paymentId }) => paymentId) }, xeroObjectType: "CREDIT_NOTE" },
        { ...onBooking, xeroObjectType: "ALLOCATION", ...CLEARING_ALLOCATION_LINK_WHERE },
      ],
    },
    orderBy: { id: "asc" },
    select: { localModel: true, localId: true, xeroObjectType: true, xeroObjectId: true, role: true, metadata: true, updatedAt: true },
  });
  const operations = await db.xeroSyncOperation.findMany({
    where: { ...onBooking, direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", xeroObjectId: { not: null } },
    orderBy: { id: "asc" },
    select: { localId: true, xeroObjectId: true, requestPayload: true },
  });
  for (const { bookingId, paymentId } of candidates) {
    const own = links.filter((link) => link.localId === (link.localModel === "Payment" ? paymentId : bookingId));
    const notes = own.filter((link) => link.xeroObjectType === "CREDIT_NOTE");
    const [note] = notes;
    if (notes.length !== 1 || note!.localModel !== "Booking" || note!.role !== MODIFICATION_CREDIT_NOTE_ROLE) continue;
    if (isRefundCreditNoteLinkCancelledInXero(note!.metadata)) continue;
    const creditNoteId = note!.xeroObjectId;
    const raised = operations.filter((row) => row.localId === bookingId && row.xeroObjectId === creditNoteId).map((row) => unpaidClearingCents(row.requestPayload));
    const [raisedCents] = raised;
    if (!raisedCents || raised.some((cents) => cents !== raisedCents)) continue;
    const allocations = distinctClearingAllocations(own.filter((link) => link.xeroObjectType === "ALLOCATION"), { creditNoteId, requireAmount: true });
    if (allocations.reduce((sum, { amountCents }) => sum + (amountCents ?? 0), 0) === raisedCents) proved.set(bookingId, raisedCents);
  }
  return proved;
}

/** What a note's own row says it was raised to clear, or null where it does not say nobody had paid. */
function unpaidClearingCents(requestPayload: unknown): number | null {
  const payload = asRecord(requestPayload);
  const wording = readModificationNoteWording(payload);
  if (!wording.clearsUnpaidInvoice || wording.clearsUnpaidBalance || payload?.reviewTaskId != null) return null;
  return readNumber(payload?.refundAmountCents);
}
