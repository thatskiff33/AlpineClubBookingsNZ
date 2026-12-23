/**
 * WHICH `MemberCredit` ROWS BELONG TO A BOOKING — the one home (#3599,
 * `INV-SSOT`).
 *
 * Two questions, asked by the credit ledger itself and by the booking ledger's
 * credit sync, which must agree row for row: Σ `CREDIT_APPLIED` lines equals
 * `deriveBookingAppliedCreditCents` only while both read the same rows.
 *
 * - Credit applied TO the booking: `BOOKING_APPLIED` rows naming it in
 *   `appliedToBookingId` — negative when credit was consumed, positive for a
 *   clamp's give-back or a Xero allocation repair's offset.
 * - Credit minted FROM the booking: `CANCELLATION_REFUND` and
 *   `BOOKING_MODIFICATION_REFUND` rows naming it in `sourceBookingId`,
 *   including a cancellation's restore of applied credit.
 *
 * `ADMIN_ADJUSTMENT` names no booking and belongs to neither.
 *
 * A leaf: it imports only Prisma's types, the pure credit policy and the
 * import-free booking reference, so both `member-credit.ts` and the ledger
 * modules it calls can import it without a cycle.
 */
import type { BookingStatus, CreditType, Prisma } from "@prisma/client";

import { storedShortBookingId } from "@/lib/booking-reference";
import { calculateRestoredCreditAmount } from "@/lib/policies/member-credit";

/**
 * The credit types minted FROM a booking - the one list (#3640, `INV-SSOT`).
 * `bookingIssuedCreditWhere` below, the cash-refund evidence's account-credit
 * dispositions and the credit reconciliation's Xero count all read it, so a new
 * booking-issued type is one edit.
 */
export const BOOKING_ISSUED_CREDIT_TYPES = [
  "CANCELLATION_REFUND",
  "BOOKING_MODIFICATION_REFUND",
] as const satisfies readonly CreditType[];

/** The credit type of a row applying credit TO a booking - the one spelling. */
const BOOKING_APPLIED_CREDIT_TYPE = "BOOKING_APPLIED" satisfies CreditType;

/**
 * A cancelled booking's status: the one whose applied credit can be kept
 * (`keptAppliedCreditCents`), and whose late cash Net Collected treats as
 * credited back (`payment-net-collected.ts`).
 */
export const CANCELLED_BOOKING_STATUS = "CANCELLED" satisfies BookingStatus;

export function bookingAppliedCreditWhere(bookingId: string) {
  return { appliedToBookingId: bookingId, type: BOOKING_APPLIED_CREDIT_TYPE } satisfies Prisma.MemberCreditWhereInput;
}

export function bookingIssuedCreditWhere(bookingId: string) {
  return {
    sourceBookingId: bookingId,
    type: { in: [...BOOKING_ISSUED_CREDIT_TYPES] },
  } satisfies Prisma.MemberCreditWhereInput;
}

/**
 * The description an applied-credit row is written with (`applyCreditToBooking`'s
 * default, and the start of the credit election's) and that the Xero
 * allocation repair rewrites a row back to (`credit-note-repairs.ts`) when
 * `isBookingAppliedCreditDescription` refuses it: one builder, so the writer
 * and the repair cannot drift (#5407 items 36 and 40).
 */
export function buildBookingAppliedCreditDescription(bookingId: string): string {
  return `Applied to booking ${storedShortBookingId(bookingId)}`;
}

/** Where the credit election's note starts, after the built description. */
const ELECTION_PRICE_SOURCE_SEPARATOR = "; price source ";

/**
 * The description the credit election writes on its applied-credit row
 * (`booking-credit-election.ts`): the built description, then the price
 * source the election priced against and why (#5407 item 40).
 */
export function buildElectionAppliedCreditDescription(
  bookingId: string,
  priceSource: { source: string; reason: string },
): string {
  return `${buildBookingAppliedCreditDescription(bookingId)}${ELECTION_PRICE_SOURCE_SEPARATOR}${priceSource.source} (${priceSource.reason})`;
}

/**
 * Whether a description is an applied-credit description for this booking:
 * the built description alone, or the credit election's form with its
 * price-source note (#5407 item 40). The one definition the Xero allocation
 * repair reads, so it leaves the election's note in place and rewrites only
 * a description that is neither (another booking's, or free text).
 */
export function isBookingAppliedCreditDescription(description: string, bookingId: string): boolean {
  const built = buildBookingAppliedCreditDescription(bookingId);
  return description === built || description.startsWith(`${built}${ELECTION_PRICE_SOURCE_SEPARATOR}`);
}

/**
 * The description every cancellation's restore row is written with
 * (`restoreCreditFromBooking` in `member-credit.ts`, followed by the booking id's
 * first eight characters) - the one spelling, which the writer and every reader
 * of a pre-marker row share.
 */
export const RESTORED_CREDIT_PREFIX = "Credit restored from cancelled booking";

const CANCELLATION_REFUND_CREDIT_TYPE = "CANCELLATION_REFUND" satisfies CreditType;

/** The `MemberCredit` fields `isCancellationCreditRestoreRow` reads. */
export type CreditRestoreEvidence = {
  type: CreditType | string;
  description?: string | null;
  restoredFromBookingId: string | null;
};

/**
 * IS THIS ROW A CANCELLATION'S RESTORE OF APPLIED CREDIT? - the one test
 * (`INV-SSOT`; review of PR #3811, 3 Oct 2026).
 *
 * A restore gives back credit the member already spent on the booking; every
 * other `CANCELLATION_REFUND` converts money the booking held into credit. Since
 * 8 Jul 2026 (#1636) the restore row carries `restoredFromBookingId`, and that
 * marker decides. A restore written before then carries none and was never
 * backfilled, so it is recognised by what its writer has always written: type
 * `CANCELLATION_REFUND` and a description starting `RESTORED_CREDIT_PREFIX`.
 * Without the second half, a booking cancelled before 8 Jul reads its restored
 * credit as credit the club kept.
 *
 * Readers: `cancelledBookingKeptCreditCents` below, the booking ledger's credit
 * line shape (`booking-ledger-credit-posting.ts`), the cancellation settlement
 * breakdown (`payment-status-display.ts`), the booking-ledger census's restore
 * lookups (through `isCancellationCreditRestoreOf` below), the organiser child-refund
 * audit (`organiser-child-refund-audit.ts`), and - as a query, through
 * `cancellationCreditRestoreWhere` below - an edit review's netting of a share
 * against the restore (`edit-financial-review-account-credit.ts`), the
 * back-post's replay of a kept figure (`booking-ledger-back-post.ts`), and the
 * member-money census of unrecorded credit rows (`creditRowClass` in
 * `member-money/internal/credit-row-class.ts`, #3879), and the Xero
 * applied-credit guards (Sekreton ALP-916, `INV-PAY-019`): the allocation
 * repair's #3792 refusal (`xero-inbound/credit-note-repairs.ts`), the
 * settled-by-cancel rule (`xero-applied-credit-ledger-state.ts`, its batch
 * form through `cancellationCreditRestoresWhere`), the overpayment-slice
 * planning (`xero-cash-credit-slices.ts`) and the spent-outside-app
 * convergence (`xero-applied-credit-spent-outside-app.ts`).
 *
 * Readers that still ask the marker alone, deliberately:
 * `ACCOUNT_CREDIT_DISPOSITION_WHERE` (`stripe-cash-refund-evidence.ts`) - see
 * the stated limit there for why moving it would move money; and
 * `handBackRestoredCashCredit` (`xero-cash-credit-slices.ts`), which follows
 * the restore its caller has just written, always marked.
 */
export function isCancellationCreditRestoreRow(row: CreditRestoreEvidence): boolean {
  // Present-or-absent, not `!== null`: a row read without the column selected
  // carries undefined, which is no marker.
  if (row.restoredFromBookingId) return true;
  return (
    row.type === CANCELLATION_REFUND_CREDIT_TYPE &&
    (row.description ?? "").startsWith(RESTORED_CREDIT_PREFIX)
  );
}

/**
 * WHICH BOOKING DOES THIS RESTORE ROW RESTORE FROM? - for a row
 * `isCancellationCreditRestoreRow` accepts: the marker, or, for a restore
 * written before the marker existed, its source booking, as its writer has
 * always set it. The same rule `cancellationCreditRestoreWhere` below asks as
 * a query. Reader: the unjournaled-credit census's `skipReasonForRow`
 * (`member-money/internal/credit-posting.ts`, #3879).
 */
export function restoredBookingIdOf(row: {
  restoredFromBookingId: string | null;
  sourceBookingId: string | null;
}): string | null {
  return row.restoredFromBookingId ?? row.sourceBookingId;
}

/**
 * IS THIS ROW `bookingId`'S CANCELLATION RESTORE? - the row form of
 * `cancellationCreditRestoreWhere` below, the same rule (`INV-SSOT`): a row
 * `isCancellationCreditRestoreRow` accepts whose `restoredBookingIdOf` is the
 * booking. A marker naming another booking wins over the source, in both forms.
 * Reader: the booking-ledger census's restore lookups
 * (`booking-ledger-projection-census.ts`, `-classes.ts`).
 */
export function isCancellationCreditRestoreOf(
  row: CreditRestoreEvidence & { sourceBookingId: string | null },
  bookingId: string,
): boolean {
  return isCancellationCreditRestoreRow(row) && restoredBookingIdOf(row) === bookingId;
}

/**
 * `isCancellationCreditRestoreRow` as a query, for a list of bookings' restore
 * rows: the marker naming one of them, or - for a restore written before the
 * marker existed, so carrying none - type `CANCELLATION_REFUND`, one of them as
 * source and the restore description. Built from the same constants, and asking
 * the same as `isCancellationCreditRestoreOf` above, so the two cannot drift.
 * Map a row back to its booking with `restoredBookingIdOf`, which a row of the
 * first branch answers by its marker and a row of the second by its source, as
 * here. Reader: the settled-by-cancel rule's batch form
 * (`xero-applied-credit-ledger-state.ts`).
 */
export function cancellationCreditRestoresWhere(bookingIds: readonly string[]) {
  return {
    OR: [
      { restoredFromBookingId: { in: [...bookingIds] } },
      {
        restoredFromBookingId: null,
        sourceBookingId: { in: [...bookingIds] },
        type: CANCELLATION_REFUND_CREDIT_TYPE,
        description: { startsWith: RESTORED_CREDIT_PREFIX },
      },
    ],
  } satisfies Prisma.MemberCreditWhereInput;
}

/**
 * `cancellationCreditRestoresWhere` for ONE booking: the same query over a
 * one-item list, so there is a single definition of the rule (`INV-SSOT`).
 */
export function cancellationCreditRestoreWhere(bookingId: string) {
  return cancellationCreditRestoresWhere([bookingId]);
}

/**
 * NOT A CANCELLATION RESTORE, as a bookingless query - the negation of
 * `isCancellationCreditRestoreRow`, for a reader that groups many bookings'
 * credit rows at once (#3879, `INV-SSOT`). No marker, and not the pre-marker
 * restore: the type is not `CANCELLATION_REFUND`, or the description is null,
 * or it does not start `RESTORED_CREDIT_PREFIX`. The null branch is explicit:
 * SQL reads `NOT (description LIKE ...)` over a NULL description as unknown and
 * would drop the row. Spread beside the caller's own `type`; it sets no `type`.
 *
 * Built from the same constants as `isCancellationCreditRestoreRow`, and a table
 * test pins the two agree. Reader: the restore-disposition measurement
 * (`restore-disposition-measure.ts`) only; #3879's second PR moves
 * `ACCOUNT_CREDIT_DISPOSITION_WHERE` onto it after the owner's go-ahead.
 */
export function notCancellationCreditRestoreWhere() {
  return {
    restoredFromBookingId: null,
    OR: [
      { type: { not: CANCELLATION_REFUND_CREDIT_TYPE } },
      { description: null },
      { description: { not: { startsWith: RESTORED_CREDIT_PREFIX } } },
    ],
  } satisfies Prisma.MemberCreditWhereInput;
}

/**
 * Both questions for a page of bookings at once — what the booking-ledger
 * census reads (#3583) — so a row is fetched by whichever of its two links
 * names a booking on the page.
 */
export function bookingsCreditRowsWhere(bookingIds: readonly string[]) {
  return {
    OR: [
      { type: BOOKING_APPLIED_CREDIT_TYPE, appliedToBookingId: { in: [...bookingIds] } },
      { type: { in: [...BOOKING_ISSUED_CREDIT_TYPES] }, sourceBookingId: { in: [...bookingIds] } },
    ],
  } satisfies Prisma.MemberCreditWhereInput;
}

/** The `MemberCredit` fields `cancelledBookingKeptCreditCents` reads. */
export type BookingCreditAmountRow = {
  type: CreditType | string;
  amountCents: number;
};

/**
 * The account credit applied to a booking, net, from its loaded
 * `creditsApplied` rows: the row form of `deriveBookingAppliedCreditCents`
 * (`member-credit.ts`), the same signed net `restoreCreditFromBooking`
 * restores from. Readers: `cancelledBookingKeptCreditCents` below and the
 * payments list's row (`admin-payments-service.ts`, ALP-1001).
 */
export function bookingNetAppliedCreditCents(creditsApplied: ReadonlyArray<BookingCreditAmountRow>): number {
  return calculateRestoredCreditAmount(creditsApplied.filter((row) => row.type === BOOKING_APPLIED_CREDIT_TYPE));
}

/**
 * Owner decision on #3372 (3 Oct 2026, refining the review on PR #3811): HOW
 * MUCH OF THE ACCOUNT CREDIT APPLIED TO A CANCELLED BOOKING THE CLUB KEPT.
 *
 * Applied is the SIGNED net of the booking's `BOOKING_APPLIED` rows, computed
 * by `calculateRestoredCreditAmount` - the net `restoreCreditFromBooking`
 * restores from - so a clamp's positive give-back is netted, not double
 * counted; so is a financial review's give-back (#3791, `INV-PAY-113`), which
 * also names the booking in `sourceBookingId` and so may sit in
 * `creditsFromCancellation` too, where it is no restore and is not read again.
 * Restored is the cancellation's restore row, told apart by
 * `isCancellationCreditRestoreRow`, the same test the booking ledger uses, so a
 * restore written before the marker existed (8 Jul 2026, #1636) is still a
 * restore. The paid slice refunded AS credit is not a restore, and that money
 * is already on the payment's `refundedAmountCents`, so it is not read here.
 * What is left is the credit half of what the cancellation kept: applied less
 * restored, by `keptAppliedCreditCents` below.
 *
 * ALP-1010: a live booking's applied credit is spent on its stay, not kept, so
 * it is told the booking's status and keeps none.
 */
export function cancelledBookingKeptCreditCents(booking: {
  status: string;
  /** Rows naming the booking in `appliedToBookingId` (`creditsApplied`). */
  creditsApplied: ReadonlyArray<BookingCreditAmountRow>;
  /** Rows naming the booking in `sourceBookingId` (`creditsFromCancellation`). */
  creditsFromCancellation: ReadonlyArray<BookingCreditAmountRow & CreditRestoreEvidence>;
}): number {
  // A live booking's rows are not read: a caller may not have loaded them.
  if (!bookingCanKeepCredit(booking.status)) return 0;
  return keptAppliedCreditCents({
    bookingStatus: booking.status,
    appliedCreditCents: bookingNetAppliedCreditCents(booking.creditsApplied),
    restoredCreditCents: booking.creditsFromCancellation
      .filter(isCancellationCreditRestoreRow)
      .reduce((sum, row) => sum + row.amountCents, 0),
  });
}

/**
 * ALP-1010: THE ONE RULE for the applied account credit a cancellation did not
 * return (`INV-SSOT`): applied less restored, never below zero, and none
 * unless the booking is cancelled. Net Collected counts it (through
 * `cancelledBookingKeptCreditCents`), and the booking page's Cancellation
 * Outcome card, the Finance > Payments row and the AI-app payments answer
 * (`list_payments`) show it, each from the figures it already reads.
 *
 * "Not returned", never "kept under the policy": a policy tier keeps it, an
 * officer can keep more than the policy asks, and a booking cancelled before
 * #1547 can still hold applied credit no restore ever ran for
 * (`orphaned-applied-credit-backfill.ts`).
 */
export function keptAppliedCreditCents({
  bookingStatus,
  appliedCreditCents,
  restoredCreditCents,
}: {
  bookingStatus: string;
  appliedCreditCents: number;
  restoredCreditCents: number;
}): number {
  if (!bookingCanKeepCredit(bookingStatus)) return 0;
  return Math.max(0, appliedCreditCents - restoredCreditCents);
}

/** Only a cancelled booking can keep applied credit; a live one spends it on its stay. */
function bookingCanKeepCredit(bookingStatus: string): boolean {
  return bookingStatus === CANCELLED_BOOKING_STATUS;
}

type CreditRowLinks = { type: CreditType; appliedToBookingId: string | null; sourceBookingId: string | null };

/** The row-level form of `bookingAppliedCreditWhere`: credit applied TO `bookingId`. */
export function isCreditAppliedToBooking(credit: CreditRowLinks, bookingId: string): boolean {
  return credit.type === BOOKING_APPLIED_CREDIT_TYPE && credit.appliedToBookingId === bookingId;
}

/** The row-level form of `bookingIssuedCreditWhere`: credit minted FROM `bookingId`. */
export function isCreditIssuedFromBooking(credit: CreditRowLinks, bookingId: string): boolean {
  return (BOOKING_ISSUED_CREDIT_TYPES as readonly CreditType[]).includes(credit.type) && credit.sourceBookingId === bookingId;
}

/** The one booking a row belongs to under the two questions above, or null (an `ADMIN_ADJUSTMENT`). */
export function bookingIdOfCreditRow(credit: CreditRowLinks): string | null {
  if (credit.type === BOOKING_APPLIED_CREDIT_TYPE) return credit.appliedToBookingId;
  return (BOOKING_ISSUED_CREDIT_TYPES as readonly CreditType[]).includes(credit.type) ? credit.sourceBookingId : null;
}
