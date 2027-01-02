/**
 * #4992: every edit door commits its own-card refund debt before its after-commit
 * work can run. The edit services, payment allocator and recovery writer are
 * real; the inline entry throws to model a process stopping just after commit.
 * #5212: a card payment with no Stripe record owes no card debt and no card
 * refund payable; every door hands its reduction to the treasurer instead.
 * Runs only against the guarded, disposable realdb database.
 */
import { Role, type PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
// Type only: the helper loads `@/lib/prisma`, which must be built after DATABASE_URL
// points at the race database (see beforeAll).
import type { SuiteEnvironmentRoleDeclaration } from "./helpers/environment-role";
import { memberMoneyEventKeys } from "@/lib/member-money";
import { memberMoneyTestContext, MEMBER_MONEY_TEST_TAX_ANCHOR } from "./support/member-money-fixtures";
import { releaseBookingFinancialHistoryForTeardown } from "./support/booking-financial-history-teardown";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { resetStripeRaceHooks, stripeRaceHooks } from "./support/stripe-race-double";

vi.mock("@/lib/stripe", async (importOriginal) =>
  (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()),
);

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const OWNER = "race-4992-owner";
const OFFICER = "race-4992-officer";
const GUEST_MEMBER = "race-4992-guest-member";
const LODGE = "race-4992-lodge";
const SEASON = "race-4992-season";
const BOOKING = "race-4992-booking";
const PAYMENT = "race-4992-payment";
const PRIMARY = "race-4992-primary";
const ADDITIONAL = "race-4992-additional";
const STAYING = "race-4992-staying";
const LEAVING = "race-4992-leaving";
const PROMO = "race-4992-promo";
const LATE_INTENT = "pi_race_5290_late_capture";
const TODAY = new Date("2026-07-01T00:00:00.000Z");
const N1 = new Date("2026-09-01T00:00:00.000Z");
const N2 = new Date("2026-09-02T00:00:00.000Z");
const END = new Date("2026-09-03T00:00:00.000Z");
const CRASH = new Error("#4992 simulated stop before inline refund");
const JOURNAL = memberMoneyTestContext();

let prisma: PrismaClient;
let dates: typeof import("@/lib/booking-date-modification-service");
let batches: typeof import("@/lib/booking-batch-modification-service");
let removal: typeof import("@/lib/booking-guest-removal-service");
let acceptance: typeof import("@/lib/booking-guest-acceptance-reprice");
let keys: typeof import("@/lib/payment-recovery-keys");
let handBackKeys: typeof import("@/lib/manual-refund-task-settlement-rules");
let confirmation: typeof import("@/lib/booking-ledger-confirmation-sync");
let clubTime: typeof import("@/lib/club-time");
let money: typeof import("@/lib/member-money");
let resolution: typeof import("@/lib/manual-refund-task-resolution");
let ledgerRows: typeof import("@/lib/payment-transactions");
let application: typeof import("@/lib/member-money/internal/application-read");
let applicationState: typeof import("@/lib/member-money/internal/application-state");
let restoreInline: (() => void) | undefined;
// ALP-879: off for a case that proves an edit's whole outcome, after-commit work included; on again before each case.
let crashInline = true;
let role: SuiteEnvironmentRoleDeclaration | undefined;

async function clean(): Promise<void> {
  const modifications = await prisma.bookingModification.findMany({ where: { bookingId: BOOKING }, select: { id: true } });
  await prisma.xeroSyncOperation.deleteMany({ where: { localId: { in: [BOOKING, PAYMENT, ...modifications.map((row) => row.id)] } } });
  await prisma.xeroObjectLink.deleteMany({ where: { localId: { in: [BOOKING, PAYMENT, ...modifications.map((row) => row.id)] } } });
  await prisma.auditLog.deleteMany({ where: { OR: [{ targetId: BOOKING }, { memberId: { in: [OWNER, OFFICER, GUEST_MEMBER] } }, { actorMemberId: { in: [OWNER, OFFICER, GUEST_MEMBER] } }] } });
  await releaseBookingFinancialHistoryForTeardown(prisma, [BOOKING]);
  await prisma.paymentRecoveryOperation.deleteMany({ where: { bookingId: BOOKING } });
  await prisma.manualRefundTask.deleteMany({ where: { bookingId: BOOKING } });
  await prisma.bookingEvent.deleteMany({ where: { bookingId: BOOKING } });
  await prisma.hostingCoverageReevaluation.deleteMany({ where: { memberId: { in: [OWNER, GUEST_MEMBER] } } });
  await prisma.hostingCoverageIncident.deleteMany({ where: { bookingId: BOOKING } });
  await prisma.memberCredit.deleteMany({ where: { memberId: OWNER } });
  await prisma.bookingModification.deleteMany({ where: { bookingId: BOOKING } });
  await prisma.paymentRefund.deleteMany({ where: { paymentId: PAYMENT } });
  await prisma.paymentTransaction.deleteMany({ where: { paymentId: PAYMENT } });
  await prisma.payment.deleteMany({ where: { bookingId: BOOKING } });
  await prisma.bookingGuestNightAdjustment.deleteMany({ where: { bookingId: BOOKING } });
  await prisma.promoRedemptionGuestTarget.deleteMany({ where: { bookingId: BOOKING } });
  await prisma.promoRedemptionAllocation.deleteMany({ where: { bookingId: BOOKING } });
  await prisma.promoRedemption.deleteMany({ where: { bookingId: BOOKING } });
  await prisma.bookingGuest.deleteMany({ where: { bookingId: BOOKING } });
  await prisma.booking.deleteMany({ where: { id: BOOKING } });
  await prisma.promoCode.deleteMany({ where: { id: PROMO } });
}

/**
 * $200 paid by two captured slices; either guest's two nights cost $100.
 * `NO_STRIPE_RECORD` (#5212) is a succeeded card payment with no intent and no
 * captured transaction: nothing Stripe could refund. `intentlessCapture` gives
 * it one captured ledger row that names no intent either. `journaled` posts the
 * booking's charge to the member-money journal as its settle would, so an edit's
 * card refund payable (R05) posts too.
 */
async function seed(shape: "STRIPE" | "INTERNET_BANKING" | "NO_STRIPE_RECORD" | "UNPAID" = "STRIPE", { journaled = false, intentlessCapture = false, unpaidAsk = false } = {}): Promise<void> {
  const source = shape === "NO_STRIPE_RECORD" ? "STRIPE" : shape;
  await prisma.booking.create({ data: {
    id: BOOKING, memberId: OWNER, lodgeId: LODGE, checkIn: N1, checkOut: END,
    status: shape === "UNPAID" ? "CONFIRMED" : "PAID", totalPriceCents: 20_000, finalPriceCents: 20_000, hasNonMembers: true,
  } });
  for (const id of [STAYING, LEAVING]) {
    await prisma.bookingGuest.create({ data: {
      id, bookingId: BOOKING, firstName: id === STAYING ? "Staying" : "Leaving", lastName: "Proof",
      ageTier: "ADULT", isMember: false, stayStart: N1, stayEnd: END, priceCents: 10_000,
      nights: { create: [N1, N2].map((stayDate) => ({ stayDate, priceCents: 5_000, priceSource: "SOLD" })) },
    } });
  }
  if (source === "UNPAID") return;
  await prisma.payment.create({ data: {
    id: PAYMENT, bookingId: BOOKING, amountCents: 20_000, source, status: "SUCCEEDED",
    ...(shape === "STRIPE" ? { stripePaymentIntentId: "pi_race_4992_primary" } : {}),
  } });
  if (shape === "STRIPE") {
    for (const [id, kind, cents, intent, capturedAt] of [
      [PRIMARY, "PRIMARY", 14_000, "pi_race_4992_primary", "2026-06-01T00:00:00.000Z"],
      [ADDITIONAL, "ADDITIONAL", 6_000, "pi_race_4992_additional", "2026-06-02T00:00:00.000Z"],
    ] as const) {
      await prisma.paymentTransaction.create({ data: {
        id, paymentId: PAYMENT, kind, source: "STRIPE", amountCents: cents, status: "SUCCEEDED",
        stripePaymentIntentId: intent, createdAt: new Date(capturedAt),
      } });
    }
  }
  if (intentlessCapture) {
    await prisma.paymentTransaction.create({ data: {
      id: PRIMARY, paymentId: PAYMENT, kind: "PRIMARY", source: "STRIPE", amountCents: 20_000, status: "SUCCEEDED",
      createdAt: new Date("2026-06-01T00:00:00.000Z"),
    } });
  }
  if (unpaidAsk) {
    // #5290 review: a $30 increase asked for by card and not yet paid: its own intent, captured nothing.
    await prisma.paymentTransaction.create({ data: {
      id: ADDITIONAL, paymentId: PAYMENT, kind: "ADDITIONAL", source: "STRIPE", amountCents: 3_000, status: "PENDING",
      stripePaymentIntentId: "pi_race_5290_ask", createdAt: new Date("2026-06-02T00:00:00.000Z"),
    } });
    await prisma.payment.update({ where: { id: PAYMENT }, data: { additionalPaymentIntentId: "pi_race_5290_ask", additionalAmountCents: 3_000, additionalPaymentStatus: "PENDING" } });
  }
  if (journaled) {
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
      await confirmation.postStoredBookingConfirmationLedgerLines(tx, BOOKING, JOURNAL);
    }, { timeout: 20_000 });
  }
}

/**
 * #5212: THE JOURNAL AND THE DEBTS AGREE. What the journal holds as refund
 * payable on the booking is never more than the debts that will pay it (card
 * refund debts not yet made, and open treasurer hand-backs), and each edit's
 * card refund payable has that edit's card refund debt behind it, for the same
 * amount. Returns the edits' card refund payables.
 */
async function expectJournalAndDebtsAgree(): Promise<Array<{ modificationId: string; faceCents: number }>> {
  const payableLines = await prisma.memberMoneyLine.findMany({
    where: { bookingId: BOOKING, account: "REFUND_PAYABLE" }, select: { side: true, amountCents: true },
  });
  const payableCents = payableLines.reduce((sum, line) => sum + (line.side === "CREDIT" ? line.amountCents : -line.amountCents), 0);
  const cardDebts = await prisma.paymentRecoveryOperation.findMany({
    where: { bookingId: BOOKING, type: "REFUND_BOOKING_MODIFICATION", status: { not: "SUCCEEDED" } }, select: { idempotencyKey: true, amountCents: true },
  });
  const handBacks = await prisma.manualRefundTask.aggregate({ where: { bookingId: BOOKING, status: "OPEN" }, _sum: { amountCents: true } });
  const owedCents = cardDebts.reduce((sum, row) => sum + (row.amountCents ?? 0), 0) + (handBacks._sum.amountCents ?? 0);
  expect(payableCents).toBeLessThanOrEqual(owedCents);

  const cardPayables: Array<{ modificationId: string; faceCents: number }> = [];
  for (const modification of await prisma.bookingModification.findMany({ where: { bookingId: BOOKING }, select: { id: true } })) {
    const obligation = await prisma.memberMoneyObligation.findUnique({
      where: { obligationKey: memberMoneyEventKeys.refundObligation("modification", modification.id) }, select: { faceCents: true },
    });
    if (!obligation) continue;
    cardPayables.push({ modificationId: modification.id, faceCents: obligation.faceCents });
    expect(cardDebts).toContainEqual({
      idempotencyKey: keys.buildBookingModificationRefundRecoveryIdempotencyKey(modification.id), amountCents: obligation.faceCents,
    });
  }
  return cardPayables;
}

/** #5212: the reduction went to the treasurer's queue as one bank-transfer task, with no card debt and no card refund payable. */
async function handedBackWithNoCardDebt(cents = 10_000): Promise<void> {
  const modification = await prisma.bookingModification.findFirstOrThrow({ where: { bookingId: BOOKING } });
  expect(await prisma.paymentRecoveryOperation.count({ where: { bookingId: BOOKING, type: "REFUND_BOOKING_MODIFICATION" } })).toBe(0);
  const tasks = await prisma.manualRefundTask.findMany({ where: { bookingId: BOOKING } });
  expect(tasks).toHaveLength(1);
  expect(tasks[0]).toMatchObject({
    status: "OPEN", paymentId: PAYMENT, amountCents: cents, raisedAmountCents: cents,
    occurrenceKey: handBackKeys.editRefundHandBackOccurrenceKey(modification.id),
  });
  expect(tasks[0]!.reason).toContain("card payment with no Stripe record");
  expect(await expectJournalAndDebtsAgree()).toEqual([]);
}

/** The accepted guest is now a member on the booking's existing code, so the re-price lowers the settled $200 price to nothing. */
async function acceptLeavingGuest() {
  await prisma.bookingGuest.update({ where: { id: LEAVING }, data: { memberId: GUEST_MEMBER, isMember: true, consentStatus: "CONFIRMED" } });
  await prisma.promoCode.create({ data: { id: PROMO, code: "RACE4992", type: "FIXED_AMOUNT", valueCents: 10_000 } });
  await prisma.promoRedemption.create({ data: { promoCodeId: PROMO, bookingId: BOOKING, memberId: OWNER, discountCents: 0, guestTargets: { create: { bookingId: BOOKING, bookingGuestId: LEAVING } } } });
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    const { acquireLodgeCapacityLock } = await import("@/lib/capacity");
    await acquireLodgeCapacityLock(tx, LODGE);
    return acceptance.repriceBookingAfterGuestAcceptance(tx, {
      bookingId: BOOKING, acceptedGuestId: LEAVING, actorMemberId: GUEST_MEMBER,
      todayAtClub: clubTime.requireCalendarDate("2026-07-01"), format: CLUB_FORMAT_TEST, journal: JOURNAL,
    });
  }, { timeout: 20_000 });
}

async function debt(prefix: string, cents = 10_000) {
  const modification = await prisma.bookingModification.findFirstOrThrow({ where: { bookingId: BOOKING } });
  const rows = await prisma.paymentRecoveryOperation.findMany({ where: { bookingId: BOOKING, type: "REFUND_BOOKING_MODIFICATION" } });
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    status: "PENDING", paymentId: PAYMENT, amountCents: cents,
    idempotencyKey: keys.buildBookingModificationRefundRecoveryIdempotencyKey(modification.id),
    stripeKeyPrefix: `${prefix}_${BOOKING}_${modification.id}`,
    allocationPlan: [
      { paymentTransactionId: ADDITIONAL, amountCents: 6_000 },
      { paymentTransactionId: PRIMARY, amountCents: cents - 6_000 },
    ],
  });
  expect(await prisma.paymentRefund.count({ where: { paymentId: PAYMENT } })).toBe(0);
  return rows[0]!;
}

/** #4516: the booking's R01 in the journal, so an edit on it posts its refund debt there too. */
async function postR01(): Promise<void> {
  const charge = money.memberMoneyEventKeys.bookingCharge(BOOKING);
  const booking = { bookingId: BOOKING, lodgeId: LODGE };
  await prisma.$transaction((tx) => money.postMemberMoneyEvent(tx, JOURNAL, {
    kind: "CHARGE", eventKey: charge, origin: "APP", source: { kind: "BOOKING", id: BOOKING, version: "1" }, reason: "Synthetic R01",
    obligations: [{ key: charge, kind: "CHARGE", debtor: { kind: "MEMBER", memberId: OWNER }, faceCents: 20_000, evidence: {} }],
    legs: [
      { type: "amount", account: "MEMBER_RECEIVABLE", side: "DEBIT", amountCents: 20_000, booking, debtor: { kind: "MEMBER", memberId: OWNER }, obligationKey: charge, evidence: {} },
      { type: "revenue", account: "BOOKING_REVENUE", side: "CREDIT", grossCents: 20_000, booking, chargeIdentity: `booking:${BOOKING}:test`, taxAnchorDate: MEMBER_MONEY_TEST_TAX_ANCHOR, evidence: {} },
    ] }));
}

/** The refund debts (R05) the journal holds for one scope and id: each batch's face. */
function refundDebts(scope: "hand-back" | "modification", id: string) {
  return prisma.memberMoneyObligation.findMany({
    where: { obligationKey: { startsWith: money.memberMoneyEventKeys.refundObligation(scope, id) } },
    select: { obligationKey: true, faceCents: true },
  });
}

function batchArgs() {
  return {
    bookingId: BOOKING, actor: { id: OFFICER, role: Role.ADMIN },
    input: { removeGuestIds: [LEAVING], settlementMethod: "card" as const },
    ipAddress: "127.0.0.1", todayAtClub: clubTime.requireCalendarDate("2026-07-01"), format: CLUB_FORMAT_TEST,
  };
}

function remove(settlementMethod?: "card" | "credit", consentAuthority?: {
  kind: "CONSENT_DECLINE" | "CONSENT_EXPIRY"; guestId: string; targetMemberId: string;
}, actorMemberId = OFFICER) {
  return prisma.$transaction((tx) => removal.removeBookingGuestInTransaction({
    tx, bookingId: BOOKING, guestId: LEAVING, actorMemberId, actorRole: actorMemberId === OFFICER ? "ADMIN" : "USER",
    today: TODAY, format: CLUB_FORMAT_TEST, journal: JOURNAL, settlementMethod, consentAuthority,
    yearEndMonth: 3,
  }), { maxWait: 10_000, timeout: 20_000 });
}

/** #5290: the treasurer marks the booking's one open refund task (or its one of `kind`) paid back by bank transfer, through the real door. */
async function markPaidBack(review?: { note: string; confirmedAmountCents: number }, kind?: "EDIT_FINANCIAL_REVIEW"): Promise<string> {
  const task = await prisma.manualRefundTask.findFirstOrThrow({ where: { bookingId: BOOKING, status: "OPEN", kind } });
  await resolution.resolveManualRefundTask({ taskId: task.id, resolution: "completed", note: review?.note ?? null, actingMemberId: OFFICER,
    confirmedAmountCents: review?.confirmedAmountCents ?? null, direction: "REFUND_TO_MEMBER", handedBackInCash: false, recordedNightPrices: null }, CLUB_FORMAT_TEST);
  return task.id;
}

/** #5290, #5661: an edit parked for a financial review of $100, naming the payment it was raised against, or none. */
async function raiseEditReview(paymentId: string | null): Promise<void> {
  const modification = await prisma.bookingModification.create({ data: {
    bookingId: BOOKING, memberId: OWNER, modificationType: "DATE_CHANGE", previousData: {}, newData: {}, priceDiffCents: -10_000,
  } });
  await prisma.manualRefundTask.create({ data: {
    bookingId: BOOKING, paymentId, kind: "EDIT_FINANCIAL_REVIEW", status: "OPEN",
    amountCents: 10_000, raisedAmountCents: 10_000, occurrenceKey: "race-5290-review", reason: "race-5290 review",
    reviewContext: {
      version: 1,
      occurrence: {
        bookingId: BOOKING, bookingGuestId: LEAVING, cause: "NO_STORED_NIGHT_PRICES",
        surrenderedNightDates: ["2026-09-02"], addedNightDates: [], storedEvidence: { guestTotalCents: null, nightPrices: [] },
      },
      guestMemberId: OWNER, bookingCheckIn: "2026-09-01", bookingCheckOut: "2026-09-03", bookingModificationId: modification.id,
    },
  } });
}

/** #5661: `run` under the lodge's cancellation policy with these percentages; the fixture's 100% is put back after. */
async function withCancellationPolicy(percentages: { refundPercentage?: number; creditRefundPercentage?: number }, run: () => Promise<void>): Promise<void> {
  const where = { lodgeId: LODGE };
  await prisma.cancellationPolicy.updateMany({ where, data: percentages });
  try {
    await run();
  } finally {
    await prisma.cancellationPolicy.updateMany({ where, data: { refundPercentage: 100, creditRefundPercentage: 100 } });
  }
}

/** #5290 review (N4), #5661: the booking cancelled by an officer through the real paid cancel, refunded to card or as account credit. */
async function cancel(method: "card" | "credit" = "card"): Promise<void> {
  const { cancelBooking } = await import("@/lib/booking-cancel");
  expect(await cancelBooking(BOOKING, OFFICER, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, method)).toMatchObject({ status: 200 });
}

/**
 * #5290: the refund paid back by hand shows once everywhere: the task is closed, the payment's refunded total holds
 * it (and a later recount from its ledger rows keeps it), and the booking ledger has one bank refund line for it.
 */
async function paidBackOnce(taskId: string, cents = 10_000): Promise<void> {
  expect(await prisma.manualRefundTask.findUniqueOrThrow({ where: { id: taskId } })).toMatchObject({ status: "COMPLETED" });
  expect((await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT } })).refundedAmountCents).toBe(cents);
  await ledgerRows.reconcilePaymentAggregates({ paymentId: PAYMENT });
  expect((await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT } })).refundedAmountCents).toBe(cents);
  expect(await prisma.bookingLedgerLine.findMany({ where: { bookingId: BOOKING, kind: "BANK_REFUND" }, select: { amountCents: true } }))
    .toEqual([{ amountCents: -cents }]);
  expect(await prisma.paymentRecoveryOperation.count({ where: { bookingId: BOOKING, type: "REFUND_BOOKING_MODIFICATION" } })).toBe(0);
}

/** #5290: in the journal, the hand-back's refund payable is paid in full from the card receipt, booked to Stripe clearing. */
async function journalCleared(taskId: string, cents = 10_000, clearingReceipts: readonly number[] = [20_000]): Promise<void> {
  const signed = (lines: Array<{ side: string; amountCents: number }>) => lines.reduce((sum, line) => sum + (line.side === "DEBIT" ? line.amountCents : -line.amountCents), 0);
  expect(signed(await prisma.memberMoneyLine.findMany({ where: { bookingId: BOOKING, account: "REFUND_PAYABLE" }, select: { side: true, amountCents: true } }))).toBe(0);
  const state = await prisma.$transaction((tx) => application.readMemberMoneyApplicationState(tx, BOOKING));
  const r05 = money.memberMoneyEventKeys.refundObligation("hand-back", taskId);
  expect(applicationState.memberMoneyApplicationTotals(state).families.get(r05)).toMatchObject({ funded: cents, paid: cents });
  expect(applicationState.memberMoneyConservationProblems(state)).toEqual([]);
  expect(await prisma.$transaction((tx) => money.readBookingReceiptCensus(tx, PAYMENT))).toEqual([]);
  // The owner decision (22 Nov 2026): card money Stripe has no record of is a receipt in Stripe clearing, to be matched.
  expect(await prisma.paymentTransaction.count({ where: { paymentId: PAYMENT, source: "STRIPE", stripePaymentIntentId: null, status: { in: ["SUCCEEDED", "PARTIALLY_REFUNDED", "REFUNDED"] } } })).toBe(1);
  const receipts = await prisma.memberMoneyLine.findMany({ where: { bookingId: BOOKING, account: "STRIPE_CLEARING", side: "DEBIT" }, select: { amountCents: true } });
  expect(receipts.map((line) => line.amountCents).sort((a, b) => a - b)).toEqual([...clearingReceipts].sort((a, b) => a - b));
}

/** PR #5650 review: a card top-up captured through Stripe with its own intent, by the real capture writer and its receipt. */
async function captureLateCard(cents: number): Promise<void> {
  await prisma.paymentTransaction.create({ data: {
    id: ADDITIONAL, paymentId: PAYMENT, kind: "ADDITIONAL", source: "STRIPE", amountCents: cents, status: "PENDING", stripePaymentIntentId: LATE_INTENT,
  } });
  await ledgerRows.markPaymentIntentTransactionSucceeded({ paymentIntentId: LATE_INTENT, amountCents: cents, journal: JOURNAL });
}

/** The payment's total taken and refunded. */
async function paymentTotals(): Promise<{ amountCents: number; refundedAmountCents: number }> {
  return prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT }, select: { amountCents: true, refundedAmountCents: true } });
}

(RUN ? describe : describe.skip)("#4992 edit refund debt survives the post-commit crash window — real PostgreSQL", { timeout: 60_000 }, () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "#4992 edit refund proofs");
    process.env.DATABASE_URL = RACE_DB_URL;
    const { declareEnvironmentRoleForSuite } = await import("./helpers/environment-role");
    role = declareEnvironmentRoleForSuite("non-production");
    ({ prisma } = await import("@/lib/prisma"));
    const settlement = await import("@/lib/booking-modification-settlement");
    const original = settlement.executeBookingModificationRefund;
    const spy = vi.spyOn(settlement, "executeBookingModificationRefund").mockImplementation((input) => {
      if (crashInline && input.bookingId === BOOKING) throw CRASH;
      return original(input);
    });
    restoreInline = () => spy.mockRestore();
    dates = await import("@/lib/booking-date-modification-service");
    batches = await import("@/lib/booking-batch-modification-service");
    removal = await import("@/lib/booking-guest-removal-service");
    acceptance = await import("@/lib/booking-guest-acceptance-reprice");
    keys = await import("@/lib/payment-recovery-keys");
    handBackKeys = await import("@/lib/manual-refund-task-settlement-rules");
    confirmation = await import("@/lib/booking-ledger-confirmation-sync");
    clubTime = await import("@/lib/club-time");
    money = await import("@/lib/member-money");
    resolution = await import("@/lib/manual-refund-task-resolution");
    ledgerRows = await import("@/lib/payment-transactions");
    application = await import("@/lib/member-money/internal/application-read");
    applicationState = await import("@/lib/member-money/internal/application-state");
    await clean();
    for (const [id, memberRole] of [[OWNER, Role.USER], [OFFICER, Role.ADMIN], [GUEST_MEMBER, Role.USER]] as const) {
      await prisma.member.upsert({ where: { id }, create: {
        id, email: `${id}@example.invalid`, passwordHash: "not-a-password", firstName: "Refund", lastName: "Proof",
        ageTier: "ADULT", role: memberRole, canLogin: true,
      }, update: {} });
    }
    await prisma.memberAccessRole.upsert({ where: { memberId_role: { memberId: OFFICER, role: "ADMIN" } }, create: { memberId: OFFICER, role: "ADMIN" }, update: {} });
    await prisma.lodge.upsert({ where: { id: LODGE }, create: { id: LODGE, name: "Refund crash proof", slug: "race-4992" }, update: {} });
    await prisma.lodgeSettings.upsert({ where: { id: LODGE }, create: { id: LODGE, lodgeId: LODGE, capacity: 20 }, update: {} });
    await prisma.cancellationPolicy.deleteMany({ where: { lodgeId: LODGE } });
    await prisma.cancellationPolicy.create({ data: { lodgeId: LODGE, daysBeforeStay: 0, refundPercentage: 100, creditRefundPercentage: 100 } });
    await prisma.membershipTypeSeasonRate.deleteMany({ where: { seasonId: SEASON } });
    await prisma.season.deleteMany({ where: { id: SEASON } });
    const nonMember = await prisma.membershipType.findUniqueOrThrow({ where: { key: "NON_MEMBER" } });
    await prisma.season.create({ data: {
      id: SEASON, lodgeId: LODGE, name: "Refund crash proof", type: "WINTER", startDate: N1, endDate: END, active: true,
      membershipTypeRates: { create: [{ membershipTypeId: nonMember.id, ageTier: "ADULT", pricePerNightCents: 5_000 }, { membershipTypeId: nonMember.id, ageTier: null, pricePerNightCents: 5_000 }] },
    } });
  }, 120_000);

  beforeEach(async () => {
    resetStripeRaceHooks();
    crashInline = true;
    await clean();
  });

  afterAll(async () => {
    try {
      if (!prisma) return;
      await clean();
      await prisma.membershipTypeSeasonRate.deleteMany({ where: { seasonId: SEASON } });
      await prisma.season.deleteMany({ where: { id: SEASON } });
      await prisma.cancellationPolicy.deleteMany({ where: { lodgeId: LODGE } });
      await prisma.lodgeSettings.deleteMany({ where: { id: LODGE } });
      await prisma.lodge.deleteMany({ where: { id: LODGE } });
      await prisma.memberAccessRole.deleteMany({ where: { memberId: OFFICER } });
      await prisma.member.deleteMany({ where: { id: { in: [OWNER, OFFICER, GUEST_MEMBER] } } });
    } finally {
      resetStripeRaceHooks();
      restoreInline?.();
      role?.restore();
    }
  });

  it("date change commits its frozen debt before the inline refund entry", async () => {
    await seed();
    await expect(dates.modifyBookingDates({
      bookingId: BOOKING, actor: { id: OFFICER, role: Role.ADMIN },
      input: { checkIn: "2026-09-01", checkOut: "2026-09-02", settlementMethod: "card" }, ipAddress: "127.0.0.1",
    })).rejects.toBe(CRASH);
    expect((await prisma.booking.findUniqueOrThrow({ where: { id: BOOKING } })).finalPriceCents).toBe(10_000);
    await debt("mod_dates_refund");
  });

  it("the runner replays the crashed edit's frozen plan once, under the inline attempt's keys and reason", async () => {
    await seed();
    await expect(dates.modifyBookingDates({
      bookingId: BOOKING, actor: { id: OFFICER, role: Role.ADMIN },
      input: { checkIn: "2026-09-01", checkOut: "2026-09-02", settlementMethod: "card" }, ipAddress: "127.0.0.1",
    })).rejects.toBe(CRASH);
    const row = await debt("mod_dates_refund");
    const sent: Array<{ key: string | undefined; intent: string; cents: number; reason: string | undefined }> = [];
    stripeRaceHooks.refund = async (args) => {
      sent.push({ key: args.idempotencyKey, intent: args.paymentIntentId, cents: args.amountCents, reason: args.metadata?.reason });
      return {
        id: `re_race_4992_${sent.length}`, object: "refund", amount: args.amountCents, currency: "nzd", status: "succeeded",
        created: Math.floor(TODAY.getTime() / 1000), charge: `ch_race_4992_${sent.length}`, payment_intent: args.paymentIntentId,
        metadata: args.metadata ?? {},
      };
    };
    const { processPaymentRecoveryOperations } = await import("@/lib/payment-recovery");
    await processPaymentRecoveryOperations({ limit: 50 });
    const reason = keys.bookingModificationRefundReasonForKeyPrefix(row.stripeKeyPrefix);
    expect(reason).toBe("date_change_price_decrease");
    expect(sent).toEqual([
      { key: keys.refundSliceStripeIdempotencyKey(row.stripeKeyPrefix!, { paymentTransactionId: ADDITIONAL, amountCents: 6_000 }), intent: "pi_race_4992_additional", cents: 6_000, reason },
      { key: keys.refundSliceStripeIdempotencyKey(row.stripeKeyPrefix!, { paymentTransactionId: PRIMARY, amountCents: 4_000 }), intent: "pi_race_4992_primary", cents: 4_000, reason },
    ]);
    expect(await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ status: "SUCCEEDED" });

    await processPaymentRecoveryOperations({ limit: 50 });
    expect(sent).toHaveLength(2);
  });

  it("standalone batch commits its frozen debt before the inline refund entry", async () => {
    await seed();
    await expect(batches.modifyBookingBatch(batchArgs())).rejects.toBe(CRASH);
    expect(await prisma.bookingGuest.count({ where: { id: LEAVING } })).toBe(0);
    await debt("mod_batch_refund");
  });

  it("caller-transaction batch commits the debt without running deferred post-commit work", async () => {
    await seed();
    const preTransaction = await batches.prepareBatchModificationForCallerTransaction({ audience: "admin" });
    const result = await prisma.$transaction((tx) => batches.modifyBookingBatch({ ...batchArgs(), tx, preTransaction }), { timeout: 20_000 });
    expect(result.deferredPostCommit).toBeTypeOf("function");
    await debt("mod_batch_refund");
  });

  it("guest removal through the route's service commits its frozen debt before any after-commit work", async () => {
    await seed();
    const result = await remove("card");
    expect(result.pendingRefundAmountCents).toBe(10_000);
    expect(await prisma.bookingGuest.count({ where: { id: LEAVING } })).toBe(0);
    await debt("guest_remove_refund");
  });

  it("guest acceptance re-price commits its frozen debt in the consent transaction", async () => {
    await seed();
    const result = await acceptLeavingGuest();
    expect(result).toMatchObject({ repriced: true, pendingRefundAmountCents: 20_000 });
    await debt("guest_accept_refund", 20_000);
  });

  it("a card refund payable in the journal has the edit's card debt behind it, for the same amount (#5212)", async () => {
    await seed("STRIPE", { journaled: true });
    await expect(dates.modifyBookingDates({
      bookingId: BOOKING, actor: { id: OFFICER, role: Role.ADMIN },
      input: { checkIn: "2026-09-01", checkOut: "2026-09-02", settlementMethod: "card" }, ipAddress: "127.0.0.1",
    })).rejects.toBe(CRASH);
    const row = await debt("mod_dates_refund");
    expect(await expectJournalAndDebtsAgree()).toEqual([{ modificationId: row.idempotencyKey.replace(keys.BOOKING_MODIFICATION_REFUND_RECOVERY_PREFIX, ""), faceCents: 10_000 }]);
    expect(await prisma.manualRefundTask.count({ where: { bookingId: BOOKING } })).toBe(0);
  });

  describe("a card payment with no Stripe record is paid back by hand, with no card refund payable (#5212)", () => {
    beforeEach(() => seed("NO_STRIPE_RECORD", { journaled: true }));

    it("date change", async () => {
      await expect(dates.modifyBookingDates({
        bookingId: BOOKING, actor: { id: OFFICER, role: Role.ADMIN },
        input: { checkIn: "2026-09-01", checkOut: "2026-09-02", settlementMethod: "card" }, ipAddress: "127.0.0.1",
      })).rejects.toBe(CRASH);
      expect((await prisma.booking.findUniqueOrThrow({ where: { id: BOOKING } })).finalPriceCents).toBe(10_000);
      await handedBackWithNoCardDebt();
    });

    it("batch edit", async () => {
      await expect(batches.modifyBookingBatch(batchArgs())).rejects.toBe(CRASH);
      expect(await prisma.bookingGuest.count({ where: { id: LEAVING } })).toBe(0);
      await handedBackWithNoCardDebt();
    });

    it("guest removal", async () => {
      const result = await remove("card");
      expect(result).toMatchObject({ pendingRefundAmountCents: 0, refundAmountCents: 10_000, hasSucceededPayment: false });
      await handedBackWithNoCardDebt();
    });

    it("guest acceptance re-price", async () => {
      const result = await acceptLeavingGuest();
      expect(result).toMatchObject({ repriced: true, pendingRefundAmountCents: 0, refundAmountCents: 20_000, bankTransferRefundPayee: "member" });
      await handedBackWithNoCardDebt(20_000);
    });

    it("a captured ledger row that names no intent is still no card to refund", async () => {
      await clean();
      await seed("NO_STRIPE_RECORD", { journaled: true, intentlessCapture: true });
      const result = await remove("card");
      expect(result).toMatchObject({ pendingRefundAmountCents: 0, refundAmountCents: 10_000, hasSucceededPayment: false });
      await handedBackWithNoCardDebt();
    });

    it("account credit is still the member's to choose, and owes nothing by hand or by card", async () => {
      await clean();
      await seed("NO_STRIPE_RECORD", { journaled: true, intentlessCapture: true });
      const result = await remove("credit");
      expect(result).toMatchObject({ pendingRefundAmountCents: 0, accountCreditAmountCents: 10_000 });
      expect(await prisma.manualRefundTask.count({ where: { bookingId: BOOKING } })).toBe(0);
      expect(await prisma.paymentRecoveryOperation.count({ where: { bookingId: BOOKING, type: "REFUND_BOOKING_MODIFICATION" } })).toBe(0);
      expect(await expectJournalAndDebtsAgree()).toEqual([]);
    });
  });

  it.each([true, false].flatMap((journaled) => [
    { journaled, percentage: 100, credit: 20_000 },
    { journaled, percentage: 75, credit: 15_000 },
  ]))("cancel for credit without a Stripe record: $percentage%, journal $journaled", async ({ journaled, percentage, credit }) => {
    await seed("NO_STRIPE_RECORD", { journaled });
    await withCancellationPolicy({ creditRefundPercentage: percentage }, () => cancel("credit"));
    expect(await paymentTotals()).toEqual({ amountCents: 20_000, refundedAmountCents: credit });
    expect(await prisma.paymentTransaction.findMany({ where: { paymentId: PAYMENT }, select: { source: true, stripePaymentIntentId: true, amountCents: true, refundedAmountCents: true } }))
      .toEqual([{ source: "STRIPE", stripePaymentIntentId: null, amountCents: 20_000, refundedAmountCents: credit }]);
    expect(await prisma.memberCredit.findMany({ where: { memberId: OWNER, sourceBookingId: BOOKING }, select: { amountCents: true } }))
      .toEqual([{ amountCents: credit }]);
    expect(await prisma.manualRefundTask.count({ where: { bookingId: BOOKING } })).toBe(0);
    if (!journaled) {
      expect(await prisma.memberMoneyLine.count({ where: { bookingId: BOOKING } })).toBe(0);
      return;
    }
    expect(await prisma.memberMoneyLine.findMany({ where: { bookingId: BOOKING, account: "STRIPE_CLEARING", side: "DEBIT" }, select: { amountCents: true } }))
      .toEqual([{ amountCents: 20_000 }]);
    const state = await prisma.$transaction((tx) => application.readMemberMoneyApplicationState(tx, BOOKING));
    expect(applicationState.memberMoneyConservationProblems(state)).toEqual([]);
    expect(await prisma.$transaction((tx) => money.readBookingReceiptCensus(tx, PAYMENT)))
      .toMatchObject([{ kind: "OVER_COLLECTED", cents: credit }]);
  });

  // #5661: a row already there is caught up, not written twice; an unpaid top-up captured nothing, so it does not stop the seed.
  it.each([{ intentlessCapture: true }, { unpaidAsk: true }])("cancel for credit without a Stripe record, already holding $0", async (shape) => {
    await seed("NO_STRIPE_RECORD", { journaled: true, ...shape });
    await cancel("credit");
    expect(await paymentTotals()).toEqual({ amountCents: 20_000, refundedAmountCents: 20_000 });
    expect(await prisma.paymentTransaction.findMany({ where: { paymentId: PAYMENT, status: "REFUNDED" }, select: { stripePaymentIntentId: true, amountCents: true } }))
      .toEqual([{ stripePaymentIntentId: null, amountCents: 20_000 }]);
    expect(await prisma.memberCredit.findMany({ where: { memberId: OWNER, sourceBookingId: BOOKING }, select: { amountCents: true } })).toEqual([{ amountCents: 20_000 }]);
    expect(await prisma.memberMoneyLine.findMany({ where: { bookingId: BOOKING, account: "STRIPE_CLEARING", side: "DEBIT" }, select: { amountCents: true } })).toEqual([{ amountCents: 20_000 }]);
  });

  // #5290: the treasurer can close that hand-back once the member is paid, whatever ledger rows the payment has.
  describe("a card payment with no Stripe record: Mark paid back closes the edit's hand-back (#5290)", () => {
    it.each([
      { journaled: true, intentlessCapture: false },
      { journaled: true, intentlessCapture: true },
      { journaled: false, intentlessCapture: false },
      { journaled: false, intentlessCapture: true },
    ])("journal $journaled, intentless ledger row $intentlessCapture", async (shape) => {
      await seed("NO_STRIPE_RECORD", shape);
      await remove("card");
      await handedBackWithNoCardDebt();
      const taskId = await markPaidBack();
      await paidBackOnce(taskId);
      expect(await paymentTotals()).toEqual({ amountCents: 20_000, refundedAmountCents: 10_000 });
      if (shape.journaled) await journalCleared(taskId);
      else expect(await prisma.memberMoneyLine.count({ where: { bookingId: BOOKING } })).toBe(0);
    });

    // An allocation may write the row only when given a journal, which posts the row's receipt with it (review of #5290).
    it("an allocation with no journal to post its receipt refuses a payment with no ledger rows, writing none", async () => {
      await seed("NO_STRIPE_RECORD");
      // MUTATION: seeding without a journal writes the row here, with no receipt behind it.
      await expect(ledgerRows.applyLocalRefundAllocation({ paymentId: PAYMENT, amountCents: 10_000 }))
        .rejects.toBeInstanceOf(ledgerRows.RefundAllocationExceedsCapturedError);
      expect(await prisma.paymentTransaction.count({ where: { paymentId: PAYMENT } })).toBe(0);
    });

    // Review of #5290 (item 4): whoever allocates, the row never exists without its receipt.
    it("any allocation with a journal posts the seeded row's receipt in the same transaction", async () => {
      await seed("NO_STRIPE_RECORD", { journaled: true });
      await prisma.$transaction((tx) => ledgerRows.applyLocalRefundAllocation({ paymentId: PAYMENT, amountCents: 10_000, store: tx, journal: JOURNAL }));
      expect(await prisma.$transaction((tx) => money.readBookingReceiptCensus(tx, PAYMENT))).toEqual([]);
      expect(await prisma.memberMoneyLine.findMany({ where: { bookingId: BOOKING, account: "STRIPE_CLEARING", side: "DEBIT" }, select: { amountCents: true } }))
        .toEqual([{ amountCents: 20_000 }]);
    });

    // Review of #5290 (item 2): an unpaid card ask's row captured nothing, so it does not stop the row.
    it("an unpaid card ask on the payment does not stop Mark paid back", async () => {
      await seed("NO_STRIPE_RECORD", { journaled: true, unpaidAsk: true });
      await remove("card");
      // The edit nets the $30 ask off the $100 reduction, withdrawing the ask, and hands back the $70 left.
      const task = await prisma.manualRefundTask.findFirstOrThrow({ where: { bookingId: BOOKING, status: "OPEN" } });
      expect(task).toMatchObject({ amountCents: 7_000, raisedAmountCents: 7_000 });
      const askColumns = { additionalPaymentIntentId: true, additionalAmountCents: true, additionalPaymentStatus: true } as const;
      const askBefore = await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT }, select: askColumns });
      await markPaidBack();
      // The seeded row carries the payment's own $200; the close moves only the refunded total, never the ask.
      expect(await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT }, select: { amountCents: true, refundedAmountCents: true, status: true, ...askColumns } }))
        .toEqual({ amountCents: 20_000, refundedAmountCents: 7_000, status: "PARTIALLY_REFUNDED", ...askBefore });
      await paidBackOnce(task.id, 7_000);
      await journalCleared(task.id, 7_000);
    });

    // Review of #5290 (item 8): another writer catches the intentless row's receipt up first; it still collects.
    it("a receipt another writer posted first is collected, so nothing is left unapplied", async () => {
      await seed("NO_STRIPE_RECORD", { journaled: true, intentlessCapture: true });
      await remove("card");
      await prisma.$transaction(async (tx) => {
        await ledgerRows.reconcilePaymentAggregates({ paymentId: PAYMENT, store: tx });
        await money.postBookingReceipts(tx, JOURNAL, { paymentId: PAYMENT });
      });
      const taskId = await markPaidBack();
      await paidBackOnce(taskId);
      await journalCleared(taskId);
    });

    // Review of #5290 (item 7), PR #5650 review (N4): the real paid cancel on such a payment. No card refund can carry
    // anything, so it raises its card shortfall's part to check (#4097): its plain hand-back is raised only for a
    // payment marked paid by hand (which turns the payment into a bank one), a dispute (which needs a Stripe charge),
    // or an organiser who paid by bank, none of which a card payment Stripe has no record of can be. Mark paid back
    // closes it, its receipt in Stripe clearing paying the refund payable in full. PR #5650 review: the raise writes no
    // row and no receipt (a part to check may be dismissed); the close writes both (`applyLocalRefundAllocation`).
    it("a paid cancel's hand-back on it, raised by the real cancel, closes too", async () => {
      await seed("NO_STRIPE_RECORD", { journaled: true });
      await cancel();
      const task = await prisma.manualRefundTask.findFirstOrThrow({ where: { bookingId: BOOKING, status: "OPEN" } });
      expect(task).toMatchObject({ amountCents: 20_000, occurrenceKey: handBackKeys.cancelCardShortfallOccurrenceKey(BOOKING, "check") });
      expect(await prisma.paymentTransaction.count({ where: { paymentId: PAYMENT } })).toBe(0);
      expect(await prisma.memberMoneyLine.count({ where: { bookingId: BOOKING, account: "STRIPE_CLEARING" } })).toBe(0);
      expect(await markPaidBack()).toBe(task.id);
      expect(await prisma.paymentTransaction.findMany({ where: { paymentId: PAYMENT }, select: { kind: true, source: true, stripePaymentIntentId: true, status: true, amountCents: true, refundedAmountCents: true } }))
        .toEqual([{ kind: "PRIMARY", source: "STRIPE", stripePaymentIntentId: null, status: "REFUNDED", amountCents: 20_000, refundedAmountCents: 20_000 }]);
      await paidBackOnce(task.id, 20_000);
      await journalCleared(task.id, 20_000);
    });

    // PR #5650 review: a part to check dismissed records no money. Its raise wrote no row and no receipt, so the
    // journal is left as it was before the raise. It is the one journal hand-back an officer may dismiss
    // (`journalHandBackDismissal`, owner decision of 15 Nov 2026).
    it("a paid cancel's part to check dismissed records no payment row, no receipt and no refund", async () => {
      await seed("NO_STRIPE_RECORD", { journaled: true });
      await cancel();
      const task = await prisma.manualRefundTask.findFirstOrThrow({ where: { bookingId: BOOKING, status: "OPEN" } });
      expect(task).toMatchObject({ amountCents: 20_000, occurrenceKey: handBackKeys.cancelCardShortfallOccurrenceKey(BOOKING, "check") });
      await resolution.resolveManualRefundTask({ taskId: task.id, resolution: "dismissed", note: "The member already has it",
        actingMemberId: OFFICER, recordedNightPrices: null }, CLUB_FORMAT_TEST);
      expect(await prisma.manualRefundTask.findUniqueOrThrow({ where: { id: task.id } })).toMatchObject({ status: "DISMISSED" });
      // MUTATION: seeding at the cancel's raise leaves a $200 intentless row here, and its receipt collected against a
      // $0 charge (OVER_COLLECTED in the census below).
      expect(await prisma.paymentTransaction.count({ where: { paymentId: PAYMENT } })).toBe(0);
      expect(await prisma.memberMoneyLine.count({ where: { bookingId: BOOKING, account: "STRIPE_CLEARING" } })).toBe(0);
      expect(await prisma.$transaction((tx) => money.readBookingReceiptCensus(tx, PAYMENT))).toEqual([]);
      expect(await paymentTotals()).toEqual({ amountCents: 20_000, refundedAmountCents: 0 });
      await ledgerRows.reconcilePaymentAggregates({ paymentId: PAYMENT });
      expect(await paymentTotals()).toEqual({ amountCents: 20_000, refundedAmountCents: 0 });
      expect(await prisma.bookingLedgerLine.count({ where: { bookingId: BOOKING, kind: "BANK_REFUND" } })).toBe(0);
      // The journal: the $200 refund debt withdrawn in full, nothing funded or paid against it, and conservation clean.
      const signed = (lines: Array<{ side: string; amountCents: number }>) => lines.reduce((sum, line) => sum + (line.side === "DEBIT" ? line.amountCents : -line.amountCents), 0);
      const payable = await prisma.memberMoneyLine.findMany({ where: { bookingId: BOOKING, account: "REFUND_PAYABLE" }, select: { side: true, amountCents: true } });
      expect(payable.filter((line) => line.side === "CREDIT").map((line) => line.amountCents)).toEqual([20_000]);
      expect(signed(payable)).toBe(0);
      const state = await prisma.$transaction((tx) => application.readMemberMoneyApplicationState(tx, BOOKING));
      const r05 = applicationState.memberMoneyApplicationTotals(state).families.get(money.memberMoneyEventKeys.refundObligation("hand-back", task.id));
      expect({ funded: r05?.funded ?? 0, paid: r05?.paid ?? 0 }).toEqual({ funded: 0, paid: 0 });
      expect(applicationState.memberMoneyConservationProblems(state)).toEqual([]);
    });

    // PR #5650 review: two edits' hand-backs raised on one payment write its intentless row, and its receipt, once.
    it("two edits' hand-backs on one payment write the intentless row and its receipt once", async () => {
      await seed("NO_STRIPE_RECORD", { journaled: true });
      await remove("card");
      // The second edit, by the date change door: the staying guest's last night off, $50 more back by hand. The
      // inline refund entry still throws after the commit (the suite's spy), as in the #5212 date change case.
      await expect(dates.modifyBookingDates({
        bookingId: BOOKING, actor: { id: OFFICER, role: Role.ADMIN },
        input: { checkIn: "2026-09-01", checkOut: "2026-09-02", settlementMethod: "card" }, ipAddress: "127.0.0.1",
      })).rejects.toBe(CRASH);
      const tasks = await prisma.manualRefundTask.findMany({ where: { bookingId: BOOKING, status: "OPEN", paymentId: PAYMENT }, select: { id: true, amountCents: true } });
      expect(tasks.map((task) => task.amountCents).sort((a, b) => a! - b!)).toEqual([5_000, 10_000]);
      const intentlessRow = (status: string, refundedAmountCents: number) => [{ kind: "PRIMARY", source: "STRIPE", stripePaymentIntentId: null, status, amountCents: 20_000, refundedAmountCents }];
      const rows = () => prisma.paymentTransaction.findMany({ where: { paymentId: PAYMENT }, select: { kind: true, source: true, stripePaymentIntentId: true, status: true, amountCents: true, refundedAmountCents: true } });
      const clearing = () => prisma.memberMoneyLine.findMany({ where: { bookingId: BOOKING, account: "STRIPE_CLEARING" }, select: { side: true, amountCents: true } });
      // MUTATION: dropping `unevidencedCardCaptureRow`'s "no captured row yet" guard writes a second $200 row at the
      // second raise, with a second receipt, and the recount doubles the payment.
      expect(await rows()).toEqual(intentlessRow("SUCCEEDED", 0));
      expect(await clearing()).toEqual([{ side: "DEBIT", amountCents: 20_000 }]);
      expect(await paymentTotals()).toEqual({ amountCents: 20_000, refundedAmountCents: 0 });
      // Both closes are funded from that one receipt, and neither writes another.
      await markPaidBack();
      await markPaidBack();
      expect(await rows()).toEqual(intentlessRow("PARTIALLY_REFUNDED", 15_000));
      expect(await clearing()).toEqual([{ side: "DEBIT", amountCents: 20_000 }]);
      expect(await paymentTotals()).toEqual({ amountCents: 20_000, refundedAmountCents: 15_000 });
      expect((await prisma.bookingLedgerLine.findMany({ where: { bookingId: BOOKING, kind: "BANK_REFUND" }, select: { amountCents: true } }))
        .map((line) => line.amountCents).sort((a, b) => a - b)).toEqual([-10_000, -5_000]);
      expect(await prisma.$transaction((tx) => money.readBookingReceiptCensus(tx, PAYMENT))).toEqual([]);
      const state = await prisma.$transaction((tx) => application.readMemberMoneyApplicationState(tx, BOOKING));
      const families = applicationState.memberMoneyApplicationTotals(state).families;
      for (const task of tasks) {
        expect(families.get(money.memberMoneyEventKeys.refundObligation("hand-back", task.id))).toMatchObject({ funded: task.amountCents, paid: task.amountCents });
      }
      expect(applicationState.memberMoneyConservationProblems(state)).toEqual([]);
    });

    /*
     * PR #5650 review (N2): a hand-back raised with no card to refund went by bank, so its close posts the bank refund
     * line even when a card payment with its own intent has landed on the booking since. The raise recorded it (the
     * edit's `reviewContext`, the cancel's shortfall key); the close does not re-read the card.
     */
    it.each([
      { raisedBy: "an edit", refundCents: 10_000 },
      { raisedBy: "a paid cancel", refundCents: 20_000 },
    ] as const)("$raisedBy's hand-back still posts its bank refund line after a later card capture", async ({ raisedBy, refundCents }) => {
      await seed("NO_STRIPE_RECORD");
      if (raisedBy === "an edit") await remove("card");
      else await cancel();
      // A later $250 card payment, captured through Stripe with its own intent: the booking now has a card to refund.
      await prisma.paymentTransaction.create({ data: {
        id: ADDITIONAL, paymentId: PAYMENT, kind: "ADDITIONAL", source: "STRIPE", amountCents: 25_000, status: "SUCCEEDED", stripePaymentIntentId: "pi_race_5290_late",
      } });
      await ledgerRows.reconcilePaymentAggregates({ paymentId: PAYMENT });
      // MUTATION: deciding the edit's from the live rule (`bookingHasCardToRefund`) at the close posts no line for it (the
      // cancel's shortfall key is read first, as before).
      const taskId = await markPaidBack();
      expect(await prisma.manualRefundTask.findUniqueOrThrow({ where: { id: taskId } })).toMatchObject({ status: "COMPLETED" });
      expect(await prisma.bookingLedgerLine.findMany({ where: { bookingId: BOOKING, kind: "BANK_REFUND" }, select: { amountCents: true } }))
        .toEqual([{ amountCents: -refundCents }]);
      if (raisedBy === "an edit") {
        // PR #5650 review (item 1): the edit's raise recorded the $200, so the capture is counted beside it.
        expect(await paymentTotals()).toEqual({ amountCents: 45_000, refundedAmountCents: refundCents });
        expect((await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: ADDITIONAL } })).refundedAmountCents).toBe(0);
      } else {
        // PR #5650 review: a part to check gets its row only at its close, so a card captured before the close drops the
        // $200 from the recount and the close lands on that card (`INV-PAY-171` Limits, #5665), as for an older task.
        // This fixture's raw captured row stands for a capture nothing holds back. A capture that races a real cancel
        // is held back for its own refund (`readSupersededCaptureHeldBack`), and Mark paid back is then refused.
        expect(await paymentTotals()).toEqual({ amountCents: 25_000, refundedAmountCents: refundCents });
        expect((await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: ADDITIONAL } })).refundedAmountCents).toBe(refundCents);
      }
    });

    /*
     * PR #5650 review (item 1): the raise writes the intentless row for the $200 Stripe has no record of, with its
     * receipt, so a card top-up captured before the close is counted beside it, never instead of it (the recount
     * derives the amount from captured rows). The close takes the $100 off that row, so the top-up's own card refund
     * is never capped by it. A top-up smaller than the task, larger, and none.
     */
    it.each([0, 5_000, 25_000])("a %i-cent card capture after the raise: Mark paid back closes it, and the capture keeps its own refund", async (captureCents) => {
      await seed("NO_STRIPE_RECORD", { journaled: true });
      await remove("card");
      // MUTATION: not seeding at the raise leaves no row here; a smaller top-up then makes the close refuse.
      expect(await prisma.paymentTransaction.count({ where: { paymentId: PAYMENT, source: "STRIPE", stripePaymentIntentId: null, status: "SUCCEEDED" } })).toBe(1);
      if (captureCents > 0) await captureLateCard(captureCents);
      expect(await paymentTotals()).toEqual({ amountCents: 20_000 + captureCents, refundedAmountCents: 0 });
      const taskId = await markPaidBack();
      expect(await paymentTotals()).toEqual({ amountCents: 20_000 + captureCents, refundedAmountCents: 10_000 });
      await paidBackOnce(taskId);
      await journalCleared(taskId, 10_000, captureCents > 0 ? [20_000, captureCents] : [20_000]);
      if (captureCents === 0) return;
      // MUTATION: allocating the close newest first puts the $100 on the top-up, and this refund is capped short of it.
      await prisma.$transaction((tx) => ledgerRows.recordStripeRefundsAgainstTransaction({
        paymentId: PAYMENT, paymentTransactionId: ADDITIONAL, store: tx,
        refunds: [{ id: "re_race_5290_late", amount: captureCents, currency: "nzd", status: "succeeded", payment_intent: LATE_INTENT }],
      }));
      expect((await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: ADDITIONAL } })).refundedAmountCents).toBe(captureCents);
      expect(await paymentTotals()).toEqual({ amountCents: 20_000 + captureCents, refundedAmountCents: 10_000 + captureCents });
    });

    // Review of #5290 (item 9), ALP-857: account credit is the member's other choice, and the same row holds it,
    // whether or not the booking's charge is in the journal. ALP-879: on every edit door that grants it, each of
    // which lowers the price by $100 (one guest's two nights, or the second night for both guests).
    // MUTATION, per door: dropping `journal` from its `createBookingModificationCredit` call (the guest removal's,
    // the date change's at `booking-date-modification-service.ts`, the batch edit's `preparation.journal`) makes the
    // allocation refuse with `RefundAllocationExceedsCapturedError`, and that door's two cases fail.
    const creditDoors: Record<"guest removal" | "date change" | "batch edit", () => Promise<void>> = {
      "guest removal": async () => {
        expect(await remove("credit")).toMatchObject({ pendingRefundAmountCents: 0, accountCreditAmountCents: 10_000 });
      },
      "date change": async () => {
        expect(await dates.modifyBookingDates({
          bookingId: BOOKING, actor: { id: OFFICER, role: Role.ADMIN },
          input: { checkIn: "2026-09-01", checkOut: "2026-09-02", settlementMethod: "credit" }, ipAddress: "127.0.0.1",
        })).toMatchObject({ accountCreditAmountCents: 10_000 });
        expect((await prisma.booking.findUniqueOrThrow({ where: { id: BOOKING } })).finalPriceCents).toBe(10_000);
      },
      "batch edit": async () => {
        const args = batchArgs();
        expect(await batches.modifyBookingBatch({ ...args, input: { ...args.input, settlementMethod: "credit" } }))
          .toMatchObject({ accountCreditAmountCents: 10_000 });
        expect(await prisma.bookingGuest.count({ where: { id: LEAVING } })).toBe(0);
      },
    };
    it.each(Object.keys(creditDoors).flatMap((door) => [true, false].map((journaled) => ({ door: door as keyof typeof creditDoors, journaled }))))(
      "account credit on it by $door, with no ledger rows, is held once against the payment (journal $journaled)", async ({ door, journaled }) => {
      await seed("NO_STRIPE_RECORD", { journaled });
      crashInline = false;
      await creditDoors[door]();
      // The refunded total the credit wrote, and the same after a recount from the payment's rows (as `paidBackOnce`).
      expect(await paymentTotals()).toEqual({ amountCents: 20_000, refundedAmountCents: 10_000 });
      await ledgerRows.reconcilePaymentAggregates({ paymentId: PAYMENT });
      expect(await paymentTotals()).toEqual({ amountCents: 20_000, refundedAmountCents: 10_000 });
      expect(await prisma.paymentTransaction.findMany({ where: { paymentId: PAYMENT }, select: { stripePaymentIntentId: true, amountCents: true, refundedAmountCents: true } }))
        .toEqual([{ stripePaymentIntentId: null, amountCents: 20_000, refundedAmountCents: 10_000 }]);
      expect(await prisma.memberCredit.findMany({ where: { memberId: OWNER, sourceBookingId: BOOKING }, select: { amountCents: true } }))
        .toEqual([{ amountCents: 10_000 }]);
      expect(await prisma.manualRefundTask.count({ where: { bookingId: BOOKING } })).toBe(0);
      expect(await prisma.paymentRecoveryOperation.count({ where: { bookingId: BOOKING, type: "REFUND_BOOKING_MODIFICATION" } })).toBe(0);
      expect(await expectJournalAndDebtsAgree()).toEqual([]);
      // A booking whose charge was never journalled is outside the receipt census (R01) and gets no journal lines.
      if (!journaled) {
        expect(await prisma.memberMoneyLine.count({ where: { bookingId: BOOKING } })).toBe(0);
        return;
      }
      expect(await prisma.$transaction((tx) => money.readBookingReceiptCensus(tx, PAYMENT))).toEqual([]);
      // The seeded row's receipt books in Stripe clearing, for the charge's whole $200.
      expect(await prisma.memberMoneyLine.findMany({ where: { bookingId: BOOKING, account: "STRIPE_CLEARING", side: "DEBIT" }, select: { amountCents: true } }))
        .toEqual([{ amountCents: 20_000 }]);
      // PR #5650 review (N4): the journal's own conservation check, as the hand-back cases' `journalCleared` runs it.
      const state = await prisma.$transaction((tx) => application.readMemberMoneyApplicationState(tx, BOOKING));
      expect(applicationState.memberMoneyConservationProblems(state)).toEqual([]);
      // ALP-857 review: the receipt collects exactly the live $100 charge left after the edit, not the $200
      // it carries (the census above only brackets it). The edit's own entries post before the credit, so the receipt
      // posts after them; no production writer journals the member credit itself.
      expect(applicationState.memberMoneyApplicationTotals(state).collected).toBe(10_000);
    });

    it("an edit financial review on it is paid back by hand, not sent to the card", async () => {
      await seed("NO_STRIPE_RECORD");
      await raiseEditReview(PAYMENT);
      // MUTATION: reading only `source === STRIPE` in `editReviewRefundGoesBackOnCard` sends this to the card, which refuses.
      await paidBackOnce(await markPaidBack({ note: "Two nights at the season rate", confirmedAmountCents: 10_000 }));
    });

    // #5661: a review raised before the booking was paid names no payment, so once the booking is cancelled it settles as
    // account credit. The cancellation for card kept half and wrote no row (its part to check is still open), so this credit does.
    it.each([true, false])("an edit financial review settled as account credit after a cancellation records the money and credits it once, journal %s", async (journaled) => {
      await seed("NO_STRIPE_RECORD", { journaled });
      await raiseEditReview(null);
      // The review nets against the policy the cancellation used, so both run under it.
      await withCancellationPolicy({ refundPercentage: 50 }, async () => {
        await cancel();
        expect(await prisma.paymentTransaction.count({ where: { paymentId: PAYMENT } })).toBe(0);
        await markPaidBack({ note: "Two nights at the season rate", confirmedAmountCents: 10_000 }, "EDIT_FINANCIAL_REVIEW");
      });
      // The $100 share less the half of it the cancellation already owes.
      expect(await prisma.memberCredit.findMany({ where: { memberId: OWNER, sourceBookingId: BOOKING }, select: { amountCents: true } })).toEqual([{ amountCents: 5_000 }]);
      expect(await prisma.paymentTransaction.findMany({ where: { paymentId: PAYMENT }, select: { stripePaymentIntentId: true, amountCents: true, refundedAmountCents: true } }))
        .toEqual([{ stripePaymentIntentId: null, amountCents: 20_000, refundedAmountCents: 5_000 }]);
      expect(await paymentTotals()).toEqual({ amountCents: 20_000, refundedAmountCents: 5_000 });
      expect(await prisma.memberMoneyLine.findMany({ where: { bookingId: BOOKING, account: "STRIPE_CLEARING", side: "DEBIT" }, select: { amountCents: true } }))
        .toEqual(journaled ? [{ amountCents: 20_000 }] : []);
      const state = await prisma.$transaction((tx) => application.readMemberMoneyApplicationState(tx, BOOKING));
      expect(applicationState.memberMoneyConservationProblems(state)).toEqual([]);
    });
  });

  // PR #5650 review (item 2): the allocator catches receipts up only on a payment holding card money Stripe has no
  // record of. An ordinary card booking's edit as account credit leaves its unposted receipts to their capture writers.
  it("an ordinary card booking's edit as account credit posts no receipt from the allocator", async () => {
    await seed("STRIPE", { journaled: true });
    const census = async () => (await prisma.$transaction((tx) => money.readBookingReceiptCensus(tx, PAYMENT)))
      .map((row) => `${row.kind}:${row.cents}`).sort();
    // The fixture's two captured card rows: their receipts are not posted yet.
    const unposted = await census();
    expect(unposted).toContain("RECEIPT_WITHOUT_EVENT:14000");
    const result = await remove("credit");
    expect(result).toMatchObject({ pendingRefundAmountCents: 0, accountCreditAmountCents: 10_000 });
    // MUTATION: catching up on every allocation with a journal posts them here, and the census comes back empty.
    expect(await census()).toEqual(unposted);
  });

  it("caller rollback after the batch reserve rolls the debt and edit back together", async () => {
    await seed();
    const preTransaction = await batches.prepareBatchModificationForCallerTransaction({ audience: "admin" });
    const rolledBack = new Error("caller rejects after reserve");
    await expect(prisma.$transaction(async (tx) => {
      await batches.modifyBookingBatch({ ...batchArgs(), tx, preTransaction });
      expect(await tx.paymentRecoveryOperation.count({ where: { bookingId: BOOKING, type: "REFUND_BOOKING_MODIFICATION" } })).toBe(1);
      throw rolledBack;
    }, { timeout: 20_000 })).rejects.toBe(rolledBack);
    expect(await prisma.paymentRecoveryOperation.count({ where: { bookingId: BOOKING } })).toBe(0);
    expect(await prisma.bookingModification.count({ where: { bookingId: BOOKING } })).toBe(0);
    expect(await prisma.bookingGuest.count({ where: { id: LEAVING } })).toBe(1);
  });

  it.each(["credit", "bank", "zero"] as const)("%s reduction writes no own-card debt", async (shape) => {
    await seed(shape === "bank" ? "INTERNET_BANKING" : "STRIPE");
    if (shape === "zero") await prisma.cancellationPolicy.updateMany({ where: { lodgeId: LODGE }, data: { refundPercentage: 0, creditRefundPercentage: 0 } });
    const result = await remove(shape === "credit" ? "credit" : "card");
    expect(result.pendingRefundAmountCents).toBe(0);
    expect(await prisma.paymentRecoveryOperation.count({ where: { bookingId: BOOKING, type: "REFUND_BOOKING_MODIFICATION" } })).toBe(0);
    if (shape === "zero") await prisma.cancellationPolicy.updateMany({ where: { lodgeId: LODGE }, data: { refundPercentage: 100, creditRefundPercentage: 100 } });
  });

  // #4516 x #4992 (focused review of the merge with #5126): an edit on a booking whose journal is active posts the
  // debt its own door owes, and only that one.
  it("bank guest removal on a journal-era booking posts one hand-back R05 for the task's cents and no card debt", async () => {
    await seed("INTERNET_BANKING");
    await postR01();
    const result = await remove("card");
    expect(result.pendingRefundAmountCents).toBe(0);
    const modification = await prisma.bookingModification.findFirstOrThrow({ where: { bookingId: BOOKING } });
    const tasks = await prisma.manualRefundTask.findMany({ where: { bookingId: BOOKING }, select: { id: true, amountCents: true } });
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.amountCents).toBe(10_000);
    expect(await refundDebts("hand-back", tasks[0]!.id)).toEqual([
      { obligationKey: money.memberMoneyEventKeys.refundObligation("hand-back", tasks[0]!.id), faceCents: tasks[0]!.amountCents },
    ]);
    expect(await refundDebts("modification", modification.id)).toEqual([]);
    expect(await prisma.paymentRecoveryOperation.count({ where: { bookingId: BOOKING, type: "REFUND_BOOKING_MODIFICATION" } })).toBe(0);
  });

  it("card guest removal on a journal-era booking posts one modification R05 for the frozen debt and no hand-back", async () => {
    await seed();
    await postR01();
    const result = await remove("card");
    expect(result.pendingRefundAmountCents).toBe(10_000);
    const modification = await prisma.bookingModification.findFirstOrThrow({ where: { bookingId: BOOKING } });
    const row = await debt("guest_remove_refund");
    expect(await refundDebts("modification", modification.id)).toEqual([
      { obligationKey: money.memberMoneyEventKeys.refundObligation("modification", modification.id), faceCents: row.amountCents },
    ]);
    expect(await prisma.manualRefundTask.count({ where: { bookingId: BOOKING } })).toBe(0);
    expect(await prisma.memberMoneyObligation.count({ where: { obligationKey: { contains: "|hand-back|" }, lines: { some: { bookingId: BOOKING } } } })).toBe(0);
  });

  async function linkLeavingGuest(memberId: string) {
    await prisma.bookingGuest.update({ where: { id: LEAVING }, data: { memberId, isMember: true, consentStatus: "CONFIRMED" } });
  }

  it.each(["card", "credit"] as const)("reserves the paid booking's %s choice for its owner or an officer", async (method) => {
    await seed();
    await linkLeavingGuest(GUEST_MEMBER);
    const snapshot = () => prisma.$transaction([
      prisma.bookingGuest.findUniqueOrThrow({ where: { id: LEAVING }, include: { nights: { orderBy: { stayDate: "asc" } } } }),
      prisma.booking.findUniqueOrThrow({ where: { id: BOOKING } }),
      prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT } }),
      prisma.paymentTransaction.findMany({ where: { paymentId: PAYMENT }, orderBy: { id: "asc" } }),
      prisma.memberCredit.findMany({ where: { memberId: OWNER } }),
      prisma.bookingModification.findMany({ where: { bookingId: BOOKING } }),
      prisma.paymentRecoveryOperation.findMany({ where: { bookingId: BOOKING } }),
      prisma.xeroSyncOperation.findMany({ where: { localId: { in: [BOOKING, PAYMENT] } } }),
    ]);
    const before = await snapshot();
    await expect(remove(method, undefined, GUEST_MEMBER)).rejects.toMatchObject({
      status: 400, message: expect.stringContaining("Ask the booking owner or an admin"),
    });
    expect(await snapshot()).toEqual(before);
  });

  it("lets a linked guest leave an unpaid booking without a settlement", async () => {
    await seed("UNPAID");
    await linkLeavingGuest(GUEST_MEMBER);
    expect(await remove("credit", undefined, GUEST_MEMBER)).toMatchObject({ settlementMethod: null });
    expect(await prisma.bookingGuest.findUnique({ where: { id: LEAVING } })).toBeNull();
  });

  it.each([OWNER, OFFICER])("honours the credit choice by %s when the owner leaves", async (actor) => {
    await seed();
    await linkLeavingGuest(OWNER);
    expect(await remove("credit", undefined, actor)).toMatchObject({ accountCreditAmountCents: 10_000 });
  });

  it.each(["CONSENT_DECLINE", "CONSENT_EXPIRY"] as const)("%s cannot silently commit an own-card refund debt", async (kind) => {
    await seed();
    await prisma.bookingGuest.update({ where: { id: LEAVING }, data: { memberId: GUEST_MEMBER, isMember: true, consentStatus: kind === "CONSENT_DECLINE" ? "DECLINED" : "EXPIRED" } });
    const authority = { kind, guestId: LEAVING, targetMemberId: GUEST_MEMBER };
    if (kind === "CONSENT_DECLINE") {
      await expect(remove(undefined, authority)).rejects.toThrow("refund or account credit must be chosen");
    } else {
      const result = await remove("credit", authority);
      expect(result.pendingRefundAmountCents).toBe(0);
    }
    expect(await prisma.paymentRecoveryOperation.count({ where: { bookingId: BOOKING, type: "REFUND_BOOKING_MODIFICATION" } })).toBe(0);
  });
});

describe("#4992 realdb suite environment cleanup", () => {
  it("restores the environment role after its fixture work", () => {
    if (role) expect(process.env.APP_ENVIRONMENT_ROLE).toBe(role.before);
  });
});
