/**
 * ALP-1300: a booking invoice saved in Xero without its card payment on record.
 * Its row stays PARTIAL, where Xero Operations offers the payment's repair
 * (`xero-partial-invoice-retry.ts`), whatever failed after the link, and names
 * the booking whose later steps (the applied credit's allocation, the worth
 * check) the repair runs again before it pays.
 *
 * That the payment is missing is known from two places. The run that met it
 * writes the PARTIAL row here. Where that write is itself lost (the database is
 * down, the process dies), the row ends FAILED with nothing about the payment,
 * so the link's own record (`cardPaymentAtLink`) sends the replay back here
 * rather than letting it close the row as done.
 *
 * A payment Xero never answered may be there (`INV-INT-058`), so every write
 * here keeps saying so: its row is one nothing but an officer sends again.
 */
import type { XeroSyncOperation } from "@prisma/client";
import type { Payment as XeroPayment } from "xero-node";
import { ORGANISER_COMBINED_INVOICE_PLACE_MESSAGE, ORGANISER_COMBINED_INVOICE_PLACE_REFUSAL } from "@/lib/organiser-billing";
import { prisma } from "@/lib/prisma";
import { LEDGER_ROWS_OLDEST_FIRST } from "@/lib/payment-ledger-order";
import { providerAmountToCents } from "@/lib/money-provider-amount";
import { cancelledBookingNoInvoiceReason, isCancelledBookingNoInvoiceRefusal } from "@/lib/xero-cancelled-booking-invoice-copy";
import { readXeroInvoice } from "@/lib/xero-invoice-balance";
import { CARD_PAYMENT_NOT_CHECKED_MESSAGE, CardPaymentNotConfirmedError, cardPaymentGone, cardPaymentNotChecked } from "@/lib/xero-card-payment-not-confirmed";
import { raisePrimaryInvoiceReviewTask } from "@/lib/xero-primary-invoice-review-task";
import { primaryInvoiceStripePaymentReference } from "@/lib/xero-primary-invoice-fee-gap";
import type { CalendarDate } from "@/lib/club-time";
import { xeroCalendarDate } from "@/lib/xero-provider-dates";
import { ADDITIONAL_CAPTURE_PAYMENT_ROLE } from "@/lib/additional-capture-receipt-link";
import { CREDIT_RELEASE_PAYMENT_LOCAL_MODEL, CREDIT_RELEASE_PAYMENT_ROLE } from "@/lib/credit-release-payment-link";
import { isLiveXeroPaymentStatus } from "@/lib/xero-payment-status";
import { recoveredPrimaryInvoicePaymentLinks } from "@/lib/xero-primary-invoice-payment-link";
import { recordedRepairPayment } from "@/lib/xero-partial-invoice-repair-amount";
import { asArray, asRecord, createLeftNothingInXero, readNumber, readString } from "@/lib/xero-json";
import { endedWithoutAnAnswer, XERO_WRITE_UNANSWERED_ERROR_CODE } from "@/lib/xero-operation-error-codes";
import type { XeroOperationClaim } from "@/lib/xero-operation-outcome-guard";
import { parsePrimaryInvoiceFeeAtLink, paymentsOnNamedInvoiceBeforeLink, primaryCashIntentsAtLink, type PrimaryInvoiceFeeAtLink } from "@/lib/xero-primary-invoice-fee-at-link";
import { XERO_REQUEST_TIME_LIMIT_MS, XeroRequestTimedOutError } from "@/lib/xero-request-time-limit";
import { completeXeroSyncOperation, type XeroSyncOperationCompletion } from "@/lib/xero-sync";
import { namedXeroErrorCode, unfinishedStepsMessage, xeroSyncErrorFields } from "@/lib/xero-sync-error-text";

const UNFINISHED = "The card payment was not recorded and the invoice checks did not finish.";

type LinkedInvoice = Pick<XeroSyncOperationCompletion, "xeroObjectType" | "xeroObjectId" | "xeroObjectNumber" | "xeroObjectUrl" | "extraLinks">;

/** The error a write ended at the time limit throws, for a row that kept only its code. */
const unansweredWrite = () => new XeroRequestTimedOutError(XERO_REQUEST_TIME_LIMIT_MS, true);
/** That error for a row a Retry stopped on again: Xero did answer one whose payment only could not be looked for (ALP-1312), and its words stay. */
const stillUnproven = (storedMessage: string | null | undefined) => (storedMessage?.includes(CARD_PAYMENT_NOT_CHECKED_MESSAGE) ? cardPaymentNotChecked(undefined) : unansweredWrite());
const wentUnanswered = (error: unknown) => namedXeroErrorCode(error) === XERO_WRITE_UNANSWERED_ERROR_CODE;

/** What the link records of the card payment: nothing where no error was met. */
export function cardPaymentAtLink(paymentError: unknown): PrimaryInvoiceFeeAtLink["cardPaymentAtLink"] {
  if (!paymentError) return undefined;
  return wentUnanswered(paymentError) ? "unanswered" : "failed";
}

const cardPaymentEndedAtLink = (requestPayload: unknown, xeroInvoiceId: string) =>
  parsePrimaryInvoiceFeeAtLink(requestPayload, xeroInvoiceId)?.cardPaymentAtLink;

/**
 * THE test for a card payment that may be in Xero though the app recorded none:
 * the row's last run ended without an answer (a time limit, or a dead worker),
 * or the link says the create's own payment did. Such a row keeps saying so when
 * its Retry stops first.
 */
export function cardPaymentMayBeInXero(operation: Pick<XeroSyncOperation, "lastErrorCode" | "requestPayload">, invoiceId: string): boolean {
  return endedWithoutAnAnswer(operation.lastErrorCode) || cardPaymentEndedAtLink(operation.requestPayload, invoiceId) === "unanswered";
}

/**
 * What a PARTIAL repair's give-back records. Where a write of the row's may be in
 * Xero (`mayBeInXero`), a later error never takes that code's place: it is added
 * after the time-out's words, so Retry all still leaves the row to an officer.
 */
export function repairFailureFields(error: unknown, mayBeInXero: boolean, storedMessage?: string | null): ReturnType<typeof xeroSyncErrorFields> {
  const failure = xeroSyncErrorFields(error);
  // ALP-1312: nor after the look that followed an answered write, which says itself whether the payment may be there.
  if (!mayBeInXero || wentUnanswered(error) || error instanceof CardPaymentNotConfirmedError) return failure;
  const timeout = xeroSyncErrorFields(stillUnproven(storedMessage));
  return { ...timeout, lastErrorMessage: `${timeout.lastErrorMessage}${stoppedRetry(failure)}` };
}

const stoppedRetry = (failure: { lastErrorMessage: string }) => ` The last Retry stopped here: ${failure.lastErrorMessage}`;

/** `unproven`: of the card payment's cents, and nothing shows the app sent it as that ({@link closingOnRepairPayment}); `date` is then its date in Xero. */
type RepairPayment = { paymentId: string; amountCents: number; reference?: string; unproven?: boolean; date?: CalendarDate; extraLinks?: LinkedInvoice["extraLinks"] };
type LiveXeroPayment = XeroPayment & { paymentID: string };

/** The payments that count on an invoice, read from Xero now: one call, outside any transaction. */
async function livePaymentsInXero(invoiceId: string): Promise<LiveXeroPayment[]> {
  const invoice = await readXeroInvoice(invoiceId);
  return (invoice.payments ?? []).filter((candidate): candidate is LiveXeroPayment => Boolean(candidate.paymentID) && isLiveXeroPaymentStatus(candidate.status));
}

const isOfCents = (candidate: LiveXeroPayment, amountCents: number) => providerAmountToCents(candidate.amount) === amountCents;

/** Of the booking's own card payments there, the one of these exact cents, or undefined where there are none of its own. */
function cardPaymentOfCents(ours: LiveXeroPayment[], amountCents: number): LiveXeroPayment | undefined {
  const match = ours.find((candidate) => isOfCents(candidate, amountCents));
  if (!match && ours.length > 0) throw new Error("This booking's card payment is on the invoice in Xero for a different amount. The app recorded nothing. Check the invoice.");
  return match;
}

/**
 * The payment a PARTIAL repair must not send again, or null. A booking's card
 * payment is looked for on the invoice in Xero before anything is sent, whatever
 * its last error was: a dropped connection or a 5xx may have made it too. It is
 * known by the references the app sent it under, or as the payment the repair's
 * own operation recorded. A look that fails throws, so nothing is paid on it.
 *
 * ALP-1312: otherwise one live there of the card payment's exact cents, whether or
 * not the sync has linked it yet, is taken as `unproven`: a card payment typed in
 * by hand and a bank transfer look the same. So the row closes on it, never sending
 * a second, and finance is asked, whether Xero refused the app's own payment or
 * never answered it.
 *
 * #4256: an extra invoice's is read from the link an earlier run recorded.
 */
export async function findRepairPayment(
  operation: Pick<XeroSyncOperation, "localModel" | "localId" | "requestPayload">,
  repair: { invoiceId: string; linkRole: string; amountCents: number; reference: string; idempotencyKey: string },
): Promise<RepairPayment | null> {
  const { invoiceId, linkRole } = repair;
  const { localModel, localId } = operation as { localModel: string; localId: string };
  if (localModel === "Payment") return findCardPaymentInXero(localId, operation.requestPayload, repair);
  const links = await prisma.xeroObjectLink.findMany({
    where: { localModel, localId, xeroObjectType: "PAYMENT", role: linkRole, active: true, metadata: { path: ["invoiceId"], equals: invoiceId } },
    select: { xeroObjectId: true, xeroObjectType: true, role: true, metadata: true },
  });
  return recordedRepairPayment(links, repair);
}

/**
 * ALP-1312 (`INV-INT-058`): what a Retry asks once Xero has answered the card
 * payment it sent, before anything is linked: is that payment on the invoice,
 * live, at these cents? Xero can repeat its first answer under the payment's key
 * for some minutes, so the answer may name one deleted since. An invoice that
 * cannot be read leaves the payment as one that may be in Xero, for the next
 * Retry to find by its reference. Undefined for an extra invoice, whose repair does
 * not look in Xero.
 */
export function confirmRepairPayment(localModel: string | null, repair: { invoiceId: string; amountCents: number }): ((paymentId: string) => Promise<void>) | undefined {
  if (localModel !== "Payment") return undefined;
  return async (paymentId) => {
    const live = await livePaymentsInXero(repair.invoiceId).catch((error: unknown) => {
      throw cardPaymentNotChecked(error);
    });
    if (!cardPaymentOfCents(live.filter((candidate) => candidate.paymentID === paymentId), repair.amountCents)) throw cardPaymentGone();
  };
}

/** What a Retry that closed on an unproven payment says. */
export const UNPROVEN_CARD_PAYMENT_CLOSED_MESSAGE =
  "The invoice in Xero already holds a payment of this amount, so the app recorded no other and closed the operation. It could not prove that it is this card payment: the review operation for it in Xero Operations says what to check.";

/**
 * ALP-1312: before a Retry closes on a payment already in Xero, asks finance to
 * check it where nothing shows it is the card payment, so no row closes on one
 * with nobody told; a Retry that runs again on that payment raises no second task. Returns what
 * the Retry says once closed.
 */
export async function closingOnRepairPayment(localPaymentId: string, xeroInvoiceId: string, recorded: RepairPayment, createdByMemberId?: string): Promise<string> {
  if (!recorded.unproven) return "The payment was already recorded in Xero; closed the operation without paying again.";
  const { bookingId } = await prisma.payment.findUniqueOrThrow({ where: { id: localPaymentId }, select: { bookingId: true } });
  await raisePrimaryInvoiceReviewTask({ kind: "UNPROVEN_CARD_PAYMENT", bookingId, xeroInvoiceId, gapCents: recorded.amountCents, xeroPaymentId: recorded.paymentId, xeroPaymentDate: recorded.date, figures: { xeroPaymentId: recorded.paymentId }, createdByMemberId });
  return UNPROVEN_CARD_PAYMENT_CLOSED_MESSAGE;
}

/** The roles of the other writers that pay a primary invoice under a capture's own `Stripe <intent>` reference. */
const OTHER_CARD_PAYMENT_ROLES = [CREDIT_RELEASE_PAYMENT_ROLE, ADDITIONAL_CAPTURE_PAYMENT_ROLE];

/** Of these Xero payments, the ones another writer linked as its own, whether or not that link is still active: it still says who made it. */
async function paymentsOfOtherWriters(paymentIds: string[]): Promise<Set<string>> {
  if (paymentIds.length === 0) return new Set();
  const links = await prisma.xeroObjectLink.findMany({
    where: { xeroObjectType: "PAYMENT", xeroObjectId: { in: paymentIds }, role: { in: OTHER_CARD_PAYMENT_ROLES } },
    select: { xeroObjectId: true },
  });
  return new Set(links.map((link) => link.xeroObjectId));
}

/**
 * ALP-1312: whether another writer of the booking's card money sent a payment like
 * this one and never heard what became of it. A credit release's or a later capture's can go
 * under the same reference, so the one on the invoice may be theirs. Both are
 * kept on the capture's own ledger row.
 */
async function mayBeAnotherWriters(captureIds: string[], invoiceId: string, match: LiveXeroPayment, amountCents: number): Promise<boolean> {
  const sends = await prisma.xeroSyncOperation.findMany({
    where: { direction: "OUTBOUND", entityType: "PAYMENT", localModel: CREDIT_RELEASE_PAYMENT_LOCAL_MODEL, localId: { in: captureIds }, xeroObjectId: null },
    select: { requestPayload: true, responsePayload: true },
  });
  return sends.some((row) => {
    if (createLeftNothingInXero(row.responsePayload)) return false;
    const sent = asRecord(asArray(asRecord(row.requestPayload)?.payments)[0]);
    return readString(asRecord(sent?.invoice)?.invoiceID) === invoiceId && readString(sent?.reference) === match.reference && providerAmountToCents(readNumber(sent?.amount)) === amountCents;
  });
}

async function findCardPaymentInXero(
  paymentId: string,
  requestPayload: unknown,
  repair: { invoiceId: string; amountCents: number; reference: string; idempotencyKey: string },
): Promise<RepairPayment | null> {
  const { invoiceId, amountCents } = repair;
  const live = await livePaymentsInXero(invoiceId);
  // Another writer's payment, whatever its reference, or one on an invoice an officer named before the app linked it, is not this one.
  const notOurs = new Set<unknown>([...paymentsOnNamedInvoiceBeforeLink(requestPayload), ...(await paymentsOfOtherWriters(live.map((candidate) => candidate.paymentID)))]);
  const mayBeOurs = live.filter((candidate) => !notOurs.has(candidate.paymentID));
  const payment = await prisma.payment.findUnique({ where: { id: paymentId }, select: { stripePaymentIntentId: true } });
  // The create sent it under the intent the Payment held then, which a later card payment may have replaced: the link names it.
  const intents = [payment?.stripePaymentIntentId ?? null, ...primaryCashIntentsAtLink(parsePrimaryInvoiceFeeAtLink(requestPayload, invoiceId))];
  // The repair's own sends, answered or not: each stored the reference it went under (it holds the club's name, which can change), and its payment once Xero answered.
  const sends = await prisma.xeroSyncOperation.findMany({
    where: { direction: "OUTBOUND", entityType: "PAYMENT", idempotencyKey: repair.idempotencyKey },
    select: { status: true, xeroObjectId: true, requestPayload: true },
  });
  const sentByRepair = sends.filter((row) => row.status === "SUCCEEDED").map((row) => row.xeroObjectId);
  const sentUnder = sends.map((row) => readString(asRecord(asArray(asRecord(row.requestPayload)?.payments)[0])?.reference));
  const references = [...intents.map(primaryInvoiceStripePaymentReference), repair.reference, ...sentUnder].filter(Boolean);
  const named = mayBeOurs.filter((candidate) => sentByRepair.includes(candidate.paymentID) || (Boolean(candidate.reference) && references.includes(candidate.reference!)));
  const ours = cardPaymentOfCents(named, amountCents);
  const captures = await prisma.paymentTransaction.findMany({ where: { paymentId }, orderBy: [...LEDGER_ROWS_OLDEST_FIRST], select: { id: true, kind: true, stripePaymentIntentId: true } });
  // One under the reference of a later, additional capture says itself that it is that one's, linked as such or not. Never a primary one's: an old link may not name the intent the create sent ours under.
  const otherCaptures = captures.flatMap((capture) => (capture.kind === "ADDITIONAL" && capture.stripePaymentIntentId ? [primaryInvoiceStripePaymentReference(capture.stripePaymentIntentId)] : []));
  const match = ours ?? mayBeOurs.find((candidate) => isOfCents(candidate, amountCents) && !otherCaptures.includes(candidate.reference ?? ""));
  if (!match) return null;
  const extraLinks = recoveredPrimaryInvoicePaymentLinks({ id: paymentId, amountCents }, invoiceId, match);
  const proven = ours && (sentByRepair.includes(ours.paymentID) || !(await mayBeAnotherWriters(captures.map(({ id }) => id), invoiceId, ours, amountCents)));
  // An unproven one names no reference: no receipt is kept of it as this card payment's.
  return { paymentId: match.paymentID, amountCents, extraLinks, ...(proven ? { reference: match.reference ?? repair.reference } : { unproven: true, date: xeroCalendarDate(match.date) ?? undefined }) };
}

/**
 * The payment's error as the claimed row's link records it, or null where the
 * payment was recorded or none was sent. A read that fails throws: the row must
 * not close on it.
 */
export async function readCardPaymentErrorAtLink(syncOperationId: string, xeroInvoiceId: string): Promise<Error | null> {
  const operation = await prisma.xeroSyncOperation.findUnique({ where: { id: syncOperationId }, select: { requestPayload: true } });
  const ended = cardPaymentEndedAtLink(operation?.requestPayload, xeroInvoiceId);
  if (!ended) return null;
  return ended === "unanswered" ? unansweredWrite() : new Error("The card payment failed when this invoice was made.");
}

/**
 * Leaves the claimed row PARTIAL for the payment's repair; `paymentOutcome`
 * carries the `paymentError` that offers it. `duringRepair` is the error that
 * stopped a Retry's repair, whose claim the row then goes back on.
 */
export async function leaveCardPaymentForRepair(
  claim: XeroOperationClaim,
  bookingId: string,
  invoice: LinkedInvoice,
  paymentOutcome: Record<string, unknown>,
  duringRepair?: unknown,
): Promise<void> {
  const responsePayload = { ...paymentOutcome, unfinishedBookingId: bookingId };
  const stopped = duringRepair && !wentUnanswered(duringRepair) ? stoppedRetry(xeroSyncErrorFields(duringRepair)) : "";
  await completeXeroSyncOperation(claim, {
    ...invoice,
    status: "PARTIAL",
    lastErrorMessage: unfinishedStepsMessage(UNFINISHED, responsePayload) + stopped,
    responsePayload,
  }, duringRepair ? { retryClaim: true, alert: false } : undefined);
}

/**
 * Before a PARTIAL row's payment repair: the invoice steps the row left
 * unfinished, if any. One that fails again is thrown, and the row says so beside
 * the payment still missing, which the claim's own give-back would write over.
 * No payment was sent again before it, so one that may be in Xero still may.
 */
export async function resumeUnfinishedCardInvoice(
  operation: Pick<XeroSyncOperation, "lastErrorCode" | "lastErrorMessage" | "requestPayload" | "responsePayload" | "xeroObjectType" | "xeroObjectId" | "xeroObjectNumber" | "xeroObjectUrl">,
  claim: XeroOperationClaim,
  xeroInvoiceId: string,
  resume: (bookingId: string) => Promise<unknown>,
): Promise<void> {
  const stored = asRecord(operation.responsePayload);
  const bookingId = readString(stored?.unfinishedBookingId);
  if (!bookingId) return;
  try {
    await resume(bookingId);
  } catch (error) {
    const mayBeInXero = cardPaymentMayBeInXero(operation, xeroInvoiceId);
    const { xeroObjectType, xeroObjectId, xeroObjectNumber, xeroObjectUrl } = operation;
    await leaveCardPaymentForRepair(
      claim, bookingId, { xeroObjectType, xeroObjectId, xeroObjectNumber, xeroObjectUrl },
      { ...stored, unansweredStep: mayBeInXero ? stillUnproven(operation.lastErrorMessage) : undefined, laterStepError: error },
      error,
    );
    throw error;
  }
}

/** What a replayed booking invoice's Retry reports: a row it left PARTIAL for the payment is not told as finished. */
export async function bookingInvoiceRetryMessage(syncOperationId: string): Promise<string> {
  const row = await prisma.xeroSyncOperation.findUnique({ where: { id: syncOperationId }, select: { status: true, responsePayload: true } });
  return row?.status === "PARTIAL" && asRecord(row.responsePayload)?.paymentError
    ? "The booking invoice is in Xero, but its card payment is still not recorded. The operation stays open until it is."
    : "Retried Xero booking invoice creation.";
}

/**
 * What a Retry says of a booking invoice the create abandoned: it has already
 * closed the operation CANCELLED, this Retry raised nothing, and none ever will.
 * The refusal it recorded says which fence (`xero-booking-invoice-fences.ts`,
 * #4299 B1, ALP-1294); with none, the payment was marked paid by hand (#2262).
 */
export async function abandonedInvoiceRetryMessage(syncOperationId: string, bookingId: string): Promise<string> {
  const closed = await prisma.xeroSyncOperation.findUnique({ where: { id: syncOperationId }, select: { responsePayload: true } });
  const refusal = asRecord(closed?.responsePayload)?.refusal;
  const why =
    refusal === ORGANISER_COMBINED_INVOICE_PLACE_REFUSAL ? ORGANISER_COMBINED_INVOICE_PLACE_MESSAGE
    : isCancelledBookingNoInvoiceRefusal(refusal) ? cancelledBookingNoInvoiceReason(bookingId, refusal)
    : null;
  return why
    ? `No invoice was created: ${why} The operation was closed.`
    : "No invoice was created: this booking's payment was manually marked paid (cash / off-Xero), so no Xero invoice is expected. The operation was closed.";
}
