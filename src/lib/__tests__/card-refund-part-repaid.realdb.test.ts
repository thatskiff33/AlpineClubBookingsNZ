import type { PrismaClient } from "@prisma/client";
import type Stripe from "stripe";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { refundsToCheckIn } from "@/lib/card-refund-hold-refunds";
import { buildBookingModificationRefundRecoveryIdempotencyKey, buildSupersededPaymentRefundRecoveryIdempotencyKey } from "@/lib/payment-recovery-keys";
import { REFUND_SLICE_KEY_METADATA } from "@/lib/refund-slice-evidence";
import { cleanHistories, createHistoryBooking, historyNames, seedHistoryFixtures } from "./support/booking-ledger-history";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { backendPid, raiseRaceTransactionBudget, untilBlockedBy } from "./support/race-lock-waits";
import { resetStripeRaceHooks, stripeRaceHooks } from "./support/stripe-race-double";

/**
 * ALP-1203 (INV-PAY-190): a card refund held for an officer, once every refund it is held on is answered. Goodwill: the whole refund goes.
 * It repaid the debt: nothing goes. It repaid part of it: the app sends the rest, once, and the member has what was owed and no more.
 * Every case goes through the real runner (`runPaymentRecoveryOperationNow`), recorders and officer's actions; only Stripe is doubled.
 *
 * It reuses the disposable loopback PostgreSQL `concurrency-lock-races.realdb.test.ts` provisions (#1881), which imports this file so
 * CI reaches it. DATABASE_URL must point at it before any import builds the Prisma client.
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
// Loaded in `beforeAll`, never at the top of the file: the harness imports many suites into one module graph.
let store: typeof import("@/lib/card-refund-dashboard-answer-store");
let deadRow: typeof import("@/lib/card-refund-dead-row");
let transactions: typeof import("@/lib/payment-transactions");
let recovery: typeof import("@/lib/payment-recovery");
let notes: typeof import("@/lib/recorded-card-refund-notes");
let clubFormat: typeof import("@/lib/club-format-settings");
let actions: typeof import("@/lib/card-refund-dead-row-actions");
let anotherWay: typeof import("@/lib/card-refund-paid-another-way");
let officer: typeof import("@/lib/card-refund-dashboard-answer-officer");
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
/** The same with its first charge alone, which is what a cancellation sizes. */
async function paidOnOneCharge(): Promise<Paid> {
  const paid = await paidByCard();
  await db.paymentTransaction.delete({ where: { id: paid.other.id } });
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

/** Stripe: keeps every refund, answers a repeated key with the first one, and lists what it keeps by charge. */
function stripe(paid: Paid) {
  const kept: Stripe.Refund[] = [];
  const asked: string[] = [];
  const answers = { lost: 0, down: false };
  let madeAt = startSeconds;
  const refund = (id: string, over: Partial<Stripe.Refund>) =>
    ({ id: `re_${paid.id}_${id}`, object: "refund", currency: "nzd", status: "succeeded", payment_intent: paid.charge.intentId, metadata: {}, ...over }) as Stripe.Refund;
  stripeRaceHooks.refund = async (args) => {
    const key = args.idempotencyKey ?? "";
    if (answers.down) throw new Error("socket hang up before the request");
    asked.push(key);
    let made = kept.find((each) => each.metadata?.[REFUND_SLICE_KEY_METADATA] === key);
    if (!made) {
      made = refund(`app${kept.length + 1}`, { amount: args.amountCents, metadata: args.metadata as Stripe.Metadata, payment_intent: args.paymentIntentId, created: Math.max(madeAt, Math.floor(Date.now() / 1000)) });
      kept.push(made);
    }
    if (answers.lost > 0) {
      answers.lost -= 1;
      throw new Error("socket hang up");
    }
    return made;
  };
  stripeRaceHooks.listRefunds = vi.fn(async (intentId: string) => kept.filter((each) => each.payment_intent === intentId));
  return {
    kept, asked, answers,
    /** One an officer made in the Stripe dashboard, at that minute. */
    dashboard: (id: string, minute: number, amount = OWED, charge = paid.charge) => {
      madeAt = seconds(minute);
      const made = refund(id, { amount, payment_intent: charge.intentId, created: madeAt });
      kept.push(made);
      return made;
    },
    /** One of the app's own, made at that minute under that key, whose reply never came. */
    app: (id: string, minute: number, amount: number, key: string, charge = paid.charge) => {
      const made = refund(id, { amount, payment_intent: charge.intentId, created: seconds(minute), metadata: { [REFUND_SLICE_KEY_METADATA]: key } });
      kept.push(made);
      return made;
    },
    becomes: (refundId: string, status: "failed" | "canceled") => {
      const at = kept.findIndex((each) => each.id === refundId);
      kept[at] = { ...kept[at]!, status };
    },
    /** What the member has had by card. */
    out: () => kept.reduce((cents, each) => cents + (each.status === "failed" || each.status === "canceled" ? 0 : each.amount), 0),
  };
}
type Provider = ReturnType<typeof stripe>;

/** The row's next run, through the runner's real claim, preflight, send and finish. */
async function run(debt: { id: string }) {
  await db.paymentRecoveryOperation.update({ where: { id: debt.id }, data: { nextRetryAt: new Date(startSeconds * 1000) } });
  return recovery.runPaymentRecoveryOperationNow(debt.id, await clubFormat.getClubFormat());
}
/** It failed once and waits for its retry, which takes the reading: nobody is sending it now. A row as raised may be its door's. */
const waits = (debt: { id: string }) => db.paymentRecoveryOperation.update({ where: { id: debt.id }, data: { status: "FAILED", attempts: 1, nextRetryAt: new Date(seconds(600) * 1000) } });
const rowOf = (id: string) => db.paymentRecoveryOperation.findUniqueOrThrow({ where: { id }, select: { status: true, allocationPlan: true, lastError: true } });
const stillOwed = async (paid: Paid, id: string) =>
  deadRow.deadCardRefundStillOwed(await db.payment.findUniqueOrThrow({ where: { id: paid.paymentId }, select: deadRow.DEAD_CARD_REFUND_PAYMENT_SELECT }), id).owedCents;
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
const answer = async (paid: Paid, row: { id: string }, refund: Stripe.Refund, over: { paysNone?: boolean; debt?: { id: string } } = {}) =>
  officer.answerDashboardRefund({ operationId: row.id, stripeRefundId: refund.id, actingMemberId: names.officerId, expectedOwedCents: await stillOwed(paid, row.id), paysNone: over.paysNone ?? false, ...(over.debt ? { debtOperationId: over.debt.id } : {}) });
const undo = async (debt: Owed, refund: Stripe.Refund) => {
  const live = await db.cardRefundDashboardAnswer.findFirstOrThrow({ where: { stripeRefundId: refund.id, answered: true, undoneAt: null }, select: { id: true } });
  await officer.undoDashboardRefundAnswer({ operationId: debt.id, stripeRefundId: refund.id, answerId: live.id, actingMemberId: names.officerId });
};
const nothingLeftOwed = async (debt: { id: string }, refunds: Stripe.Refund[]) => {
  await dead(debt.id);
  await actions.closeCardRefundNothingLeftOwed({ operationId: debt.id, expectedStripeRefundIds: refunds.map(({ id }) => id), actingMemberId: names.officerId });
};
const paidByBank = async (paid: Paid, debt: { id: string }, amountCents = OWED, rest: "club-keeps" | "still-owed" = "still-owed") => {
  await dead(debt.id);
  const owed = await stillOwed(paid, debt.id);
  await anotherWay.closeCardRefundPaidAnotherWay({ operationId: debt.id, amountCents, expectedOwedCents: owed, note: "Bank transfer, ref RACE 1203", actingMemberId: names.officerId, ...(amountCents === owed ? { paidBack: "full" as const } : { paidBack: "partial" as const, rest }) });
};
const tryAgain = async (paid: Paid, debt: Owed) => {
  await actions.tryDeadCardRefundAgain({ operationId: debt.id, expectedOwedCents: await stillOwed(paid, debt.id), actingMemberId: names.officerId });
  return run(debt);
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
/** The runner reaches the row at that minute and holds it on these hand-made refunds: Stripe is asked for nothing. */
async function heldAt(minute: number, provider: Provider, debt: Owed, refunds: Stripe.Refund[]) {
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
    transactions = await import("@/lib/payment-transactions");
    recovery = await import("@/lib/payment-recovery");
    notes = await import("@/lib/recorded-card-refund-notes");
    clubFormat = await import("@/lib/club-format-settings");
    actions = await import("@/lib/card-refund-dead-row-actions");
    anotherWay = await import("@/lib/card-refund-paid-another-way");
    officer = await import("@/lib/card-refund-dashboard-answer-officer");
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
      expect(await rowOf(a.id)).toMatchObject({ status: "PENDING", lastError: null });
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

});
