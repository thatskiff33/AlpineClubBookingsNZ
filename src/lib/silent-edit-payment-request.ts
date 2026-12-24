/**
 * `INV-LOCKOUT-073` (owner decision 10 July 2026, #1705: Internet Banking
 * payment instructions are always sent): THE PAYMENT REQUEST OF A BOOKING EDIT
 * THE MEMBER IS NOT EMAILED ABOUT.
 *
 * "Booking Modified" carries the payment request of an Internet Banking edit
 * whose increase is billed on a primary invoice raised after it: that invoice
 * is created unemailed (`XERO_INVOICE_EMAIL_ASKED_BY_EDIT`, `INV-PAY-163`), so
 * that email is the only ask. A door that does not send it calls
 * `sendSilentEditPaymentRequest` instead, and the member is asked for the
 * amount now due and told nothing else about the edit.
 *
 * NEVER BOTH, NEVER TWO. Each door sends "Booking Modified" or calls this,
 * never both. This sends only when the edit raises that unemailed invoice
 * (`asksAmountNowDue`, which is `primaryInvoiceBillsIncrease`, the same value
 * that silences Xero). Every other Internet Banking increase is asked for by
 * its supplementary invoice's own notice (`INV-PAY-170`), or by Xero's email of
 * a create that still waits, and sends nothing here. One modification asks for
 * one amount, so its row is written once however often the edit is replayed.
 * One exception, as for an emailed edit: a create already running that built its
 * invoice before the edit bills the difference on a gap invoice with its own
 * notice, which says an earlier payer need not pay again.
 *
 * NEVER A STALE AMOUNT. The row is sent by the email retry job, which asks
 * `silentEditPaymentRequestStillWanted` before every send, the first included.
 */
import type { AdditionalAskEmailTerms } from "@/lib/additional-ask-email-terms";
import { additionalAskEmailTerms } from "@/lib/additional-ask-email-terms";
import { logAudit } from "@/lib/audit";
import { bookingHasExternalSettlement } from "@/lib/booking-external-settlement";
import type { RemoveBookingGuestResult } from "@/lib/booking-guest-removal-service";
import { hasCapturedPayment } from "@/lib/booking-payment-state";
import { recordedPrimaryInvoiceSettlement } from "@/lib/booking-primary-invoice-claim";
import { DAY_MS } from "@/lib/booking-request-hold";
import { isRealStayBookingStatus } from "@/lib/booking-status";
import type { ClubFormat } from "@/lib/club-format";
import { getClubFormat } from "@/lib/club-format-settings";
import { durableEmailLogId } from "@/lib/email/attempt-log";
import { sendBookingChangePaymentRequestEmail } from "@/lib/email/booking-change-invoice";
import { BOOKING_CHANGE_PAYMENT_REQUEST_TEMPLATE_NAME } from "@/lib/email/booking-change-payment-request-template";
import type { EmailSendOutcome } from "@/lib/email/core";
import { isLeftForTheEmailRetryJob } from "@/lib/email/send-outcome";
import { readHoldPaymentEvidence } from "@/lib/internet-banking-hold-payment-evidence";
import logger from "@/lib/logger";
import { deriveBookingAppliedCreditCents } from "@/lib/member-credit";
import { primaryInvoiceDueCents } from "@/lib/primary-invoice-bills-increase";
import { prisma } from "@/lib/prisma";
import { formatCents } from "@/lib/utils";
import { unallocatedAppliedCents } from "@/lib/xero-applied-credit-ledger-state";
import { DEFERRABLE_XERO_READ } from "@/lib/xero-inbound/deleted-payment-links";

/** What a door's committed edit hands over: its own transaction's figures, never a re-read. */
export type SilentEditPaymentRequestEdit = Parameters<typeof additionalAskEmailTerms>[0] & {
  booking: { id: string; checkIn: Date; checkOut: Date; lodgeId: string };
  bookingModificationId: string;
  /** The booking owner, as `bookingOwner()` projects it; the id is null for an `Organisation` (#3369). */
  memberId: string | null;
  memberEmail: string;
  memberFirstName: string;
  paymentReference: string | null;
};

/** A committed guest removal as this reads it: the removal keeps its payment's facts on the booking. */
export function guestRemovalPaymentRequestEdit(result: RemoveBookingGuestResult): SilentEditPaymentRequestEdit {
  return { ...result, paymentSource: result.booking.payment?.source ?? null, paymentReference: result.booking.payment?.reference ?? null };
}

/** The request's event key: the edit, and the one amount it asks for. */
export function silentEditPaymentRequestKey(bookingModificationId: string, amountCents: number): string {
  return `${bookingModificationId}:${amountCents}`;
}

/** The request's durable `EmailLog` id. */
function silentEditPaymentRequestLogId(bookingModificationId: string, amountCents: number): string {
  return durableEmailLogId(
    BOOKING_CHANGE_PAYMENT_REQUEST_TEMPLATE_NAME,
    silentEditPaymentRequestKey(bookingModificationId, amountCents),
  );
}

/** The edit a row belongs to and the amount it asks for, read back from its id: exact by round trip, or null. */
function silentEditPaymentRequestOf(id: string): { bookingModificationId: string; amountCents: number } | null {
  const [bookingModificationId = "", cents = ""] = id.slice(durableEmailLogId(BOOKING_CHANGE_PAYMENT_REQUEST_TEMPLATE_NAME, "").length).split(":");
  const amountCents = Number(cents);
  if (!bookingModificationId || !Number.isInteger(amountCents)) return null;
  return silentEditPaymentRequestLogId(bookingModificationId, amountCents) === id ? { bookingModificationId, amountCents } : null;
}

/** Why a request will not go, for the audit row; null when its row is the email retry job's to send. */
function notQueuedReason(outcome: EmailSendOutcome): string | null {
  return isLeftForTheEmailRetryJob(outcome) || !("reason" in outcome) ? null : outcome.reason;
}

/**
 * Ask the member for what an edit left owing, after the edit has committed.
 * Sends nothing unless the edit's unemailed primary invoice bills it. The edit
 * stands whatever happens here, so this never throws: a request that could not
 * be queued is audited as not sent, for the officer to follow up.
 */
export async function sendSilentEditPaymentRequest(
  params: {
    edit: SilentEditPaymentRequestEdit;
    additionalMint: { additionalAskRetired: boolean };
    /** Who made the edit; null when nobody did (a consent request that lapsed). */
    actorMemberId: string | null;
    ipAddress?: string;
  },
  format: ClubFormat,
): Promise<void> {
  const { edit } = params;
  const terms: AdditionalAskEmailTerms = additionalAskEmailTerms(edit, params.additionalMint);
  if (!terms.asksAmountNowDue) return;
  const amountCents = terms.additionalAmountCents;
  const bookingId = edit.booking.id;
  let notSentBecause: string | null;
  try {
    const outcome = await sendBookingChangePaymentRequestEmail(
      {
        bookingId,
        recipientMemberId: edit.memberId,
        email: edit.memberEmail,
        firstName: edit.memberFirstName,
        checkIn: edit.booking.checkIn,
        checkOut: edit.booking.checkOut,
        amountCents,
        paymentReference: edit.paymentReference,
        idempotencyKey: silentEditPaymentRequestKey(edit.bookingModificationId, amountCents),
        lodgeId: edit.booking.lodgeId,
      },
      format,
    );
    // The first send of this edit's request already audited it.
    if (outcome.status === "already_recorded") return;
    notSentBecause = notQueuedReason(outcome);
  } catch (err) {
    logger.error({ err, bookingId, bookingModificationId: edit.bookingModificationId }, "Failed to queue the payment request of a booking edit saved without emailing");
    notSentBecause = "send_failed";
  }
  const asked = `Internet Banking payment request for ${formatCents(amountCents, format)}`;
  const metadata = { bookingId, amountCents, ...(notSentBecause ? { reason: notSentBecause } : {}) };
  logAudit({
    action: notSentBecause ? "booking.paymentRequest.notSent" : "booking.paymentRequest.sent",
    memberId: params.actorMemberId,
    targetId: bookingId,
    subjectMemberId: edit.memberId,
    entityType: "BookingModification",
    entityId: edit.bookingModificationId,
    category: "payment",
    severity: notSentBecause ? "important" : "info",
    outcome: notSentBecause ? "failure" : "success",
    summary: notSentBecause
      ? `${asked} was not sent to the member (${notSentBecause}); the booking change email was not sent either`
      : `${asked} queued to the member; the booking change email was not sent`,
    details: JSON.stringify(metadata),
    metadata,
    ipAddress: params.ipAddress,
  });
}

/** How long a request waits for Xero to say whether its invoice has been paid. */
const UNREADABLE_INVOICE_WAIT_MS = DAY_MS;

/**
 * The email retry job's "still wanted?" check for the payment request
 * (`email/retry-still-wanted.ts`), before its first send and before every
 * retry: only while the booking still owes exactly what the row asks for and no
 * money has arrived for it. Otherwise the row is retired and says why, for an
 * officer, on the Email Deliverability page.
 *
 * WHICH CREDIT. Until the invoice is linked the amount due is worked out as the
 * edit did, from the unallocated credit. The allocation then stamps that
 * credit, so once an invoice is linked the whole applied credit is read: the
 * unallocated figure falls to zero and would make the due the gross amount.
 *
 * WHETHER IT IS PAID. A transfer on a booking whose payment is already settled
 * changes neither the payment row nor its captured amount, so the invoice is
 * asked (`readHoldPaymentEvidence`, `INV-PAY-107`): live from Xero, then the
 * payments the inbound sync recorded. Outside any transaction. While neither
 * can say, this throws and the job leaves the row for its next run, for one
 * day; after that a request that may already be paid is not sent. That next run
 * is the retry, so the read makes one attempt and never holds up the other
 * emails behind a rate limit.
 *
 * A LATER INCREASE. The body states everything the booking owes and says it
 * replaces any earlier amount. So a later increase retires it, and the reason
 * tells an officer what to check. A later edit that settled on the same primary
 * invoice asks for the whole amount due in its own message; one made after the
 * invoice was issued is billed on its own invoice, whose notice asks for that
 * change alone.
 */
export async function silentEditPaymentRequestStillWanted(row: { id: string; bookingId: string | null; createdAt: Date }): Promise<true | string> {
  if (!row.bookingId) return "the email names no booking";
  const request = silentEditPaymentRequestOf(row.id);
  if (!request) return "the email names no booking change";
  const askedCents = request.amountCents;
  const [booking, laterModifications] = await Promise.all([
    prisma.booking.findUnique({
      where: { id: row.bookingId },
      select: {
        status: true,
        deletedAt: true,
        finalPriceCents: true,
        importRow: { select: { amountCents: true } },
        payment: {
          select: { id: true, status: true, amountCents: true, changeFeeCents: true, xeroInvoiceId: true, xeroInvoiceNumber: true, manuallyMarkedPaidAt: true },
        },
      },
    }),
    prisma.bookingModification.findMany({
      where: { bookingId: row.bookingId, id: { not: request.bookingModificationId }, createdAt: { gt: row.createdAt } },
      select: { priceDiffCents: true, changeFeeCents: true, newData: true },
    }),
  ]);
  if (!booking || booking.deletedAt) return "the booking no longer exists";
  if (!isRealStayBookingStatus(booking.status)) return `the booking is ${booking.status}`;
  const { payment } = booking;
  if (!payment) return "the booking has no payment";
  if (hasCapturedPayment(payment) || bookingHasExternalSettlement(booking)) return "money has since been recorded for the booking";
  // Two edits can leave the same amount due (up, down, up again): the later
  // increase asked for it in its own message, so this one would be a second.
  // "Later" is measured from this row, written once its edit had committed: a
  // modification is stamped when its transaction OPENS, so of two edits waiting
  // on one booking the last to commit can carry the earlier stamp.
  const laterIncreases = laterModifications.filter((later) => later.priceDiffCents + later.changeFeeCents > 0);
  if (laterIncreases.some((later) => recordedPrimaryInvoiceSettlement(later.newData))) {
    return "a later booking change replaced this request: check that the member was asked for what is due";
  }
  if (laterIncreases.length > 0) {
    return `a later booking change has its own invoice, which does not ask for this ${formatCents(askedCents, await getClubFormat())}: check Xero, and ask the member for it yourself if it is still owing`;
  }
  const dueCents = primaryInvoiceDueCents({
    finalPriceCents: booking.finalPriceCents,
    changeFeeCents: payment.changeFeeCents,
    unallocatedAppliedCreditCents: payment.xeroInvoiceId
      ? await deriveBookingAppliedCreditCents(row.bookingId)
      : await unallocatedAppliedCents(row.bookingId),
  });
  if (dueCents !== askedCents) {
    const format = await getClubFormat();
    const mismatch = `the booking now owes ${formatCents(dueCents, format)}, not the ${formatCents(askedCents, format)} asked for`;
    return dueCents > 0 ? `${mismatch}: check that the member was asked for it` : mismatch;
  }
  const evidence = await readHoldPaymentEvidence({ ...payment, bookingId: row.bookingId }, DEFERRABLE_XERO_READ);
  if (evidence.kind === "paid") return "money has arrived on the booking's invoice";
  if (evidence.kind === "unreadable") {
    if (Date.now() - row.createdAt.getTime() < UNREADABLE_INVOICE_WAIT_MS) {
      throw new Error(`Cannot tell whether the booking's invoice has been paid: ${evidence.reason}`);
    }
    return "Xero could not say whether the booking's invoice has been paid: check it, and ask the member yourself if it is still owing";
  }
  return true;
}
