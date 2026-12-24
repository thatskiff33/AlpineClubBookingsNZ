/**
 * THE REFUNDED TOTAL A RECOUNT OF THE ROWS KEEPS (ALP-1068, `INV-PAY-126`):
 * an invoice correction counted on a bank transfer kept at the stored figure is
 * on no `PaymentTransaction` row, so the sum of the rows alone
 * (`reconcilePaymentAggregates`) dropped it. For a bank transfer that is paid,
 * the total is the rows' refunds plus the corrections its links count, decided
 * by the two steps every writer from Xero takes (`decideLinkedRefundedTotalCents`,
 * `decideXeroRefundedColumns`), so the total never depends on which writer ran
 * last. This file adds no rule of its own but what it hands them as the stored
 * total.
 *
 * Reads only, on the caller's transaction, which holds the `Payment` row: a
 * note's writer takes that row too, so whichever commits second decides on what
 * the first left. No lock and no provider call. The floor's alert is dropped (a
 * refund just recorded often has no note in Xero yet) and no officer marker is
 * written: the note's own sync does both.
 */
import { BookingStatus, type PaymentSource, type PaymentStatus, type Prisma } from "@prisma/client";
import { z } from "zod";
import { decodeRawRows } from "@/lib/raw-sql-rows";
import { MODIFICATION_CREDIT_NOTE_ROLE } from "@/lib/xero-booking-credit-note-link-roles";
import { NOTE_ALLOCATION_ROLE, ROLELESS_ALLOCATION_ROLE } from "@/lib/xero-note-allocation-link-roles";
import { decideLinkedRefundedTotalCents } from "./linked-refunded-total";
import { decideXeroRefundedColumns } from "./xero-refunded-columns";

/** The payment as the recount leaves it. */
type RecountedPayment = {
  id: string;
  bookingId: string;
  source: PaymentSource;
  status: PaymentStatus;
  amountCents: number;
  xeroInvoiceId: string | null;
};

/**
 * Whether the rows already carry a counted correction, by booking status. Only
 * a cancel puts it there: before it refunds, the paid cancel and the group
 * cancel's child refund fold what is only on `Payment.refundedAmountCents` onto
 * the rows (`foldMirrorRefundIntoLedger`), and both leave the booking
 * CANCELLED, from which nothing returns. Adding the correction beside the rows
 * there would count it twice. A cancel with nothing to refund folds nothing; the
 * links' own figure, which the total never goes below, still counts it there.
 *
 * Nothing else calls that fold, so in every other status, however the booking
 * got there, the correction is still beside the rows:
 * - COMPLETED, an ending: the nightly job moves a PAID stay here and touches no
 *   money. A later cancel, void or ask still has the correction to count.
 * - BUMPED, an ending: written on a PENDING hold that lost its beds, by a
 *   writer that refunds nothing.
 * - PAID, CONFIRMED, PAYMENT_PENDING: live, before or after an edit re-prices it.
 * - AWAITING_REVIEW, PENDING, DRAFT, WAITLISTED, WAITLIST_OFFERED: not settled
 *   yet, so rarely paid; one that is still has only its rows and its links.
 *
 * A total `Record`, so a new status does not compile until it is decided here.
 */
export const ROWS_CARRY_THE_CORRECTION: Readonly<Record<BookingStatus, boolean>> = {
  [BookingStatus.DRAFT]: false,
  [BookingStatus.PENDING]: false,
  [BookingStatus.PAYMENT_PENDING]: false,
  [BookingStatus.CONFIRMED]: false,
  [BookingStatus.PAID]: false,
  [BookingStatus.BUMPED]: false,
  [BookingStatus.CANCELLED]: true,
  [BookingStatus.COMPLETED]: false,
  [BookingStatus.WAITLISTED]: false,
  [BookingStatus.WAITLIST_OFFERED]: false,
  [BookingStatus.AWAITING_REVIEW]: false,
};

const NOTE_LINK_ROW = z.object({ linked: z.boolean() });

/**
 * The one cheap read before the decision's 20 to 30: false proves no live link
 * could make this payment count a correction, which is most bank transfers.
 * A correction reaches a payment only through an edit's note on its own booking
 * (on the booking or any of its edits), or an allocation on the payment or on
 * its invoice: its own, or while none is stamped one it is linked to
 * (`decisionInvoiceIdsOf`). Wider than the decision on purpose, so a true only
 * means "decide". Raw because one statement has to join links to edits and
 * `XeroObjectLink` has no relation to either.
 */
async function hasLiveNoteLink(store: Prisma.TransactionClient, payment: RecountedPayment): Promise<boolean> {
  const returned = await store.$queryRaw`
    SELECT EXISTS (
      SELECT 1 FROM "XeroObjectLink" AS note
      WHERE note."active" AND note."xeroObjectType" = 'CREDIT_NOTE' AND note."role" = ${MODIFICATION_CREDIT_NOTE_ROLE}
        AND ((note."localModel" = 'Booking' AND note."localId" = ${payment.bookingId})
          OR (note."localModel" = 'BookingModification'
            AND note."localId" IN (SELECT edit."id" FROM "BookingModification" AS edit WHERE edit."bookingId" = ${payment.bookingId})))
    ) OR EXISTS (
      SELECT 1 FROM "XeroObjectLink" AS allocation
      WHERE allocation."active" AND allocation."xeroObjectType" = 'ALLOCATION' AND allocation."role" IN (${NOTE_ALLOCATION_ROLE}, ${ROLELESS_ALLOCATION_ROLE})
        AND ((allocation."localModel" = 'Payment' AND allocation."localId" = ${payment.id})
          OR allocation."metadata"->>'invoiceId' = ${payment.xeroInvoiceId}
          OR allocation."metadata"->>'invoiceId' IN (
            SELECT invoice."xeroObjectId" FROM "XeroObjectLink" AS invoice
            WHERE invoice."active" AND invoice."xeroObjectType" = 'INVOICE' AND invoice."localModel" = 'Payment' AND invoice."localId" = ${payment.id}))
    ) AS "linked"`;
  return decodeRawRows(returned, NOTE_LINK_ROW, "recount's live note link").some((row) => row.linked);
}

/**
 * A paid bank transfer's refunded total, from the refunds its rows carry and
 * the corrections its links count (`correctionCents`), and whether its booking's
 * status means the rows carry those too. The recount stores the total; the
 * refunded-total audit reports a stored total below it.
 */
export async function readRecountedRefundedTotal(
  store: Prisma.TransactionClient,
  payment: RecountedPayment,
  rowsRefundedCents: number,
): Promise<{ refundedAmountCents: number; correctionCents: number; rowsCarryTheCorrection: boolean }> {
  if (!(await hasLiveNoteLink(store, payment))) {
    return { refundedAmountCents: rowsRefundedCents, correctionCents: 0, rowsCarryTheCorrection: false };
  }
  const booking = await store.booking.findUniqueOrThrow({ where: { id: payment.bookingId }, select: { status: true, organiserSettled: true } });
  const links = await decideLinkedRefundedTotalCents(store, [{ ...payment, refundedAmountCents: rowsRefundedCents }]);
  const { cents, correctionCents } = links.get(payment.id) ?? { cents: 0, correctionCents: 0 };
  const rowsCarryTheCorrection = ROWS_CARRY_THE_CORRECTION[booking.status];
  const besideRowsCents = rowsCarryTheCorrection ? 0 : correctionCents;
  const storedCents = Math.max(rowsRefundedCents, Math.min(payment.amountCents, rowsRefundedCents + besideRowsCents));
  const { refundedAmountCents } = await decideXeroRefundedColumns(store, {
    payment: { ...payment, refundedAmountCents: storedCents, booking },
    decidedCents: cents,
    correctionCents,
    creditNoteId: null,
  });
  return { refundedAmountCents, correctionCents, rowsCarryTheCorrection };
}
