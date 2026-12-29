import { refundProvider } from "./support/part-repaid-provider";
import type { PrismaClient } from "@prisma/client";
import type Stripe from "stripe";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { APP_REFUND_HOLD_REASON, handMadeRefundsToCheckIn, refundsToCheckIn, refundsToCheckSentence, releasedByAnswersAbout, STRIPE_MAY_HAVE_REFUNDED_BEFORE } from "@/lib/card-refund-hold-refunds";
import { buildBookingModificationRefundRecoveryIdempotencyKey, buildSupersededPaymentRefundRecoveryIdempotencyKey } from "@/lib/payment-recovery-keys";
import { REFUND_SLICE_KEY_METADATA } from "@/lib/refund-slice-evidence";
import { cleanHistories, createHistoryBooking, historyNames, seedHistoryFixtures } from "./support/booking-ledger-history";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { raiseRaceTransactionBudget } from "./support/race-lock-waits";
import { resetStripeRaceHooks, stripeRaceHooks } from "./support/stripe-race-double";

/**
 * ALP-1203 (INV-PAY-190): a card refund held for an officer, once every refund it is held on is answered. Goodwill: the whole refund goes.
 * It repaid the debt: nothing goes. It repaid part of it: the app sends the rest, once, and the member has what was owed and no more.
 * Every case goes through the real runner (`runPaymentRecoveryOperationNow`), recorders and officer's actions; only Stripe is doubled.
 *
 * It reuses the disposable loopback PostgreSQL the shard provisions (#1881).
 * DATABASE_URL must point at it before any import builds the Prisma client.
 */
vi.hoisted(() => {
  if (process.env.RUN_CONCURRENCY_RACE_TESTS === "1" && process.env.CONCURRENCY_RACE_DATABASE_URL) {
    process.env.DATABASE_URL = process.env.CONCURRENCY_RACE_DATABASE_URL;
  }
});

/** The one shared double: the LAST file to register a factory wins, so every realdb file registers this same one. */
vi.mock("@/lib/stripe", async (importOriginal) =>
  (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()),
);

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const PREFIX = "race-1203-";
const names = historyNames(PREFIX);
const CHARGED = 60_000;
const OWED = 8_000;
const MINUTE = 60;
const LEDGER_MIGRATION = "20260509090000_enrich_payment_refund_ledger";
const CUTOFF_MIGRATION = "20261115010000_card_refund_failed_later_cutoff";
/** After the migrations its writers read finished on this database. Every debt is raised, and every refund made, from here on. */
let startSeconds = 0;
let db: PrismaClient;
let store: typeof import("@/lib/card-refund-dashboard-answer-store");
let deadRow: typeof import("@/lib/card-refund-dead-row");
let deadRowActions: typeof import("@/lib/card-refund-dead-row-actions");
let transactions: typeof import("@/lib/payment-transactions");
let recovery: typeof import("@/lib/payment-recovery");
let notes: typeof import("@/lib/recorded-card-refund-notes");
let clubFormat: typeof import("@/lib/club-format-settings");
let anotherWay: typeof import("@/lib/card-refund-paid-another-way");
let officer: typeof import("@/lib/card-refund-dashboard-answer-officer");
let figures: typeof import("@/lib/payment-net-collected");
let keys: typeof import("@/lib/payment-recovery-keys");
let lateCapture: typeof import("@/lib/late-capture-refund-credit-note");
let outbox: typeof import("@/lib/xero-operation-outbox");
let bookingEmail: typeof import("@/lib/email/booking");
let waitingList: typeof import("@/lib/card-refund-answers-waiting");
let sequence = 0;

type Charge = { id: string; intentId: string };
type Paid = { id: string; paymentId: string; charge: Charge; other: Charge };
type Owed = { id: string; cents: number; charge: Charge };

const seconds = (minutes: number) => startSeconds + minutes * MINUTE;
/** The app's clock: every event a case makes happens at a minute of its own, so what was recorded first reads first. */
const clock = (minutes: number) => vi.setSystemTime(new Date(seconds(minutes) * 1000));

/** A $600.00 card payment on one charge and a $600.00 one on another, on a booking made before the journal. */
async function paidByCard(nightCents = 13_000): Promise<Paid> {
  const id = `${PREFIX}${++sequence}`;
  const paymentId = `${id}-payment`;
  const night = { priceCents: nightCents, priceSource: "SOLD" as const };
  await createHistoryBooking(db, names, id, { payment: { amountCents: CHARGED, source: "STRIPE" }, guests: [[night, night], [night, night]] });
  const charge = async (name: string, kind: "PRIMARY" | "ADDITIONAL"): Promise<Charge> => {
    const intentId = `${id}-${name}`;
    const row = await db.paymentTransaction.create({ data: { paymentId, source: "STRIPE", kind, status: "SUCCEEDED", amountCents: CHARGED, stripePaymentIntentId: intentId } });
    return { id: row.id, intentId };
  };
  const paid = { id, paymentId, charge: await charge("capture", "PRIMARY"), other: await charge("capture-2", "ADDITIONAL") };
  await db.payment.update({ where: { id: paymentId }, data: { status: "SUCCEEDED" } });
  await db.booking.update({ where: { id }, data: { status: "PAID" } });
  return paid;
}

/** An edit owing `cents` back by card on an open row of its own, raised at that minute. */
async function owes(paid: Paid, edit: string, minute: number, cents = OWED, charge = paid.charge): Promise<Owed> {
  const id = `${paid.id}-${edit}`;
  await db.paymentRecoveryOperation.create({ data: {
    id, type: "REFUND_BOOKING_MODIFICATION", bookingId: paid.id, paymentId: paid.paymentId, paymentIntentId: charge.intentId, amountCents: cents,
    allocationPlan: [{ paymentTransactionId: charge.id, amountCents: cents }], idempotencyKey: buildBookingModificationRefundRecoveryIdempotencyKey(id),
    stripeKeyPrefix: `modify_dates_refund_${id}`, nextRetryAt: null, createdAt: new Date(seconds(minute) * 1000),
  } });
  return { id, cents, charge };
}

const stripe = (paid: Paid) => refundProvider(paid, seconds, OWED);
type Provider = ReturnType<typeof stripe>;

/** The row's next run, through the runner's real claim, preflight, send and finish. */
async function run(debt: { id: string }) {
  await db.paymentRecoveryOperation.update({ where: { id: debt.id }, data: { nextRetryAt: new Date(startSeconds * 1000) } });
  return recovery.runPaymentRecoveryOperationNow(debt.id, await clubFormat.getClubFormat());
}
/** It failed once and waits for its retry, which takes the reading: nobody is sending it now. A row as raised may be its door's. */
const waits = (debt: { id: string }) => db.paymentRecoveryOperation.update({ where: { id: debt.id }, data: { status: "FAILED", attempts: 1, nextRetryAt: new Date(seconds(600) * 1000) } });
const rowOf = (id: string) => db.paymentRecoveryOperation.findUniqueOrThrow({ where: { id }, select: { status: true, allocationPlan: true, lastError: true, updatedAt: true } });
const stillOwed = async (paid: Paid, id: string) =>
  deadRow.deadCardRefundStillOwed(await db.payment.findUniqueOrThrow({ where: { id: paid.paymentId }, select: deadRow.DEAD_CARD_REFUND_PAYMENT_SELECT }), id).owedCents;
/** All the payment still owes back by card. */
const owedOnPayment = async (paid: Paid) =>
  figures.refundsOwedOfCashParts(figures.getNetCollectedCashParts(await db.payment.findUniqueOrThrow({ where: { id: paid.paymentId }, select: deadRow.DEAD_CARD_REFUND_PAYMENT_SELECT })));
/** The row's attempts spent, so Stuck States offers its actions. */
const dead = (id: string) => db.paymentRecoveryOperation.update({ where: { id }, data: { status: "FAILED", attempts: 5, nextRetryAt: null, processingStartedAt: null } });

/** The `charge.refunded` webhook for these refunds: the recorder, the dashboard answer and the credit note. */
async function webhook(paid: Paid, refunds: Stripe.Refund[], charge = paid.charge) {
  const recorded = await transactions.recordStripeRefundsAgainstTransaction({ paymentId: paid.paymentId, paymentTransactionId: charge.id, refunds });
  await store.settleListedDashboardRefunds({ paymentId: paid.paymentId, paymentTransactionId: charge.id, refunds });
  await notes.queueRecordedCardRefundNotes({ payment: recorded.payment!, paymentIntentId: charge.intentId, deltaCents: Math.max(recorded.appliedCents, 0), refunds, newlyCountedRefundIds: recorded.newlyCountedRefundIds });
}
/** Stripe reports a refund failed, or cancelled, and its webhook records it. */
async function fails(paid: Paid, provider: Provider, refundId: string, status: "failed" | "canceled" = "failed") {
  provider.becomes(refundId, status);
  await webhook(paid, provider.kept.filter((each) => each.payment_intent === paid.charge.intentId));
}
/** The officer's answer, on the row the dialog sits on; "repaid" names that debt unless another is picked. */
const answer = async (paid: Paid, row: { id: string }, refund: Stripe.Refund, over: { paysNone?: boolean; debt?: { id: string }; told?: number } = {}) =>
  officer.answerDashboardRefund({ operationId: row.id, stripeRefundId: refund.id, actingMemberId: names.officerId, expectedOwedCents: await stillOwed(paid, row.id), paysNone: over.paysNone ?? false, ...(over.debt ? { debtOperationId: over.debt.id } : {}), ...(over.told === undefined ? {} : { expectedSendCents: over.told }) });
const undo = async (debt: Owed, refund: Stripe.Refund) => {
  const live = await db.cardRefundDashboardAnswer.findFirstOrThrow({ where: { stripeRefundId: refund.id, answered: true, undoneAt: null }, select: { id: true } });
  await officer.undoDashboardRefundAnswer({ operationId: debt.id, stripeRefundId: refund.id, answerId: live.id, actingMemberId: names.officerId });
};
const paidByBank = async (paid: Paid, debt: { id: string }, amountCents = OWED, rest: "club-keeps" | "still-owed" = "still-owed", warned?: number) => {
  await dead(debt.id);
  const owed = await stillOwed(paid, debt.id);
  // What the list warns of just before, unless the officer opened it earlier (`warned`).
  const expectedMayHavePaidCents = warned ?? (await anotherWay.listDeadCardRefunds()).find((row) => row.operationId === debt.id)?.refundsMayHavePaidCents ?? 0;
  await anotherWay.closeCardRefundPaidAnotherWay({ operationId: debt.id, amountCents, expectedOwedCents: owed, expectedMayHavePaidCents, note: "Bank transfer, ref RACE 1203", actingMemberId: names.officerId, ...(amountCents === owed ? { paidBack: "full" as const } : { paidBack: "partial" as const, rest }) });
};

const HAND = 5_000;
const REST = OWED - HAND;
const keyOf = (debt: Owed, cents: number, charge = debt.charge) => `modify_dates_refund_${debt.id}_${charge.id}_${cents}`;

/** One card payment, and a card refund that failed once and waits for its retry. */
async function owedOne(cents = OWED) {
  const paid = await paidByCard();
  const provider = stripe(paid);
  const a = await owes(paid, "A", 0, cents);
  await waits(a);
  return { paid, provider, a };
}
/** A superseded payment's refund of $80.00 out of the other charge, which keeps no plan; it failed once and waits for its retry. */
async function owesSuperseded(paid: Paid) {
  const { id: chargeId, intentId } = paid.other;
  const key = buildSupersededPaymentRefundRecoveryIdempotencyKey(chargeId, intentId);
  const { id } = await db.paymentRecoveryOperation.create({ data: {
    type: "REFUND_SUPERSEDED_PAYMENT", bookingId: paid.id, paymentId: paid.paymentId, paymentTransactionId: chargeId, paymentIntentId: intentId, amountCents: OWED,
    idempotencyKey: key, nextRetryAt: null, createdAt: new Date(seconds(0) * 1000),
  } });
  const s = { id, cents: OWED, charge: paid.other };
  await waits(s);
  return { s, key };
}
/** The runner reaches the row at that minute and holds it on these hand-made refunds: Stripe is asked for nothing. */
async function heldAt(minute: number, provider: Provider, debt: { id: string }, refunds: Stripe.Refund[]) {
  clock(minute);
  const asked = provider.asked.length;
  expect(await run(debt)).toBe("failed");
  expect(provider.asked).toHaveLength(asked);
  const { status, lastError } = await rowOf(debt.id);
  expect([status, refundsToCheckIn(lastError).sort()]).toEqual(["FAILED", refunds.map(({ id }) => id).sort()]);
  await changedAt(debt, minute);
}
/** When the row was last written, on the case's own clock. */
const changedAt = (debt: { id: string }, minute: number) => db.paymentRecoveryOperation.update({ where: { id: debt.id }, data: { updatedAt: new Date(seconds(minute) * 1000) } });
/** $80.00 owed, $50.00 refunded by hand after it, and the row held on it. The officer then looks at minute 60. */
async function heldOnFifty(charge?: "other") {
  const made = await owedOne();
  const x = made.provider.dashboard("X", 2, HAND, charge ? made.paid.other : made.paid.charge);
  clock(3);
  await webhook(made.paid, [x], charge ? made.paid.other : made.paid.charge);
  await heldAt(4, made.provider, made.a, [x]);
  clock(60);
  return { ...made, x };
}
/** $80.00 and $80.00 owed, one hand-made refund of `cents` for both, and both held on it. */
async function bothHeldOn(cents: number) {
  const paid = await paidByCard();
  const provider = stripe(paid);
  const [a, b] = [await owes(paid, "A", 0), await owes(paid, "B", 1)];
  await waits(a);
  await waits(b);
  const x = provider.dashboard("X", 2, cents);
  clock(3);
  await webhook(paid, [x]);
  await heldAt(4, provider, a, [x]);
  await heldAt(5, provider, b, [x]);
  clock(60);
  return { paid, provider, a, b, x };
}
/** The answer's own send never starts: the process stops as its transaction commits. */
const stopsAfterCommit = () => vi.spyOn(recovery, "runPaymentRecoveryOperationNow").mockImplementationOnce(async () => "failed");
const appRefunds = (provider: Provider) => provider.kept.filter((each) => each.metadata?.[REFUND_SLICE_KEY_METADATA]).map((each) => each.amount);
/** $50.00 by hand and $30.00 by the app, once, under the key its own cents build; nothing is owed and the row is closed. */
async function expectRestSentOnce(paid: Paid, provider: Provider, a: Owed) {
  expect([provider.out(), appRefunds(provider)]).toEqual([OWED, [REST]]);
  expect(new Set(provider.asked)).toEqual(new Set([keyOf(a, REST)]));
  expect([(await rowOf(a.id)).status, await stillOwed(paid, a.id)]).toEqual(["SUCCEEDED", 0]);
  expect((await db.payment.findUniqueOrThrow({ where: { id: paid.paymentId }, select: { refundedAmountCents: true } })).refundedAmountCents).toBe(OWED);
}

(RUN ? describe : describe.skip)("the rest of a card refund an officer says was part repaid by hand, on PostgreSQL (ALP-1203)", { timeout: 60_000 }, () => {
  let found: Date;
  let restoreBudget: () => void = () => {};
  beforeAll(async () => {
    const url = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
    assertSafeRaceDbUrl(url, "ALP-1203 card refund part repaid");
    process.env.DATABASE_URL = url;
    ({ prisma: db } = await import("@/lib/prisma"));
    store = await import("@/lib/card-refund-dashboard-answer-store");
    deadRow = await import("@/lib/card-refund-dead-row");
    deadRowActions = await import("@/lib/card-refund-dead-row-actions");
    transactions = await import("@/lib/payment-transactions");
    recovery = await import("@/lib/payment-recovery");
    notes = await import("@/lib/recorded-card-refund-notes");
    clubFormat = await import("@/lib/club-format-settings");
    anotherWay = await import("@/lib/card-refund-paid-another-way");
    figures = await import("@/lib/payment-net-collected");
    officer = await import("@/lib/card-refund-dashboard-answer-officer");
    keys = await import("@/lib/payment-recovery-keys");
    lateCapture = await import("@/lib/late-capture-refund-credit-note");
    outbox = await import("@/lib/xero-operation-outbox");
    bookingEmail = await import("@/lib/email/booking");
    waitingList = await import("@/lib/card-refund-answers-waiting");
    const rows = await db.$queryRaw<Array<{ finished_at: Date | null }>>`
      SELECT "finished_at" FROM "_prisma_migrations" WHERE "migration_name" IN (${LEDGER_MIGRATION}, ${CUTOFF_MIGRATION})`;
    if (rows.length !== 2 || rows.some((row) => row.finished_at === null)) {
      throw new Error("The race database lacks the refund ledger migrations: run prisma migrate deploy against it first.");
    }
    startSeconds = Math.max(...rows.map((row) => Math.floor(row.finished_at!.getTime() / 1000))) + 3_600;
    await cleanHistories(db, PREFIX);
    await seedHistoryFixtures(db, PREFIX);
  }, 60_000);
  // The race harness runs many suites on one clock, so each case hands back the instant it found.
  beforeEach(() => {
    found = new Date();
    clock(0);
    restoreBudget = raiseRaceTransactionBudget(db);
  });
  afterEach(async () => {
    restoreBudget();
    vi.setSystemTime(found);
    vi.restoreAllMocks();
    resetStripeRaceHooks();
    await db.cancellationPolicy.deleteMany({ where: { lodgeId: names.lodgeId } });
  });
  afterAll(async () => {
    if (!db) return;
    await db.alertCooldown.deleteMany({ where: { key: { contains: PREFIX } } });
    await cleanHistories(db, PREFIX);
  }, 60_000);
  describe("$80.00 owed and $50.00 repaid by hand: the app sends the $30.00 left", () => {
    it("sends exactly the rest, on the answer", async () => {
      const { paid, provider, a, x } = await heldOnFifty();
      await answer(paid, a, x);
      await expectRestSentOnce(paid, provider, a);
      expect(provider.asked).toHaveLength(1);
    });

    it("never sends it again: a later run of the row does nothing", async () => {
      const { paid, provider, a, x } = await heldOnFifty();
      await answer(paid, a, x);
      expect(await run(a)).toBe("not-claimed");
      await expectRestSentOnce(paid, provider, a);
    });

    it("the process stops after the answer commits: the row is queued for the rest and the next run sends it", async () => {
      const { paid, provider, a, x } = await heldOnFifty();
      stopsAfterCommit();
      await answer(paid, a, x);
      expect([provider.asked, await stillOwed(paid, a.id)]).toEqual([[], REST]);
      expect(await rowOf(a.id)).toMatchObject({ status: "PENDING", lastError: releasedByAnswersAbout([x.id]) });
      expect(await run(a)).toBe("succeeded");
      await expectRestSentOnce(paid, provider, a);
    });

    it("the process stops after the claim: the stale row is handed back and the next run sends it once", async () => {
      const { paid, provider, a, x } = await heldOnFifty();
      stopsAfterCommit();
      await answer(paid, a, x);
      await db.paymentRecoveryOperation.update({ where: { id: a.id }, data: { status: "PROCESSING", attempts: 1, processingStartedAt: new Date(seconds(61) * 1000) } });
      clock(100);
      await db.paymentRecoveryOperation.updateMany({ where: { id: a.id, status: "PROCESSING" }, data: { status: "FAILED", processingStartedAt: null } });
      expect(await run(a)).toBe("succeeded");
      await expectRestSentOnce(paid, provider, a);
    });

    it.each([["before", false], ["after", true]] as const)("the reply is lost %s its webhook records the refund: the next run closes on it and asks for nothing more", async (_what, recorded) => {
      const { paid, provider, a, x } = await heldOnFifty();
      provider.answers.lost = 1;
      await answer(paid, a, x);
      expect([appRefunds(provider), (await rowOf(a.id)).status]).toEqual([[REST], "FAILED"]);
      if (recorded) await webhook(paid, provider.kept);
      clock(120);
      expect(await run(a)).toBe("succeeded");
      await expectRestSentOnce(paid, provider, a);
    });

    it("two workers at once: one sends it", async () => {
      const { paid, provider, a, x } = await heldOnFifty();
      stopsAfterCommit();
      await answer(paid, a, x);
      await db.paymentRecoveryOperation.update({ where: { id: a.id }, data: { nextRetryAt: new Date(startSeconds * 1000) } });
      const format = await clubFormat.getClubFormat();
      const outcomes = await Promise.all([0, 1].map(() => recovery.runPaymentRecoveryOperationNow(a.id, format)));
      expect(outcomes.sort()).toEqual(["not-claimed", "succeeded"]);
      await expectRestSentOnce(paid, provider, a);
    });

    it("two officers answer at once: one answer stands and the rest is sent once", async () => {
      const { paid, provider, a, x } = await heldOnFifty();
      const outcomes = await Promise.allSettled([answer(paid, a, x), answer(paid, a, x)]);
      expect(outcomes.map((each) => each.status).sort()).toEqual(["fulfilled", "rejected"]);
      await expectRestSentOnce(paid, provider, a);
    });

    it("Stripe made the whole $80.00 after all, and the answer finds it: nothing is sent and the row names it", async () => {
      const { paid, provider, a, x } = await heldOnFifty();
      const late = provider.app("late", 3, OWED, keyOf(a, OWED));
      await answer(paid, a, x);
      expect([provider.asked, provider.out()]).toEqual([[], OWED + HAND]);
      const { status, lastError } = await rowOf(a.id);
      expect([status, refundsToCheckIn(lastError)]).toEqual(["FAILED", [late.id]]);
    });

    it("Stripe made the whole $80.00 after all, and the runner finds it: nothing is sent and the row names it", async () => {
      const { paid, provider, a, x } = await heldOnFifty();
      stopsAfterCommit();
      await answer(paid, a, x);
      const late = provider.app("late", 3, OWED, keyOf(a, OWED));
      expect(await run(a)).toBe("failed");
      expect([provider.asked, provider.out()]).toEqual([[], OWED + HAND]);
      const { status, lastError } = await rowOf(a.id);
      expect([status, refundsToCheckIn(lastError)]).toEqual(["FAILED", [late.id]]);
    });
  });

  /** The question is asked again, and the row is held on that refund, owing what it did with the plan it had. */
  async function expectAskedAgain(paid: Paid, debt: { id: string }, refund: Stripe.Refund, plan: unknown, cents = OWED) {
    const row = await rowOf(debt.id);
    expect([row.status, row.allocationPlan]).toEqual(["FAILED", plan]);
    expect(refundsToCheckIn(row.lastError)).toContain(refund.id);
    expect(await stillOwed(paid, debt.id)).toBe(cents);
    expect(await questions(refund)).toMatchObject([{ answered: false }]);
  }
  const questions = (refund: Stripe.Refund) => db.cardRefundDashboardAnswer.findMany({ where: { stripeRefundId: refund.id, undoneAt: null }, select: { answered: true, sliceIndex: true, paymentRecoveryOperationId: true } });
  const planOf = async (id: string) => (await rowOf(id)).allocationPlan;

  describe("a debt carried to another row", () => {
    it.each([true, false])("an answer after Undo pays the open debt once, same debt: %s", async (same) => {
      const { paid, provider, a, b, x } = await bothHeldOn(10_000);
      stopsAfterCommit();
      await answer(paid, a, x);
      await undo(b, x);
      clock(91);
      await answer(paid, b, x, { debt: same ? a : b });
      expect(provider.out() + await owedOnPayment(paid)).toBe(16_000);
      expect(appRefunds(provider)).toEqual(same ? [6_000] : []);
    });

    it.each([
      ["still-owed", 10_000, 1_000], ["club-keeps", HAND, 6_000], ["still-owed", HAND, 6_000],
    ] as const)("a bank close (%s), then %i by hand sends exactly %i", async (rest, hand, sent) => {
      const { paid, provider, a, b, x } = await bothHeldOn(hand);
      await paidByBank(paid, a, HAND, rest);
      await answer(paid, b, x, { debt: a, told: sent });
      expect(appRefunds(provider)).toEqual([sent]);
      expect(HAND + provider.out() + await owedOnPayment(paid)).toBe(16_000);
    });
  });

  // One row owes $70.00 and $20.00, another $70.00 before it. The officer is asked about a $70.00 refund made by hand, which counts on
  // the first by its amount, so a bank payment of $20.00 closes that row before the answer.
  describe("a bank payment closes a row while the officer is still asked about a refund counted on it", () => {
    const [LEFT, BANK] = [7_000, 2_000];
    /** Both rows wait on the refund, and the bank payment of $20.00 has closed the first. */
    async function closedOnTheRefund() {
      const paid = await paidByCard();
      const provider = stripe(paid);
      const r = await owes(paid, "R", 0, LEFT);
      const f = await owes(paid, "F", 1, LEFT + BANK);
      const plan = [LEFT, BANK].map((amountCents) => ({ paymentTransactionId: paid.charge.id, amountCents }));
      await db.paymentRecoveryOperation.update({ where: { id: f.id }, data: { allocationPlan: plan } });
      await waits(r);
      await waits(f);
      const x = provider.dashboard("X", 2, LEFT);
      clock(3);
      await webhook(paid, [x]);
      expect(await questions(x)).toEqual([{ answered: false, sliceIndex: null, paymentRecoveryOperationId: null }]);
      await heldAt(4, provider, r, [x]);
      clock(10);
      await paidByBank(paid, f, BANK);
      const named = [{ ...plan[0], countedAtClose: x.id }, plan[1]];
      expect(await planOf(f.id)).toEqual(named);
      clock(60);
      return { paid, provider, r, f, x, plan, named };
    }
    it.each([
      ["repaid that row", (f: Owed) => ({ debt: f })],
      ["repaid none of them", () => ({ paysNone: true })],
    ] as const)("MUTATION: the refund %s, as the officer answers then: the other is sent what is left of it, and no more; that it repaid the other is refused", async (_what, says) => {
      const { paid, provider, r, f, x, named } = await closedOnTheRefund();
      await expect(answer(paid, r, x, { debt: r })).rejects.toMatchObject({ status: 409, message: expect.stringContaining("already paid another card refund") });
      expect([appRefunds(provider), await stillOwed(paid, r.id)]).toEqual([[], LEFT]);
      await answer(paid, r, x, { ...says(f), told: LEFT });
      expect(appRefunds(provider)).toEqual([LEFT]);
      expect([await stillOwed(paid, r.id), (await rowOf(r.id)).status]).toEqual([0, "SUCCEEDED"]);
      expect(await planOf(f.id)).toEqual(named);
    });

    it.each([["names the refund", false], ["was made by an earlier release and names none", true]])("MUTATION: the refund repaid that row, and then fails: its $70.00 is owed again once, for a person to settle (the close %s)", async (_what, earlier) => {
      const { paid, provider, r, f, x, plan } = await closedOnTheRefund();
      if (earlier) await db.paymentRecoveryOperation.update({ where: { id: f.id }, data: { allocationPlan: plan } });
      await answer(paid, r, x, { debt: f, told: LEFT });
      await expect(undo(f, x)).rejects.toMatchObject({ status: 409 });
      expect([appRefunds(provider), await owedOnPayment(paid)]).toEqual([[LEFT], 0]);

      clock(90);
      await fails(paid, provider, x.id);
      await fails(paid, provider, x.id);
      const raised = await db.paymentRecoveryOperation.findUniqueOrThrow({ where: { idempotencyKey: keys.buildCardRefundFailedLaterRecoveryKey(x.id) } });
      expect(raised).toMatchObject({ attempts: 5, amountCents: LEFT, allocationPlan: [{ paymentTransactionId: paid.charge.id, amountCents: LEFT, madeByOperationId: f.id }] });
      expect([await owedOnPayment(paid), await stillOwed(paid, raised.id)]).toEqual([LEFT, LEFT]);
      expect([await recovery.runPaymentRecoveryOperationNow(raised.id, await clubFormat.getClubFormat()), appRefunds(provider)]).toEqual(["not-claimed", [LEFT]]);
    });

    it("MUTATION: an attempt that read the plan before the close still marks the refund Stripe made for it", async () => {
      const { paid, f, plan, named } = await closedOnTheRefund();
      const { refundPlanOrRetryRefusals } = await import("@/lib/refused-card-refund-retry");
      const operation = await db.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: f.id } });
      const late = { status: "succeeded", slice: plan[1]!, refundId: "re_late", paymentIntentId: paid.charge.intentId };
      await refundPlanOrRetryRefusals({ operation, plan, format: await clubFormat.getClubFormat(), refund: async () => ({ refunds: [late] }) });
      expect(await planOf(f.id)).toEqual([named[0], { ...named[1], madeRefundId: "re_late" }]);
      expect((await rowOf(f.id)).status).toBe("SUCCEEDED");
    });
  });

  describe("undoing the answer", () => {
    it("before the rest is sent: the $80.00 is owed again under its own key, and goodwill then sends it", async () => {
      const { paid, provider, a, x } = await heldOnFifty();
      const before = await planOf(a.id);
      stopsAfterCommit();
      await answer(paid, a, x);
      await undo(a, x);
      await expectAskedAgain(paid, a, x, before);
      await answer(paid, a, x, { paysNone: true });
      expect([provider.asked, provider.out(), await stillOwed(paid, a.id)]).toEqual([[keyOf(a, OWED)], OWED + HAND, 0]);
    });

    it("refused while the rest is being sent, after it went, and while nobody knows whether it did", async () => {
      const { paid, provider, a, x } = await heldOnFifty();
      stopsAfterCommit();
      await answer(paid, a, x);
      const as = (data: object) => db.paymentRecoveryOperation.update({ where: { id: a.id }, data });
      await as({ status: "PROCESSING" });
      await expect(undo(a, x)).rejects.toThrow("being sent");
      await as({ status: "PENDING" });
      provider.answers.lost = 1;
      expect(await run(a)).toBe("failed");
      await expect(undo(a, x)).rejects.toThrow("does not yet know whether it did");
      expect(await run(a)).toBe("succeeded");
      await expect(undo(a, x)).rejects.toThrow("$30.00 has already gone back to the card, so this answer cannot be undone.");
      await expectRestSentOnce(paid, provider, a);
      expect(await questions(x)).toMatchObject([{ answered: true }]);
    });

    it("once the runner held the rest on a later refund, only while Stripe shows nothing under the rest's key", async () => {
      const { paid, provider, a, x } = await heldOnFifty();
      const before = await planOf(a.id);
      stopsAfterCommit();
      await answer(paid, a, x);
      const y = provider.dashboard("Y", 61, 1_000);
      clock(62);
      await webhook(paid, [y]);
      expect(await run(a)).toBe("failed");
      expect([provider.asked, refundsToCheckIn((await rowOf(a.id)).lastError)]).toEqual([[], [y.id]]);
      const own = provider.app("rest", 63, REST, keyOf(a, REST));
      await expect(undo(a, x)).rejects.toThrow("$30.00 has already gone back to the card");
      provider.kept.splice(provider.kept.indexOf(own), 1);
      stripeRaceHooks.listRefunds = vi.fn(async () => { throw new Error("Stripe is down"); });
      await expect(undo(a, x)).rejects.toThrow("could not be read just now");
      stripeRaceHooks.listRefunds = vi.fn(async (intentId: string) => provider.kept.filter((each) => each.payment_intent === intentId));
      await undo(a, x);
      await expectAskedAgain(paid, a, x, before);
      expect(refundsToCheckIn((await rowOf(a.id)).lastError).sort()).toEqual([x.id, y.id].sort());
    });

    it("the answers about two refunds cut one card refund: undoing the first leaves the second's piece, and its answer still names it", async () => {
      const { paid, provider, a } = await owedOne();
      const [x, y] = [provider.dashboard("X", 2, HAND), provider.dashboard("Y", 3, 2_000)];
      clock(4);
      await webhook(paid, [x, y]);
      await heldAt(5, provider, a, [x, y]);
      clock(60);
      stopsAfterCommit();
      await answer(paid, a, x);
      expect(await rowOf(a.id)).toMatchObject({ status: "FAILED" });
      await answer(paid, a, y);
      expect([(await rowOf(a.id)).status, await stillOwed(paid, a.id)]).toEqual(["PENDING", 1_000]);
      await undo(a, x);
      const row = await rowOf(a.id);
      expect([row.status, refundsToCheckIn(row.lastError), await stillOwed(paid, a.id)]).toEqual(["FAILED", [x.id], 6_000]);
      const [named] = await questions(y);
      expect((row.allocationPlan as Array<{ madeRefundId?: string; amountCents: number }>)[named!.sliceIndex!]).toMatchObject({ madeRefundId: y.id, amountCents: 2_000 });
      // What the second refund cut still waits its 30 minutes, which the Undo began again.
      await changedAt(a, 60);
      clock(70);
      expect(await answer(paid, a, x, { paysNone: true })).toMatchObject([{ kind: "release", sendCents: 6_000, sendAt: new Date(seconds(90) * 1000) }]);
      expect(provider.asked).toEqual([]);
      clock(90);
      expect(await recovery.runPaymentRecoveryOperationNow(a.id, await clubFormat.getClubFormat())).toBe("succeeded");
      expect([provider.asked, await stillOwed(paid, a.id), provider.out()]).toEqual([[keyOf(a, 6_000)], 0, OWED + HAND]);
    });

    it("goodwill, while the whole refund waits in the queue: it is held again and nothing is sent", async () => {
      const { paid, provider, a, x } = await heldOnFifty();
      const before = await planOf(a.id);
      stopsAfterCommit();
      await answer(paid, a, x, { paysNone: true });
      expect((await rowOf(a.id)).status).toBe("PENDING");
      await undo(a, x);
      await expectAskedAgain(paid, a, x, before);
      expect(provider.asked).toEqual([]);
    });

    it("goodwill, after a try Stripe turned away: it is held again, and goodwill once more sends it once", async () => {
      const { paid, provider, a, x } = await heldOnFifty();
      const before = await planOf(a.id);
      stopsAfterCommit();
      await answer(paid, a, x, { paysNone: true });
      provider.answers.down = true;
      expect(await run(a)).toBe("failed");
      await undo(a, x);
      await expectAskedAgain(paid, a, x, before);
      expect(await run(a)).toBe("not-claimed");
      provider.answers.down = false;
      await answer(paid, a, x, { paysNone: true });
      expect([provider.asked, provider.out(), await stillOwed(paid, a.id)]).toEqual([[keyOf(a, OWED)], OWED + HAND, 0]);
    });

    it("goodwill for two card refunds, one tried since: undone from the other, both are held again and nothing is sent", async () => {
      const { paid, provider, a, b, x } = await bothHeldOn(HAND);
      stopsAfterCommit();
      stopsAfterCommit();
      await answer(paid, a, x, { paysNone: true });
      provider.answers.down = true;
      expect(await run(b)).toBe("failed");
      expect(await rowOf(b.id)).toMatchObject({ status: "FAILED", lastError: expect.not.stringContaining(x.id) }); // the try took the words that named the refund
      await undo(a, x);
      provider.answers.down = false;
      for (const debt of [a, b]) {
        expect(refundsToCheckIn((await rowOf(debt.id)).lastError)).toEqual([x.id]);
        expect(await run(debt)).toBe("not-claimed");
      }
      expect([provider.asked, await owedOnPayment(paid)]).toEqual([[], 2 * OWED]);
    });

    it("a try that begins and ends as the Undo is written: the Undo is refused, and the try's own words stand", async () => {
      const { paid, provider, a, x } = await heldOnFifty();
      stopsAfterCommit();
      await answer(paid, a, x, { paysNone: true });
      provider.answers.down = true;
      expect(await run(a)).toBe("failed");
      const hold = recovery.markPaymentRecoveryOperationFailed;
      vi.spyOn(recovery, "markPaymentRecoveryOperationFailed").mockImplementationOnce(async (args) => {
        await db.paymentRecoveryOperation.update({ where: { id: a.id }, data: { attempts: { increment: 1 }, lastError: "socket hang up" } });
        return hold(args);
      });
      await expect(undo(a, x)).rejects.toMatchObject({ status: 409 });
      expect([(await rowOf(a.id)).lastError, await questions(x)]).toEqual(["socket hang up", [expect.objectContaining({ answered: true })]]);
      await undo(a, x);
      expect(refundsToCheckIn((await rowOf(a.id)).lastError)).toEqual([x.id]);
    });

    it("goodwill, after a try whose reply was lost: it is held again, still says Stripe may have made it, and is never sent twice", async () => {
      const { paid, provider, a, x } = await heldOnFifty();
      stopsAfterCommit();
      await answer(paid, a, x, { paysNone: true });
      provider.answers.lost = 1;
      expect(await run(a)).toBe("failed");
      await undo(a, x);
      const { status, lastError } = await rowOf(a.id);
      expect([status, refundsToCheckIn(lastError)]).toEqual(["FAILED", [x.id]]);
      expect(lastError).toContain(STRIPE_MAY_HAVE_REFUNDED_BEFORE);
      await answer(paid, a, x, { paysNone: true });
      await run(a);
      expect(provider.out()).toBe(OWED + HAND);
    });

    it("a card refund Stripe gave up on, never held: the $80.00 is owed on it again, and nothing is sent", async () => {
      const { paid, provider, a } = await owedOne();
      const before = await planOf(a.id);
      await dead(a.id);
      const x = provider.dashboard("X", 2, HAND);
      clock(3);
      await webhook(paid, [x]);
      clock(60);
      expect(await answer(paid, a, x)).toMatchObject([{ kind: "marked", sendCents: 0 }]);
      expect([(await rowOf(a.id)).status, await stillOwed(paid, a.id)]).toEqual(["FAILED", REST]);
      await undo(a, x);
      expect([(await rowOf(a.id)).status, await planOf(a.id), await stillOwed(paid, a.id), provider.asked]).toEqual(["FAILED", before, OWED, []]);
      expect(await questions(x)).toMatchObject([{ answered: false }]);
    });

    it("goodwill, undone from another card refund that is queued: that one is not held, for the answer never let it go", async () => {
      const { paid, provider, a, x } = await heldOnFifty();
      const other = await owes(paid, "other", 50);
      await answer(paid, a, x, { paysNone: true });
      await db.paymentRecoveryOperation.update({ where: { id: other.id }, data: { nextRetryAt: new Date(seconds(600) * 1000) } });
      await undo(other, x);
      expect([(await rowOf(other.id)).status, (await rowOf(other.id)).lastError, provider.asked]).toEqual(["PENDING", null, [keyOf(a, OWED)]]);
    });

    it("a row of the payment that is no card refund is refused", async () => {
      const { paid, a, x } = await heldOnFifty();
      stopsAfterCommit();
      await answer(paid, a, x, { paysNone: true });
      const { id } = await db.paymentRecoveryOperation.create({ data: { type: "CANCEL_PAYMENT_INTENT", bookingId: paid.id, paymentId: paid.paymentId, paymentIntentId: paid.other.intentId, amountCents: 1, idempotencyKey: `cancel-${paid.id}`, nextRetryAt: new Date(seconds(600) * 1000) } });
      await expect(undo({ id, cents: 0, charge: paid.other }, x)).rejects.toThrow("no recorded match");
      expect(await db.paymentRecoveryOperation.findUniqueOrThrow({ where: { id }, select: { status: true, lastError: true } })).toEqual({ status: "PENDING", lastError: null });
    });

    it("a superseded payment's refund that kept no plan keeps none again", async () => {
      const paid = await paidByCard();
      const provider = stripe(paid);
      const { s, key } = await owesSuperseded(paid);
      const x = provider.dashboard("X", 2, HAND);
      clock(3);
      await webhook(paid, [x]);
      await heldAt(4, provider, s, [x]);
      clock(60);
      stopsAfterCommit();
      await answer(paid, s, x);
      expect(await stillOwed(paid, s.id)).toBe(REST);
      await undo(s, x);
      await expectAskedAgain(paid, s, x, null);
      clock(91); // the Undo wrote the row, so its rest waits for thirty minutes more
      await answer(paid, s, x);
      expect([provider.asked, provider.out(), await stillOwed(paid, s.id)]).toEqual([[`${key}_${paid.other.id}_${REST}`], OWED, 0]);
    });

    it("a refund that closed one card refund and paid part of the next: the first is owed again on a row nothing sends, the second whole", async () => {
      const { paid, provider, a, b, x } = await bothHeldOn(10_000);
      const before = await planOf(b.id);
      stopsAfterCommit();
      await answer(paid, a, x);
      expect([(await rowOf(a.id)).status, (await rowOf(b.id)).status, await stillOwed(paid, b.id)]).toEqual(["SUCCEEDED", "PENDING", 6_000]);
      await undo(b, x);
      await expectAskedAgain(paid, b, x, before);
      expect((await rowOf(a.id)).status).toBe("SUCCEEDED");
      const again = await db.paymentRecoveryOperation.findMany({ where: { paymentId: paid.paymentId, id: { notIn: [a.id, b.id] } }, select: { id: true, amountCents: true, status: true, attempts: true } });
      expect(again).toMatchObject([{ amountCents: OWED, status: "PENDING", attempts: 5 }]);
      expect([await stillOwed(paid, again[0]!.id), await owedOnPayment(paid), provider.asked]).toEqual([OWED, 2 * OWED, []]);
    });

    it("a refund that closed two card refunds: each is owed again once, on a row of its own", async () => {
      const { paid, provider, a, b, x } = await bothHeldOn(2 * OWED);
      await answer(paid, a, x);
      expect([(await rowOf(a.id)).status, (await rowOf(b.id)).status, provider.asked]).toEqual(["SUCCEEDED", "SUCCEEDED", []]);
      await undo(a, x);
      const again = await db.paymentRecoveryOperation.findMany({ where: { paymentId: paid.paymentId, id: { notIn: [a.id, b.id] } }, select: { id: true, amountCents: true, idempotencyKey: true } });
      expect(again.map(({ amountCents }) => amountCents)).toEqual([OWED, OWED]);
      expect(await owedOnPayment(paid)).toBe(2 * OWED);
      expect(await questions(x)).toMatchObject([{ answered: false }]);
    });
  });

  describe("the hand-made refund fails after its answer", () => {
    const raised = (paid: Paid) => db.paymentRecoveryOperation.findMany({ where: { paymentId: paid.paymentId, idempotencyKey: { startsWith: "card_refund_failed_later_" } }, select: { id: true, amountCents: true, status: true, attempts: true, lastError: true } });
    /** The $50.00 is owed again once, on a row for an officer that no run claims. */
    async function expectFiftyOwedOnce(paid: Paid, provider: Provider, x: Stripe.Refund) {
      const rows = await raised(paid);
      expect(rows).toMatchObject([{ amountCents: HAND, status: "PENDING", attempts: 5, lastError: expect.stringContaining(`Stripe reported refund ${x.id} failed. An officer had recorded it as repaying a card refund`) }]);
      expect(await run(rows[0]!)).toBe("not-claimed");
      expect([await stillOwed(paid, rows[0]!.id), provider.out()]).toEqual([HAND, REST]);
    }

    it("after the rest was sent: the $30.00 stays sent and the $50.00 is owed again once, on a row for an officer", async () => {
      const { paid, provider, a, x } = await heldOnFifty();
      await answer(paid, a, x);
      clock(120);
      await fails(paid, provider, x.id);
      await expectFiftyOwedOnce(paid, provider, x);
      await fails(paid, provider, x.id);
      await expectFiftyOwedOnce(paid, provider, x);
      expect([await owedOnPayment(paid), (await rowOf(a.id)).status]).toEqual([HAND, "SUCCEEDED"]);
    });

    it.each(["failed", "canceled"] as const)("%s while the rest is queued: the rest is still sent, alone, and the $50.00 is owed again once", async (status) => {
      const { paid, provider, a, x } = await heldOnFifty();
      stopsAfterCommit();
      await answer(paid, a, x);
      await fails(paid, provider, x.id, status);
      expect(await owedOnPayment(paid)).toBe(OWED);
      expect(await run(a)).toBe("succeeded");
      expect(provider.asked).toEqual([keyOf(a, REST)]);
      await expectFiftyOwedOnce(paid, provider, x);
      expect(await owedOnPayment(paid)).toBe(HAND);
    });

    it("while the rest is being sent: decided at once, without waiting for the send", async () => {
      const { paid, provider, a, x } = await heldOnFifty();
      stopsAfterCommit();
      await answer(paid, a, x);
      await db.paymentRecoveryOperation.update({ where: { id: a.id }, data: { status: "PROCESSING" } });
      await fails(paid, provider, x.id);
      expect(await raised(paid)).toMatchObject([{ amountCents: HAND, attempts: 5 }]);
      await db.paymentRecoveryOperation.update({ where: { id: a.id }, data: { status: "FAILED" } });
      expect(await run(a)).toBe("succeeded");
      expect(provider.asked).toEqual([keyOf(a, REST)]);
      await expectFiftyOwedOnce(paid, provider, x);
    });

    it("the runner finds it failed, before it sends the rest: the rest goes and the $50.00 waits for an officer", async () => {
      const { paid, provider, a, x } = await heldOnFifty();
      stopsAfterCommit();
      await answer(paid, a, x);
      provider.becomes(x.id, "failed");
      expect(await run(a)).toBe("succeeded");
      expect(provider.asked).toEqual([keyOf(a, REST)]);
      await expectFiftyOwedOnce(paid, provider, x);
    });

    it("it repaid the card refund in full, which closed: owed again on a row for an officer, never sent", async () => {
      const { paid, provider, a, x } = await heldOnFifty();
      const y = provider.dashboard("Y", 61, REST);
      clock(62);
      await webhook(paid, [y]);
      await answer(paid, a, x);
      await answer(paid, a, y);
      expect([(await rowOf(a.id)).status, provider.asked]).toEqual(["SUCCEEDED", []]);
      await fails(paid, provider, x.id);
      const rows = await raised(paid);
      expect(rows).toMatchObject([{ amountCents: HAND, status: "PENDING", attempts: 5 }]);
      expect(await owedOnPayment(paid)).toBe(HAND);
    });

    // The first pays first, so the second, named for it too, has cents left over that pay there once the first fails.
    it.each([["$80.00", "$80.00", OWED, OWED], ["$70.00", "$20.00", 7_000, 2_000]] as const)("MUTATION: two refunds, of %s and %s, both named for it: the second pays all it can once the first fails, and the $80.00 is owed once after both do", async (_first, _second, first, second) => {
      const { paid, provider, a } = await owedOne();
      const [x, y] = [provider.dashboard("X", 2, first), provider.dashboard("Y", 3, second)];
      clock(4);
      await webhook(paid, [x, y]);
      await heldAt(5, provider, a, [x, y]);
      clock(60);
      await answer(paid, a, x);
      await answer(paid, a, y);
      expect([(await rowOf(a.id)).status, provider.asked, await owedOnPayment(paid)]).toEqual(["SUCCEEDED", [], 0]);

      clock(90);
      await fails(paid, provider, x.id);
      await fails(paid, provider, x.id);
      expect([await owedOnPayment(paid), (await raised(paid)).map((row) => row.amountCents)]).toEqual([OWED - second, second === OWED ? [] : [OWED - second]]);
      const plan = (await planOf(a.id)) as { amountCents: number; madeRefundId?: string }[];
      const marked = (refund: Stripe.Refund) => plan.reduce((cents, slice) => (slice.madeRefundId === refund.id ? cents + slice.amountCents : cents), 0);
      expect([marked(x), marked(y)]).toEqual([OWED - second, second]);
      const live = await db.cardRefundDashboardAnswer.findMany({ where: { stripeRefundId: { in: [x.id, y.id] }, undoneAt: null }, select: { stripeRefundId: true, sliceIndex: true } });
      expect(live.map((each) => [each.stripeRefundId, plan[each.sliceIndex!]?.madeRefundId])).toEqual([[y.id, y.id]]);

      clock(120);
      await fails(paid, provider, y.id);
      await fails(paid, provider, y.id);
      expect([await owedOnPayment(paid), (await raised(paid)).reduce((cents, row) => cents + row.amountCents, 0), provider.asked]).toEqual([OWED, OWED, []]);
    });

    it("it paid two card refunds: what it paid of both is owed again once, and the second's rest still goes", async () => {
      const { paid, provider, a, b, x } = await bothHeldOn(10_000);
      stopsAfterCommit();
      await answer(paid, a, x);
      await fails(paid, provider, x.id);
      expect(await raised(paid)).toMatchObject([{ amountCents: 10_000, status: "PENDING", attempts: 5 }]);
      expect(await owedOnPayment(paid)).toBe(2 * OWED);
      expect(await run(b)).toBe("succeeded");
      expect([provider.asked, provider.out(), await owedOnPayment(paid)]).toEqual([[keyOf(b, 6_000)], 6_000, 10_000]);
    });

    describe("another refund, named for another card refund, has cents to spare", () => {
      const cents = (rows: { amountCents: number }[]) => rows.map((row) => row.amountCents);
      /** The cents a row's plan says each of these refunds paid of it. */
      const marks = async (id: string, refunds: Stripe.Refund[]) => {
        const plan = (await planOf(id)) as { amountCents: number; madeRefundId?: string }[];
        return refunds.map((refund) => plan.reduce((sum, slice) => (slice.madeRefundId === refund.id ? sum + slice.amountCents : sum), 0));
      };
      /** $50.00 the app paid, and $30.00 that waits for its retry. */
      async function paidAndWaiting(raisedAt = 1) {
        const paid = await paidByCard();
        const provider = stripe(paid);
        const a = await owes(paid, "A", 0, HAND);
        expect(await run(a)).toBe("succeeded");
        const b = await owes(paid, "B", raisedAt, REST);
        await waits(b);
        return { paid, provider, a, b, sent: [...provider.asked] };
      }
      /** H0, $20.00, is answered as the $30.00 and H1, $50.00, as the $50.00: the $30.00 closes on H0 and $10.00 of H1. */
      async function closedOnBoth() {
        const made = await paidAndWaiting();
        const { paid, provider, a, b } = made;
        const [h0, h1] = [provider.dashboard("H0", 2, 2_000), provider.dashboard("H1", 3, HAND)];
        clock(4);
        await webhook(paid, [h0, h1]);
        await heldAt(5, provider, b, [h0, h1]);
        clock(60);
        await answer(paid, b, h0);
        await answer(paid, b, h1, { debt: a });
        expect([(await rowOf(b.id)).status, await marks(b.id, [h0, h1]), await owedOnPayment(paid)]).toEqual(["SUCCEEDED", [2_000, 1_000], 0]);
        return { ...made, h0, h1 };
      }

      it("MUTATION: the first fails: the second pays its $20.00, no row is raised, and Stripe saying so twice changes nothing", async () => {
        const { paid, provider, b, h0, h1, sent } = await closedOnBoth();
        clock(90);
        for (let told = 0; told < 2; told++) {
          await fails(paid, provider, h0.id);
          expect([await raised(paid), await owedOnPayment(paid), await marks(b.id, [h0, h1])]).toEqual([[], 0, [0, REST]]);
        }
        clock(120);
        await fails(paid, provider, h1.id);
        expect([cents(await raised(paid)), await owedOnPayment(paid), provider.asked]).toEqual([[REST], REST, sent]);
      });

      it("MUTATION: the second's answer is undone after that: the $30.00 is owed again, once", async () => {
        const { paid, provider, b, h0, h1 } = await closedOnBoth();
        clock(90);
        await fails(paid, provider, h0.id);
        await undo(b, h1);
        expect(await owedOnPayment(paid)).toBe(REST);
      });

      it("the second was made before the $30.00 was owed: it pays there all the same, as its $10.00 did on the answer", async () => {
        const { paid, provider, a, b } = await paidAndWaiting(3);
        const [h1, h0] = [provider.dashboard("H1", 2, HAND), provider.dashboard("H0", 4, 2_000)];
        clock(5);
        await webhook(paid, [h0, h1]);
        await heldAt(6, provider, b, [h0]);
        clock(60);
        await answer(paid, b, h0);
        await answer(paid, b, h1, { debt: a });
        expect(await marks(b.id, [h0, h1])).toEqual([2_000, 1_000]);
        await fails(paid, provider, h0.id);
        expect([await raised(paid), await owedOnPayment(paid), await marks(b.id, [h0, h1])]).toEqual([[], 0, [0, REST]]);
      });

      /** The $30.00 is $20.00 paid by H0 and $10.00 as `settles` leaves it. Then H1, $50.00, is answered as the $50.00 while $5.00 more is held on it. */
      async function namedLater(settles: (made: { paid: Paid; b: Owed }) => Promise<unknown>) {
        const made = await paidAndWaiting();
        const { paid, provider, a, b } = made;
        const h0 = provider.dashboard("H0", 2, 2_000);
        clock(3);
        await webhook(paid, [h0]);
        await heldAt(4, provider, b, [h0]);
        clock(5);
        await answer(paid, b, h0);
        await settles(made);
        const c = await owes(paid, "C", 20, 500);
        await waits(c);
        const h1 = provider.dashboard("H1", 21, HAND);
        clock(22);
        await webhook(paid, [h1]);
        await heldAt(23, provider, c, [h1]);
        clock(60);
        await answer(paid, c, h1, { debt: a });
        expect([await marks(b.id, [h0, h1]), await marks(c.id, [h1])]).toEqual([[2_000, 0], [500]]);
        return { ...made, h0, h1 };
      }

      it("MUTATION: the $10.00 left of the $30.00 is still to send: it is all that is still owed", async () => {
        const { paid, provider, b, h0, h1 } = await namedLater(async () => undefined);
        await fails(paid, provider, h0.id);
        expect([await raised(paid), await owedOnPayment(paid), await marks(b.id, [h0, h1])]).toEqual([[], 1_000, [0, 2_000]]);
        expect(await db.auditLog.count({ where: { entityId: h0.id, action: "booking-payment.card-refund.failed-later-not-resent" } })).toBe(1);
      });

      it("MUTATION: the first had paid two card refunds: the second's cents pay once between them", async () => {
        const { paid, provider, a, b } = await paidAndWaiting();
        const c = await owes(paid, "C", 2, REST);
        await waits(c);
        const [h0, h1] = [provider.dashboard("H0", 3, 2 * REST), provider.dashboard("H1", 4, 4_000)];
        clock(5);
        await webhook(paid, [h0, h1]);
        await heldAt(6, provider, b, [h0, h1]);
        await heldAt(7, provider, c, [h0, h1]);
        clock(60);
        await answer(paid, b, h0);
        await answer(paid, b, h1, { debt: a });
        expect([await owedOnPayment(paid), await marks(b.id, [h0, h1]), await marks(c.id, [h0, h1])]).toEqual([0, [REST, 0], [REST, 0]]);
        await fails(paid, provider, h0.id);
        expect([cents(await raised(paid)), await owedOnPayment(paid), await marks(b.id, [h0, h1]), await marks(c.id, [h0, h1])]).toEqual([[2_000], 2_000, [0, REST], [2_000, 1_000]]);
      });

      it("MUTATION: a refund no officer has named a card refund for pays none of it", async () => {
        const { paid, provider, b } = await paidAndWaiting();
        const [h0, h1] = [provider.dashboard("H0", 2, 2_000), provider.dashboard("H1", 3, 1_000)];
        clock(4);
        await webhook(paid, [h0, h1]);
        await heldAt(5, provider, b, [h0, h1]);
        clock(60);
        await answer(paid, b, h0);
        await answer(paid, b, h1);
        const y = provider.dashboard("Y", 61, 1_000);
        clock(62);
        await webhook(paid, [y]);
        await fails(paid, provider, h0.id);
        expect([cents(await raised(paid)), await marks(b.id, [h0, h1, y])]).toEqual([[2_000], [2_000, 1_000, 0]]);
      });

      it("MUTATION: the app is sending that $10.00 now: its row is left as it is, and the $20.00 is owed again for an officer", async () => {
        const { paid, provider, b, h0, h1 } = await namedLater(async () => undefined);
        await db.paymentRecoveryOperation.update({ where: { id: b.id }, data: { status: "PROCESSING" } });
        await fails(paid, provider, h0.id);
        expect([cents(await raised(paid)), await marks(b.id, [h0, h1])]).toEqual([[2_000], [2_000, 0]]);
      });

      it("MUTATION: the bank had paid that $10.00 before the second was recorded: the $20.00 is owed again for an officer, and nothing reads as paid twice", async () => {
        const { paid, provider, b, h0, h1 } = await namedLater(({ paid: on, b: debt }) => paidByBank(on, debt, 1_000));
        await fails(paid, provider, h0.id);
        expect([await raised(paid), await owedOnPayment(paid), await marks(b.id, [h0, h1])]).toEqual([[expect.objectContaining({ amountCents: 2_000, attempts: 5 })], 2_000, [2_000, 0]]);
      });

      /** B owes $80.00 and $30.00: H0 paid the $80.00 and the $30.00 ran out of retries. Then H1 is answered as the $50.00, and $5.00 of it pays C. */
      async function exhaustedWith(ofH1: number) {
        const { paid, provider, a, b, sent } = await paidAndWaiting();
        const plan = [OWED, REST].map((amountCents) => ({ paymentTransactionId: paid.charge.id, amountCents }));
        await db.paymentRecoveryOperation.update({ where: { id: b.id }, data: { amountCents: OWED + REST, allocationPlan: plan } });
        const same = await owes(paid, "D", 1); // of one size with it, so an officer says which one H0 repaid
        await waits(same);
        const h0 = provider.dashboard("H0", 2, OWED);
        clock(3);
        await webhook(paid, [h0]);
        await heldAt(4, provider, b, [h0]);
        clock(60);
        stopsAfterCommit();
        await answer(paid, b, h0);
        expect(await run(same)).toBe("succeeded");
        await dead(b.id);
        await db.paymentRecoveryOperation.update({ where: { id: b.id }, data: { lastError: "Your card was declined." } });
        const c = await owes(paid, "C", 70, 500);
        await waits(c);
        const h1 = provider.dashboard("H1", 71, ofH1);
        clock(72);
        await webhook(paid, [h1]);
        await heldAt(73, provider, c, [h1]);
        clock(120);
        await answer(paid, c, h1, { debt: a });
        expect([await marks(b.id, [h0, h1]), await marks(c.id, [h1]), await owedOnPayment(paid)]).toEqual([[OWED, 0], [500], REST]);
        await fails(paid, provider, h0.id);
        await fails(paid, provider, h0.id);
        return { paid, b, h0, h1, sent };
      }

      it("MUTATION: the first is marked on a row that ran out of retries: the second pays its $80.00 there, and only the $30.00 is owed", async () => {
        const { paid, b, h0, h1 } = await exhaustedWith(13_500);
        expect([await raised(paid), await owedOnPayment(paid), await stillOwed(paid, b.id), await marks(b.id, [h0, h1])]).toEqual([[], REST, REST, [0, OWED]]);
      });

      it("MUTATION: and where the second has only $70.00 to spare, $10.00 of it is owed again, once, beside the $30.00", async () => {
        const { paid, b, h0, h1 } = await exhaustedWith(7_500);
        expect([cents(await raised(paid)), await owedOnPayment(paid), await stillOwed(paid, b.id), await marks(b.id, [h0, h1])]).toEqual([[1_000], 1_000 + REST, REST, [1_000, 7_000]]);
      });

      it("MUTATION: an answer undone and given again moved the debt another names to a new row: that refund's cents still pay, once", async () => {
        const paid = await paidByCard();
        const provider = stripe(paid);
        expect(await run(await owes(paid, "D0", 0))).toBe("succeeded");
        const [d1, d2] = [await owes(paid, "D1", 1), await owes(paid, "D2", 2, REST)];
        for (const debt of [d1, d2]) await waits(debt);
        const refunds = [2_000, 10_000, 13_000].map((amount, index) => provider.dashboard(`H${index}`, 3 + index, amount)) as [Stripe.Refund, Stripe.Refund, Stripe.Refund];
        const [h0, h1, h2] = refunds;
        clock(6);
        await webhook(paid, refunds);
        for (const debt of [d1, d2]) await heldAt(7, provider, debt, refunds);
        clock(60);
        await answer(paid, d2, h0);
        await answer(paid, d1, h1);
        await answer(paid, d1, h2);
        expect(await owedOnPayment(paid)).toBe(0);
        clock(90);
        await fails(paid, provider, h0.id);
        expect([await raised(paid), await owedOnPayment(paid)]).toEqual([[], 0]);
        await undo(d1, h1);
        const again = await db.paymentRecoveryOperation.findFirstOrThrow({ where: { paymentId: paid.paymentId, idempotencyKey: { startsWith: "card_refund_still_owed_" }, status: { not: "SUCCEEDED" } } });
        await answer(paid, again, h1, { debt: d1 });
        clock(120);
        await fails(paid, provider, h1.id);
        // $80.00 by the app and $130.00 by H2, of $190.00 owed.
        expect([await raised(paid), await owedOnPayment(paid)]).toEqual([[], 0]);
      });

      it("MUTATION: the app matched the first by itself: the second pays its $20.00 there too, and the app sends only the $30.00 left", async () => {
        const paid = await paidByCard();
        const provider = stripe(paid);
        expect(await run(await owes(paid, "D1", 0, HAND))).toBe("succeeded");
        const [d0, d2] = [await owes(paid, "D0", 1), await owes(paid, "D2", 2, HAND)];
        for (const debt of [d0, d2]) await waits(debt);
        const [h0, h1] = [provider.dashboard("H0", 3, HAND), provider.dashboard("H1", 4, 10_000)];
        clock(5);
        await webhook(paid, [h0, h1]);
        expect([await run(d2), await marks(d2.id, [h0])]).toEqual(["succeeded", [HAND]]);
        await heldAt(6, provider, d0, [h1]);
        clock(60);
        await answer(paid, d0, h1);
        expect(await owedOnPayment(paid)).toBe(0);
        clock(90);
        await fails(paid, provider, h0.id);
        const [row] = await raised(paid);
        expect([row, await owedOnPayment(paid), await marks(d2.id, [h0, h1])]).toEqual([expect.objectContaining({ amountCents: REST, attempts: 0 }), REST, [REST, 2_000]]);
        expect([await run(row!), await owedOnPayment(paid), appRefunds(provider)]).toEqual(["succeeded", 0, [HAND, REST]]);
      });

      it("MUTATION: and where the second has all of it to spare, nothing is owed again", async () => {
        const paid = await paidByCard();
        const provider = stripe(paid);
        const [d0, d2] = [await owes(paid, "D0", 1), await owes(paid, "D2", 2, HAND)];
        for (const debt of [d0, d2]) await waits(debt);
        const [h0, h1] = [provider.dashboard("H0", 3, HAND), provider.dashboard("H1", 4, 13_000)];
        clock(5);
        await webhook(paid, [h0, h1]);
        expect(await run(d2)).toBe("succeeded");
        await heldAt(6, provider, d0, [h1]);
        clock(60);
        await answer(paid, d0, h1);
        await fails(paid, provider, h0.id);
        await fails(paid, provider, h0.id);
        expect([await raised(paid), await owedOnPayment(paid), await marks(d2.id, [h0, h1]), provider.asked]).toEqual([[], 0, [0, HAND], []]);
      });
    });

    it("goodwill: nothing is owed for it", async () => {
      const { paid, provider, a, x } = await heldOnFifty();
      await answer(paid, a, x, { paysNone: true });
      await fails(paid, provider, x.id);
      expect([await raised(paid), await owedOnPayment(paid), provider.out()]).toEqual([[], 0, OWED]);
    });

    it("the card refund still waits for another answer: it owes the whole $80.00, and its words say that refund failed", async () => {
      const { paid, provider, a } = await owedOne();
      const [x, y] = [provider.dashboard("X", 2, HAND), provider.dashboard("Y", 3, 2_000)];
      clock(4);
      await webhook(paid, [x, y]);
      await heldAt(5, provider, a, [x, y]);
      clock(60);
      await answer(paid, a, x);
      await fails(paid, provider, x.id);
      const { status, lastError } = await rowOf(a.id);
      expect([status, await stillOwed(paid, a.id), await raised(paid)]).toEqual(["FAILED", OWED, []]);
      expect(lastError).toContain(`Stripe has since reported ${x.id} failed`);
      await answer(paid, a, y, { paysNone: true });
      expect([provider.asked, provider.out(), await owedOnPayment(paid)]).toEqual([[keyOf(a, OWED)], OWED + 2_000, 0]);
    });
  });

  describe("what each answer sends, to the cent", () => {
    /** The app sent these, the member has had that much by card, and nothing is owed or left to send. */
    async function expectSettled(paid: Paid, provider: Provider, rows: Owed[], { sent, out }: { sent: string[]; out: number }) {
      expect([provider.asked, provider.out(), await owedOnPayment(paid)]).toEqual([sent, out, 0]);
      for (const debt of rows) expect([(await rowOf(debt.id)).status, await run(debt)]).toEqual(["SUCCEEDED", "not-claimed"]);
      expect(provider.out()).toBe(out);
      expect((await db.payment.findUniqueOrThrow({ where: { id: paid.paymentId }, select: { refundedAmountCents: true } })).refundedAmountCents).toBe(out);
    }

    it("$25.00 of goodwill: the $80.00 is sent once, and the member has $105.00", async () => {
      const { paid, provider, a } = await owedOne();
      const x = provider.dashboard("X", 2, 2_500);
      clock(3);
      await webhook(paid, [x]);
      await heldAt(4, provider, a, [x]);
      clock(60);
      expect(await answer(paid, a, x, { paysNone: true, told: OWED })).toMatchObject([{ kind: "release", sendCents: OWED }]);
      await expectSettled(paid, provider, [a], { sent: [keyOf(a, OWED)], out: 10_500 });
    });

    it("$50.00 repaid it and $30.00 was goodwill: nothing after the first answer, $30.00 after the second, $110.00 in all", async () => {
      const { paid, provider, a } = await owedOne();
      const [x, y] = [provider.dashboard("X", 2, HAND), provider.dashboard("Y", 3, REST)];
      clock(4);
      await webhook(paid, [x, y]);
      await heldAt(5, provider, a, [x, y]);
      clock(60);
      expect(await answer(paid, a, x, { told: 0 })).toMatchObject([{ kind: "waits", sendCents: 0, on: [y.id] }]);
      expect([provider.asked, (await rowOf(a.id)).status]).toEqual([[], "FAILED"]);
      expect(await answer(paid, a, y, { paysNone: true, told: REST })).toMatchObject([{ kind: "part", sendCents: REST }]);
      await expectSettled(paid, provider, [a], { sent: [keyOf(a, REST)], out: 11_000 });
    });

    it("$100.00 for two held card refunds of $80.00: the first closes, $60.00 is sent for the second, $160.00 in all", async () => {
      const { paid, provider, a, b, x } = await bothHeldOn(10_000);
      expect(await answer(paid, a, x, { told: 6_000 })).toMatchObject([{ operationId: a.id, kind: "close" }, { operationId: b.id, kind: "part", sendCents: 6_000 }]);
      await expectSettled(paid, provider, [a, b], { sent: [keyOf(b, 6_000)], out: 2 * OWED });
    });

    /** Three $80.00 card refunds held on $X and $10.00 by hand; X is answered as the first, which goes on waiting for the other. */
    async function threeWaiting(ofX: number) {
      const paid = await paidByCard();
      const provider = stripe(paid);
      const [a, b, c] = [await owes(paid, "A", 0), await owes(paid, "B", 1), await owes(paid, "C", 1)];
      for (const debt of [a, b, c]) await waits(debt);
      const [x, y] = [provider.dashboard("X", 2, ofX), provider.dashboard("Y", 3, 1_000)];
      clock(4);
      await webhook(paid, [x, y]);
      for (const debt of [a, b, c]) await heldAt(5, provider, debt, [x, y]);
      clock(60);
      expect((await answer(paid, a, x)).map(({ kind }) => kind)).toEqual(["waits", "waits", "waits"]);
      const refusalOf = async (debt: Owed) => (await anotherWay.listDeadCardRefunds()).find((row) => row.operationId === debt.id)!.paidAnotherWayRefusal;
      return { paid, provider, a, b, c, x, y, refusalOf };
    }

    it("MUTATION: $100.00 answered as the first of three and still waiting: no bank payment of another is taken until every question is answered", async () => {
      const { paid, provider, a, b, c, y, refusalOf } = await threeWaiting(10_000);
      expect(await refusalOf(a)).toMatch(/^A Stripe refund already pays part of this debt\. Finish answering/);
      for (const debt of [b, c]) {
        const refusal = await refusalOf(debt);
        expect(refusal).toMatch(/came to more than that one, and what is left may pay part of this debt\. Finish answering/);
        await expect(paidByBank(paid, debt)).rejects.toMatchObject({ status: 409, message: refusal });
        await changedAt(debt, 5); // the bank payment's own step wrote it
      }
      expect(await answer(paid, a, y, { paysNone: true })).toMatchObject([{ operationId: a.id, kind: "close" }, { operationId: b.id, kind: "part", sendCents: 6_000 }, { operationId: c.id, kind: "release", sendCents: OWED }]);
      await expectSettled(paid, provider, [a, b, c], { sent: [keyOf(b, 6_000), keyOf(c, OWED)], out: 3 * OWED + 1_000 });
    });

    it("MUTATION: the refund the others still wait on fails: they are settled by the answer already given, and no bank payment is taken before that", async () => {
      const { paid, provider, a, b, c, x, y, refusalOf } = await threeWaiting(10_000);
      await fails(paid, provider, y.id);
      expect(await refusalOf(c)).toBeNull(); // X has nothing left once A and B have had theirs
      for (const debt of [a, b]) expect(await refusalOf(debt)).toMatch(/Use Record the Stripe refund on it, then Settle it by that answer\.$/);
      await expect(paidByBank(paid, b)).rejects.toMatchObject({ status: 409 });
      for (const debt of [b, c]) await changedAt(debt, 5);
      expect(await answer(paid, b, x, { debt: a })).toMatchObject([{ operationId: a.id, kind: "close" }, { operationId: b.id, kind: "part", sendCents: 6_000 }, { operationId: c.id, kind: "release", sendCents: OWED }]);
      expect([provider.out(), await owedOnPayment(paid)]).toEqual([3 * OWED, 0]);
    });

    it("MUTATION: $70.00 answered as the first of three: it leaves nothing for the others, and either can be paid by bank", async () => {
      const { paid, b, c, refusalOf } = await threeWaiting(7_000);
      expect([await refusalOf(b), await refusalOf(c)]).toEqual([null, null]);
      await paidByBank(paid, b);
      expect((await rowOf(b.id)).status).toBe("SUCCEEDED");
    });

    it("$50.00 for a superseded payment's refund that keeps no plan and waits for another answer: none of it stops a card refund owed since", async () => {
      const paid = await paidByCard();
      const provider = stripe(paid);
      const { s } = await owesSuperseded(paid);
      const [x, y] = [provider.dashboard("X", 2, HAND), provider.dashboard("Y", 3, 2_000)];
      clock(4);
      await webhook(paid, [x, y]);
      await heldAt(5, provider, s, [x, y]);
      clock(60);
      expect(await answer(paid, s, x)).toMatchObject([{ operationId: s.id, kind: "waits" }]);
      const later = await owes(paid, "later", 61);
      await waits(later);
      clock(62);
      expect(await run(later)).toBe("succeeded");
      expect([provider.asked, await stillOwed(paid, later.id), await stillOwed(paid, s.id)]).toEqual([[keyOf(later, OWED)], 0, OWED]); // nothing is taken off a row that waits
    });

    it("$80.00 made on the payment's other charge: it closes and nothing is sent", async () => {
      const paid = await paidByCard();
      const provider = stripe(paid);
      const a = await owes(paid, "A", 0);
      await waits(a);
      const x = provider.dashboard("X", 2, OWED, paid.other);
      clock(3);
      await webhook(paid, [x], paid.other);
      await heldAt(4, provider, a, [x]);
      clock(60);
      expect(await answer(paid, a, x, { told: 0 })).toMatchObject([{ kind: "close", sendCents: 0 }]);
      await expectSettled(paid, provider, [a], { sent: [], out: OWED });
    });

    it("$50.00 made on the payment's other charge: the $30.00 left goes to the card refund's own charge", async () => {
      const { paid, provider, a, x } = await heldOnFifty("other");
      expect(await answer(paid, a, x, { told: REST })).toMatchObject([{ kind: "part", sendCents: REST }]);
      await expectSettled(paid, provider, [a], { sent: [keyOf(a, REST)], out: OWED });
    });

    it("$40.00 of the $80.00 by hand: the other $40.00 is sent on its own key, though the two are of one size", async () => {
      const { paid, provider, a } = await owedOne();
      const x = provider.dashboard("X", 2, 4_000);
      clock(3);
      await webhook(paid, [x]);
      await heldAt(4, provider, a, [x]);
      clock(60);
      expect(await answer(paid, a, x, { told: 4_000 })).toMatchObject([{ kind: "part", sendCents: 4_000 }]);
      await expectSettled(paid, provider, [a], { sent: [keyOf(a, 4_000)], out: OWED });
      expect((await planOf(a.id)) as Array<{ madeRefundId?: string }>).toMatchObject([{ amountCents: 4_000, madeRefundId: provider.kept[1]!.id }, { amountCents: 4_000, stripeKeySuffix: "refused1", madeRefundId: x.id }]);
    });

    it("a hand-made refund the app first saw on Stripe's own list, which nobody was asked about, is answered the same way", async () => {
      const { paid, provider, a } = await owedOne();
      const x = provider.dashboard("X", 2, HAND);
      await heldAt(4, provider, a, [x]);
      clock(60);
      expect(await answer(paid, a, x, { told: REST })).toMatchObject([{ kind: "part", sendCents: REST }]);
      await expectSettled(paid, provider, [a], { sent: [keyOf(a, REST)], out: OWED });
    });
  });

  describe("a superseded payment's $80.00, whose own charge gave cents another card refund took", () => {
    /** The superseded payment was $80.00 in all, and the hand-made refunds were made on it. The edit owes on the payment's other charge. */
    async function heldOnItsOwnCharge(editCents: number, byHand: Array<[name: string, cents: number]>) {
      const paid = await paidByCard();
      const provider = stripe(paid);
      await db.paymentTransaction.update({ where: { id: paid.other.id }, data: { amountCents: OWED } });
      const { s } = await owesSuperseded(paid);
      const a = await owes(paid, "A", 1, editCents);
      await waits(a);
      const refunds = byHand.map(([name, cents], at) => provider.dashboard(name, 2 + at, cents, paid.other));
      clock(6);
      await webhook(paid, refunds, paid.other);
      await heldAt(7, provider, s, refunds);
      clock(60);
      return { paid, provider, s, a, refunds };
    }

    it("the $50.00 repaid the edit: the $30.00 the charge has left does not close the $80.00", async () => {
      const { paid, provider, s, a, refunds: [x] } = await heldOnItsOwnCharge(HAND, [["X", HAND]]);
      await dead(a.id);
      // The dialog says so first: neither this answer nor goodwill promises a send the app would refuse.
      const listed = (await anotherWay.listDeadCardRefunds()).find((row) => row.operationId === s.id)!;
      const shown = listed.dashboardRefunds![0]!.options!.filter((option) => option.debt?.operationId !== s.id).map((option) => option.rows.find((row) => row.operationId === s.id));
      expect(shown).toMatchObject(["holds less than", "was part refunded by another refund"].map((why) => ({ sendCents: 0, sendAt: null, reason: expect.stringContaining(why) })));
      const settled = await answer(paid, s, x!, { debt: a });
      expect(settled.find((row) => row.operationId === s.id)).toMatchObject({ sendCents: 0, reason: shown[0]!.reason });
      await dead(s.id);
      await expect(deadRowActions.tryDeadCardRefundAgain({ operationId: s.id, expectedOwedCents: OWED, actingMemberId: names.officerId })).rejects.toThrow("holds less than");
      expect([provider.asked, (await rowOf(s.id)).status, await stillOwed(paid, s.id)]).toEqual([[], "FAILED", OWED]);
    });

    it("$50.00 repaid it and $30.00 the edit: nothing is left to send its $30.00 from, so it stays owed", async () => {
      const { paid, provider, s, a, refunds: [x, y] } = await heldOnItsOwnCharge(REST, [["X", HAND], ["Y", REST]]);
      await dead(a.id);
      await answer(paid, s, x!);
      const settled = await answer(paid, s, y!, { debt: a });
      expect(settled.find((row) => row.operationId === s.id)).toMatchObject({ sendCents: 0, reason: expect.stringContaining("holds less than") });
      expect([provider.asked, (await rowOf(s.id)).status, await stillOwed(paid, s.id)]).toEqual([[], "FAILED", REST]);
    });

    it("the charge is emptied while the rest is queued: the runner leaves it owed instead of closing it", async () => {
      const { paid, provider, s, refunds: [x] } = await heldOnItsOwnCharge(OWED, [["X", HAND]]);
      stopsAfterCommit();
      await answer(paid, s, x!);
      await db.paymentTransaction.update({ where: { id: paid.other.id }, data: { refundedAmountCents: OWED } });
      expect(await run(s)).toBe("failed");
      expect([provider.asked, (await rowOf(s.id)).status, await stillOwed(paid, s.id)]).toEqual([[], "FAILED", REST]);
    });
  });

  describe("two rules for a rest, side by side", () => {
    it("the rest of a card refund part paid another way stays owed for an officer, and no run sends it", async () => {
      const { paid, provider, a } = await owedOne();
      await paidByBank(paid, a, HAND, "still-owed");
      const [rest] = await db.paymentRecoveryOperation.findMany({ where: { paymentId: paid.paymentId, id: { not: a.id } }, select: { id: true, amountCents: true, idempotencyKey: true } });
      expect(rest).toMatchObject({ amountCents: REST, idempotencyKey: expect.stringMatching(/^card_refund_still_owed_/) });
      expect([await run(rest!), await run(a), provider.asked, await owedOnPayment(paid)]).toEqual(["not-claimed", "not-claimed", [], REST]);
    });

    it("an answer about another refund does not send it either", async () => {
      const { paid, provider, a } = await owedOne();
      await paidByBank(paid, a, HAND, "still-owed");
      const [rest] = await db.paymentRecoveryOperation.findMany({ where: { paymentId: paid.paymentId, id: { not: a.id } }, select: { id: true } });
      const restMade = (await db.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: rest!.id }, select: { createdAt: true } })).createdAt.getTime() / 1000;
      const x = provider.dashboard("X", (restMade - startSeconds) / MINUTE + 1, 1_000);
      clock((restMade - startSeconds) / MINUTE + 2);
      await webhook(paid, [x]);
      expect(await answer(paid, rest!, x, { paysNone: true, told: 0 })).toEqual([]);
      expect([await run(rest!), provider.asked, await owedOnPayment(paid)]).toEqual(["not-claimed", [], REST]);
    });
  });

  it("Stripe cannot be read, and the answer sends nothing but leaves another card refund held: its words still say a person made the refund", async () => {
    const paid = await paidByCard();
    const provider = stripe(paid);
    const [a, b] = [await owes(paid, "A", 0), await owes(paid, "B", 1)];
    await waits(a);
    await waits(b);
    const [x, z] = [provider.dashboard("X", 2, OWED + 2_000), provider.dashboard("Z", 2, 1_000)];
    clock(3);
    await webhook(paid, [x, z]);
    await heldAt(4, provider, a, [x, z]);
    await heldAt(5, provider, b, [x, z]);
    clock(60);
    // It re-sends a refund Stripe failed, so no cent of a hand-made one is recorded on it.
    await db.paymentRecoveryOperation.update({ where: { id: b.id }, data: { allocationPlan: [{ paymentTransactionId: b.charge.id, amountCents: OWED, failedRefundIds: [`re_${paid.id}_failed`] }] } });
    await answer(paid, a, z, { paysNone: true });
    stripeRaceHooks.listRefunds = vi.fn(async () => { throw new Error("Stripe is down"); });
    expect(await answer(paid, a, x)).toMatchObject([{ operationId: a.id, kind: "close" }, { operationId: b.id, kind: "held", on: [x.id] }]);
    const { lastError } = await rowOf(b.id);
    expect([refundsToCheckIn(lastError), handMadeRefundsToCheckIn(lastError), provider.asked]).toEqual([[x.id], [x.id], []]);
  });

  describe("what stops an answer, and leaves nothing written", () => {
    const written = async (paid: Paid, refund: Stripe.Refund, debt: Owed) => ({ row: await db.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: debt.id } }), asked: await questions(refund), payment: await db.payment.findUniqueOrThrow({ where: { id: paid.paymentId } }) });

    it.each([["goodwill", { paysNone: true }], ["it repaid part", {}]] as const)("Stripe cannot be read, and the answer (%s) would send: the officer tries again", async (_which, given) => {
      const { paid, provider, a, x } = await heldOnFifty();
      const before = await written(paid, x, a);
      stripeRaceHooks.listRefunds = vi.fn(async () => { throw new Error("Stripe is down"); });
      await expect(answer(paid, a, x, given)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("could not be read just now") });
      expect([await written(paid, x, a), provider.asked]).toEqual([before, []]);
      stripeRaceHooks.listRefunds = vi.fn(async (intentId: string) => provider.kept.filter((each) => each.payment_intent === intentId));
      expect(await answer(paid, a, x, given)).toMatchObject([{ sendCents: "paysNone" in given ? OWED : REST }]);
    });

    it("the card refund owes another figure than the officer saw", async () => {
      const { paid, provider, a, x } = await heldOnFifty();
      const before = await written(paid, x, a);
      for (const paysNone of [false, true]) {
        await expect(officer.answerDashboardRefund({ operationId: a.id, stripeRefundId: x.id, actingMemberId: names.officerId, expectedOwedCents: OWED - 1, paysNone })).rejects.toThrow("changed while you were settling it");
      }
      expect([await written(paid, x, a), provider.asked]).toEqual([before, []]);
    });

    it("the refund is one the app made itself, which nobody is asked about", async () => {
      const { paid, provider, a } = await heldOnFifty();
      const own = provider.app("own", 5, 1_000, `modify_dates_refund_${paid.id}-gone_${paid.charge.id}_1000`);
      await transactions.recordStripeRefundsAgainstTransaction({ paymentId: paid.paymentId, paymentTransactionId: paid.charge.id, refunds: [own] });
      const before = await written(paid, own, a);
      for (const paysNone of [false, true]) await expect(answer(paid, a, own, { paysNone })).rejects.toThrow("not waiting for an answer");
      expect([await written(paid, own, a), provider.asked]).toEqual([before, []]);
    });

    it("Stripe cannot say who made a refund nobody was asked about, even where the answer would send nothing", async () => {
      const { paid, provider, a } = await owedOne();
      const x = provider.dashboard("X", 2, OWED + 1_000);
      await heldAt(4, provider, a, [x]);
      clock(60);
      // Recorded by a version that asked no question about it.
      await db.cardRefundDashboardAnswer.deleteMany({ where: { stripeRefundId: x.id } });
      const before = await written(paid, x, a);
      stripeRaceHooks.listRefunds = vi.fn(async () => { throw new Error("Stripe is down"); });
      await expect(answer(paid, a, x)).rejects.toThrow("could not be read just now");
      expect([await written(paid, x, a), provider.asked]).toEqual([before, []]);
    });

    it("the officer was told another figure", async () => {
      const { paid, provider, a, x } = await heldOnFifty();
      const before = await written(paid, x, a);
      for (const told of [0, REST - 1, REST + 1, OWED]) await expect(answer(paid, a, x, { told })).rejects.toThrow("changed");
      expect([await written(paid, x, a), provider.asked]).toEqual([before, []]);
    });

    it("Stripe's list lacks the hand-made refund, so the whole $80.00 would go: more than the officer was told", async () => {
      const { paid, provider, a, x } = await heldOnFifty();
      const before = await written(paid, x, a);
      provider.kept.splice(provider.kept.indexOf(x), 1);
      await expect(answer(paid, a, x, { told: REST })).rejects.toThrow("changed");
      expect([await written(paid, x, a), provider.asked]).toEqual([before, []]);
    });

    it("the app may not send a row by itself: the answer stands, the $30.00 stays held, and the officer is told why", async () => {
      const { paid, provider, a, x } = await heldOnFifty();
      await db.paymentRecoveryOperation.update({ where: { id: a.id }, data: { lastError: `${(await rowOf(a.id)).lastError} ${STRIPE_MAY_HAVE_REFUNDED_BEFORE}` } });
      await changedAt(a, 4);
      // The dialog had said so, and an answer told anything else is refused.
      await expect(answer(paid, a, x, { told: REST })).rejects.toThrow("changed");
      expect(await answer(paid, a, x, { told: 0 })).toMatchObject([{ kind: "part", sendCents: 0, sendAt: null, reason: expect.stringContaining("Stripe may have made this refund after all") }]);
      // What its rest would wait out is still counted from when the runner last had it.
      expect((await rowOf(a.id)).updatedAt).toEqual(new Date(seconds(4) * 1000));
      expect([provider.asked, (await rowOf(a.id)).status, await stillOwed(paid, a.id)]).toEqual([[], "FAILED", REST]);
      expect([await planOf(a.id), await questions(x)]).toMatchObject([[{ amountCents: REST }, { amountCents: HAND, madeRefundId: x.id }], [{ answered: true, paymentRecoveryOperationId: a.id }]]);
      // Giving the same answer once more would settle nothing, so it is not offered.
      const row = (await anotherWay.listDeadCardRefunds()).find((each) => each.operationId === a.id)!;
      expect(row.dashboardRefunds).toMatchObject([{ stripeRefundId: x.id, state: "answered" }]);
      expect(row.dashboardRefunds![0]!.options).toBeUndefined();
    });

    it("the card refund is being sent as the officer answers: refused, and the send goes on alone", async () => {
      const { paid, provider, a } = await owedOne();
      const send = stripeRaceHooks.refund!;
      let goOn!: () => void;
      const gate = new Promise<void>((resolve) => (goOn = resolve));
      let sending!: ReturnType<typeof run>;
      await new Promise<void>((asked) => {
        stripeRaceHooks.refund = async (args) => {
          asked();
          await gate;
          return send(args);
        };
        sending = run(a);
      });
      const x = provider.dashboard("X", 2, HAND);
      await webhook(paid, [x]);
      for (const paysNone of [false, true]) await expect(answer(paid, a, x, { paysNone })).rejects.toThrow("being sent");
      goOn();
      expect(await sending).toBe("succeeded");
      expect([provider.asked, provider.out(), await owedOnPayment(paid)]).toEqual([[keyOf(a, OWED)], OWED + HAND, 0]);
      expect(await questions(x)).toMatchObject([{ answered: false }]);
    });
  });

  describe("what the officer sees", () => {
    const listed = async (debt: { id: string }) => (await anotherWay.listDeadCardRefunds()).find((row) => row.operationId === debt.id)!;

    it("every answer, with what it would do, is what the answer then does; and until it is sent the row waits on its own list", async () => {
      const { paid, provider, a, b, x } = await bothHeldOn(10_000);
      clock(14); // held a few minutes ago, so the rest of B waits its thirty minutes out
      const row = await listed(a);
      expect(row.answerDebts).toMatchObject([{ operationId: a.id, amountCents: OWED, closed: false }, { operationId: b.id, amountCents: OWED, closed: false }]);
      const due = new Date(seconds(35) * 1000).toISOString();
      const [onA, onB, goodwill] = row.dashboardRefunds![0]!.options!;
      expect(row.dashboardRefunds).toMatchObject([{ stripeRefundId: x.id, amountCents: 10_000, state: "ask" }]);
      expect([onA!.debt!.operationId, onB!.debt!.operationId, goodwill!.debt]).toEqual([a.id, b.id, null]);
      expect(onA!.rows).toMatchObject([{ operationId: a.id, kind: "close", sendCents: 0 }, { operationId: b.id, kind: "part", sendCents: 6_000, sendAt: due }]);
      expect(goodwill!.rows).toMatchObject([{ operationId: a.id, kind: "release", sendCents: OWED, sendAt: null }, { operationId: b.id, kind: "release", sendCents: OWED, sendAt: null }]);

      const { answerOutcomes } = await import("@/lib/card-refund-answer-options");
      expect(answerOutcomes(await answer(paid, a, x, { told: 6_000 }), new Date())).toEqual(onA!.rows);
      expect([provider.asked, await listed(b)]).toEqual([[], undefined]);
      const waiting = async () => (await waitingList.listAnsweredRefundsWaiting()).filter((each) => each.bookingId === paid.id);
      const [queued] = await waiting();
      expect(await waiting()).toEqual([{ operationId: b.id, bookingId: paid.id, bookingReference: expect.any(String), sendCents: 6_000, sendAt: due, answers: [{ answerId: expect.any(String), stripeRefundId: x.id, amountCents: 10_000 }] }]);

      await officer.undoDashboardRefundAnswer({ operationId: queued!.operationId, stripeRefundId: x.id, answerId: queued!.answers[0]!.answerId, actingMemberId: names.officerId });
      expect([await waiting(), (await listed(b)).dashboardRefunds]).toMatchObject([[], [{ stripeRefundId: x.id, state: "ask" }]]);
    });

    it("a hand-made refund no question was stored for is asked about, on the row its words hold", async () => {
      const { provider, a } = await owedOne();
      const x = provider.dashboard("X", 2, HAND);
      await heldAt(4, provider, a, [x]);
      clock(60);
      expect((await listed(a)).dashboardRefunds).toMatchObject([{ stripeRefundId: x.id, amountCents: HAND, state: "ask", options: [{ debt: { operationId: a.id }, rows: [{ kind: "part", sendCents: REST }] }, { debt: null, rows: [{ kind: "release", sendCents: OWED }] }] }]);
    });
  });

  describe("a hand-made refund made after the hold, which its words do not name", () => {
    /** $50.00 the hold names, and one made since: the row waits to hear about both. */
    async function madeSince(cents: number) {
      const held = await heldOnFifty();
      const y = held.provider.dashboard("Y", 61, cents);
      clock(62);
      await webhook(held.paid, [y]);
      expect(await answer(held.paid, held.a, held.x)).toMatchObject([{ kind: "waits", sendCents: 0 }]);
      return { ...held, y };
    }

    it("refuses a bank close while an answered part waits for the other answer", async () => {
      const { paid, a } = await madeSince(2_000);
      await expect(paidByBank(paid, a)).rejects.toThrow("answer");
    });

    it("its answer, the last one waited for, settles the row: goodwill sends the rest", async () => {
      const { paid, provider, a, y } = await madeSince(REST);
      expect(await answer(paid, a, y, { paysNone: true })).toMatchObject([{ kind: "part", sendCents: REST }]);
      expect([provider.asked, provider.out(), await owedOnPayment(paid)]).toEqual([[keyOf(a, REST)], OWED + REST, 0]);
    });

    it("and Undo of that answer holds the row again until it is given once more", async () => {
      const { paid, provider, a, x, y } = await madeSince(REST);
      stopsAfterCommit();
      await answer(paid, a, y, { paysNone: true });
      await undo(a, y);
      expect([(await rowOf(a.id)).status, provider.asked, await planOf(a.id)]).toMatchObject(["FAILED", [], [{ amountCents: REST }, { amountCents: HAND, madeRefundId: x.id }]]);
      expect(await answer(paid, a, y, { paysNone: true })).toMatchObject([{ sendCents: REST }]);
    });
  });

  describe("money another recorded refund has to spare, on a row whose words do not name that refund", () => {
    const listed = async (debt: { id: string }) => (await anotherWay.listDeadCardRefunds()).find((row) => row.operationId === debt.id)!;
    /** These debts, held at minute 4 on hand-made refunds of these amounts; before them the app paid one of $80.00 if `paidOne` is set. */
    async function heldOn(debts: number[], refunds: number[], paidOne = true) {
      const paid = await paidByCard();
      const provider = stripe(paid);
      const d0 = await owes(paid, "D0", 0);
      if (paidOne) expect(await run(d0)).toBe("succeeded");
      else await db.paymentRecoveryOperation.delete({ where: { id: d0.id } });
      const rows: Owed[] = [];
      for (const [index, cents] of debts.entries()) rows.push(await owes(paid, `D${index + 1}`, 1, cents));
      for (const row of rows) await waits(row);
      const made = refunds.map((cents, index) => provider.dashboard(`R${index}`, 2, cents));
      clock(3);
      await webhook(paid, made);
      for (const row of rows) await heldAt(4, provider, row, made);
      const later = async (minute: number, cents: number) => {
        const refund = provider.dashboard(`L${minute}`, minute, cents);
        clock(minute + 1);
        await webhook(paid, [refund]);
        return refund;
      };
      return { paid, provider, d0, rows, made, later };
    }
    const noBankPayment = async (paid: Paid, debt: Owed, words: RegExp) => {
      expect((await listed(debt)).paidAnotherWayRefusal).toMatch(words);
      await expect(paidByBank(paid, debt)).rejects.toMatchObject({ status: 409 });
      await changedAt(debt, 4); // the bank payment's own step wrote it
    };
    const NOTHING_OPEN = /Use Record the Stripe refund on it, then Settle it by that answer\.$/;

    it("MUTATION: the refund it waited for fails: no bank payment is taken, and that other refund's answer, offered on it, closes it", async () => {
      const { paid, provider, d0, rows: [d1], made: [h1], later } = await heldOn([HAND], [REST]);
      const h0 = await later(61, OWED);
      expect(await answer(paid, d1!, h0, { debt: d0 })).toMatchObject([{ operationId: d1!.id, kind: "waits" }]);
      await fails(paid, provider, h1!.id);
      await noBankPayment(paid, d1!, NOTHING_OPEN);
      expect((await listed(d1!)).dashboardRefunds).toMatchObject([{ stripeRefundId: h0.id, state: "paid-another", options: [{ debt: { operationId: d0.id }, rows: [{ operationId: d1!.id, kind: "close" }] }] }]);
      expect(await answer(paid, d1!, h0, { debt: d0 })).toMatchObject([{ operationId: d1!.id, kind: "close" }]);
      expect([provider.asked, provider.out(), await owedOnPayment(paid)]).toEqual([[keyOf(d0, OWED)], 2 * OWED, 0]);
    });

    it("MUTATION: is offered on each card refund still on hold, one it does not reach too; a refund with nothing left, or that failed, on none", async () => {
      const { paid, provider, d0, rows: [d1, d2, d3], made: [h1], later } = await heldOn([HAND, 2_000, 2_000], [REST]);
      const spent = await later(61, 2_000);
      await answer(paid, d1!, spent, { debt: d2! });
      const spare = await later(63, 4_000);
      await answer(paid, d1!, spare, { debt: d0 });
      const gone = await later(65, 9_000);
      await answer(paid, d1!, gone, { debt: d0 });
      await fails(paid, provider, gone.id);
      await fails(paid, provider, h1!.id);
      const settled = [{ operationId: d1!.id, kind: "part", sendCents: 1_000 }, { operationId: d2!.id, kind: "close" }, { operationId: d3!.id, kind: "release", sendCents: 2_000 }];
      await noBankPayment(paid, d1!, NOTHING_OPEN);
      expect(await listed(d3!)).toMatchObject({ paidAnotherWayRefusal: null, refundsMayHavePaidCents: 0 }); // none of it falls there
      for (const row of [d1!, d3!]) {
        expect((await listed(row)).dashboardRefunds).toMatchObject([{ stripeRefundId: spare.id, options: [{ rows: settled }] }]);
      }
      expect(await answer(paid, d3!, spare, { debt: d0 })).toMatchObject(settled);
    });

    it("MUTATION: is not offered on a card refund that still waits for another answer", async () => {
      const { paid, provider, d0, rows: [d1], made: [h1], later } = await heldOn([OWED], [REST]);
      const d2 = await owes(paid, "D2", 20, HAND);
      await waits(d2);
      const h2 = await later(25, REST);
      await heldAt(30, provider, d2, [h2]);
      const h0 = await later(61, 2 * OWED);
      await answer(paid, d1!, h0, { debt: d0 });
      await fails(paid, provider, h2.id);
      expect((await listed(d1!)).dashboardRefunds).toMatchObject([{ stripeRefundId: h1!.id, state: "ask" }]);
      expect((await listed(d2)).dashboardRefunds).toMatchObject([{ stripeRefundId: h0.id, state: "paid-another", options: [{ rows: [{ operationId: d1!.id, kind: "waits" }, { operationId: d2.id, kind: "close" }] }] }]);
    });

    it("MUTATION: every refund it was held on has failed: the money to spare pays there at once, and only the $100.00 left is owed", async () => {
      const { paid, provider, d0, rows: [b, e], made: [h0, h2], later } = await heldOn([OWED, OWED], [OWED, 1_000]);
      const h1 = await later(61, 6_000);
      await answer(paid, b!, h0!);
      await answer(paid, b!, h1, { debt: d0 });
      await fails(paid, provider, h2!.id);
      await fails(paid, provider, h0!.id);
      expect([await stillOwed(paid, b!.id), await stillOwed(paid, e!.id), await owedOnPayment(paid)]).toEqual([2_000, OWED, 10_000]);
      expect((await listed(b!)).dashboardRefunds ?? []).toEqual([]);
      await paidByBank(paid, b!, 2_000);
      await paidByBank(paid, e!);
      expect([await owedOnPayment(paid), provider.out()]).toEqual([0, OWED + 6_000]);
    });

    it("MUTATION: and while another still waits there: that one as goodwill sends the $20.00 left and the $80.00, each once", async () => {
      const { paid, provider, d0, rows: [b, e], made: [h0, h2], later } = await heldOn([OWED, OWED], [OWED, 1_000]);
      const h1 = await later(61, 6_000);
      await answer(paid, b!, h0!);
      await answer(paid, b!, h1, { debt: d0 });
      await fails(paid, provider, h0!.id);
      await changedAt(b!, 4);
      expect([await stillOwed(paid, b!.id), await stillOwed(paid, e!.id)]).toEqual([2_000, OWED]);
      expect((await answer(paid, e!, h2!, { paysNone: true })).map(({ operationId, kind, sendCents }) => [operationId, kind, sendCents])).toEqual([[b!.id, "release", 2_000], [e!.id, "release", OWED]]);
      expect([await owedOnPayment(paid), provider.out()]).toEqual([0, 3 * OWED + 1_000]);
    });

    /** No answer can settle it, so the bank payment is offered, and the list says how much of it was perhaps paid already. */
    const mayHavePaid = async (debt: { id: string }, cents: number) =>
      expect(await listed(debt)).toMatchObject({ paidAnotherWayRefusal: null, refundsMayHavePaidCents: cents });

    it("MUTATION: a debt that re-sends a failed refund cannot be settled by an answer: the list says all of it may be paid, and a new debt beside it is owed whole", async () => {
      const { paid, provider, rows: [d1, d2], made: [h0], later } = await heldOn([OWED, OWED], [OWED]);
      const h1 = await later(61, 2 * OWED);
      await answer(paid, d1!, h0!);
      await fails(paid, provider, h0!.id);
      expect(await answer(paid, d2!, h1)).toMatchObject([{ operationId: d1!.id, kind: "held" }, { operationId: d2!.id, kind: "close" }]);
      expect(provider.out()).toBe(3 * OWED);
      await mayHavePaid(d1!, OWED);
      const d3 = await owes(paid, "D3", 70);
      await died(d3, "Your card was declined.");
      await mayHavePaid(d3, 0);
      await paidByBank(paid, d3);
      expect(await owedOnPayment(paid)).toBe(OWED);
    });

    it("MUTATION: $90.00 named for a $30.00 debt, and an $80.00 one that re-sends a failed refund: the list says $60.00, and the bank pays the $20.00 left", async () => {
      const { paid, provider, later } = await heldOn([], [], false);
      const d0 = await owes(paid, "D8", 1);
      await waits(d0);
      const h1 = await later(4, OWED);
      expect(await run(d0)).toBe("succeeded"); // the app matched it, being the same amount
      await fails(paid, provider, h1.id);
      const again = await db.paymentRecoveryOperation.findFirstOrThrow({ where: { paymentId: paid.paymentId, idempotencyKey: { endsWith: h1.id } } });
      const d1 = await owes(paid, "D9", 60, REST);
      await waits(d1);
      const h0 = await later(61, 9_000);
      for (const debt of [again, d1]) await heldAt(63, provider, debt, [h0]);
      expect(await answer(paid, d1, h0)).toContainEqual(expect.objectContaining({ operationId: d1.id, kind: "close" }));
      await mayHavePaid(again, 6_000);
      await paidByBank(paid, again, 2_000, "club-keeps");
      expect([provider.out(), await owedOnPayment(paid)]).toEqual([9_000, 0]);
    });

    it("MUTATION: $50.00 named for it and no question open: the words send the officer to the answer, which sends the $30.00 left", async () => {
      const { paid, provider, rows: [d1], made: [h1], later } = await heldOn([OWED], [REST], false);
      const h0 = await later(61, HAND);
      await answer(paid, d1!, h0);
      await fails(paid, provider, h1!.id);
      await noBankPayment(paid, d1!, NOTHING_OPEN);
      expect((await listed(d1!)).dashboardRefunds).toMatchObject([{ stripeRefundId: h0.id, options: [{ rows: [{ kind: "part", sendCents: REST }] }] }]);
      expect(await answer(paid, d1!, h0)).toMatchObject([{ kind: "part", sendCents: REST }]);
      await expectRestSentOnce(paid, provider, d1!);
    });

    /** It ran out of retries on this error, held on nothing. */
    async function died(debt: Owed, lastError: string) {
      await dead(debt.id);
      await db.paymentRecoveryOperation.update({ where: { id: debt.id }, data: { lastError } });
    }

    it("MUTATION: a debt that ran out of retries, held on nothing: the list says it may be paid; the next try holds it, and the answer given closes it", async () => {
      const { paid, provider, d0, later } = await heldOn([], []);
      const d1 = await owes(paid, "D1", 1);
      await died(d1, "Your card was declined.");
      const h0 = await later(61, 10_000);
      await answer(paid, d1, h0, { debt: d0 });
      await mayHavePaid(d1, OWED);
      expect((await listed(d1)).tryCardAgainRefusal).toBeNull();
      await deadRowActions.tryDeadCardRefundAgain({ operationId: d1.id, expectedOwedCents: OWED, actingMemberId: names.officerId });
      expect(await run(d1)).toBe("failed");
      expect(await answer(paid, d1, h0, { debt: d0 })).toMatchObject([{ operationId: d1.id, kind: "close" }]);
      expect([provider.asked, provider.out(), await owedOnPayment(paid)]).toEqual([[keyOf(d0, OWED)], OWED + 10_000, 0]);
    });

    it("MUTATION: held on nothing after a timeout, so the card cannot be tried again: the bank payment is still offered, for what is left", async () => {
      const { paid, d0, later } = await heldOn([], []);
      const d1 = await owes(paid, "D1", 1);
      await died(d1, "Request timed out");
      const h0 = await later(61, 6_000);
      await answer(paid, d1, h0, { debt: d0 });
      await mayHavePaid(d1, 6_000);
      expect((await listed(d1)).tryCardAgainRefusal).not.toBeNull();
      await paidByBank(paid, d1, 2_000, "club-keeps");
      expect(await owedOnPayment(paid)).toBe(0);
    });

    /** D0 $80.00, paid by the app; D1 and D2, $80.00 each, held on nothing after a timeout; and `cents` by hand, recorded as D0's. */
    async function twoTimedOut(cents: number) {
      const { paid, provider, d0, later } = await heldOn([], []);
      const [d1, d2] = [await owes(paid, "D1", 1), await owes(paid, "D2", 2)];
      for (const debt of [d1, d2]) await died(debt, "Request timed out");
      const h0 = await later(61, cents);
      const answered = () => answer(paid, d2, h0, { debt: d0 });
      return { paid, provider, d0, d1, d2, h0, later, answered };
    }

    it("MUTATION: what the club kept of one, that refund paid, so the next is owed whole: the member has all $240.00", async () => {
      const { paid, provider, d1, d2, answered } = await twoTimedOut(6_000);
      await answered();
      await mayHavePaid(d1, 6_000);
      await mayHavePaid(d2, 0); // each cent is on one of them
      await paidByBank(paid, d1, 2_000, "club-keeps");
      await mayHavePaid(d2, 0);
      await paidByBank(paid, d2);
      expect([provider.out() + 2_000 + OWED, await owedOnPayment(paid)]).toEqual([3 * OWED, 0]);
    });

    it("MUTATION: nor does it hold a debt raised after that: the app sends the whole of it", async () => {
      const { paid, provider, d1, d2, answered } = await twoTimedOut(6_000);
      await answered();
      await paidByBank(paid, d1, 2_000, "club-keeps");
      await paidByBank(paid, d2);
      const d3 = await owes(paid, "D3", 70);
      await waits(d3);
      clock(75);
      expect(await run(d3)).toBe("succeeded");
      expect(provider.out()).toBe(OWED + 6_000 + OWED);
    });

    it("MUTATION: what the club kept of one is not taken off a balance left for a person beside it either", async () => {
      const { paid, d1, d2, answered } = await twoTimedOut(REST);
      await answered();
      await paidByBank(paid, d1, 2_000);
      const balance = await db.paymentRecoveryOperation.findFirstOrThrow({ where: { paymentId: paid.paymentId, amountCents: 6_000, status: "PENDING" } });
      await mayHavePaid(d2, REST);
      await mayHavePaid(balance, 0);
      await paidByBank(paid, d2, HAND, "club-keeps");
      await mayHavePaid(balance, 0); // it is owed whole
    });

    it("MUTATION: $100.00 to spare on two such debts: the older may be paid by it all, and $60.00 of the other is owed", async () => {
      const { paid, provider, d1, d2, answered } = await twoTimedOut(10_000);
      await answered();
      await mayHavePaid(d1, OWED);
      await mayHavePaid(d2, 2_000);
      await paidByBank(paid, d2, 6_000, "club-keeps");
      await mayHavePaid(d1, OWED);
      expect(provider.out() + 6_000).toBe(3 * OWED);
    });

    it("MUTATION: another officer records the refund after the list was read: the bank payment is refused until the warning is seen", async () => {
      const { paid, d1, answered } = await twoTimedOut(6_000);
      await answered();
      for (const warned of [0, 5_000]) await expect(paidByBank(paid, d1, OWED, "still-owed", warned)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("changed since you opened it") });
      expect(await stillOwed(paid, d1.id)).toBe(OWED);
      await paidByBank(paid, d1, OWED, "still-owed", 6_000); // an officer who has seen it decides
    });

    it("MUTATION: all the payment took is refunded, so the app already counts that refund in what is owed: the bank pays the $500.00 in full", async () => {
      const { paid, d0 } = await heldOn([], []);
      expect(await run(await owes(paid, "D7", 0, 52_000))).toBe("succeeded");
      const d2 = await owes(paid, "D2", 1, 60_000, paid.other);
      await died(d2, "Your card was declined.");
      const h0 = stripe(paid).dashboard("H0", 61, 10_000, paid.other);
      clock(62);
      await webhook(paid, [h0], paid.other);
      await answer(paid, d2, h0, { debt: d0 });
      await mayHavePaid(d2, 0);
      expect(await listed(d2)).toMatchObject({ owedCents: 50_000, tryCardAgainRefusal: expect.any(String) });
      await paidByBank(paid, d2, 50_000);
      expect(await owedOnPayment(paid)).toBe(0);
    });

    /** $1,200.00 taken, $520.00 refunded by the app, D2 $600.00 and then A $80.00 left, and `cents` by hand recorded as D0's, all of it spare. */
    async function cappedByHandRefund(cents: number) {
      const { paid, provider, d0 } = await heldOn([], []);
      expect(await run(await owes(paid, "D7", 0, 44_000))).toBe("succeeded");
      const d2 = await owes(paid, "D2", 1, 60_000, paid.other);
      const a = await owes(paid, "A", 2);
      for (const debt of [d2, a]) await died(debt, "Request timed out");
      const h0 = provider.dashboard("H0", 61, cents, paid.other);
      clock(62);
      await webhook(paid, [h0], paid.other);
      await answer(paid, d2, h0, { debt: d0 });
      expect(await stillOwed(paid, d2.id)).toBe(68_000 - cents); // all the payment still holds
      await mayHavePaid(d2, OWED);
      await mayHavePaid(a, 0);
      return { paid, provider, d2, a };
    }

    it.each([10_000, 14_000])("MUTATION: what the payment no longer held of a debt, that refund paid too: %i cents by hand, and the next debt is owed whole", async (cents) => {
      const { paid, d2, a } = await cappedByHandRefund(cents);
      await paidByBank(paid, d2, 60_000 - cents, "club-keeps");
      await mayHavePaid(a, 0);
      await paidByBank(paid, a);
      expect(await owedOnPayment(paid)).toBe(0);
    });

    it("MUTATION: nor is it counted again where the rest of that debt is still owed", async () => {
      const { paid, d2, a } = await cappedByHandRefund(10_000);
      await paidByBank(paid, d2, 50_000);
      const balance = await db.paymentRecoveryOperation.findFirstOrThrow({ where: { paymentId: paid.paymentId, amountCents: 8_000, status: "PENDING" } });
      const figures = await Promise.all([a, balance].map(async ({ id }) => (await anotherWay.listDeadCardRefunds()).find((row) => row.operationId === id)!.refundsMayHavePaidCents));
      expect(figures.reduce((sum, each) => sum + each, 0)).toBe(OWED); // $160.00 on the two rows, $80.00 of it still to pay
    });

    it.each([["in full", 12_000, "still-owed"], ["in part, the club keeping the rest", 10_000, "club-keeps"], ["in part, the rest still owed", 10_000, "still-owed"]] as const)(
      "MUTATION: a refund a bank close counted, then answered as another debt's, paid what that close left out: closed %s, the next debt is owed whole and is sent", async (_how, byBank, rest) => {
        const { paid, provider, d0 } = await heldOn([], []);
        const d1 = await owes(paid, "D1", 1, 15_000);
        await db.paymentRecoveryOperation.update({ where: { id: d1.id }, data: { allocationPlan: [3_000, 12_000].map((amountCents) => ({ paymentTransactionId: paid.charge.id, amountCents })) } });
        const d3 = await owes(paid, "D3", 0, 3_000);
        for (const debt of [d1, d3]) await died(debt, "Request timed out");
        const r = provider.dashboard("R", 61, 3_000);
        clock(62);
        await webhook(paid, [r]);
        expect(await stillOwed(paid, d1.id)).toBe(12_000); // R fits its $30.00
        await paidByBank(paid, d1, byBank, rest);
        await answer(paid, d3, r, { debt: d0 });
        await mayHavePaid(d3, 0);
        await waits(d3);
        clock(75);
        expect(await run(d3)).toBe("succeeded");
        expect(await owedOnPayment(paid)).toBe(rest === "still-owed" ? 12_000 - byBank : 0);
      });

    const PAID_ANOTHER = /already paid another card refund on this payment, so it cannot pay this one too/;
    /** $80.00 owed, $30.00 of it by hand refund R and $50.00 by the bank payment that closed it; then $30.00 on D3 and $80.00 on D4, out of retries and asked about R. In all $190.00. */
    async function countedThenAsked(closed: "planned" | "keeps no plan" | "closed by an earlier release" = "planned", twin = false) {
      const { paid, provider, d0 } = await heldOn([], []);
      const noPlan = closed === "keeps no plan";
      const charge = noPlan ? paid.other : paid.charge;
      if (noPlan) await db.paymentTransaction.update({ where: { id: charge.id }, data: { amountCents: OWED } });
      const d1 = noPlan ? (await owesSuperseded(paid)).s : await owes(paid, "D1", 1);
      const slices = [REST, HAND].map((amountCents) => ({ paymentTransactionId: charge.id, amountCents }));
      if (!noPlan) await db.paymentRecoveryOperation.update({ where: { id: d1.id }, data: { allocationPlan: slices } });
      const [d3, d4] = [await owes(paid, "D3", 0, twin ? OWED : REST), await owes(paid, "D4", 0)];
      for (const debt of [d1, d3, d4]) await died(debt, "Request timed out");
      const r = provider.dashboard("R", 61, REST, charge);
      const all = twin ? [r, provider.dashboard("R2", 61, REST)] : [r];
      clock(62);
      await webhook(paid, all, charge);
      expect(await stillOwed(paid, d1.id)).toBe(HAND);
      await paidByBank(paid, d1, HAND);
      if (closed === "closed by an earlier release") await db.paymentRecoveryOperation.update({ where: { id: d1.id }, data: { allocationPlan: slices } });
      for (const debt of [d3, d4]) await db.paymentRecoveryOperation.update({ where: { id: debt.id }, data: { lastError: refundsToCheckSentence(all.map((each) => each.id)) } });
      clock(120);
      /** What the member has had for D1, D3 and D4 once the app has sent what it will. */
      const hadInAll = async () => {
        clock(180);
        for (const debt of [d3, d4]) if ((await rowOf(debt.id)).status !== "SUCCEEDED") await run(debt);
        return provider.out() - OWED + HAND;
      };
      return { paid, provider, d0, d1, d3, d4, r, all, hadInAll };
    }
    const IN_ALL = 19_000;
    const rowsOn = (paid: Paid) => db.paymentRecoveryOperation.findMany({ where: { paymentId: paid.paymentId }, orderBy: { id: "asc" } });
    /** Refused in the window and by the answer, with nothing written or sent. */
    async function cannotPay({ paid, provider, r }: Awaited<ReturnType<typeof countedThenAsked>>, from: Owed, debt: Owed) {
      const before = [await rowsOn(paid), await questions(r), provider.out()];
      expect((await listed(from)).dashboardRefunds!.find((each) => each.stripeRefundId === r.id)!.options!.find((option) => option.debt?.operationId === debt.id)).toMatchObject({ refusal: expect.stringMatching(PAID_ANOTHER), rows: [] });
      await expect(answer(paid, from, r, { debt })).rejects.toMatchObject({ status: 409, message: expect.stringMatching(PAID_ANOTHER) });
      expect([await rowsOn(paid), await questions(r), provider.out()]).toEqual(before);
    }

    it.each(["planned", "keeps no plan", "closed by an earlier release"] as const)("MUTATION: a refund a bank close counted cannot be named for D4 or D3, which still owe: recorded as none, as the refusal says, the member has $190.00 of $190.00 (the closed card refund: %s)", async (closed) => {
      const made = await countedThenAsked(closed);
      const { paid, d3, d4, r, hadInAll } = made;
      for (const from of [d3, d4]) for (const debt of [d3, d4]) await cannotPay(made, from, debt);
      await answer(paid, d3, r, { paysNone: true });
      expect([await hadInAll(), await owedOnPayment(paid)]).toEqual([IN_ALL, 0]);
    });

    it.each([["the card refund it was counted on", "d1"], ["one already paid", "d0"]] as const)("a refund a bank close counted can still be named for %s: the member has $190.00 of $190.00", async (_what, named) => {
      const { paid, d3, r, hadInAll, ...debts } = await countedThenAsked();
      await answer(paid, d3, r, { debt: debts[named] });
      expect([await hadInAll(), await owedOnPayment(paid)]).toEqual([IN_ALL, 0]);
    });

    it("MUTATION: nor where an answer about it was undone since, which leaves it a question on what the close counted", async () => {
      const made = await countedThenAsked();
      const { paid, d3, d4, r, hadInAll } = made;
      await db.cardRefundDashboardAnswer.updateMany({ where: { stripeRefundId: r.id }, data: { source: "undo" } }); // as an Undo of an earlier release's answer left it
      for (const debt of [d3, d4]) await cannotPay(made, debt, debt);
      await answer(paid, d3, r, { paysNone: true });
      expect([await hadInAll(), await owedOnPayment(paid)]).toEqual([IN_ALL, 0]);
    });

    it("MUTATION: but one an Undo had taken off before the bank paid that card refund whole can be named: D4 is sent the $50.00 left, and the member has $190.00", async () => {
      const { paid, provider } = await heldOn([], []);
      const d1 = await owes(paid, "D1", 1);
      await db.paymentRecoveryOperation.update({ where: { id: d1.id }, data: { allocationPlan: [REST, HAND].map((amountCents) => ({ paymentTransactionId: paid.charge.id, amountCents })) } });
      const [d3, d4] = [await owes(paid, "D3", 0, REST), await owes(paid, "D4", 0)];
      for (const debt of [d1, d3, d4]) await died(debt, "Request timed out");
      const r = provider.dashboard("R", 61, REST);
      clock(62);
      await webhook(paid, [r]);
      await answer(paid, d3, r);
      await undo(d3, r);
      expect(await stillOwed(paid, d1.id)).toBe(OWED);
      await paidByBank(paid, d1);
      clock(120);
      await answer(paid, d4, r);
      clock(180);
      for (const debt of [d3, d4]) {
        await waits(debt);
        expect(await run(debt)).toBe("succeeded");
      }
      expect([provider.out(), await owedOnPayment(paid)]).toEqual([OWED + REST + REST + HAND, 0]);
    });

    it.each([
      ["planned", "none"], ["planned", "undone"], ["closed by an earlier release", "none"], ["closed by an earlier release", "undone"],
    ] as const)("MUTATION: once it is recorded as none, or its answer undone, a second refund of the same amount is not taken for the one the close counted: it can be named for D4, which is sent the $50.00 left (the closed card refund: %s; the first: %s)", async (closed, first) => {
      const { paid, d3, d4, all, hadInAll } = await countedThenAsked(closed, true);
      const [r, second] = all as [DashboardRefund, DashboardRefund];
      if (first === "none") await answer(paid, d3, r, { paysNone: true });
      else await db.cardRefundDashboardAnswer.updateMany({ where: { stripeRefundId: r.id }, data: { source: "undo" } });
      await answer(paid, d4, second);
      if (first === "undone") await answer(paid, d3, r, { paysNone: true });
      expect([await hadInAll(), await owedOnPayment(paid)]).toEqual([3 * OWED, 0]);
    });

    /** `made` by hand on a superseded payment of $80.00 in all, whose refund S keeps no plan: S owes the rest, and every answer says those refunds were for D0, already paid. */
    async function onSuperseded(made: readonly number[], bankFirst = false) {
      const { paid, provider, d0 } = await heldOn([], []);
      await db.paymentTransaction.update({ where: { id: paid.other.id }, data: { amountCents: OWED } });
      const { s } = await owesSuperseded(paid);
      const a = await owes(paid, "A", 1);
      for (const debt of [s, a]) await died(debt, "Request timed out");
      const refunds = made.map((cents, index) => provider.dashboard(`R${index}`, 61 + index, cents, paid.other));
      clock(64);
      if (bankFirst) await paidByBank(paid, s, OWED);
      clock(66);
      await webhook(paid, refunds, paid.other);
      return { paid, provider, s, a, left: OWED - made.reduce((sum, cents) => sum + cents, 0), answered: async () => { for (const each of refunds) await answer(paid, a, each, { debt: d0 }); } };
    }

    it.each([[[2_000]], [[2_000, 3_000]]])("MUTATION: made on a superseded payment, they came off what its own refund owes, so the next debt is owed whole and is sent: %j cents", async (made) => {
      const { paid, provider, s, a, left, answered } = await onSuperseded(made);
      await paidByBank(paid, s, left);
      await answered();
      await mayHavePaid(a, 0);
      await waits(a);
      clock(75);
      expect(await run(a)).toBe("succeeded");
      expect([provider.out() + left, await owedOnPayment(paid)]).toEqual([3 * OWED, 0]);
    });

    it.each([[[2_000]], [[2_000, 3_000]], [[8_000]]])("MUTATION: but recorded only after a bank payment had paid that refund whole, they are money to spare, and the next debt waits for a person: %j cents", async (made) => {
      const { provider, a, answered } = await onSuperseded(made, true);
      await answered();
      const spare = made.reduce((sum, cents) => sum + cents, 0);
      await mayHavePaid(a, spare);
      const sent = provider.out();
      clock(75);
      await run(a);
      expect(provider.out()).toBe(sent);
    });

    it("MUTATION: and nor is the superseded payment's own refund told of them while it is open", async () => {
      const { paid, s, a, left, answered } = await onSuperseded([2_000]);
      await answered();
      expect(await stillOwed(paid, s.id)).toBe(left);
      await mayHavePaid(s, 0);
      await mayHavePaid(a, 0);
    });

    it("MUTATION: held only on a refund the app made itself, which fails: the answer given for another refund is offered, and closes it", async () => {
      const { paid, provider, d0, later } = await heldOn([], []);
      const d1 = await owes(paid, "D1", 1);
      await waits(d1);
      const own = provider.app("own", 2, 1_000, `modify_dates_refund_${paid.id}-gone_${paid.charge.id}_1000`);
      clock(3);
      await webhook(paid, [own]);
      await heldAt(4, provider, d1, [own]);
      await db.paymentRecoveryOperation.update({ where: { id: d1.id }, data: { lastError: `${refundsToCheckSentence([own.id])} ${APP_REFUND_HOLD_REASON}` } }); // names none made by hand
      const h0 = await later(61, 10_000);
      await answer(paid, d1, h0, { debt: d0 });
      await fails(paid, provider, own.id);
      await noBankPayment(paid, d1, NOTHING_OPEN);
      expect((await listed(d1)).dashboardRefunds).toMatchObject([{ stripeRefundId: h0.id, options: [{ rows: [{ operationId: d1.id, kind: "close" }] }] }]);
      expect(await answer(paid, d1, h0, { debt: d0 })).toMatchObject([{ operationId: d1.id, kind: "close" }]);
    });

    it("MUTATION: a balance left for a person waits for the answer that pays the card refund on hold beside it; one no officer gave is no reason to", async () => {
      const { paid, provider, d0, rows: [d1], made: [h1], later } = await heldOn([HAND], [REST]);
      const h0 = await later(61, OWED);
      await answer(paid, d1!, h0, { debt: d0 });
      const d2 = await owes(paid, "D2", 65);
      await paidByBank(paid, d2, 4_000);
      const balance = await db.paymentRecoveryOperation.findFirstOrThrow({ where: { paymentId: paid.paymentId, amountCents: 4_000, status: "PENDING" } });
      await fails(paid, provider, h1!.id);
      expect((await listed(balance)).paidAnotherWayRefusal).toMatch(/Use Record the Stripe refund on the card refund still on hold here, then Settle it by that answer\.$/);
      const from = { where: { stripeRefundId: h0.id } };
      await db.cardRefundDashboardAnswer.updateMany({ ...from, data: { source: "automatic" } }); // the window never offers one of those again
      expect((await listed(balance)).paidAnotherWayRefusal).toBeNull();
      await db.cardRefundDashboardAnswer.updateMany({ ...from, data: { source: "officer" } });
      await answer(paid, d1!, h0, { debt: d0 });
      expect([(await rowOf(d1!.id)).status, await owedOnPayment(paid)]).toEqual(["SUCCEEDED", 1_000]); // $50.00 of it for the one, $30.00 for the other
    });

    it("MUTATION: card refunds on hold have first claim on what is left, each once, so one held on nothing after them is owed whole", async () => {
      const { paid, provider, d0, rows: [b], later } = await heldOn([OWED], [REST]);
      const a = await owes(paid, "A0", 0);
      await died(a, "Your card was declined.");
      const c = await owes(paid, "C9", 60);
      await waits(c);
      const h0 = await later(61, 9_000);
      await heldAt(63, provider, c, [h0]); // its words name that refund, those of the older one do not
      await answer(paid, b!, h0, { debt: d0 });
      await mayHavePaid(a, 0);
    });

    it("MUTATION: one that no answer settles keeps its own claim ahead of a later card refund on hold", async () => {
      const { paid, provider, rows: [d1, d2], made: [h0], later } = await heldOn([OWED, OWED], [OWED]);
      const h1 = await later(61, 2 * OWED + 4_000);
      await answer(paid, d1!, h0!);
      await fails(paid, provider, h0!.id);
      const d3 = await owes(paid, "D3", 70);
      await waits(d3);
      const r = await later(71, 1_000);
      await heldAt(73, provider, d3, [r]);
      await answer(paid, d2!, h1);
      await fails(paid, provider, r.id);
      expect((await listed(d1!)).refundsMayHavePaidCents).toBe(OWED);
      await db.paymentRecoveryOperation.update({ where: { id: d3.id }, data: { lastError: refundsToCheckSentence([h1.id]) } }); // nor does naming that refund put it first
      expect((await listed(d1!)).refundsMayHavePaidCents).toBe(OWED);
    });

    it("MUTATION: what the club kept of a debt paid by bank is no money to spare: a debt held on nothing is owed whole, and paid by bank", async () => {
      const { paid, later } = await heldOn([], [], false);
      const kept = await owes(paid, "K0", 0);
      await waits(kept);
      await paidByBank(paid, kept, HAND, "club-keeps");
      const d1 = await owes(paid, "D1", 1);
      await died(d1, "Your card was declined.");
      const h0 = await later(61, REST);
      await answer(paid, d1, h0, { debt: kept });
      await mayHavePaid(d1, 0);
      await paidByBank(paid, d1);
    });
  });

  describe("when the rest goes", () => {
    /** Held at minute 4 by the runner, and answered at this one. */
    async function answeredAt(minute: number) {
      const held = await heldOnFifty();
      clock(minute);
      const settled = await answer(held.paid, held.a, held.x);
      return { ...held, settled };
    }

    it("31 minutes after the row last changed: at once", async () => {
      const { paid, provider, a, settled } = await answeredAt(35);
      expect(settled).toMatchObject([{ kind: "part", sendCents: REST, sendAt: new Date(seconds(35) * 1000) }]);
      await expectRestSentOnce(paid, provider, a);
    });

    it("10 minutes after: it waits the other 20, and no run takes it before", async () => {
      const { paid, provider, a, settled } = await answeredAt(14);
      const due = new Date(seconds(34) * 1000);
      expect(settled).toMatchObject([{ kind: "part", sendCents: REST, sendAt: due }]);
      const format = await clubFormat.getClubFormat();
      clock(33);
      expect([await recovery.runPaymentRecoveryOperationNow(a.id, format), provider.asked]).toEqual(["not-claimed", []]);
      clock(34);
      expect(await recovery.runPaymentRecoveryOperationNow(a.id, format)).toBe("succeeded");
      await expectRestSentOnce(paid, provider, a);
    });

    it("goodwill for a refund made after the cut: what is left of the cut waits its 30 minutes too", async () => {
      const { paid, provider, a, x } = await heldOnFifty();
      stopsAfterCommit();
      await answer(paid, a, x);
      const y = provider.dashboard("Y", 61, 1_000);
      clock(62);
      await webhook(paid, [y]);
      expect(await run(a)).toBe("failed");
      await changedAt(a, 62);
      clock(70);
      expect(await answer(paid, a, y, { paysNone: true })).toMatchObject([{ kind: "release", sendCents: REST, sendAt: new Date(seconds(92) * 1000) }]);
      expect(provider.asked).toEqual([]);
      clock(92);
      expect(await recovery.runPaymentRecoveryOperationNow(a.id, await clubFormat.getClubFormat())).toBe("succeeded");
      expect([provider.asked, provider.out()]).toEqual([[keyOf(a, REST)], OWED + 1_000]);
    });

    it("Try the card again on a card refund an answer cut waits as long", async () => {
      const { paid, provider, a } = await owedOne();
      await dead(a.id);
      const x = provider.dashboard("X", 2, HAND);
      clock(3);
      await webhook(paid, [x]);
      clock(14);
      await answer(paid, a, x);
      await changedAt(a, 14);
      clock(24);
      expect(await deadRowActions.tryDeadCardRefundAgain({ operationId: a.id, expectedOwedCents: REST, actingMemberId: names.officerId })).toMatchObject({ owedCents: REST, sendAt: new Date(seconds(44) * 1000) });
      const format = await clubFormat.getClubFormat();
      clock(43);
      expect([await recovery.runPaymentRecoveryOperationNow(a.id, format), provider.asked]).toEqual(["not-claimed", []]);
      clock(44);
      expect(await recovery.runPaymentRecoveryOperationNow(a.id, format)).toBe("succeeded");
      await expectRestSentOnce(paid, provider, a);
    });

    it("two answers do not start the wait again: it is counted from when the runner last had the row", async () => {
      const { paid, provider, a } = await owedOne();
      const [x, y] = [provider.dashboard("X", 2, HAND), provider.dashboard("Y", 2, 1_000)];
      clock(3);
      await webhook(paid, [x, y]);
      await heldAt(4, provider, a, [x, y]);
      clock(14);
      expect(await answer(paid, a, x)).toMatchObject([{ kind: "waits" }]);
      clock(24);
      expect(await answer(paid, a, y)).toMatchObject([{ kind: "part", sendCents: 2_000, sendAt: new Date(seconds(34) * 1000) }]);
      clock(34);
      expect(await recovery.runPaymentRecoveryOperationNow(a.id, await clubFormat.getClubFormat())).toBe("succeeded");
      expect([provider.asked, provider.out(), await owedOnPayment(paid)]).toEqual([[keyOf(a, 2_000)], OWED, 0]);
    });
  });

  describe("what the app says it sent: $30.00, never the $50.00 a person refunded by hand", () => {
    type Kind = { idempotencyKey: string; stripeKeyPrefix?: string | null; type?: "REFUND_SUPERSEDED_PAYMENT"; paymentTransactionId?: string };
    /** The same $80.00 held on $50.00 by hand, on a row of that kind. */
    async function repaidOn(kind: (paid: Paid) => Kind) {
      const made = await owedOne();
      await db.paymentRecoveryOperation.update({ where: { id: made.a.id }, data: kind(made.paid) });
      const x = made.provider.dashboard("X", 2, HAND);
      clock(3);
      await webhook(made.paid, [x]);
      await heldAt(4, made.provider, made.a, [x]);
      clock(60);
      return { ...made, x };
    }
    const events = (paid: Paid) => db.bookingEvent.findMany({ where: { bookingId: paid.id, type: "REFUNDED" }, select: { amountCents: true, reason: true } });

    it("a cancelled booking's history says $30.00 of the refund went to the card, as part of it", async () => {
      const { paid, a, x } = await repaidOn((each) => ({ idempotencyKey: keys.buildBookingCancellationRefundIdempotencyKey(each.id), stripeKeyPrefix: `cancel_refund_${each.id}` }));
      await db.bookingEvent.create({ data: { bookingId: paid.id, type: "CANCELLED", snapshot: { refundMethod: "card", refundPercentage: 50, settledAmountCents: OWED } } });
      await answer(paid, a, x);
      expect(await events(paid)).toEqual([{ amountCents: REST, reason: "$30.00 of the 50% refund ($80.00) refunded to the original payment method." }]);
    });

    it("a cancellation an officer matched whole is told as it always was", async () => {
      const { paid, provider, a, x } = await repaidOn((each) => ({ idempotencyKey: keys.buildBookingCancellationRefundIdempotencyKey(each.id), stripeKeyPrefix: `cancel_refund_${each.id}` }));
      await answer(paid, a, x, { paysNone: true });
      expect(provider.out()).toBe(OWED + HAND);
      expect(await events(paid)).toMatchObject([{ amountCents: OWED }]);
    });

    it("a booking that lost its beds as it was paid: $30.00", async () => {
      const { paid, a, x } = await repaidOn((each) => ({ idempotencyKey: keys.buildCapacityClaimFailedRefundRecoveryIdempotencyKey(each.id, each.charge.intentId), stripeKeyPrefix: keys.buildCapacityClaimFailedRefundStripeKeyPrefix(each.id, each.charge.intentId) }));
      await answer(paid, a, x);
      expect(await events(paid)).toMatchObject([{ amountCents: REST }]);
    });

    it("a second payment of the same booking: $30.00", async () => {
      const { paid, a, x } = await repaidOn((each) => ({ idempotencyKey: keys.buildDuplicateCaptureRefundRecoveryIdempotencyKey(each.id, each.charge.intentId), stripeKeyPrefix: keys.buildDuplicateCaptureRefundStripeKeyPrefix(each.id, each.charge.intentId) }));
      await answer(paid, a, x);
      expect(await events(paid)).toMatchObject([{ amountCents: REST }]);
    });

    it("a payment that landed after its booking was cancelled: $30.00, naming the app's own refund", async () => {
      const finished = vi.spyOn(lateCapture, "finishApprovedLateCaptureRefundAfterReplay").mockResolvedValue(undefined);
      const { paid, provider, a, x } = await repaidOn((each) => ({ idempotencyKey: keys.buildLateCaptureApprovalRefundRecoveryIdempotencyKey(each.charge.intentId), stripeKeyPrefix: keys.buildLateCaptureRefundStripeKeyPrefix(each.id, each.charge.intentId) }));
      await answer(paid, a, x);
      expect(finished).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ amountCents: REST, refundId: provider.kept[1]!.id }));
    });

    it("an approved refund request asks Xero for one note, of $30.00", async () => {
      const asked = vi.spyOn(outbox, "enqueueXeroRefundCreditNoteOperation").mockResolvedValue({ queueOperationId: null } as never);
      const { paid, a, x } = await repaidOn((each) => ({ idempotencyKey: keys.buildRefundRequestRefundRecoveryIdempotencyKey(`${each.id}-request`), stripeKeyPrefix: `refund_request_${each.id}` }));
      asked.mockClear();
      await answer(paid, a, x);
      expect(asked.mock.calls.map(([payment, cents]) => [payment, cents])).toEqual([[paid.paymentId, REST]]);
    });

    it("the member's email about a payment no longer needed says $30.00, and so does the booking's history", async () => {
      const email = vi.spyOn(bookingEmail, "sendSupersededPaymentRefundedEmail").mockResolvedValue(undefined as never);
      const { paid, provider, a, x } = await repaidOn((each) => ({
        type: "REFUND_SUPERSEDED_PAYMENT", stripeKeyPrefix: null, paymentTransactionId: each.charge.id, idempotencyKey: buildSupersededPaymentRefundRecoveryIdempotencyKey(each.charge.id, each.charge.intentId),
      }));
      await answer(paid, a, x);
      expect([provider.out(), await owedOnPayment(paid)]).toEqual([OWED, 0]);
      expect(email.mock.calls.map(([params]) => params.refundedAmountCents)).toEqual([REST]);
      expect(await events(paid)).toMatchObject([{ amountCents: REST }]);
    });
  });
});
