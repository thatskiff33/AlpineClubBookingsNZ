import { isXeroInvoicingEnabled } from "@/lib/xero-invoicing-guard";
import { SUBSCRIPTION_INVOICING_XERO_OFF_MESSAGE } from "@/lib/xero-invoicing-off";
import { readOrganiserExtraAdjustmentPayload } from "@/lib/organiser-extra-adjustment-payload";
import { ORGANISER_COMBINED_INVOICE_PLACE_MESSAGE, ORGANISER_COMBINED_INVOICE_PLACE_REFUSAL } from "@/lib/organiser-billing";
import type { XeroContactUpdateData } from "@/lib/xero-contacts";
import { supplementaryReplayMayRecordPayment } from "@/lib/additional-capture-receipt-gate";
import {
  isLateCaptureApprovalChangeInvoice,
} from "@/lib/late-capture-change-invoice-retry";
import {
  findSupplementaryRetrySource,
  isSecondAskPayload,
  planSupplementaryInvoiceRetry,
  releasedChangeInvoiceRetryRefusal,
  replayedSupplementaryInvoiceMessage,
  secondAskMayBeRetried,
  type SupplementaryRetrySource,
} from "@/lib/xero-supplementary-invoice-retry-source";
import { CHANGED_MEANWHILE_REASON, SECOND_ASK_AMOUNTS_LOST_REASON } from "@/lib/xero-supplementary-invoice-refusals";
import type { WaitingShare } from "@/lib/xero-supplementary-invoice-attempts";
import { claimSupplementaryInvoiceRetry, requeueSupplementaryInvoiceUnderItsKeys, type SupplementaryRetryClaimRefusal } from "@/lib/xero-supplementary-invoice-retry-claim";
import {
  readQueuedOutboxPayload,
  readQueueType,
  subscriptionInvoiceChargeId,
  XERO_OUTBOX_APPLIED_CREDIT_ALLOCATION_TYPE,
  XERO_OUTBOX_APPLIED_CREDIT_DEALLOCATION_TYPE,
  XERO_OUTBOX_KEPT_LATE_CAPTURE_INVOICE_TYPE,
  XERO_OUTBOX_MODIFICATION_ACCOUNT_CREDIT_NOTE_TYPE,
  XERO_OUTBOX_MODIFICATION_CREDIT_NOTE_TYPE,
  XERO_OUTBOX_REFUND_CREDIT_NOTE_TYPE,
} from "@/lib/xero-operation-outbox-payload";
import { XERO_OUTBOX_APPLIED_CREDIT_CASH_RETURN_TYPE } from "@/lib/xero-cash-credit-return-payload";
import { XERO_OUTBOX_CARD_REFUND_REVERSAL_INVOICE_TYPE } from "@/lib/xero-card-refund-reversal-outbox";
import {
  cardRefundReversalInvoiceRequeuePayload,
  groupSettlementInvoiceRequeuePayload,
  keptLateCaptureInvoiceRequeuePayload,
  releasedLateCaptureChangeInvoiceRequeuePayload,
  subscriptionInvoiceRequeuePayload,
  type RetryableOperation,
} from "@/lib/xero-operation-retry-requeue-payloads";
import { XERO_OUTBOX_ADMIN_GRANT_CREDIT_NOTE_TYPE } from "@/lib/admin-grant-credit-note-payload";
import { isRemainderNoteCreate, releaseRemainderNote } from "@/lib/xero-remainder-note";
import { organisationContactDetailsRetryLabel } from "@/lib/organisation-contact-details-payload";
import { ageUpCreditRetryLabel } from "@/lib/age-up-credit-payload";
import { ownMoneyOverpaymentRetryLabel } from "@/lib/own-money-overpayment-payload";
import { stripeXeroPostingRetryLabel } from "@/lib/stripe-xero-posting-payload";
import { getModificationNetAmountCents } from "@/lib/xero-booking-repair-analysis";
import {
  ENTRANCE_FEE_RETRY_UNREADABLE_MESSAGE,
  entranceFeeContextForRetry,
  entranceFeeRetrySentNothingMessage,
} from "@/lib/xero-outbox-entrance-fee-context";
import type { Prisma, XeroSyncOperation } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { returnOutboxRowToPending, UNCLAIMED } from "@/lib/xero-outbox-pending-request";
import { isPrismaUniqueConstraintError } from "@/lib/prisma-errors";
import {
  isResolvedInXero,
  MAY_RUN_AGAIN,
  RESOLVED_IN_XERO_RETRY_REASON,
} from "@/lib/xero-operation-resolution";
import {
  appliedCreditRequeueType,
  appliedCreditRetryMessage,
  isAppliedCreditLedgerOperation,
} from "@/lib/xero-applied-credit-operation-serialization";
import { asArray, asRecord, readNumber, readString } from "@/lib/xero-json";
import {
  modificationNoteCreateWasSent,
  modificationNoteInvoiceRefusalRetryReason,
} from "@/lib/xero-modification-note-refusal";
import {
  parsePaymentCreditNoteRetryInput,
  readCashRefundMethod,
} from "@/lib/xero-payment-credit-note-payload";
import { partialInvoiceNotRepairableReason, partialInvoiceOperationHasPaymentFault } from "@/lib/xero-partial-invoice-retry";
import { CANCELLED_BOOKING_NO_INVOICE_REFUSAL, cancelledBookingNoInvoiceReason } from "@/lib/xero-cancelled-booking-invoice-copy";
import { bookingInvoiceRetryMessage, cardPaymentMayBeInXero, findRepairPayment, repairFailureFields, resumeUnfinishedCardInvoice } from "@/lib/xero-unfinished-card-invoice";
import { readAdditionalCaptureReceiptPayload } from "@/lib/additional-capture-receipt-payload";
import { providerAmountToCents } from "@/lib/money-provider-amount";
import {
  primaryInvoiceRepairCashCents,
  readStoredInvoiceTotalCents,
  repairedPartialInvoiceCompletion,
  zeroCashRepairOutcome,
} from "@/lib/xero-partial-invoice-repair-amount";
import { shouldRepairXeroContactNameOrder } from "@/lib/xero-contact-sync";
import { parseXeroContactDateOfBirth } from "@/lib/xero-contact-date-of-birth";
import {
  buildXeroIdempotencyKey,
  completeXeroSyncOperation,
  failXeroSyncOperation,
  type XeroSyncOperationCompletion,
} from "@/lib/xero-sync";
import { holdsXeroOperationClaim } from "@/lib/xero-operation-claim";
import logger from "@/lib/logger";
import { primaryInvoicePaymentKey, recordRepairCaptureReceipt } from "@/lib/capture-receipt-senders";
import { CLUB_NAME } from "@/config/club-identity";
import { parseRefundMethod, readModificationNoteWording, resolveRefundNoteMethod, type CashRefundMethod } from "@/lib/xero-refund-method";
import { queuedReviewTaskId } from "@/lib/xero-review-task-key";
import { XERO_PARTIAL_REPAIR_RUNNING_CODE, XERO_REFUND_NOTE_REPAIR_RUNNING_CODE } from "@/lib/xero-stale-operations";
import { ownRunningClaim, type XeroOperationClaim } from "@/lib/xero-operation-outcome-guard";
import { endedWithoutAnAnswer, XERO_SUPPLEMENTARY_INVOICE_STOPPED_CODE, type XERO_UNRECORDED_DOCUMENT_ERROR_CODES } from "@/lib/xero-operation-error-codes";

export const PARTIAL_REPAIR_CLAIM_LOST_MESSAGE =
  "The payment was sent to Xero, but this operation was reset while it ran. Retry it once to close it.";
// #4259: a repair that lost its claim, having sent Xero nothing (a zero-cash repair, or a note whose planned
// allocations were all already linked) - or, below, a credit note allocation.
export const REPAIR_RESET_NOT_CLOSED_MESSAGE = "This operation was reset while the repair ran, so it was not closed. Retry it once to close it.";
export const MODIFICATION_NOTE_REPAIR_CLAIM_LOST_MESSAGE = "The credit note allocation was sent to Xero, but this operation was reset while it ran. Retry it once to close it.";
import { isRetryOfVoidedRefundRequestNote, VOIDED_REQUEST_NOTE_RETRY_REASON } from "@/lib/xero-refund-note-status";
import { NOTE_ALLOCATION_ROLE, readBookingClearingNoteRetryInput, recordedClearingTargets, RedactedClearingPlanError, unallocatedClearingTargets, type ClearingAllocationTarget } from "@/lib/xero-clearing-allocations";
import {
  recordedRefundNoteOutcome,
  refundCreditNoteCompletion,
} from "@/lib/xero-refund-note-settlement";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import { xeroDocumentDateForClubToday } from "@/lib/xero-provider-dates";
import type { ClubFormat } from "@/lib/club-format";
import { readRefundRequestIdFromPayload } from "@/lib/refund-request-credit-note";
import { findResolvedSiblingSince } from "@/lib/xero-resolved-in-xero-fences";
import { cardRefundIdOfNoteRow } from "@/lib/card-refund-own-note-share";
import { holdsUnrecordedRefundNote, UNRECORDED_REFUND_NOTE_RETRY_REASON } from "@/lib/xero-refund-note-in-flight";
import { holdsUnrecordedReversalInvoice, NOT_AN_UNRECORDED_REVERSAL_INVOICE, UNRECORDED_REVERSAL_INVOICE_RETRY_REASON } from "@/lib/xero-unrecorded-reversal-invoice";
import { invoicePaymentLinkMetadata } from "@/lib/xero-payment-link-metadata";
import {
  isStrayInvoiceAfterCloseOutcome,
  membershipChargeNeedsNoInvoice,
  STRAY_INVOICE_AFTER_CLOSE_OPERATION_REASON,
} from "@/lib/subscription-charge-already-paid";

/**
 * The Xero document services a retry calls, each from its focused module
 * (#4930: the `@/lib/xero` facade that bundled them is gone). They are still
 * loaded dynamically, at the one call site that does it; the type is named
 * because an `import()` type written inline in a PARAMETER annotation is one of
 * the two shapes Semgrep cannot parse (#3318).
 */
type XeroModule = Awaited<ReturnType<typeof loadXeroDocumentServices>>;

async function loadXeroDocumentServices() {
  const [bookingInvoices, contacts, creditNotes, entranceFees, payments, membershipSync, modificationNotes, refundNotes, supplementary] = await Promise.all([
    import("@/lib/xero-booking-invoices"),
    import("@/lib/xero-contacts"),
    import("@/lib/xero-credit-notes"),
    import("@/lib/xero-entrance-fee-invoices"),
    import("@/lib/xero-invoice-payments"),
    import("@/lib/xero-membership-sync"),
    import("@/lib/xero-modification-credit-notes"),
    import("@/lib/xero-refund-note-settlement"),
    import("@/lib/xero-supplementary-invoices"),
  ]);
  return {
    allocateCreditNoteToInvoice: creditNotes.allocateCreditNoteToInvoice,
    checkMembershipStatus: membershipSync.checkMembershipStatus,
    createUnappliedXeroCreditNote: creditNotes.createUnappliedXeroCreditNote,
    createUnappliedXeroCreditNoteForModification: creditNotes.createUnappliedXeroCreditNoteForModification,
    createXeroCreditNote: creditNotes.createXeroCreditNote,
    createXeroCreditNoteForModification: modificationNotes.createXeroCreditNoteForModification,
    createXeroEntranceFeeInvoice: entranceFees.createXeroEntranceFeeInvoice,
    createXeroInvoiceForBooking: bookingInvoices.createXeroInvoiceForBooking,
    createXeroPaymentForInvoice: payments.createXeroPaymentForInvoice,
    createXeroSupplementaryInvoice: supplementary.createXeroSupplementaryInvoice,
    findOrCreateXeroContact: contacts.findOrCreateXeroContact,
    finishRefundCreditNoteSettlement: refundNotes.finishRefundCreditNoteSettlement,
    updateXeroBookingInvoiceForBooking: bookingInvoices.updateXeroBookingInvoiceForBooking,
    updateXeroContact: contacts.updateXeroContact,
  };
}

export class XeroOperationRetryError extends Error {
  status: number;

  constructor(message: string, status = 400, readonly code?: typeof XERO_SUPPLEMENTARY_INVOICE_STOPPED_CODE) {
    super(message);
    this.name = "XeroOperationRetryError";
    this.status = status;
  }
}

/** ALP-1125: a refused Retry of an extra invoice, recorded under its own code so its words are shown whole. */
const supplementaryRefusal = (reason: string) => new XeroOperationRetryError(reason, 409, XERO_SUPPLEMENTARY_INVOICE_STOPPED_CODE);

/** #3971: never from here a second invoice or email, nor a charge needing none. */
async function refuseSubscriptionInvoiceRetryWithNothingToDo(chargeId: string): Promise<void> {
  const charge = await prisma.membershipSubscriptionCharge.findUnique({
    where: { id: chargeId },
    select: { status: true, billingBasis: true, xeroInvoiceId: true, xeroInvoiceNumber: true },
  });
  if (!charge) {
    throw new XeroOperationRetryError("The membership subscription charge this operation invoices no longer exists.", 404);
  }
  if (charge.xeroInvoiceId) {
    throw new XeroOperationRetryError(
      `This charge already has Xero invoice ${charge.xeroInvoiceNumber ?? charge.xeroInvoiceId}, so it is not sent again from here. If the invoice still needs emailing, use Retry on the charge in Subscription billing; otherwise mark this operation resolved.`,
      409,
    );
  }
  if (membershipChargeNeedsNoInvoice(charge)) {
    throw new XeroOperationRetryError(
      "This charge no longer needs a Xero invoice, so there is nothing to retry. Mark this operation non-replayable.",
      409,
    );
  }
}

/**
 * Return an outbox row to PENDING with its queued payload, status-guarded, so
 * the outbox claim stays the one execution authority. A lost guard, or the
 * active-correlation-key index refusing a second live row (the caller's own
 * flow already queued this attempt again), is a 409. The claim also loses to a
 * resolve (#3635, INV-INT-025) or a mark non-replayable (ALP-1119) landing
 * after the read, and says so through `throwLostRetryClaim`; and to an
 * unrecorded reversal invoice named on the row after the read, whose code this
 * write would clear (ALP-1102, `INV-INT-055`). Applied-credit rows are retry-only
 * and stay outside this helper, with no resolved guard on their claim.
 *
 * #3994 review F1: a sibling for the same document (same correlation key) an
 * officer resolved after this row was queued makes the outbox cancel it unsent
 * (`findResolvedSiblingSince`), so the retry refuses up front rather than report
 * a queued retry that will never run. `advice` says what to do instead.
 */
async function requeueOutboxRowForRetry(
  operation: RequeuedRow,
  /** Null keeps the row's stored payload as it stands at the claim (#3953 round 11). */
  requestPayload: Record<string, unknown> | null,
  fromStatuses: Array<"FAILED" | "PARTIAL">,
  label: string,
  advice?: string,
): Promise<void> {
  if (await putOutboxRowBackForRetry(operation, requestPayload, fromStatuses, label, advice)) return;
  await throwLostRetryClaim(operation.id, lostRequeueMessage(label));
}

type RequeuedRow = Pick<XeroSyncOperation, "id" | "correlationKey" | "entityType" | "operationType" | "createdAt">;
const lostRequeueMessage = (label: string) => `This ${label} operation was already queued or claimed by another retry.`;

/** The guarded write itself; false where another writer moved the row first. ALP-1125: `store` is the transaction whose locks it is decided under. */
async function putOutboxRowBackForRetry(
  operation: RequeuedRow,
  requestPayload: Record<string, unknown> | null,
  fromStatuses: Array<"FAILED" | "PARTIAL">,
  label: string,
  advice = "That document stands for this one: mark this operation resolved too.",
  store?: Prisma.TransactionClient,
): Promise<boolean> {
  const operationId = operation.id;
  const resolvedSibling = await findResolvedSiblingSince(operation, store);
  if (resolvedSibling) {
    throw new XeroOperationRetryError(
      `An officer resolved another ${label} operation for the same document in Xero (${resolvedSibling.id}) after this one was queued, so a retry would be cancelled unsent. ${advice}`,
      409,
    );
  }
  // #5228: through the one guarded PENDING write, so the row is never queued
  // with a request the outbox cannot claim (`returnOutboxRowToPending`).
  const queued = await returnOutboxRowToPending({
    operationId,
    where: { status: fromStatuses.length === 1 ? fromStatuses[0] : { in: fromStatuses }, ...MAY_RUN_AGAIN, ...NOT_AN_UNRECORDED_REVERSAL_INVOICE },
    data: UNCLAIMED,
    request: requestPayload ? { replace: requestPayload as Prisma.InputJsonObject } : { keep: true },
    ...(store ? { store } : {}),
  }).catch((error: unknown) => {
    if (isPrismaUniqueConstraintError(error)) return { outcome: "lost" as const };
    throw error;
  });
  if (queued.outcome === "unclaimable") throw new XeroOperationRetryError(unclaimableRequestReason(label), 409);
  return queued.outcome === "pending";
}

/** ALP-1125: a supplementary invoice's retry that lost to another writer under its locks, or was refused there. */
async function refuseLostSupplementaryRetry(refusal: SupplementaryRetryClaimRefusal, lostMessage = lostRequeueMessage("supplementary invoice")): Promise<never> {
  if (refusal.outcome === "refused") throw supplementaryRefusal(refusal.reason);
  return throwLostRetryClaim(refusal.operationId, supplementaryRefusal(lostMessage));
}

/** ALP-1125: a late card charge's released change invoice, planned again and queued in one transaction under the change's key, holding the clicked row too: no larger request is queued in between, and no mark on either row is written over. */
async function requeueReleasedChangeInvoice(operation: XeroSyncOperation, source: SupplementaryRetrySource | null, queuedRow: RequeuedRow): Promise<void> {
  const label = "late card charge's change invoice";
  const queued = await requeueSupplementaryInvoiceUnderItsKeys({ operation, source }, (tx) => putOutboxRowBackForRetry(queuedRow, null, ["FAILED"], label, undefined, tx));
  if (queued.outcome !== "requeued") await refuseLostSupplementaryRetry(queued, lostRequeueMessage(label));
}

/** ALP-1125 (`INV-PAY-183`): claims the retry's own row, then raises `invoice` on it, and answers that row's id. The claim comes before the Xero lookups, so a throw from any of them ends the row here; one the create already ended is left as it is. ALP-1179: `repeatForShare` is `retryXeroSyncOperation`'s. */
async function raiseSupplementaryInvoiceOnItsClaim(
  retried: { operation: XeroSyncOperation; source: SupplementaryRetrySource | null; repeatForShare?: WaitingShare },
  invoice: Parameters<XeroModule["createXeroSupplementaryInvoice"]>[0] & { recordPayment: boolean },
): Promise<string> {
  const { createXeroSupplementaryInvoice } = await loadXeroDocumentServices();
  const claimed = await claimSupplementaryInvoiceRetry({ ...retried, bookingId: invoice.bookingId, figures: invoice, recordPayment: invoice.recordPayment, createdByMemberId: invoice.createdByMemberId });
  if (claimed.outcome !== "claimed") return refuseLostSupplementaryRetry(claimed);
  try {
    await createXeroSupplementaryInvoice({ ...invoice, recordPayment: claimed.recordPayment, retryClaim: claimed.claim, ...(retried.repeatForShare ? { tryOnce: true } : {}) });
    return claimed.claim.id;
  } catch (error) {
    await giveBackClaim(claimed.claim.id, () => failXeroSyncOperation(claimed.claim, error, undefined, { retryClaim: true }));
    throw error;
  }
}

/** Ends a claim after its run threw. The run's own error is the one the operator needs; a failed write leaves the row RUNNING, where the stale census offers Mark failed. */
async function giveBackClaim(operationId: string, giveBack: () => Promise<unknown>): Promise<void> {
  try {
    await giveBack();
  } catch (abandonError) {
    logger.error({ err: abandonError, operationId }, "Failed to give back a claimed Xero operation after its retry threw");
  }
}

/** #5228: why a Retry left a row as it stood rather than queue a request the outbox could not send. */
function unclaimableRequestReason(label: string): string {
  return `This ${label} operation was not queued again: its stored request is not one the Xero outbox can send. It is left as it is. Check Xero for the document; if it is missing, raise it by hand, then mark this operation resolved.`;
}

/**
 * #3462: the ONE place a retry claims the ORIGINAL row and runs a handler
 * against it. Every retry branch that must be visible to the settle-time
 * fences while it executes (#2262 H3) goes through here, so none of them can
 * strand the row it claimed.
 *
 * The claim moves the row FAILED/PARTIAL -> RUNNING, stamped with this run's
 * instant. From then on the handler owns completion: it closes the row
 * SUCCEEDED, PARTIAL, CANCELLED or FAILED itself. A handler that THROWS before
 * it got that far - a contact lookup refused, an account mapping missing -
 * used to leave the row RUNNING for ever, where nothing offers a retry. Here
 * that throw abandons the claim instead: the row goes back to FAILED with this
 * run's error, through a write guarded on the claim itself (still RUNNING, still
 * this run's `startedAt`), so a row the handler already completed is never
 * overwritten. The error is then rethrown unchanged for the caller to report.
 */
const abandonedClaimErrors = new WeakSet<object>();

/**
 * #3462: true when `error` is a retry's throw after which
 * {@link runWithClaimedOriginal} really did return the original to FAILED -
 * the claim was this retry's and the abandon wrote. The REQUEUE row's message
 * says "back to FAILED" only then; a branch that never claimed the original,
 * or an abandon that matched nothing, gets neutral wording.
 */
export function retryAbandonedItsClaim(error: unknown): boolean {
  return typeof error === "object" && error !== null && abandonedClaimErrors.has(error);
}

async function runWithClaimedOriginal<T>(
  operationId: string,
  // The claim lets the handler complete onto this claim only (#4256, #4373 `INV-INT-029`).
  run: (claim: XeroOperationClaim) => Promise<T>,
  // #4256: a PARTIAL repair claims only PARTIAL and stamps its marker code; a
  // throw, or a stale reset of a dead run, gives the row back PARTIAL with its
  // payload, so it stays repairable. ALP-1300: `mayBeInXero` keeps its unanswered code through the give-back. #4356: `marker` marks a FAILED repair's claim, of FAILED only.
  options?: { from: "PARTIAL"; mayBeInXero: boolean; marker?: never } | { from: "FAILED"; marker?: never } | { from?: never; marker: typeof XERO_REFUND_NOTE_REPAIR_RUNNING_CODE },
): Promise<T> {
  const claimedAt = new Date();
  const claimed = await prisma.xeroSyncOperation.updateMany({
    // #3635: a resolve landing after the read makes this claim lose; #4256: so
    // does a mark non-replayable.
    where: {
      id: operationId,
      status: options?.from ?? (options?.marker ? "FAILED" : { in: ["FAILED", "PARTIAL"] }),
      ...MAY_RUN_AGAIN,
    },
    data: {
      startedAt: claimedAt,
      ...(options && options.from !== "FAILED" ? { lastErrorCode: options.from ? XERO_PARTIAL_REPAIR_RUNNING_CODE : options.marker } : {}),
      status: "RUNNING",
    },
  });
  if (claimed.count !== 1) {
    await throwLostRetryClaim(
      operationId,
      "This Xero operation was already claimed by another retry.",
    );
  }
  try {
    return await run({ id: operationId, startedAt: claimedAt });
  } catch (error) {
    await giveBackClaim(operationId, async () => {
      if (options?.from === "PARTIAL") {
        // Not `abandonedClaimErrors`: the original is back to PARTIAL, not FAILED.
        await prisma.xeroSyncOperation.updateMany({
          where: { id: operationId, ...ownRunningClaim({ id: operationId, startedAt: claimedAt }) },
          data: { status: "PARTIAL", ...repairFailureFields(error, options.mayBeInXero), completedAt: new Date() },
        });
      } else {
        const abandoned = await failXeroSyncOperation({ id: operationId, startedAt: claimedAt }, error, undefined, {
          retryClaim: true,
        });
        if (abandoned && typeof error === "object" && error !== null) {
          abandonedClaimErrors.add(error);
        }
      }
    });
    throw error;
  }
}

// #4256, #4259: a PARTIAL repair's close, onto its own claim only; lost (an operator reset the row) it says `lostMessage`.
// `alert: false`: a repair left PARTIAL raises no repeated-failure alert (a SUCCEEDED close raises none anyway).
async function closeRepairOnClaim(claim: XeroOperationClaim, completion: XeroSyncOperationCompletion, message: string, lostMessage: string) {
  if (await completeXeroSyncOperation(claim, completion, { retryClaim: true, alert: false })) return { message };
  logger.warn({ operationId: claim.id }, "Xero PARTIAL repair finished after its claim was reset; row left as the operator set it");
  return { message: lostMessage };
}

export interface XeroOperationRetryMeta {
  supported: boolean;
  reason: string | null;
}

/**
 * The retry paths' refusal of a resolved operation, as a 409 so the operator
 * routes answer "conflicts with the officer's mark" rather than "bad request",
 * and so the queued-retry drain can tell it apart from a real failure.
 */
export class XeroOperationResolvedInXeroError extends XeroOperationRetryError {
  constructor() {
    super(RESOLVED_IN_XERO_RETRY_REASON, 409);
    this.name = "XeroOperationResolvedInXeroError";
  }
}

const NOT_REPLAYABLE_REASON = "This operation is not marked replayable.";
/**
 * #4256: the row is marked not replayable, so the queued-retry drain closes its
 * row as skipped (nothing ran, nothing to requeue). 409 when a mark landed
 * after the retry's read and its claim lost; the read's refusal keeps its 400.
 */
export class XeroOperationNotReplayableError extends XeroOperationRetryError {
  constructor(status = 409) {
    super(NOT_REPLAYABLE_REASON, status);
    this.name = "XeroOperationNotReplayableError";
  }
}

/**
 * ALP-1102 (`INV-INT-055`): the row names a reversal invoice Xero made that the
 * app could not record. Nothing ran and a requeue would be refused too, so the
 * queued-retry drain closes its row as skipped.
 */
export class XeroOperationUnrecordedReversalError extends XeroOperationRetryError {
  constructor() {
    super(UNRECORDED_REVERSAL_INVOICE_RETRY_REASON, 409);
    this.name = "XeroOperationUnrecordedReversalError";
  }
}

/** Why each document Xero made and the app could not record is not retried, and which rows hold one. Keyed on every such code, so another does not compile without its answer. */
const UNRECORDED_DOCUMENT_RETRY = {
  REFUND_NOTE_UNRECORDED: { heldBy: holdsUnrecordedRefundNote, reason: UNRECORDED_REFUND_NOTE_RETRY_REASON },
  REVERSAL_INVOICE_UNRECORDED: { heldBy: holdsUnrecordedReversalInvoice, reason: UNRECORDED_REVERSAL_INVOICE_RETRY_REASON },
} satisfies Record<(typeof XERO_UNRECORDED_DOCUMENT_ERROR_CODES)[number], { heldBy: (row: RetryableOperation) => boolean; reason: string }>;

function unrecordedDocumentRetryReason(operation: RetryableOperation): string | null {
  return Object.values(UNRECORDED_DOCUMENT_RETRY).find(({ heldBy }) => heldBy(operation))?.reason ?? null;
}

/** Only the reversal's queued retry closes as skipped. A refund note's goes on closing FAILED, as it did before ALP-1102 (#4688). */
function unsupportedRetryError(operation: RetryableOperation, reason: string | null | undefined): XeroOperationRetryError {
  if (holdsUnrecordedReversalInvoice(operation)) return new XeroOperationUnrecordedReversalError();
  return new XeroOperationRetryError(reason ?? "This Xero operation cannot be retried.");
}

/**
 * A retry claim matched nothing. If an officer resolved the row in between,
 * say so with the resolved error, so the queued-retry drain closes its row as
 * skipped rather than failed and nobody is told a second retry exists.
 */
async function throwLostRetryClaim(operationId: string, lost: string | XeroOperationRetryError): Promise<never> {
  const current = await prisma.xeroSyncOperation.findUnique({
    where: { id: operationId },
    select: { manuallyResolvedAt: true, queueType: true, requestPayload: true, replayable: true, lastErrorCode: true },
  });
  if (current) refuseRetryIfResolvedInXero(current);
  if (current?.replayable === false) throw new XeroOperationNotReplayableError();
  if (current && holdsUnrecordedReversalInvoice(current)) throw new XeroOperationUnrecordedReversalError();
  throw typeof lost === "string" ? new XeroOperationRetryError(lost, 409) : lost;
}

type ResolvedMarkReadable = {
  manuallyResolvedAt: Date | null;
  queueType?: string | null;
  requestPayload: unknown;
};

/**
 * #3635 round 4 (review N2): "resolved in Xero" as the RETRY path reads it.
 * Applied-credit allocations and deallocations are retry-only (orchestrator
 * decision 1): a hand fix in Xero does not converge the local credit ledger,
 * and their fences read status only. The resolve route refuses them now, but a
 * mark written before this release is VOID here, so it cannot strand a booking
 * behind a fence nothing can retry.
 */
function isResolvedInXeroForRetry(operation: ResolvedMarkReadable): boolean {
  return (
    isResolvedInXero(operation) &&
    !isAppliedCreditLedgerOperation({
      queueType: operation.queueType ?? null,
      requestPayload: operation.requestPayload,
    })
  );
}

export function refuseRetryIfResolvedInXero(operation: ResolvedMarkReadable): void {
  if (isResolvedInXeroForRetry(operation)) {
    throw new XeroOperationResolvedInXeroError();
  }
}

/**
 * #3635 round 4 (review N9): the applied-credit rows the retry hands back to the
 * outbox. "Is this an applied-credit operation" has one answer,
 * `isAppliedCreditLedgerOperation` (queue-type column, then payload); this adds
 * only the shape the requeue arm handles - a Payment allocation, ALLOCATE for
 * the allocation and UPDATE for the deallocation.
 */
function isAdminGrantCreditNoteRetry(
  operation: Pick<RetryableOperation, "entityType" | "operationType" | "localModel" | "requestPayload"> & {
    queueType?: string | null;
  },
): boolean {
  const queueType = operation.queueType ?? readQueueType(operation.requestPayload);
  return (
    queueType === XERO_OUTBOX_ADMIN_GRANT_CREDIT_NOTE_TYPE &&
    operation.entityType === "CREDIT_NOTE" &&
    operation.operationType === "CREATE" &&
    operation.localModel === "MemberCredit"
  );
}

function readAppliedCreditAllocationChildContext(payload: unknown): {
  parentOperationId: string | null;
  bookingId: string;
  paymentId: string;
} | null {
  const context = asRecord(asRecord(payload)?.appliedCreditContext);
  const bookingId = readString(context?.bookingId);
  const paymentId = readString(context?.paymentId);
  if (!bookingId || !paymentId) return null;
  return {
    parentOperationId: readString(context?.parentOperationId),
    bookingId,
    paymentId,
  };
}

function isLegacyContextlessAppliedCreditAllocationChild(
  operation: RetryableOperation,
): boolean {
  if (
    operation.entityType !== "ALLOCATION" ||
    operation.operationType !== "ALLOCATE" ||
    !parseAllocationRetryInput(operation)
  ) {
    return false;
  }

  if (operation.localModel === "MemberCreditNoteAllocation") {
    // #1620 existing-note children always used the precise slice as their local
    // record. No unrelated allocation workflow uses this model.
    return true;
  }

  const payload = asRecord(operation.requestPayload);
  // Before appliedCreditContext was added, the only direct (non-queue-shaped)
  // Payment allocation emitted by the codebase was the #1620 minted-remainder
  // child. An explicit queueType, on the row too because a run rewrites the
  // payload (ALP-1198), keeps unrelated CREDIT_NOTE_ALLOCATION retries eligible.
  return (
    operation.localModel === "Payment" &&
    !(operation.queueType ?? readString(payload?.queueType))
  );
}

const REDACTED_SECRET = "[REDACTED]";

const MEMBER_CONTACT_RETRY_SELECT = {
  xeroContactId: true,
  firstName: true,
  lastName: true,
  email: true,
  dateOfBirth: true,
  phoneCountryCode: true,
  phoneAreaCode: true,
  phoneNumber: true,
  streetAddressLine1: true,
  streetAddressLine2: true,
  streetCity: true,
  streetRegion: true,
  streetPostalCode: true,
  streetCountry: true,
  postalAddressLine1: true,
  postalAddressLine2: true,
  postalCity: true,
  postalRegion: true,
  postalPostalCode: true,
  postalCountry: true,
} as const;

function readPayloadContact(operation: Pick<RetryableOperation, "requestPayload">): Record<string, unknown> | null {
  const payload = asRecord(operation.requestPayload);
  const contact = payload ? asArray(payload.contacts)[0] : null;
  return asRecord(contact);
}

function parseContactUpdateRetryInput(
  operation: Pick<RetryableOperation, "requestPayload" | "xeroObjectId">
): { xeroContactId: string; data: XeroContactUpdateData; preserveXeroName: boolean } | null {
  const contact = readPayloadContact(operation);
  if (!contact) {
    return null;
  }

  const xeroContactId = readString(contact.contactID) ?? operation.xeroObjectId;
  const name = readString(contact.name);
  const firstName = readString(contact.firstName);
  const lastName = readString(contact.lastName);
  const email = readString(contact.emailAddress);
  const preserveXeroName = !name && !firstName && !lastName;

  if (!xeroContactId || !email || (!preserveXeroName && (!firstName || !lastName))) {
    return null;
  }

  const phone = asRecord(asArray(contact.phones)[0]);
  const addresses = asArray(contact.addresses).map(asRecord).filter((value): value is Record<string, unknown> => Boolean(value));
  const street = addresses.find((address) => readString(address.addressType) === "STREET") ?? null;
  const postal = addresses.find((address) => readString(address.addressType) === "POBOX") ?? null;

  return {
    xeroContactId,
    data: {
      ...(firstName ? { firstName } : {}),
      ...(lastName ? { lastName } : {}),
      email,
      // #2859: `companyNumber` is redacted out of the STORED payload, because
      // it now carries a date of birth (INV-PRIV-011). A replay therefore
      // reconstructs no date of birth and sends none, which leaves Xero's copy
      // exactly as it is — the same "never assert an absence" rule the writer
      // follows. A Member-scoped retry does not come through here at all: it
      // rebuilds the authoritative payload from the Member row.
      dateOfBirth: parseXeroContactDateOfBirth(readString(contact.companyNumber)),
      phoneCountryCode: readString(phone?.phoneCountryCode),
      phoneAreaCode: readString(phone?.phoneAreaCode),
      phoneNumber: readString(phone?.phoneNumber),
      streetAddressLine1: readString(street?.addressLine1),
      streetAddressLine2: readString(street?.addressLine2),
      streetCity: readString(street?.city),
      streetRegion: readString(street?.region),
      streetPostalCode: readString(street?.postalCode),
      streetCountry: readString(street?.country),
      postalAddressLine1: readString(postal?.addressLine1),
      postalAddressLine2: readString(postal?.addressLine2),
      postalCity: readString(postal?.city),
      postalRegion: readString(postal?.region),
      postalPostalCode: readString(postal?.postalCode),
      postalCountry: readString(postal?.country),
    },
    preserveXeroName,
  };
}

async function buildCurrentMemberContactUpdateRetryInput(
  operation: Pick<RetryableOperation, "localModel" | "localId">
): Promise<{
  xeroContactId: string;
  preserveXeroName: boolean;
  memberScoped: true;
} | null> {
  if (operation.localModel !== "Member" || !operation.localId) {
    return null;
  }

  const member = await prisma.member.findUnique({
    where: { id: operation.localId },
    select: MEMBER_CONTACT_RETRY_SELECT,
  });

  if (!member?.xeroContactId) {
    return null;
  }

  const shouldRepairContactNameOrder = await shouldRepairXeroContactNameOrder(member);

  return {
    xeroContactId: member.xeroContactId,
    preserveXeroName: !shouldRepairContactNameOrder,
    memberScoped: true,
  };
}

function containsRedactedContactRetryData(input: { data: XeroContactUpdateData }) {
  return Object.values(input.data).some((value) => value === REDACTED_SECRET);
}

function parseMembershipCancellationCreditNoteRetryInput(
  operation: Pick<RetryableOperation, "requestPayload">
): { requestId: string; participantId: string } | null {
  const payload = asRecord(operation.requestPayload);
  if (!payload) {
    return null;
  }

  const requestId = readString(payload.requestId);
  const participantId = readString(payload.participantId);

  if (!requestId || !participantId) {
    return null;
  }

  return { requestId, participantId };
}

function parseAllocationRetryInput(
  operation: Pick<RetryableOperation, "requestPayload">
): { creditNoteId: string; invoiceId: string; amountCents: number } | null {
  const payload = asRecord(operation.requestPayload);
  if (!payload) {
    return null;
  }

  const creditNoteId = readString(payload.creditNoteId);
  const invoiceId = readString(payload.invoiceId);
  const amountCents = readNumber(payload.amountCents);

  if (!creditNoteId || !invoiceId || amountCents === null) {
    return null;
  }

  return { creditNoteId, invoiceId, amountCents };
}

function parseSubscriptionRetryInput(
  operation: Pick<RetryableOperation, "requestPayload">
): { seasonYear?: number } | null {
  const payload = asRecord(operation.requestPayload);
  if (!payload) {
    return { seasonYear: undefined };
  }

  const seasonYear = readNumber(payload.seasonYear);
  if (seasonYear === null) {
    return { seasonYear: undefined };
  }

  return { seasonYear };
}

function parsePartialInvoiceRepairInput(
  operation: Pick<RetryableOperation, "localModel" | "localId" | "xeroObjectId" | "requestPayload" | "responsePayload">
): { invoiceId: string; amountCents: number; linkRole: string; idempotencyKey: string; reference: string; creditTookAllCash?: boolean } | null {
  if (!operation.localModel || !operation.localId || !operation.xeroObjectId) {
    return null;
  }

  const invoiceTotalCents = readStoredInvoiceTotalCents(operation);
  if (invoiceTotalCents === null) {
    return null;
  }

  if (operation.localModel === "Payment") {
    // #4010: the cash the create stored, never the total, which overstates it.
    const amountCents = primaryInvoiceRepairCashCents(operation.requestPayload, operation.xeroObjectId, invoiceTotalCents);
    return {
      invoiceId: operation.xeroObjectId,
      amountCents,
      linkRole: "INVOICE_PAYMENT",
      idempotencyKey: primaryInvoicePaymentKey(operation.localId),
      reference:
        amountCents > 0
          ? `${CLUB_NAME} invoice payment ${operation.localId.slice(0, 8)}`
          : "Zero-dollar booking (100% promo discount)",
      creditTookAllCash: amountCents === 0 && invoiceTotalCents > 0,
    };
  }

  if (operation.localModel === "Booking" || operation.localModel === "BookingModification") {
    const amountCents = invoiceTotalCents; // the net its create pays; no applied credit
    return {
      invoiceId: operation.xeroObjectId,
      amountCents,
      linkRole: "SUPPLEMENTARY_INVOICE_PAYMENT",
      idempotencyKey: buildXeroIdempotencyKey(
        operation.localModel === "BookingModification" ? "booking-mod" : "booking",
        operation.localId,
        "supplementary-payment",
        amountCents,
        "v1"
      ),
      reference: `${CLUB_NAME} supplementary payment ${operation.localId.slice(0, 8)}`,
    };
  }

  return null;
}

function parseRefundCreditNoteRepairInput(
  operation: Pick<RetryableOperation, "localModel" | "localId" | "requestPayload" | "responsePayload" | "xeroObjectId">
): {
  creditNoteId: string;
  invoiceId: string;
  amountCents: number;
  needsRefundPaymentRepair: boolean;
  refundMethod?: CashRefundMethod;
} | null {
  if (operation.localModel !== "Payment" || !operation.localId || !operation.xeroObjectId) {
    return null;
  }

  const payload = asRecord(operation.requestPayload);
  const allocation = asRecord(payload?.allocation);
  const invoiceId = readString(allocation?.invoiceId);
  const amount = readNumber(allocation?.amount);
  if (!invoiceId || amount === null) {
    return null;
  }

  const amountCents = providerAmountToCents(amount);
  if (amountCents === null) {
    return null;
  }

  const responsePayload = asRecord(operation.responsePayload);
  return {
    creditNoteId: operation.xeroObjectId,
    invoiceId,
    amountCents,
    // `INV-PAY-101`: a note left unsettled BY DESIGN (no verifiable settlement
    // account) is complete, not a payment leg that failed — repairing it would
    // mint the very Stripe-account payment the design declined.
    needsRefundPaymentRepair:
      !asRecord(responsePayload?.refundPayment) &&
      responsePayload?.refundPaymentSkipped !== true,
    refundMethod: readCashRefundMethod(payload),
  };
}

async function repairRefundCreditNoteFollowUpActions(
  operation: Pick<RetryableOperation, "id" | "localId" | "responsePayload" | "xeroObjectNumber"> &
    Partial<Pick<XeroSyncOperation, "correlationKey" | "idempotencyKey" | "requestPayload">>,
  xero: XeroModule,
  repair: {
    creditNoteId: string;
    invoiceId: string;
    amountCents: number;
    needsRefundPaymentRepair: boolean;
    refundMethod?: CashRefundMethod;
  },
  claim: XeroOperationClaim, // #4256: the row is this retry's claim; it completes onto it only
) {
  const result = (claimLost: boolean) => ({
    message: claimLost ? PARTIAL_REPAIR_CLAIM_LOST_MESSAGE : "Repaired Xero refund credit note follow-up actions.",
  });
  // #4279: the note becomes the payment's refund note only in the completion, once its claim wins
  // (`completeUnderPaymentRows`), never in a write of its own before it. Never a refund
  // request's own note (#3827, `refundCreditNoteCompletion`), nor a per-refund or voided one (#3880 F1,
  // `INV-ADDPAY-041`, re-checked under the Payment row).
  const refundRequestId = readRefundRequestIdFromPayload(operation.requestPayload);

  // `INV-PAY-101`: the SAME decision the inline leg makes. A row that recorded
  // its method settles as it said; a row from before #3529 carries none, so
  // the payment's source decides (`resolveRefundNoteMethod`).
  const { refundMethod, refundMethodRecorded } = resolveRefundNoteMethod(
    repair.refundMethod,
    (
      await prisma.payment.findUnique({
        where: { id: operation.localId! },
        select: { source: true },
      })
    )?.source,
  );
  const priorResponse = asRecord(operation.responsePayload);
  if (repair.needsRefundPaymentRepair) {
    // #3548: the one read-back-then-settle every leg uses. It records what
    // Xero already shows (a payment whose response was lost, a concurrent
    // retry's, an officer's), pays only a note nothing settles, under the one
    // note-keyed key, and completes this row PARTIAL if that payment fails.
    const outcome = await xero.finishRefundCreditNoteSettlement({
      operation: claim,
      paymentId: operation.localId!,
      creditNoteId: repair.creditNoteId,
      creationKeys: [operation.correlationKey, operation.idempotencyKey],
      originalInvoiceId: repair.invoiceId,
      refundMethod,
      refundMethodRecorded,
      fallbackPaymentDate: async () =>
        xeroDocumentDateForClubToday(await readClubTimeZoneOutsideRequest()),
      priorResponse,
      refundRequestId,
      retryClaim: true,
      adoptAsCanonicalRefundNote: true,
    });
    if (outcome.refundPaymentErr) throw outcome.refundPaymentErr;
    return result(outcome.completionClaimLost);
  }

  const completed = await completeXeroSyncOperation(
    claim,
    refundCreditNoteCompletion({
      paymentId: operation.localId!,
      creditNoteId: repair.creditNoteId,
      creditNoteNumber: operation.xeroObjectNumber ?? null,
      originalInvoiceId: repair.invoiceId,
      refundMethod,
      outcome: recordedRefundNoteOutcome(priorResponse),
      priorResponse,
      refundRequestId,
      adoptAsCanonicalRefundNote: true,
    }),
    { retryClaim: true },
  );
  return result(completed === null);
}

function parseModificationCreditNoteRepairInput(
  operation: Pick<RetryableOperation, "localModel" | "localId" | "requestPayload" | "xeroObjectId">
): {
  creditNoteId: string;
  targets: ClearingAllocationTarget[];
  allocationRole: string;
} | null {
  if (
    (!operation.localModel || (operation.localModel !== "Booking" && operation.localModel !== "BookingModification")) ||
    !operation.localId ||
    !operation.xeroObjectId
  ) {
    return null;
  }

  // #3535: a clearing note records the invoices it was planned across; replay
  // exactly those. An edit's note (and any row from before) has one target.
  const targets = recordedClearingTargets(operation.requestPayload);
  if (!targets) {
    return null;
  }

  return {
    creditNoteId: operation.xeroObjectId,
    targets,
    allocationRole: NOTE_ALLOCATION_ROLE,
  };
}

export function getXeroOperationRetryMeta(operation: RetryableOperation): XeroOperationRetryMeta {
  if (isResolvedInXeroForRetry(operation)) {
    return { supported: false, reason: RESOLVED_IN_XERO_RETRY_REASON };
  }
  const unrecorded = unrecordedDocumentRetryReason(operation);
  if (unrecorded) return { supported: false, reason: unrecorded };

  if (!operation.replayable) {
    return {
      supported: false,
      reason: NOT_REPLAYABLE_REASON,
    };
  }

  if (operation.direction !== "OUTBOUND") {
    return {
      supported: false,
      reason: "Only outbound operations are retryable in this pass.",
    };
  }

  if (readOrganiserExtraAdjustmentPayload(operation.requestPayload)) {
    return ["FAILED", "PARTIAL"].includes(operation.status)
      ? { supported: true, reason: null }
      : { supported: false, reason: "Only a failed organiser invoice adjustment can be retried." };
  }

  if (
    appliedCreditRequeueType(operation) &&
    (operation.status === "FAILED" || operation.status === "PARTIAL")
  ) {
    return { supported: true, reason: null };
  }
  if (
    (isAdminGrantCreditNoteRetry(operation) || ageUpCreditRetryLabel(operation) || ownMoneyOverpaymentRetryLabel(operation) || stripeXeroPostingRetryLabel(operation)) && // #5190 PR 3, #5527, #4997
    (operation.status === "FAILED" || operation.status === "PARTIAL")
  ) {
    return { supported: true, reason: null };
  }
  if (
    operation.localModel === "ManualRefundTask" &&
    (operation.queueType === XERO_OUTBOX_KEPT_LATE_CAPTURE_INVOICE_TYPE ||
      readQueuedOutboxPayload(operation.requestPayload)?.queueType ===
        XERO_OUTBOX_KEPT_LATE_CAPTURE_INVOICE_TYPE)
  ) {
    return keptLateCaptureInvoiceRequeuePayload(operation) &&
      (operation.status === "FAILED" || operation.status === "PARTIAL")
      ? { supported: true, reason: null }
      : {
          supported: false,
          reason:
            "Only a failed or partial kept-payment invoice with its queued amount can be retried.",
        };
  }
  if (
    operation.localModel === "Payment" &&
    (operation.queueType === XERO_OUTBOX_CARD_REFUND_REVERSAL_INVOICE_TYPE ||
      readQueuedOutboxPayload(operation.requestPayload)?.queueType ===
        XERO_OUTBOX_CARD_REFUND_REVERSAL_INVOICE_TYPE)
  ) {
    return cardRefundReversalInvoiceRequeuePayload(operation) &&
      (operation.status === "FAILED" || operation.status === "PARTIAL")
      ? { supported: true, reason: null }
      : {
          supported: false,
          reason:
            "Only a failed or partial failed-card-refund reversal with its queued amount can be retried.",
        };
  }
  // #3953: a change's card payment receipt is retried on its own row, any stored plan kept.
  if (readAdditionalCaptureReceiptPayload(operation.requestPayload)) {
    return operation.status === "FAILED"
      ? { supported: true, reason: null }
      : { supported: false, reason: "Only a failed card payment receipt can be retried." };
  }
  if (groupSettlementInvoiceRequeuePayload(operation)) {
    return operation.status === "FAILED"
      ? { supported: true, reason: null }
      : {
          supported: false,
          reason: "Only a failed group settlement invoice operation can be retried.",
        };
  }

  const appliedCreditChild =
    operation.entityType === "ALLOCATION" &&
    operation.operationType === "ALLOCATE"
      ? readAppliedCreditAllocationChildContext(operation.requestPayload)
      : null;
  if (appliedCreditChild) {
    return {
      supported: false,
      reason: appliedCreditChild.parentOperationId
        ? `Retry the serialized parent applied-credit operation ${appliedCreditChild.parentOperationId}; this child allocation cannot run inline.`
        : "This applied-credit child allocation cannot run inline outside its serialized workflow.",
    };
  }
  if (isLegacyContextlessAppliedCreditAllocationChild(operation)) {
    return {
      supported: false,
      reason:
        "This legacy applied-credit child allocation must be retried through its serialized parent workflow.",
    };
  }

  if (operation.status === "PARTIAL") {
    // #4098 review (money F4): a subscription invoice raised after its charge
    // was closed as already paid is a stray to void, not a payload to repair.
    if (isStrayInvoiceAfterCloseOutcome(operation.responsePayload)) {
      return { supported: false, reason: STRAY_INVOICE_AFTER_CLOSE_OPERATION_REASON };
    }
    if (operation.entityType === "INVOICE" && operation.operationType === "CREATE") {
      const notAPaymentRepair = partialInvoiceNotRepairableReason(operation);
      if (notAPaymentRepair) return { supported: false, reason: notAPaymentRepair };
      return parsePartialInvoiceRepairInput(operation)
        ? { supported: true, reason: null }
        : { supported: false, reason: "Stored invoice payload is incomplete for payment repair." };
    }

    if (operation.entityType === "CREDIT_NOTE" && operation.operationType === "CREATE") {
      // #3993: an edit note the invoice cannot take is not replayed. A payment's
      // refund note is not this row, even if its message happens to say the same.
      if (operation.localModel === "BookingModification") {
        const refusal = modificationNoteInvoiceRefusalRetryReason(operation);
        if (refusal) return { supported: false, reason: refusal };
      }
      if (parseRefundCreditNoteRepairInput(operation)) {
        return { supported: true, reason: null };
      }
      try {
        if (parseModificationCreditNoteRepairInput(operation)) {
          return { supported: true, reason: null };
        }
      } catch (error) {
        // #3535: a recorded plan with a redacted invoice id is never replayed.
        if (error instanceof RedactedClearingPlanError) {
          return { supported: false, reason: error.message };
        }
        throw error;
      }

      return {
        supported: false,
        reason: "Stored credit note payload is incomplete for partial repair.",
      };
    }

    return {
      supported: false,
      reason: "This partial Xero operation does not have a repair handler yet.",
    };
  }

  if (operation.status !== "FAILED") {
    return {
      supported: false,
      reason: "Only failed or partially-completed operations can be retried from this screen.",
    };
  }

  if (operation.entityType === "CONTACT" && operation.operationType === "CREATE") {
    /*
      #3367: the ORGANISATION case is admitted, not refused.

      Stage 2 made a school's Xero customer an operation with
      `localModel: "Organisation"`, and every one of its failure paths — the
      two-homes refusal above all — is recorded FAILED specifically so an
      officer can replay it. Gating this screen on `localModel === "Member"`
      would have answered "contact create retries require a member-local
      record" for exactly those, which is both wrong and a direct contradiction
      of the "stays replayable" claim the module and the officer guide make.

      The retry is the same call the invoice path makes, and it is safe to
      replay for the same reason: the organisation-scoped idempotency key means
      a repeat converges on one Xero contact rather than minting a second.
    */
    if (operation.localModel === "Organisation" && operation.localId) {
      return { supported: true, reason: null };
    }
    return operation.localModel === "Member" && operation.localId
      ? { supported: true, reason: null }
      : {
          supported: false,
          reason:
            "Contact create retries require a member or organisation record.",
        };
  }

  if (operation.entityType === "CONTACT" && operation.operationType === "UPDATE") {
    if (operation.localModel === "Member" && operation.localId) {
      return { supported: true, reason: null };
    }
    // A school's contact-person refresh and its organisation-shape correction
    // are both CONTACT UPDATEs on an Organisation. Re-resolving the school's
    // contact re-runs whichever of the two has not yet been recorded as done,
    // so one replay covers both without a second handler.
    if (operation.localModel === "Organisation" && operation.localId) {
      return { supported: true, reason: null };
    }

    return parseContactUpdateRetryInput(operation)
      ? { supported: true, reason: null }
      : { supported: false, reason: "Stored contact update payload is incomplete." };
  }

  if (operation.entityType === "INVOICE" && operation.operationType === "CREATE") {
    if (
      (operation.localModel === "Payment" || operation.localModel === "Member" || operation.localModel === "BookingModification") &&
      operation.localId
    ) {
      return { supported: true, reason: null };
    }

    if (subscriptionInvoiceRequeuePayload(operation)) return { supported: true, reason: null }; // #3971

    /**
     * #3193 fix round: A SECOND ASK, anchored on the review task whose settled
     * share it bills.
     *
     * That anchor is what stops the booking change's own reads raising it to the
     * combined total. It also meant nothing could retry it: this screen's only
     * supplementary-invoice branch matched `BookingModification`, so a second ask
     * that failed in Xero sat FAILED forever while the booking's audit trail
     * already said the amount was being billed.
     *
     * Retryable only from the payload it was QUEUED with. A second ask bills one settled
     * share, and that figure lives nowhere else - unlike the change's own
     * invoice, which can be rebuilt from the `BookingModification` row.
     * Rebuilding from the task's current `amountCents` would be a guess about
     * what this row was queued with, so it refuses and says so instead.
     *
     * AND THE PAYLOAD IS THERE TO READ, which the first version of this branch
     * assumed and did not check (#3193 fix round, second pass).
     * `createXeroSupplementaryInvoice` records the Xero invoice body on the row
     * BEFORE it calls Xero, so a rejection used to leave a FAILED row holding
     * only the refused request - making this branch dead in the one case it was
     * written for. That handler now keeps a second ask's queued payload and adds
     * the Xero body beside it, so the ordinary Xero-rejection path arrives here
     * replayable. ALP-1119: an officer's Retry runs on a NEW row that never held
     * the payload, so a row whose key names its review share is offered too, and
     * is replayed from the queued row sharing that key (`planSupplementaryInvoiceRetry`,
     * which refuses where none survives). The refusal below is what remains: a
     * row with neither. It is deliberately not a rebuild.
     */
    if (operation.localModel === "ManualRefundTask" && operation.localId) {
      return secondAskMayBeRetried(operation)
        ? { supported: true, reason: null }
        : { supported: false, reason: SECOND_ASK_AMOUNTS_LOST_REASON };
    }

    return {
      supported: false,
      reason: "This invoice retry path is not supported by the current replay helper.",
    };
  }

  if (operation.entityType === "INVOICE" && operation.operationType === "UPDATE") {
    return operation.localModel === "Payment" && operation.localId
      ? { supported: true, reason: null }
      : {
          supported: false,
          reason: "Invoice update retries require a payment-local record.",
        };
  }

  if (operation.entityType === "CREDIT_NOTE" && operation.operationType === "CREATE") {
    if (operation.localModel === "Payment" && operation.localId && parsePaymentCreditNoteRetryInput(operation)) {
      return { supported: true, reason: null };
    }

    if (operation.localModel === "BookingModification" && operation.localId) {
      const refusal = modificationNoteInvoiceRefusalRetryReason(operation);
      if (refusal) return { supported: false, reason: refusal };
      return { supported: true, reason: null };
    }

    if (readBookingClearingNoteRetryInput(operation)) {
      return { supported: true, reason: null };
    }

    if (
      operation.localModel === "MemberSubscription" &&
      operation.localId &&
      parseMembershipCancellationCreditNoteRetryInput(operation)
    ) {
      return { supported: true, reason: null };
    }

    return {
      supported: false,
      reason: "This credit note retry path is not supported by the current replay helper.",
    };
  }

  if (operation.entityType === "ALLOCATION" && operation.operationType === "ALLOCATE") {
    // #1620 applied-credit allocation ops carry a {queueType, bookingId} queued
    // payload (never the generic single-allocation shape parsed below). The
    // retry action CAS-requeues it; only the outbox may claim and execute the
    // multi-provider-call engine.
    const queued = readQueuedOutboxPayload(operation.requestPayload);
    if (queued?.queueType === XERO_OUTBOX_APPLIED_CREDIT_ALLOCATION_TYPE) {
      return { supported: true, reason: null };
    }
    // #3993: an edit note's allocation row Xero refused as paid off is Resolved, not replayed.
    if (operation.localModel === "BookingModification") {
      const refusal = modificationNoteInvoiceRefusalRetryReason(operation);
      if (refusal) return { supported: false, reason: refusal };
    }
    return parseAllocationRetryInput(operation)
      ? { supported: true, reason: null }
      : { supported: false, reason: "Stored allocation payload is incomplete." };
  }
  if (operation.entityType === "ALLOCATION" && operation.operationType === "UPDATE") {
    const queued = readQueuedOutboxPayload(operation.requestPayload);
    return queued?.queueType === XERO_OUTBOX_APPLIED_CREDIT_DEALLOCATION_TYPE
      ? { supported: true, reason: null }
      : { supported: false, reason: "Stored applied-credit deallocation payload is incomplete." };
  }
  if (operation.entityType === "ALLOCATION" && operation.operationType === "DELETE") {
    // #5204: retried through the outbox, like the other applied-credit ledger rows.
    return readQueuedOutboxPayload(operation.requestPayload)?.queueType === XERO_OUTBOX_APPLIED_CREDIT_CASH_RETURN_TYPE
      ? { supported: true, reason: null }
      : { supported: false, reason: "Stored overpayment return payload is incomplete." };
  }

  if (
    operation.entityType === "SUBSCRIPTION" &&
    operation.operationType === "FETCH" &&
    operation.localModel === "Member" &&
    operation.localId
  ) {
    return { supported: true, reason: null };
  }

  return {
    supported: false,
    reason: "This operation type does not have a retry handler yet.",
  };
}

async function getPaymentBookingId(paymentId: string): Promise<string> {
  const payment = await prisma.payment.findUnique({
    where: { id: paymentId },
    select: { bookingId: true },
  });

  if (!payment) {
    throw new XeroOperationRetryError("Payment not found for retry.", 404);
  }

  return payment.bookingId;
}

async function getBookingModificationRetryData(bookingModificationId: string) {
  const modification = await prisma.bookingModification.findUnique({
    where: { id: bookingModificationId },
    select: {
      bookingId: true,
      priceDiffCents: true,
      changeFeeCents: true,
      createdAt: true,
    },
  });

  if (!modification) {
    throw new XeroOperationRetryError("Booking modification not found for retry.", 404);
  }

  return modification;
}

/**
 * #5419: an officer's Retry of a joining fee invoice row. The fee comes from
 * the row, never the club's current settings, and the row is claimed like the
 * booking invoice's, so the outcome lands on it and a resolve or second retry
 * makes this one lose. A retry that sends nothing answers 409, never success.
 */
async function retryEntranceFeeInvoice(
  operation: XeroSyncOperation,
  xero: XeroModule,
  createdByMemberId: string | undefined,
): Promise<{ message: string }> {
  const entranceFee = entranceFeeContextForRetry(operation);
  if (!entranceFee) {
    throw new XeroOperationRetryError(ENTRANCE_FEE_RETRY_UNREADABLE_MESSAGE, 409);
  }
  const invoiceId = await runWithClaimedOriginal(operation.id, (claim) =>
    xero.createXeroEntranceFeeInvoice(operation.localId!, {
      createdByMemberId,
      repairExistingLink: true,
      syncOperation: claim,
      precomputedEntranceFee: entranceFee,
    }),
  );
  if (invoiceId === null) {
    // The handler closed the row without an invoice (an exempt member, or a
    // conflicting invoice already in Xero).
    const closed = await prisma.xeroSyncOperation.findUnique({ where: { id: operation.id }, select: { responsePayload: true } });
    throw new XeroOperationRetryError(entranceFeeRetrySentNothingMessage(closed?.responsePayload), 409);
  }
  return { message: "Retried Xero joining fee invoice creation." };
}

export async function retryXeroSyncOperation(
  operationId: string,
  format: ClubFormat,
  // #3880: `requeueOperationId` is the REQUEUE row it runs under (its own claim).
  // ALP-1179: `repeatForShare` is a settling share's one repeat of an extra invoice Xero never answered (`xero-supplementary-invoice-share-repeat.ts`):
  // refused under the keys where there is no such send any more, tried once, never queued. `retryRowId` is the row it ran on.
  options?: { createdByMemberId?: string; requeueOperationId?: string; repeatForShare?: WaitingShare }
): Promise<{ message: string; retryRowId?: string }> {
  const operation = await prisma.xeroSyncOperation.findUnique({
    where: { id: operationId },
  });

  if (!operation) {
    throw new XeroOperationRetryError("Xero operation not found.", 404);
  }

  refuseRetryIfResolvedInXero(operation);
  if (!operation.replayable) throw new XeroOperationNotReplayableError(400);
  const retryMeta = getXeroOperationRetryMeta(operation);
  if (!retryMeta.supported) {
    throw unsupportedRetryError(operation, retryMeta.reason);
  }
  if (await isRetryOfVoidedRefundRequestNote(operation, prisma)) throw new XeroOperationRetryError(VOIDED_REQUEST_NOTE_RETRY_REASON, 409);

  const organiserExtra = readOrganiserExtraAdjustmentPayload(operation.requestPayload);
  if (organiserExtra) {
    await requeueOutboxRowForRetry(operation, { ...organiserExtra }, ["FAILED", "PARTIAL"], "organiser invoice adjustment");
    return { message: "Queued organiser invoice adjustment retry." };
  }

  const appliedCreditType = appliedCreditRequeueType(operation);
  if (appliedCreditType) {
    // These handlers make multi-step provider calls and have their own durable
    // checkpoint/fencing protocol. Manual retry must never execute them inline:
    // atomically return exactly one failed/partial row to the outbox, whose
    // PENDING -> RUNNING claim is the sole provider-execution authority.
    const queued = await returnOutboxRowToPending({
      operationId: operation.id,
      // No `manuallyResolvedAt` guard here, deliberately (#3635 N2): these
      // rows are retry-only, and a mark on one is void for the retry path.
      where: { status: { in: ["FAILED", "PARTIAL"] } },
      data: UNCLAIMED,
      // #5228: their checkpoints keep the queued request, which stays.
      request: { keep: true },
    });
    if (queued.outcome === "unclaimable") throw new XeroOperationRetryError(unclaimableRequestReason("applied-credit"), 409);
    if (queued.outcome !== "pending") {
      await throwLostRetryClaim(
        operation.id,
        "This applied-credit operation was already queued or claimed by another retry.",
      );
    }
    return { message: appliedCreditRetryMessage(appliedCreditType) };
  }

  // #5245: a school's contact details row goes back to the outbox too, which reads the details fresh.
  const storedPayloadRequeue = organisationContactDetailsRetryLabel(operation) ?? ageUpCreditRetryLabel(operation) ?? ownMoneyOverpaymentRetryLabel(operation) ?? stripeXeroPostingRetryLabel(operation) ?? (isAdminGrantCreditNoteRetry(operation) ? "admin grant credit note" : null); // #4997: a held Stripe posting re-reads the lock and payout in the outbox
  if (storedPayloadRequeue) {
    await requeueOutboxRowForRetry(operation, null, ["FAILED", "PARTIAL"], storedPayloadRequeue);
    return { message: `Queued ${storedPayloadRequeue} retry.` };
  }

  // #3635: the kept late capture's invoice and #3642's group invoice rows go
  // back to the outbox the same way, through one requeue.
  const keptLateCapturePayload = keptLateCaptureInvoiceRequeuePayload(operation);
  if (keptLateCapturePayload) {
    await requeueOutboxRowForRetry(
      operation,
      keptLateCapturePayload,
      ["FAILED", "PARTIAL"],
      "kept-payment invoice",
    );
    return { message: "Queued the kept-payment Xero invoice for retry." };
  }

  const cardRefundReversalPayload = cardRefundReversalInvoiceRequeuePayload(operation);
  if (cardRefundReversalPayload) {
    await requeueOutboxRowForRetry(
      operation,
      cardRefundReversalPayload,
      ["FAILED", "PARTIAL"],
      "failed-card-refund reversal",
    );
    return { message: "Queued the failed-card-refund reversal invoice for retry." };
  }

  // #3924 round 9: a late capture's released change invoice, so its worker's
  // note step runs (`releasedLateCaptureChangeInvoiceRequeuePayload`).
  // ALP-1119: a retry's own row leads back to the row that was queued, and THAT row goes back to the outbox.
  const releasedSource = operation.status === "FAILED" ? await findSupplementaryRetrySource(operation) : null;
  const releasedRow = releasedSource?.row ?? operation;
  const releasedChangeInvoicePayload = releasedLateCaptureChangeInvoiceRequeuePayload(releasedRow);
  if (releasedChangeInvoicePayload && (await isLateCaptureApprovalChangeInvoice(releasedChangeInvoicePayload))) {
    if (options?.repeatForShare) throw supplementaryRefusal(CHANGED_MEANWHILE_REASON);
    // Round 10: one already in Xero is marked resolved, never sent again.
    const refusal = await releasedChangeInvoiceRetryRefusal(operation, releasedRow, releasedChangeInvoicePayload, format);
    if (refusal) throw supplementaryRefusal(refusal);
    // #3953 round 11: decided again under the change's anchor lock (a receipt recording its capture sets it unpaid there), and the stored payload kept - never written back from this earlier read.
    if (typeof releasedChangeInvoicePayload.bookingId === "string") await supplementaryReplayMayRecordPayment({ operationId: releasedRow.id, bookingId: releasedChangeInvoicePayload.bookingId, bookingModificationId: releasedRow.localId! });
    await requeueReleasedChangeInvoice(operation, releasedSource, releasedRow);
    return { message: "Queued the late card charge's change invoice for retry." };
  }

  const additionalCaptureReceipt = readAdditionalCaptureReceiptPayload(operation.requestPayload);
  if (additionalCaptureReceipt) {
    await requeueOutboxRowForRetry(operation, { ...additionalCaptureReceipt }, ["FAILED"], "card payment receipt");
    return { message: "Queued the card payment's Xero receipt for retry." };
  }

  const groupSettlementPayload = groupSettlementInvoiceRequeuePayload(operation);
  if (groupSettlementPayload) {
    await requeueOutboxRowForRetry(
      operation,
      groupSettlementPayload,
      ["FAILED"],
      "group settlement invoice",
    );
    return { message: "Queued the group settlement invoice operation for retry." };
  }

  const subscriptionInvoicePayload = subscriptionInvoiceRequeuePayload(operation);
  const subscriptionChargeId = subscriptionInvoiceChargeId(operation);
  if (subscriptionInvoicePayload && subscriptionChargeId && operation.status === "FAILED") {
    // #4986 (`INV-INT-040`): the route gate already hides Xero Operations while
    // the module is off; this refuses the requeue itself, in the same words.
    if (!(await isXeroInvoicingEnabled())) {
      throw new XeroOperationRetryError(SUBSCRIPTION_INVOICING_XERO_OFF_MESSAGE, 409);
    }
    await refuseSubscriptionInvoiceRetryWithNothingToDo(subscriptionChargeId);
    await requeueOutboxRowForRetry(
      operation,
      subscriptionInvoicePayload,
      ["FAILED"],
      "membership subscription invoice",
      "If the member was invoiced by hand in Xero, mark this operation resolved too; if they still need invoicing, use Retry on the charge in Subscription billing.",
    );
    return { message: "Queued the membership subscription invoice for retry." };
  }

  const xero = await loadXeroDocumentServices();
  const createdByMemberId = options?.createdByMemberId ?? undefined;

  if (operation.status === "PARTIAL") {
    const partialInvoiceRepair = partialInvoiceOperationHasPaymentFault(operation) ? parsePartialInvoiceRepairInput(operation) : null;
    if (
      operation.entityType === "INVOICE" &&
      operation.operationType === "CREATE" &&
      partialInvoiceRepair &&
      operation.localModel &&
      operation.localId
    ) {
      // #4256: claimed first, so a resolve or a second retry landing after the read makes this one write and send nothing.
      const mayBeInXero = cardPaymentMayBeInXero(operation, partialInvoiceRepair.invoiceId);
      return runWithClaimedOriginal(
        operation.id,
        async (claim) => {
          const repair = partialInvoiceRepair;
          // ALP-1300: the steps that failed beside the payment go first; a throw leaves the row PARTIAL, nothing paid.
          await resumeUnfinishedCardInvoice(operation, claim, repair.invoiceId, (unfinishedBookingId) =>
            xero.createXeroInvoiceForBooking(unfinishedBookingId, { syncOperation: claim, createdByMemberId, resumeBeforePaymentRepair: repair.invoiceId }));
          // ALP-1119: a retry's own row holds no queued request; what the invoice pays for is on the row that was queued.
          const queued = await findSupplementaryRetrySource(operation);
          const receiptRow = queued ? { ...operation, requestPayload: queued.row.requestPayload } : operation;
          const close = (paymentOutcome: Record<string, unknown>, message: string, lostMessage = PARTIAL_REPAIR_CLAIM_LOST_MESSAGE, extraLinks?: XeroSyncOperationCompletion["extraLinks"]) =>
            closeRepairOnClaim(claim, { ...repairedPartialInvoiceCompletion(operation, repair.invoiceId, paymentOutcome), extraLinks }, message, lostMessage);
          if (repair.amountCents === 0) {
            const zeroCashRepair = zeroCashRepairOutcome(repair);
            return close(
              { payment: null, paymentSkipped: true, paymentSkipReason: zeroCashRepair.skipReason },
              zeroCashRepair.message,
              REPAIR_RESET_NOT_CLOSED_MESSAGE,
            );
          }
          const recorded = await findRepairPayment(operation, repair, mayBeInXero);
          if (recorded) {
            const result = await close(
              { payment: { paymentID: recorded.paymentId, amount: recorded.amountCents / 100 } },
              "The payment was already recorded in Xero; closed the operation without paying again.",
              "The payment is already recorded in Xero; retry once to close this operation.",
              recorded.extraLinks,
            );
            // One found by the app's own reference is the payment the app sent, though no row of ours names it.
            const [sentRow, sent] = recorded.reference ? [{ ...receiptRow, responsePayload: { payment: { paymentID: recorded.paymentId } } }, { ...repair, reference: recorded.reference }] : [receiptRow, repair];
            await recordRepairCaptureReceipt(sentRow, sent, recorded.paymentId);
            return result;
          }
          const gapSkip = await (await import("@/lib/xero-partial-gap-repair-payment")).skipPartialGapRepairPayment(operation, claim, queued ?? undefined);
          if (gapSkip) return close(gapSkip.paymentOutcome, gapSkip.message); // #4494: overlaps the credit-release sweep's share.
          const paymentId = await xero.createXeroPaymentForInvoice({
            localModel: operation.localModel!,
            localId: operation.localId!,
            invoiceId: repair.invoiceId,
            amountCents: repair.amountCents,
            idempotencyKey: repair.idempotencyKey,
            reference: repair.reference,
            role: repair.linkRole,
            createdByMemberId,
            metadata: invoicePaymentLinkMetadata({ invoiceId: repair.invoiceId, amountCents: repair.amountCents }),
          });
          const result = await close(
            { payment: { paymentID: paymentId, amount: repair.amountCents / 100 } },
            repair.linkRole === "INVOICE_PAYMENT"
              ? "Repaired Xero booking invoice payment recording."
              : "Repaired Xero supplementary invoice payment recording.",
          );
          await recordRepairCaptureReceipt(receiptRow, repair, paymentId);
          return result;
        },
        { from: "PARTIAL", mayBeInXero },
      );
    }

    const refundCreditNoteRepair = parseRefundCreditNoteRepairInput(operation);
    if (
      operation.entityType === "CREDIT_NOTE" &&
      operation.operationType === "CREATE" &&
      refundCreditNoteRepair
    ) {
      // #4256: claimed like the invoice repair; the shared leg completes the row.
      return runWithClaimedOriginal(operation.id, (claim) =>
        repairRefundCreditNoteFollowUpActions(operation, xero, refundCreditNoteRepair, claim),
      { from: "PARTIAL", mayBeInXero: endedWithoutAnAnswer(operation.lastErrorCode) });
    }

    let modificationCreditNoteRepair: ReturnType<typeof parseModificationCreditNoteRepairInput>;
    try {
      modificationCreditNoteRepair = parseModificationCreditNoteRepairInput(operation);
    } catch (error) {
      if (error instanceof RedactedClearingPlanError) {
        throw new XeroOperationRetryError(error.message);
      }
      throw error;
    }
    if (
      operation.entityType === "CREDIT_NOTE" &&
      operation.operationType === "CREATE" &&
      modificationCreditNoteRepair &&
      operation.localModel &&
      operation.localId
    ) {
      const [repair, local] = [modificationCreditNoteRepair, { localModel: operation.localModel, localId: operation.localId }];
      return runWithClaimedOriginal(operation.id, async (claim) => {
        // #4259: claimed like the sibling repairs, reading the plan's links under the claim; it closes its row (it stayed PARTIAL).
        // #4767: a target the generic ALLOCATE retry linked without the note's role (same note, invoice and amount) counts as done - read only, never re-sent.
        const targets = await unallocatedClearingTargets({ ...repair, ...local });
        const lostMessage = (allocated: number) => (allocated > 0 ? MODIFICATION_NOTE_REPAIR_CLAIM_LOST_MESSAGE : REPAIR_RESET_NOT_CLOSED_MESSAGE);
        for (const [allocated, target] of targets.entries()) {
          // #4259 review F2 (as #4680): each allocation goes only while this run still holds its claim.
          if (!(await holdsXeroOperationClaim(claim))) return { message: lostMessage(allocated) };
          await xero.allocateCreditNoteToInvoice(repair.creditNoteId, target.invoiceId, target.amountCents, { ...local, role: repair.allocationRole, createdByMemberId, lookFirst: true });
        }
        return closeRepairOnClaim(claim, {
          status: "SUCCEEDED",
          responsePayload: { ...(asRecord(operation.responsePayload) ?? {}), allocationError: null, repairedAllocations: targets },
          xeroObjectType: "CREDIT_NOTE", xeroObjectId: repair.creditNoteId, xeroObjectNumber: operation.xeroObjectNumber ?? null,
        }, "Repaired Xero modification credit note allocation.", lostMessage(targets.length));
      }, { from: "PARTIAL", mayBeInXero: endedWithoutAnAnswer(operation.lastErrorCode) });
    }

    throw new XeroOperationRetryError(
      "This partial Xero operation does not have a repair handler yet."
    );
  }

  if (operation.entityType === "CONTACT" && operation.operationType === "CREATE") {
    if (operation.localModel === "Organisation" && operation.localId) {
      // #3367. Same call the invoice path makes, and idempotent for the same
      // reason: the organisation-scoped key converges a replay on one contact.
      const { findOrCreateXeroContactForOrganisation } = await import(
        "@/lib/organisation-xero-contacts"
      );
      await findOrCreateXeroContactForOrganisation(operation.localId, {
        createdByMemberId,
      });
      return { message: "Retried Xero contact creation for the organisation." };
    }
    await xero.findOrCreateXeroContact(operation.localId!, { createdByMemberId });
    return { message: "Retried Xero contact creation." };
  }

  if (operation.entityType === "CONTACT" && operation.operationType === "UPDATE") {
    if (operation.localModel === "Organisation" && operation.localId) {
      // Re-resolving the school's contact re-runs the contact-person refresh
      // and the organisation-shape correction, each of which is a no-op once
      // its own marker is recorded. See the support gate above.
      const { findOrCreateXeroContactForOrganisation } = await import(
        "@/lib/organisation-xero-contacts"
      );
      await findOrCreateXeroContactForOrganisation(operation.localId, {
        createdByMemberId,
      });
      return { message: "Retried the Xero contact update for the organisation." };
    }
    const retryInput =
      operation.localModel === "Member" && operation.localId
        ? await buildCurrentMemberContactUpdateRetryInput(operation)
        : parseContactUpdateRetryInput(operation);
    if (!retryInput) {
      throw new XeroOperationRetryError(
        operation.localModel === "Member" && operation.localId
          ? "The current member Xero contact is unavailable. Refresh the member and do not replay the stored contact payload."
          : "Stored contact update payload is incomplete.",
      );
    }
    if (
      !("memberScoped" in retryInput) &&
      containsRedactedContactRetryData(retryInput)
    ) {
      throw new XeroOperationRetryError(
        "Stored contact update payload is redacted and the current member contact could not be used for retry."
      );
    }

    await xero.updateXeroContact(
      retryInput.xeroContactId,
      "memberScoped" in retryInput ? undefined : retryInput.data,
      {
        localModel: operation.localModel ?? undefined,
        localId: operation.localId ?? undefined,
        createdByMemberId,
        preserveXeroName: retryInput.preserveXeroName,
      },
    );

    return { message: "Retried Xero contact update." };
  }

  if (operation.entityType === "INVOICE" && operation.operationType === "CREATE") {
    if (operation.localModel === "Payment") {
      const bookingId = await getPaymentBookingId(operation.localId!);
      // #2262 H3 — CLAIM FIRST. Without this the retry minted inline while the
      // row sat FAILED throughout, invisible to the manual mark-paid
      // settle-time fence (whose in-flight set is PENDING/RUNNING/
      // WAITING_PAYMENT): a settle could commit mid-retry and the retry's
      // create then fired with shouldEmailInvoice flipped TRUE by the settle's
      // source change — Xero emailing an invoice for cash already collected.
      // The status-fenced claim makes the retry visible to that fence for its
      // whole execution, serialises concurrent retries (count !== 1 -> 409),
      // and passing the claim through makes completion/abandon reporting
      // land on THIS row (accurate outbox/ops-panel state instead of a
      // permanently-FAILED row behind a false success message). #3462: the
      // claim and its abandon live in `runWithClaimedOriginal`.
      const invoiceId = await runWithClaimedOriginal(operation.id, (claim) =>
        xero.createXeroInvoiceForBooking(bookingId, { createdByMemberId, repairExistingLink: true, syncOperation: claim }),
      { from: "FAILED" });
      if (invoiceId === null) {
        // The handler abandoned the mint and already closed the operation
        // CANCELLED with the reason. Report honestly — this retry created
        // nothing and never will. #4299 B1: the reason it recorded says which
        // fence: a place the group organiser paid by internet banking, a cancelled
        // booking that owes nothing, or the manual mark-paid provenance re-check.
        const closed = await prisma.xeroSyncOperation.findUnique({ where: { id: operation.id }, select: { responsePayload: true } });
        const { refusal } = asRecord(closed?.responsePayload) ?? {};
        if (refusal === ORGANISER_COMBINED_INVOICE_PLACE_REFUSAL) {
          return { message: `No invoice was created: ${ORGANISER_COMBINED_INVOICE_PLACE_MESSAGE} The operation was closed.` };
        }
        // ALP-1294: the booking was cancelled before it had an invoice, and owes none.
        if (refusal === CANCELLED_BOOKING_NO_INVOICE_REFUSAL) {
          return { message: `No invoice was created: ${cancelledBookingNoInvoiceReason(bookingId)} The operation was closed.` };
        }
        return {
          message:
            "No invoice was created: this booking's payment was manually marked paid (cash / off-Xero), so no Xero invoice is expected. The operation was closed.",
        };
      }
      return { message: await bookingInvoiceRetryMessage(operation.id) };
    }

    if (operation.localModel === "Member") {
      return retryEntranceFeeInvoice(operation, xero, createdByMemberId);
    }

    if (operation.localModel === "BookingModification") {
      // Replay the amounts the invoice was QUEUED with (#1356, following the
      // #1354 queued-payload-first rule), from this row or (ALP-1119) the
      // queued row its key leads back to: the Xero idempotency key embeds the
      // amounts, so replaying them keeps the key identical to the original
      // attempt and Xero dedups instead of creating a second invoice. Only a
      // legacy row, whose queued request is gone and whose key is the change's
      // own figures, is rebuilt from the (signed) modification record.
      const plan = await planSupplementaryInvoiceRetry(operation);
      if (plan?.kind === "refused") throw supplementaryRefusal(plan.reason);
      const source = plan?.kind === "replay" ? plan.source : null;
      const modification = await getBookingModificationRetryData(operation.localId!);
      const amounts = source?.payload ?? modification;
      const netAmountCents = amounts.priceDiffCents + amounts.changeFeeCents;
      if (netAmountCents <= 0) {
        throw new XeroOperationRetryError(
          "Booking modification no longer has a billable Xero delta; a reduction settles via a modification credit note."
        );
      }
      // F7 (#1882): thread recordPayment like the outbox dispatch
      // (`payload.recordPayment ?? true`) — dropping it let the worker's
      // recordPayment=true default book a Xero Payment from the Stripe
      // clearing account for an uncaptured (e.g. Internet-Banking)
      // supplementary invoice. Where no queued payload survives (the flag is
      // gone), derive it from capture evidence: record only when a SUCCEEDED ADDITIONAL Stripe
      // transaction on this booking matches the modification net and
      // postdates the modification (the additional intent is minted with the
      // edit, so an earlier same-amount capture belongs to another edit).
      // Never record cash without evidence — a skipped payment stays
      // recoverable via the PARTIAL invoice-repair path.
      const recordPayment = source
        ? source.recordPayment
        : Boolean(
            await prisma.paymentTransaction.findFirst({
              where: {
                payment: { bookingId: modification.bookingId },
                kind: "ADDITIONAL",
                source: "STRIPE",
                status: "SUCCEEDED",
                amountCents: netAmountCents,
                createdAt: { gte: modification.createdAt },
              },
              select: { id: true },
            })
          );
      // #3953 round 9 (`INV-PAY-139`): asked again under the change's anchor lock - a capture's receipt may record it, or have set the queued row unpaid.
      const replay = recordPayment ? await supplementaryReplayMayRecordPayment({ operationId: source?.row.id ?? operation.id, bookingId: modification.bookingId, bookingModificationId: operation.localId! }) : null;
      const retryRowId = await raiseSupplementaryInvoiceOnItsClaim({ operation, source, repeatForShare: options?.repeatForShare }, {
        bookingId: modification.bookingId,
        priceDiffCents: amounts.priceDiffCents,
        changeFeeCents: amounts.changeFeeCents,
        bookingModificationId: operation.localId!,
        createdByMemberId,
        recordPayment: replay?.recordPayment ?? false,
        repairExistingLink: true,
        captureIntentId: source?.payload.paymentIntentId, // #4525 review: the receipt names the capture the invoice was queued with
        format,
      });
      if (replay?.raisedUnpaid) return { message: "Retried Xero supplementary invoice creation, raised unpaid: the card payment it would record is recorded by its own receipt, or overlaps a credit-release payment.", retryRowId };
      return { message: replayedSupplementaryInvoiceMessage(source), retryRowId };
    }

    if (operation.localModel === "ManualRefundTask") {
      // #3193 fix round: replay a SECOND ASK exactly as it was queued, from this
      // row or (ALP-1119) the queued row its key leads back to. That payload is the
      // only record of the share it bills, so `planSupplementaryInvoiceRetry`
      // refuses where none survives, and nothing is ever rebuilt.
      const plan = await planSupplementaryInvoiceRetry(operation);
      const source = plan?.kind === "replay" ? plan.source : null;
      const secondAsk = source?.payload;
      if (!secondAsk || !isSecondAskPayload(secondAsk)) {
        throw supplementaryRefusal(plan?.kind === "refused" ? plan.reason : SECOND_ASK_AMOUNTS_LOST_REASON);
      }
      await raiseSupplementaryInvoiceOnItsClaim({ operation, source }, {
        bookingId: secondAsk.bookingId,
        priceDiffCents: secondAsk.priceDiffCents,
        changeFeeCents: secondAsk.changeFeeCents,
        bookingModificationId: secondAsk.bookingModificationId,
        shortfallReviewTaskId: secondAsk.shortfallReviewTaskId,
        createdByMemberId,
        format,
        // NEVER a payment, and hard-coded rather than read off the payload
        // because it is a property of what a second ask IS: it is raised only
        // when the change's invoice had already gone out, so on the card route
        // the card was taken at the earlier figure and nothing has been paid
        // against this one. Recording a payment here would invent money.
        recordPayment: false,
        repairExistingLink: true,
      });
      return {
        message:
          "Retried the second Xero supplementary invoice for a settled booking-review share.",
      };
    }
  }

  if (operation.entityType === "INVOICE" && operation.operationType === "UPDATE") {
    if (operation.localModel === "Payment") {
      const bookingId = await getPaymentBookingId(operation.localId!);
      await xero.updateXeroBookingInvoiceForBooking(bookingId, {
        createdByMemberId,
        repairExistingLink: true,
      });
      return { message: "Retried Xero booking invoice update." };
    }
  }

  if (operation.entityType === "CREDIT_NOTE" && operation.operationType === "CREATE") {
    if (isRemainderNoteCreate(operation)) return releaseRemainderNote(operation.id);
    if (operation.localModel === "Payment") {
      const refundCreditNoteRepair = parseRefundCreditNoteRepairInput(operation);
      if (refundCreditNoteRepair) {
        // #4256: claimed like the PARTIAL repair; a throw abandons it to FAILED. #4356: marked (`INV-INT-029`).
        return runWithClaimedOriginal(operation.id, (claim) =>
          repairRefundCreditNoteFollowUpActions(operation, xero, refundCreditNoteRepair, claim),
        { marker: XERO_REFUND_NOTE_REPAIR_RUNNING_CODE });
      }

      const retryInput = parsePaymentCreditNoteRetryInput(operation);
      if (!retryInput) throw new XeroOperationRetryError("Stored credit note payload is incomplete.");

      if (retryInput.kind === "refund") {
        // F4 (#1354): re-enter delta mode when the payload carries a
        // watermark OR the operation's denormalized queue type says this was
        // a per-delta refund note whose payload was later overwritten with
        // the Xero request shape. The advisory value 0 is safe:
        // createXeroCreditNote recomputes coverage at execution time.
        // #3880 F2: and a review's note is a delta note whatever row carries
        // it - an inline row a requeue created has no queue type, and single-
        // note mode would call the cancellation's note this refund's cover.
        // #3827 (D-3813-8): a refund request's own note is never a per-delta
        // note - it is keyed by its request, for exactly its amount.
        const retriedReviewTaskId = queuedReviewTaskId(operation);
        const retriedCardRefundId = cardRefundIdOfNoteRow(operation);
        const deltaWatermarkCents = retryInput.refundRequestId
          ? undefined
          : retryInput.watermarkCents ??
            (operation.queueType === XERO_OUTBOX_REFUND_CREDIT_NOTE_TYPE || retriedReviewTaskId
              ? 0
              : undefined);
        await xero.createXeroCreditNote(operation.localId!, retryInput.amountCents, {
          createdByMemberId,
          repairExistingLink: true,
          ...(deltaWatermarkCents !== undefined
            ? { watermarkCents: deltaWatermarkCents }
            : {}),
          ...(retryInput.refundMethod ? { refundMethod: retryInput.refundMethod } : {}),
          // #3935: the officer's cash answer, so the retried note says the same.
          ...(retryInput.noteWording ? { noteWording: retryInput.noteWording } : {}),
          ...(retryInput.paymentIntentId ? { paymentIntentId: retryInput.paymentIntentId } : {}),
          ...(retryInput.documentDate ? { documentDate: retryInput.documentDate } : {}),
          // #3924 round 7: a paid-another-way close's note retries as its own, on the invoice it named.
          ...(retryInput.paidAnotherWayTaskId ? { paidAnotherWayTaskId: retryInput.paidAnotherWayTaskId } : {}),
          ...(retryInput.creditsInvoiceId ? { creditsInvoiceId: retryInput.creditsInvoiceId } : {}),
          ...(retryInput.handBackTaskId ? { handBackTaskId: retryInput.handBackTaskId } : {}),
          // #4312: the card refund this row answers - its payload, else its key, which an older worker's rewrite keeps.
          ...(retriedCardRefundId ? { cardRefundId: retriedCardRefundId } : {}),
          ...(retryInput.refundRequestId ? { refundRequestId: retryInput.refundRequestId } : {}),
          ...(options?.requeueOperationId ? { requeueOperationId: options.requeueOperationId } : {}),
          ...(retriedReviewTaskId ? { reviewTaskId: retriedReviewTaskId } : {}),
          retryOfOperationId: operation.id, // #4051: the new row names this one, so the two count once
        });
        return { message: "Retried Xero refund credit note creation." };
      }

      await xero.createUnappliedXeroCreditNote(operation.localId!, retryInput.amountCents, format, {
        createdByMemberId,
        repairExistingLink: true, memberCreditId: retryInput.memberCreditId, // #4685
      });
      return { message: "Retried Xero account-credit note creation." };
    }

    if (operation.localModel === "Booking") {
      const clearingRetry = readBookingClearingNoteRetryInput(operation);
      if (!clearingRetry) {
        throw new XeroOperationRetryError(
          "Stored invoice-clearing credit note payload is incomplete."
        );
      }
      await xero.createXeroCreditNoteForModification({
        bookingId: operation.localId!,
        refundAmountCents: clearingRetry.amountCents,
        createdByMemberId,
        repairExistingLink: true,
        ...clearingRetry.wording,
        format,
      });
      return { message: "Retried Xero invoice-clearing credit note creation." };
    }

    if (operation.localModel === "BookingModification") {
      const modification = await getBookingModificationRetryData(operation.localId!);
      // Replay the enqueued (policy-limited) refund amount when it survives
      // (#1356, #1354 queued-payload-first): the classifier caps the credit at
      // the cancellation-policy settlement, which the modification row does
      // not record, and the amount is embedded in the Xero idempotency key —
      // rebuilding a different amount both over-credits and breaks dedup. The
      // executor-overwritten payload preserves refundAmountCents too, so only
      // fully-legacy rows fall back to the record; that fallback is the NET of
      // the signed components (a mixed-sign edit only returns the net —
      // |priceDiff| alone would over-credit by the fee), mirroring the primary
      // classifier's abs(net) fallback when no settlement amount is available.
      const queuedPayload = readQueuedOutboxPayload(operation.requestPayload);
      const storedRefundAmountCents =
        queuedPayload?.queueType === XERO_OUTBOX_MODIFICATION_CREDIT_NOTE_TYPE ||
        queuedPayload?.queueType === XERO_OUTBOX_MODIFICATION_ACCOUNT_CREDIT_NOTE_TYPE
          ? queuedPayload.refundAmountCents
          : readNumber(asRecord(operation.requestPayload)?.refundAmountCents);
      const netAmountCents = getModificationNetAmountCents(modification);
      const refundAmountCents =
        storedRefundAmountCents ??
        (netAmountCents < 0 ? Math.abs(netAmountCents) : 0);
      if (refundAmountCents <= 0) {
        throw new XeroOperationRetryError("Booking modification no longer has a refundable Xero delta.");
      }

      // #3791: both payload shapes (queued and executed) carry the task under
      // one key, so it is read raw like the refund method below.
      const retriedReviewTaskId = queuedReviewTaskId(operation);

      // An account-credit settlement must be rebuilt as an UNAPPLIED credit
      // note, never applied against the invoice — the member already holds
      // the matching spendable credit locally. Discriminate via the queued
      // payload, falling back to the enqueue-time queueType column when a
      // prior execution overwrote the payload (#1354 decision 2).
      const isAccountCredit =
        queuedPayload?.queueType === XERO_OUTBOX_MODIFICATION_ACCOUNT_CREDIT_NOTE_TYPE ||
        (!queuedPayload &&
          operation.queueType === XERO_OUTBOX_MODIFICATION_ACCOUNT_CREDIT_NOTE_TYPE);
      if (isAccountCredit) {
        const paymentId =
          queuedPayload?.queueType === XERO_OUTBOX_MODIFICATION_ACCOUNT_CREDIT_NOTE_TYPE
            ? queuedPayload.paymentId
            : (
                await prisma.booking.findUnique({
                  where: { id: modification.bookingId },
                  select: { payment: { select: { id: true } } },
                })
              )?.payment?.id;
        if (!paymentId) {
          throw new XeroOperationRetryError(
            "No payment exists to anchor the modification account-credit note retry."
          );
        }

        await xero.createUnappliedXeroCreditNoteForModification({
          paymentId,
          refundAmountCents,
          bookingModificationId: operation.localId!,
          // #3791: a review task's share rebuilds its own task-scoped key.
          reviewTaskId: retriedReviewTaskId,
          createdByMemberId,
          format,
        });
        return { message: "Retried Xero modification account-credit note creation." };
      }

      // `INV-PAY-101`: both payload shapes carry the method under one key; the
      // execution-time shape is not the typed queued payload, so it is read raw.
      // #3791: an invoice-allocated note for a review's given-back credit reads
      // "account credit", so this note - unlike a payment's refund note - can
      // carry any of the three.
      const modificationRefundMethod = parseRefundMethod(asRecord(operation.requestPayload)?.refundMethod);
      // #3536: the two booking-edit wordings ride beside the method, so a retry
      // says what the original attempt would have said.
      const { noteWording: modificationNoteWording } = readModificationNoteWording(
        asRecord(operation.requestPayload),
      );
      await xero.createXeroCreditNoteForModification({
        bookingId: modification.bookingId,
        refundAmountCents,
        bookingModificationId: operation.localId!,
        reviewTaskId: retriedReviewTaskId,
        createdByMemberId,
        repairExistingLink: true,
        ...(modificationRefundMethod ? { refundMethod: modificationRefundMethod } : {}),
        ...(modificationNoteWording ? { noteWording: modificationNoteWording } : {}),
        // #3993: a retried row that already sent its create may have a note in Xero.
        ...(modificationNoteCreateWasSent(operation.requestPayload) ? { earlierCreateSent: true } : {}),
        format,
      });
      return { message: "Retried Xero modification credit note creation." };
    }

    if (operation.localModel === "MemberSubscription") {
      const retryInput = parseMembershipCancellationCreditNoteRetryInput(operation);
      if (!retryInput) {
        throw new XeroOperationRetryError(
          "Stored membership cancellation credit note payload is incomplete."
        );
      }

      const { createXeroMembershipCancellationCreditNote } = await import(
        "@/lib/membership-cancellation-xero"
      );
      await createXeroMembershipCancellationCreditNote({
        subscriptionId: operation.localId!,
        requestId: retryInput.requestId,
        participantId: retryInput.participantId,
        createdByMemberId,
        // #4373: no claim is taken here; the row as read is the one its outcome may land on (`INV-INT-029`).
        syncOperation: operation,
      });
      return { message: "Retried Xero membership cancellation credit note creation." };
    }
  }

  if (operation.entityType === "ALLOCATION" && operation.operationType === "ALLOCATE") {
    // Applied-credit queue shapes are intercepted by the CAS-requeue branch
    // above. Keep this guard fail-closed if control flow is ever rearranged.
    const queued = readQueuedOutboxPayload(operation.requestPayload);
    if (queued?.queueType === XERO_OUTBOX_APPLIED_CREDIT_ALLOCATION_TYPE) {
      throw new XeroOperationRetryError(
        "Applied-credit allocation retries must be queued through the outbox.",
      );
    }
    if (readAppliedCreditAllocationChildContext(operation.requestPayload)) {
      throw new XeroOperationRetryError(
        "Applied-credit child allocations must be retried through their serialized parent workflow.",
      );
    }
    if (isLegacyContextlessAppliedCreditAllocationChild(operation)) {
      throw new XeroOperationRetryError(
        "Legacy applied-credit child allocations must be retried through their serialized parent workflow.",
      );
    }

    const retryInput = parseAllocationRetryInput(operation);
    if (!retryInput) {
      throw new XeroOperationRetryError("Stored allocation payload is incomplete.");
    }

    await xero.allocateCreditNoteToInvoice(
      retryInput.creditNoteId,
      retryInput.invoiceId,
      retryInput.amountCents,
      {
        localModel: operation.localModel ?? undefined,
        localId: operation.localId ?? undefined,
        createdByMemberId, lookFirst: true,
      }
    );

    return { message: "Retried Xero credit note allocation." };
  }
  if (operation.entityType === "ALLOCATION" && operation.operationType === "UPDATE") {
    const queued = readQueuedOutboxPayload(operation.requestPayload);
    if (queued?.queueType !== XERO_OUTBOX_APPLIED_CREDIT_DEALLOCATION_TYPE) {
      throw new XeroOperationRetryError("Stored applied-credit deallocation payload is incomplete.");
    }
    throw new XeroOperationRetryError(
      "Applied-credit deallocation retries must be queued through the outbox.",
    );
  }

  if (operation.entityType === "SUBSCRIPTION" && operation.operationType === "FETCH") {
    const retryInput = parseSubscriptionRetryInput(operation);
    await xero.checkMembershipStatus(operation.localId!, retryInput?.seasonYear);
    return { message: "Retried Xero membership status refresh." };
  }

  throw new XeroOperationRetryError("This Xero operation does not have a retry handler yet.");
}
