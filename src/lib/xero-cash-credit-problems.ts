/**
 * #5204 (`INV-PAY-168`): what finance has to look at on overpayment- or
 * prepayment-backed credit spent on a booking invoice. One judgement, read by
 * the finance queue (`listXeroCashCreditQueue`) and the booking repair check
 * (`addCashCreditFindings`), so the two can never disagree about a slice. It
 * reads the app's own records only and never calls Xero.
 *
 * A slice is flagged when:
 * - cents are on their way back and the return operation FAILED (the stored
 *   message, the owner's exact words for a locked or closed period), or no
 *   return is left to run them;
 * - the return removed the allocation and FAILED before it allocated again
 *   the cents the club keeps;
 * - cents are held but Xero never confirmed the allocation, and the operation
 *   that allocates them failed (a contact mismatch or a used-up document
 *   refuses with its own message), or a refresh taken since shows the
 *   document holding less than the slice needs;
 * - nothing is held or returning, yet an allocation is still recorded: Xero
 *   may still hold an allocation on credit the app has handed back.
 *
 * Retrying the failed operation is the only fix the app offers. No credit
 * note is ever raised in place of the overpayment (owner decision, 17 Nov 2026).
 */
import type { Prisma, XeroCashCreditKind } from "@prisma/client";
import { XERO_ACTIVE_OPERATION_STATUSES, XERO_RERUNNABLE_OPERATION_STATUSES } from "./xero-active-operation-statuses";
import { isXeroCashCreditRefusalCode } from "./xero-cash-credit-refusal";
import {
  XERO_OUTBOX_APPLIED_CREDIT_ALLOCATION_TYPE,
  XERO_OUTBOX_BOOKING_INVOICE_TYPE,
} from "./xero-operation-outbox-payload";
import { compareOrdinal } from "@/lib/ordinal-order";
import { XERO_OUTBOX_APPLIED_CREDIT_CASH_RETURN_TYPE } from "@/lib/xero-cash-credit-return-payload";
import { isResolvedInXero } from "./xero-operation-resolution";

export const XERO_CASH_CREDIT_PROBLEM_KINDS = [
  "RETURN_FAILED",
  "RETURN_NOT_QUEUED",
  "SPEND_FAILED",
  "DOCUMENT_SHORT",
  "ALLOCATION_LEFT_BEHIND",
] as const;

export type XeroCashCreditProblemKind = (typeof XERO_CASH_CREDIT_PROBLEM_KINDS)[number];

export interface XeroCashCreditProblem {
  kind: XeroCashCreditProblemKind;
  sliceId: string;
  bookingId: string;
  /** The `XeroCashCredit` row the slice draws on. */
  xeroCashCreditId: string;
  /** The cents the problem holds up. */
  cents: number;
  /** What finance reads: the failed operation's stored message, else the app's own words. */
  message: string;
  /** The failed operation to retry once the cause is fixed, where there is one. */
  operation: { id: string; status: string; lastErrorCode: string | null } | null;
}

export const cashSliceProblemSelect = {
  id: true,
  appliedToBookingId: true,
  xeroCashCreditId: true,
  heldCents: true,
  returningCents: true,
  xeroAllocationId: true,
  updatedAt: true,
  xeroCashCredit: { select: { kind: true, remainingCents: true, syncedAt: true } },
} as const satisfies Prisma.MemberCreditCashAllocationSelect;

export type CashSliceProblemRecord = Prisma.MemberCreditCashAllocationGetPayload<{ select: typeof cashSliceProblemSelect }>;

/** The slices that can carry a problem: anything not simply held and confirmed, or fully returned. */
export const UNSETTLED_CASH_SLICE_WHERE = {
  OR: [
    { returningCents: { gt: 0 } },
    { heldCents: { gt: 0 }, xeroAllocationId: null },
    { heldCents: 0, returningCents: 0, xeroAllocationId: { not: null } },
  ],
} as const satisfies Prisma.MemberCreditCashAllocationWhereInput;

/** The operations that spend or return a slice, all filed on the booking's payment. */
export const CASH_CREDIT_OPERATION_QUEUE_TYPES = [
  XERO_OUTBOX_APPLIED_CREDIT_CASH_RETURN_TYPE,
  XERO_OUTBOX_APPLIED_CREDIT_ALLOCATION_TYPE,
  // A card booking's invoice operation runs the allocation itself.
  XERO_OUTBOX_BOOKING_INVOICE_TYPE,
] as const;

export interface CashCreditOperationRecord {
  id: string;
  status: string;
  queueType: string | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  manuallyResolvedAt: Date | string | null;
}

/** How a sentence for finance names a document's kind; every #5204 message reads it here. */
export const XERO_CASH_CREDIT_KIND_WORD: Record<XeroCashCreditKind, string> = { OVERPAYMENT: "overpayment", PREPAYMENT: "prepayment" };

const isFailed = (operation: CashCreditOperationRecord) => operation.status === "FAILED" || operation.status === "PARTIAL";
const isActive = (operation: CashCreditOperationRecord) =>
  (XERO_ACTIVE_OPERATION_STATUSES as readonly string[]).includes(operation.status);

/**
 * The problems on one booking's slices, given the operations filed on its
 * payment (any others are ignored). Pure: both callers load the rows.
 */
export function cashCreditProblemsForBooking(
  slices: CashSliceProblemRecord[],
  paymentOperations: CashCreditOperationRecord[],
): XeroCashCreditProblem[] {
  if (slices.length === 0) return [];
  // The two callers load operations in different orders; by id, both blame the same failed one.
  const live = paymentOperations
    .filter(
      (operation) =>
        (XERO_RERUNNABLE_OPERATION_STATUSES as readonly string[]).includes(operation.status) && !isResolvedInXero(operation),
    )
    .sort((a, b) => compareOrdinal(a.id, b.id));
  const returns = live.filter((operation) => operation.queueType === XERO_OUTBOX_APPLIED_CREDIT_CASH_RETURN_TYPE);
  const failedReturn = returns.find(isFailed) ?? null;
  const spends = live.filter(
    (operation) =>
      operation.queueType === XERO_OUTBOX_APPLIED_CREDIT_ALLOCATION_TYPE || operation.queueType === XERO_OUTBOX_BOOKING_INVOICE_TYPE,
  );
  // An invoice operation fails for many reasons that are not this slice's; only its named refusal is.
  const failedSpend =
    spends.find((operation) => isFailed(operation) && isXeroCashCreditRefusalCode(operation.lastErrorCode)) ??
    spends.find((operation) => isFailed(operation) && operation.queueType === XERO_OUTBOX_APPLIED_CREDIT_ALLOCATION_TYPE) ??
    null;

  const problems: XeroCashCreditProblem[] = [];
  for (const slice of slices) {
    const kindWord = XERO_CASH_CREDIT_KIND_WORD[slice.xeroCashCredit.kind];
    const add = (kind: XeroCashCreditProblemKind, cents: number, message: string, operation: CashCreditOperationRecord | null) =>
      problems.push({
        kind,
        sliceId: slice.id,
        bookingId: slice.appliedToBookingId,
        xeroCashCreditId: slice.xeroCashCreditId,
        cents,
        message,
        operation: operation ? { id: operation.id, status: operation.status, lastErrorCode: operation.lastErrorCode } : null,
      });
    if (slice.returningCents > 0) {
      if (failedReturn) {
        add(
          "RETURN_FAILED",
          slice.returningCents,
          failedReturn.lastErrorMessage?.trim() ||
            `The return of this credit to its Xero ${kindWord} failed without a recorded reason. Retry the operation. The invoice has not been cleared.`,
          failedReturn,
        );
      } else if (!returns.some(isActive)) {
        add(
          "RETURN_NOT_QUEUED",
          slice.returningCents,
          `This credit is marked as on its way back to its Xero ${kindWord}, but no return is waiting to run. Finance needs to check the ${kindWord}'s allocations in Xero. The invoice has not been cleared.`,
          null,
        );
      }
      continue;
    }
    if (slice.heldCents > 0 && slice.xeroAllocationId === null) {
      if (failedSpend) {
        add(
          "SPEND_FAILED",
          slice.heldCents,
          failedSpend.lastErrorMessage?.trim() ||
            `Applying this ${kindWord} to the booking's invoice failed without a recorded reason. Retry the operation.`,
          failedSpend,
        );
      } else if (failedReturn) {
        // The return records its removal before it allocates the kept cents again, so one refused there leaves them like this.
        add(
          "RETURN_FAILED",
          slice.heldCents,
          failedReturn.lastErrorMessage?.trim() ||
            `Applying again the part of this ${kindWord} the club keeps failed without a recorded reason. Retry the operation. The invoice has not been cleared.`,
          failedReturn,
        );
      } else if (slice.xeroCashCredit.remainingCents < slice.heldCents && slice.xeroCashCredit.syncedAt > slice.updatedAt) {
        // Read from Xero after the slice was last written, so the shortfall is not the app's own doing.
        add(
          "DOCUMENT_SHORT",
          slice.heldCents,
          `At the last refresh this ${kindWord} held less in Xero than a booking still needs from it. It may have been used or voided in Xero; finance needs to check it before the allocation runs.`,
          null,
        );
      }
      continue;
    }
    if (slice.heldCents === 0 && slice.xeroAllocationId !== null) {
      add(
        "ALLOCATION_LEFT_BEHIND",
        0,
        `This credit is recorded as returned, but an allocation of the ${kindWord} to the booking's invoice is still recorded. Finance needs to check the ${kindWord}'s allocations in Xero.`,
        null,
      );
    }
  }
  return problems;
}

type ProblemReader = Pick<Prisma.TransactionClient, "memberCreditCashAllocation" | "booking" | "xeroSyncOperation">;

/** A booking's slices that can carry a problem, per booking, for the repair check's batch load. */
export async function loadUnsettledCashSlices(
  db: Pick<Prisma.TransactionClient, "memberCreditCashAllocation">,
  bookingIds: string[],
): Promise<Map<string, CashSliceProblemRecord[]>> {
  const byBooking = new Map<string, CashSliceProblemRecord[]>();
  if (bookingIds.length === 0) return byBooking;
  const slices = await db.memberCreditCashAllocation.findMany({
    where: { appliedToBookingId: { in: bookingIds }, ...UNSETTLED_CASH_SLICE_WHERE },
    select: cashSliceProblemSelect,
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  for (const slice of slices) {
    byBooking.set(slice.appliedToBookingId, [...(byBooking.get(slice.appliedToBookingId) ?? []), slice]);
  }
  return byBooking;
}

/** Every problem on record, for the finance queue. A handful of rows: settled slices are never read. */
export async function listXeroCashCreditProblems(db: ProblemReader): Promise<XeroCashCreditProblem[]> {
  const slices = await db.memberCreditCashAllocation.findMany({
    where: UNSETTLED_CASH_SLICE_WHERE,
    select: cashSliceProblemSelect,
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  if (slices.length === 0) return [];
  const bookingIds = [...new Set(slices.map((slice) => slice.appliedToBookingId))];
  const bookings = await db.booking.findMany({
    where: { id: { in: bookingIds } },
    select: { id: true, payment: { select: { id: true } } },
  });
  const paymentIdByBooking = new Map(bookings.flatMap((booking) => (booking.payment ? [[booking.id, booking.payment.id] as const] : [])));
  const operations = paymentIdByBooking.size === 0 ? [] : await db.xeroSyncOperation.findMany({
    where: {
      localModel: "Payment",
      localId: { in: [...paymentIdByBooking.values()] },
      queueType: { in: [...CASH_CREDIT_OPERATION_QUEUE_TYPES] },
      status: { in: [...XERO_RERUNNABLE_OPERATION_STATUSES] },
    },
    select: { id: true, localId: true, status: true, queueType: true, lastErrorCode: true, lastErrorMessage: true, manuallyResolvedAt: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  return bookingIds.flatMap((bookingId) => {
    const paymentId = paymentIdByBooking.get(bookingId);
    return cashCreditProblemsForBooking(
      slices.filter((slice) => slice.appliedToBookingId === bookingId),
      operations.filter((operation) => operation.localId === paymentId),
    );
  });
}
