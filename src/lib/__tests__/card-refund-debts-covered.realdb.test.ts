import type { PrismaClient } from "@prisma/client";
import type Stripe from "stripe";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { REFUNDS_BEYOND_DEBTS_HOLD_REASON, refundsToCheckIn } from "@/lib/card-refund-hold-refunds";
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
const PREFIX = "race-1129-";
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
let origin: typeof import("@/lib/card-refund-still-owed-origin");
let deadRow: typeof import("@/lib/card-refund-dead-row");
let transactions: typeof import("@/lib/payment-transactions");
let recovery: typeof import("@/lib/payment-recovery");
let notes: typeof import("@/lib/recorded-card-refund-notes");
let clubFormat: typeof import("@/lib/club-format-settings");
let actions: typeof import("@/lib/card-refund-dead-row-actions");
let anotherWay: typeof import("@/lib/card-refund-paid-another-way");
let officer: typeof import("@/lib/card-refund-dashboard-answer-officer");
let writtenHold: typeof import("@/lib/card-refund-written-hold");
let cancel: typeof import("@/lib/booking-cancel");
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
/** The stale sweep, by the cron's own door. */
const sweepStale = () => recovery.processPaymentRecoveryOperations({ limit: 1 });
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
    writtenHold = await import("@/lib/card-refund-written-hold");
    cancel = await import("@/lib/booking-cancel");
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

    it("$80.00 of goodwill made before any debt", async () => {
      const paid = await paidByCard();
      const provider = stripe(paid);
      const goodwill = provider.dashboard("goodwill", 0);
      clock(1);
      await webhook(paid, [goodwill]);
      const b = await owes(paid, "B", 9);
      clock(10);
      expect([await run(b), provider.out()]).toEqual(["succeeded", 2 * OWED]);
    });

    it("$10.00 of goodwill on the first debt's charge, after that debt was paid", async () => {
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
      expect([await run(b), provider.out()]).toEqual(["succeeded", 2 * OWED + 1_000]);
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

    /** Runs the first, and starts the second once the first is reading: it queues behind that reading, and reads before the first's own failure is written. */
    async function readInTurn(first: Owed, second: Owed) {
      const real = origin.cardRefundCarriedTo;
      let other: ReturnType<typeof run> | undefined;
      let done = () => {};
      const asked = new Promise<void>((resolve) => { done = resolve; });
      vi.spyOn(origin, "cardRefundCarriedTo").mockImplementationOnce(async (tx, rows) => {
        other = run(second);
        await untilBlockedBy(db, [await backendPid(tx as never)]);
        return real(tx, rows);
      }).mockImplementationOnce(async (tx, rows) => {
        expect(await (tx as typeof db).paymentRecoveryOperation.findUniqueOrThrow({ where: { id: first.id }, select: { status: true } })).toEqual({ status: "PROCESSING" });
        done();
        return real(tx, rows);
      });
      const { updateMany } = db.paymentRecoveryOperation;
      vi.spyOn(db.paymentRecoveryOperation, "updateMany").mockImplementation((async (query: Parameters<typeof updateMany>[0]) => {
        if (query.where?.id === first.id && query.data.status === "FAILED") await asked;
        return updateMany(query);
      }) as never);
      const outcomes = [await run(first), await other!];
      vi.mocked(db.paymentRecoveryOperation.updateMany).mockRestore();
      return outcomes;
    }

    it("both at once, the second reading before the first has written that it failed: it finds the first's hold", async () => {
      const { paid, provider } = await paidTwice();
      const [b, c] = [await owes(paid, "B", 8), await owes(paid, "C", 9)];
      expect([await readInTurn(b, c), provider.out()]).toEqual([["failed", "succeeded"], 3 * OWED]);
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

    describe("a worker that stopped after writing why it holds a debt, and before holding it", () => {
      const stalled = { status: "PROCESSING", attempts: 1, processingStartedAt: new Date(0) } as const;
      const audits = (id: string) => db.auditLog.count({ where: { entityId: id, action: "booking-payment.card-refund.resend-held" } });
      async function stopped() {
        const made = await paidTwice();
        const b = await owes(made.paid, "B", 8);
        await expectHeld(made.provider, b, [made.own]);
        const { lastError } = await rowOf(b.id);
        await db.paymentRecoveryOperation.update({ where: { id: b.id }, data: stalled });
        return { ...made, b, lastError, audited: await audits(b.id) };
      }

      it("the stale sweep finishes that hold: another debt was sent on the strength of it", async () => {
        const { paid, provider, b, lastError, audited } = await stopped();
        const c = await owes(paid, "C", 11);
        clock(12);
        expect([await run(c), provider.out()]).toEqual(["succeeded", 3 * OWED]);
        await sweepStale();
        expect(await db.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: b.id }, select: { status: true, nextRetryAt: true, lastError: true } })).toEqual({ status: "FAILED", nextRetryAt: null, lastError });
        expect(await audits(b.id)).toBe(audited + 1);
        // The sweep's door also runs the oldest row waiting, which can be another booking's.
        expect(provider.kept.filter((each) => each.payment_intent === paid.charge.intentId)).toHaveLength(3);
      });

      it("the refund failed before the sweep, so the debt is plainly owed: it is tried again, and sent", async () => {
        const { paid, provider, b, own } = await stopped();
        clock(11);
        await fails(paid, provider, own.id);
        await sweepStale();
        // The sweep's own run may have sent it already: it is the row now due, unless an older one waits.
        await run(b);
        expect([(await rowOf(b.id)).status, provider.out()]).toEqual(["SUCCEEDED", 2 * OWED]);
      });

      it("MUTATION: another refund on the payment failed before the sweep, so what the refund it names pays has changed: it is decided afresh, and sent", async () => {
        const { paid, provider, b, x } = await stopped();
        clock(11);
        await fails(paid, provider, x.id);
        await sweepStale();
        await run(b);
        expect([(await rowOf(b.id)).status, provider.out()]).toEqual(["SUCCEEDED", 2 * OWED]);
      });

      it("MUTATION: the refund fails while the sweep is deciding: it waits for the payment row, finds the row held, and tells of it", async () => {
        const { paid, provider, b, own } = await stopped();
        const real = writtenHold.writtenHoldStillStanding;
        let failure: Promise<unknown> = Promise.resolve();
        const deciding = vi.spyOn(writtenHold, "writtenHoldStillStanding").mockImplementationOnce(async (tx, operation) => {
          const pid = await backendPid(tx as never);
          failure = fails(paid, provider, own.id);
          failure.catch(() => {});
          await untilBlockedBy(db, [pid]);
          return real(tx, operation);
        });
        clock(11);
        await sweepStale();
        await failure;
        expect(deciding).toHaveBeenCalled();
        const { status, lastError } = await rowOf(b.id);
        expect([status, lastError]).toEqual(["FAILED", expect.stringContaining(`Stripe has since reported ${own.id} failed, so no money went back by it.`)]);
      });

      it("the worker was only slow, and wrote it after the sweep read the row: the sweep leaves it, and the next one finishes it", async () => {
        const { b, lastError } = await stopped();
        const { findMany } = db.paymentRecoveryOperation;
        await db.paymentRecoveryOperation.update({ where: { id: b.id }, data: { attempts: 5, lastError: null } });
        vi.spyOn(db.paymentRecoveryOperation, "findMany").mockImplementationOnce((async (query: Parameters<typeof findMany>[0]) => {
          const read = await findMany(query);
          expect(read).toContainEqual(expect.objectContaining({ id: b.id, lastError: null }));
          await db.paymentRecoveryOperation.update({ where: { id: b.id }, data: { lastError } });
          return read;
        }) as never);
        await sweepStale();
        expect(await rowOf(b.id)).toMatchObject({ status: "PROCESSING", lastError });
        await sweepStale();
        expect(await rowOf(b.id)).toMatchObject({ status: "FAILED", lastError });
      });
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

    it.each([...orders, ["B then C, C reading before B's failure is written", "BC, forced"]] as const)("the refund was made between them, so the owed figure puts it on the older: %s", async (_what, order) => {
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
      const outcomes = order === "BC, forced" ? await readInTurn(b, c) : order === "both" ? await Promise.all([run(b), run(c)]) : order === "BC" ? [await run(b), await run(c)] : [await run(c), await run(b)];
      expect([...outcomes].sort()).toEqual(["failed", "succeeded"]);
      expect(provider.out()).toBe(3 * OWED);
      const settled = [(await rowOf(b.id)).status, (await rowOf(c.id)).status];
      // A row nobody has started may be its door's, so C asked first is held; else the refund is B's.
      if (order !== "both") expect(settled).toEqual(order === "CB" ? ["SUCCEEDED", "FAILED"] : ["FAILED", "SUCCEEDED"]);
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
