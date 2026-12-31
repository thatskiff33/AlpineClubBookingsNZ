/**
 * The bookings `createXeroInvoiceForBooking` raises no invoice for, asked from
 * its own read before it asks Xero for anything. Each fence closes the claimed
 * operation CANCELLED with its reason and says so in the log: no invoice, no
 * email. Split from the create, which is long past its size budget.
 */
import { BookingStatus } from "@prisma/client";

import { bookingHasExternalSettlement, externalSettlementSkipReason } from "@/lib/booking-external-settlement";
import { paidByOrganiserInternetBanking } from "@/lib/group-organiser-paid";
import logger from "@/lib/logger";
import { ORGANISER_COMBINED_INVOICE_PLACE_MESSAGE, ORGANISER_COMBINED_INVOICE_PLACE_REFUSAL } from "@/lib/organiser-billing";
import { closeInvoiceOfCancelledBooking, whyCancelledBookingOwesNoInvoice } from "@/lib/xero-cancelled-booking-invoice";
import { readNamedBookingInvoice } from "@/lib/xero-named-invoice";
import type { XeroOperationClaim } from "@/lib/xero-operation-outcome-guard";
import type { readBookingForPrimaryInvoice } from "@/lib/xero-primary-invoice-read";
import { completeXeroSyncOperation } from "@/lib/xero-sync";

type BookingToInvoice = NonNullable<Awaited<ReturnType<typeof readBookingForPrimaryInvoice>>["booking"]>;

/** Whether this booking owes no invoice of its own; the operation is then closed. */
export async function closeInvoiceNotOwed(booking: BookingToInvoice, payment: NonNullable<BookingToInvoice["payment"]>, claim: XeroOperationClaim | undefined): Promise<boolean> {
  // B5 (#2262) HIGH #2, level 3 — the residual-race backstop.
  //
  // The choke point (enqueueXeroBookingInvoiceOperation) refuses to queue a
  // mint for a manually settled booking, and mark-paid refuses under lock(1)
  // while a CREATE-INVOICE operation is PENDING/RUNNING. Neither closes the
  // hairline window where an operation is enqueued microseconds BEFORE the
  // settle commits: that operation is still PENDING and the cron will run it
  // minutes later. This re-check, at execution time against a fresh read, is
  // what makes "a manual mark-paid can never race a mint" literally true.
  //
  // Abandon LOUDLY (#1765 loud-skip pattern): no invoice is created, no email
  // is sent, the ids are logged at warn, and the sync operation is closed with
  // a NON-SUCCEEDED terminal status carrying a populated reason, so it is
  // visible to an operator and never silently replayed.
  if (bookingHasExternalSettlement(booking)) {
    const skipReason = externalSettlementSkipReason(payment);
    logger.warn(
      {
        bookingId: booking.id,
        paymentId: payment.id,
        manuallyMarkedPaidAt: payment.manuallyMarkedPaidAt,
        syncOperationId: claim?.id ?? null,
      },
      skipReason
    );
    if (claim) {
      await completeXeroSyncOperation(claim, {
        status: "CANCELLED",
        responsePayload: { skipped: true, reason: skipReason },
      });
    }
    return true;
  }

  // #4299 B1 (`INV-PAY-148`), the handler half of the enqueue choke point's
  // fence: a row that reaches here for a place the group organiser paid by
  // internet banking (an earlier row, a retry, a future enqueuer) closes
  // without raising - and emailing the joiner - an invoice for the whole
  // place, which the organiser's combined invoice already bills. Loud, as above.
  if (paidByOrganiserInternetBanking(booking)) {
    logger.warn({ bookingId: booking.id, paymentId: payment.id, syncOperationId: claim?.id ?? null }, ORGANISER_COMBINED_INVOICE_PLACE_MESSAGE);
    if (claim) {
      await completeXeroSyncOperation(claim, {
        status: "CANCELLED",
        responsePayload: { skipped: true, refusal: ORGANISER_COMBINED_INVOICE_PLACE_REFUSAL, reason: ORGANISER_COMBINED_INVOICE_PLACE_MESSAGE },
      });
    }
    return true;
  }

  // ALP-1294 (`INV-PAY-194`): nothing is owed on a booking cancelled before it was invoiced, unless its cancel settled
  // money already taken, or kept credit. An invoice already named is there, so it is linked all the same, and the treasurer is told of it.
  if (booking.status !== BookingStatus.CANCELLED || (await readNamedBookingInvoice(booking.id))) return false;
  const refusal = await whyCancelledBookingOwesNoInvoice(booking);
  if (refusal) await closeInvoiceOfCancelledBooking(booking.id, refusal, claim);
  return refusal !== null;
}
