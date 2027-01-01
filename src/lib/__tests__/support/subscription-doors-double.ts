import { vi } from "vitest";

/**
 * #4519 (Ledger M7): the money journal's doors, recorded instead of posted, for
 * suites that fake Prisma. What each door writes is proved on PostgreSQL
 * (`member-money-subscriptions.realdb.test.ts`, `subscription-journal-writers.realdb.test.ts`);
 * a unit suite asserts which door its writer calls, with what, and when.
 *
 *   vi.mock("@/lib/member-money/doors", () => import("./support/subscription-doors-double"));
 */
export const TEST_JOURNAL = { testJournal: true } as const;

export const resolveSubscriptionMoneyPostingContext = vi.fn(async () => TEST_JOURNAL);
export const resolveBookingMoneyPostingContext = vi.fn(async () => TEST_JOURNAL);
export const isBookingJournalInactive = () => false;
export const lockSubscriptionCharges = vi.fn(async (_tx: unknown, _chargeIds: readonly string[]) => undefined);
export const lockSubscriptionChargesOfMembers = vi.fn(async (_tx: unknown, _memberIds: readonly string[]) => undefined);
export const postSubscriptionCharge = vi.fn(async (_tx: unknown, _journal: unknown, _input: unknown) => "posted");
export const postSubscriptionExemption = vi.fn(async (_tx: unknown, _journal: unknown, _input: unknown) => undefined);
export const postJoiningFee = vi.fn(async (_tx: unknown, _journal: unknown, _input: unknown) => true);
export const postSubscriptionManualReceipt = vi.fn(async (_tx: unknown, _journal: unknown, _input: unknown) => true);
export const postHeldSubscriptionManualReceipt = vi.fn(async (_tx: unknown, _journal: unknown, _input: unknown) => true);
export const topUpSubscriptionManualReceipt = vi.fn(async (_tx: unknown, _journal: unknown, _input: unknown) => false);
export const reverseSubscriptionXeroReceiptsOfVoid = vi.fn(async (_tx: unknown, _journal: unknown, _input: unknown) => false);
export const reverseSubscriptionManualReceipt = vi.fn(async (_tx: unknown, _journal: unknown, _input: unknown) => true);
export const postSubscriptionXeroReceipt = vi.fn(async (_tx: unknown, _journal: unknown, _input: unknown) => true);
export const reverseSubscriptionXeroReceipt = vi.fn(async (_tx: unknown, _journal: unknown, _input: unknown) => true);
export const closeSubscriptionCharge = vi.fn(async (_tx: unknown, _journal: unknown, _input: unknown) => ({ heldCents: 0 }));
export const clearCoveredVoidedCharge = vi.fn(async (_tx: unknown, _journal: unknown, _input: unknown) => 11_500);
export const restoreClearedVoidedCharge = vi.fn(async (_tx: unknown, _journal: unknown, _input: unknown) => 11_500);
/** ALP-1396: what the journal holds for each voided charge. None, unless a suite says. */
export const voidedChargeBooks = vi.fn(async (_db: unknown, _chargeIds: readonly string[]) => new Map<string, { state: "owed" | "cleared"; holdsPayment: boolean }>());
export const waiveSubscriptionCharge = vi.fn(async (_tx: unknown, _journal: unknown, _input: unknown) => 0);
/** ALP-1394: a joining fee's row lock, and its Xero payments. */
export const lockJoiningFeeCharges = vi.fn(async (_tx: unknown, _feeIds: readonly string[]) => undefined);
export const postJoiningFeeXeroReceipt = vi.fn(async (_tx: unknown, _journal: unknown, _input: unknown) => true);
export const reverseJoiningFeeXeroReceipt = vi.fn(async (_tx: unknown, _journal: unknown, _input: unknown) => true);
export const reverseJoiningFeeXeroReceiptsOfVoid = vi.fn(async (_tx: unknown, _journal: unknown, _input: unknown) => false);
