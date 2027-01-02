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
 *  - REFUND_NOTE_REFUSED (ALP-1294): a cancelled booking's invoice was raised
 *    with the card money its refund gave back on it, and the app would not
 *    queue that refund's credit note, so a person raises it.
 *  - CARD_MONEY_LEFT_OFF (ALP-1294): a cancelled booking's invoice was too small
 *    to hold all its card money: part was refunded, or more was taken, by a
 *    change the invoice does not show. A person puts Xero's bank right.
 *  - UNPROVEN_CARD_PAYMENT (ALP-1312, `INV-INT-058`): an officer's Retry found a
 *    payment of the card payment's amount on the invoice, and nothing shows the
 *    app sent it as that. The Retry took it as the card payment and sent none; a
 *    person checks. Not UNMATCHED_CASH, whose one task for the invoice may have
 *    been answered already about other money.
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
 * One per invoice and direction, and for an UNPROVEN_CARD_PAYMENT per payment: a
 * re-run of the check finds the first and raises no second.
 *
 * WHO BILLS A SHORTFALL (ALP-1257, owner decision 29 Dec 2026, `INV-PAY-136`).
 * While its task is open the app sends the invoice itself as soon as it can and
 * closes the task ({@link closeShortfallTasksForInvoice}, in the transaction
 * that queues the invoice). Once a PERSON has chosen Resolve, the app sends
 * nothing for it, ever ({@link resolvedByAPerson}). A task the app closed opens
 * again if its invoice stops being one the app can send.
 */
import { PaymentSource, Prisma } from "@prisma/client";

import type { ClubFormat } from "@/lib/club-format";
import { formatClubDate, type CalendarDate } from "@/lib/club-time";
import { getRemainingRefundableCents } from "@/lib/booking-payment-state";
import { getClubFormat } from "@/lib/club-format-settings";
import { bookingInvoiceReference } from "@/lib/xero-booking-invoice-reference";
import { LOOK_IN_XERO_FIRST, MARK_BEFORE_RAISING_FOR_CHANGES, withCard } from "@/lib/xero-supplementary-invoice-refusals";
import { prisma } from "@/lib/prisma";
import { redactSensitiveText } from "@/lib/redact-sensitive-json";
import { formatCents } from "@/lib/utils";
import { asRecord } from "@/lib/xero-json";
import { PRIMARY_INVOICE_REVIEW_CODES } from "@/lib/xero-operation-error-codes";
import { APP_CLOSED_TASK_REASON_PREFIX, APP_SENDS_INVOICE_REASON_PREFIX, isClosedByAppSendingInvoice, isResolvedInXero } from "@/lib/xero-operation-resolution";
import { sanitizeForJson } from "@/lib/xero-sync";

export const PRIMARY_INVOICE_REVIEW_ENTITY_TYPE = "REVIEW";
export const PRIMARY_INVOICE_REVIEW_OPERATION_TYPE = "PRIMARY_INVOICE_WORTH_GAP";

/**
 * An officer's task about something that stands in Xero, not a send that failed:
 * a FAILED, non-replayable `REVIEW` operation in one insert, for the reasons
 * above. One for its key, ever: an officer who resolved it has answered. One the
 * app closed (`closeStandingReviewTasks`) opens again. One still open has its words
 * brought up to date, and nobody is told twice. The caller holds the row the
 * key names, so two writers cannot both find none. Returns whether an officer is
 * told now.
 */
export async function raiseStandingReviewTask(tx: Prisma.TransactionClient, input: {
  code: string; correlationKey: string; localModel: string; localId: string; message: string; payload: Record<string, unknown>;
}): Promise<boolean> {
  const task = { entityType: PRIMARY_INVOICE_REVIEW_ENTITY_TYPE, operationType: input.code, correlationKey: input.correlationKey };
  const told = await tx.xeroSyncOperation.findFirst({ where: task, select: { id: true, manuallyResolvedAt: true, lastErrorMessage: true } });
  const lastErrorMessage = redactSensitiveText(input.message);
  const now = new Date();
  if (told) {
    if (!told.manuallyResolvedAt) {
      // Only its words: when it was raised, and where it sits in the list, stay as they were.
      if (told.lastErrorMessage !== lastErrorMessage) await tx.xeroSyncOperation.updateMany({ where: { id: told.id, manuallyResolvedAt: null }, data: { lastErrorMessage } });
      return false;
    }
    const { count } = await tx.xeroSyncOperation.updateMany({
      where: { id: told.id, manuallyResolvedById: null, manuallyResolvedReason: { startsWith: APP_CLOSED_TASK_REASON_PREFIX } },
      data: { manuallyResolvedAt: null, manuallyResolvedReason: null, lastErrorMessage, completedAt: now },
    });
    return count > 0;
  }
  await tx.xeroSyncOperation.create({
    data: {
      ...task, direction: "OUTBOUND", localModel: input.localModel, localId: input.localId, status: "FAILED", replayable: false,
      lastErrorCode: input.code, lastErrorMessage, requestPayload: sanitizeForJson(input.payload),
      startedAt: now, completedAt: now,
    },
    select: { id: true },
  });
  return true;
}

const openTasksOf = (code: string, correlationKeys: readonly string[]) =>
  ({ entityType: PRIMARY_INVOICE_REVIEW_ENTITY_TYPE, operationType: code, correlationKey: { in: [...correlationKeys] }, manuallyResolvedAt: null }) satisfies Prisma.XeroSyncOperationWhereInput;

/** Which of these keys have such a task that nobody has closed. */
export async function openStandingReviewTasks(db: Pick<Prisma.TransactionClient, "xeroSyncOperation">, { code, correlationKeys }: { code: string; correlationKeys: readonly string[] }): Promise<ReadonlySet<string>> {
  if (correlationKeys.length === 0) return new Set();
  const open = await db.xeroSyncOperation.findMany({ where: openTasksOf(code, correlationKeys), select: { correlationKey: true } });
  return new Set(open.flatMap(({ correlationKey }) => correlationKey ?? []));
}

/** Closes such tasks where the app finds nothing left to do, in the transaction that settled it. One already closed, by an officer or the app, is left as it is. */
export async function closeStandingReviewTasks(tx: Prisma.TransactionClient, { code, correlationKeys, why }: { code: string; correlationKeys: readonly string[]; why: string }): Promise<void> {
  if (correlationKeys.length === 0) return;
  await tx.xeroSyncOperation.updateMany({
    where: openTasksOf(code, correlationKeys),
    data: { manuallyResolvedAt: new Date(), manuallyResolvedById: null, manuallyResolvedReason: `${APP_CLOSED_TASK_REASON_PREFIX}: ${why}` },
  });
}

/** An invoice as such a task names it. The redactor blanks a whole message over a number that reads like a phone or account number, so the Xero id stands in for one. */
export const invoiceShownAs = ({ id, number }: { id: string; number: string | null }) => (number && redactSensitiveText(number) === number ? number : id);

export type PrimaryInvoiceReviewKind = keyof typeof PRIMARY_INVOICE_REVIEW_CODES;
/** The booking's own card payment on an invoice an officer named: on it by this run or an earlier one, or not known to be. Left out where the app put none there. */
export type CardPaymentWrite = "recorded" | "failed";

/** The transaction a task commits with, and the club format its caller read before opening it. */
export type ReviewTaskTransaction = { tx: Prisma.TransactionClient; format: ClubFormat };

/** The task's own key: one per booking, invoice and direction, and (ALP-1312) per payment for an UNPROVEN_CARD_PAYMENT: an answer about one payment says nothing of the next. */
export function primaryInvoiceReviewCorrelationKey(input: {
  bookingId: string;
  xeroInvoiceId: string;
  kind: PrimaryInvoiceReviewKind;
  xeroPaymentId?: string;
}): string {
  return `primary-invoice-review:${input.kind.toLowerCase()}:${input.bookingId}:${input.xeroInvoiceId}${input.xeroPaymentId ? `:${input.xeroPaymentId}` : ""}`;
}

interface PrimaryInvoiceReviewWording {
  kind: PrimaryInvoiceReviewKind;
  bookingId: string;
  gapCents: number;
  /** An overcharge's: how the reductions behind it settled (review M5). */
  settledBy?: ReductionSettlement;
  /** #4324 (`INV-PAY-144`): the change that would carry a shortfall is billed by a kept late capture's own invoice. */
  keptInvoiceBillsChange?: boolean;
  /** ALP-1125, ALP-1154: another invoice for one of the changes is on its way, was sent, failed and may be retried (ALP-1257), or may be in Xero unanswered, or was marked by an officer as theirs (ALP-1225), so it may bill part of a shortfall. */
  anotherInvoiceForChange?: boolean;
  /** ALP-1257: a card payment already captured holds a shortfall, so the invoice the app would have raised for it would have been recorded paid. */
  cardAlreadyTaken?: boolean;
  /** ALP-1198 (`INV-INT-058`): an invoice Xero never answered for, found there by an officer after the booking was cancelled. */
  cancelledBeforeFound?: boolean;
  /** ALP-1294: the booking was cancelled while the app was raising the invoice; `gapCents` is what is still due on it. */
  cancelledWhileRaised?: boolean;
  /** With `cancelledBeforeFound` or `cancelledWhileRaised`: the card money the club still holds for the booking, which belongs on that invoice. */
  keptCardCents?: number;
  /** With `cancelledWhileRaised`: the account credit the club kept, which the app will not allocate to that invoice itself. */
  keptCreditCents?: number;
  cardPaymentWrite?: CardPaymentWrite;
  /** An UNMATCHED_CASH task's: the booking held no card money to count it as (ALP-1198). */
  notCountedAsCardMoney?: boolean;
  /** An UNPROVEN_CARD_PAYMENT task's (ALP-1312): that payment's date in Xero, which tells it from another of the same amount. Left out where Xero gave none. */
  xeroPaymentDate?: CalendarDate;
}

/**
 * ALP-1257: how every shortfall's task ends. The app may send the invoice at any
 * time while the task is open, so a person who will bill it by hand resolves the
 * task BEFORE they bill: the other order could bill the member twice. Each task
 * also says whether the app can still become able to, so nobody waits for an
 * invoice that never comes.
 */
const RESOLVE_BEFORE_BILLING =
  "To bill it by hand, choose Resolve (fixed in Xero) FIRST and bill it after that: once this task is resolved, the app sends nothing for it. If nothing is due, choose Resolve as well.";
const appSendsItOnlyIf = (obstacleEnds: string) =>
  `While this task is open, the app sends the invoice for this shortfall itself, and closes this task, but only if ${obstacleEnds}. Voiding an invoice in Xero does not count. In any other case, or if the booking is cancelled, it sends nothing, so do not wait for it. ${RESOLVE_BEFORE_BILLING}`;
const APP_NEVER_SENDS_IT = `The app cannot send an invoice for this shortfall, so do not wait for one. ${RESOLVE_BEFORE_BILLING}`;

/** What the treasurer reads in the panel. Plain figures, no member details. */
export function primaryInvoiceReviewMessage(input: PrimaryInvoiceReviewWording, format: ClubFormat): string {
  const text = gapSentence(input, format);
  return input.kind === "UNDERBILLED" && input.cardAlreadyTaken ? withCard(text) : text;
}

function gapSentence(input: PrimaryInvoiceReviewWording, format: ClubFormat): string {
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
  if (input.kind === "UNPROVEN_CARD_PAYMENT") {
    return `Please check a payment on the primary Xero invoice of ${reference}. The booking's card payment of ${amount} had not been recorded there. When an officer pressed Retry, the invoice already held a payment of ${amount}${input.xeroPaymentDate ? ` dated ${formatClubDate(input.xeroPaymentDate, format)}` : ""}, and the app cannot prove that it is this card payment. The app took it as the card payment, closed the invoice's own operation and recorded no other. It may be the card payment typed in by hand, and then nothing is wrong. If it is separate money, such as a bank transfer or another card payment, this card payment is missing from Xero: record ${amount} from the Stripe account on the invoice by hand. If the invoice has no room for it, the member has paid too much: refund the extra or keep it as the member's credit. Then choose Resolve (fixed in Xero).`;
  }
  if (input.kind === "REFUND_NOTE_REFUSED") {
    return `The booking of ${reference} was cancelled, and its primary Xero invoice carries the whole card payment, ${amount} of which was refunded. The app did not queue that refund's credit note: a refund note on this payment was settled by hand, and the app cannot tell what it covers. Check in Xero whether a credit note for the ${amount} is there. If not, raise it against the invoice and record its refund from the Stripe account. Then choose Resolve (fixed in Xero).`;
  }
  if (input.kind === "CARD_MONEY_LEFT_OFF") {
    return `The booking of ${reference} was cancelled, and its primary Xero invoice was too small to hold all of its card money: ${amount} is not on it. Either that much was refunded for a change made before the invoice, and then a refund credit note in Xero may take it out although it never went in, or more was paid for a change made while the invoice was being raised. Compare the card payments and refunds in Stripe with the payments on this booking's invoice, receipts and credit notes in Xero, and put the ${amount} right there. Then choose Resolve (fixed in Xero).`;
  }
  if (input.cancelledWhileRaised) {
    const cancelled = `The booking of ${reference} was cancelled before the app had finished raising its primary Xero invoice, so the cancellation found no invoice to clear. The invoice is now in Xero with ${amount} still due, and nothing more is owed on the booking.`;
    const dueCents = Math.abs(input.gapCents);
    const allocateCents = Math.min(input.keptCreditCents ?? 0, dueCents);
    if (!input.keptCardCents && allocateCents === 0) return `${cancelled} Void the invoice if nothing is paid on it; otherwise credit the ${amount}. Then choose Resolve (fixed in Xero).`;
    const payment = input.cardPaymentWrite === "failed" ? " Its card payment is not confirmed yet: press Retry on this invoice's own operation first." : "";
    const kept = [
      input.keptCardCents ? `${formatCents(input.keptCardCents, format)} of the card payment` : null,
      allocateCents > 0 ? `${formatCents(input.keptCreditCents!, format)} of the account credit that paid for it` : null,
    ].filter(Boolean).join(" and ");
    const allocated = formatCents(allocateCents, format);
    const allocate = allocateCents > 0 ? ` In Xero, allocate ${allocated} to this invoice from the member's own credit notes, more than one if needed; raise a new one only for what they do not hold.` : "";
    const restCents = dueCents - allocateCents;
    const credit = restCents === 0 ? "" : allocateCents > 0 ? ` Then credit the other ${formatCents(restCents, format)}, which the member does not owe.` : ` Credit the ${amount} in Xero.`;
    return `${cancelled} The club kept ${kept}, and that money belongs on this invoice, so do not void it.${payment}${allocate}${credit} Then choose Resolve (fixed in Xero).`;
  }
  if (input.cancelledBeforeFound && input.keptCardCents) {
    const kept = formatCents(input.keptCardCents, format);
    const ifNot = input.cardPaymentWrite === "failed" ? "; if not, press Retry on this invoice's own operation first"
      : input.cardPaymentWrite === "recorded" ? "" : "; if not, put the payments right in Xero by hand first";
    return `The app had no record of the primary invoice of ${reference}, and an officer has since given its number: it is in Xero for ${amount}. The booking was cancelled before the app knew of that invoice, so nothing has cleared it. The app's records show the club kept ${kept} of the card payment, and that money belongs on this invoice, so do not void the invoice. Check that Xero shows the card payment on it${ifNot}. Then credit only what is above ${kept} and the member does not owe (keep less if a refund is still on its way), and choose Resolve (fixed in Xero).`;
  }
  if (input.cancelledBeforeFound) {
    return `The app had no record of the primary invoice of ${reference}, and an officer has since given its number: it is in Xero for ${amount}. The booking was cancelled before the app knew of that invoice, so nothing has cleared it. Check in Xero whether any of it is still due, and void or credit what is not, then choose Resolve (fixed in Xero).`;
  }
  if (input.kind === "UNDERBILLED" && input.keptInvoiceBillsChange) {
    return `The primary Xero invoice for ${reference} bills ${amount} less than the booking is worth: the booking was changed while the invoice was being raised, and the change that would carry the difference is already billed by the Xero invoice for a late card payment the club kept. Check both invoices in Xero: only the part of ${amount} that invoice does not already bill is still due. ${appSendsItOnlyIf("the late card payment's invoice is withdrawn before it reaches Xero, or finishes with no invoice there")}`;
  }
  if (input.kind === "UNDERBILLED" && input.anotherInvoiceForChange) {
    return `The primary Xero invoice for ${reference} bills ${amount} less than the booking is worth: the booking was changed while the invoice was being raised, and another Xero invoice for one of those changes is on its way, was already sent, failed and may still be retried, may be in Xero from an attempt Xero never answered, or was marked by an officer resolved or non-replayable because that part is theirs to bill. ${LOOK_IN_XERO_FIRST} If one is on its way, wait for it to finish. ${MARK_BEFORE_RAISING_FOR_CHANGES} Then check Xero for that invoice: only the part of ${amount} it does not cover is still due. ${appSendsItOnlyIf("every other invoice for those changes is withdrawn before it reaches Xero, or finishes with no invoice there, and an officer marked none of them")} Once you have billed it, mark every failed operation for those changes resolved too.`;
  }
  return input.kind === "OVERBILLED"
    ? `The primary Xero invoice for ${reference} bills ${amount} more than the booking is worth: the booking was changed while the invoice was being raised. ${settledSentence(input.settledBy, format)}Check the invoice and raise a credit note for ${amount} in Xero if one is due, then choose Resolve (fixed in Xero).`
    : `The primary Xero invoice for ${reference} bills ${amount} less than the booking is worth: the booking was changed while the invoice was being raised, and no change could carry the difference. Check the invoice in Xero to see whether the ${amount} is due. ${APP_NEVER_SENDS_IT}`;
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

type ReviewTaskKey = { kind: PrimaryInvoiceReviewKind; bookingId: string; xeroInvoiceId: string; xeroPaymentId?: string };
type ReviewTaskStore = Pick<Prisma.TransactionClient, "xeroSyncOperation">;

const REVIEW_TASK_SELECT = {
  id: true,
  manuallyResolvedAt: true,
  manuallyResolvedById: true,
  manuallyResolvedReason: true,
  lastErrorMessage: true,
  responsePayload: true,
} as const satisfies Prisma.XeroSyncOperationSelect;

type ReviewTaskRow = Prisma.XeroSyncOperationGetPayload<{ select: typeof REVIEW_TASK_SELECT }>;

/** The rows a task may be. Two runs racing the raise could leave a second, so every read takes them all. */
const reviewTaskWhere = (input: ReviewTaskKey) => ({
  correlationKey: primaryInvoiceReviewCorrelationKey(input),
  entityType: PRIMARY_INVOICE_REVIEW_ENTITY_TYPE,
  operationType: PRIMARY_INVOICE_REVIEW_OPERATION_TYPE,
});

/** ALP-1257: `measuredOn` where a shortfall has no stored figures (`reviewUnstoredRelink`), so the app never bills it. */
export const MEASURED_ON_WORTH_NOW = "worth-now";

/**
 * ALP-1257: the figure `true` on a shortfall's task that no change can carry, so
 * the app never bills it. Which edits raced the create, and which of those had a
 * review of their own, is settled by the time the task is raised.
 */
export const NO_CHANGE_CARRIES_SHORTFALL = "noChangeCarriesShortfall";

/** ALP-1257: a booking a shortfall's open task may still be billed on: nothing new is billed on a cancelled or deleted one. */
export const SHORTFALL_BILLABLE_BOOKING = { status: { not: "CANCELLED" }, deletedAt: null } as const satisfies Prisma.BookingWhereInput;

/** ALP-1257: a task only the app's own close, or nobody, has closed: the guard on every write that closes or reopens one. */
const NOT_RESOLVED_BY_A_PERSON = {
  OR: [{ manuallyResolvedAt: null }, { manuallyResolvedById: null, manuallyResolvedReason: { startsWith: APP_SENDS_INVOICE_REASON_PREFIX } }],
} satisfies Prisma.XeroSyncOperationWhereInput;

/** ALP-1257: a person pressed Resolve, so the shortfall is theirs, billed or not. The app's own close is not that. */
export function resolvedByAPerson(task: Pick<ReviewTaskRow, "manuallyResolvedAt" | "manuallyResolvedById" | "manuallyResolvedReason">): boolean {
  return isResolvedInXero(task) && !isClosedByAppSendingInvoice(task);
}

/**
 * ALP-1257: whether the app may still bill the shortfall this task is for. The
 * scheduled run's query leaves out the same ones
 * (`xero-primary-invoice-shortfall-sweep.ts`): a task a person resolved, one no
 * change can carry, one measured on the worth of the day, and one on a cancelled
 * or deleted booking. An overcharge's task is no shortfall. A person may resolve
 * it, or the app close it, while its caller decides, so it is read afresh.
 */
export async function appMayStillBillShortfall(taskId: string): Promise<boolean> {
  const task = await prisma.xeroSyncOperation.findUnique({ where: { id: taskId }, select: { ...REVIEW_TASK_SELECT, lastErrorCode: true, localId: true, requestPayload: true } });
  if (!task?.localId || task.lastErrorCode !== PRIMARY_INVOICE_REVIEW_CODES.UNDERBILLED || resolvedByAPerson(task)) return false;
  const figures = asRecord(task.requestPayload);
  if (figures?.measuredOn === MEASURED_ON_WORTH_NOW || figures?.[NO_CHANGE_CARRIES_SHORTFALL] === true) return false;
  return (await prisma.booking.count({ where: { id: task.localId, ...SHORTFALL_BILLABLE_BOOKING } })) > 0;
}

/** The invoice operation the app closed this task for, or null. */
export function invoiceOperationSentForTask(task: Pick<ReviewTaskRow, "responsePayload">): string | null {
  const id = asRecord(task.responsePayload)?.queueOperationId;
  return typeof id === "string" ? id : null;
}

/** Every task raised for this invoice and direction, oldest first. */
export async function findPrimaryInvoiceReviewTasks(input: ReviewTaskKey, store: ReviewTaskStore = prisma): Promise<ReviewTaskRow[]> {
  return store.xeroSyncOperation.findMany({ where: reviewTaskWhere(input), orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: REVIEW_TASK_SELECT });
}

/** What a task the app closed says, in its place in the panel. */
function sentByTheAppMessage(input: { bookingId: string; gapCents: number; queueOperationId: string }, format: ClubFormat): string {
  return `The primary Xero invoice for ${bookingInvoiceReference(input.bookingId)} bills ${formatCents(input.gapCents, format)} less than the booking is worth, and the app sends the invoice for that shortfall itself, as Xero operation ${input.queueOperationId}. Do not bill it by hand. If that operation fails, retry it in Xero Operations. If it can no longer be sent, this task opens again and says what to do, unless the booking has been cancelled.`;
}

/** The card money the club still holds for a booking, as its Payment records it. */
async function keptCardCents(db: Pick<Prisma.TransactionClient, "payment">, bookingId: string): Promise<number> {
  const payment = await db.payment.findUnique({ where: { bookingId }, select: { source: true, status: true, amountCents: true, refundedAmountCents: true } });
  return payment && (payment.source ?? PaymentSource.STRIPE) === PaymentSource.STRIPE ? getRemainingRefundableCents(payment) : 0;
}

/**
 * ALP-1257 (`INV-PAY-136`): CLOSES THE SHORTFALL'S TASK FOR THE INVOICE THE APP
 * QUEUED, naming it. Called in the transaction that queues that invoice, under
 * the anchors' keys, and it takes no key of its own: the guarded `updateMany` is
 * the claim against a person's Resolve, whose own write carries the same guard.
 * Whichever commits first wins; PostgreSQL asks the loser's guard again once it
 * has waited for the row. Answers the id of a task a person resolved, and the
 * caller must then queue nothing (roll back); null where the shortfall is the
 * app's to send, whether or not a task was ever raised.
 */
export async function closeShortfallTasksForInvoice(
  store: ReviewTaskStore,
  input: { bookingId: string; xeroInvoiceId: string; gapCents: number; queueOperationId: string },
  format: ClubFormat,
): Promise<{ resolvedTaskId: string | null }> {
  const key = { kind: "UNDERBILLED", bookingId: input.bookingId, xeroInvoiceId: input.xeroInvoiceId } as const;
  const tasks = await findPrimaryInvoiceReviewTasks(key, store);
  const resolved = tasks.find(resolvedByAPerson);
  if (resolved) return { resolvedTaskId: resolved.id };
  const [first] = tasks;
  if (!first || tasks.every((task) => isResolvedInXero(task) && invoiceOperationSentForTask(task) === input.queueOperationId)) return { resolvedTaskId: null };
  const closed = await store.xeroSyncOperation.updateMany({
    where: { id: { in: tasks.map((task) => task.id) }, status: "FAILED", ...NOT_RESOLVED_BY_A_PERSON },
    data: {
      manuallyResolvedAt: new Date(),
      manuallyResolvedById: null,
      manuallyResolvedReason: `${APP_SENDS_INVOICE_REASON_PREFIX}, as Xero operation ${input.queueOperationId}. Do not bill it by hand.`,
      lastErrorMessage: redactSensitiveText(sentByTheAppMessage(input, format)),
      responsePayload: { queueOperationId: input.queueOperationId },
    },
  });
  return { resolvedTaskId: closed.count === tasks.length ? null : first.id };
}

/**
 * Raises the task, or answers with the one an earlier run raised.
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
 *
 * AN EARLIER ONE. An overcharge's task, and one for cash on a named invoice,
 * is answered as it stands. So is a SHORTFALL'S a person resolved: it is never
 * opened again (ALP-1257). A shortfall's open task is brought up to date where
 * its words have changed, and one the app closed for an invoice it can no
 * longer send is OPENED AGAIN, so the treasurer is told; both writes carry the
 * guard a person's Resolve would lose, or win, on.
 *
 * With `within`, the task commits with its caller's transaction or not at all.
 * A shortfall's caller there holds the anchors' keys, so no invoice is queued
 * between its last look and this write. Without one, two runs racing past the
 * lookup could each write a task: the panel groups them by correlation key, and
 * every write above takes all of them.
 */
export async function raisePrimaryInvoiceReviewTask(
  input: PrimaryInvoiceReviewWording & { xeroInvoiceId: string; xeroPaymentId?: string; figures: Record<string, unknown>; createdByMemberId?: string },
  within?: ReviewTaskTransaction,
): Promise<{ operationId: string; alreadyRaised: boolean }> {
  const db = within?.tx ?? prisma;
  const tasks = await findPrimaryInvoiceReviewTasks(input, db);
  const [task] = tasks;
  const standing = input.kind === "UNDERBILLED" ? tasks.find(resolvedByAPerson) : task;
  if (standing) return { operationId: standing.id, alreadyRaised: true };

  const words = input.cancelledBeforeFound || input.cancelledWhileRaised ? { ...input, keptCardCents: await keptCardCents(db, input.bookingId) } : input;
  const now = new Date();
  const told = {
    lastErrorCode: PRIMARY_INVOICE_REVIEW_CODES[input.kind],
    lastErrorMessage: redactSensitiveText(primaryInvoiceReviewMessage(words, within?.format ?? (await getClubFormat()))),
    requestPayload: sanitizeForJson({
      kind: input.kind,
      bookingId: input.bookingId,
      xeroInvoiceId: input.xeroInvoiceId,
      gapCents: input.gapCents,
      ...input.figures,
    }),
  };
  if (task) {
    // The first run to find every one closed is the one that tells the treasurer.
    const reopens = tasks.every(isResolvedInXero);
    if (tasks.every((row) => !isResolvedInXero(row) && row.lastErrorMessage === told.lastErrorMessage)) return { operationId: task.id, alreadyRaised: true };
    const written = await db.xeroSyncOperation.updateMany({
      where: { id: { in: tasks.map((row) => row.id) }, status: "FAILED", ...NOT_RESOLVED_BY_A_PERSON },
      data: {
        ...told,
        ...(tasks.some(isResolvedInXero) ? { manuallyResolvedAt: null, manuallyResolvedReason: null, responsePayload: Prisma.DbNull, completedAt: now } : {}),
      },
    });
    return { operationId: task.id, alreadyRaised: !reopens || written.count === 0 };
  }

  const created = await db.xeroSyncOperation.create({
    data: {
      direction: "OUTBOUND",
      entityType: PRIMARY_INVOICE_REVIEW_ENTITY_TYPE,
      operationType: PRIMARY_INVOICE_REVIEW_OPERATION_TYPE,
      localModel: "Booking",
      localId: input.bookingId,
      status: "FAILED",
      correlationKey: primaryInvoiceReviewCorrelationKey(input),
      replayable: false,
      ...told,
      createdByMemberId: input.createdByMemberId ?? null,
      startedAt: now,
      completedAt: now,
    },
    select: { id: true },
  });
  return { operationId: created.id, alreadyRaised: false };
}
