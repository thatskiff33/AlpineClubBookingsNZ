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
 * SENT NOW, as "Booking Modified" is: straight after the commit, with the
 * edit's own figures, on a durable row keyed on the edit. So a second edit
 * finds the member already asked, as it does after an emailed edit, and asks
 * for its own change in its own message.
 *
 * NEVER A STALE AMOUNT. Only a first send that failed or was interrupted is
 * left to the email retry job, which asks `silentEditPaymentRequestStillWanted`
 * before it sends. An edit made in that gap that changes what is owing retires
 * the first request unsent. A later increase on the same primary invoice asks for
 * the whole amount due in its own message; a reduction, or an increase billed on
 * its own invoice, replaces nothing, and the reason on the Email Deliverability
 * page tells an officer what to check.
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
import { type HoldInvoiceReading, type HoldPaymentEvidence, readHoldPaymentEvidence } from "@/lib/internet-banking-hold-payment-evidence";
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

/** What became of a request's first send: it went, its row is the email retry job's to send, or it will not go. */
type RequestSendResult = { kind: "sent" } | { kind: "delayed" | "notSent"; reason: string };

function requestSendResult(outcome: EmailSendOutcome): RequestSendResult {
  const reason = "reason" in outcome ? outcome.reason : outcome.status;
  if (isLeftForTheEmailRetryJob(outcome)) return { kind: "delayed", reason };
  return outcome.status === "sent" ? { kind: "sent" } : { kind: "notSent", reason };
}

/**
 * Ask the member for what an edit left owing, after the edit has committed.
 * Sends nothing unless the edit's unemailed primary invoice bills it. The edit
 * stands whatever happens here, so this never throws: the audit row says
 * whether the request went, waits for the email retry job, or will not go and
 * is the officer's to follow up.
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
  let logged = false;
  let result: RequestSendResult;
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
        onAttemptLogged: () => { logged = true; },
        lodgeId: edit.booking.lodgeId,
      },
      format,
    );
    // The first send of this edit's request already audited it.
    if (outcome.status === "already_recorded") return;
    result = requestSendResult(outcome);
  } catch (err) {
    logger.error({ err, bookingId, bookingModificationId: edit.bookingModificationId }, "Failed to send the payment request of a booking edit saved without emailing");
    // With its row written, the email retry job sends it; without one, nothing will.
    result = { kind: logged ? "delayed" : "notSent", reason: "send_failed" };
  }
  const asked = `Internet Banking payment request for ${formatCents(amountCents, format)}`;
  const metadata = { bookingId, amountCents, ...(result.kind === "sent" ? {} : { reason: result.reason }) };
  const notSent = result.kind === "notSent";
  logAudit({
    action: `booking.paymentRequest.${result.kind}`,
    memberId: params.actorMemberId,
    targetId: bookingId,
    subjectMemberId: edit.memberId,
    entityType: "BookingModification",
    entityId: edit.bookingModificationId,
    category: "payment",
    severity: notSent ? "important" : "info",
    outcome: result.kind === "sent" ? "success" : "failure",
    summary: {
      sent: `${asked} sent to the member; the booking change email was not sent`,
      delayed: `${asked} could not be sent yet; the email retry job will try again if it is still owing. The booking change email was not sent`,
      notSent: `${asked} was not sent to the member (${"reason" in result ? result.reason : ""}); the booking change email was not sent either`,
    }[result.kind],
    details: JSON.stringify(metadata),
    metadata,
    ipAddress: params.ipAddress,
  });
}

/** How long a request waits for Xero to say whether its invoice has been paid. */
const UNREADABLE_INVOICE_WAIT_MS = DAY_MS;

/**
 * How long the check waits for the invoice read. xero-node gives its HTTP
 * client no time limit, and the email retry job starts no run while one is
 * going, so a connection that stalls here would stop every later run.
 */
const INVOICE_READ_DEADLINE_MS = 30_000;

/** The booking's invoices as Xero shows them, or `unreadable` once the deadline passes. The read itself never rejects. */
async function readInvoicesWithinDeadline(hold: Parameters<typeof readHoldPaymentEvidence>[0]): Promise<HoldPaymentEvidence> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<HoldPaymentEvidence>((resolve) => {
    timer = setTimeout(
      () => resolve({ kind: "unreadable", readStartedAt: new Date(), reason: `Xero did not answer within ${INVOICE_READ_DEADLINE_MS / 1000} seconds`, notFound: false }),
      INVOICE_READ_DEADLINE_MS,
    );
  });
  return Promise.race([readHoldPaymentEvidence(hold, DEFERRABLE_XERO_READ), deadline]).finally(() => clearTimeout(timer));
}

const CHECK_XERO = "check Xero, and ask the member yourself if it is still owing";

/**
 * Why money on the booking's invoices retires a request for `askedCents`, and
 * what may be left of it. Only cash on the primary invoice pays the request, so
 * cash on another invoice (a gap invoice's) names no amount; a credit not yet
 * allocated there makes its amount due too high, never too low.
 */
function moneyArrivedReason(evidence: Extract<HoldPaymentEvidence, { kind: "paid" }>, primary: HoldInvoiceReading | undefined, askedCents: number, format: ClubFormat): string {
  if (evidence.paidInFull) return "the booking's invoice has been paid";
  if (!primary?.hasCash || !primary.cashComplete) return `money has arrived on an invoice of this booking, and it is not clear how much of the ${formatCents(askedCents, format)} asked for is left: ${CHECK_XERO}`;
  const leftCents = Math.min(askedCents - primary.paidCents, primary.amountDueCents ?? askedCents);
  if (leftCents <= 0) return "the booking's invoice has been paid";
  return `${formatCents(primary.paidCents, format)} has arrived on the booking's invoice, so ${formatCents(leftCents, format)} of the ${formatCents(askedCents, format)} asked for may still be owing: check Xero, and ask the member for the rest yourself`;
}

/**
 * The email retry job's "still wanted?" check for the payment request
 * (`email/retry-still-wanted.ts`), when its first send failed or was
 * interrupted: only while the booking still owes exactly what the row asks for
 * and no money has arrived for it. Otherwise the row is retired and says why,
 * for an officer, on the Email Deliverability page.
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
 * is the retry, so the read makes one attempt within a deadline and never holds
 * up the other emails behind a rate limit or a stalled connection.
 *
 * WHAT XERO SAYS IS DUE. The treasurer can clear the invoice without money: a
 * credit note, or voiding it. So a primary invoice that shows less due than the
 * row asks for retires it. An applied credit still to be allocated only makes
 * Xero's figure higher.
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
  const evidence = await readInvoicesWithinDeadline({ ...payment, bookingId: row.bookingId });
  if (evidence.kind === "no-invoice") return true;
  const primary = "invoices" in evidence ? evidence.invoices.find((invoice) => invoice.invoiceId === payment.xeroInvoiceId) : undefined;
  if (primary?.voided) return `the booking's invoice has been voided in Xero: ${CHECK_XERO}`;
  if (evidence.kind === "paid") return moneyArrivedReason(evidence, primary, askedCents, await getClubFormat());
  if (evidence.kind === "unreadable" || !primary || primary.amountDueCents === null) {
    if (Date.now() - row.createdAt.getTime() < UNREADABLE_INVOICE_WAIT_MS) {
      throw new Error(`Cannot tell whether the booking's invoice has been paid: ${evidence.kind === "unreadable" ? evidence.reason : "Xero gave no amount due"}`);
    }
    return `Xero could not say whether the booking's invoice has been paid: ${CHECK_XERO}`;
  }
  if (primary.amountDueCents < askedCents) {
    const format = await getClubFormat();
    return `the booking's invoice shows ${formatCents(primary.amountDueCents, format)} due in Xero, not the ${formatCents(askedCents, format)} asked for: ${CHECK_XERO}`;
  }
  return true;
}
