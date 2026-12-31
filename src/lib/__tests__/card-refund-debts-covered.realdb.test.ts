import type { PrismaClient } from "@prisma/client";
import type Stripe from "stripe";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { APP_REFUND_HOLD_REASON, OFFICER_MAY_HAVE_PAID, REFUNDS_BEYOND_DEBTS_HOLD_REASON, refundsToCheckIn, STILL_SENT_AFTER_ASKING, UNEXPLAINED_REFUND_HOLD_REASON } from "@/lib/card-refund-hold-refunds";
import { buildBookingModificationRefundRecoveryIdempotencyKey, buildCardRefundFailedLaterRecoveryKey, buildSupersededPaymentRefundRecoveryIdempotencyKey } from "@/lib/payment-recovery-keys";
import { REFUND_SLICE_KEY_METADATA } from "@/lib/refund-slice-evidence";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { cleanHistories, createHistoryBooking, deleteDashboardAnswers, historyNames, seedHistoryFixtures } from "./support/booking-ledger-history";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { backendPid, raiseRaceTransactionBudget, untilBlockedBy } from "./support/race-lock-waits";
import { resetStripeRaceHooks, stripeRaceHooks } from "./support/stripe-race-double";

/**
 * ALP-1129 (INV-PAY-186): a payment whose card refund debts, TAKEN TOGETHER, refunds have already covered. One debt was paid twice:
 * by the app's own refund, whose reply was lost, or one an officer made in the Stripe dashboard (Y), and by a dashboard refund meant
 * for another debt (X). Every row by itself reads as owed, so before this the app sent the other debt too: $240.00 for $160.00. Here
 * it sends nothing and asks an officer, and it still sends every debt nothing has paid. Every case goes through the real runner
 * (`runPaymentRecoveryOperationNow`), recorders, cancellation and officer's actions; only Stripe is doubled.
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
const PREFIX = "race-1129-";
const names = historyNames(PREFIX);
const CHARGED = 60_000;
const OWED = 8_000;
const MINUTE = 60;
const LEDGER_MIGRATION = "20260509090000_enrich_payment_refund_ledger";
const CUTOFF_MIGRATION = "20261115010000_card_refund_failed_later_cutoff";
const UNEXPLAINED_MIGRATION = "20270115150000_card_refund_unexplained_hold_cutoff";
/** After the migrations its writers read finished on this database. Every debt is raised, and every refund made, from here on. */
let startSeconds = 0;
let db: PrismaClient;
let store: typeof import("@/lib/card-refund-dashboard-answer-store");
let origin: typeof import("@/lib/card-refund-still-owed-origin");
let deadRow: typeof import("@/lib/card-refund-dead-row");
let transactions: typeof import("@/lib/payment-transactions");
let recovery: typeof import("@/lib/payment-recovery");
let notes: typeof import("@/lib/recorded-card-refund-notes");
let clubFormat: typeof import("@/lib/club-format-settings");
let actions: typeof import("@/lib/card-refund-dead-row-actions");
let anotherWay: typeof import("@/lib/card-refund-paid-another-way");
let officer: typeof import("@/lib/card-refund-dashboard-answer-officer");
let cancel: typeof import("@/lib/booking-cancel");
let reads: typeof import("@/lib/card-refund-debts-read");
let sequence = 0;

type Charge = { id: string; intentId: string };
type Paid = { id: string; paymentId: string; charge: Charge; other: Charge };
type Owed = { id: string; cents: number; charge: Charge };

const seconds = (minutes: number) => startSeconds + minutes * MINUTE;
/** The app's clock: every event a case makes happens at a minute of its own, so what was recorded first reads first. */
const clock = (minutes: number) => vi.setSystemTime(new Date(seconds(minutes) * 1000));

/** A $600.00 card payment on one charge and a $600.00 one on another, on a booking made before the journal. */
async function paidByCard(nightCents = 13_000, charged = CHARGED): Promise<Paid> {
  const id = `${PREFIX}${++sequence}`;
  const paymentId = `${id}-payment`;
  const night = { priceCents: nightCents, priceSource: "SOLD" as const };
  await createHistoryBooking(db, names, id, { payment: { amountCents: charged, source: "STRIPE" }, guests: [[night, night], [night, night]] });
  const charge = async (name: string, kind: "PRIMARY" | "ADDITIONAL"): Promise<Charge> => {
    const intentId = `${id}-${name}`;
    const row = await db.paymentTransaction.create({ data: { paymentId, source: "STRIPE", kind, status: "SUCCEEDED", amountCents: charged, stripePaymentIntentId: intentId } });
    return { id: row.id, intentId };
  };
  const paid = { id, paymentId, charge: await charge("capture", "PRIMARY"), other: await charge("capture-2", "ADDITIONAL") };
  await db.payment.update({ where: { id: paymentId }, data: { status: "SUCCEEDED" } });
  await db.booking.update({ where: { id }, data: { status: "PAID" } });
  return paid;
}
/** The same with its first charge alone, which is what a cancellation sizes. */
async function paidOnOneCharge(nightCents?: number, charged?: number): Promise<Paid> {
  const paid = await paidByCard(nightCents, charged);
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
const answer = async (paid: Paid, debt: Owed, refund: Stripe.Refund, paysNone = false) => {
  await dead(debt.id);
  await officer.answerDashboardRefund({ operationId: debt.id, stripeRefundId: refund.id, actingMemberId: names.officerId, expectedOwedCents: await stillOwed(paid, debt.id), paysNone });
};
const undo = async (debt: { id: string }, refund: Stripe.Refund) => {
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
  await anotherWay.closeCardRefundPaidAnotherWay({ operationId: debt.id, amountCents, expectedOwedCents: owed, note: "Bank transfer, ref RACE 1129", actingMemberId: names.officerId, ...(amountCents === owed ? { paidBack: "full" as const } : { paidBack: "partial" as const, rest }) });
};
const tryAgain = async (paid: Paid, debt: Owed) => {
  await actions.tryDeadCardRefundAgain({ operationId: debt.id, expectedOwedCents: await stillOwed(paid, debt.id), actingMemberId: names.officerId });
  return run(debt);
};

/** Held for an officer on the debts taken together: a run asks Stripe for nothing, and the row names the refunds where officers read them. */
async function expectHeld(provider: Provider, debt: { id: string }, refunds: Array<{ id: string }>) {
  const asked = [...provider.asked];
  expect(await run(debt)).toBe("failed");
  expect(provider.asked).toEqual(asked);
  const { status, lastError } = await rowOf(debt.id);
  expect([status, lastError]).toEqual(["FAILED", expect.stringContaining(REFUNDS_BEYOND_DEBTS_HOLD_REASON)]);
  const row = (await anotherWay.listDeadCardRefunds()).find((each) => each.operationId === debt.id);
  expect([...(row?.refundsToCheck ?? [])].sort()).toEqual(refunds.map(({ id }) => id).sort());
}

/** Held until an officer says what hand-made refunds were for: a run asks Stripe for nothing, and each refund has one open question, offered on the row (ALP-1242). */
async function expectWaiting(provider: Provider, debt: { id: string }, refunds: Array<{ id: string }>) {
  const asked = [...provider.asked];
  expect(await run(debt)).toBe("failed");
  expect(provider.asked).toEqual(asked);
  const { status, lastError } = await rowOf(debt.id);
  expect([status, lastError]).toEqual(["FAILED", expect.stringContaining(UNEXPLAINED_REFUND_HOLD_REASON)]);
  const ids = refunds.map(({ id }) => id).sort();
  const row = (await anotherWay.listDeadCardRefunds()).find((each) => each.operationId === debt.id);
  expect([...(row?.refundsToExplain ?? [])].sort()).toEqual(ids);
  expect((row?.dashboardRefunds ?? []).filter(({ state }) => state === "ask").map(({ stripeRefundId }) => stripeRefundId).sort()).toEqual(ids);
  expect(await db.cardRefundDashboardAnswer.count({ where: { stripeRefundId: { in: ids }, undoneAt: null, answered: false } })).toBe(ids.length);
}
/** The officer's answer on a row the app has held by itself: it repaid that row, unless another debt is picked, or none. */
const said = async (paid: Paid, row: { id: string }, refund: { id: string }, over: { paysNone?: boolean; debt?: { id: string }; told?: number } = {}) =>
  officer.answerDashboardRefund({ operationId: row.id, stripeRefundId: refund.id, actingMemberId: names.officerId, expectedOwedCents: await stillOwed(paid, row.id), paysNone: over.paysNone ?? false, ...(over.debt ? { debtOperationId: over.debt.id } : {}), ...(over.told === undefined ? {} : { expectedSendCents: over.told }) });

/** A owes $80.00. The app's refund of it is made and its reply lost: Y. */
async function lostReply(charge?: "other") {
  const paid = await paidByCard();
  const provider = stripe(paid);
  const a = await owes(paid, "A", 0, OWED, charge ? paid.other : paid.charge);
  provider.answers.lost = 1;
  clock(1);
  expect(await run(a)).toBe("failed");
  return { paid, provider, a, own: provider.kept[0]! };
}
/** Then a dashboard refund meant for another debt answers A, which closes on it: X. A's $80.00 has gone out twice. */
async function paidTwice(over: { recorded?: boolean } = {}) {
  const made = await lostReply();
  const { paid, provider, a, own } = made;
  const x = provider.dashboard("X", 2);
  clock(3);
  await webhook(paid, [x]);
  expect(await run(a)).toBe("succeeded");
  expect((await rowOf(a.id)).allocationPlan).toMatchObject([{ madeRefundId: x.id }]);
  clock(4);
  if (over.recorded) await webhook(paid, [own, x]);
  clock(10);
  expect(provider.out()).toBe(2 * OWED);
  return { ...made, x };
}

(RUN ? describe : describe.skip)("a payment's card refund debts, taken together, on PostgreSQL (ALP-1129)", { timeout: 60_000 }, () => {
  let found: Date;
  let restoreBudget: () => void = () => {};
  beforeAll(async () => {
    const url = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
    assertSafeRaceDbUrl(url, "ALP-1129 card refund debts already covered");
    process.env.DATABASE_URL = url;
    ({ prisma: db } = await import("@/lib/prisma"));
    store = await import("@/lib/card-refund-dashboard-answer-store");
    origin = await import("@/lib/card-refund-still-owed-origin");
    deadRow = await import("@/lib/card-refund-dead-row");
    transactions = await import("@/lib/payment-transactions");
    recovery = await import("@/lib/payment-recovery");
    notes = await import("@/lib/recorded-card-refund-notes");
    clubFormat = await import("@/lib/club-format-settings");
    actions = await import("@/lib/card-refund-dead-row-actions");
    anotherWay = await import("@/lib/card-refund-paid-another-way");
    officer = await import("@/lib/card-refund-dashboard-answer-officer");
    cancel = await import("@/lib/booking-cancel");
    reads = await import("@/lib/card-refund-debts-read");
    const rows = await db.$queryRaw<Array<{ finished_at: Date | null }>>`
      SELECT "finished_at" FROM "_prisma_migrations" WHERE "migration_name" IN (${LEDGER_MIGRATION}, ${CUTOFF_MIGRATION}, ${UNEXPLAINED_MIGRATION})`;
    if (rows.length !== 3 || rows.some((row) => row.finished_at === null)) {
      throw new Error("The race database lacks the refund ledger migrations: run prisma migrate deploy against it first.");
    }
    startSeconds = Math.max(...rows.map((row) => Math.floor(row.finished_at!.getTime() / 1000))) + 3_600;
    await cleanHistories(db, PREFIX);
    await seedHistoryFixtures(db, PREFIX);
  }, 60_000);
  // The cases here share one clock, so each hands back the instant it found.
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

  describe("$160.00 owed on two debts and $160.00 out: the other debt is held, not sent", () => {
    it.each([["is not recorded", false], ["has been recorded since", true]] as const)("case 1: the first debt was also paid by the app's own refund, whose lost reply %s", async (_what, recorded) => {
      const { paid, provider, own } = await paidTwice({ recorded });
      const b = await owes(paid, "B", 9);
      await expectHeld(provider, b, [own]);
      // The row reads as owing $80.00, which is why nothing but the debts together can tell.
      expect([provider.out(), await stillOwed(paid, b.id)]).toEqual([2 * OWED, OWED]);
    });

    it("case 1: both debts were raised before the app's own refund was made, so the owed figure puts it on the second", async () => {
      const paid = await paidByCard();
      const provider = stripe(paid);
      const a = await owes(paid, "A", 0);
      const b = await owes(paid, "B", 0.5);
      provider.answers.lost = 1;
      clock(1);
      expect(await run(a)).toBe("failed");
      const own = provider.kept[0]!;
      const x = provider.dashboard("X", 2);
      clock(3);
      await webhook(paid, [x]);
      await answer(paid, a, x);
      await nothingLeftOwed(a, [x]);
      clock(10);
      await expectHeld(provider, b, [own]);
      expect([provider.out(), await stillOwed(paid, b.id)]).toEqual([2 * OWED, 0]);
      // Nothing is shown as owed, so the officer closes it with Nothing left owed.
      await nothingLeftOwed(b, [own]);
      expect(await rowOf(b.id)).toMatchObject({ status: "SUCCEEDED", allocationPlan: [{ madeRefundId: own.id }] });
    });

    it("case 2: both refunds are on the first debt's charge, and the second debt is on another", async () => {
      const { paid, provider, own } = await paidTwice();
      const b = await owes(paid, "B", 9, OWED, paid.other);
      await expectHeld(provider, b, [own]);
      expect([provider.out(), await stillOwed(paid, b.id)]).toEqual([2 * OWED, OWED]);
    });

    it("MUTATION: case 2 on the refund of a card payment an edit replaced, whose row keeps no plan", async () => {
      const { paid, provider, own } = await paidTwice();
      const { id: chargeId, intentId } = paid.other;
      const b = await db.paymentRecoveryOperation.create({ data: {
        type: "REFUND_SUPERSEDED_PAYMENT", bookingId: paid.id, paymentId: paid.paymentId, paymentTransactionId: chargeId, paymentIntentId: intentId, amountCents: OWED,
        idempotencyKey: buildSupersededPaymentRefundRecoveryIdempotencyKey(chargeId, intentId), nextRetryAt: null, createdAt: new Date(seconds(9) * 1000),
      } });
      await expectHeld(provider, b, [own]);
      expect(provider.out()).toBe(2 * OWED);
    });

    it("case 3: the first debt was paid by two dashboard refunds made before the second was raised", async () => {
      const paid = await paidByCard();
      const provider = stripe(paid);
      const a = await owes(paid, "A", 0);
      const y = provider.dashboard("Y", 1);
      const x = provider.dashboard("X", 2);
      clock(3);
      await webhook(paid, [x]);
      expect(await run(a)).toBe("succeeded");
      clock(4);
      await webhook(paid, [y, x]);
      clock(10);
      const b = await owes(paid, "B", 9);
      await expectHeld(provider, b, [y]);
      expect([provider.out(), await stillOwed(paid, b.id)]).toEqual([2 * OWED, OWED]);
      // It is outside the app, so the words say so, and where to record what it paid.
      expect((await rowOf(b.id)).lastError).toContain(`Made outside the app, not by it: ${y.id}.`);
    });

    it("trying the card again is held again: the figure still reads $80.00", async () => {
      const { paid, provider, own } = await paidTwice();
      const b = await owes(paid, "B", 9);
      await expectHeld(provider, b, [own]);
      expect(await tryAgain(paid, b)).toBe("failed");
      expect([provider.out(), refundsToCheckIn((await rowOf(b.id)).lastError)]).toEqual([2 * OWED, [own.id]]);
    });

    it("the ordinary case keeps its own hold: an unanswered dashboard refund made after both debts", async () => {
      const paid = await paidByCard();
      const provider = stripe(paid);
      const a = await owes(paid, "A", 0);
      const b = await owes(paid, "B", 0.5);
      const x = provider.dashboard("X", 2);
      const y = provider.dashboard("Y", 3);
      clock(4);
      await webhook(paid, [x, y]);
      expect([await run(a), await run(b), provider.out()]).toEqual(["failed", "failed", 2 * OWED]);
      expect((await rowOf(b.id)).lastError).toContain("(INV-PAY-145)");
    });

    it("case 4: an officer's answer that a refund paid none of these debts is the authority, so the debt is sent", async () => {
      const paid = await paidByCard();
      const provider = stripe(paid);
      const a = await owes(paid, "A", 0);
      const b = await owes(paid, "B", 0.5);
      const x = provider.dashboard("X", 2);
      const y = provider.dashboard("Y", 3);
      clock(4);
      await webhook(paid, [x, y]);
      await answer(paid, a, x);
      await answer(paid, b, y, true);
      clock(10);
      expect([await tryAgain(paid, b), provider.out()]).toEqual(["succeeded", 3 * OWED]);
    });
  });

  describe("a debt nothing has paid is still sent", () => {
    it("one $80.00 refund for two debts", async () => {
      const { paid, provider, a } = await lostReply();
      const b = await owes(paid, "B", 9);
      clock(10);
      expect([await run(b), await run(a), provider.out()]).toEqual(["succeeded", "succeeded", 2 * OWED]);
    });

    it.each(["failed", "canceled"] as const)("the other refund of the first debt %s after it was recorded", async (status) => {
      const { paid, provider, own } = await paidTwice({ recorded: true });
      await fails(paid, provider, own.id, status);
      const b = await owes(paid, "B", 9);
      expect([await run(b), provider.out()]).toEqual(["succeeded", 2 * OWED]);
    });

    it("the held row goes on Try the card again once the app's own refund of the first debt has failed", async () => {
      const { paid, provider, own } = await paidTwice();
      const b = await owes(paid, "B", 9);
      await expectHeld(provider, b, [own]);
      clock(11);
      await fails(paid, provider, own.id);
      expect([await tryAgain(paid, b), provider.out()]).toEqual(["succeeded", 2 * OWED]);
    });

    it("the dashboard refund the first debt closed on fails while the second is held on the app's own: both rows wait for an officer, and both say what is true now", async () => {
      const { paid, provider, own, x } = await paidTwice();
      const b = await owes(paid, "B", 9);
      await expectHeld(provider, b, [own]);
      clock(11);
      await fails(paid, provider, x.id);
      const again = await db.paymentRecoveryOperation.findUniqueOrThrow({ where: { idempotencyKey: buildCardRefundFailedLaterRecoveryKey(x.id) } });
      clock(12);
      // The app cannot tell whether its own refund paid this debt, which it was made for, or another: held on the same refund as B (INV-PAY-147).
      expect([await run(again), provider.out()]).toEqual(["failed", OWED]);
      expect(refundsToCheckIn((await rowOf(again.id)).lastError)).toEqual([own.id]);
      // $80.00 of $160.00 has gone back. B's words no longer say that both debts may be covered without saying that a refund has failed.
      const { status, lastError } = await rowOf(b.id);
      expect([status, refundsToCheckIn(lastError)]).toEqual(["FAILED", [own.id, x.id]]);
      expect(lastError).toContain(`Stripe has since reported ${x.id} failed, so no money went back by it.`);
      expect([await stillOwed(paid, again.id), await stillOwed(paid, b.id)]).toEqual([OWED, OWED]);
      // Told once: the same delivery again changes nothing.
      await fails(paid, provider, x.id);
      expect((await rowOf(b.id)).lastError).toBe(lastError);
    });

    it("a run after the dashboard refund the first debt closed on has failed: its new row is what the other refund pays", async () => {
      const { paid, provider, own, x } = await paidTwice();
      const b = await owes(paid, "B", 9);
      await expectHeld(provider, b, [own]);
      clock(11);
      await fails(paid, provider, x.id);
      // STATED LIMIT (#4492, ALP-1098): while a refund that failed later is on the payment, Stuck States offers no button on the held row.
      await expect(tryAgain(paid, b)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("A refund Stripe failed later is on this payment") });
      await db.paymentRecoveryOperation.update({ where: { id: b.id }, data: { attempts: 0 } });
      expect([await run(b), provider.out()]).toEqual(["succeeded", 2 * OWED]);
    });

    it("$80.00 of goodwill made before any debt, once an officer has said so (ALP-1242)", async () => {
      const paid = await paidByCard();
      const provider = stripe(paid);
      const goodwill = provider.dashboard("goodwill", 0);
      clock(1);
      await webhook(paid, [goodwill]);
      const b = await owes(paid, "B", 9);
      clock(10);
      await expectWaiting(provider, b, [goodwill]);
      await said(paid, b, goodwill, { paysNone: true });
      expect([(await rowOf(b.id)).status, provider.out()]).toEqual(["SUCCEEDED", 2 * OWED]);
    });

    it("$10.00 of goodwill on the first debt's charge, after that debt was paid, once an officer has said so (ALP-1242)", async () => {
      const paid = await paidByCard();
      const provider = stripe(paid);
      const a = await owes(paid, "A", 0);
      clock(1);
      expect(await run(a)).toBe("succeeded");
      const goodwill = provider.dashboard("goodwill", 2, 1_000);
      clock(3);
      await webhook(paid, provider.kept.filter(({ id }) => id !== goodwill.id).concat(goodwill));
      const b = await owes(paid, "B", 9);
      clock(10);
      await expectWaiting(provider, b, [goodwill]);
      await said(paid, b, goodwill, { paysNone: true });
      expect([(await rowOf(b.id)).status, provider.out()]).toEqual(["SUCCEEDED", 2 * OWED + 1_000]);
    });

    it("the debt paid twice is another booking's", async () => {
      await paidTwice();
      const paid = await paidByCard();
      const provider = stripe(paid);
      const b = await owes(paid, "B", 9);
      expect([await run(b), provider.out()]).toEqual(["succeeded", OWED]);
    });

    it("the refund is another open debt's own, its reply lost: both are right", async () => {
      const paid = await paidByCard();
      const provider = stripe(paid);
      const a = await owes(paid, "A", 0);
      const b = await owes(paid, "B", 0.5);
      const c = await owes(paid, "C", 0.7);
      clock(1);
      expect(await run(a)).toBe("succeeded");
      provider.answers.lost = 1;
      expect(await run(c)).toBe("failed");
      clock(10);
      expect([await run(b), await run(c), provider.out()]).toEqual(["succeeded", "succeeded", 3 * OWED]);
    });
  });

  describe("a cancellation", () => {
    const policy = (refundPercentage: number) => db.cancellationPolicy.create({ data: { lodgeId: names.lodgeId, daysBeforeStay: 0, refundPercentage, fixedFeeCents: 0 } });
    /** $600.00 paid; an edit's $80.00 goes back twice; then the booking is cancelled, and its card refund does not reach Stripe. */
    async function cancelledAfterPaidTwice(refundPercentage: number, recorded: boolean) {
      const paid = await paidOnOneCharge();
      const provider = stripe(paid);
      await policy(refundPercentage);
      const a = await owes(paid, "A", 0);
      provider.answers.lost = 1;
      clock(1);
      expect(await run(a)).toBe("failed");
      const own = provider.kept[0]!;
      const x = provider.dashboard("X", 2);
      clock(3);
      await webhook(paid, [x]);
      expect(await run(a)).toBe("succeeded");
      clock(4);
      if (recorded) await webhook(paid, [own, x]);
      clock(20);
      provider.answers.down = true;
      await cancel.cancelBooking(paid.id, names.officerId, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "card");
      provider.answers.down = false;
      const row = await db.paymentRecoveryOperation.findFirstOrThrow({ where: { bookingId: paid.id, status: { not: "SUCCEEDED" } } });
      clock(30);
      return { paid, provider, own, row };
    }

    it("a full one that had counted both refunds is sent: $440.00 more, $600.00 of $600.00", async () => {
      const { provider, row } = await cancelledAfterPaidTwice(100, true);
      expect(row.amountCents).toBe(CHARGED - 2 * OWED);
      expect([await run(row), provider.out()]).toEqual(["succeeded", CHARGED]);
    });

    it("a full one sized before the app's own refund was known is held: $520.00 more would be $680.00 of $600.00", async () => {
      const { provider, own, row } = await cancelledAfterPaidTwice(100, false);
      expect(row.amountCents).toBe(CHARGED - OWED);
      await expectHeld(provider, row, [own]);
      expect(provider.out()).toBe(2 * OWED);
    });

    it("one that keeps part by the club's policy is held, though both refunds were recorded first", async () => {
      const { provider, own, row } = await cancelledAfterPaidTwice(50, true);
      await expectHeld(provider, row, [own]);
      expect(provider.out()).toBe(2 * OWED);
    });
  });

  describe("one $80.00 spare over several open debts holds one of them, whoever runs first", () => {
    const orders = [["B then C", "BC"], ["C then B", "CB"], ["both at once", "both"]] as const;
    it.each(orders)("%s", async (_what, order) => {
      const { paid, provider } = await paidTwice();
      const b = await owes(paid, "B", 8);
      const c = await owes(paid, "C", 9);
      const outcomes = order === "both" ? await Promise.all([run(b), run(c)]) : order === "BC" ? [await run(b), await run(c)] : [await run(c), await run(b)];
      expect([...outcomes].sort()).toEqual(["failed", "succeeded"]);
      expect(provider.out()).toBe(3 * OWED);
      // The first to ask is the one held.
      if (order !== "both") expect((await rowOf((order === "BC" ? b : c).id)).status).toBe("FAILED");
    });

    /** Runs the first, and starts `next` once the first is reading its payment's debts, so it queues behind that reading for the Payment row. */
    async function whileReading<T>(first: Owed, next: () => Promise<T>) {
      const real = origin.cardRefundCarriedTo;
      let other: Promise<T> | undefined;
      vi.spyOn(origin, "cardRefundCarriedTo").mockImplementationOnce(async (tx, rows) => {
        other = next();
        other.catch(() => {});
        await untilBlockedBy(db, [await backendPid(tx as never)]);
        return real(tx, rows);
      });
      return [await run(first), await other!] as const;
    }

    it("MUTATION: both at once, the second waiting on the first's reading: it finds the first held, and is sent", async () => {
      const { paid, provider } = await paidTwice();
      const [b, c] = [await owes(paid, "B", 8), await owes(paid, "C", 9)];
      const read: unknown[] = [];
      const outcomes = await whileReading(b, () => {
        const real = origin.cardRefundCarriedTo;
        // What the second reads under the lock is the first's one write: the failure and its reason together.
        vi.mocked(origin.cardRefundCarriedTo).mockImplementationOnce(async (tx, rows) => {
          read.push(await (tx as typeof db).paymentRecoveryOperation.findUniqueOrThrow({ where: { id: b.id }, select: { status: true, attempts: true, nextRetryAt: true, lastError: true } }));
          return real(tx, rows);
        });
        return run(c);
      });
      expect(read).toEqual([{ status: "FAILED", attempts: 5, nextRetryAt: null, lastError: expect.stringContaining(REFUNDS_BEYOND_DEBTS_HOLD_REASON) }]);
      expect([outcomes, provider.out()]).toEqual([["failed", "succeeded"], 3 * OWED]);
    });

    it.each([["equal", OWED], ["covered only in part", 13_000]] as const)("a debt already held on it (%s) keeps it, and one raised since is sent", async (_what, cents) => {
      const { paid, provider, own } = await paidTwice();
      const b = await owes(paid, "B", 8, cents);
      await expectHeld(provider, b, [own]);
      const c = await owes(paid, "C", 11);
      clock(12);
      expect([await run(c), provider.out(), (await rowOf(b.id)).status]).toEqual(["succeeded", 3 * OWED, "FAILED"]);
    });

    it("the held debt was closed, $50.00 by bank and the rest kept, so its refund is used up and a debt raised since is sent", async () => {
      const { paid, provider, own } = await paidTwice();
      const b = await owes(paid, "B", 8, 13_000);
      await expectHeld(provider, b, [own]);
      clock(11);
      await paidByBank(paid, b, 5_000, "club-keeps");
      expect(refundsToCheckIn((await rowOf(b.id)).lastError)).toEqual([own.id]);
      const c = await owes(paid, "C", 12);
      clock(13);
      expect([await run(c), provider.out()]).toEqual(["succeeded", 3 * OWED]);
    });

    it("the held debt was paid by bank in full, so its refund is still left over and holds the next", async () => {
      const { paid, provider, own } = await paidTwice();
      const b = await owes(paid, "B", 8);
      await expectHeld(provider, b, [own]);
      clock(11);
      await paidByBank(paid, b);
      const c = await owes(paid, "C", 12);
      clock(13);
      await expectHeld(provider, c, [own]);
    });

    it("another debt the app gave up on is not left to take it: an officer would pay that one by bank", async () => {
      const { paid, provider, own } = await paidTwice();
      const b = await owes(paid, "B", 8);
      const c = await owes(paid, "C", 9);
      await dead(c.id);
      await expectHeld(provider, b, [own]);
      await paidByBank(paid, c);
      expect(provider.out()).toBe(2 * OWED);
    });

    const audits = (id: string) => db.auditLog.count({ where: { entityId: id, action: "booking-payment.card-refund.resend-held" } });

    it.each([["the refund it is held on", "own"], ["the refund the other debt closed on", "x"]] as const)("MUTATION: %s fails while it is being held: that waits for the payment row, finds it held and tells of it", async (_what, which) => {
      const made = await paidTwice();
      const { paid, provider } = made;
      const b = await owes(paid, "B", 8);
      const failed = made[which];
      expect(await whileReading(b, () => fails(paid, provider, failed.id))).toEqual(["failed", undefined]);
      const { status, lastError } = await rowOf(b.id);
      expect([status, lastError]).toEqual(["FAILED", expect.stringContaining(`Stripe has since reported ${failed.id} failed, so no money went back by it.`)]);
      expect([await audits(b.id), provider.out()]).toEqual([1, OWED]);
    });

    it("MUTATION: a run whose claim another run took while it was reading holds nothing, and says nothing of it", async () => {
      const { paid, provider } = await paidTwice();
      const b = await owes(paid, "B", 8);
      const real = origin.cardRefundCarriedTo;
      const claimedSince = { attempts: 2, processingStartedAt: new Date(seconds(20) * 1000) };
      vi.spyOn(origin, "cardRefundCarriedTo").mockImplementationOnce(async (tx, rows) => {
        await db.paymentRecoveryOperation.update({ where: { id: b.id }, data: claimedSince });
        return real(tx, rows);
      });
      await run(b);
      expect(await db.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: b.id }, select: { status: true, attempts: true, processingStartedAt: true, lastError: true } })).toEqual({ status: "PROCESSING", ...claimedSince, lastError: null });
      expect([await audits(b.id), provider.out()]).toEqual([0, 2 * OWED]);
    });

    it("a card payment an edit replaced has nothing left to refund, so it takes none of it and is not held", async () => {
      const { paid, provider, own } = await paidTwice();
      const { id: chargeId, intentId } = paid.other;
      await db.paymentTransaction.update({ where: { id: chargeId }, data: { refundedAmountCents: CHARGED, status: "REFUNDED" } });
      const b = await owes(paid, "B", 8);
      const s = await db.paymentRecoveryOperation.create({ data: {
        type: "REFUND_SUPERSEDED_PAYMENT", bookingId: paid.id, paymentId: paid.paymentId, paymentTransactionId: chargeId, paymentIntentId: intentId, amountCents: OWED,
        idempotencyKey: buildSupersededPaymentRefundRecoveryIdempotencyKey(chargeId, intentId), createdAt: new Date(seconds(9) * 1000),
      } });
      await waits(s);
      expect(await run(s)).toBe("succeeded");
      await db.paymentRecoveryOperation.update({ where: { id: s.id }, data: { succeededAt: null } });
      await waits(s);
      await expectHeld(provider, b, [own]);
      expect(provider.out()).toBe(2 * OWED);
    });

    it.each([...orders, ["B then C, C waiting on B's reading", "BC, forced"]] as const)("the refund was made between them, so the owed figure puts it on the older: %s", async (_what, order) => {
      const paid = await paidByCard();
      const provider = stripe(paid);
      const a = await owes(paid, "A", 0);
      const b = await owes(paid, "B", 0.5);
      provider.answers.lost = 1;
      clock(1);
      expect(await run(a)).toBe("failed");
      const own = provider.kept[0]!;
      const x = provider.dashboard("X", 2);
      clock(3);
      await webhook(paid, [x]);
      await answer(paid, a, x);
      await nothingLeftOwed(a, [x]);
      clock(4);
      await webhook(paid, [own, x]);
      const c = await owes(paid, "C", 9);
      clock(10);
      const outcomes = order === "BC, forced" ? await whileReading(b, () => run(c)) : order === "both" ? await Promise.all([run(b), run(c)]) : order === "BC" ? [await run(b), await run(c)] : [await run(c), await run(b)];
      expect([...outcomes].sort()).toEqual(["failed", "succeeded"]);
      expect(provider.out()).toBe(3 * OWED);
      const settled = [(await rowOf(b.id)).status, (await rowOf(c.id)).status];
      // A row nobody has started may be its door's, so C asked first is held; else the refund is B's.
      if (order !== "both") expect(settled).toEqual(order === "CB" ? ["SUCCEEDED", "FAILED"] : ["FAILED", "SUCCEEDED"]);
    });

    it("a held debt that reads as paid is not told when the other refund fails: that failure raises the debt still owed", async () => {
      const paid = await paidByCard();
      const provider = stripe(paid);
      const a = await owes(paid, "A", 0);
      const b = await owes(paid, "B", 0.5);
      provider.answers.lost = 1;
      clock(1);
      await run(a);
      const own = provider.kept[0]!;
      const x = provider.dashboard("X", 2);
      clock(3);
      await webhook(paid, [x]);
      await answer(paid, a, x);
      await nothingLeftOwed(a, [x]);
      clock(4);
      await webhook(paid, [own, x]);
      clock(10);
      await expectHeld(provider, b, [own]);
      const { lastError } = await rowOf(b.id);
      expect(await stillOwed(paid, b.id)).toBe(0);
      clock(11);
      await fails(paid, provider, x.id);
      const rows = await db.paymentRecoveryOperation.findMany({ where: { paymentId: paid.paymentId, status: { not: "SUCCEEDED" } }, select: { id: true } });
      const owed = await Promise.all(rows.map(({ id }) => stillOwed(paid, id)));
      expect([provider.out(), owed.reduce((sum, cents) => sum + cents, 0)]).toEqual([OWED, OWED]);
      expect(rows).toHaveLength(2);
      expect((await rowOf(b.id)).lastError).toBe(lastError);
    });

    it.each([["the $80.00 one first", 2 * OWED + 26_000], ["the $260.00 one first, held whole: an officer pays the $180.00 still owed", 3 * OWED]] as const)("debts of $80.00 and $260.00, %s", async (what, out) => {
      const { paid, provider, own } = await paidTwice();
      const debts = [await owes(paid, "B", 8), await owes(paid, "C", 9, 26_000)];
      const [first, second] = what.startsWith("the $80.00") ? debts : [...debts].reverse();
      await expectHeld(provider, first!, [own]);
      expect([await run(second!), provider.out()]).toEqual(["succeeded", out]);
    });

    it("a $40.00 spare holds an $80.00 debt whole: an officer pays the $40.00 still owed", async () => {
      const paid = await paidByCard();
      const provider = stripe(paid);
      const a = await owes(paid, "A", 0, 4_000);
      provider.answers.lost = 1;
      clock(1);
      expect(await run(a)).toBe("failed");
      const own = provider.kept[0]!;
      const x = provider.dashboard("X", 2, 4_000);
      clock(3);
      await webhook(paid, [x]);
      expect(await run(a)).toBe("succeeded");
      const b = await owes(paid, "B", 9);
      clock(10);
      await expectHeld(provider, b, [own]);
      // Paid another way takes the part, and the club keeps the rest, which the member already has.
      await paidByBank(paid, b, 4_000, "club-keeps");
      expect([provider.out(), (await rowOf(b.id)).status]).toEqual([8_000, "SUCCEEDED"]);
    });
  });

  describe("however the first debt was settled besides", () => {
    it("by bank transfer in full", async () => {
      const { paid, provider, a, own } = await lostReply();
      clock(2);
      await paidByBank(paid, a);
      const b = await owes(paid, "B", 9);
      clock(10);
      await expectHeld(provider, b, [own]);
      expect(provider.out()).toBe(OWED);
    });

    it.each(["open", "paid"] as const)("by bank transfer in part, and the rest is %s", async (rest) => {
      const { paid, provider, a, own } = await lostReply();
      clock(2);
      await paidByBank(paid, a, 3_000);
      const [restRow] = await db.paymentRecoveryOperation.findMany({ where: { bookingId: paid.id, status: { not: "SUCCEEDED" } } });
      expect(restRow!.amountCents).toBe(5_000);
      clock(3);
      if (rest === "paid") await paidByBank(paid, restRow!, 5_000);
      const b = await owes(paid, "B", 9);
      clock(10);
      await expectHeld(provider, b, [own]);
      expect(provider.out()).toBe(OWED);
    });

    it("by a third refund, after the one it closed on failed", async () => {
      const { paid, provider, own, x } = await paidTwice();
      provider.becomes(x.id, "failed");
      clock(5);
      await webhook(paid, [provider.kept.find(({ id }) => id === x.id)!]);
      const raised = await db.paymentRecoveryOperation.findUniqueOrThrow({ where: { idempotencyKey: buildCardRefundFailedLaterRecoveryKey(x.id) } });
      const z = provider.dashboard("Z", 7);
      clock(8);
      await webhook(paid, [z]);
      await nothingLeftOwed(raised, [z]);
      expect((await rowOf(raised.id)).status).toBe("SUCCEEDED");
      const b = await owes(paid, "B", 9);
      clock(10);
      await expectHeld(provider, b, [own]);
      expect(provider.out()).toBe(2 * OWED);
    });

    it("on a row an older release closed with no refund marked on it", async () => {
      const { paid, provider, a, own } = await paidTwice({ recorded: true });
      await db.paymentRecoveryOperation.update({ where: { id: a.id }, data: { allocationPlan: [{ paymentTransactionId: paid.charge.id, amountCents: OWED }] } });
      await deleteDashboardAnswers(db, [paid.paymentId]);
      const b = await owes(paid, "B", 9);
      expect(await run(b)).toBe("failed");
      const held = refundsToCheckIn((await rowOf(b.id)).lastError);
      expect(held).toHaveLength(1);
      expect([provider.out(), [own.id].concat(provider.kept.map(({ id }) => id))]).toEqual([2 * OWED, expect.arrayContaining(held)]);
    });

    /** The debt moves to a row of its own by an officer's Undo of X, which paid none of the debts, and a bank transfer closes that row for `cents` of it. The app's own refund is recorded only then, by `by`. */
    async function movedAndPaidByBank(cents = OWED, rest: "club-keeps" | "still-owed" = "still-owed", before: (moved: { id: string }) => Promise<unknown> = async () => {}) {
      const { paid, provider, a, own } = await lostReply();
      const x = provider.dashboard("X", 2);
      clock(3);
      await webhook(paid, [x]);
      expect(await run(a)).toBe("succeeded");
      clock(4);
      await undo(a, x);
      const moved = await db.paymentRecoveryOperation.findFirstOrThrow({ where: { bookingId: paid.id, status: { not: "SUCCEEDED" } }, select: { id: true } });
      await answer(paid, { id: moved.id, cents: OWED, charge: paid.charge }, x, true);
      clock(5);
      await before(moved);
      await paidByBank(paid, moved, cents, rest);
      clock(8);
      return { paid, provider, own, x, moved };
    }

    it.each([["the webhook records", true], ["the second debt's own run records", false]] as const)("moved by an Undo and then by bank transfer in full, before %s the app's own refund", async (_what, byWebhook) => {
      const { paid, provider, own, x, moved } = await movedAndPaidByBank();
      if (byWebhook) await webhook(paid, [own, x]);
      const b = await owes(paid, "B", 9);
      clock(10);
      await expectHeld(provider, b, [own]);
      expect((await rowOf(moved.id)).allocationPlan).toMatchObject([{ madeRefundId: own.id }]);
      expect(provider.out()).toBe(2 * OWED);
    });

    it("moved by an Undo, its own run held on the app's own refund, and then paid by bank transfer in full all the same", async () => {
      const { paid, provider, own, moved } = await movedAndPaidByBank(OWED, "still-owed", (debt) => run(debt));
      expect((await rowOf(moved.id)).allocationPlan).not.toMatchObject([{ madeRefundId: own.id }]);
      const b = await owes(paid, "B", 9);
      clock(10);
      await expectHeld(provider, b, [own]);
      // The recorder marks it on the closed row then, though it had recorded it before that close.
      expect((await rowOf(moved.id)).allocationPlan).toMatchObject([{ madeRefundId: own.id }]);
      expect(provider.out()).toBe(2 * OWED);
    });

    it.each([["open", 0], ["paid by bank transfer too", 1]] as const)("moved by an Undo and then by bank transfer in part, the rest %s, before the app's own refund is recorded", async (_what, paidToo) => {
      const { paid, provider, own, x } = await movedAndPaidByBank(3_000);
      const rest = await db.paymentRecoveryOperation.findFirstOrThrow({ where: { bookingId: paid.id, status: { not: "SUCCEEDED" } }, select: { id: true, amountCents: true } });
      expect(rest.amountCents).toBe(5_000);
      if (paidToo) await paidByBank(paid, rest, 5_000);
      clock(8.5);
      await webhook(paid, [own, x]);
      const b = await owes(paid, "B", 9);
      clock(10);
      await expectHeld(provider, b, [own]);
      expect(provider.out()).toBe(2 * OWED);
    });

    it.each([["open", "A first"], ["open", "B first"], ["closed", "A first"], ["closed", "B first"]] as const)("the match with the first debt is undone, its row %s: %s", async (row, order) => {
      const { paid, provider, a } = await lostReply();
      const x = provider.dashboard("X", 2);
      clock(3);
      await webhook(paid, [x]);
      if (row === "closed") await nothingLeftOwed(a, [x]);
      else await dead(a.id);
      const b = await owes(paid, "B", 9);
      clock(10);
      await undo(a, x);
      const rowsOfA = await db.paymentRecoveryOperation.findMany({ where: { bookingId: paid.id, status: { not: "SUCCEEDED" }, id: { not: b.id } }, select: { id: true } });
      const queue = order === "A first" ? [...rowsOfA, b] : [b, ...rowsOfA];
      for (let round = 0; round < 3; round += 1) {
        for (const each of queue) if ((await rowOf(each.id)).status !== "SUCCEEDED") await run(each);
      }
      expect([provider.out(), (await rowOf(b.id)).status]).toEqual([2 * OWED, "FAILED"]);
    });
  });

  describe("a refund made by hand that fits no debt: the next card refund waits for an officer to say what it was for (ALP-1242)", () => {
    /** Refunded by hand at minute 1, on either charge, then $80.00 falls due and the app stops it. */
    async function byHandFirst(cents: number, over: { charge?: "other"; owedCents?: number } = {}) {
      const paid = await paidByCard();
      const provider = stripe(paid);
      const hand = provider.dashboard("hand", 1, cents, over.charge ? paid.other : paid.charge);
      const b = await owes(paid, "B", 9, over.owedCents);
      clock(10);
      await expectWaiting(provider, b, [hand]);
      expect([provider.out(), await stillOwed(paid, b.id)]).toEqual([cents, over.owedCents ?? OWED]);
      return { paid, provider, hand, b };
    }
    const owedAgain = (refund: { id: string }) => db.paymentRecoveryOperation.findMany({ where: { idempotencyKey: buildCardRefundFailedLaterRecoveryKey(refund.id) }, select: { id: true, amountCents: true, status: true, attempts: true } });

    describe("case A: the app paid the first $80.00, and it was paid again by hand as $50.00 and $30.00", () => {
      async function caseA() {
        const paid = await paidByCard();
        const provider = stripe(paid);
        const a = await owes(paid, "A", 0);
        clock(1);
        expect(await run(a)).toBe("succeeded");
        const fifty = provider.dashboard("fifty", 2, 5_000);
        const thirty = provider.dashboard("thirty", 3, 3_000);
        clock(4);
        await webhook(paid, provider.kept);
        const b = await owes(paid, "B", 9);
        clock(10);
        await expectWaiting(provider, b, [fifty, thirty]);
        return { paid, provider, a, b, fifty, thirty };
      }

      it.each(["the first debt", "the held one"])("both repaid %s: the second closes, and $160.00 is out for $160.00", async (which) => {
        const { paid, provider, a, b, fifty, thirty } = await caseA();
        const debt = which === "the first debt" ? a : b;
        expect(await said(paid, b, fifty, { debt })).toMatchObject([{ operationId: b.id, kind: "waits", on: [thirty.id] }]);
        expect(await said(paid, b, thirty, { debt })).toMatchObject([{ operationId: b.id, kind: "close", sendCents: 0 }]);
        expect([(await rowOf(b.id)).status, provider.out(), provider.asked.length]).toEqual(["SUCCEEDED", 2 * OWED, 1]);
      });

      it("$50.00 repaid it and $30.00 was goodwill: the app sends $30.00, once", async () => {
        const { paid, provider, b, fifty, thirty } = await caseA();
        await said(paid, b, fifty);
        await said(paid, b, thirty, { paysNone: true, told: 3_000 });
        expect(provider.asked).toHaveLength(1); // the rest waits out the half hour an earlier try could still be going through
        clock(45);
        expect([await run(b), provider.out()]).toEqual(["succeeded", 2 * OWED + 3_000]);
      });
    });

    it.each([["it repaid the held one", false], ["it repaid the first", true]])("case B: $80.00 by hand on the booking's other charge, before the second $80.00 was owed, and %s: it closes at $160.00", async (_what, first) => {
      const paid = await paidByCard();
      const provider = stripe(paid);
      const a = await owes(paid, "A", 0);
      clock(1);
      expect(await run(a)).toBe("succeeded");
      const hand = provider.dashboard("hand", 2, OWED, paid.other);
      const b = await owes(paid, "B", 9);
      clock(10);
      await expectWaiting(provider, b, [hand]);
      expect(await said(paid, b, hand, first ? { debt: a } : {})).toMatchObject([{ operationId: b.id, kind: "close" }]);
      expect([(await rowOf(b.id)).status, provider.out()]).toEqual(["SUCCEEDED", 2 * OWED]);
    });

    it("goodwill: $25.00 by hand holds the $80.00, not a $40.00 owed since, before the answer or after; the $80.00 is sent once", async () => {
      const { paid, provider, hand, b } = await byHandFirst(2_500);
      const c = await owes(paid, "C", 11, 4_000);
      clock(12);
      expect([await run(c), provider.out()]).toEqual(["succeeded", 6_500]);
      expect(await said(paid, b, hand, { paysNone: true, told: OWED })).toMatchObject([{ operationId: b.id, kind: "release", sendCents: OWED }]);
      expect([(await rowOf(b.id)).status, provider.out()]).toEqual(["SUCCEEDED", 14_500]);
      const d = await owes(paid, "D", 13, 4_000);
      clock(14);
      expect([await run(d), provider.out(), provider.asked.length]).toEqual(["succeeded", 18_500, 3]);
    });

    describe("refunded by hand first, and it repaid the card refund owed after it", () => {
      it("$50.00 of $80.00: the officer is shown $30.00, and the app sends that once", async () => {
        const { paid, provider, hand, b } = await byHandFirst(5_000);
        const row = (await anotherWay.listDeadCardRefunds()).find((each) => each.operationId === b.id)!;
        const [asked] = row.dashboardRefunds!;
        expect([asked!.stripeRefundId, asked!.amountCents, asked!.madeAt]).toEqual([hand.id, 5_000, new Date(seconds(1) * 1000).toISOString()]);
        expect(asked!.options!.map(({ debt, refusal, rows }) => [debt?.operationId ?? null, refusal, rows.map(({ sendCents }) => sendCents)])).toEqual([[b.id, null, [3_000]], [null, null, [OWED]]]);
        clock(45);
        expect(await said(paid, b, hand, { told: 3_000 })).toMatchObject([{ kind: "part", sendCents: 3_000 }]);
        expect([(await rowOf(b.id)).status, provider.out()]).toEqual(["SUCCEEDED", OWED]);
        expect(await run(b)).toBe("not-claimed");
        expect(provider.out()).toBe(OWED);
      });

      it.each([["exactly", OWED], ["more than", 10_000]])("%s what was owed: it closes and nothing is sent", async (_what, cents) => {
        const { paid, provider, hand, b } = await byHandFirst(cents);
        expect(await said(paid, b, hand)).toMatchObject([{ kind: "close" }]);
        expect([(await rowOf(b.id)).status, provider.asked, provider.out()]).toEqual(["SUCCEEDED", [], cents]);
      });

      it.each(["failed", "canceled"] as const)("$80.00 that closed it, and Stripe then %s it: the $80.00 is owed again once, on a row for a person that the app does not send", async (status) => {
        const { paid, provider, hand, b } = await byHandFirst(OWED);
        await said(paid, b, hand);
        clock(20);
        await fails(paid, provider, hand.id, status);
        await fails(paid, provider, hand.id, status);
        const again = await owedAgain(hand);
        expect(again).toMatchObject([{ amountCents: OWED, status: "PENDING", attempts: 5 }]);
        expect(await run(again[0]!)).toBe("not-claimed");
        expect([await stillOwed(paid, again[0]!.id), (await rowOf(b.id)).status, provider.out(), provider.asked]).toEqual([OWED, "SUCCEEDED", 0, []]);
        expect((await anotherWay.listDeadCardRefunds()).filter(({ bookingId }) => bookingId === paid.id)).toMatchObject([{ operationId: again[0]!.id, owedCents: OWED, paidAnotherWayRefusal: null }]);
      });

      it.each(["failed", "canceled"] as const)("$50.00 of it, the $30.00 sent, and Stripe then %s the $50.00: only the $50.00 is owed again", async (status) => {
        const { paid, provider, hand, b } = await byHandFirst(5_000);
        clock(45);
        await said(paid, b, hand);
        clock(50);
        await fails(paid, provider, hand.id, status);
        const again = await owedAgain(hand);
        expect(again).toMatchObject([{ amountCents: 5_000, status: "PENDING", attempts: 5 }]);
        expect(await run(again[0]!)).toBe("not-claimed");
        expect([await stillOwed(paid, again[0]!.id), provider.out()]).toEqual([5_000, 3_000]);
      });

      it("undone before the $30.00 goes: the $80.00 is on hold again, the same answer is offered again, and it sends $30.00", async () => {
        const { paid, provider, hand, b } = await byHandFirst(5_000);
        await said(paid, b, hand);
        await undo(b, hand);
        expect(await stillOwed(paid, b.id)).toBe(OWED);
        const row = (await anotherWay.listDeadCardRefunds()).find((each) => each.operationId === b.id);
        expect(row?.dashboardRefunds?.[0]?.options?.map(({ debt }) => debt?.operationId ?? null)).toEqual([b.id, null]);
        clock(45);
        await said(paid, b, hand);
        expect([(await rowOf(b.id)).status, provider.out()]).toEqual(["SUCCEEDED", OWED]);
      });

      it("$100.00 for the $80.00, and $40.00 owed since is held on the $20.00 left: the answer given settles it, and $20.00 is sent", async () => {
        const { paid, provider, hand, b } = await byHandFirst(10_000);
        await said(paid, b, hand);
        const c = await owes(paid, "C", 11, 4_000);
        clock(12);
        await expectHeld(provider, c, [hand]);
        const [choice] = (await anotherWay.listDeadCardRefunds()).find((each) => each.operationId === c.id)!.dashboardRefunds!;
        expect(choice).toMatchObject({ stripeRefundId: hand.id, state: "paid-another", options: [{ refusal: null, rows: [{ operationId: c.id, kind: "part", sendCents: 2_000 }] }] });
        clock(45);
        expect(await said(paid, c, hand, { debt: b })).toMatchObject([{ operationId: c.id, kind: "part", sendCents: 2_000 }]);
        expect([(await rowOf(c.id)).status, provider.out()]).toEqual(["SUCCEEDED", 12_000]);
      });

      it("it cannot also be named for a second card refund: its $50.00 pays once", async () => {
        const { paid, provider, hand, b } = await byHandFirst(5_000);
        await said(paid, b, hand);
        const c = await owes(paid, "C", 11, 4_000);
        await dead(c.id);
        await expect(said(paid, c, hand)).rejects.toMatchObject({ status: 409, message: "This Stripe refund already has an answer. Undo that answer first." });
        clock(45);
        expect([await run(b), provider.out(), await stillOwed(paid, c.id)]).toEqual(["succeeded", OWED, 4_000]);
      });

      it("nor for one it does not hold: the answer is refused, and nothing is written", async () => {
        const { paid, provider, hand } = await byHandFirst(5_000);
        const c = await owes(paid, "C", 11, 4_000);
        await dead(c.id);
        await expect(said(paid, c, hand)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("made before that card refund was owed") });
        expect(await db.cardRefundDashboardAnswer.count({ where: { stripeRefundId: hand.id, answered: true } })).toBe(0);
        expect(provider.asked).toEqual([]);
      });

      it.each([["the same answer", false], ["two different answers", true]])("two officers at once, %s: one stands and its cents go back once", async (_what, differ) => {
        const { paid, provider, hand, b } = await byHandFirst(5_000);
        clock(45);
        const owed = await stillOwed(paid, b.id);
        const give = (paysNone: boolean) => officer.answerDashboardRefund({ operationId: b.id, stripeRefundId: hand.id, actingMemberId: names.officerId, expectedOwedCents: owed, paysNone });
        const both = await Promise.allSettled([give(false), give(differ)]);
        expect(both.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
        expect(await db.cardRefundDashboardAnswer.findMany({ where: { stripeRefundId: hand.id, undoneAt: null }, select: { answered: true } })).toEqual([{ answered: true }]);
        const repaid = (both[0] as { status: string }).status === "fulfilled" || !differ;
        expect([(await rowOf(b.id)).status, provider.asked.length, provider.out()]).toEqual(["SUCCEEDED", 1, repaid ? OWED : OWED + 5_000]);
      });
    });

    describe("beside a refund Stripe failed, once the answer is in the app sends what it was about to", () => {
      /** The app paid A, and Stripe failed it. */
      async function failedLater(charges: () => Promise<Paid> = paidByCard) {
        const paid = await charges();
        const provider = stripe(paid);
        const a = await owes(paid, "A", 0);
        clock(1);
        expect(await run(a)).toBe("succeeded");
        return { paid, provider, a, sent: provider.kept[0]! };
      }

      it("MUTATION: A's $80.00 failed and went again, then goodwill of $25.00: B's $80.00 is held, and goes on the answer", async () => {
        const { paid, provider, sent } = await failedLater();
        clock(2);
        await fails(paid, provider, sent.id);
        clock(3);
        expect(await run((await owedAgain(sent))[0]!)).toBe("succeeded");
        const hand = provider.dashboard("hand", 5, 2_500);
        const b = await owes(paid, "B", 9);
        clock(10);
        await expectWaiting(provider, b, [hand]);
        // The answer sends it, so nobody is told to pay it by bank first.
        expect((await anotherWay.listDeadCardRefunds()).find(({ operationId }) => operationId === b.id)?.paidAnotherWayRefusal).toBe(STILL_SENT_AFTER_ASKING);
        expect(await said(paid, b, hand, { paysNone: true, told: OWED })).toMatchObject([{ kind: "release", sendCents: OWED, reason: null }]);
        expect([(await rowOf(b.id)).status, provider.out()]).toEqual(["SUCCEEDED", 2 * OWED + 2_500]);
      });

      it("MUTATION: held first on a second $80.00 by hand for A, which sends officers to pay B by bank: goodwill of both sends nothing", async () => {
        const { paid, provider, sent } = await failedLater();
        clock(2);
        await fails(paid, provider, sent.id);
        clock(3);
        await run((await owedAgain(sent))[0]!);
        const twice = provider.dashboard("twice", 4);
        const b = await owes(paid, "B", 9);
        clock(10);
        await expectHeld(provider, b, [twice]);
        // Stripe lists the $25.00 only now, so the answer about the $80.00 leaves B held on it.
        const hand = provider.dashboard("hand", 5, 2_500);
        await webhook(paid, provider.kept);
        const out = provider.out();
        expect(await said(paid, b, twice, { paysNone: true })).toMatchObject([{ kind: "held", on: [hand.id] }]);
        const row = (await anotherWay.listDeadCardRefunds()).find(({ operationId }) => operationId === b.id)!;
        expect([row.refundsToExplain, row.paidAnotherWayRefusal]).toEqual([[hand.id], expect.stringContaining("Work out what the member is still short")]);
        expect(await said(paid, b, hand, { paysNone: true, told: 0 })).toMatchObject([{ kind: "release", sendCents: 0, reason: expect.stringContaining("A refund Stripe failed later is on this payment") }]);
        expect([(await rowOf(b.id)).status, provider.out()]).toEqual(["FAILED", out]);
      });

      it("MUTATION: goodwill of $50.00 where the card payment has only $30.00 left for B's $60.00: it cannot be sent, the officers' words say so before anyone answers, and Paid another way closes it", async () => {
        const { paid, provider, sent } = await failedLater(() => paidOnOneCharge(4_000, 16_000));
        clock(2);
        await fails(paid, provider, sent.id);
        clock(3);
        await run((await owedAgain(sent))[0]!);
        const hand = provider.dashboard("hand", 5, 5_000);
        const b = await owes(paid, "B", 9, 6_000);
        clock(10);
        await expectWaiting(provider, b, [hand]);
        const listed = async () => (await anotherWay.listDeadCardRefunds()).find(({ operationId }) => operationId === b.id)!;
        expect((await listed()).paidAnotherWayRefusal).toBeNull();
        expect((await rowOf(b.id)).lastError).toContain("If it was goodwill, the app can't send the $60.00, because this payment has only $30.00 left to refund: after you answer, use Paid another way on Stuck States for what it still shows as owed. If it repaid this card refund, the app sends only the $10.00 left.");
        expect(await said(paid, b, hand, { paysNone: true, told: 0 })).toMatchObject([{ kind: "release", sendCents: 0, reason: expect.stringContaining("now holds less") }]);
        expect(await listed()).toMatchObject({ owedCents: 3_000, tryCardAgainRefusal: expect.stringMatching(/now holds less.* Settle it with Paid another way\.$/), paidAnotherWayRefusal: null });
        await paidByBank(paid, b, 3_000);
        expect([(await rowOf(b.id)).status, provider.out()]).toEqual(["SUCCEEDED", OWED + 5_000]);
      });

      it("MUTATION: the same, answered by mistake that it repaid B, undone, and then goodwill: B's $80.00 still goes", async () => {
        const { paid, provider, sent } = await failedLater();
        clock(2);
        await fails(paid, provider, sent.id);
        clock(3);
        await run((await owedAgain(sent))[0]!);
        const hand = provider.dashboard("hand", 5, 2_500);
        const b = await owes(paid, "B", 9);
        clock(10);
        await expectWaiting(provider, b, [hand]);
        expect(await said(paid, b, hand, { told: 5_500 })).toMatchObject([{ kind: "part", sendCents: 5_500, reason: null }]);
        clock(11);
        await undo(b, hand);
        expect((await anotherWay.listDeadCardRefunds()).find(({ operationId }) => operationId === b.id)?.refundsToExplain).toEqual([hand.id]);
        expect(await said(paid, b, hand, { paysNone: true, told: OWED })).toMatchObject([{ kind: "release", sendCents: OWED, reason: null }]);
        clock(60);
        await run(b);
        expect([(await rowOf(b.id)).status, provider.out()]).toEqual(["SUCCEEDED", 2 * OWED + 2_500]);
      });

      it("MUTATION: the $25.00 it is held on fails too: nobody is sent to pay B by bank, and Try the card again sends its $80.00", async () => {
        const { paid, provider, sent } = await failedLater();
        clock(2);
        await fails(paid, provider, sent.id);
        clock(3);
        await run((await owedAgain(sent))[0]!);
        const hand = provider.dashboard("hand", 5, 2_500);
        const b = await owes(paid, "B", 9);
        clock(10);
        await expectWaiting(provider, b, [hand]);
        clock(11);
        await fails(paid, provider, hand.id);
        expect((await rowOf(b.id)).lastError).toContain(STILL_SENT_AFTER_ASKING);
        expect((await anotherWay.listDeadCardRefunds()).find(({ operationId }) => operationId === b.id)).toMatchObject({ tryCardAgainRefusal: null, paidAnotherWayRefusal: STILL_SENT_AFTER_ASKING });
        expect([await tryAgain(paid, b), provider.out()]).toEqual(["succeeded", 2 * OWED]);
      });

      it("MUTATION: the $25.00 fails where the card payment has only $60.00 left for B's $80.00: Paid another way closes it, and every word names that", async () => {
        const { paid, provider, sent } = await failedLater(() => paidOnOneCharge(3_500, 14_000));
        clock(2);
        await fails(paid, provider, sent.id);
        clock(3);
        await run((await owedAgain(sent))[0]!);
        const hand = provider.dashboard("hand", 5, 2_500);
        const b = await owes(paid, "B", 9);
        clock(10);
        await expectWaiting(provider, b, [hand]);
        clock(11);
        await fails(paid, provider, hand.id);
        const row = (await anotherWay.listDeadCardRefunds()).find(({ operationId }) => operationId === b.id)!;
        expect(row).toMatchObject({ owedCents: 6_000, tryCardAgainRefusal: expect.stringMatching(/now holds less.* Settle it with Paid another way\.$/), paidAnotherWayRefusal: null });
        const { lastError } = await rowOf(b.id);
        expect(lastError).toContain("use Paid another way");
        expect(lastError).not.toContain(STILL_SENT_AFTER_ASKING);
        await paidByBank(paid, b, 6_000);
        expect([(await rowOf(b.id)).status, provider.out(), await stillOwed(paid, b.id)]).toEqual(["SUCCEEDED", OWED, 0]);
      });

      it("MUTATION: the same while A's failed $80.00 has still to go back: the row says to settle that first, and then Paid another way closes it", async () => {
        const { paid, provider, sent } = await failedLater(() => paidOnOneCharge(4_375, 17_500));
        const other = await owes(paid, "F", 2, 5_000);
        clock(3);
        expect(await run(other)).toBe("succeeded");
        const hand = provider.dashboard("hand", 5, 2_500);
        await webhook(paid, [hand]);
        clock(6);
        await fails(paid, provider, sent.id);
        const [again] = await owedAgain(sent);
        const b = await owes(paid, "B", 9, 12_000);
        clock(10);
        await expectWaiting(provider, b, [hand]);
        const listed = async () => (await anotherWay.listDeadCardRefunds()).find(({ operationId }) => operationId === b.id)!;
        const first = expect.stringContaining("Settle that one first. Then close this row with Paid another way");
        expect(await listed()).toMatchObject({ owedCents: 10_000, paidAnotherWayRefusal: first });
        await said(paid, again!, hand, { paysNone: true });
        expect(await listed()).toMatchObject({ owedCents: 10_000, paidAnotherWayRefusal: first });
        clock(60);
        expect(await run(again!)).toBe("succeeded");
        expect(await listed()).toMatchObject({ owedCents: 2_000, paidAnotherWayRefusal: null });
        await paidByBank(paid, b, 2_000);
        expect([(await rowOf(b.id)).status, provider.out() + 2_000]).toEqual(["SUCCEEDED", 17_500]);
      });

      it("MUTATION: goodwill, a send Stripe turned away, undone, and goodwill again: B's $80.00 goes", async () => {
        const { paid, provider, sent } = await failedLater();
        clock(2);
        await fails(paid, provider, sent.id);
        clock(3);
        await run((await owedAgain(sent))[0]!);
        const hand = provider.dashboard("hand", 5, 2_500);
        const b = await owes(paid, "B", 9);
        clock(10);
        await expectWaiting(provider, b, [hand]);
        const refund = stripeRaceHooks.refund!;
        stripeRaceHooks.refund = async () => { throw new Error("Too many requests"); };
        await said(paid, b, hand, { paysNone: true });
        stripeRaceHooks.refund = refund;
        expect((await rowOf(b.id)).lastError).toContain("Too many requests");
        clock(11);
        await undo(b, hand);
        expect(await said(paid, b, hand, { paysNone: true, told: OWED })).toMatchObject([{ kind: "release", sendCents: OWED, reason: null }]);
        expect([(await rowOf(b.id)).status, provider.out()]).toEqual(["SUCCEEDED", 2 * OWED + 2_500]);
      });

      it("MUTATION: held for the app's own refund first, which failed and sent an officer to pay it: no later answer sends it", async () => {
        const paid = await paidByCard();
        const provider = stripe(paid);
        const early = provider.dashboard("early", 1, 2_500);
        const a = await owes(paid, "A", 2);
        provider.answers.lost = 1;
        clock(3);
        // The door sends A before anyone asks, and its reply is lost: the early refund is not listed yet.
        const [seen] = provider.kept.splice(0, 1);
        expect(await run(a)).toBe("failed");
        const own = provider.kept[0]!;
        const x = provider.dashboard("X", 4);
        clock(5);
        await webhook(paid, [x]);
        await run(a);
        clock(6);
        await fails(paid, provider, x.id);
        const [again] = await owedAgain(x);
        provider.kept.push(seen!);
        const late = provider.dashboard("late", 8, 1_100);
        clock(9);
        expect(await run(again!)).toBe("failed");
        expect((await rowOf(again!.id)).lastError).toContain(APP_REFUND_HOLD_REASON);
        clock(10);
        await fails(paid, provider, own.id);
        await said(paid, again!, late, { paysNone: true });
        expect((await rowOf(again!.id)).lastError).toContain(OFFICER_MAY_HAVE_PAID);
        expect(await said(paid, again!, early, { paysNone: true })).toMatchObject([{ sendCents: 0, reason: expect.stringContaining("for a person to settle") }]);
        expect([provider.asked.length, provider.out()]).toEqual([1, 3_600]);
      });

      it("the refund fails while B is held: B still goes on the answer, once, and so does the one owed again", async () => {
        const { paid, provider, sent } = await failedLater();
        const hand = provider.dashboard("hand", 5, 2_500);
        const b = await owes(paid, "B", 9);
        clock(10);
        await expectWaiting(provider, b, [hand]);
        clock(11);
        await fails(paid, provider, sent.id);
        const [again] = await owedAgain(sent);
        expect(await said(paid, b, hand, { paysNone: true, told: OWED })).toMatchObject([{ operationId: b.id, kind: "release", reason: null }]);
        clock(12);
        expect([await run(again!), await run(b), provider.out()]).toEqual(["succeeded", "not-claimed", 2 * OWED + 2_500]);
      });

      it("B's own first refund went with its reply lost, then failed: held on the $25.00 only then, goodwill still pays B once", async () => {
        const paid = await paidByCard();
        const provider = stripe(paid);
        const b = await owes(paid, "B", 9);
        provider.answers.lost = 1;
        clock(10);
        expect(await run(b)).toBe("failed");
        const own = provider.kept[0]!;
        const hand = provider.dashboard("hand", 1, 2_500);
        clock(11);
        await fails(paid, provider, own.id);
        clock(12);
        await expectWaiting(provider, b, [hand]);
        expect(await said(paid, b, hand, { paysNone: true })).toMatchObject([{ kind: "release", sendCents: OWED, reason: null }]);
        // Stripe answers the old key with the refund that failed, so the next try asks under a new one.
        clock(20);
        await run(b);
        for (const again of await owedAgain(own)) await run(again);
        expect([(await rowOf(b.id)).status, provider.out()]).toEqual(["SUCCEEDED", OWED + 2_500]);
      });

      it("MUTATION: the $80.00 owed again is itself held: goodwill sends it, once; that it was repaid cannot be recorded here, and its words say so", async () => {
        const { paid, provider, sent } = await failedLater();
        const hand = provider.dashboard("hand", 5, 2_500);
        clock(6);
        await fails(paid, provider, sent.id);
        const [again] = await owedAgain(sent);
        clock(10);
        await expectWaiting(provider, again!, [hand]);
        const { lastError } = await rowOf(again!.id);
        expect(lastError).toContain("If it was goodwill, the app then sends $80.00. If it repaid this card refund, the app can't record that here");
        await expect(said(paid, again!, hand)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("do not pay that amount again: tell whoever looks after the site") });
        expect(await said(paid, again!, hand, { paysNone: true, told: OWED })).toMatchObject([{ kind: "release", sendCents: OWED, reason: null }]);
        expect([(await rowOf(again!.id)).status, await run(again!), provider.out()]).toEqual(["SUCCEEDED", "not-claimed", OWED + 2_500]);
      });
    });

    describe("an answer undone after its card refund closed can be given again, though the refund was made before the debt", () => {
      const owedAfterUndo = async (paid: Paid) => (await db.paymentRecoveryOperation.findMany({ where: { paymentId: paid.paymentId, idempotencyKey: { startsWith: "card_refund_still_owed_answer-" } } }))[0]!;

      it.each([["the row it is owed on now", true], ["the first row", false]])("MUTATION: $80.00 of $80.00, said of %s: the question is offered again, and it closes with $80.00 out", async (_which, now) => {
        const { paid, provider, hand, b } = await byHandFirst(OWED);
        await said(paid, b, hand);
        clock(11);
        await undo(b, hand);
        const again = await owedAfterUndo(paid);
        const row = (await anotherWay.listDeadCardRefunds()).find((each) => each.operationId === again.id)!;
        const [asked] = row.dashboardRefunds!.filter(({ state }) => state === "ask");
        expect([asked!.stripeRefundId, asked!.options!.filter(({ refusal }) => refusal === null).map(({ debt }) => debt?.operationId ?? null).sort()]).toEqual([hand.id, [again.id, b.id, null].sort()]);
        await said(paid, again, hand, { debt: now ? again : b });
        expect([await stillOwed(paid, again.id), provider.out(), provider.asked]).toEqual([0, OWED, []]);
      });

      it("$100.00 that repaid $80.00 and $20.00 of a $40.00 one: undone and given again, $120.00 is out for $120.00", async () => {
        const { paid, provider, hand, b } = await byHandFirst(10_000);
        await said(paid, b, hand);
        const c = await owes(paid, "C", 11, 4_000);
        clock(12);
        await expectHeld(provider, c, [hand]);
        await said(paid, c, hand, { debt: b });
        clock(13);
        await undo(c, hand);
        const again = await owedAfterUndo(paid);
        expect([await stillOwed(paid, again.id), await stillOwed(paid, c.id), provider.out()]).toEqual([OWED, 4_000, 10_000]);
        await said(paid, again, hand, { debt: again });
        clock(60);
        expect([await stillOwed(paid, again.id), await run(c), provider.out()]).toEqual([0, "succeeded", 12_000]);
      });
    });

    it("a refund whose answer is undone while another holds the row is asked about again: $25.00 before B, then A paid a second time", async () => {
      const { paid, provider, hand, b } = await byHandFirst(2_500);
      const a = await owes(paid, "A", 11);
      clock(12);
      expect(await run(a)).toBe("succeeded");
      await said(paid, b, hand);
      const twice = provider.dashboard("twice", 13);
      clock(45);
      expect(await run(b)).toBe("failed");
      expect(refundsToCheckIn((await rowOf(b.id)).lastError)).toEqual([twice.id]);
      await undo(b, hand);
      const asked = (await anotherWay.listDeadCardRefunds()).find(({ operationId }) => operationId === b.id)!.dashboardRefunds!.filter(({ state }) => state === "ask").map(({ stripeRefundId }) => stripeRefundId);
      expect(asked.sort()).toEqual([hand.id, twice.id].sort());
    });

    it("MUTATION: a replaced card payment's refund, which sends what its charge has left, is not held on one already taken off it: $600.00 out for $600.00", async () => {
      const paid = await paidByCard();
      const provider = stripe(paid);
      const { id: chargeId, intentId } = paid.other;
      const hand = provider.dashboard("hand", 1, 10_000, paid.other);
      clock(2);
      await webhook(paid, [hand], paid.other);
      const b = await db.paymentRecoveryOperation.create({ data: {
        type: "REFUND_SUPERSEDED_PAYMENT", bookingId: paid.id, paymentId: paid.paymentId, paymentTransactionId: chargeId, paymentIntentId: intentId, amountCents: CHARGED,
        idempotencyKey: buildSupersededPaymentRefundRecoveryIdempotencyKey(chargeId, intentId), nextRetryAt: null, createdAt: new Date(seconds(9) * 1000),
      } });
      clock(10);
      await run(b); // sent; its notice to the officers has nobody to go to here, so the run itself is tried again
      expect([provider.asked.length, provider.out()]).toEqual([1, CHARGED]);
      expect(await db.cardRefundDashboardAnswer.count({ where: { stripeRefundId: hand.id } })).toBe(0);
      const next = await owes(paid, "N", 12);
      clock(13);
      expect([await run(next), provider.out()]).toEqual(["succeeded", CHARGED + OWED]);
    });

    describe("a replaced card payment of $600.00, of which $100.00 went back by hand before its refund was raised, held on $50.00 by hand on the other charge", () => {
      async function replaced(cents = 5_000) {
        const paid = await paidByCard();
        const provider = stripe(paid);
        const { id: chargeId, intentId } = paid.other;
        const early = provider.dashboard("early", 1, 10_000, paid.other);
        clock(2);
        await webhook(paid, [early], paid.other);
        const hand = provider.dashboard("hand", 5, cents);
        const b = await db.paymentRecoveryOperation.create({ data: {
          type: "REFUND_SUPERSEDED_PAYMENT", bookingId: paid.id, paymentId: paid.paymentId, paymentTransactionId: chargeId, paymentIntentId: intentId, amountCents: CHARGED,
          idempotencyKey: buildSupersededPaymentRefundRecoveryIdempotencyKey(chargeId, intentId), nextRetryAt: null, createdAt: new Date(seconds(9) * 1000),
        } });
        clock(10);
        await expectWaiting(provider, b, [hand]);
        const listed = async () => (await anotherWay.listDeadCardRefunds()).find(({ operationId }) => operationId === b.id)!;
        return { paid, provider, hand, b, listed };
      }
      const LEFT = 50_000;

      it("MUTATION: the row reads $500.00 owed, not $600.00, and offers goodwill for $500.00 and the rest for $450.00", async () => {
        const { listed, b } = await replaced();
        const row = await listed();
        expect([row.owedCents, row.tryCardAgainRefusal, row.paidAnotherWayRefusal]).toEqual([LEFT, null, null]);
        expect(row.dashboardRefunds![0]!.options!.map(({ debt, rows }) => [debt?.operationId ?? null, debt?.amountCents, rows[0]!.kind, rows[0]!.sendCents, rows[0]!.reason])).toEqual([[b.id, LEFT, "part", 45_000, null], [null, undefined, "release", LEFT, null]]);
      });

      it("MUTATION: goodwill sends $500.00, once", async () => {
        const { paid, provider, hand, b } = await replaced();
        expect(await said(paid, b, hand, { paysNone: true, told: LEFT })).toMatchObject([{ kind: "release", sendCents: LEFT, reason: null }]);
        clock(60);
        await run(b); // its notice to the officers has nobody to go to here, so the run itself is tried again
        expect([provider.asked.length, provider.out()]).toEqual([1, CHARGED + 5_000]);
      });

      it("MUTATION: it repaid this one: $450.00 goes, once", async () => {
        const { paid, provider, hand, b } = await replaced();
        expect(await said(paid, b, hand, { told: 45_000 })).toMatchObject([{ kind: "part", sendCents: 45_000, reason: null }]);
        clock(60);
        await run(b);
        await run(b);
        expect([provider.asked.length, provider.out()]).toEqual([1, CHARGED]);
      });

      it("$550.00 by hand repaid it: nothing goes, and the $50.00 left over holds the next one", async () => {
        const { paid, provider, hand, b } = await replaced(55_000);
        expect(await said(paid, b, hand, { told: 0 })).toMatchObject([{ kind: "close", sendCents: 0 }]);
        const next = await owes(paid, "N", 12, 4_000);
        clock(13);
        await expectHeld(provider, next, [hand]);
        expect(provider.asked).toEqual([]);
      });

      it("it repaid this one, undone before the $450.00 goes: $500.00 is owed again, and goodwill then sends it", async () => {
        const { paid, provider, hand, b } = await replaced();
        await said(paid, b, hand, { told: 45_000 });
        await undo(b, hand);
        expect([(await rowOf(b.id)).allocationPlan, await stillOwed(paid, b.id)]).toEqual([null, LEFT]);
        await said(paid, b, hand, { paysNone: true, told: LEFT });
        clock(60);
        await run(b);
        expect([provider.asked.length, provider.out()]).toEqual([1, CHARGED + 5_000]);
      });

      it("MUTATION: where the $100.00 off its charge was another debt's, paid by bank: $600.00 stays owed, and neither answer sends $500.00 and forgets the rest", async () => {
        const paid = await paidByCard();
        const provider = stripe(paid);
        const { id: chargeId, intentId } = paid.other;
        const a = await owes(paid, "A", 0, 10_000, paid.other);
        clock(1);
        await paidByBank(paid, a, 10_000);
        const hand = provider.dashboard("hand", 5);
        const b = await db.paymentRecoveryOperation.create({ data: {
          type: "REFUND_SUPERSEDED_PAYMENT", bookingId: paid.id, paymentId: paid.paymentId, paymentTransactionId: chargeId, paymentIntentId: intentId, amountCents: CHARGED,
          idempotencyKey: buildSupersededPaymentRefundRecoveryIdempotencyKey(chargeId, intentId), nextRetryAt: null, createdAt: new Date(seconds(9) * 1000),
        } });
        // The two charges together took $1,200.00.
        await db.payment.update({ where: { id: paid.paymentId }, data: { amountCents: 2 * CHARGED } });
        clock(10);
        await expectWaiting(provider, b, [hand]);
        expect((await rowOf(b.id)).lastError).toContain("the app may not be able to send it: once you answer, do what this card refund says on Stuck States");
        expect(await stillOwed(paid, b.id)).toBe(CHARGED);
        expect(await said(paid, b, hand, { paysNone: true, told: 0 })).toMatchObject([{ kind: "release", sendCents: 0, reason: expect.stringMatching(/holds less than what is still owed on it.*ask a developer/) }]);
        expect(provider.asked).toEqual([]);
      });

      it("paid by bank instead: $500.00 closes it", async () => {
        const { paid, provider, b } = await replaced();
        await paidByBank(paid, b, LEFT);
        expect([(await rowOf(b.id)).status, provider.out() + LEFT, provider.asked]).toEqual(["SUCCEEDED", CHARGED + 5_000, []]);
      });
    });

    it("MUTATION: told to pay $30.00 by bank, and Stripe then fails A's $80.00: B is never tried on the card again, and closes by bank once A is back", async () => {
      const paid = await paidOnOneCharge(4_000, 16_000);
      const provider = stripe(paid);
      const a = await owes(paid, "A", 0);
      clock(1);
      expect(await run(a)).toBe("succeeded");
      const sent = provider.kept[0]!;
      const hand = provider.dashboard("hand", 5, 5_000);
      const b = await owes(paid, "B", 9);
      clock(10);
      await expectWaiting(provider, b, [hand]);
      await said(paid, b, hand, { paysNone: true, told: 0 });
      const listed = async () => (await anotherWay.listDeadCardRefunds()).find(({ operationId }) => operationId === b.id)!;
      expect(await listed()).toMatchObject({ owedCents: 3_000, paidAnotherWayRefusal: null });
      clock(20);
      await fails(paid, provider, sent.id);
      expect(await listed()).toMatchObject({ owedCents: OWED, tryCardAgainRefusal: expect.stringContaining("An officer was told to pay this another way"), paidAnotherWayRefusal: expect.stringContaining("Settle that one first") });
      await expect(tryAgain(paid, b)).rejects.toMatchObject({ status: 409 });
      clock(30);
      expect(await run((await owedAgain(sent))[0]!)).toBe("succeeded");
      expect(await listed()).toMatchObject({ owedCents: 3_000, paidAnotherWayRefusal: null });
      await paidByBank(paid, b, 3_000);
      expect([(await rowOf(b.id)).status, provider.out() + 3_000]).toEqual(["SUCCEEDED", 16_000]);
    });

    it("the payment was refunded in full by hand: the words name who can close the card refund, which Stuck States does not list", async () => {
      const paid = await paidOnOneCharge(2_500, 10_000);
      const provider = stripe(paid);
      provider.dashboard("hand", 5, 10_000);
      const b = await owes(paid, "B", 9, 5_000);
      clock(10);
      expect(await run(b)).toBe("failed");
      expect((await rowOf(b.id)).lastError).toContain("this payment has nothing left to refund for it. So Stuck States does not list this card refund");
      expect((await anotherWay.listDeadCardRefunds()).filter(({ operationId }) => operationId === b.id)).toEqual([]);
      expect(provider.out()).toBe(10_000);
    });

    it("MUTATION: $200.00 paid, $80.00 sent and $50.00 by hand leave $70.00: the words promise no $80.00, and Paid another way closes it for $70.00", async () => {
      const paid = await paidOnOneCharge(5_000, 20_000);
      const provider = stripe(paid);
      const a = await owes(paid, "A", 0);
      clock(1);
      expect(await run(a)).toBe("succeeded");
      const hand = provider.dashboard("hand", 5, 5_000);
      const b = await owes(paid, "B", 9);
      clock(10);
      await expectWaiting(provider, b, [hand]);
      expect((await rowOf(b.id)).lastError).toContain("If it was goodwill, the app can't send the $80.00, because this payment has only $70.00 left to refund: after you answer, use Paid another way on Stuck States for what it still shows as owed. If it repaid this card refund, the app sends only the $30.00 left.");
      expect(await said(paid, b, hand, { paysNone: true, told: 0 })).toMatchObject([{ kind: "release", sendCents: 0, reason: expect.stringContaining("now holds less") }]);
      await paidByBank(paid, b, 7_000);
      expect([(await rowOf(b.id)).status, provider.out() + 7_000]).toEqual(["SUCCEEDED", 20_000]);
    });

    it.each(["failed", "canceled"] as const)("Stripe %s the $50.00 before anyone answers: the held row says so, still shows the $80.00, and is sent in full once retried", async (status) => {
      const { paid, provider, hand, b } = await byHandFirst(5_000);
      clock(11);
      await webhook(paid, [hand]);
      await fails(paid, provider, hand.id, status);
      const row = (await anotherWay.listDeadCardRefunds()).find((each) => each.operationId === b.id);
      expect([row?.owedCents, (row?.dashboardRefunds ?? []).filter(({ state }) => state === "ask")]).toEqual([OWED, []]);
      expect(await tryAgain(paid, b)).toBe("succeeded");
      expect(provider.out()).toBe(OWED);
    });

    it("two workers at once, on two debts of $80.00 and one $50.00 by hand: one is held and one sent", async () => {
      const paid = await paidByCard();
      const provider = stripe(paid);
      const hand = provider.dashboard("hand", 1, 5_000);
      const [b, c] = [await owes(paid, "B", 8), await owes(paid, "C", 9)];
      clock(10);
      expect((await Promise.all([run(b), run(c)])).sort()).toEqual(["failed", "succeeded"]);
      expect(provider.out()).toBe(OWED + 5_000);
      expect(await db.cardRefundDashboardAnswer.count({ where: { stripeRefundId: hand.id } })).toBe(1);
    });

    it("the same row taken twice at once: one worker claims it, it is held once and asked about once", async () => {
      const paid = await paidByCard();
      const provider = stripe(paid);
      const hand = provider.dashboard("hand", 1, 5_000);
      const b = await owes(paid, "B", 9);
      clock(10);
      expect((await Promise.all([run(b), recovery.runPaymentRecoveryOperationNow(b.id, await clubFormat.getClubFormat())])).filter((outcome) => outcome === "failed").length).toBeGreaterThan(0);
      expect(provider.asked).toEqual([]);
      expect(await db.cardRefundDashboardAnswer.count({ where: { stripeRefundId: hand.id } })).toBe(1);
    });

    it("an answer given while the held row is being tried again: refused, nothing is sent, and it can be given after", async () => {
      const { paid, provider, hand, b } = await byHandFirst(5_000);
      const list = stripeRaceHooks.listRefunds!;
      const owed = await stillOwed(paid, b.id);
      let given: Promise<unknown> | undefined;
      stripeRaceHooks.listRefunds = vi.fn(async (intentId: string) => {
        stripeRaceHooks.listRefunds = list;
        given = officer.answerDashboardRefund({ operationId: b.id, stripeRefundId: hand.id, actingMemberId: names.officerId, expectedOwedCents: owed, paysNone: true });
        await expect(given).rejects.toMatchObject({ status: 409 });
        return list(intentId);
      });
      await db.paymentRecoveryOperation.update({ where: { id: b.id }, data: { attempts: 0 } });
      await expectWaiting(provider, b, [hand]);
      expect(given).toBeDefined();
      await said(paid, b, hand, { paysNone: true });
      expect(provider.out()).toBe(OWED + 5_000);
    });

    it("Stripe cannot be read: the run sends nothing and tries again; once it can, the row is held", async () => {
      const paid = await paidByCard();
      const provider = stripe(paid);
      const hand = provider.dashboard("hand", 1, 5_000, paid.other);
      const b = await owes(paid, "B", 9);
      clock(10);
      const list = stripeRaceHooks.listRefunds!;
      stripeRaceHooks.listRefunds = vi.fn(async (intentId: string) => {
        if (intentId === paid.other.intentId) throw new Error("read timeout");
        return list(intentId);
      });
      expect([await run(b), provider.asked, await db.cardRefundDashboardAnswer.count({ where: { stripeRefundId: hand.id } })]).toEqual(["failed", [], 0]);
      expect(await db.paymentRecoveryOperation.findUnique({ where: { id: b.id }, select: { attempts: true, nextRetryAt: true } })).toEqual({ attempts: 1, nextRetryAt: expect.any(Date) });
      stripeRaceHooks.listRefunds = list;
      await expectWaiting(provider, b, [hand]);
      stripeRaceHooks.listRefunds = vi.fn(async () => { throw new Error("read timeout"); });
      await expect(said(paid, b, hand)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("Your answer was not recorded and nothing was sent") });
      expect(provider.asked).toEqual([]);
    });

    describe("one made before the release that asks", () => {
      const finishesAt = (at: Date | null) => db.$executeRaw`UPDATE "_prisma_migrations" SET "finished_at" = ${at} WHERE "migration_name" = ${UNEXPLAINED_MIGRATION}`;
      let finishedAt: Date | null;
      beforeEach(async () => {
        [{ finished_at: finishedAt }] = await db.$queryRaw<[{ finished_at: Date | null }]>`SELECT "finished_at" FROM "_prisma_migrations" WHERE "migration_name" = ${UNEXPLAINED_MIGRATION}`;
      });
      afterEach(async () => {
        await finishesAt(finishedAt);
      });
      /** $25.00 by hand at minute 1, and the $80.00 run at minute 10. */
      async function outcome() {
        const paid = await paidByCard();
        const provider = stripe(paid);
        provider.dashboard("hand", 1, 2_500);
        const b = await owes(paid, "B", 9);
        clock(10);
        return [await run(b), provider.out(), await db.cardRefundDashboardAnswer.count({ where: { paymentId: paid.paymentId } })];
      }
      const HELD = ["failed", 2_500, 1];
      const SENT = ["succeeded", OWED + 2_500, 0];

      it.each([["one second before the marker finished", 1_000, SENT], ["in the second it finished", 999, HELD], ["one second after", -1_000, HELD]] as const)("made %s", async (_when, offsetMs, expected) => {
        await finishesAt(new Date(seconds(1) * 1000 + offsetMs));
        expect(await outcome()).toEqual(expected);
      });

      it("where the marker did not finish, none can be shown to be new, so none holds", async () => {
        await finishesAt(null);
        expect(await outcome()).toEqual(SENT);
      });

      it("where the marker was rolled back, the same", async () => {
        await db.$executeRaw`UPDATE "_prisma_migrations" SET "rolled_back_at" = ${new Date()} WHERE "migration_name" = ${UNEXPLAINED_MIGRATION}`;
        try {
          expect(await outcome()).toEqual(SENT);
        } finally {
          await db.$executeRaw`UPDATE "_prisma_migrations" SET "rolled_back_at" = NULL WHERE "migration_name" = ${UNEXPLAINED_MIGRATION}`;
        }
      });

      it("where the installation has no migration history, every one is new, whenever it was made", async () => {
        const undoRename = new Error("roll back");
        await db.$transaction(async (tx) => {
          const read = async () => (await reads.readDebtsTakenTogether(tx, (await tx.payment.findFirstOrThrow({ where: { bookingId: { startsWith: PREFIX } }, select: { id: true, bookingId: true } }).then(({ id, bookingId }) => ({ paymentId: id, bookingId })))))!.unexplainedSinceSeconds;
          expect(await read()).toBe(Math.floor(finishedAt!.getTime() / 1000));
          await tx.$executeRawUnsafe(`ALTER TABLE "_prisma_migrations" RENAME TO "_prisma_migrations_away"`);
          expect(await read()).toBe(Number.NEGATIVE_INFINITY);
          throw undoRename;
        }).catch((error: unknown) => { if (error !== undoRename) throw error; });
      });
    });

    describe("a cancellation", () => {
      /** $200.00 paid, $100.00 by hand, and the club's policy gives back half of the other $100.00: $50.00 by card. */
      async function cancelled({ down = false, recorded = true } = {}) {
        const paid = await paidOnOneCharge(5_000, 20_000);
        const provider = stripe(paid);
        await db.cancellationPolicy.create({ data: { lodgeId: names.lodgeId, daysBeforeStay: 0, refundPercentage: 50, fixedFeeCents: 0 } });
        const hand = provider.dashboard("hand", 1, 10_000);
        clock(2);
        if (recorded) await webhook(paid, [hand]);
        clock(20);
        provider.answers.down = down;
        await cancel.cancelBooking(paid.id, names.officerId, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "card");
        provider.answers.down = false;
        const row = await db.paymentRecoveryOperation.findFirstOrThrow({ where: { bookingId: paid.id } });
        return { paid, provider, hand, row };
      }

      it("its $50.00 goes at once, though nobody has explained the $100.00 before it", async () => {
        const { provider, row } = await cancelled();
        expect([row.amountCents, row.status, provider.out()]).toEqual([5_000, "SUCCEEDED", 15_000]);
      });

      it("MUTATION: sent later by the runner, it is not held either, and nobody is asked", async () => {
        const { paid, provider, row } = await cancelled({ down: true });
        clock(30);
        expect([row.amountCents, await run(row), provider.out()]).toEqual([5_000, "succeeded", 15_000]);
        expect(await db.cardRefundDashboardAnswer.count({ where: { paymentId: paid.paymentId } })).toBe(0);
      });

      it("MUTATION: nor is the row that owes it again once Stripe has failed it", async () => {
        const { paid, provider } = await cancelled();
        const sent = provider.kept.at(-1)!;
        clock(25);
        await fails(paid, provider, sent.id);
        const [again] = await owedAgain(sent);
        clock(30);
        expect([again?.amountCents, await run(again!), provider.out()]).toEqual([5_000, "succeeded", 15_000]);
      });

      it.each([["goodwill", true, CHARGED], ["it repaid the $80.00", false, 55_000]] as const)("STATED LIMIT (ALP-1400): the booking is cancelled in full while its $80.00 waits, and then the answer is %s", async (_which, paysNone, out) => {
        const paid = await paidOnOneCharge();
        const provider = stripe(paid);
        await db.cancellationPolicy.create({ data: { lodgeId: names.lodgeId, daysBeforeStay: 0, refundPercentage: 100, fixedFeeCents: 0 } });
        const hand = provider.dashboard("hand", 1, 5_000);
        const b = await owes(paid, "B", 9);
        clock(10);
        await expectWaiting(provider, b, [hand]);
        clock(20);
        await cancel.cancelBooking(paid.id, names.officerId, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "card");
        // $600.00 less the $50.00 that has gone and the $80.00 still owed: it was worked out with both in full, and is not worked out again.
        expect(provider.out()).toBe(CHARGED - OWED);
        clock(60);
        await said(paid, b, hand, { paysNone });
        expect(provider.out()).toBe(out);
      });

      it("a refund by hand made after it holds what it still owes", async () => {
        const { provider, row } = await cancelled({ down: true });
        const after = provider.dashboard("after", 25, 1_000);
        clock(30);
        expect([await run(row), refundsToCheckIn((await rowOf(row.id)).lastError)]).toEqual(["failed", [after.id]]);
        expect(provider.out()).toBe(11_000);
      });
    });
  });

  it("an answer that could not be recorded on a charge this debt is not on is tried again, not held for an officer", async () => {
    const { paid, provider, own } = await paidTwice();
    const b = await owes(paid, "B", 9, OWED, paid.other);
    const real = store.settleListedDashboardRefunds;
    vi.spyOn(store, "settleListedDashboardRefunds").mockImplementation(async (input) => {
      if (input.paymentTransactionId === paid.charge.id) throw new Error("connection reset");
      return real(input);
    });
    expect(await run(b)).toBe("failed");
    expect(await db.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: b.id }, select: { attempts: true, lastError: true, nextRetryAt: true } })).toEqual({ attempts: 1, lastError: "connection reset", nextRetryAt: expect.any(Date) });
    vi.mocked(store.settleListedDashboardRefunds).mockRestore();
    await expectHeld(provider, b, [own]);
  });

  describe("Stripe cannot list the payment's other charge, and the debt's own is healthy", () => {
    async function unlisted(failure: Error) {
      const paid = await paidByCard();
      const provider = stripe(paid);
      const b = await owes(paid, "B", 0);
      const lists = stripeRaceHooks.listRefunds!;
      stripeRaceHooks.listRefunds = vi.fn(async (intentId: string) => {
        if (intentId === paid.other.intentId) throw failure;
        return lists(intentId);
      });
      return { paid, provider, b, heals: () => void (stripeRaceHooks.listRefunds = lists) };
    }
    const attempt = (id: string) => db.paymentRecoveryOperation.findUniqueOrThrow({ where: { id }, select: { status: true, attempts: true, nextRetryAt: true, lastError: true } });

    it("MUTATION: Stripe has no such charge: the first run stops it, naming that charge, and an officer can still settle it", async () => {
      const { paid, provider, b } = await unlisted(Object.assign(new Error("No such payment_intent"), { type: "StripeInvalidRequestError", code: "resource_missing" }));
      expect(await run(b)).toBe("failed");
      expect(await attempt(b.id)).toMatchObject({ status: "FAILED", attempts: 5, nextRetryAt: null, lastError: expect.stringContaining(`Look for ${paid.other.intentId} in the Stripe dashboard`) });
      expect(provider.asked).toEqual([]);
      const listed = (await anotherWay.listDeadCardRefunds()).find((each) => each.operationId === b.id);
      expect(listed).toMatchObject({ owedCents: OWED, paidAnotherWayRefusal: null });
      await paidByBank(paid, b);
      expect((await rowOf(b.id)).status).toBe("SUCCEEDED");
    });

    it("a failure that passes is tried again, and the debt is sent once", async () => {
      const { paid, provider, b, heals } = await unlisted(new Error("read timeout"));
      expect(await run(b)).toBe("failed");
      expect(await attempt(b.id)).toMatchObject({ status: "FAILED", attempts: 1, nextRetryAt: expect.any(Date), lastError: expect.stringContaining(paid.other.intentId) });
      heals();
      expect(await run(b)).toBe("succeeded");
      expect(provider.out()).toBe(OWED);
    });
  });

  describe("the reading takes the payment row", () => {
    /** Runs the row, and holds its reading open until `during` is waiting for it, or has committed before it. */
    async function whileReading(debt: Owed, during: () => Promise<unknown>) {
      const real = origin.cardRefundCarriedTo;
      let writer: Promise<unknown> = Promise.resolve();
      const reading = vi.spyOn(origin, "cardRefundCarriedTo").mockImplementationOnce(async (tx, rows) => {
        const pid = await backendPid(tx as never);
        writer = during();
        writer.catch(() => {});
        await untilBlockedBy(db, [pid]);
        return real(tx, rows);
      });
      const outcome = await run(debt);
      await writer;
      expect(reading).toHaveBeenCalled();
      return outcome;
    }

    const writers: Array<[string, (of: Awaited<ReturnType<typeof paidTwice>>) => Promise<unknown>]> = [
      ["the webhook's recorder", ({ paid, provider }) => webhook(paid, provider.kept.filter((each) => each.payment_intent === paid.charge.intentId))],
      ["a later failure", ({ paid, provider, x }) => transactions.recordStripeRefundsAgainstTransaction({ paymentId: paid.paymentId, paymentTransactionId: paid.charge.id, refunds: provider.kept.map((each) => (each.id === x.id ? { ...each, status: "failed" } : each)) })],
      ["an officer's Undo", async ({ a, x }) => undo(a, x).catch((error: unknown) => expect(error).toMatchObject({ status: 409 }))],
      ["Paid another way", ({ paid }) => db.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: `${paid.id}-D` } }).then((d) => paidByBank(paid, d, 1_500))],
      ["a cancellation", ({ paid }) => cancel.cancelBooking(paid.id, names.officerId, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "card")],
    ];
    it.each(writers)("%s waits for it, and the row is held on what it read", async (_what, writer) => {
      const made = await paidTwice({ recorded: true });
      await owes(made.paid, "D", 8, 1_500);
      await dead(`${made.paid.id}-D`);
      const b = await owes(made.paid, "B", 9);
      const asked = made.provider.asked.length;
      expect(await whileReading(b, () => writer(made))).toBe("failed");
      expect((await rowOf(b.id)).lastError).toContain(REFUNDS_BEYOND_DEBTS_HOLD_REASON);
      // What a cancellation refunds by itself is its own request, never this row's.
      expect(made.provider.asked.slice(asked).some((key) => key.includes(b.id))).toBe(false);
    });

    it("a failure recorded after Stripe listed the refund and before the reading is read, so the debt is sent", async () => {
      const { paid, provider, own } = await paidTwice();
      const b = await owes(paid, "B", 9);
      const real = store.settleListedDashboardRefunds;
      vi.spyOn(store, "settleListedDashboardRefunds").mockImplementationOnce(async (input) => {
        const settled = await real(input);
        await fails(paid, provider, own.id);
        return settled;
      });
      expect([await run(b), provider.out()]).toEqual(["succeeded", 2 * OWED]);
    });
  });

  describe("a writer that commits after the reading, and before Stripe answers", () => {
    /** A's $80.00 went back once, by the dashboard refund X. B is owed, and `writer` commits once its request has left. */
    async function sentWith(writer: (of: { paid: Paid; provider: Provider; a: Owed; b: Owed; x: Stripe.Refund }) => Promise<unknown>, charges: () => Promise<Paid> = paidByCard) {
      const paid = await charges();
      const provider = stripe(paid);
      const a = await owes(paid, "A", 0);
      const x = provider.dashboard("X", 1);
      clock(2);
      await webhook(paid, [x]);
      expect(await run(a)).toBe("succeeded");
      const b = await owes(paid, "B", 9);
      clock(10);
      const send = stripeRaceHooks.refund!;
      const wrote = vi.fn();
      stripeRaceHooks.refund = async (args) => {
        stripeRaceHooks.refund = send;
        await writer({ paid, provider, a, b, x });
        wrote();
        return send(args);
      };
      expect(await run(b)).toBe("succeeded");
      expect(wrote).toHaveBeenCalledOnce();
      return { paid, provider, a, b, x };
    }
    /** Every row the payment still owes, run as the cron would. */
    async function runTheRest(paid: Paid) {
      for (const row of await db.paymentRecoveryOperation.findMany({ where: { bookingId: paid.id, status: { not: "SUCCEEDED" } }, select: { id: true } })) await run(row);
    }

    it("STATED LIMIT: a refund Stripe lists only then is not seen, so this debt is sent, and holds the next one", async () => {
      const { paid, provider } = await sentWith(({ paid: of, provider: from }) => webhook(of, [from.dashboard("late", 1)]));
      expect(provider.out()).toBe(3 * OWED);
      const c = await owes(paid, "C", 11);
      clock(12);
      await expectHeld(provider, c, [{ id: `re_${paid.id}_late` }]);
    });

    it("a later failure of the first debt's refund is owed on its own row, and each debt goes once", async () => {
      const { paid, provider } = await sentWith(({ paid: of, provider: from, x }) => fails(of, from, x.id));
      await runTheRest(paid);
      expect(provider.out()).toBe(2 * OWED);
    });

    it("an officer's Undo of the first debt's match commits, and that debt is owed on a row of its own", async () => {
      const { paid, provider, a, x } = await sentWith(({ a: first, x: matched }) => undo(first, matched));
      expect(await db.cardRefundDashboardAnswer.count({ where: { stripeRefundId: x.id, answered: true, undoneAt: null } })).toBe(0);
      const [again] = await db.paymentRecoveryOperation.findMany({ where: { bookingId: paid.id, status: { not: "SUCCEEDED" } } });
      expect(again?.id).not.toBe(a.id);
      expect([provider.out(), again?.amountCents]).toEqual([2 * OWED, OWED]);
    });

    it("Paid another way of another dead debt commits, and each debt is paid once", async () => {
      const { paid, provider } = await sentWith(async ({ paid: of }) => {
        const d = await owes(of, "D", 9.5, 1_500);
        await paidByBank(of, d, 1_500);
      });
      expect([provider.out(), (await rowOf(`${paid.id}-D`)).status]).toEqual([2 * OWED, "SUCCEEDED"]);
    });

    it("Paid another way is refused on the row being sent", async () => {
      const { provider } = await sentWith(async ({ paid, b }) => {
        await expect(anotherWay.closeCardRefundPaidAnotherWay({ operationId: b.id, amountCents: OWED, expectedOwedCents: await stillOwed(paid, b.id), note: "Bank transfer, ref RACE 1129", actingMemberId: names.officerId, paidBack: "full" })).rejects.toMatchObject({ status: 409 });
      });
      expect(provider.out()).toBe(2 * OWED);
    });

    it("a full cancellation leaves this debt out of its own refund: $600.00 of $600.00", async () => {
      await db.cancellationPolicy.create({ data: { lodgeId: names.lodgeId, daysBeforeStay: 0, refundPercentage: 100, fixedFeeCents: 0 } });
      const { paid, provider } = await sentWith(({ paid: of }) => cancel.cancelBooking(of.id, names.officerId, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "card"), paidOnOneCharge);
      await runTheRest(paid);
      expect(provider.out()).toBe(CHARGED);
    });
  });
});
