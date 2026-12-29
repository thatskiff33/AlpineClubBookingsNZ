/**
 * #3980 (owner decision, 21 Oct 2026: "refuse, and bill the gap"): the Xero
 * Operations task a treasurer gets when a booking's primary Xero invoice does
 * not bill what the booking was worth when its link was saved, and the gap
 * cannot be billed automatically.
 *
 *  - OVERBILLED: the invoice bills MORE than the booking is worth - an edit
 *    lowered the price after the create read the booking. No credit note is
 *    raised automatically (not taken by the owner); the treasurer decides.
 *  - UNDERBILLED: it bills LESS, and no edit that settled against the primary
 *    invoice is there to anchor a supplementary invoice on (or, #4324, the one
 *    there is billed by a kept late capture's own invoice), so nothing can be
 *    billed without a person.
 *  - UNMATCHED_CASH (ALP-1198, `INV-INT-058`): an invoice an officer named
 *    already held money that is not the booking's card payment by its
 *    reference. The app counted it as part of that payment, where the booking
 *    still held card money; a person checks.
 *
 * THE TASK IS A `XeroSyncOperation` ROW, written FAILED and not replayable, so
 * it shows in the Xero Operations panel as an active failure with its message,
 * Retry refuses it ("not marked replayable"), and the treasurer closes it with
 * "Resolve (fixed in Xero)" once they have acted (`INV-INT-025`). No provider call is
 * made and no migration is needed: `status` and the type columns are text.
 *
 * Its types are its own (`entityType` `REVIEW`) so no invoice, credit-note or
 * repair query mistakes it for a document's operation, and its correlation key
 * is its own, so it neither dedups against nor is counted with the create. It
 * is anchored on the booking (`localModel` `Booking`) so the booking shows it.
 * One per invoice and direction: a re-run of the check finds the first and
 * raises no second.
 */
import { PaymentSource, type Prisma } from "@prisma/client";

import type { ClubFormat } from "@/lib/club-format";
import { getRemainingRefundableCents } from "@/lib/booking-payment-state";
import { getClubFormat } from "@/lib/club-format-settings";
import { bookingInvoiceReference } from "@/lib/xero-booking-invoice-reference";
import { LOOK_IN_XERO_FIRST, MARK_BEFORE_RAISING_FOR_CHANGES } from "@/lib/xero-supplementary-invoice-refusals";
import { prisma } from "@/lib/prisma";
import { redactSensitiveText } from "@/lib/redact-sensitive-json";
import { formatCents } from "@/lib/utils";
import { sanitizeForJson } from "@/lib/xero-sync";

export const PRIMARY_INVOICE_REVIEW_ENTITY_TYPE = "REVIEW";
export const PRIMARY_INVOICE_REVIEW_OPERATION_TYPE = "PRIMARY_INVOICE_WORTH_GAP";

export type PrimaryInvoiceReviewKind = "OVERBILLED" | "UNDERBILLED" | "UNMATCHED_CASH";
/** The booking's own card payment on an invoice an officer named: on it by this run or an earlier one, or not known to be. Left out where the app put none there. */
export type CardPaymentWrite = "recorded" | "failed";

/** The transaction a task commits with, and the club format its caller read before opening it. */
export type ReviewTaskTransaction = { tx: Prisma.TransactionClient; format: ClubFormat };

/** The task's own key: one per booking, invoice and direction. */
export function primaryInvoiceReviewCorrelationKey(input: {
  bookingId: string;
  xeroInvoiceId: string;
  kind: PrimaryInvoiceReviewKind;
}): string {
  return `primary-invoice-review:${input.kind.toLowerCase()}:${input.bookingId}:${input.xeroInvoiceId}`;
}

/** What the treasurer reads in the panel. Plain figures, no member details. */
export function primaryInvoiceReviewMessage(
  input: {
    kind: PrimaryInvoiceReviewKind;
    bookingId: string;
    gapCents: number;
    settledBy?: ReductionSettlement;
    /** #4324 (`INV-PAY-144`): the change that would carry a shortfall is billed by a kept late capture's own invoice. */
    keptInvoiceBillsChange?: boolean;
    /** ALP-1125, ALP-1154: another invoice for one of the changes is on its way, was sent, or may be in Xero unanswered, or was marked by an officer as theirs (ALP-1225), so it may bill part of a shortfall. */
    anotherInvoiceForChange?: boolean;
    /** ALP-1198 (`INV-INT-058`): an invoice Xero never answered for, found there by an officer after the booking was cancelled. */
    cancelledBeforeFound?: boolean;
    /** With `cancelledBeforeFound`: the card money the club still holds for the booking, which belongs on that invoice. */
    keptCardCents?: number;
    cardPaymentWrite?: CardPaymentWrite;
    /** An UNMATCHED_CASH task's: the booking held no card money to count it as (ALP-1198). */
    notCountedAsCardMoney?: boolean;
  },
  format: ClubFormat,
): string {
  const reference = bookingInvoiceReference(input.bookingId);
  const amount = formatCents(Math.abs(input.gapCents), format);
  if (input.kind === "UNMATCHED_CASH" && input.notCountedAsCardMoney) {
    return `Please check a payment on the primary Xero invoice of ${reference}. When the app linked the invoice it already held ${amount} that the app could not match to the booking's card payment by its reference. The app's records show the club holds no card payment for this booking now, so it recorded none on the invoice. If that ${amount} is a card payment typed in by hand and refunded since, make sure Xero shows the refund. If it is separate money, such as a bank transfer, the club still holds it: put the payments right in Xero, and refund the ${amount} or keep it as the member's credit if it is not owed. Then choose Resolve (fixed in Xero).`;
  }
  if (input.kind === "UNMATCHED_CASH") {
    const recorded = input.cardPaymentWrite === "recorded" ? "recorded only the rest"
      : input.cardPaymentWrite === "failed" ? "could not confirm whether Xero recorded the rest. Check that the rest is there; if not, press Retry on this invoice's own operation"
      : "recorded no additional card payment";
    return `Please check a payment on the primary Xero invoice of ${reference}. When the app linked the invoice it already held ${amount} that the app could not match to the booking's card payment by its reference. The app counted that ${amount} as part of the card payment and ${recorded}. The ${amount} may be the same card payment typed in by hand, and then nothing is wrong. If it is separate money, such as a bank transfer, the member paid that ${amount} on top of the card payment: put the payments right in Xero, and refund the ${amount} or keep it as the member's credit if it is not owed. Then choose Resolve (fixed in Xero).`;
  }
  if (input.cancelledBeforeFound && input.keptCardCents) {
    const kept = formatCents(input.keptCardCents, format);
    const ifNot = input.cardPaymentWrite === "failed" ? "; if not, press Retry on this invoice's own operation first"
      : input.cardPaymentWrite === "recorded" ? "" : "; if not, put the payments right in Xero by hand first";
    return `Xero never answered for the primary invoice of ${reference}, and an officer has since found it there for ${amount}. The booking was cancelled before the app knew of that invoice, so nothing has cleared it. The app's records show the club kept ${kept} of the card payment, and that money belongs on this invoice, so do not void the invoice. Check that Xero shows the card payment on it${ifNot}. Then credit only what is above ${kept} and the member does not owe (keep less if a refund is still on its way), and choose Resolve (fixed in Xero).`;
  }
  if (input.cancelledBeforeFound) {
    return `Xero never answered for the primary invoice of ${reference}, and an officer has since found it there for ${amount}. The booking was cancelled before the app knew of that invoice, so nothing has cleared it. Check in Xero whether any of it is still due, and void or credit what is not, then choose Resolve (fixed in Xero).`;
  }
  if (input.kind === "UNDERBILLED" && input.keptInvoiceBillsChange) {
    return `The primary Xero invoice for ${reference} bills ${amount} less than the booking is worth: the booking was changed while the invoice was being raised, and the change that would carry the difference is already billed by the Xero invoice for a late card payment the club kept. Check both invoices and bill in Xero whatever part of ${amount} that invoice does not already bill, then choose Resolve (fixed in Xero).`;
  }
  if (input.kind === "UNDERBILLED" && input.anotherInvoiceForChange) {
    return `The primary Xero invoice for ${reference} bills ${amount} less than the booking is worth: the booking was changed while the invoice was being raised, and another Xero invoice for one of those changes is on its way, was already sent, may be in Xero from an attempt Xero never answered, or was marked by an officer resolved or non-replayable because that part is theirs to bill. ${LOOK_IN_XERO_FIRST} If one is on its way, wait for it to finish. ${MARK_BEFORE_RAISING_FOR_CHANGES} Then check Xero for that invoice and bill by hand only whatever part of ${amount} it does not cover. Once that is billed, mark every failed operation for those changes resolved, then choose Resolve (fixed in Xero).`;
  }
  return input.kind === "OVERBILLED"
    ? `The primary Xero invoice for ${reference} bills ${amount} more than the booking is worth: the booking was changed while the invoice was being raised. ${settledSentence(input.settledBy, format)}Check the invoice and raise a credit note for ${amount} in Xero if one is due, then choose Resolve (fixed in Xero).`
    : `The primary Xero invoice for ${reference} bills ${amount} less than the booking is worth: the booking was changed while the invoice was being raised, and no change could carry the difference. Check the invoice and bill ${amount} in Xero if it is due, then choose Resolve (fixed in Xero).`;
}

/** How the reductions behind an overcharge settled their own money (review M5). */
export type ReductionSettlement = {
  refundAmountCents: number;
  accountCreditAmountCents: number;
  appliedCreditGivenBackCents: number;
  unpaidAskOffsetCents: number;
};

function settledSentence(settledBy: ReductionSettlement | undefined, format: ClubFormat): string {
  if (!settledBy) return "";
  const parts = [
    settledBy.refundAmountCents > 0 ? `a refund of ${formatCents(settledBy.refundAmountCents, format)} paid out` : null,
    settledBy.accountCreditAmountCents > 0
      ? `${formatCents(settledBy.accountCreditAmountCents, format)} of account credit`
      : null,
    settledBy.appliedCreditGivenBackCents > 0
      ? `${formatCents(settledBy.appliedCreditGivenBackCents, format)} of applied credit given back`
      : null,
    settledBy.unpaidAskOffsetCents > 0
      ? `${formatCents(settledBy.unpaidAskOffsetCents, format)} taken off an unpaid payment request`
      : null,
  ].filter((part): part is string => part !== null);
  if (parts.length === 0) return "The change returned no money. ";
  return `The change was settled by ${parts.join(", ")}; account for that too. `;
}

/** The card money the club still holds for a booking, as its Payment records it. */
async function keptCardCents(db: Pick<Prisma.TransactionClient, "payment">, bookingId: string): Promise<number> {
  const payment = await db.payment.findUnique({ where: { bookingId }, select: { source: true, status: true, amountCents: true, refundedAmountCents: true } });
  return payment && (payment.source ?? PaymentSource.STRIPE) === PaymentSource.STRIPE ? getRemainingRefundableCents(payment) : 0;
}

/**
 * Raises the task, or finds the one an earlier run raised. Returns its id.
 *
 * ONE ATOMIC INSERT, written by hand rather than through the operation
 * helpers, because neither fits: `startXeroSyncOperation` cannot write the
 * error fields, and following it with `failXeroSyncOperation` is two writes -
 * a crash between them leaves a RUNNING row the stale-running reset would turn
 * into an ORPHANED_STALE_RUNNING failure with no message - and the second would
 * count this row towards the repeated-failure alert, which is for providers
 * that keep failing, not for a finding. The message is redacted as that
 * helper's would be (`redactSensitiveText`), and the row sets no `xeroObjectUrl`
 * (`xero-object-url-write-guard.test.ts`).
 * Two runs racing past the lookup could each write one; the panel groups rows
 * by correlation key and shows the latest, so a duplicate reads as one task.
 * With `within`, the task commits with its caller's transaction or not at all.
 */
export async function raisePrimaryInvoiceReviewTask(input: {
  kind: PrimaryInvoiceReviewKind;
  bookingId: string;
  xeroInvoiceId: string;
  gapCents: number;
  figures: Record<string, unknown>;
  /** An overcharge's: how the reductions behind it settled (review M5). */
  settledBy?: ReductionSettlement;
  /** A shortfall's: its anchor is billed by a kept late capture's own invoice (#4324). */
  keptInvoiceBillsChange?: boolean;
  /** A shortfall's: another invoice for one of the changes is out (ALP-1125). */
  anotherInvoiceForChange?: boolean;
  /** An invoice found after its booking was cancelled (ALP-1198). */
  cancelledBeforeFound?: boolean;
  cardPaymentWrite?: CardPaymentWrite;
  /** An UNMATCHED_CASH task's: the booking held no card money to count it as (ALP-1198). */
  notCountedAsCardMoney?: boolean;
  createdByMemberId?: string;
}, within?: ReviewTaskTransaction): Promise<{ operationId: string; alreadyRaised: boolean }> {
  const db = within?.tx ?? prisma;
  const correlationKey = primaryInvoiceReviewCorrelationKey(input);
  const existing = await db.xeroSyncOperation.findFirst({
    where: {
      correlationKey,
      entityType: PRIMARY_INVOICE_REVIEW_ENTITY_TYPE,
      operationType: PRIMARY_INVOICE_REVIEW_OPERATION_TYPE,
    },
    select: { id: true },
  });
  if (existing) return { operationId: existing.id, alreadyRaised: true };

  const words = input.cancelledBeforeFound ? { ...input, keptCardCents: await keptCardCents(db, input.bookingId) } : input;
  const now = new Date();
  const created = await db.xeroSyncOperation.create({
    data: {
      direction: "OUTBOUND",
      entityType: PRIMARY_INVOICE_REVIEW_ENTITY_TYPE,
      operationType: PRIMARY_INVOICE_REVIEW_OPERATION_TYPE,
      localModel: "Booking",
      localId: input.bookingId,
      status: "FAILED",
      correlationKey,
      replayable: false,
      lastErrorCode: `PRIMARY_INVOICE_${input.kind}`,
      lastErrorMessage: redactSensitiveText(primaryInvoiceReviewMessage(words, within?.format ?? (await getClubFormat()))),
      requestPayload: sanitizeForJson({
        kind: input.kind,
        bookingId: input.bookingId,
        xeroInvoiceId: input.xeroInvoiceId,
        gapCents: input.gapCents,
        ...input.figures,
      }),
      createdByMemberId: input.createdByMemberId ?? null,
      startedAt: now,
      completedAt: now,
    },
    select: { id: true },
  });
  return { operationId: created.id, alreadyRaised: false };
}
