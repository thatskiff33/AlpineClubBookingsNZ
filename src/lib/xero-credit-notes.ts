/**
 * Xero credit note creation, allocation, and refund-credit-note settlement.
 *
 * Owns three closely-related accounting documents:
 *
 * - `createXeroCreditNote` (refund credit note settled by a Stripe-refund
 *   credit-note payment in the same flow)
 * - `createUnappliedXeroCreditNote` (account credit balance, used for
 *   member-credit refunds rather than money out)
 * - `allocateCreditNoteToInvoice` (apply an unapplied credit note against
 *   an invoice via Xero allocation)
 *
 * The account-credit note's stamp onto the member's credit lives in
 * `xero-account-credit-note-stamp.ts` (#4685).
 */

import { retryOfOperationStamp } from "@/lib/refund-note-retry-group";
import { reviewTaskKeyParts } from "@/lib/xero-review-task-key";
import { assertNoRefundCreditNoteInFlight, passUnrecordedRefundNoteFence } from "@/lib/xero-refund-note-in-flight";
import { recordCreatedRefundNote, RefundNoteNotRecordedError } from "@/lib/xero-refund-note-record";
import { neverReceivedSizingStamp } from "@/lib/xero-payment-credit-note-payload";
import { adoptExistingRefundNote } from "@/lib/xero-existing-refund-note";
import { readCanonicalRefundNoteField, refundNoteKeyAfterVoidParts, refundRequestOwnNotes, type RefundNoteKeyScope, xeroCreditNoteSnapshotMetadata } from "@/lib/xero-refund-note-status";
import { ACCOUNT_CREDIT_NOTE_ROLE, MODIFICATION_ACCOUNT_CREDIT_NOTE_ROLE } from "@/lib/xero-booking-credit-note-link-roles";
import {
  XERO_OUTBOX_ACCOUNT_CREDIT_NOTE_TYPE,
  XERO_OUTBOX_MODIFICATION_ACCOUNT_CREDIT_NOTE_TYPE,
} from "@/lib/xero-operation-outbox-payload";
import {
  findKeptLateCaptureInvoiceIdForPayment,
  findLateCapturePaymentIntents,
  readLateCaptureXeroReceipt,
} from "@/lib/late-capture-xero-receipt";
import {
  readResolvedRefundCreditNoteCoverage,
  sumRefundCreditNoteCoverageCents,
} from "@/lib/xero-resolved-in-xero-fences";
import { CreditNote, type LineItem } from "xero-node";
import { PaymentSource } from "@prisma/client";
import { prisma } from "./prisma";
import { bookingOwner } from "@/lib/booking-owner";
import logger from "@/lib/logger";
import { resolveRefundNoteEligibleCash } from "@/lib/refund-note-eligible-cash";
import {
  CardRefundNoteHeldError,
  cardRefundGapCents,
  cardRefundVoidHeldMessage,
  heldShareCents,
  paymentIdsWithVoidedNote,
  readCloseVoidShares,
  readCardRefundVoidHold,
  SKIPPED_AWAITING_OFFICER_KEY,
} from "@/lib/card-refund-void-hold";
import { paidAnotherWayCloseNoteRowsWhere, readPaidAnotherWayCloseShare, readPaidAnotherWayUncoveredCents } from "@/lib/card-refund-paid-another-way-cash";
import { cardRefundNoteKey } from "@/lib/card-refund-own-note-share";
import { readCardRefundNoteRoom } from "@/lib/late-capture-note-room";
import { buildXeroInvoiceUrl } from "@/lib/xero-links";
import {
  buildXeroIdempotencyKey,
  completeXeroSyncOperation,
  failXeroSyncOperation,
  findCanonicalPaymentRefundCreditNote,
  sanitizeForJson,
  startXeroSyncOperation,
  upsertXeroObjectLink,
} from "@/lib/xero-sync";
import { callXeroApi, getAuthenticatedXeroClient } from "./xero-api-client";
import { getResolvedAccountMapping } from "./xero-mappings";
import { hutFeeMappingLineCodes } from "@/lib/xero-hut-fee-account-rule";
import { hutFeeRefundLine } from "@/lib/xero-hut-fee-line-codes";
import { retryXeroWriteWithContactRepair, type FindOrCreateXeroContactOptions } from "./xero-contacts";
import {
  findOrCreateXeroContactForInvoicedParty,
  invoicedPartyContactRepair,
} from "@/lib/organisation-xero-contacts";
import { formatDateOnly } from "@/lib/date-only";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import { xeroLineTax } from "@/lib/xero-tax-rendering";
import { resolveXeroTaxRendering } from "@/lib/xero-tax-anchors";
import { xeroDocumentDateForClubToday } from "@/lib/xero-provider-dates";
import { buildSyntheticAllocationId } from "./xero-invoice-helpers";
import { failAllocation } from "@/lib/xero-credit-note-spent-detail";
import { resolveModificationDocumentLineItems } from "@/lib/xero-modification-line-items";
import type { CashRefundMethod } from "./xero-invoice-payments";
import {
  finishRefundCreditNoteSettlement,
  refundCreditNoteCompletion,
  recordSentRefundNotePaymentManifest,
  refundNoteSettlementInterrupted,
  settleRefundCreditNote,
} from "@/lib/xero-refund-note-settlement";
import {
  buildRefundDocumentDescription,
  buildRefundDocumentReference,
  readRefundNoteWording,
  resolveRefundNoteMethod,
} from "@/lib/xero-refund-method";
import type { RefundNoteWording } from "@/lib/xero-refund-method";
import type { ClubFormat } from "@/lib/club-format";
import { stampBookingModificationCreditXeroNote, stampCancellationCreditXeroNote } from "@/lib/xero-account-credit-note-stamp";
import { REFUND_REQUEST_CREDIT_NOTE_ROLE } from "@/lib/refund-request-credit-note";
import type { XeroOperationClaim } from "@/lib/xero-operation-outcome-guard";
import { recordRefundNoteManifest } from "@/lib/member-money/doors";

/** #4104: how often a card note re-reads the closes' figure until it agrees with the cash read between. */
const STABLE_CLOSE_READ_ATTEMPTS = 3;

export interface CreateXeroRefundCreditNoteOptions
  extends FindOrCreateXeroContactOptions {
  syncOperation?: XeroOperationClaim;
  /**
   * Cumulative refunded-cents watermark this note settles up to (#1162). When
   * set, the payment is refunded per-delta (Stripe): skip only when an active
   * refund credit note already covers this watermark, and key the note/payment
   * on the watermark so equal-amount deltas do not collide. Undefined keeps the
   * legacy single-note behaviour for non-per-delta callers.
   */
  watermarkCents?: number;
  /**
   * How the money went back (`INV-PAY-101`, #3529): the wording on the note and
   * the bank account its settling payment posts to. Threaded from the caller
   * that made the settlement decision through the outbox payload. Absent on
   * rows queued before the field existed, where the payment's source is the
   * only evidence and `defaultRefundMethodForPaymentSource` reads it.
   */
  refundMethod?: CashRefundMethod;
  /**
   * #3935 (`INV-PAY-116`): the officer said a review's hand-back went back in
   * cash. Words only: the note still settles as `refundMethod` says, and it
   * counts only beside the internet-banking method (`readRefundNoteWording`).
   */
  noteWording?: RefundNoteWording;
  /** #3635 round-3 R4: the late capture this note answers (its receipt is named). */
  paymentIntentId?: string;
  /** #3880: the operator's REQUEUE row this retry runs under - its own claim. */
  requeueOperationId?: string;
  retryOfOperationId?: string; // #4051: the row an officer's retry runs again, recorded on the new row
  /** #3880: the review task this note answers; kept in the payload for a retry. */
  reviewTaskId?: string;
  /** #3635 round-3 R3: the club day the refund left Stripe; omitted, today. */
  documentDate?: string;
  /**
   * #3924 round 7 (`INV-PAY-122`): the bank record this note answers - a
   * close, a shortfall (#4097), a re-confirmed refund (#4162) or a later
   * hand-back (#4287) - one of several notes, never the canonical pointer.
   */
  paidAnotherWayTaskId?: string;
  /**
   * #3924 round 7 (money M5): the invoice this note credits, named by the
   * caller - a paid-another-way close of a late capture's refund names that
   * capture's receipt, without `paymentIntentId` (which would count this bank
   * note as the capture's card refund note).
   */
  creditsInvoiceId?: string;
  /**
   * #4162 (`INV-ADDPAY-042`): the bank hand-back task whose completion this
   * note records. Rides the executed row only, so a void can be matched to it.
   */
  handBackTaskId?: string;
  /** #4312 (`INV-ADDPAY-047`): the card refund on a bank transfer this note answers - keyed and sized on it alone. */
  cardRefundId?: string;
  /**
   * #3827 (D-3813-8, `INV-PAY-118`): this is that refund request's OWN note,
   * raised when its task is marked paid back. Keyed by the request, linked
   * under `REFUND_REQUEST_CREDIT_NOTE_ROLE`, never per-delta and never the
   * payment's one refund-note pointer.
   */
  refundRequestId?: string;
}

/**
 * #3827 (D-3813-8): the one key of a refund request's own refund credit note -
 * its outbox row's correlation and idempotency key and the Xero idempotency
 * key alike. Keyed by the request, never by the amount. #4195: the Xero key of
 * a note raised after the request's own note was voided gains `afterVoid`
 * (`refundNoteKeyAfterVoidParts`), so Xero never replays the voided note.
 */
export function refundRequestCreditNoteKey(paymentId: string, refundRequestId: string, afterVoid: readonly string[] = []): string {
  return buildXeroIdempotencyKey("payment", paymentId, "refund-request-credit-note", refundRequestId, "v1", ...afterVoid);
}

/** Stamped on a late-capture refund note the app does not raise (`INV-PAY-110`). */
export const LATE_CAPTURE_REFUND_NOTE_SKIPPED = "late-capture-refund-not-app-recorded";

function readLinkWatermarkCents(metadata: unknown): number | null {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    return null;
  }
  const value = (metadata as Record<string, unknown>).watermarkCents;
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export interface CreateXeroUnappliedCreditNoteOptions
  extends FindOrCreateXeroContactOptions {
  syncOperation?: XeroOperationClaim;
  bookingModificationId?: string;
  /**
   * #3791: one review task's share of the modification. Scopes the Xero key to
   * that task (`reviewTaskKeyParts`) and skips the anchor-wide link short-cut,
   * since a sibling review's note on the same edit is a different document.
   */
  reviewTaskId?: string;
  /** #4685: the cancellation credit the note is for, stamped by id; absent on older rows. */
  memberCreditId?: string;
}

export async function createXeroCreditNote(
  paymentId: string,
  refundAmountCents: number,
  options?: CreateXeroRefundCreditNoteOptions
): Promise<string> {
  const payment = await prisma.payment.findUnique({
    where: { id: paymentId },
    include: {
      booking: {
        // #3369: the owner may be an Organisation; bookingOwner() reads both.
        include: { member: true, organisation: { select: { name: true, email: true } }, guests: true },
      },
    },
  });

  if (!payment) throw new Error(`Payment not found: ${paymentId}`);
  const queuedOperation = options?.syncOperation ?? null;
  const queuedOperationId = queuedOperation?.id ?? null;
  // #3635 (`INV-PAY-110`, round-3 R5): a note for a LATE CAPTURE names that
  // capture's own receipt - its kept invoice, or its change's supplementary
  // invoice - and never `payment.xeroInvoiceId`, which for a late capture is
  // the pre-cancel invoice the cancel already cleared. With no receipt the app
  // recorded (none, or one an officer recorded and resolved by hand) no note is
  // raised: the row completes as skipped, and the repair tool tells an officer
  // to record the refund by hand. A released invoice not yet in Xero is a
  // transient failure, retried like any other.
  const lateCaptureIntent =
    options?.paymentIntentId &&
    (await findLateCapturePaymentIntents([options.paymentIntentId])).has(options.paymentIntentId)
      ? options.paymentIntentId
      : null;
  let originalInvoiceId: string | null;
  if (lateCaptureIntent) {
    const receipt = await readLateCaptureXeroReceipt(lateCaptureIntent);
    if (receipt.kind !== "recorded") {
      logger.warn(
        { paymentId, paymentIntentId: lateCaptureIntent, receipt: receipt.kind },
        "Late-capture refund credit note not raised: the app never recorded this capture's receipt in Xero"
      );
      if (queuedOperation) {
        await completeXeroSyncOperation(queuedOperation, {
          responsePayload: {
            skipped: LATE_CAPTURE_REFUND_NOTE_SKIPPED,
            receipt: receipt.kind,
            paymentIntentId: lateCaptureIntent,
          },
        });
      }
      return "";
    }
    if (!receipt.invoiceId) {
      throw new Error(
        `The receipt of late capture ${lateCaptureIntent} has not reached Xero yet, so its refund credit note waits for it`
      );
    }
    originalInvoiceId = receipt.invoiceId;
  } else {
    // A note for the payment as a whole: a kept capture's own invoice first,
    // since the payment's own may be the cleared pre-cancel one. The note is
    // unallocated either way (it settles by its own refund payment), so the id
    // records which document it answers.
    // #3924 round 7: a caller that named the invoice it credits is taken at
    // its word - a paid-another-way close of a late capture's refund names
    // that capture's receipt, which the payment-wide default could miss.
    originalInvoiceId =
      options?.creditsInvoiceId ??
      (await findKeptLateCaptureInvoiceIdForPayment(paymentId)) ??
      payment.xeroInvoiceId;
  }
  if (!originalInvoiceId) {
    throw new Error(`No Xero invoice linked to payment: ${paymentId}`);
  }
  const refundRequestId = options?.refundRequestId ?? null;
  // #4312: a card refund's own row carries no watermark (so an older release's worker runs it as the one note it
  // would have folded into, never a payment-wide delta); it is a delta note all the same, sized on its refund.
  const ownNoteWatermarkCents = options?.watermarkCents ?? (options?.cardRefundId && !options.paidAnotherWayTaskId ? 0 : undefined);
  // #6010 (`INV-ADDPAY-069`): a card row from before per-refund notes names no watermark, and the single-note
  // branch below neither sizes its note from the gap nor reads the hold. With a voided note on the payment, marked
  // or not, it is sized as a delta, so it raises only what is uncovered and no officer must answer for.
  const isUnsizedCardRow = ownNoteWatermarkCents === undefined && refundRequestId === null && payment.source === PaymentSource.STRIPE;
  const hasVoidedNote = async () => (await paymentIdsWithVoidedNote(prisma, [paymentId])).has(paymentId);
  const watermarkCents = ownNoteWatermarkCents ?? (isUnsizedCardRow && (await hasVoidedNote()) ? 0 : undefined);
  // #3827 (D-3813-8): a refund request's own note is never per-delta.
  const isDeltaMode =
    refundRequestId === null &&
    typeof watermarkCents === "number" && Number.isFinite(watermarkCents);
  // #3880: a review's non-Stripe delta note is one of several (`isPerDeltaRefundNoteLink`).
  // #3924 round 7: so is a paid-another-way close's note (`paidAnotherWayTaskId`).
  const perRefundNote =
    isDeltaMode &&
    payment.source !== PaymentSource.STRIPE &&
    (Boolean(options?.reviewTaskId) || Boolean(options?.paidAnotherWayTaskId) || Boolean(options?.cardRefundId));
  const { refundMethod, refundMethodRecorded } = resolveRefundNoteMethod(
    options?.refundMethod,
    payment.source,
  );
  // #3935: what the note SAYS; the settlement still reads `refundMethod`.
  const noteWording = readRefundNoteWording({ noteWording: options?.noteWording, refundMethod });
  const documentWording = noteWording ?? refundMethod;
  // The credit note's own date decides which GST period and financial year the
  // refund lands in, so it is the club's calendar day (INV-DATE-019, #2834).
  // #3635 round-3 R3: a late capture's refund noted after the fact is dated the
  // day it left Stripe, so it lands in the period the payout does.
  const resolveCreditNoteDate = async () =>
    options?.documentDate ??
    xeroDocumentDateForClubToday(await readClubTimeZoneOutsideRequest());

  // #3548 (`INV-PAY-111`): this row's OWN recorded note, before any coverage
  // read or mint. A row that already raised a note and recorded no outcome
  // for it is finished on that note, never a second one.
  if (queuedOperation) {
    const own = await prisma.xeroSyncOperation.findUnique({
      where: { id: queuedOperation.id },
      select: { xeroObjectId: true, correlationKey: true, idempotencyKey: true },
    });
    if (
      own?.xeroObjectId &&
      (await refundNoteSettlementInterrupted(paymentId, own.xeroObjectId, {
        ignoreOperationId: queuedOperation.id,
      }))
    ) {
      try {
        await finishRefundCreditNoteSettlement({
          operation: queuedOperation,
          paymentId,
          creditNoteId: own.xeroObjectId,
          creationKeys: [own.correlationKey, own.idempotencyKey],
          originalInvoiceId,
          refundMethod,
          refundMethodRecorded,
          fallbackPaymentDate: resolveCreditNoteDate,
          refundRequestId,
        });
      } catch (error) {
        await failXeroSyncOperation(queuedOperation, error);
        throw error;
      }
      await recordRefundNoteManifest({ paymentId, bookingId: payment.booking.id, creditNoteId: own.xeroObjectId, source: { kind: "REPLAY", operationId: queuedOperation.id } });
      return own.xeroObjectId;
    }
  }

  if ((await passUnrecordedRefundNoteFence(paymentId, queuedOperation)) === "closed") return ""; // #4688, #4692 (`INV-INT-035`)
  let existingCreditNoteId: string | null = null;
  let existingCreditNoteNumber: string | null = null;
  // F4 (#1354): in delta mode the amounts billed to Xero are derived from
  // EXECUTION-TIME state, not the enqueue-time request. The enqueue-time
  // watermark can be stale: two Stripe refunds inside one outbox interval
  // give the second operation a LOWER watermark than the first, and
  // oldest-first execution then treated the first note as covering — the
  // second delta was marked SUCCEEDED without creating anything.
  // #2902 (INV-PAY-050): the cumulative total a refund note may cover is the
  // provider-backed CASH refund evidence (`resolveStripeCashRefundEvidence`),
  // never the raw refundedAmountCents mirror — the mirror also counts
  // account-credit dispositions, so using it here is what minted fictitious
  // refund notes (each settled by a Stripe-bank payment) for cancellations
  // that returned no cash. Recomputing the evidence here also neutralises any
  // already-queued fictitious operation: it completes without billing Xero.
  // `cashRefundCents − sum(covered notes)` is the true uncovered amount at
  // the moment this runs, whatever order operations execute or replay in
  // (refundedAmountCents stays monotonic under inbound reconcile since #1353,
  // and succeeded PaymentRefund rows are never deleted).
  let effectiveRefundAmountCents = refundAmountCents;
  let effectiveWatermarkCents: number | null = null;
  // #3924 round 9: what a close's OWN notes already cover, which keys its note.
  let closeCoveredCents: number | null = null;
  // #4312: the same, for a card refund's own note.
  let cardRefundCoveredCents: number | null = null;
  const cardRefundId = options?.paidAnotherWayTaskId ? null : options?.cardRefundId ?? null;

  if (isDeltaMode) {
    // #3880: no other run on this payment between its coverage read and its record.
    await assertNoRefundCreditNoteInFlight(paymentId, [queuedOperationId, options?.requeueOperationId]);
    // Per-delta refunds (#1162): a payment refunded in steps has one active note
    // per delta. Skip only when an existing note already covers this watermark;
    // a lower-watermark note is an earlier, smaller delta and must not block this
    // one, so the canonical single-note lookup is deliberately bypassed here.
    const activeLinks = await prisma.xeroObjectLink.findMany({
      where: {
        localModel: "Payment",
        localId: paymentId,
        xeroObjectType: "CREDIT_NOTE",
        role: "REFUND_CREDIT_NOTE",
        active: true,
      },
      orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
      select: {
        xeroObjectId: true,
        xeroObjectNumber: true,
        metadata: true,
      },
    });

    // #3635 (`INV-INT-025`): the same coverage the enqueue capped against -
    // links plus the notes an officer raised by hand in Xero - so a note
    // resolved after this one was queued is not credited a second time here.
    const resolvedCoverage = await readResolvedRefundCreditNoteCoverage(paymentId);
    if (resolvedCoverage.unreadableOperationIds.length > 0) {
      throw new Error(
        `Refusing to create a Xero refund credit note for payment ${paymentId}: a note resolved by hand in Xero on this payment has no readable amount (#3635). Raise this refund's credit note in Xero by hand.`
      );
    }
    const coveredCents = await sumRefundCreditNoteCoverageCents(paymentId, resolvedCoverage);
    const paidAnotherWayTaskId = options?.paidAnotherWayTaskId ?? null;
    let uncoveredCents: number;
    // #6010 (`INV-ADDPAY-069`): why, when a voided note holds refund money back.
    let heldMessage: string | null = null;
    let evidenceLog: Record<string, unknown>;
    if (paidAnotherWayTaskId !== null) {
      // #3924 round 8 (money review, `INV-PAY-122`): a "Paid another way"
      // close's note is sized by its record - what it paid back less what its
      // OWN notes cover (`readPaidAnotherWayCloseShare`), the figure the
      // enqueue used - never by the payment-wide gap, which other refunds'
      // notes can shrink or empty.
      const share = await readPaidAnotherWayCloseShare(prisma, paymentId, paidAnotherWayTaskId);
      if (!share) {
        throw new Error(
          `Refusing to create a Xero refund credit note for payment ${paymentId}: its bank record ${paidAnotherWayTaskId} (a paid-another-way close, a shortfall, a re-confirmed refund or a completed hand-back) is not on this payment`
        );
      }
      // #6010 (`INV-ADDPAY-069`): less what the close's own voided note holds back, read after its cover.
      const closeHeld = await readCloseVoidShares(prisma, paymentId, paidAnotherWayTaskId);
      if (heldShareCents(closeHeld) > 0) heldMessage = cardRefundVoidHeldMessage(closeHeld);
      uncoveredCents = share.uncoveredCents - heldShareCents(closeHeld);
      closeCoveredCents = share.coveredCents;
      evidenceLog = { paidAnotherWayTaskId, closeAmountCents: share.amountCents, closeCoveredCents: share.coveredCents };
    } else if (cardRefundId !== null) {
      // #4312 (`INV-ADDPAY-047`): a card refund's own note answers that refund alone, as a close's does its record; #5343: within a late capture's receipt.
      const share = await readCardRefundNoteRoom(prisma, paymentId, cardRefundId, lateCaptureIntent);
      if (!share) throw new Error(`Refusing to create a Xero refund credit note for payment ${paymentId}: its card refund ${cardRefundId} is not on this payment`);
      uncoveredCents = share.roomCents;
      cardRefundCoveredCents = share.coveredCents;
      evidenceLog = { cardRefundId, refundAmountCents: share.amountCents, cardRefundCoveredCents: share.coveredCents, answeredCents: share.answeredCents, noteRoomCents: share.roomCents };
    } else {
      // #3635 round-3 R1: the cash a note may answer, the figure the enqueue
      // capped against, never refunds of late captures Xero never received.
      // #4104 (A-F2): less the closes' cash their own notes do not cover yet,
      // as the self-heal sizes a card note: a card note queued before its
      // refund failed later never bills a close's cash. The two are read
      // without a lock, so a close committing between them would count on one
      // side only: read the closes' figure either side of the cash and size
      // from a pair that agrees.
      let closesUncoveredCents = await readPaidAnotherWayUncoveredCents(prisma, paymentId);
      let eligible = await resolveRefundNoteEligibleCash({
        id: payment.id,
        bookingId: payment.bookingId,
        refundedAmountCents: payment.refundedAmountCents,
      });
      for (let attempt = 1; ; attempt += 1) {
        const after = await readPaidAnotherWayUncoveredCents(prisma, paymentId);
        if (after === closesUncoveredCents) break;
        if (attempt >= STABLE_CLOSE_READ_ATTEMPTS) {
          throw new Error(`A "Paid another way" close on payment ${paymentId} kept changing while its card note was sized; the note will be retried`);
        }
        closesUncoveredCents = after;
        eligible = await resolveRefundNoteEligibleCash({ id: payment.id, bookingId: payment.bookingId, refundedAmountCents: payment.refundedAmountCents });
      }
      const { evidence, eligibleCashCents } = eligible;
      const cardGapCents = cardRefundGapCents(eligibleCashCents - coveredCents, closesUncoveredCents);
      // #6010 (`INV-ADDPAY-069`): less what a voided note holds back, so a
      // replacement queued before the hold existed, or before the void, raises
      // nothing an officer has not answered for. Read LAST, after coverage: a
      // void landing in between leaves the money counted covered and held
      // both, so this run raises too little and never the voided note again.
      const hold = await readCardRefundVoidHold(prisma, paymentId, cardGapCents);
      const heldCents = heldShareCents(hold.card);
      if (heldCents > 0) heldMessage = cardRefundVoidHeldMessage(hold.card);
      uncoveredCents = cardGapCents - heldCents;
      evidenceLog = { ...(heldCents > 0 ? { heldAfterVoidCents: heldCents } : {}), cashRefundCents: evidence.cashRefundCents, cashEvidenceSource: evidence.source, paidAnotherWayUncoveredCents: closesUncoveredCents };
    }

    if (uncoveredCents <= 0 && heldMessage !== null) {
      // #6010: closed as held, never against the payment's
      // other notes, which do not cover the held refund. CANCELLED, not
      // SUCCEEDED: no note was made, and a late capture's note then does not
      // count as asked (`lateCaptureCardNoteRowsWhere`).
      logger.warn({ paymentId, refundAmountCents, coveredCents, ...evidenceLog }, "Xero refund credit note not raised: a voided note on this payment holds the refund back (#6010)");
      if (!queuedOperation) throw new CardRefundNoteHeldError(heldMessage);
      await completeXeroSyncOperation(queuedOperation, {
        status: "CANCELLED",
        responsePayload: { [SKIPPED_AWAITING_OFFICER_KEY]: true, reason: heldMessage, coveredCents, ...evidenceLog },
      });
      return (await readCanonicalRefundNoteField(payment, prisma)) ?? "";
    }
    if (uncoveredCents <= 0) {
      // Nothing uncovered at execution time: the enqueue-time delta was
      // already settled by other notes (or the request raced a competing
      // note). Close against the covering link — by watermark when one
      // matches, else the newest active note.
      // #3924 round 8: never for a close's note. What covers a close is its
      // own notes only, and another note's link is not one of them; its row
      // completes as covered, raising nothing.
      const coveringLink =
        paidAnotherWayTaskId !== null || cardRefundId !== null
          ? null
          : (activeLinks.find((link) => {
              const linkWatermark = readLinkWatermarkCents(link.metadata);
              return linkWatermark !== null && linkWatermark >= watermarkCents;
            }) ??
            activeLinks[0] ??
            null);
      if (coveringLink) {
        existingCreditNoteId = coveringLink.xeroObjectId;
        existingCreditNoteNumber = coveringLink.xeroObjectNumber ?? null;
      } else {
        // Reached when no cash remains uncovered AND no active note exists —
        // notably a queued operation for an account-credit-only cancellation
        // (#2902): its cash evidence is zero, so the operation completes
        // WITHOUT billing Xero. Never bill Xero for a covered request.
        logger.warn(
          {
            paymentId,
            refundAmountCents,
            coveredCents,
            ...evidenceLog,
          },
          "No uncovered provider-backed Stripe cash refund at execution time; completing without creating a Xero refund credit note"
        );
        if (queuedOperation) {
          await completeXeroSyncOperation(queuedOperation, {
            responsePayload: {
              skippedNothingUncovered: true,
              coveredCents,
              ...evidenceLog,
            },
          });
        }
        return (await readCanonicalRefundNoteField(payment, prisma)) ?? "";
      }
    } else {
      // Bill exactly what the ledger still shows uncovered (never more than
      // requested), and key the note by the EXECUTION-TIME watermark so a
      // replay under unchanged state mints the identical Xero idempotency
      // key, while changed state produces a consistent new intent.
      // #3924 round 8: a close's note is its own uncovered share - and (#4104)
      // never more than its row asked for, as for every other note.
      effectiveRefundAmountCents = Math.min(refundAmountCents, uncoveredCents);
      effectiveWatermarkCents = coveredCents + effectiveRefundAmountCents;
    }
  } else if (refundRequestId !== null) {
    // #3827 (D-3813-8): THIS request's own note, and only it, covers this
    // request. Another request's note, or the payment's one refund note,
    // never does - that absorption is what the decision removed. #4195
    // (`INV-ADDPAY-041`): nor does its own note once Xero voided it.
    const ownNote = (await refundRequestOwnNotes(paymentId, refundRequestId, prisma)).live;
    existingCreditNoteId = ownNote?.xeroObjectId ?? null;
    existingCreditNoteNumber = ownNote?.xeroObjectNumber ?? null;
  } else {
    const canonicalRefundCreditNote =
      await findCanonicalPaymentRefundCreditNote(paymentId);
    // #3880 F1: never a per-refund note, even one an older writer left in the
    // field; #4091: never a voided one either - the lookup reads the field first.
    existingCreditNoteId = canonicalRefundCreditNote?.xeroObjectId ?? null;
    existingCreditNoteNumber =
      canonicalRefundCreditNote?.xeroObjectNumber ?? null;
    // #6010: its note was voided since this run chose the single note, so another would replace it unasked.
    if (existingCreditNoteId === null && isUnsizedCardRow && (await hasVoidedNote())) {
      throw new Error(`The refund credit note of payment ${paymentId} was voided in Xero while this one was being made; the note will be retried`);
    }
  }
  const noteLinkRole = refundRequestId !== null ? REFUND_REQUEST_CREDIT_NOTE_ROLE : "REFUND_CREDIT_NOTE";

  // `INV-ADDPAY-041`: a reissue's Xero key names the voided notes it could
  // replay, so Xero never hands one back; byte-identical while none matches.
  const keyScope: RefundNoteKeyScope = refundRequestId !== null ? { refundRequestId }
    : isDeltaMode && options?.paidAnotherWayTaskId && closeCoveredCents !== null
    ? { closeRowsWhere: paidAnotherWayCloseNoteRowsWhere(paymentId, options.paidAnotherWayTaskId) }
    : isDeltaMode ? { watermarkCents: effectiveWatermarkCents ?? watermarkCents ?? 0 } : { amountCents: refundAmountCents };
  const afterVoid = await refundNoteKeyAfterVoidParts(paymentId, keyScope, prisma);
  const creditNoteIdempotencyKey = refundRequestId !== null
    ? refundRequestCreditNoteKey(paymentId, refundRequestId, afterVoid)
    : isDeltaMode && cardRefundId !== null && cardRefundCoveredCents !== null
    ? await cardRefundNoteKey(paymentId, cardRefundId, cardRefundCoveredCents, prisma) // #4312: the enqueue's key, for Xero too
    : isDeltaMode && options?.paidAnotherWayTaskId && closeCoveredCents !== null
    ? // #3924 rounds 8 and 9: a close's note is its own document in Xero, keyed
      // on the close and what ITS OWN notes already cover - never the
      // payment-wide watermark, which another refund's note landing between a
      // crash and its retry would move, so the retry would mint a second note
      // for the same close. Replayed under any other note, the key is the same.
      buildXeroIdempotencyKey(
        "payment",
        paymentId,
        "refund-credit-note",
        "paid-another-way",
        options.paidAnotherWayTaskId,
        closeCoveredCents,
        "v3",
        ...afterVoid
      )
    : isDeltaMode
    ? buildXeroIdempotencyKey("payment", paymentId, "refund-credit-note", effectiveWatermarkCents ?? watermarkCents, "v2", ...afterVoid)
    : buildXeroIdempotencyKey("payment", paymentId, "refund-credit-note", refundAmountCents, "v1", ...afterVoid);
  // #3635 round-3 R4/R3: which capture this note answers, and its date, ride
  // in the recorded payload and the link so a retry keeps both and the
  // capture's notes can be counted.
  const recordedPayloadFields = {
    ...(options?.paymentIntentId ? { paymentIntentId: options.paymentIntentId } : {}),
    ...retryOfOperationStamp(options?.retryOfOperationId), // #4051: an original and its retries count once
    ...(options?.documentDate ? { documentDate: options.documentDate } : {}),
    // #3827 (D-3813-8): rides at the top level of the executed payload too, so
    // a retry or a repair of this row keeps it a request's own note.
    ...(refundRequestId !== null ? { refundRequestId } : {}),
    ...(options?.reviewTaskId ? { reviewTaskId: options.reviewTaskId } : {}),
    // #3924 round 7: the close and the invoice it named ride the row, so a
    // retry credits the same document and the close's note stays findable.
    ...(options?.paidAnotherWayTaskId ? { paidAnotherWayTaskId: options.paidAnotherWayTaskId } : {}),
    ...(options?.creditsInvoiceId ? { creditsInvoiceId: options.creditsInvoiceId } : {}),
    // #4162: the hand-back this note records rides the row, so a retry keeps it.
    ...(options?.handBackTaskId ? { handBackTaskId: options.handBackTaskId } : {}),
    ...(cardRefundId !== null ? { cardRefundId } : {}), // #4312: the refund rides the row, so a retry keeps it its own
    // #3935: the officer's cash answer rides the row, so a retry says the same.
    ...(noteWording ? { noteWording } : {}),
    // #3880 F2: a delta run's watermark rides its row, so an operator retry of
    // a row this run created inline (no outbox queue type) re-enters delta
    // mode; `perDelta` marks the row of a per-refund note as its link is marked.
    ...(isDeltaMode ? { watermarkCents: effectiveWatermarkCents ?? watermarkCents } : {}),
    ...(perRefundNote ? { perDelta: true } : {}),
    ...neverReceivedSizingStamp(isDeltaMode && (options?.paidAnotherWayTaskId ?? null) === null && cardRefundId === null), // #4322: the eligible-cash sizing, kept on the executed payload
  };

  // Idempotency guard: skip if a credit note already covers this payment/delta.
  // This row raised nothing, so it is closed as covered by that note, which
  // carries its own payment outcome (`INV-PAY-111`).
  if (existingCreditNoteId) {
    // #3827 (D-3813-8): a request's own note never takes the pointer.
    // #3880 F1: a run covered by a per-refund note leaves the field alone - that
    // note is never the payment's canonical one (`mayRecordAsCanonicalRefundNote`).
    if (
      refundRequestId === null &&
      !perRefundNote &&
      payment.xeroRefundCreditNoteId !== existingCreditNoteId
    ) {
      await adoptExistingRefundNote({ paymentId, creditNoteId: existingCreditNoteId }, payment.xeroRefundCreditNoteId);
    }

    await upsertXeroObjectLink({
      localModel: "Payment",
      localId: paymentId,
      xeroObjectType: "CREDIT_NOTE",
      xeroObjectId: existingCreditNoteId,
      xeroObjectNumber: existingCreditNoteNumber,
      role: noteLinkRole,
    });
    if (queuedOperation) {
      await completeXeroSyncOperation(queuedOperation, {
        responsePayload: {
          existingCreditNoteId,
          coveredByExistingNote: true,
        },
        xeroObjectType: "CREDIT_NOTE",
        xeroObjectId: existingCreditNoteId,
        xeroObjectNumber: existingCreditNoteNumber,
        extraLinks: [
          {
            localModel: "Payment",
            localId: paymentId,
            xeroObjectType: "CREDIT_NOTE",
            xeroObjectId: existingCreditNoteId,
            xeroObjectNumber: existingCreditNoteNumber,
            role: noteLinkRole,
          },
        ],
      });
    }
    logger.info({ paymentId, creditNoteId: existingCreditNoteId }, "Xero credit note already exists, skipping");
    await recordRefundNoteManifest({ paymentId, bookingId: payment.booking.id, creditNoteId: existingCreditNoteId, source: { kind: "REPLAY", operationId: null } });
    return existingCreditNoteId;
  }

  const { xero, tenantId } = await getAuthenticatedXeroClient();

  /*
    Ensure the INVOICED PARTY has a Xero contact (#3368; the obligation this
    stage inherited from #3367 in writing on 13 September 2026).

    Stage 2 made the Organisation the invoiced party in the INVOICE builder
    only. A credit note on a returning school's EARLIER booking still resolved
    through `booking.memberId`, found no contact link on that invented school
    member, searched Xero by EMAIL — the school's address sits on both records
    — and was refused by stage 2's two-homes rule. That refusal is the window
    the issue comment names, and this line is what closes it.

    Where no organisation is linked this is today's behaviour to the letter:
    the same member id, the same options object, the same function underneath.
  */
  const contactId = await findOrCreateXeroContactForInvoicedParty(
    payment.booking,
    options,
  );
  const refundMapping = await getResolvedAccountMapping("hutFeeRefunds");
  // #4632: a note returns money under the treatment the booking was charged under.
  const taxRendering = await resolveXeroTaxRendering({ kind: "booking", bookingId: payment.booking.id });
  const refundLineItem: LineItem = hutFeeRefundLine(
    buildRefundDocumentDescription({
      method: documentWording,
      bookingId: payment.booking.id,
      stay: {
        checkIn: formatDateOnly(new Date(payment.booking.checkIn)),
        checkOut: formatDateOnly(new Date(payment.booking.checkOut)),
      },
    }),
    effectiveRefundAmountCents,
    refundMapping,
    taxRendering,
  );

  // The stay dates above are `@db.Date` lodge nights, left on truncation —
  // INV-DATE-019's first boundary with INV-DATE-026, not INV-DATE-010 (#3080).
  // Read once, outside the closure: it runs per payload and per repair attempt.
  const creditNoteDate = await resolveCreditNoteDate();

  const buildCreditNote = (resolvedContactId: string): CreditNote => ({
    type: CreditNote.TypeEnum.ACCRECCREDIT,
    contact: { contactID: resolvedContactId },
    date: creditNoteDate,
    lineAmountTypes: taxRendering.lineAmountTypes,
    lineItems: [refundLineItem],
    reference: buildRefundDocumentReference({
      method: documentWording,
      bookingId: payment.booking.id,
    }),
    status: CreditNote.StatusEnum.AUTHORISED,
  });

  let operationId = queuedOperationId;
  let operationClaim = queuedOperation;
  // `refundMethod` rides in the recorded payload so a retry or a repair of
  // this row settles against the same account and says the same thing.
  const requestPayload = {
    creditNotes: [buildCreditNote(contactId)],
    allocation: {
      invoiceId: originalInvoiceId,
      amount: effectiveRefundAmountCents / 100,
    },
    refundMethod,
    ...recordedPayloadFields,
  };

  if (operationId) {
    await prisma.xeroSyncOperation.update({
      where: { id: operationId },
      data: {
        requestPayload: sanitizeForJson(requestPayload),
      },
    });
  } else {
    const operation = await startXeroSyncOperation({
      direction: "OUTBOUND",
      entityType: "CREDIT_NOTE",
      operationType: "CREATE",
      localModel: "Payment",
      localId: paymentId,
      idempotencyKey: creditNoteIdempotencyKey,
      correlationKey: creditNoteIdempotencyKey,
      requestPayload,
      createdByMemberId: options?.createdByMemberId ?? null,
    });
    operationId = operation.id;
    operationClaim = operation;
  }

  try {
    const response = await retryXeroWriteWithContactRepair({
      memberId: bookingOwner(payment.booking).memberId,
      currentContactId: contactId,
      // `INV-INT-019`: THE REPAIR ENTITY MATCHES THE INVOICED PARTY (#3368).
      // The default repair resolves through `findOrCreateXeroContact`, which
      // searches Xero by EMAIL first, so on a school's booking it would find
      // the teacher's personal contact and re-issue the SCHOOL's credit note
      // against a person — the #2912 prohibition through the back door.
      repairContactLink: invoicedPartyContactRepair(payment.booking),
      workflow: "createXeroCreditNote",
      operationId: operationId!,
      repairExistingLink: options?.repairExistingLink,
      createdByMemberId: options?.createdByMemberId,
      buildRequestPayload: (resolvedContactId) => ({
        creditNotes: [buildCreditNote(resolvedContactId)],
        allocation: {
          invoiceId: originalInvoiceId,
          amount: effectiveRefundAmountCents / 100,
        },
        refundMethod,
        ...recordedPayloadFields,
      }),
      run: ({ contactId: resolvedContactId }) =>
        callXeroApi(
          () =>
            xero.accountingApi.createCreditNotes(
              tenantId,
              { creditNotes: [buildCreditNote(resolvedContactId)] },
              undefined,
              undefined,
              creditNoteIdempotencyKey
            ),
          {
            operation: "createCreditNotes",
            resourceType: "CREDIT_NOTE",
            workflow: "createXeroCreditNote",
            context: `createCreditNotes(refund ${paymentId})`,
          }
        ),
    });

    const createdNote = response.body.creditNotes?.[0];
    if (!createdNote?.creditNoteID) {
      throw new Error("Failed to create Xero credit note");
    }

    // #3548 (`INV-PAY-111`): record the note the moment Xero returns it (its
    // id on the payment, its covering link, and its id on this row) in ONE
    // transaction. A process that dies after this is retried on this note:
    // coverage counts it (no per-delta re-mint), and the row names it (the
    // retry leg finishes it, `finishRefundCreditNoteSettlement`).
    const noteLinkMetadata = {
      amountCents: effectiveRefundAmountCents,
      watermarkCents:
        effectiveWatermarkCents ??
        options?.watermarkCents ??
        effectiveRefundAmountCents,
      ...(options?.paymentIntentId ? { paymentIntentId: options.paymentIntentId } : {}),
      ...(refundRequestId !== null ? { refundRequestId } : {}),
      ...(perRefundNote ? { perDelta: true } : {}),
    };
    const createdNoteId = createdNote.creditNoteID;
    const createdNoteNumber = createdNote.creditNoteNumber ?? null;
    // #4426, #4656 (`INV-INT-029`): checked fresh and recorded under the Payment row. A note kept out (a resolve
    // recorded one) or recorded nowhere (no locks in time) is audited and alerted, never settled, completed or
    // failed - and never reported as a success: the throw below skips this function's failure path.
    const record = await recordCreatedRefundNote({
      paymentId,
      bookingId: payment.booking.id,
      operationId: operationId!,
      creditNoteId: createdNoteId,
      creditNoteNumber: createdNoteNumber,
      amountCents: effectiveRefundAmountCents,
      xeroStatus: createdNote.status,
      // #3827 (D-3813-8): a request's own note never takes the pointer, nor
      // does a per-refund note (#3880 F1).
      writesPointer: refundRequestId === null && !perRefundNote,
      linkRole: noteLinkRole,
      linkMetadata: noteLinkMetadata,
      claimStartedAt: operationClaim!.startedAt,
    });
    if (record !== "recorded") {
      throw new RefundNoteNotRecordedError(record, { operationId: operationId!, creditNoteId: createdNoteId, creditNoteNumber: createdNoteNumber });
    }

    // The first attempt's settlement and completion, shared with the retry
    // that finishes an interrupted attempt (#3548): one path, one payload.
    const outcome = await settleRefundCreditNote({
      xero,
      tenantId,
      paymentId,
      creditNoteId: createdNote.creditNoteID,
      amountCents: effectiveRefundAmountCents,
      refundMethod,
      refundMethodRecorded,
      paymentDate: creditNoteDate,
    });

    await completeXeroSyncOperation(
      operationClaim!,
      refundCreditNoteCompletion({
        paymentId,
        creditNoteBody: response.body,
        creditNoteId: createdNote.creditNoteID,
        creditNoteNumber: createdNote.creditNoteNumber ?? null,
        noteLinkMetadata,
        originalInvoiceId,
        refundMethod,
        outcome,
        refundRequestId,
      })
    );
    // #4525 (M13): the note's and its payment's export manifests, each in its own transaction; never throw.
    const door = { cardRefundId, refundRequestId, paidAnotherWayTaskId: options?.paidAnotherWayTaskId ?? null, handBackTaskId: options?.handBackTaskId ?? null, reviewTaskId: options?.reviewTaskId ?? null };
    await recordRefundNoteManifest({ paymentId, bookingId: payment.booking.id, creditNoteId: createdNote.creditNoteID, source: { kind: "BUILT", lines: [refundLineItem], legacyKey: creditNoteIdempotencyKey, door, taxRendering } });
    await recordSentRefundNotePaymentManifest(outcome, { paymentId, creditNoteId: createdNote.creditNoteID, operationId: operationId!, refundMethod });

    return createdNote.creditNoteID;
  } catch (error) {
    // #4656: a note the record did not write leaves the row as the record left it.
    if (error instanceof RefundNoteNotRecordedError) throw error;
    await failXeroSyncOperation(operationClaim!, error);
    throw error;
  }
}


/**
 * Create an UNAPPLIED Xero credit note for account credit refunds.
 * Unlike createXeroCreditNote(), this:
 * - Does NOT allocate against the original invoice
 * - Does NOT create a cash refund payment
 * The credit note stays as open credit on the member's Xero contact.
 */

export async function createUnappliedXeroCreditNote(
  paymentId: string,
  refundAmountCents: number,
  /** The club's format (#3565); see `createXeroCreditNoteForModification`. */
  format: ClubFormat,
  options?: CreateXeroUnappliedCreditNoteOptions
): Promise<string> {
  const payment = await prisma.payment.findUnique({
    where: { id: paymentId },
    include: {
      booking: {
        // #3369: the owner may be an Organisation; bookingOwner() reads both.
        include: { member: true, organisation: { select: { name: true, email: true } } },
      },
    },
  });

  if (!payment) throw new Error(`Payment not found: ${paymentId}`);
  const queuedOperation = options?.syncOperation ?? null;
  const queuedOperationId = queuedOperation?.id ?? null;
  const bookingModificationId = options?.bookingModificationId ?? null;
  const memberCreditId = options?.memberCreditId;
  const linkLocalModel = bookingModificationId ? "BookingModification" : "Payment";
  const linkLocalId = bookingModificationId ?? paymentId;
  const linkRole = bookingModificationId
    ? MODIFICATION_ACCOUNT_CREDIT_NOTE_ROLE
    : ACCOUNT_CREDIT_NOTE_ROLE;
  const reviewTaskId = bookingModificationId ? (options?.reviewTaskId ?? null) : null;
  const existingLink = reviewTaskId
    ? null
    : await prisma.xeroObjectLink.findFirst({
        where: {
          localModel: linkLocalModel,
          localId: linkLocalId,
          xeroObjectType: "CREDIT_NOTE",
          role: linkRole,
          active: true,
        },
        select: {
          xeroObjectId: true,
          xeroObjectNumber: true,
        },
      });

  if (existingLink?.xeroObjectId) {
    // #3369: these stamp the Xero note onto the MEMBER CREDIT the refund
    // created, and an organisation-owned booking has no member credit to
    // stamp — credit belongs to a person's account, and this programme does
    // not invent an organisation ledger. The note itself is created either
    // way; only the local link is member-scoped.
    const creditMemberId = bookingOwner(payment.booking).memberId;
    if (creditMemberId && bookingModificationId) {
      await stampBookingModificationCreditXeroNote({
        memberId: creditMemberId,
        bookingId: payment.booking.id,
        bookingModificationId,
        refundAmountCents,
        creditNoteId: existingLink.xeroObjectId,
      });
    } else if (creditMemberId) {
      await stampCancellationCreditXeroNote({
        memberId: creditMemberId,
        bookingId: payment.booking.id,
        refundAmountCents,
        creditNoteId: existingLink.xeroObjectId,
        memberCreditId,
      });
    }

    if (queuedOperation) {
      await completeXeroSyncOperation(queuedOperation, {
        responsePayload: {
          existingCreditNoteId: existingLink.xeroObjectId,
        },
        xeroObjectType: "CREDIT_NOTE",
        xeroObjectId: existingLink.xeroObjectId,
        xeroObjectNumber: existingLink.xeroObjectNumber ?? null,
        extraLinks: [
          {
            localModel: linkLocalModel,
            localId: linkLocalId,
            xeroObjectType: "CREDIT_NOTE",
            xeroObjectId: existingLink.xeroObjectId,
            xeroObjectNumber: existingLink.xeroObjectNumber ?? null,
            role: linkRole,
          },
        ],
      });
    }

    logger.info(
      { paymentId, creditNoteId: existingLink.xeroObjectId },
      "Xero account-credit note already exists, skipping"
    );

    return existingLink.xeroObjectId;
  }

  const { xero, tenantId } = await getAuthenticatedXeroClient();
  // The invoiced party, for the reason spelled out in `createXeroCreditNote`
  // above (#3368/#3367). An account-credit note is raised against the same
  // customer the original invoice was.
  const contactId = await findOrCreateXeroContactForInvoicedParty(
    payment.booking,
    options,
  );
  const refundMapping = await getResolvedAccountMapping("hutFeeRefunds");
  // #4632: a note returns money under the treatment the booking was charged under.
  const taxRendering = await resolveXeroTaxRendering({ kind: "booking", bookingId: payment.booking.id });

  // #3530 (`INV-MOD-058`): a modification's note carries the edit's stored
  // lines, inverted, when they explain exactly what it credits; otherwise the
  // single line below as before, the reason recorded on the operation. A
  // cancellation's note has no edit behind it and is never itemised.
  const itemised = bookingModificationId
    ? await resolveModificationDocumentLineItems({
        bookingId: payment.booking.id,
        bookingModificationId,
        document: "MODIFICATION_CREDIT_NOTE",
        billedCents: refundAmountCents,
        taxRendering,
      }, format)
    : null;

  // Account credit by construction (`INV-PAY-101`): this note is left
  // unapplied on the contact, so its method is not a caller's choice.
  const creditLineItem: LineItem = {
    description: buildRefundDocumentDescription({
      method: "account-credit",
      bookingId: payment.booking.id,
      modificationId: bookingModificationId ?? null,
      stay: {
        checkIn: formatDateOnly(new Date(payment.booking.checkIn)),
        checkOut: formatDateOnly(new Date(payment.booking.checkOut)),
      },
    }),
    quantity: 1,
    unitAmount: refundAmountCents / 100,
    ...xeroLineTax(taxRendering),
    ...hutFeeMappingLineCodes(refundMapping),
  };

  // Club calendar day, for the same reason as the refund note above
  // (INV-DATE-019, #2834), read once outside the closure.
  const creditNoteDate = xeroDocumentDateForClubToday(await readClubTimeZoneOutsideRequest());

  const buildCreditNote = (resolvedContactId: string): CreditNote => ({
    type: CreditNote.TypeEnum.ACCRECCREDIT,
    contact: { contactID: resolvedContactId },
    date: creditNoteDate,
    lineAmountTypes: taxRendering.lineAmountTypes,
    lineItems: itemised?.lineItems ?? [creditLineItem],
    reference: buildRefundDocumentReference({
      method: "account-credit",
      bookingId: payment.booking.id,
    }),
    status: CreditNote.StatusEnum.AUTHORISED,
  });

  const idempotencyKey = buildXeroIdempotencyKey(
    bookingModificationId ? "booking-mod" : "payment",
    linkLocalId,
    ...reviewTaskKeyParts(reviewTaskId),
    bookingModificationId ? "mod-unapplied-credit-note" : "unapplied-credit-note",
    refundAmountCents,
    "v1"
  );
  let operationId = queuedOperationId;
  let operationClaim = queuedOperation;
  // #3791: the executed payload keeps what an operator retry reads back - the
  // amount (which is in the Xero key) and, on a queued row, its queue shape -
  // as the invoice-allocated builder's does. Without them a retry of a review's
  // note fell back to its parked anchor's net, which is 0, and threw.
  const retryFields = {
    refundAmountCents,
    ...(queuedOperationId
      ? bookingModificationId
        ? {
            queueType: XERO_OUTBOX_MODIFICATION_ACCOUNT_CREDIT_NOTE_TYPE,
            bookingId: payment.booking.id,
            paymentId,
            bookingModificationId,
          }
        : { queueType: XERO_OUTBOX_ACCOUNT_CREDIT_NOTE_TYPE }
      : {}),
    ...(reviewTaskId ? { reviewTaskId } : {}),
    // #4685: kept on the executed shape too, so a retry stamps the same credit.
    ...(memberCreditId ? { memberCreditId } : {}),
  };
  const requestPayload = {
    creditNotes: [buildCreditNote(contactId)],
    ...retryFields,
    ...(itemised ? { priceLines: itemised.record } : {}),
  };

  if (operationId) {
    await prisma.xeroSyncOperation.update({
      where: { id: operationId },
      data: {
        requestPayload: sanitizeForJson(requestPayload),
      },
    });
  } else {
    const operation = await startXeroSyncOperation({
      direction: "OUTBOUND",
      entityType: "CREDIT_NOTE",
      operationType: "CREATE",
      localModel: linkLocalModel,
      localId: linkLocalId,
      idempotencyKey,
      correlationKey: idempotencyKey,
      requestPayload,
      createdByMemberId: options?.createdByMemberId ?? null,
    });
    operationId = operation.id;
    operationClaim = operation;
  }

  try {
    const response = await retryXeroWriteWithContactRepair({
      memberId: bookingOwner(payment.booking).memberId,
      currentContactId: contactId,
      // The invoiced party, as above (#3368, `INV-INT-019`).
      repairContactLink: invoicedPartyContactRepair(payment.booking),
      workflow: "createUnappliedXeroCreditNote",
      operationId: operationId!,
      repairExistingLink: options?.repairExistingLink,
      createdByMemberId: options?.createdByMemberId,
      buildRequestPayload: (resolvedContactId) => ({
        creditNotes: [buildCreditNote(resolvedContactId)],
        ...retryFields,
        ...(itemised ? { priceLines: itemised.record } : {}),
      }),
      run: ({ contactId: resolvedContactId }) =>
        callXeroApi(
          () =>
            xero.accountingApi.createCreditNotes(
              tenantId,
              { creditNotes: [buildCreditNote(resolvedContactId)] },
              undefined,
              undefined,
              idempotencyKey
            ),
          {
            operation: "createCreditNotes",
            resourceType: "CREDIT_NOTE",
            workflow: "createUnappliedXeroCreditNote",
            context: `createCreditNotes(unapplied ${paymentId})`,
          }
        ),
    });

    const createdNote = response.body.creditNotes?.[0];
    if (!createdNote?.creditNoteID) {
      throw new Error("Failed to create unapplied Xero credit note");
    }

    // #3369: these stamp the Xero note onto the MEMBER CREDIT the refund
    // created, and an organisation-owned booking has no member credit to
    // stamp — credit belongs to a person's account, and this programme does
    // not invent an organisation ledger. The note itself is created either
    // way; only the local link is member-scoped.
    const creditMemberId = bookingOwner(payment.booking).memberId;
    if (creditMemberId && bookingModificationId) {
      await stampBookingModificationCreditXeroNote({
        memberId: creditMemberId,
        bookingId: payment.booking.id,
        bookingModificationId,
        refundAmountCents,
        creditNoteId: createdNote.creditNoteID,
      });
    } else if (creditMemberId) {
      await stampCancellationCreditXeroNote({
        memberId: creditMemberId,
        bookingId: payment.booking.id,
        refundAmountCents,
        creditNoteId: createdNote.creditNoteID,
        memberCreditId,
      });
    }

    await completeXeroSyncOperation(operationClaim!, {
      responsePayload: response.body,
      xeroObjectType: "CREDIT_NOTE",
      xeroObjectId: createdNote.creditNoteID,
      xeroObjectNumber: createdNote.creditNoteNumber ?? null,
      extraLinks: [
        {
          localModel: linkLocalModel,
          localId: linkLocalId,
          xeroObjectType: "CREDIT_NOTE",
          xeroObjectId: createdNote.creditNoteID,
          xeroObjectNumber: createdNote.creditNoteNumber ?? null,
          role: linkRole,
          // #4347 (`INV-ADDPAY-041`): a payment's account-credit link records Xero's answer to the create with its
          // UpdatedDateUTC, so the funnel orders it against inbound readings; with no UpdatedDateUTC it stays status-less.
          ...(linkRole === ACCOUNT_CREDIT_NOTE_ROLE && createdNote.updatedDateUTC ? { metadata: xeroCreditNoteSnapshotMetadata(createdNote), mergeMetadata: true } : {}),
        },
      ],
    });

    logger.info(
      { paymentId, creditNoteId: createdNote.creditNoteID },
      "Created unapplied Xero credit note for account credit"
    );

    return createdNote.creditNoteID;
  } catch (error) {
    await failXeroSyncOperation(operationClaim!, error);
    throw error;
  }
}

export async function createUnappliedXeroCreditNoteForModification(params: {
  paymentId: string;
  refundAmountCents: number;
  bookingModificationId: string;
  /** #3791: see `CreateXeroUnappliedCreditNoteOptions.reviewTaskId`. */
  reviewTaskId?: string;
  createdByMemberId?: string;
  syncOperation?: XeroOperationClaim;
  /**
   * The club's format (#3565), for any amount a line description renders (a
   * promotion delta reads "reduced by $20.00" on the Xero line). Resolved once
   * by the job or request that raised this document, never here.
   */
  format: ClubFormat;
}): Promise<string> {
  return createUnappliedXeroCreditNote(
    params.paymentId,
    params.refundAmountCents,
    params.format,
    {
      createdByMemberId: params.createdByMemberId,
      syncOperation: params.syncOperation,
      bookingModificationId: params.bookingModificationId,
      reviewTaskId: params.reviewTaskId,
    },
  );
}

/**
 * Allocate an existing Xero credit note against an invoice.
 * Used when account credit (backed by a Xero credit note) is applied to a new booking.
 */

export async function allocateCreditNoteToInvoice(
  creditNoteId: string,
  invoiceId: string,
  amountCents: number,
  options?: {
    localModel?: string;
    localId?: string;
    role?: string;
    createdByMemberId?: string;
    syncOperation?: XeroOperationClaim;
    appliedCreditContext?: {
      parentOperationId: string | null;
      bookingId: string;
      paymentId: string;
    };
  }
): Promise<void> {
  const { xero, tenantId } = await getAuthenticatedXeroClient();
  // An allocation carries its own date, which is when the credit is applied to
  // the invoice in the ledger. Club calendar day (INV-DATE-019, #2834), read
  // once so a retried provider call sends the same date it first sent.
  const allocationDate = xeroDocumentDateForClubToday(await readClubTimeZoneOutsideRequest());
  const idempotencyKey = buildXeroIdempotencyKey(
    "credit-note",
    creditNoteId,
    "invoice",
    invoiceId,
    "allocation",
    amountCents,
    "v1"
  );
  let operationClaim = options?.syncOperation ?? null;
  let operationId = operationClaim?.id ?? null;
  const requestPayload = {
    creditNoteId,
    invoiceId,
    amountCents,
    ...(options?.appliedCreditContext
      ? { appliedCreditContext: options.appliedCreditContext }
      : {}),
  };

  if (operationId) {
    await prisma.xeroSyncOperation.update({
      where: { id: operationId },
      data: {
        requestPayload: sanitizeForJson(requestPayload),
      },
    });
  } else {
    const operation = await startXeroSyncOperation({
      direction: "OUTBOUND",
      entityType: "ALLOCATION",
      operationType: "ALLOCATE",
      localModel: options?.localModel,
      localId: options?.localId,
      idempotencyKey,
      correlationKey: idempotencyKey,
      requestPayload,
      createdByMemberId: options?.createdByMemberId ?? null,
    });
    operationId = operation.id;
    operationClaim = operation;
  }

  try {
    const response = await callXeroApi(
      () =>
        xero.accountingApi.createCreditNoteAllocation(
          tenantId,
          creditNoteId,
          {
            allocations: [
              {
                invoice: { invoiceID: invoiceId },
                amount: amountCents / 100,
                date: allocationDate,
              },
            ],
          },
          undefined,
          idempotencyKey
        ),
      {
        operation: "createCreditNoteAllocation",
        resourceType: "ALLOCATION",
        workflow: "allocateCreditNoteToInvoice",
        context: `createCreditNoteAllocation(${creditNoteId} -> ${invoiceId})`,
      }
    );

    await completeXeroSyncOperation(operationClaim!, {
      responsePayload: response.body,
      xeroObjectType: "ALLOCATION",
      xeroObjectId: buildSyntheticAllocationId(creditNoteId, invoiceId, amountCents),
      xeroObjectUrl: buildXeroInvoiceUrl(invoiceId),
      extraLinks:
        options?.localModel && options.localId
          ? [
              {
                localModel: options.localModel,
                localId: options.localId,
                xeroObjectType: "ALLOCATION",
                xeroObjectId: buildSyntheticAllocationId(creditNoteId, invoiceId, amountCents),
                xeroObjectUrl: buildXeroInvoiceUrl(invoiceId),
                role: options.role ?? "CREDIT_NOTE_ALLOCATION",
                metadata: {
                  creditNoteId,
                  invoiceId,
                  amountCents,
                },
              },
            ]
          : [],
    });

    logger.info(
      { creditNoteId, invoiceId, amountCents },
      "Allocated Xero credit note against invoice"
    );
  } catch (error) {
    throw await failAllocation(operationClaim!, error, creditNoteId, invoiceId, amountCents);
  }
}

// ---------------------------------------------------------------------------
// XER-01: Xero Invoice Adjustment on Booking Modification
// ---------------------------------------------------------------------------

/**
 * Create a supplementary Xero invoice when a booking modification increases
 * the price. Optionally includes a separate line item for a late-notice
 * change fee.
 *
 * Fire-and-forget: caller should catch errors and log them.
 */
