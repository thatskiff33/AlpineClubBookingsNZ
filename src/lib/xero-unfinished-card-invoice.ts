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
import { ORGANISER_COMBINED_INVOICE_PLACE_MESSAGE, ORGANISER_COMBINED_INVOICE_PLACE_REFUSAL } from "@/lib/organiser-billing";
import { prisma } from "@/lib/prisma";
import { providerAmountToCents } from "@/lib/money-provider-amount";
import { cancelledBookingNoInvoiceReason, isCancelledBookingNoInvoiceRefusal } from "@/lib/xero-cancelled-booking-invoice-copy";
import { readXeroInvoice } from "@/lib/xero-invoice-balance";
import { primaryInvoiceStripePaymentReference } from "@/lib/xero-primary-invoice-fee-gap";
import { ADDITIONAL_CAPTURE_PAYMENT_ROLE } from "@/lib/additional-capture-receipt-link";
import { CREDIT_RELEASE_PAYMENT_ROLE } from "@/lib/credit-release-payment-link";
import { isLiveXeroPaymentStatus } from "@/lib/xero-payment-status";
import { recoveredPrimaryInvoicePaymentLinks } from "@/lib/xero-primary-invoice-payment-link";
import { recordedRepairPayment } from "@/lib/xero-partial-invoice-repair-amount";
import { asArray, asRecord, readString } from "@/lib/xero-json";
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
 * its Retry stops first, and a local link of the same amount never closes it.
 */
export function cardPaymentMayBeInXero(operation: Pick<XeroSyncOperation, "lastErrorCode" | "requestPayload">, invoiceId: string): boolean {
  return endedWithoutAnAnswer(operation.lastErrorCode) || cardPaymentEndedAtLink(operation.requestPayload, invoiceId) === "unanswered";
}

/**
 * What a PARTIAL repair's give-back records. Where a write of the row's may be in
 * Xero (`mayBeInXero`), a later error never takes that code's place: it is added
 * after the time-out's words, so Retry all still leaves the row to an officer.
 */
export function repairFailureFields(error: unknown, mayBeInXero: boolean): ReturnType<typeof xeroSyncErrorFields> {
  const failure = xeroSyncErrorFields(error);
  if (!mayBeInXero || wentUnanswered(error)) return failure;
  const timeout = xeroSyncErrorFields(unansweredWrite());
  return { ...timeout, lastErrorMessage: `${timeout.lastErrorMessage}${stoppedRetry(failure)}` };
}

const stoppedRetry = (failure: { lastErrorMessage: string }) => ` The last Retry stopped here: ${failure.lastErrorMessage}`;

type RepairPayment = { paymentId: string; amountCents: number; reference?: string; extraLinks?: LinkedInvoice["extraLinks"] };

/**
 * The payment a PARTIAL repair must not send again, or null. A booking's card
 * payment is looked for on the invoice in Xero before anything is sent, whatever
 * its last error was: a dropped connection or a 5xx may have made it too. It is
 * known by the references the app sent it under, or as the payment the repair's
 * own operation recorded, and never by its amount: another payment of the same
 * cents is not ours. A look that fails throws, so nothing is paid on it. #4256:
 * otherwise one an earlier run recorded, read from its link. For a booking's
 * that link counts only while its payment is live on the invoice and no other
 * writer's, and never where the payment may be in Xero.
 */
export async function findRepairPayment(
  operation: Pick<XeroSyncOperation, "localModel" | "localId" | "requestPayload">,
  repair: { invoiceId: string; linkRole: string; amountCents: number; reference: string; idempotencyKey: string },
  mayBeInXero: boolean,
): Promise<RepairPayment | null> {
  const { invoiceId, linkRole } = repair;
  const { localModel, localId } = operation as { localModel: string; localId: string };
  const onInvoice = localModel === "Payment" ? await findCardPaymentInXero(localId, operation.requestPayload, repair) : null;
  if (onInvoice && (onInvoice.found || mayBeInXero)) return onInvoice.found;
  const links = await prisma.xeroObjectLink.findMany({
    where: { localModel, localId, xeroObjectType: "PAYMENT", role: linkRole, active: true, metadata: { path: ["invoiceId"], equals: invoiceId } },
    select: { xeroObjectId: true, xeroObjectType: true, role: true, metadata: true },
  });
  const standing = onInvoice ? await onInvoice.liveAndNoOtherWriters(links) : links;
  return recordedRepairPayment(standing, repair, operation.requestPayload);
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

async function findCardPaymentInXero(
  paymentId: string,
  requestPayload: unknown,
  repair: { invoiceId: string; amountCents: number; reference: string; idempotencyKey: string },
) {
  const { invoiceId, amountCents } = repair;
  const invoice = await readXeroInvoice(invoiceId);
  const live = (invoice.payments ?? []).filter((candidate) => candidate.paymentID && isLiveXeroPaymentStatus(candidate.status));
  const liveAndNoOtherWriters = async <Link extends { xeroObjectId: string }>(links: Link[]): Promise<Link[]> => {
    const standing = links.filter((link) => live.some((candidate) => candidate.paymentID === link.xeroObjectId));
    const others = await paymentsOfOtherWriters(standing.map((link) => link.xeroObjectId));
    return standing.filter((link) => !others.has(link.xeroObjectId));
  };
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
  const named = live.filter((candidate) => sentByRepair.includes(candidate.paymentID!) || (Boolean(candidate.reference) && references.includes(candidate.reference!)));
  // Another writer's payment under the same reference, or one on an invoice an officer named before the app linked it, is not this one.
  const notOurs = new Set<unknown>([...paymentsOnNamedInvoiceBeforeLink(requestPayload), ...(await paymentsOfOtherWriters(named.map((candidate) => candidate.paymentID!)))]);
  const ours = named.filter((candidate) => !notOurs.has(candidate.paymentID));
  const match = ours.find((candidate) => providerAmountToCents(candidate.amount) === amountCents);
  if (!match && ours.length > 0) throw new Error("This booking's card payment is on the invoice in Xero for a different amount. Nothing was sent. Check the invoice.");
  const found: RepairPayment | null = match
    ? { paymentId: match.paymentID!, amountCents, reference: match.reference ?? repair.reference, extraLinks: recoveredPrimaryInvoicePaymentLinks({ id: paymentId, amountCents }, invoiceId, match) }
    : null;
  return { found, liveAndNoOtherWriters };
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
  operation: Pick<XeroSyncOperation, "lastErrorCode" | "requestPayload" | "responsePayload" | "xeroObjectType" | "xeroObjectId" | "xeroObjectNumber" | "xeroObjectUrl">,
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
      { ...stored, unansweredStep: mayBeInXero ? unansweredWrite() : undefined, laterStepError: error },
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
