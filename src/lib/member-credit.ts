import { prisma } from "./prisma";
import { storedShortBookingId } from "@/lib/booking-reference";
import { ApiError } from "@/lib/api-error";
import {
  AdminCreditAdjustmentRequestStatus,
  BookingEventType,
  BookingStatus,
  CreditType,
  PaymentSource,
  Prisma,
} from "@prisma/client";
import { syncBookingLedgerCredits } from "@/lib/booking-ledger-credit-sync";
import { lockBookingOwnerCreditLedger, lockMemberCreditLedger } from "@/lib/member-credit-ledger-lock";
import { RESTORED_CREDIT_PREFIX, bookingAppliedCreditWhere, buildBookingAppliedCreditDescription } from "@/lib/member-credit-booking-rows";
import { createAuditLog } from "./audit";
import { isPrismaUniqueConstraintError } from "./prisma-errors";
import { withStoreTransaction } from "@/lib/db-transaction";
import {
  postMemberCreditApplication,
  postMemberCreditDeduction,
  postMemberCreditGiveBack,
  postMemberCreditGrant,
  postMemberCreditGrantReversal,
  postMemberCreditRestore,
  resolveBookingMoneyPostingContext,
  type BookingJournalContext,
} from "@/lib/member-money/doors";
export type { BookingJournalContext };
import { applyLocalRefundAllocation, lockPaymentForRefundedTotal } from "./payment-transactions";
import { readCardPlanHeldBack } from "@/lib/card-plan-held-back";
import logger from "@/lib/logger";
import { formatCents } from "@/lib/utils";
import { clubFormatValues } from "@/lib/club-format-server";
import type { ClubFormat } from "@/lib/club-format";
import { adjustmentApprovalBlock, adminCreditGrantAuditClause, namedDeductionOf, overlapMarkOf, ownMoneyReceiptAuditClause, type OwnMoneyReceiptStatus } from "@/lib/admin-credit-grant-account";
import { enqueueAdminGrantCreditNote } from "@/lib/admin-grant-credit-note";
import { assertNoIdenticalPendingReceiptRequest, confirmOwnMoneyGrant, enqueueOwnMoneyOverpayment, ownMoneyGrantDocumentNotice, ownMoneyReceiptStatuses, readReceiptBeforeApproval, resolveOwnMoneyReceiptAccountCode } from "@/lib/own-money-receipt";
import { OWN_MONEY_RECEIPT_AUDIT_ACTION, OWN_MONEY_RECEIPT_REQUEST_CHANGED_MESSAGE, type OwnMoneyDocumentNotice, type OwnMoneyGrantConfirmation } from "@/lib/admin-credit-grant-account";
import { assertConversionApprovable, assertConversionRequestable, conversionAuditClause, readConversionBeforeApproval } from "@/lib/xero-cash-credit-conversion";
import { assertOverlapMarkApprovable, assertOverlapMarkRequestable, recordOverlapMark, withOverlapXeroFigures, type WithOverlapXeroFigures } from "@/lib/xero-cash-credit-overlap-mark";
import { assertNamedDeductionApprovable, assertNamedDeductionRequestable, lockAdjustmentLedgers, namedDeductionAuditClause, namedGrantMemberId, namedGrantMemberIdOfRequest } from "@/lib/xero-cash-credit-named-deduction";
import { buildXeroIdempotencyKey, startXeroSyncOperation } from "@/lib/xero-sync";
import { XERO_OUTBOX_APPLIED_CREDIT_DEALLOCATION_TYPE } from "@/lib/xero-operation-outbox-payload";
import { repairLegacyAppliedCreditNoteAllocationsForBooking } from "@/lib/xero-applied-credit-allocation-repair";
import { assertNoAppliedCreditDeallocationFence } from "@/lib/xero-applied-credit-operation-serialization";
import { handBackRestoredCashCredit, markCashSlicesReturning, type CashReturnClearing } from "@/lib/xero-cash-credit-slices";
import { loadBookingClearingCoverage } from "@/lib/invoice-clearing-amount";
import {
  assertMatchingIdempotentAdjustmentRequest,
  calculateAppliedCreditAmount,
  calculateRestoredCreditAmount,
  formatAdjustmentAmount,
  MemberCreditValidationError,
  resolveAdjustmentSource,
  type AdminAdjustmentSource,
  validateAdjustmentAmount,
  validateCreditApplicationAmount,
  validateCreditApplicationAgainstBalance,
  validateNegativeAdjustmentAgainstBalance,
} from "@/lib/policies/member-credit";
import { auditQueuedDeductionApproval, creditDeductedDisclosureText, reserveNotedCreditDeduction, type DeductionReserveRow } from "@/lib/admin-credit-deduction-reserve";
import { cancellationCreditDescription } from "@/lib/cancellation-settled-money";

// The key is derived in its leaf module; its many importers keep reaching it here.
export { lockBookingOwnerCreditLedger, lockMemberCreditLedger };

const adminAdjustmentRequestSelect = {
  id: true,
  memberId: true,
  amountCents: true,
  description: true,
  grantAccount: true,
  xeroCashCreditId: true,
  ownMoneyReceiptAccount: true, // #5527
  overlapGrantRequestId: true, // #5682: with the next, a mark that an overlap was sorted in Xero, or a deduction of the duplicate
  overlapXeroCashCreditId: true,
  idempotencyKey: true,
  status: true,
  requestedById: true,
} satisfies Prisma.AdminCreditAdjustmentRequestSelect;

type AdminAdjustmentRequestRecord = Prisma.AdminCreditAdjustmentRequestGetPayload<{
  select: typeof adminAdjustmentRequestSelect;
}>;

const bookingModificationCreditSelect = {
  id: true,
  memberId: true,
  amountCents: true,
  type: true,
  sourceBookingId: true,
  sourceBookingModificationId: true,
  xeroCreditNoteId: true,
} satisfies Prisma.MemberCreditSelect;

type BookingModificationCreditRecord = Prisma.MemberCreditGetPayload<{
  select: typeof bookingModificationCreditSelect;
}>;

/** #5682: what a mark that an overlap was sorted in Xero, or a deduction of the duplicate, names, for the officers who decide it. */
const overlapMarkDetailSelect = {
  overlapGrantRequestId: true,
  overlapGrantRequest: { select: { amountCents: true, createdAt: true, reviewedAt: true } },
  overlapXeroCashCredit: { select: { id: true, kind: true, documentDate: true, totalCents: true } },
  overlapWithdrawnAt: true,
  overlapWithdrawnReason: true,
} satisfies Prisma.AdminCreditAdjustmentRequestSelect;

const adminAdjustmentRequestListSelect = {
  id: true,
  memberId: true,
  amountCents: true,
  description: true,
  grantAccount: true,
  xeroCashCredit: { select: { kind: true } }, // #5204: what a conversion turns into credit
  ownMoneyReceiptAccount: true, // #5527: where a member's own money arrived
  ownMoneyGrantConfirmation: true,
  ...overlapMarkDetailSelect,
  status: true,
  requestedById: true,
  reviewedById: true,
  reviewedAt: true,
  createdAt: true,
  member: {
    select: {
      id: true,
      firstName: true,
      lastName: true,
      email: true,
    },
  },
  requestedBy: {
    select: {
      id: true,
      firstName: true,
      lastName: true,
    },
  },
  reviewedBy: {
    select: {
      id: true,
      firstName: true,
      lastName: true,
    },
  },
  approvedCredit: {
    select: {
      id: true,
      createdAt: true,
    },
  },
} satisfies Prisma.AdminCreditAdjustmentRequestSelect;

type AdminAdjustmentRequestListRow = Prisma.AdminCreditAdjustmentRequestGetPayload<{
  select: typeof adminAdjustmentRequestListSelect;
}>;

export type AdminAdjustmentRequestListItem = Omit<AdminAdjustmentRequestListRow, "approvedCredit"> & WithOverlapXeroFigures & {
  /** #5527: today's documents, for a pending receipt request only; a decided one shows its stored confirmation. */
  ownMoneyDocumentNotice: OwnMoneyDocumentNotice | null;
  /** #5527: finance withdrew the approved receipt credit (its audit row names this request). */
  receiptWithdrawn: boolean;
  approvedCredit: (NonNullable<AdminAdjustmentRequestListRow["approvedCredit"]> & { receiptStatus: OwnMoneyReceiptStatus | null }) | null;
};

/**
 * Get a member's available credit balance (sum of all credit entries).
 * Positive entries = credit added, negative entries = credit used.
 */
export async function getMemberCreditBalance(
  memberId: string,
  tx?: Prisma.TransactionClient
): Promise<number> {
  const db = tx || prisma;
  const result = await db.memberCredit.aggregate({
    where: { memberId },
    _sum: { amountCents: true },
  });
  return result._sum.amountCents ?? 0;
}

/** Create a credit entry for a cancellation refund held as credit; returns its id, which its Xero note stamps (#4685). */
export async function createCancellationCredit(
  db: Prisma.TransactionClient,
  memberId: string,
  amountCents: number,
  bookingId: string,
  xeroCreditNoteId?: string,
  /** Resolved before the caller's transaction. Absent, or an inactive journal, posts no grant. */
  journal?: BookingJournalContext,
): Promise<string> {
  const { id } = await db.memberCredit.create({
    data: {
      memberId,
      amountCents,
      type: CreditType.CANCELLATION_REFUND,
      description: cancellationCreditDescription(bookingId),
      sourceBookingId: bookingId,
      xeroCreditNoteId: xeroCreditNoteId ?? null,
    },
  });
  await syncBookingLedgerCredits({ bookingId, store: db });

  // INV-PAY-152: this settlement fact commits or rolls back with its credit.
  // Do not swallow an insert failure: PostgreSQL has already aborted the claim.
  await db.bookingEvent.create({
    data: {
      bookingId,
      type: BookingEventType.CREDITED,
      amountCents,
      reason: "Cancellation refund held as account credit.",
    },
  });
  if (journal) {
    await postMemberCreditGrant(db, journal, {
      rule: "R09", memberId, memberCreditId: id, cents: amountCents, bookingId,
      reason: "Cancellation refund held as account credit.",
    });
  }
  return id;
}

/**
 * Create a credit entry for a booking modification refund held as account credit.
 *
 * When `paymentId` is provided, the credit is also allocated against the
 * payment's captured transactions (`applyLocalRefundAllocation`), exactly as
 * the cancellation credit path does (#1031): a credit-settled reduction
 * consumes refundable value like a card refund, so `refundedAmountCents` must
 * reflect it or a later cancel refunds the same cents twice.
 */
/**
 * The MEMBER whose account a reduction is being credited to, or a refusal.
 *
 * Account credit lands in a person's ledger and is spent from their own
 * bookings page. An organisation has no such account, and the invented school
 * member's was unspendable because that row could not sign in — so a school's
 * reduction cannot be settled this way, and saying so is better than minting a
 * balance nobody can reach (#3369). Whether a school's reduction should instead
 * be refunded is a money decision that issue does not make; this refusal is
 * what puts it in front of a person.
 *
 * One home for it because four settlement paths ask the same question, and four
 * copies of a refusal is four chances to word it differently (`INV-SSOT`).
 *
 * ## IT IS A TYPED 400, AND THAT IS THE HALF THAT REACHES THE OFFICER
 *
 * It threw a bare `Error` at first, which matched no `instanceof` branch on any
 * of the six routes these four services sit behind. Measured on all six: four
 * fell through to a masked `"Failed to modify booking"` 400 and two to a 500,
 * with the whole edit rolled back and the sentence above reaching nobody. So an
 * officer offered "refund or account credit" on a school's booking picked credit
 * and got a server error, with no way to learn that the other option was the
 * only one available.
 *
 * `ApiError` is what every one of those routes already tests for and renders
 * with its own status — the file's own idiom, two lines away in
 * `api-error.ts` — so the explanation now arrives at the screen where the
 * choice was made. The one route that tests only `ManualBookingPaymentError`
 * converts it at its own boundary, where that conversion already lives.
 */
export class SchoolHasNoCreditAccountError extends ApiError {
  constructor() {
    super(
      "This booking belongs to a school, which has no account to credit. Settle the reduction as a refund instead — a school has no member account for credit to be spent from (#3369).",
      400,
    );
    this.name = "SchoolHasNoCreditAccountError";
  }
}

export function requireMemberCreditRecipient(memberId: string | null): string {
  if (!memberId) {
    throw new SchoolHasNoCreditAccountError();
  }
  return memberId;
}

export async function createBookingModificationCredit(
  memberId: string,
  amountCents: number,
  bookingId: string,
  bookingModificationId: string,
  xeroCreditNoteId?: string,
  tx?: Prisma.TransactionClient,
  paymentId?: string,
  journal?: BookingJournalContext, // #5290: present, a card payment with no card to refund can hold the credit
): Promise<void> {
  // #4872: the credit, its ledger lines and the payment allocation commit together.
  // A root-client caller gets its own transaction; a caller that already holds one
  // keeps it. The Payment row comes after the member-ledger writes (`INV-LOCK-002`).
  await withStoreTransaction(tx ?? prisma, async (db) => {
    // After the caller's lock(1) and lodge key, where that path has one (INV-LOCK-002). Re-enters.
    await lockMemberCreditLedger(memberId, db);
    const existingCredit = await findBookingModificationCredit(
      db,
      bookingModificationId
    );
    if (existingCredit) {
      await assertMatchingBookingModificationCredit(db, existingCredit, {
        memberId,
        amountCents,
        bookingId,
        bookingModificationId,
        xeroCreditNoteId,
      });
      // The creating transaction posted the grant, or left its key unused. Posting
      // again adopts an older row, and a later effectiveAt conflicts with one already posted.
      return;
    }

    let createdId: string;
    try {
      const created = await db.memberCredit.create({
        data: {
          memberId,
          amountCents,
          type: CreditType.BOOKING_MODIFICATION_REFUND,
          description: `Booking reduction credit for booking ${storedShortBookingId(bookingId)}`,
          sourceBookingId: bookingId,
          sourceBookingModificationId: bookingModificationId,
          xeroCreditNoteId: xeroCreditNoteId ?? null,
        },
      });
      createdId = created.id;
    } catch (error) {
      if (!isPrismaUniqueConstraintError(error)) {
        throw error;
      }

      const replayedCredit = await findBookingModificationCredit(
        db,
        bookingModificationId
      );
      if (!replayedCredit) {
        throw error;
      }
      await assertMatchingBookingModificationCredit(db, replayedCredit, {
        memberId,
        amountCents,
        bookingId,
        bookingModificationId,
        xeroCreditNoteId,
      });
      // Replay: the allocation, and any journal post, happened with the original credit.
      return;
    }
    await syncBookingLedgerCredits({ bookingId, store: db });
    await postReductionGrant(db, journal, { id: createdId, memberId, amountCents, sourceBookingId: bookingId });

    if (paymentId) {
      await lockPaymentForRefundedTotal(db, paymentId);
      // ALP-1056 (`INV-PAY-145`, `INV-PAY-150`): past what superseded captures and open card refund rows hold on each
      // charge, as the edit's card plan is. Every caller holds lock(1) (asserted), then this Payment row (`INV-LOCK-002`).
      const heldBack = await readCardPlanHeldBack(db, paymentId);
      await applyLocalRefundAllocation({ paymentId, amountCents, store: db, heldBackByTransaction: heldBack.byTransaction, journal });
    }
  });
}

/** R09 for a reduction credit this call just created. A replay does not post: the original transaction did, or left the key unused. */
async function postReductionGrant(
  db: Prisma.TransactionClient,
  journal: BookingJournalContext | undefined,
  credit: { id: string; memberId: string; amountCents: number; sourceBookingId: string | null },
): Promise<void> {
  if (!journal || !credit.sourceBookingId || credit.amountCents <= 0) return;
  await postMemberCreditGrant(db, journal, {
    rule: "R09", memberId: credit.memberId, memberCreditId: credit.id, cents: credit.amountCents,
    bookingId: credit.sourceBookingId,
    reason: `Booking reduction credit for booking ${storedShortBookingId(credit.sourceBookingId)}`,
  });
}

async function findBookingModificationCredit(
  db: Prisma.TransactionClient | typeof prisma,
  bookingModificationId: string
): Promise<BookingModificationCreditRecord | null> {
  return db.memberCredit.findUnique({
    where: { sourceBookingModificationId: bookingModificationId },
    select: bookingModificationCreditSelect,
  });
}

async function assertMatchingBookingModificationCredit(
  db: Prisma.TransactionClient | typeof prisma,
  existingCredit: BookingModificationCreditRecord,
  expected: {
    memberId: string;
    amountCents: number;
    bookingId: string;
    bookingModificationId: string;
    xeroCreditNoteId?: string;
  }
): Promise<void> {
  if (
    existingCredit.memberId !== expected.memberId ||
    existingCredit.amountCents !== expected.amountCents ||
    existingCredit.type !== CreditType.BOOKING_MODIFICATION_REFUND ||
    existingCredit.sourceBookingId !== expected.bookingId ||
    existingCredit.sourceBookingModificationId !== expected.bookingModificationId
  ) {
    throw new Error(
      `Booking modification credit ${expected.bookingModificationId} already exists with different ledger details`
    );
  }

  const expectedXeroCreditNoteId = expected.xeroCreditNoteId ?? null;
  if (
    existingCredit.xeroCreditNoteId &&
    expectedXeroCreditNoteId &&
    existingCredit.xeroCreditNoteId !== expectedXeroCreditNoteId
  ) {
    throw new Error(
      `Booking modification credit ${expected.bookingModificationId} already links to a different Xero credit note`
    );
  }

  if (!existingCredit.xeroCreditNoteId && expectedXeroCreditNoteId) {
    await db.memberCredit.update({
      where: { id: existingCredit.id },
      data: { xeroCreditNoteId: expectedXeroCreditNoteId },
    });
  }
}

/**
 * Apply credit to a booking (creates a negative entry).
 * Validates that the member has sufficient balance.
 * Must be called within a transaction to prevent race conditions.
 */
/**
 * Total account credit locally applied to a booking, as a positive cents amount
 * (`|Σ BOOKING_APPLIED|`). This is the ledger truth the effective booking price is
 * derived from: `effectivePriceCents = finalPriceCents − deriveBookingAppliedCreditCents`.
 *
 * Reads ALL BOOKING_APPLIED rows (not the `xeroCreditNoteId: null` unallocated
 * subset the Xero allocation engine keys on): the applied total is what every
 * payment amount was minted against and is stable across allocation stamping, so
 * it is the correct basis for the card/IB effective-price guards (#1641, mirroring
 * the #1620 switch-to-internet-banking derive). Restores live in CANCELLED
 * bookings (a positive CANCELLATION_REFUND row + status CANCELLED), which the card
 * payment path never reconciles, so no restore subtraction is needed here.
 */
export async function deriveBookingAppliedCreditCents(
  bookingId: string,
  db: Prisma.TransactionClient | typeof prisma = prisma
): Promise<number> {
  const agg = await db.memberCredit.aggregate({
    where: bookingAppliedCreditWhere(bookingId),
    _sum: { amountCents: true },
  });
  return Math.max(0, -(agg._sum.amountCents ?? 0));
}

/**
 * F20 (#1887): reconcile the account credit already applied to a booking against
 * a modification's new (repriced) final price. A pre-payment reduction can drop
 * `finalPriceCents` BELOW the credit consumed at booking-create, which would
 * otherwise leave the booking unpayable — the card intent guard rejects
 * `effectivePriceCents = finalPriceCents − appliedCredit <= 0` — with the
 * member's credit over-consumed. Refund the over-consumed slice back to the
 * member and clamp the net applied credit to the new price. Money integer cents.
 *
 * The refund is an append-only positive `BOOKING_APPLIED` offset row against the
 * same booking, so `deriveBookingAppliedCreditCents` nets to exactly
 * `newWorthCents` and `getMemberCreditBalance` regains the excess. Because
 * the clamp only fires when `applied > newWorthCents`, it always lands the
 * booking fully credit-covered (effective price 0); the caller then advances it
 * to PAID through the shared zero-dollar path.
 *
 * Must run inside the caller's transaction; takes the member-credit ledger lock
 * so it cannot interleave with `applyCreditToBooking` or restores. Idempotent
 * under transaction re-drive: a re-run re-derives the now-clamped applied total,
 * finds no excess, and writes nothing.
 *
 * Returns the post-clamp applied credit (what the effective-price and $0 auto-pay
 * decisions must use) and the excess refunded on THIS call.
 *
 * F3 (#1887): an IB booking may already have ACCRECCREDIT notes allocated to its
 * Xero invoice. The positive ledger offset and durable provider-deallocation
 * operation commit together below. The worker performs provider calls after
 * this transaction, preserving the no-provider-call-under-ledger-lock invariant.
 */
export async function clampAppliedCreditToBookingPrice(
  {
    memberId,
    bookingId,
    newWorthCents,
    format,
    journal,
  }: {
    /** The booking OWNER, or null when it is owned by an Organisation (#3369). */
    memberId: string | null;
    bookingId: string;
    /**
     * What the booking is worth after the reprice: its final price plus the
     * change fee recorded on its payment (`bookingWorthCents`, #3750). Credit
     * is kept up to this, never the bare price, so a recorded fee is not
     * dropped by giving back the credit that pays it (#3955 review F1).
     */
    newWorthCents: number;
    /** Club format resolved before the caller's transaction or ledger lock. */
    format: ClubFormat;
    /** Resolved before the caller's transaction. Absent, or an inactive journal, posts no give-back. */
    journal?: BookingJournalContext;
  },
  tx: Prisma.TransactionClient
): Promise<{ appliedCreditCents: number; refundedExcessCents: number }> {
  // #3369: the clamp trims a MEMBER's applied credit to the booking's new
  // price. An organisation-owned booking holds no applied credit, so there is
  // nothing to clamp, no ledger to lock and no excess to refund. Returning
  // zeroes is the fact rather than a default.
  if (memberId === null) {
    return { appliedCreditCents: 0, refundedExcessCents: 0 };
  }
  const { appliedCreditCents, givenBackCents: excessCents } = await giveBackAppliedCredit({
    memberId,
    bookingId,
    giveBackCentsOf: (applied) => applied - Math.max(0, newWorthCents),
    description: `Applied credit returned after booking ${storedShortBookingId(bookingId)} reprice`,
    format,
    journal,
  }, tx);

  return {
    appliedCreditCents: appliedCreditCents - excessCents,
    refundedExcessCents: excessCents,
  };
}

/**
 * THE GIVE-BACK OF APPLIED CREDIT, the one mechanism (#1887's clamp; #3791,
 * `INV-SSOT`). Its callers: the clamp above, a credit-paid booking's review
 * share (`edit-financial-review-account-credit.ts`) and its price reduction
 * (`booking-modify-credit-give-back.ts`, #3809). Under the ledger lock and the
 * deallocation fence it writes one positive `BOOKING_APPLIED` row for what
 * `giveBackCentsOf` returns, capped at the credit applied, and posts it through
 * the credit sync.
 *
 * THE XERO STEP IS PART OF IT (owner decision 1 on #3791): where a booking's
 * applied credit is allocated (bank transfer, or card since #1641) against its Xero
 * invoice beyond the new applied figure, the durable deallocation operation
 * commits with the row, so the next inbound sync cannot pull the applied figure
 * back up to Xero's. Never on a CANCELLED booking, whose invoice would reopen.
 * The worker makes the provider calls after this transaction, never under the
 * ledger lock.
 *
 * `giveBackCentsOf` is asked under the lock, with the applied credit and the
 * payment just read, so its answer cannot be stale. Returns that applied credit
 * (read BEFORE the give-back), what was given back and the payment; the
 * `Payment.creditAppliedCents` mirror stays the caller's.
 */
export async function giveBackAppliedCredit(
  { memberId, bookingId, giveBackCentsOf, description, format, sourceBookingId, journal }: {
    memberId: string;
    bookingId: string;
    /**
     * Marks the row as a financial review's give-back (#3791): later reviews of
     * the booking find the give-backs already made by it, not by a description
     * a Xero repair may rewrite. Absent on the clamp's.
     */
    sourceBookingId?: string;
    giveBackCentsOf: (
      appliedCreditCents: number,
      payment: AppliedCreditGiveBackPayment | null,
    ) => number | Promise<number>;
    description: string;
    /** Club format resolved before the caller's transaction or ledger lock. */
    format: ClubFormat;
    /** Resolved before the caller's transaction. Absent, or an inactive journal, posts no give-back. */
    journal?: BookingJournalContext;
  },
  tx: Prisma.TransactionClient,
): Promise<{ appliedCreditCents: number; givenBackCents: number; payment: AppliedCreditGiveBackPayment | null }> {
  await lockMemberCreditLedger(memberId, tx);
  const booking = await tx.booking.findUnique({
    where: { id: bookingId },
    select: { status: true, payment: { select: { id: true, source: true, xeroInvoiceId: true, creditAppliedCents: true } } },
  });
  const payment = booking?.payment ?? null;
  if (payment) await assertNoAppliedCreditDeallocationFence(payment.id, tx);

  const appliedCreditCents = await deriveBookingAppliedCreditCents(bookingId, tx);
  const givenBackCents = Math.max(0, Math.min(appliedCreditCents, await giveBackCentsOf(appliedCreditCents, payment)));
  if (givenBackCents <= 0) return { appliedCreditCents, givenBackCents: 0, payment };

  const givenBack = await tx.memberCredit.create({
    data: {
      memberId,
      amountCents: givenBackCents,
      type: CreditType.BOOKING_APPLIED,
      description,
      appliedToBookingId: bookingId,
      ...(sourceBookingId ? { sourceBookingId } : {}),
    },
  });
  if (journal) {
    await postMemberCreditGiveBack(tx, journal, {
      memberId, memberCreditId: givenBack.id, cents: givenBackCents, bookingId, reason: description,
    });
  }
  await syncBookingLedgerCredits({ bookingId, store: tx });
  await markCashSlicesReturning(tx, { bookingId, cents: givenBackCents, creditRowId: givenBack.id, cause: "give-back" }); // #5204

  // Never on a CANCELLED booking: its invoice stands as the cancellation left
  // it, and releasing credit allocated against it would reopen it with an
  // amount due. The caller returns that money in Xero another way (#3791).
  // #3809: the allocation SLICES decide, not the payment's source - a card
  // booking's are #1641's - and are checked against their provenance first.
  if (booking?.status !== BookingStatus.CANCELLED && payment?.xeroInvoiceId) {
    if (payment.source === PaymentSource.INTERNET_BANKING || (await tx.memberCreditNoteAllocation.count({ where: { appliedToBookingId: bookingId } })) > 0) {
      await repairLegacyAppliedCreditNoteAllocationsForBooking(bookingId, payment.xeroInvoiceId, tx, format);
    }
    const allocated = await tx.memberCreditNoteAllocation.aggregate({
      where: { appliedToBookingId: bookingId },
      _sum: { amountCents: true },
    });
    // #5204: overpayment cents still held cover their share; the hand-back above took them first.
    const targetAppliedCents = appliedCreditCents - givenBackCents - (await loadBookingClearingCoverage(tx, bookingId)).xeroAllocatedCashCreditCents;
    if ((allocated._sum.amountCents ?? 0) > targetAppliedCents) {
      const correlationKey = buildXeroIdempotencyKey(
        "booking", bookingId, "applied-credit-deallocation", targetAppliedCents, "v1"
      );
      await startXeroSyncOperation({
        direction: "OUTBOUND",
        entityType: "ALLOCATION",
        operationType: "UPDATE",
        localModel: "Payment",
        localId: payment.id,
        status: "PENDING",
        idempotencyKey: correlationKey,
        correlationKey,
        requestPayload: { queueType: XERO_OUTBOX_APPLIED_CREDIT_DEALLOCATION_TYPE, bookingId },
        store: tx,
      });
    }
  }
  return { appliedCreditCents, givenBackCents, payment };
}

/** The booking's payment as the give-back reads it, under the ledger lock. */
export type AppliedCreditGiveBackPayment = {
  id: string;
  source: PaymentSource;
  xeroInvoiceId: string | null;
  creditAppliedCents: number;
};

export async function applyCreditToBooking(
  memberId: string,
  amountCents: number,
  bookingId: string,
  tx: Prisma.TransactionClient,
  /**
   * The club's format, for the insufficient-balance message. A PARAMETER
   * because this runs inside the caller's transaction, under the member's
   * ledger lock, and the format is resolved before that transaction opens
   * (#3565).
   */
  format: ClubFormat,
  options?: { description?: string; journal?: BookingJournalContext },
): Promise<void> {
  validateCreditApplicationAmount(amountCents);

  await lockMemberCreditLedger(memberId, tx);

  const balance = await getMemberCreditBalance(memberId, tx);
  validateCreditApplicationAgainstBalance(amountCents, balance, format);

  const applied = await tx.memberCredit.create({
    data: {
      memberId,
      amountCents: calculateAppliedCreditAmount(amountCents),
      type: CreditType.BOOKING_APPLIED,
      description: options?.description ?? buildBookingAppliedCreditDescription(bookingId),
      appliedToBookingId: bookingId,
    },
  });
  if (options?.journal) {
    await postMemberCreditApplication(tx, options.journal, {
      memberId, memberCreditId: applied.id, cents: amountCents, bookingId,
      reason: options.description ?? buildBookingAppliedCreditDescription(bookingId),
    });
  }
  await syncBookingLedgerCredits({ bookingId, store: tx });
}

/**
 * Restore credit that was previously applied to a booking (on cancellation).
 * Creates a positive CANCELLATION_REFUND entry to reverse the applied credit.
 *
 * `restoreAmountCentsOverride` (#1164 / D7): the member-cancellation path passes
 * the tiered restore amount so the applied-credit slice is penalised by the same
 * cancellation tier as the card slice. When omitted, the FULL applied total is
 * restored — the payment-reconciliation `capacity_failed` system void relies on
 * this default (a system void must never penalise the member). `cashReturn`
 * (#5204): set only by a caller that raises its own clearing note afterwards.
 *
 * Idempotency (#1636): the restore row carries `restoredFromBookingId = bookingId`,
 * a nullable-unique key that only this function sets, so at most ONE restore row
 * per booking can exist REGARDLESS of the caller's advisory-lock granularity. The
 * insert goes through `createMany({ skipDuplicates: true })` — i.e. `INSERT ...
 * ON CONFLICT DO NOTHING` — so a duplicate (a concurrent or sequential second
 * restore of the same booking, e.g. after a future per-lodge lock split moves a
 * credit-restoring path off the shared `lock(1)`) neither raises nor aborts the
 * caller's transaction: it inserts nothing and returns 0. (The no-abort property
 * is READ COMMITTED-scoped — every current caller's isolation level; under
 * SERIALIZABLE a raced duplicate aborts as 40001, but that attempt writes
 * nothing, so "never a second credit" holds at every isolation level.)
 * First call returns the
 * restored amount unchanged. A plain `create` + catch-P2002 would NOT work here —
 * a unique violation aborts the whole Postgres transaction, breaking every caller
 * that does more work after the restore. Returning 0 (not the existing amount) is
 * the correct no-op: it keeps the orphaned-applied-credit backfill's
 * `restoredCents <= 0 => did not heal` contract honest and avoids double
 * notifications. This is ledger-level dedupe, not a claim-first status layer —
 * the callers' status-guard already single-flights the path, so a second claim
 * would invert to money-loss (house precedent); a unique key cannot.
 */
export async function restoreCreditFromBooking(
  memberId: string,
  bookingId: string,
  tx?: Prisma.TransactionClient,
  restoreAmountCentsOverride?: number,
  cashReturn?: CashReturnClearing,
  /** Resolved before the caller's transaction. A restore posts only when `tx` was passed as well. */
  journal?: BookingJournalContext,
): Promise<number> {
  const db = tx || prisma;
  // #3792: the member ledger lock, before the read, so the inbound Xero
  // credit-note sync (same key) cannot post a de-allocation against applied
  // rows this restore is about to give back. Re-entrant for callers already
  // holding it; every caller takes lock(1) (and its lodge lock) first.
  if (tx) await lockMemberCreditLedger(memberId, tx);

  // Find all BOOKING_APPLIED credits for this booking
  const appliedCredits = await db.memberCredit.findMany({
    where: bookingAppliedCreditWhere(bookingId),
  });

  if (appliedCredits.length === 0) {
    return 0;
  }

  // The credit still applied = the SIGNED net of the BOOKING_APPLIED rows, not
  // Σ|amount| (F20 F2, #1887): the clamp appends a positive offset row, so the
  // abs-sum would over-restore by 2×excess. calculateRestoredCreditAmount nets.
  const totalApplied = calculateRestoredCreditAmount(appliedCredits);

  // Cap the override at what was actually applied. INVARIANT the cap relies on:
  // payment.creditAppliedCents (the mirror the cancel path tiers) == the SIGNED
  // net of BOOKING_APPLIED (this ledger total, post-clamp). The clamp updates the
  // mirror to the clamped net whenever it fires, so mirror == net still holds; if
  // the mirror ever exceeds the ledger net, the cap makes actual < preview — the
  // SAFE direction (never over-restore). Do NOT remove the cap as "dead code".
  const amount =
    restoreAmountCentsOverride === undefined
      ? totalApplied
      : Math.max(0, Math.min(restoreAmountCentsOverride, totalApplied));

  if (amount <= 0) {
    return 0;
  }

  // Create a positive entry to restore the credit. `skipDuplicates` makes this an
  // INSERT ... ON CONFLICT DO NOTHING keyed on the unique restoredFromBookingId,
  // so a second restore of this booking is a structural no-op that does not abort
  // the caller's transaction (see the idempotency note above). A restore row sets
  // no other unique column, so the only conflict this can hit is restoredFromBookingId.
  const inserted = await db.memberCredit.createMany({
    data: [
      {
        memberId,
        amountCents: amount,
        type: CreditType.CANCELLATION_REFUND,
        description: `${RESTORED_CREDIT_PREFIX} ${storedShortBookingId(bookingId)}`,
        sourceBookingId: bookingId,
        restoredFromBookingId: bookingId,
      },
    ],
    skipDuplicates: true,
  });
  await syncBookingLedgerCredits({ bookingId, store: db });

  // count === 0 => a restore row for this booking already existed; nothing was
  // written and no credit was restored on THIS call.
  if (inserted.count === 0) {
    return 0;
  }
  if (tx && journal) {
    const restored = await db.memberCredit.findUnique({
      where: { restoredFromBookingId: bookingId },
      select: { id: true },
    });
    if (restored) {
      await postMemberCreditRestore(db, journal, {
        memberId, restoreRowId: restored.id, cents: amount, bookingId,
        reason: "Restored applied credit from cancellation",
      });
    }
  }
  await handBackRestoredCashCredit(tx, bookingId, amount, cashReturn); // #5204: overpayment cents go back with it, same tx
  return amount;
}

/**
 * Get credit transaction history for a member.
 */
export async function getMemberCreditHistory(memberId: string) {
  return prisma.memberCredit.findMany({
    where: { memberId },
    include: {
      sourceBooking: {
        select: { id: true, checkIn: true, checkOut: true },
      },
      appliedToBooking: {
        select: { id: true, checkIn: true, checkOut: true },
      },
    },
    orderBy: { createdAt: "desc" },
  });
}

/**
 * Get credit transaction history for a member, including admin approval metadata.
 */
export async function getAdminMemberCreditHistory(memberId: string) {
  const history = await prisma.memberCredit.findMany({
    where: { memberId },
    include: {
      sourceBooking: {
        select: { id: true, checkIn: true, checkOut: true },
      },
      appliedToBooking: {
        select: { id: true, checkIn: true, checkOut: true },
      },
      requestedBy: {
        select: { id: true, firstName: true, lastName: true },
      },
      approvedBy: {
        select: { id: true, firstName: true, lastName: true },
      },
      approvalRequest: {
        select: { createdAt: true, reviewedAt: true },
      },
    },
    orderBy: { createdAt: "desc" },
  });
  // #5527: where each credit of the member's own money stands in Xero.
  const receipts = await ownMoneyReceiptStatuses(prisma, history.map((row) => row.id));
  return history.map((row) => ({ ...row, receiptStatus: receipts.get(row.id) ?? null }));
}

/**
 * Get pending admin adjustment requests for a member.
 */
export async function getPendingAdminAdjustmentRequests(memberId: string) {
  return withOverlapXeroFigures(prisma, await prisma.adminCreditAdjustmentRequest.findMany({
    where: {
      memberId,
      status: AdminCreditAdjustmentRequestStatus.PENDING,
    },
    include: {
      requestedBy: {
        select: { id: true, firstName: true, lastName: true },
      },
      xeroCashCredit: { select: { kind: true } }, // #5204: what a conversion turns into credit
      overlapGrantRequest: overlapMarkDetailSelect.overlapGrantRequest,
      overlapXeroCashCredit: overlapMarkDetailSelect.overlapXeroCashCredit,
    },
    orderBy: { createdAt: "desc" },
  }));
}

/**
 * Get admin adjustment requests across all members for the shared review queue.
 */
export async function getAdminAdjustmentRequests(
  status: AdminCreditAdjustmentRequestStatus | "ALL" = AdminCreditAdjustmentRequestStatus.PENDING
): Promise<AdminAdjustmentRequestListItem[]> {
  const requests = await prisma.adminCreditAdjustmentRequest.findMany({
    where:
      status === "ALL"
        ? undefined
        : {
            status,
          },
    select: adminAdjustmentRequestListSelect,
    orderBy: { createdAt: "desc" },
  });
  // #5527: an approved credit of the member's own money shows where its Xero receipt stands.
  const receipts = await ownMoneyReceiptStatuses(prisma, requests.flatMap((request) => request.approvedCredit?.id ?? []));
  // A withdrawal unlinks the lot from its request, so the request is read as withdrawn from the
  // withdrawal's audit row, which names it by id (a later merge moves the request, never the audit row).
  const unlinked = requests.filter((request) => request.status === AdminCreditAdjustmentRequestStatus.APPROVED && request.ownMoneyReceiptAccount && !request.approvedCredit);
  const withdrawn = new Set(unlinked.length === 0 ? [] : (await prisma.auditLog.findMany({
    where: { action: OWN_MONEY_RECEIPT_AUDIT_ACTION.withdraw, OR: unlinked.map((request) => ({ metadata: { path: ["approvalRequestId"], equals: request.id } })) },
    select: { metadata: true },
  })).flatMap(({ metadata }) => {
    const id = metadata && typeof metadata === "object" && "approvalRequestId" in metadata ? metadata.approvalRequestId : null;
    return typeof id === "string" ? [id] : [];
  }));
  // Today's documents only for a request still waiting: a decided one shows what was confirmed then.
  return Promise.all((await withOverlapXeroFigures(prisma, requests)).map(async (request) => ({
    ...request,
    ownMoneyDocumentNotice: request.ownMoneyReceiptAccount && request.status === AdminCreditAdjustmentRequestStatus.PENDING ? await ownMoneyGrantDocumentNotice(request.memberId) : null,
    receiptWithdrawn: withdrawn.has(request.id),
    approvedCredit: request.approvedCredit ? { ...request.approvedCredit, receiptStatus: receipts.get(request.approvedCredit.id) ?? null } : null,
  })));
}

async function validateNegativeAdjustmentBalance(
  memberId: string,
  amountCents: number,
  format: ClubFormat,
  tx?: Prisma.TransactionClient
) {
  if (amountCents < 0) {
    const balance = await getMemberCreditBalance(memberId, tx);
    validateNegativeAdjustmentAgainstBalance(amountCents, balance, format);
  }
}

/**
 * Opening-credit rows (#4988, `INV-PAY-162`), kept here so this module stays
 * the one place that creates `MemberCredit` rows. The caller is the batch
 * transaction in `opening-credit-batch.ts`: it holds every member's
 * `lockMemberCreditLedger`, sorted (`INV-LOCK-002`), and has claimed the batch.
 * Neither writer queues a Xero note, sends an email or needs a second approver:
 * the batch total is the one approval.
 */
export type OpeningCreditRowInput = { memberId: string; amountCents: number; description: string };

/** What a member sees on a reversal row; the officer's reason stays on the batch. */
export const OPENING_CREDIT_REVERSED_DESCRIPTION = "Opening credit reversed";

export async function postOpeningCreditRows(
  tx: Prisma.TransactionClient,
  input: { batchId: string; approvedById: string; credits: readonly OpeningCreditRowInput[]; journal?: BookingJournalContext },
) {
  for (const credit of input.credits) {
    if (!Number.isSafeInteger(credit.amountCents) || credit.amountCents <= 0) {
      throw new MemberCreditValidationError("An opening credit must be a positive whole number of cents");
    }
  }
  await tx.memberCredit.createMany({
    data: input.credits.map((credit) => ({
      memberId: credit.memberId,
      amountCents: credit.amountCents,
      type: CreditType.ADMIN_ADJUSTMENT,
      description: credit.description,
      approvedById: input.approvedById,
      openingCreditBatchId: input.batchId,
    })),
  });
  if (!input.journal) return;
  const granted = await tx.memberCredit.findMany({
    where: { openingCreditBatchId: input.batchId, amountCents: { gt: 0 } },
    select: { id: true, memberId: true, amountCents: true, description: true },
  });
  for (const row of granted) {
    await postMemberCreditGrant(tx, input.journal, {
      rule: "R11", memberId: row.memberId, memberCreditId: row.id, cents: row.amountCents,
      reason: row.description, classification: "opening",
      approval: { requestId: input.batchId, requesterId: input.approvedById, approverId: input.approvedById, reason: row.description },
    });
  }
}

/**
 * One negative row per credit of a reversed batch. Every deduction must pass the
 * same balance rule as an approved negative adjustment before any row is
 * written; one that does not throws `MemberCreditValidationError` and writes
 * nothing, and the caller's transaction rolls back its claim.
 */
export async function reverseOpeningCreditRows(
  tx: Prisma.TransactionClient,
  input: {
    batchId: string;
    approvedById: string;
    credits: readonly { id?: string; memberId: string; amountCents: number }[];
    format: ClubFormat;
    /** Resolved before the caller's transaction. A grant the journal never recorded is left unused. */
    journal?: BookingJournalContext;
    reason?: string;
  },
) {
  for (const credit of input.credits) {
    await validateNegativeAdjustmentBalance(credit.memberId, -credit.amountCents, input.format, tx);
  }
  await tx.memberCredit.createMany({
    data: input.credits.map((credit) => ({
      memberId: credit.memberId,
      amountCents: -credit.amountCents,
      type: CreditType.ADMIN_ADJUSTMENT,
      description: OPENING_CREDIT_REVERSED_DESCRIPTION,
      approvedById: input.approvedById,
      openingCreditBatchId: input.batchId,
    })),
  });
  if (!input.journal) return;
  for (const credit of input.credits) {
    if (!credit.id) continue;
    await postMemberCreditGrantReversal(tx, input.journal, {
      memberId: credit.memberId, memberCreditId: credit.id, reason: input.reason ?? OPENING_CREDIT_REVERSED_DESCRIPTION, actorMemberId: input.approvedById,
    });
  }
}

async function findAdminAdjustmentRequestByIdempotencyKey(
  requestedById: string,
  idempotencyKey: string,
  db: Pick<Prisma.TransactionClient, "adminCreditAdjustmentRequest"> = prisma,
): Promise<AdminAdjustmentRequestRecord | null> {
  return db.adminCreditAdjustmentRequest.findUnique({
    where: {
      requestedById_idempotencyKey: {
        requestedById,
        idempotencyKey,
      },
    },
    select: adminAdjustmentRequestSelect,
  });
}

/**
 * Create an admin manual credit adjustment request.
 * A second admin must approve the request before the credit is applied.
 */
export async function createAdminAdjustmentRequest(
  memberId: string,
  amountCents: number,
  description: string,
  adminId: string,
  idempotencyKey: string,
  source: AdminAdjustmentSource,
  ipAddress?: string
) {
  validateAdjustmentAmount(amountCents);
  const stored = resolveAdjustmentSource(amountCents, source);
  const { grantAccount: storedGrantAccount, xeroCashCreditId, ownMoneyReceiptAccount } = stored;
  const mark = overlapMarkOf({ ...stored, amountCents });
  const named = namedDeductionOf({ ...stored, amountCents });
  const asked = { memberId, amountCents, description, requestedById: adminId, ...stored };

  const existingRequest = await findAdminAdjustmentRequestByIdempotencyKey(
    adminId,
    idempotencyKey
  );

  const replay = (request: AdminAdjustmentRequestRecord, message: string) => {
    assertMatchingIdempotentAdjustmentRequest(request, asked);
    logger.info({ memberId, amountCents, adminId, requestId: request.id, idempotencyKey }, message);
    return { request, replayed: true };
  };

  if (existingRequest) return replay(existingRequest, "Admin credit adjustment request replayed");

  // Resolved BEFORE the transaction opens (#3565): a settings read has no
  // business inside it, and the balance check and the audit line below both
  // render money.
  const format = await clubFormatValues();
  // #5527: an account with no Xero code mapped cannot take a receipt; refused before anything is written.
  if (ownMoneyReceiptAccount) await resolveOwnMoneyReceiptAccountCode(ownMoneyReceiptAccount);
  const grantMemberId = await namedGrantMemberId(prisma, named);

  try {
    const { request, sentAgain } = await prisma.$transaction(async (tx) => {
      await lockAdjustmentLedgers(tx, memberId, grantMemberId);

      // The same named deduction sent twice at once: the first now waits, and would refuse its own replay below.
      const sent = named && await findAdminAdjustmentRequestByIdempotencyKey(adminId, idempotencyKey, tx);
      if (sent) return { request: sent, sentAgain: true };

      // #5682: before the insert, whose keys would refuse an unknown grant or document without saying why.
      if (mark) await assertOverlapMarkRequestable(tx, { ...mark, memberId, amountCents }, format);
      if (named) await assertNamedDeductionRequestable(tx, { ...named, memberId, amountCents, grantMemberId }, format);
      const createdRequest = await tx.adminCreditAdjustmentRequest.create({
        data: { ...asked, idempotencyKey },
        select: adminAdjustmentRequestSelect,
      });

      await validateNegativeAdjustmentBalance(memberId, amountCents, format, tx);
      if (xeroCashCreditId) await assertConversionRequestable(tx, { memberId, xeroCashCreditId, amountCents }, format);
      // #5527: the same receipt asked for twice is refused; credit converted earlier is not evidence of a repeat.
      if (ownMoneyReceiptAccount) await assertNoIdenticalPendingReceiptRequest(tx, createdRequest);

      if (mark) await recordOverlapMark(tx, "request", { ...createdRequest, ...mark }, { adminId, format, ipAddress });
      else await createAuditLog(
        {
          action: "member.credit.adjustment.request",
          category: "payment",
          entityType: "AdminCreditAdjustmentRequest",
          entityId: createdRequest.id,
          memberId: adminId,
          targetId: memberId,
          details: `Requested admin credit adjustment ${createdRequest.id}: ${formatAdjustmentAmount(amountCents, format)}. Reason: ${description}.${adminCreditGrantAuditClause(storedGrantAccount)}${ownMoneyReceiptAuditClause(ownMoneyReceiptAccount)}${conversionAuditClause(xeroCashCreditId)}${namedDeductionAuditClause(named)}`,
          ipAddress,
        },
        tx
      );

      return { request: createdRequest, sentAgain: false };
    });
    if (sentAgain) return replay(request, "Admin credit adjustment request replayed after its first copy was saved");

    logger.info(
      { memberId, amountCents, adminId, requestId: request.id, idempotencyKey },
      "Admin credit adjustment request created"
    );

    return {
      request,
      replayed: false,
    };
  } catch (error) {
    if (isPrismaUniqueConstraintError(error)) {
      const replayedRequest = await findAdminAdjustmentRequestByIdempotencyKey(
        adminId,
        idempotencyKey
      );

      if (replayedRequest) {
        return replay(replayedRequest, "Admin credit adjustment request replayed after unique conflict");
      }
    }

    throw error;
  }
}

/**
 * #4517 (M5c): the review's journal context, resolved before its transaction opens (`INV-LOCK-004`): the one
 * place this module resolves anything. A rejection posts nothing, so it resolves nothing.
 */
async function resolveAdjustmentReviewJournal(decision: "APPROVE" | "REJECT"): Promise<BookingJournalContext | null> {
  return decision === "APPROVE" ? resolveBookingMoneyPostingContext() : null;
}

/**
 * #4517 (M5c): post an approved adjustment to the journal. A grant is R11, funded by what the request names:
 * a converted Xero document, the member's receipt account, or goodwill. Deductions draw from the reserved lots.
 */
async function postApprovedAdjustment(
  tx: Prisma.TransactionClient,
  journal: BookingJournalContext,
  input: { request: AdminAdjustmentRequestRecord; approverId: string; credit: { id: string }; reserved: readonly DeductionReserveRow[] },
): Promise<void> {
  const { request } = input;
  // The officers' description is the approval's reason; the event's own reason is fixed, so a blank one skips, never refuses.
  const approval = { requestId: request.id, requesterId: request.requestedById, approverId: input.approverId, reason: request.description };
  const reason = "Officer-approved credit adjustment";
  const common = { memberId: request.memberId, reason, actorMemberId: input.approverId };
  if (request.amountCents > 0) {
    const grant = { ...common, rule: "R11" as const, memberCreditId: input.credit.id, cents: request.amountCents, approval };
    if (request.xeroCashCreditId) await postMemberCreditGrant(tx, journal, { ...grant, classification: "conversion" });
    else if (request.ownMoneyReceiptAccount) await postMemberCreditGrant(tx, journal, { ...grant, classification: "own-money", receiptAccount: request.ownMoneyReceiptAccount });
    else if (request.grantAccount) await postMemberCreditGrant(tx, journal, { ...grant, classification: "officer" });
    return;
  }
  for (const row of input.reserved) {
    await postMemberCreditDeduction(tx, journal, {
      memberId: request.memberId, memberCreditId: row.credit.id, cents: -row.credit.amountCents, approval, reason,
      lots: row.slices ? { kind: "reserved", slices: row.slices }
        : row.credit.xeroCashCreditId ? { kind: "cash", xeroCashCreditId: row.credit.xeroCashCreditId } : { kind: "noteless" },
    });
  }
}

/**
 * Review a pending admin adjustment request.
 * Approval applies the adjustment and stamps both admins onto the credit row.
 */
export async function reviewAdminAdjustmentRequest(
  memberId: string,
  requestId: string,
  decision: "APPROVE" | "REJECT",
  adminId: string,
  ipAddress?: string,
  ownMoneyConfirmation?: OwnMoneyGrantConfirmation,
) {
  // Before the transaction and its ledger lock (#3565).
  const format = await clubFormatValues();
  const conversion = decision === "APPROVE" ? await readConversionBeforeApproval({ requestId, memberId, adminId }) : null;
  // #5527: the receipt account's Xero code, read before the transaction like every settings read.
  const receipt = decision === "APPROVE" ? await readReceiptBeforeApproval(requestId) : null;
  const grantMemberId = decision === "APPROVE" ? await namedGrantMemberIdOfRequest(prisma, { requestId, memberId }) : null;
  const journal = await resolveAdjustmentReviewJournal(decision);

  const result = await prisma.$transaction(async (tx) => {
    await lockAdjustmentLedgers(tx, memberId, grantMemberId);

    const request = await tx.adminCreditAdjustmentRequest.findUnique({
      where: { id: requestId },
      select: adminAdjustmentRequestSelect,
    });

    if (!request || request.memberId !== memberId) {
      throw new MemberCreditValidationError("Adjustment request not found");
    }

    if (request.status !== AdminCreditAdjustmentRequestStatus.PENDING) {
      throw new MemberCreditValidationError("This adjustment request has already been reviewed");
    }

    if (request.requestedById === adminId) {
      throw new MemberCreditValidationError("A different admin must approve this adjustment");
    }

    const mark = overlapMarkOf(request); // #5682
    const named = namedDeductionOf(request); // ALP-1205
    // No account chosen, or own money from before receipts.
    const approvalBlock = decision === "APPROVE" ? adjustmentApprovalBlock(request) : null;
    if (approvalBlock) throw new MemberCreditValidationError(approvalBlock);
    if (decision === "APPROVE" && request.ownMoneyReceiptAccount && receipt?.account !== request.ownMoneyReceiptAccount) {
      throw new MemberCreditValidationError(OWN_MONEY_RECEIPT_REQUEST_CHANGED_MESSAGE);
    }

    if (decision === "APPROVE") {
      validateAdjustmentAmount(request.amountCents);
      await validateNegativeAdjustmentBalance(
        request.memberId,
        request.amountCents,
        format,
        tx
      );
      if (request.xeroCashCreditId) await assertConversionApprovable(tx, { ...request, xeroCashCreditId: request.xeroCashCreditId }, conversion, format);
      if (mark) await assertOverlapMarkApprovable(tx, { ...mark, memberId, amountCents: request.amountCents }, conversion, format);
      if (named) await assertNamedDeductionApprovable(tx, { ...named, memberId, amountCents: request.amountCents, grantMemberId, requestId }, conversion, format);
    }

    const reviewedAt = new Date();
    const confirmation = decision === "APPROVE" && request.ownMoneyReceiptAccount
      ? await confirmOwnMoneyGrant(tx, request.memberId, adminId, ownMoneyConfirmation, reviewedAt)
      : undefined;
    const updated = await tx.adminCreditAdjustmentRequest.updateMany({
      where: {
        id: request.id,
        memberId,
        status: AdminCreditAdjustmentRequestStatus.PENDING,
      },
      data: {
        status:
          decision === "APPROVE"
            ? AdminCreditAdjustmentRequestStatus.APPROVED
            : AdminCreditAdjustmentRequestStatus.REJECTED,
        reviewedById: adminId,
        reviewedAt,
        ownMoneyGrantConfirmation: confirmation,
      },
    });

    if (updated.count !== 1) {
      throw new MemberCreditValidationError("This adjustment request has already been reviewed");
    }

    // #5682: a mark that an overlap was sorted in Xero moves no money. It writes no credit, journal entry, note or
    // Xero operation, and tells the member nothing: only the officers' audit row, whichever way it is decided.
    if (mark) {
      await recordOverlapMark(tx, decision === "APPROVE" ? "approve" : "reject", { ...request, ...mark }, { adminId, format, ipAddress });
      return { decision, request, credit: null, correctionId: null };
    }

    if (decision === "REJECT") {
      await createAuditLog(
        {
          action: "member.credit.adjustment.reject",
          category: "payment",
          entityType: "AdminCreditAdjustmentRequest",
          entityId: request.id,
          memberId: adminId,
          targetId: memberId,
          details: `Rejected admin credit adjustment ${request.id}: ${formatAdjustmentAmount(request.amountCents, format)}. Requested by ${request.requestedById}. Reason: ${request.description}.${adminCreditGrantAuditClause(request.grantAccount)}${ownMoneyReceiptAuditClause(request.ownMoneyReceiptAccount)}${namedDeductionAuditClause(named)}`,
          ipAddress,
        },
        tx
      );

      return {
        decision,
        request,
        credit: null,
        correctionId: null,
      };
    }

    const reservation = request.amountCents < 0
      ? await reserveNotedCreditDeduction(tx, { ...request, approvedById: adminId })
      : null;
    const correctionId = reservation?.correctionId ?? null;
    const credit = reservation?.credit ?? await tx.memberCredit.create({
      data: {
        memberId: request.memberId,
        amountCents: request.amountCents,
        type: CreditType.ADMIN_ADJUSTMENT,
        description: request.description,
        requestedById: request.requestedById,
        approvedById: adminId,
        approvalRequestId: request.id,
        xeroCashCreditId: request.xeroCashCreditId, // #5204: backed, so no note is queued below
      },
    });

    if (request.amountCents > 0 && request.grantAccount) {
      await enqueueAdminGrantCreditNote(tx, {
        id: credit.id,
        amountCents: request.amountCents,
        grantAccount: request.grantAccount,
      });
    }

    // #5527 (F1): spendable immediately; Xero allocation waits for the receipt.
    if (request.amountCents > 0 && receipt) await enqueueOwnMoneyOverpayment(tx, { ...request, memberCreditId: credit.id }, receipt);

    // #4517 (M5c): the approved grant (R11) or each reserve row of the deduction (R11 debit), under the member key taken above.
    if (journal) await postApprovedAdjustment(tx, journal, { request, approverId: adminId, credit, reserved: reservation?.rows ?? [] });

    if (!correctionId) await createAuditLog(
      {
        action: "member.credit.adjustment.approve",
        category: "payment",
        entityType: "AdminCreditAdjustmentRequest",
        entityId: request.id,
        memberId: adminId,
        targetId: memberId,
        details: `Approved admin credit adjustment ${request.id} as credit ${credit.id}: ${formatAdjustmentAmount(request.amountCents, format)}. Requested by ${request.requestedById}. Reason: ${request.description}.${adminCreditGrantAuditClause(request.grantAccount)}${ownMoneyReceiptAuditClause(request.ownMoneyReceiptAccount)}${conversionAuditClause(request.xeroCashCreditId, conversion)}${namedDeductionAuditClause(named)}${confirmation ? ` Different-money confirmation: ${JSON.stringify(confirmation)}.` : ""}`,
        // #2695 (`INV-PRIV-018`) — DECLARED MEMBER-FACING, owner decision of
        // 9 August 2026. The only explanation a member ever gets for why their
        // credit balance moved, which is why both fixes the issue originally
        // sketched were refused: each would have taken it away.
        //
        // Written out rather than reusing `details` above, and that is the
        // point: `details` is the officers' record. It names the credit row and
        // the member who asked for the adjustment, and NEITHER reaches any
        // member surface (`INV-PRIV-012`). And `formatAdjustmentAmount` renders the
        // officers' amount SIGNED (`+$25.00`, #3533); a member reads the
        // direction as a word, with the amount unsigned.
        //
        // The claim is the free text only, on purpose: the adjustment REQUEST's
        // id is this row's `entityId`, which the timeline returns to both
        // audiences, so that one identifier does cross — as an opaque handle on
        // the member's own request, not as an explanation. Withholding it is a
        // change to every row on the timeline rather than to this sentence.
        memberDisclosure: {
          visibility: "member-facing",
          text:
            request.amountCents >= 0
              ? `Credit of ${formatCents(request.amountCents, format)} added to your account. Reason: ${request.description}`
              : creditDeductedDisclosureText(request, format),
        },
        ipAddress,
      },
      tx
    );
    // #5241: the member's timeline entry is written once Xero agrees, by the correction's completion.
    else await auditQueuedDeductionApproval(tx, { request, adminId, creditId: credit.id, amount: formatAdjustmentAmount(request.amountCents, format), ipAddress });

    return {
      decision,
      request,
      credit,
      correctionId,
    };
  });

  logger.info(
    {
      memberId,
      requestId: result.request.id,
      creditId: result.credit?.id,
      amountCents: result.request.amountCents,
      adminId,
    },
    result.decision === "APPROVE"
      ? "Admin credit adjustment approved"
      : "Admin credit adjustment rejected"
  );

  if (result.decision === "APPROVE" && result.credit) {
    void import("@/lib/xero-operation-outbox")
      .then(({ kickQueuedXeroOutboxOperationsIfConnected }) => kickQueuedXeroOutboxOperationsIfConnected())
      .catch((error: unknown) => {
        logger.error(
          { err: error, memberId, requestId },
          "Failed to kick the Xero outbox after approving an admin credit grant",
        );
      });
  }

  return result;
}
