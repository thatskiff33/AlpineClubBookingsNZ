/**
 * Who is told a supplementary invoice's number once Xero has raised it
 * (`createXeroSupplementaryInvoice`, before its row completes, so a failure to
 * queue a notice fails the row and its replay sends it; both notices are
 * durable and keyed so a replay Xero answers with the same invoice sends
 * nothing twice).
 *
 * - A group organiser's extra invoice (#4299, `INV-PAY-148`): the organiser,
 *   for what is still owed after any waiver reserved while it was queued.
 * - An Internet Banking booking's member (#5528, `INV-PAY-170`, owner decision
 *   27 Nov 2026, "invoice to follow"): the "Booking Modified" email said a
 *   separate invoice would follow, and its number exists only now. Every
 *   invoice raised unpaid for the member to pay by bank is told this way - a
 *   second ask's (#3193) and a primary invoice's gap (#3980) too - as no
 *   other email carries its number.
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { bookingOwner } from "@/lib/booking-owner";
import type { ClubFormat } from "@/lib/club-format";
import { changeCaptureArms, unattributedCapturesWhere } from "@/lib/additional-capture-receipt-link";
import { LEGACY_ADDITIONAL_BACKFILL_REASON } from "@/lib/payment-transaction-status";
import { CREDIT_RELEASE_ASK_REASON } from "@/lib/credit-release-ask-keys";
import { sendBookingChangeInvoiceEmail } from "@/lib/email/booking-change-invoice";
import { sendGroupOrganiserExtraInvoiceEmail } from "@/lib/email/groups";
import logger from "@/lib/logger";
import { xeroInvoiceDisplayName } from "@/lib/xero-invoice-display";
import type { OrganiserBilling } from "@/lib/organiser-billing";
import { readOrganiserExtraState } from "@/lib/organiser-extra-state";

type InvoicedBooking = Prisma.BookingGetPayload<{
  include: { payment: true; member: true; organisation: { select: { name: true; email: true } } };
}>;

export async function sendSupplementaryInvoiceNotices(input: {
  booking: InvoicedBooking;
  organiserBilling: OrganiserBilling | null;
  bookingModificationId: string;
  /** The change's row, where it has one. */
  bookingModification: { createdAt: Date; modificationType: string } | null;
  invoice: { invoiceID: string; invoiceNumber?: string | null };
  netAmountCents: number;
  /**
   * The CALLER's instruction, not the #4494 downgrade, which raises a gap
   * invoice unpaid because cash already covers it.
   */
  requestedRecordPayment: boolean;
}, format: ClubFormat): Promise<void> {
  const { booking, organiserBilling, bookingModificationId, invoice, netAmountCents } = input;
  const invoiceNumber = xeroInvoiceDisplayName({ number: invoice.invoiceNumber, id: invoice.invoiceID });
  if (organiserBilling) {
    // F4: a cancel or reduction may already have reserved a waiver of this
    // invoice while it was queued. The organiser is told only what is still
    // owed after it, and nothing at all when the waiver covers the invoice.
    const extras = await readOrganiserExtraState(prisma, booking.id);
    const waivedCents = extras.invoices.find((row) => row.modificationId === bookingModificationId)?.waivedCents ?? 0;
    const dueCents = netAmountCents - waivedCents;
    if (dueCents > 0) {
      const place = bookingOwner(booking).member;
      await sendGroupOrganiserExtraInvoiceEmail({
        billing: organiserBilling,
        bookingModificationId,
        invoiceId: invoice.invoiceID,
        invoiceNumber,
        amountCents: dueCents,
        placeName: `${place.firstName} ${place.lastName}`.trim(),
        modificationType: input.bookingModification?.modificationType ?? "BATCH_MODIFY",
      }, format);
    }
    return;
  }
  // #5528: an Internet Banking change billed unpaid. Never a change asked of a
  // card, whose invoice an officer's retry also raises unpaid where the
  // capture's own receipt records the payment.
  if (input.requestedRecordPayment || booking.payment?.source !== "INTERNET_BANKING") return;
  if (await changeWasAskedOfCard(booking.id, bookingModificationId, input.bookingModification?.createdAt ?? null)) return;
  // A booking cancelled while the invoice was queued is settled by its
  // cancellation, whose own email says what is owed or refunded.
  if (booking.status === "CANCELLED") {
    logger.info({ bookingId: booking.id, invoiceId: invoice.invoiceID }, "Not sending a cancelled booking's change invoice number");
    return;
  }
  const owner = bookingOwner(booking);
  if (!owner.member.email) {
    logger.warn({ bookingId: booking.id, invoiceId: invoice.invoiceID }, "No address to send an Internet Banking change's invoice number to");
    return;
  }
  await sendBookingChangeInvoiceEmail({
    bookingId: booking.id,
    recipientMemberId: owner.memberId,
    email: owner.member.email,
    firstName: owner.member.firstName,
    checkIn: booking.checkIn,
    checkOut: booking.checkOut,
    invoiceId: invoice.invoiceID,
    invoiceNumber,
    amountCents: netAmountCents,
    paymentReference: booking.payment.reference,
    lodgeId: booking.lodgeId,
  }, format);
}

/**
 * Whether a booking change was put to a card - an Internet Banking booking
 * paid with credit is asked by card (#3502) - so its invoice is no Internet
 * Banking ask of the member's, however it was raised. A card ask from before
 * captures were stamped with their change (`unattributedCapturesWhere`) names
 * none, so one taken since this change was made counts as this change's: the
 * doubt is settled toward not asking for money a card may have paid. A
 * pre-ledger payment's seeded extra counts whatever its date (#4521): it
 * carries the payment's, so when it was asked for is not known.
 *
 * #5528 review: a released-credit card request (`CREDIT_RELEASE_ASK_REASON`,
 * #4253) is never a change's ask, yet is unstamped: it can be raised on an
 * Internet Banking booking whose primary was paid and whose applied credit
 * note was spent in Xero (nothing in `credit-release-ask.ts` gates on the
 * payment's source). It is left out, so it cannot withhold the number. Where
 * it merged this change's unpaid ask (#4491), that ask's own stamped row
 * still counts through `changeCaptureArms`.
 */
export function changeCardAsksWhere(bookingId: string, bookingModificationId: string, changedAt: Date | null): Prisma.PaymentTransactionWhereInput {
  return {
    kind: "ADDITIONAL",
    source: "STRIPE",
    OR: [
      ...changeCaptureArms(bookingModificationId),
      {
        ...unattributedCapturesWhere(bookingId),
        AND: [
          // Null-safe: a bare NOT on a nullable column would drop the null-reason asks too.
          { OR: [{ reason: null }, { NOT: { reason: CREDIT_RELEASE_ASK_REASON } }] },
          ...(changedAt ? [{ OR: [{ createdAt: { gte: changedAt } }, { reason: LEGACY_ADDITIONAL_BACKFILL_REASON }] }] : []),
        ],
      },
    ],
  };
}

async function changeWasAskedOfCard(bookingId: string, bookingModificationId: string, changedAt: Date | null): Promise<boolean> {
  return (await prisma.paymentTransaction.count({ where: changeCardAsksWhere(bookingId, bookingModificationId, changedAt) })) > 0;
}
