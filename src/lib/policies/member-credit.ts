// test seam
import type { OwnMoneyReceiptAccount } from "@prisma/client";
import type { AdminCreditGrantAccount, OverlapNames } from "@/lib/admin-credit-grant-account";
import { isAdminCreditGrantAccount, OWN_MONEY_RECEIPT_ACCOUNT_REQUIRED_MESSAGE } from "@/lib/admin-credit-grant-account";
import { formatCents, formatSignedCents } from "@/lib/utils";

import type { ClubFormat } from "@/lib/club-format";
export const ADMIN_ADJUSTMENT_IDEMPOTENCY_CONFLICT =
  "This idempotency key was already used for a different adjustment request";

export class MemberCreditValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MemberCreditValidationError";
  }
}

export interface AdminAdjustmentRequestComparison {
  memberId: string;
  amountCents: number;
  description: string;
  requestedById: string;
  grantAccount: AdminCreditGrantAccount | null;
  /** #5204: the Xero overpayment or prepayment a conversion request turns into credit. */
  xeroCashCreditId: string | null;
  /** #5527: where a member's own money arrived, for a credit the app records as a receipt. */
  ownMoneyReceiptAccount: OwnMoneyReceiptAccount | null;
  /** #5682: the grant's request and the document a mark says finance sorted in Xero, or a deduction of the duplicate is for. */
  overlapGrantRequestId: string | null;
  overlapXeroCashCreditId: string | null;
}

/**
 * A positive grant names one of the two accounts. A deduction names none.
 * A positive request stored without one cannot be approved later by guessing.
 */
export function assertGrantAccountMatchesAmount(
  amountCents: number,
  grantAccount: AdminCreditGrantAccount | null,
): void {
  if (amountCents > 0 && !isAdminCreditGrantAccount(grantAccount)) {
    throw new MemberCreditValidationError("Choose which account this credit belongs to.");
  }
  if (amountCents < 0 && grantAccount !== null) {
    throw new MemberCreditValidationError("A deduction does not choose a Xero account.");
  }
}

/**
 * Where a positive adjustment's money comes from: a goodwill grant (a Xero
 * credit note is raised at approval); for a conversion (#5204), the Xero
 * overpayment or prepayment that already holds it (no note is ever raised);
 * or, for a member's own money (#5527), the account it arrived in (the app
 * records a receive overpayment there at approval, and no note is raised).
 * A mark that finance sorted a grant's overlap in Xero (#5682) brings no money:
 * it names the grant's request and the document, and adds no credit.
 *
 * A deduction usually names nothing. One of a duplicate names the same two
 * (`INV-PAY-187`): it takes credit converted from that document and no other.
 */
export type AdminAdjustmentSource =
  | AdminCreditGrantAccount
  | { xeroCashCreditId: string }
  | { ownMoneyReceiptAccount: OwnMoneyReceiptAccount }
  | { sortedInXero: OverlapNames }
  | { duplicateDeduction: OverlapNames }
  | null;

/** What a request stores of where its money comes from: at most one is set, and the two overlap names go together. */
export type StoredAdjustmentSource = Pick<
  AdminAdjustmentRequestComparison,
  "grantAccount" | "xeroCashCreditId" | "ownMoneyReceiptAccount" | "overlapGrantRequestId" | "overlapXeroCashCreditId"
>;

const NO_SOURCE: StoredAdjustmentSource = {
  grantAccount: null, xeroCashCreditId: null, ownMoneyReceiptAccount: null, overlapGrantRequestId: null, overlapXeroCashCreditId: null,
};

export const CONVERSION_NEEDS_POSITIVE_AMOUNT_MESSAGE = "A conversion adds credit: enter a positive amount.";
export const OVERLAP_MARK_NEEDS_POSITIVE_AMOUNT_MESSAGE = "A mark says how much was sorted in Xero: enter a positive amount.";
export const NAMED_DEDUCTION_NEEDS_NEGATIVE_AMOUNT_MESSAGE = "Deducting a duplicate takes credit off: enter a negative amount.";

/** The two names a mark and a deduction of a duplicate store alike; the amount's sign says which of them it is. */
const namingSource = (names: OverlapNames): StoredAdjustmentSource => ({ ...NO_SOURCE, overlapGrantRequestId: names.grantRequestId, overlapXeroCashCreditId: names.xeroCashCreditId });

/** The account or document a request stores, refusing a source its amount cannot have. */
export function resolveAdjustmentSource(
  amountCents: number,
  source: AdminAdjustmentSource,
): StoredAdjustmentSource {
  if (source !== null && typeof source === "object" && "sortedInXero" in source) {
    if (amountCents <= 0) throw new MemberCreditValidationError(OVERLAP_MARK_NEEDS_POSITIVE_AMOUNT_MESSAGE);
    return namingSource(source.sortedInXero);
  }
  if (source !== null && typeof source === "object" && "duplicateDeduction" in source) {
    if (amountCents >= 0) throw new MemberCreditValidationError(NAMED_DEDUCTION_NEEDS_NEGATIVE_AMOUNT_MESSAGE);
    return namingSource(source.duplicateDeduction);
  }
  if (source !== null && typeof source === "object" && "ownMoneyReceiptAccount" in source) {
    // #5527: a member's own money is recorded as a receipt into the account it arrived in.
    if (amountCents <= 0) throw new MemberCreditValidationError("A deduction does not choose where money arrived.");
    return { ...NO_SOURCE, ownMoneyReceiptAccount: source.ownMoneyReceiptAccount };
  }
  if (source !== null && typeof source === "object") {
    if (amountCents <= 0) throw new MemberCreditValidationError(CONVERSION_NEEDS_POSITIVE_AMOUNT_MESSAGE);
    return { ...NO_SOURCE, xeroCashCreditId: source.xeroCashCreditId };
  }
  assertGrantAccountMatchesAmount(amountCents, source);
  // #5527: a new "Member's own money" grant names where the money arrived; only goodwill raises a note.
  if (amountCents > 0 && source === "MEMBER_OWN_MONEY") throw new MemberCreditValidationError(OWN_MONEY_RECEIPT_ACCOUNT_REQUIRED_MESSAGE);
  return { ...NO_SOURCE, grantAccount: amountCents > 0 ? source : null };
}

export interface CreditAmountEntry {
  amountCents: number;
}

export function formatAdjustmentAmount(
  amountCents: number,
  format: ClubFormat,
): string {
  return formatSignedCents(amountCents, format);
}

export function validateAdjustmentAmount(amountCents: number): void {
  if (amountCents === 0) {
    throw new MemberCreditValidationError("Adjustment amount cannot be zero");
  }
}

export function validateNegativeAdjustmentAgainstBalance(
  amountCents: number,
  balanceCents: number,
  format: ClubFormat,
): void {
  if (amountCents < 0 && balanceCents + amountCents < 0) {
    throw new MemberCreditValidationError(
      `Cannot deduct ${formatCents(Math.abs(amountCents), format)}: only ${formatCents(balanceCents, format)} available`
    );
  }
}

export function validateCreditApplicationAmount(amountCents: number): void {
  if (amountCents <= 0) {
    throw new MemberCreditValidationError("Credit amount must be positive");
  }
}

export function validateCreditApplicationAgainstBalance(
  amountCents: number,
  balanceCents: number,
  format: ClubFormat,
): void {
  validateCreditApplicationAmount(amountCents);

  if (balanceCents < amountCents) {
    throw new MemberCreditValidationError(
      `Insufficient credit balance: ${formatCents(balanceCents, format)} available, ${formatCents(amountCents, format)} requested`
    );
  }
}

export function calculateAppliedCreditAmount(amountCents: number): number {
  validateCreditApplicationAmount(amountCents);
  return -amountCents;
}

/**
 * Credit still applied to a booking, as a positive cents amount — the correct
 * default restore total.
 *
 * This is the SIGNED net of the BOOKING_APPLIED rows (`max(0, -Σ amount)`), NOT
 * `Σ|amount|`. Before F20 (#1887) every BOOKING_APPLIED row was negative, so the
 * two were equal. The F20 clamp appends a POSITIVE BOOKING_APPLIED offset row to
 * return an over-consumed slice on a pre-payment reprice, so `Σ|amount|` now
 * over-counts by 2×excess; a default (no-override) restore keyed on the abs-sum
 * would mint credit from nothing. Netting is exact for any mix of signs and
 * identical to the old abs-sum when all rows are negative.
 */
export function calculateRestoredCreditAmount(
  appliedCredits: CreditAmountEntry[]
): number {
  const net = appliedCredits.reduce((sum, credit) => sum + credit.amountCents, 0);
  return Math.max(0, -net);
}

export function assertMatchingIdempotentAdjustmentRequest(
  request: AdminAdjustmentRequestComparison,
  expected: AdminAdjustmentRequestComparison
): void {
  if (
    request.memberId !== expected.memberId ||
    request.amountCents !== expected.amountCents ||
    request.description !== expected.description ||
    request.requestedById !== expected.requestedById ||
    request.grantAccount !== expected.grantAccount ||
    request.xeroCashCreditId !== expected.xeroCashCreditId ||
    request.ownMoneyReceiptAccount !== expected.ownMoneyReceiptAccount ||
    request.overlapGrantRequestId !== expected.overlapGrantRequestId ||
    request.overlapXeroCashCreditId !== expected.overlapXeroCashCreditId
  ) {
    throw new MemberCreditValidationError(ADMIN_ADJUSTMENT_IDEMPOTENCY_CONFLICT);
  }
}
