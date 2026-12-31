/**
 * WHETHER ANY LIVE LINK COULD MAKE A PAID BANK TRANSFER COUNT AN INVOICE
 * CORRECTION (ALP-1068, `INV-PAY-126`) OR A REFUND ONLY ITS OWN NOTE RECORDS
 * (ALP-1230, `INV-PAY-194`), asked before the decision itself
 * (`readRecountedRefundedTotal`, 20 to 30 reads). False proves none can, which
 * is most bank transfers; it is wider than the decision on purpose, so true
 * only means "decide".
 *
 * A correction reaches a payment only through an edit's note on its own booking
 * (on the booking or any of its edits), or an allocation on the payment or on
 * its invoice: its own, or while none is stamped one it is linked to
 * (`decisionInvoiceIdsOf`). A refund's note is linked to the payment. Raw because one statement has to join links to edits
 * and `XeroObjectLink` has no relation to either.
 *
 * A leaf: `payment-transactions.ts` imports it statically and asks it while it
 * holds the Payment row, so it must not pull in the recount behind it. Reads
 * only, no lock.
 */
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { decodeRawRows } from "@/lib/raw-sql-rows";
import { MODIFICATION_CREDIT_NOTE_ROLE } from "@/lib/xero-booking-credit-note-link-roles";
import { REFUND_CREDIT_NOTE_LINK_WHERE } from "@/lib/xero-refund-note-status";
import { NOTE_ALLOCATION_ROLE, ROLELESS_ALLOCATION_ROLE } from "@/lib/xero-note-allocation-link-roles";

/** The two kinds of link either reading below looks for, each written once. */
const LIVE_NOTE = Prisma.sql`note."active" AND note."xeroObjectType" = 'CREDIT_NOTE' AND note."role" = ${MODIFICATION_CREDIT_NOTE_ROLE}`;
/** ALP-1230 (`INV-PAY-194`): the payment's own refund note, which the recount adds to the rows where only it records its refund. */
const LIVE_REFUND_NOTE = Prisma.sql`own."active" AND own."xeroObjectType" = ${REFUND_CREDIT_NOTE_LINK_WHERE.xeroObjectType} AND own."role" = ${REFUND_CREDIT_NOTE_LINK_WHERE.role} AND own."localModel" = 'Payment'`;
const LIVE_ALLOCATION = Prisma.sql`allocation."active" AND allocation."xeroObjectType" = 'ALLOCATION' AND allocation."role" IN (${NOTE_ALLOCATION_ROLE}, ${ROLELESS_ALLOCATION_ROLE})`;
const LIVE_PAYMENT_INVOICE = Prisma.sql`invoice."active" AND invoice."xeroObjectType" = 'INVOICE' AND invoice."localModel" = 'Payment'`;

type LinkedPayment = { id: string; bookingId: string; xeroInvoiceId: string | null };

const NOTE_LINK_ROW = z.object({ linked: z.boolean() });

/**
 * For one payment, a recount's.
 *
 * HOW IT GROWS: an allocation names its invoice only inside `metadata`, which
 * has no index. So when nothing matches, the usual answer, it reads every live
 * note allocation the club has (by the `role, active` index) and tests each
 * one. That is one row per note applied to an invoice, so it grows with the
 * club's history and not with this payment. For many payments at once load the
 * links a single time (`loadLiveNoteLinkReach`).
 */
export async function hasLiveNoteLink(store: Prisma.TransactionClient, payment: LinkedPayment): Promise<boolean> {
  const returned = await store.$queryRaw`
    SELECT EXISTS (
      SELECT 1 FROM "XeroObjectLink" AS own WHERE ${LIVE_REFUND_NOTE} AND own."localId" = ${payment.id}
    ) OR EXISTS (
      SELECT 1 FROM "XeroObjectLink" AS note
      WHERE ${LIVE_NOTE}
        AND ((note."localModel" = 'Booking' AND note."localId" = ${payment.bookingId})
          OR (note."localModel" = 'BookingModification'
            AND note."localId" IN (SELECT edit."id" FROM "BookingModification" AS edit WHERE edit."bookingId" = ${payment.bookingId})))
    ) OR EXISTS (
      SELECT 1 FROM "XeroObjectLink" AS allocation
      WHERE ${LIVE_ALLOCATION}
        AND ((allocation."localModel" = 'Payment' AND allocation."localId" = ${payment.id})
          OR allocation."metadata"->>'invoiceId' = ${payment.xeroInvoiceId}
          OR allocation."metadata"->>'invoiceId' IN (
            SELECT invoice."xeroObjectId" FROM "XeroObjectLink" AS invoice
            WHERE ${LIVE_PAYMENT_INVOICE} AND invoice."localId" = ${payment.id}))
    ) AS "linked"`;
  return decodeRawRows(returned, NOTE_LINK_ROW, "recount's live note link").some((row) => row.linked);
}

const REACHED_ROW = z.object({ reaches: z.enum(["booking", "payment", "invoice"]), id: z.string() });

/**
 * The same answer for any number of payments, from one read of the live links:
 * the bookings, payments and invoices one can reach. For the refunded-total
 * audit, which asks about every paid bank transfer in one snapshot.
 */
export async function loadLiveNoteLinkReach(store: Prisma.TransactionClient): Promise<(payment: LinkedPayment) => boolean> {
  const returned = await store.$queryRaw`
    SELECT 'booking' AS "reaches", note."localId" AS "id" FROM "XeroObjectLink" AS note
      WHERE ${LIVE_NOTE} AND note."localModel" = 'Booking'
    UNION SELECT 'booking', edit."bookingId" FROM "XeroObjectLink" AS note
      JOIN "BookingModification" AS edit ON edit."id" = note."localId"
      WHERE ${LIVE_NOTE} AND note."localModel" = 'BookingModification'
    UNION SELECT 'payment', own."localId" FROM "XeroObjectLink" AS own
      WHERE ${LIVE_REFUND_NOTE}
    UNION SELECT 'payment', allocation."localId" FROM "XeroObjectLink" AS allocation
      WHERE ${LIVE_ALLOCATION} AND allocation."localModel" = 'Payment'
    UNION SELECT 'invoice', allocation."metadata"->>'invoiceId' FROM "XeroObjectLink" AS allocation
      WHERE ${LIVE_ALLOCATION} AND allocation."metadata"->>'invoiceId' IS NOT NULL
    UNION SELECT 'payment', invoice."localId" FROM "XeroObjectLink" AS invoice
      WHERE ${LIVE_PAYMENT_INVOICE} AND invoice."xeroObjectId" IN (
        SELECT allocation."metadata"->>'invoiceId' FROM "XeroObjectLink" AS allocation WHERE ${LIVE_ALLOCATION})`;
  const reached = { booking: new Set<string>(), payment: new Set<string>(), invoice: new Set<string>() };
  for (const row of decodeRawRows(returned, REACHED_ROW, "audit's live note links")) reached[row.reaches].add(row.id);
  return (payment) =>
    reached.booking.has(payment.bookingId) || reached.payment.has(payment.id) || (payment.xeroInvoiceId !== null && reached.invoice.has(payment.xeroInvoiceId));
}
