import type { PrismaClient } from "@prisma/client";
import type Stripe from "stripe";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildBookingModificationRefundRecoveryIdempotencyKey, refundSliceStripeIdempotencyKey } from "@/lib/payment-recovery-keys";
import { readMigrationFinishedAt } from "@/lib/migration-finished-at";
import { REFUND_SLICE_KEY_METADATA } from "@/lib/refund-slice-evidence";
import { cleanHistories, createHistoryBooking, historyNames, seedHistoryFixtures } from "./support/booking-ledger-history";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { resetStripeRaceHooks, stripeRaceHooks } from "./support/stripe-race-double";

// Real claims, answers, refund recording and re-planning; only Stripe is doubled.
vi.hoisted(() => {
  if (process.env.RUN_CONCURRENCY_RACE_TESTS === "1" && process.env.CONCURRENCY_RACE_DATABASE_URL) {
    process.env.DATABASE_URL = process.env.CONCURRENCY_RACE_DATABASE_URL;
  }
});
vi.mock("@/lib/stripe", async (importOriginal) =>
  (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()),
);

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const PREFIX = "race-1203-keys-";
const names = historyNames(PREFIX);
const CHARGED = 10_000;
const OWED = 4_000;
const RAISED_AT = new Date("2026-06-20T00:00:00.000Z");
let refundCreatedSeconds = 0;
let sequence = 0;
let db: PrismaClient;
let transactions: typeof import("@/lib/payment-transactions");
let recovery: typeof import("@/lib/payment-recovery");
let store: typeof import("@/lib/card-refund-dashboard-answer-store");
let officer: typeof import("@/lib/card-refund-dashboard-answer-officer");
let deadRow: typeof import("@/lib/card-refund-dead-row");
let clubFormat: typeof import("@/lib/club-format-settings");
type Debt = { id: string; paymentId: string; chargeId: string; intentId: string };

async function paidByCard(): Promise<Debt> {
  const id = `${PREFIX}${++sequence}`;
  const paymentId = `${id}-payment`;
  const intentId = `${id}-capture`;
  await createHistoryBooking(db, names, id, { payment: { amountCents: CHARGED, source: "STRIPE" } });
  const charge = await db.paymentTransaction.create({ data: { paymentId, source: "STRIPE", kind: "PRIMARY", status: "SUCCEEDED", amountCents: CHARGED, stripePaymentIntentId: intentId } });
  await db.payment.update({ where: { id: paymentId }, data: { status: "SUCCEEDED" } });
  return { id, paymentId, chargeId: charge.id, intentId };
}
async function owedEdit(debt: Debt, edit: string) {
  const row = { id: `${debt.id}-${edit}`, type: "REFUND_BOOKING_MODIFICATION" as const, bookingId: debt.id, idempotencyKey: buildBookingModificationRefundRecoveryIdempotencyKey(`${debt.id}-${edit}`), stripeKeyPrefix: `modify_dates_refund_${debt.id}-${edit}` };
  const slice = { paymentTransactionId: debt.chargeId, amountCents: OWED };
  await db.paymentRecoveryOperation.create({ data: { ...row, paymentId: debt.paymentId, paymentIntentId: debt.intentId, amountCents: OWED, allocationPlan: [slice], nextRetryAt: null, createdAt: RAISED_AT } });
  return { id: row.id };
}
const listed = (debt: Debt, id: string, overrides: Partial<Stripe.Refund> = {}) =>
  ({ id: `re_${debt.id}_${id}`, object: "refund", amount: OWED, currency: "nzd", status: "succeeded", created: refundCreatedSeconds, payment_intent: debt.intentId, metadata: {}, ...overrides }) as Stripe.Refund;

function stripe(debt: Debt, { lostReplies = 0, elsewhere = [] as Stripe.Refund[] } = {}) {
  const made: Stripe.Refund[] = [];
  const asked: string[] = [];
  let lost = 0;
  stripeRaceHooks.refund = async (args) => {
    const key = args.idempotencyKey ?? "";
    asked.push(key);
    let refund = made.find((each) => each.metadata?.[REFUND_SLICE_KEY_METADATA] === key);
    if (!refund) {
      refund = listed(debt, `app${made.length + 1}`, { amount: args.amountCents, metadata: args.metadata as Stripe.Metadata, created: refundCreatedSeconds + 10 * made.length });
      made.push(refund);
    }
    if (++lost <= lostReplies) throw new Error("socket hang up");
    return refund;
  };
  const listRefunds = vi.fn(async () => [...made, ...elsewhere]);
  stripeRaceHooks.listRefunds = listRefunds;
  return { made, asked, elsewhere, listRefunds };
}

async function run(operationId: string) {
  await db.paymentRecoveryOperation.update({ where: { id: operationId }, data: { nextRetryAt: RAISED_AT } });
  return recovery.runPaymentRecoveryOperationNow(operationId, await clubFormat.getClubFormat());
}
const rowOf = (id: string) => db.paymentRecoveryOperation.findUniqueOrThrow({ where: { id }, select: { status: true, allocationPlan: true, lastError: true } });
const openRows = (debt: Debt) => db.paymentRecoveryOperation.findMany({ where: { bookingId: debt.id, status: { not: "SUCCEEDED" } }, select: { id: true } });
const stillOwed = async (debt: Debt, operationId: string) =>
  deadRow.deadCardRefundStillOwed(await db.payment.findUniqueOrThrow({ where: { id: debt.paymentId }, select: deadRow.DEAD_CARD_REFUND_PAYMENT_SELECT }), operationId).owedCents;
const refundedCents = async (debt: Debt) => (await db.payment.findUniqueOrThrow({ where: { id: debt.paymentId }, select: { refundedAmountCents: true } })).refundedAmountCents;
async function webhook(debt: Debt, refunds: Stripe.Refund[]) {
  await transactions.recordStripeRefundsAgainstTransaction({ paymentId: debt.paymentId, paymentTransactionId: debt.chargeId, refunds });
  await store.settleListedDashboardRefunds({ paymentId: debt.paymentId, paymentTransactionId: debt.chargeId, refunds });
}
async function failsTogether(debt: Debt, provider: ReturnType<typeof stripe>, refundIds: readonly string[]) {
  for (const list of [provider.made, provider.elsewhere]) {
    list.forEach((refund, at) => {
      if (refundIds.includes(refund.id)) list[at] = { ...refund, status: "failed" };
    });
  }
  return (await transactions.recordStripeRefundsAgainstTransaction({ paymentId: debt.paymentId, paymentTransactionId: debt.chargeId, refunds: [...provider.made, ...provider.elsewhere] })).failedLaterDebts;
}
const fails = (debt: Debt, provider: ReturnType<typeof stripe>, refundId: string) => failsTogether(debt, provider, [refundId]);

(RUN ? describe : describe.skip)("equal halves of a card refund keep distinct retry keys on PostgreSQL (ALP-1203)", { timeout: 60_000 }, () => {
  beforeAll(async () => {
    const url = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
    assertSafeRaceDbUrl(url, "ALP-1203 equal halves retry keys");
    process.env.DATABASE_URL = url;
    ({ prisma: db } = await import("@/lib/prisma"));
    transactions = await import("@/lib/payment-transactions");
    recovery = await import("@/lib/payment-recovery");
    store = await import("@/lib/card-refund-dashboard-answer-store");
    officer = await import("@/lib/card-refund-dashboard-answer-officer");
    deadRow = await import("@/lib/card-refund-dead-row");
    clubFormat = await import("@/lib/club-format-settings");
    const finished: number[] = [];
    for (const migration of ["20260509090000_enrich_payment_refund_ledger", "20261115010000_card_refund_failed_later_cutoff"]) {
      const read = await readMigrationFinishedAt(db, migration);
      if (!read.history || read.finishedAtSeconds === null) throw new Error("Migrate the race database first.");
      finished.push(read.finishedAtSeconds);
    }
    refundCreatedSeconds = Math.max(...finished) + 3_600;
    await cleanHistories(db, PREFIX);
    await seedHistoryFixtures(db, PREFIX);
  }, 60_000);
  let found: Date;
  beforeEach(() => {
    found = new Date();
    vi.setSystemTime(new Date((refundCreatedSeconds + 3_600) * 1000));
  });
  afterEach(() => {
    vi.setSystemTime(found);
    vi.restoreAllMocks();
    resetStripeRaceHooks();
  });
  afterAll(async () => {
    if (!db) return;
    await db.alertCooldown.deleteMany({ where: { key: { contains: PREFIX } } });
    await cleanHistories(db, PREFIX);
  }, 60_000);
  it.each(["refused answer", "failure after a lost answer"] as const)("keeps equal halves on distinct keys after a %s", async (failure) => {
    const debt = await paidByCard();
    const edit = await owedEdit(debt, "halves");
    await db.paymentRecoveryOperation.update({ where: { id: edit.id }, data: { status: "FAILED", attempts: 1 } });
    const dashboard = listed(debt, "half-by-hand", { amount: OWED / 2 });
    const provider = stripe(debt, { elsewhere: [dashboard], lostReplies: failure === "failure after a lost answer" ? 1 : 0 });
    await webhook(debt, [dashboard]);
    expect(await run(edit.id)).toBe("failed");
    await db.paymentRecoveryOperation.update({ where: { id: edit.id }, data: { updatedAt: RAISED_AT } });
    const send = stripeRaceHooks.refund!;
    if (failure === "refused answer") {
      stripeRaceHooks.refund = async (args) => {
        const answer = await send(args);
        if (provider.made.length === 1) {
          provider.made[0] = { ...provider.made[0]!, status: "failed" };
          return provider.made[0]!;
        }
        return answer;
      };
    }
    await officer.answerDashboardRefund({ operationId: edit.id, stripeRefundId: dashboard.id, actingMemberId: names.officerId, expectedOwedCents: OWED, paysNone: false });
    expect(provider.made).toHaveLength(1);
    if (failure === "failure after a lost answer") {
      await webhook(debt, provider.made);
      await fails(debt, provider, provider.made[0]!.id);
    }
    // The hand-paid half owns refused1. Retrying the other half must never take its key.
    expect((await rowOf(edit.id)).allocationPlan).toMatchObject([
      { amountCents: OWED / 2, stripeKeySuffix: "refused2" },
      { amountCents: OWED / 2, stripeKeySuffix: "refused1", madeRefundId: dashboard.id },
    ]);
    stripeRaceHooks.refund = send;
    expect(await run(edit.id)).toBe("succeeded");
    expect(provider.asked).toEqual([
      refundSliceStripeIdempotencyKey(`modify_dates_refund_${edit.id}`, { paymentTransactionId: debt.chargeId, amountCents: OWED / 2 }),
      refundSliceStripeIdempotencyKey(`modify_dates_refund_${edit.id}`, { paymentTransactionId: debt.chargeId, amountCents: OWED / 2, stripeKeySuffix: "refused2" }),
    ]);
    expect([await refundedCents(debt), await stillOwed(debt, edit.id), await openRows(debt)]).toEqual([OWED, 0, []]);
    expect(provider.made.map(({ amount, status }) => [amount, status])).toEqual([[OWED / 2, "failed"], [OWED / 2, "succeeded"]]);
  });

});
