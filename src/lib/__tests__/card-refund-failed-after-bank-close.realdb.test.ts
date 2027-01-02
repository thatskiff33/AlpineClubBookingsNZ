import { Prisma, type PrismaClient } from "@prisma/client";
import type Stripe from "stripe";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_PAYMENT_RECOVERY_ATTEMPTS } from "@/lib/payment-recovery-constants";
import { buildBookingModificationRefundRecoveryIdempotencyKey, buildCardRefundFailedLaterRecoveryKey, buildSupersededPaymentRefundRecoveryIdempotencyKey, cardRefundOperationRefundMetadata, refundSliceStripeIdempotencyKey } from "@/lib/payment-recovery-keys";
import { REFUND_SLICE_KEY_METADATA } from "@/lib/refund-slice-evidence";
import type { RefundAllocationSlice } from "@/lib/refund-allocation-plan";
import { onOwnKeys } from "@/lib/refund-slice-retry-key";
import { refundsToCheckSentence } from "@/lib/card-refund-hold-refunds";
import { cleanHistories, createHistoryBooking, historyNames, seedHistoryFixtures } from "./support/booking-ledger-history";
import { refundProvider } from "./support/part-repaid-provider";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { raiseRaceTransactionBudget } from "./support/race-lock-waits";
import { resetStripeRaceHooks, stripeRaceHooks } from "./support/stripe-race-double";

/**
 * ALP-1286 (INV-PAY-190): a bank payment closes a card refund without the cents a hand-made Stripe refund had counted as paying, and that
 * refund then fails. What the close left out is owed again, once, on a row the app never sends, less whatever still pays it.
 * Every case goes through the real runner, close, officer's answer and refund recorder; only Stripe is doubled.
 *
 * In every case F owes $70.00 and $20.00 unless it says otherwise, R owes $70.00 and was raised first, X is the hand-made refund and L the
 * app's own refund of F's $70.00, recorded only after the close. Each sum is written here from what Stripe kept and what the bank paid
 * (`expectSum`), never worked out by the app's own readers.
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
const PREFIX = "race-1286-";
const names = historyNames(PREFIX);
const CHARGED = 60_000;
const LEFT = 7_000;
const BANK = 2_000;
const LEDGER_MIGRATION = "20260509090000_enrich_payment_refund_ledger";
const CUTOFF_MIGRATION = "20261115010000_card_refund_failed_later_cutoff";
/** After the migrations its writers read finished on this database. Every debt is raised, and every refund made, from here on. */
let startSeconds = 0;
let db: PrismaClient;
let store: typeof import("@/lib/card-refund-dashboard-answer-store");
let deadRow: typeof import("@/lib/card-refund-dead-row");
let transactions: typeof import("@/lib/payment-transactions");
let recovery: typeof import("@/lib/payment-recovery");
let recoveryAlert: typeof import("@/lib/payment-recovery-alert");
let clubFormat: typeof import("@/lib/club-format-settings");
let anotherWay: typeof import("@/lib/card-refund-paid-another-way");
let officer: typeof import("@/lib/card-refund-dashboard-answer-officer");
let figures: typeof import("@/lib/payment-net-collected");
let sequence = 0;

type Charge = { id: string; intentId: string };
type Paid = { id: string; paymentId: string; charge: Charge; other: Charge };
type Row = { id: string };

const seconds = (minute: number) => startSeconds + minute * 60;
const dateAt = (minute: number) => new Date(seconds(minute) * 1000);
/** The app's clock: every event a case makes happens at a minute of its own, so what was recorded first reads first. */
const clock = (minute: number) => vi.setSystemTime(dateAt(minute));

/** A $600.00 card payment on one charge and one on another, and Stripe holding both. */
async function paidByCard(otherCents = CHARGED) {
  const id = `${PREFIX}${++sequence}`;
  const paymentId = `${id}-payment`;
  const night = { priceCents: 13_000, priceSource: "SOLD" as const };
  await createHistoryBooking(db, names, id, { payment: { amountCents: CHARGED, source: "STRIPE" }, guests: [[night, night], [night, night]] });
  const charge = async (name: string, kind: "PRIMARY" | "ADDITIONAL", amountCents: number): Promise<Charge> => {
    const intentId = `${id}-${name}`;
    const row = await db.paymentTransaction.create({ data: { paymentId, source: "STRIPE", kind, status: "SUCCEEDED", amountCents, stripePaymentIntentId: intentId } });
    return { id: row.id, intentId };
  };
  const paid: Paid = { id, paymentId, charge: await charge("capture", "PRIMARY", CHARGED), other: await charge("capture-2", "ADDITIONAL", otherCents) };
  await db.payment.update({ where: { id: paymentId }, data: { status: "SUCCEEDED" } });
  await db.booking.update({ where: { id }, data: { status: "PAID" } });
  return { paid, provider: refundProvider(paid, seconds, LEFT) };
}
type Provider = Awaited<ReturnType<typeof paidByCard>>["provider"];

/** An edit owing these parts back by card on a row of its own, raised at that minute. It failed once and waits for its retry. */
async function owes(paid: Paid, edit: string, minute: number, parts: Array<number | { amountCents: number; charge: Charge }>): Promise<Row> {
  const id = `${paid.id}-${edit}`;
  const allocationPlan = onOwnKeys(parts.map((part) => (typeof part === "number" ? { paymentTransactionId: paid.charge.id, amountCents: part } : { paymentTransactionId: part.charge.id, amountCents: part.amountCents })));
  await db.paymentRecoveryOperation.create({ data: {
    id, type: "REFUND_BOOKING_MODIFICATION", bookingId: paid.id, paymentId: paid.paymentId, paymentIntentId: paid.charge.intentId, amountCents: allocationPlan.reduce((cents, each) => cents + each.amountCents, 0),
    allocationPlan: allocationPlan as unknown as Prisma.InputJsonValue, idempotencyKey: buildBookingModificationRefundRecoveryIdempotencyKey(id), stripeKeyPrefix: `modify_dates_refund_${id}`, status: "FAILED", attempts: 1, nextRetryAt: dateAt(6_000), createdAt: dateAt(minute),
  } });
  return { id };
}

/** The refund of a replaced card payment, of all it took: one sum, with no plan. */
async function replaced(paid: Paid, amountCents: number): Promise<Row> {
  const { id, intentId } = paid.other;
  return db.paymentRecoveryOperation.create({ data: {
    id: `${paid.id}-S`, type: "REFUND_SUPERSEDED_PAYMENT", bookingId: paid.id, paymentId: paid.paymentId, paymentTransactionId: id, paymentIntentId: intentId, amountCents,
    idempotencyKey: buildSupersededPaymentRefundRecoveryIdempotencyKey(id, intentId), status: "FAILED", attempts: 1, nextRetryAt: dateAt(6_000), createdAt: dateAt(0),
  } });
}

/** The row's next run, through the runner's real claim, preflight, send and finish. */
async function run(debt: Row) {
  await db.paymentRecoveryOperation.update({ where: { id: debt.id }, data: { nextRetryAt: dateAt(0) } });
  return recovery.runPaymentRecoveryOperationNow(debt.id, await clubFormat.getClubFormat());
}
const rowOf = (id: string) => db.paymentRecoveryOperation.findUniqueOrThrow({ where: { id }, select: { status: true, attempts: true, lastError: true, allocationPlan: true } });
const planOf = async (id: string) => (await rowOf(id)).allocationPlan as Array<{ amountCents: number; countedAtClose?: string; madeRefundId?: string }>;
const paymentOf = (paid: Paid) => db.payment.findUniqueOrThrow({ where: { id: paid.paymentId }, select: deadRow.DEAD_CARD_REFUND_PAYMENT_SELECT });
const stillOwed = async (paid: Paid, id: string) => deadRow.deadCardRefundStillOwed(await paymentOf(paid), id).owedCents;

/** The `charge.refunded` webhook for these refunds: the recorder, then the question it asks about one made by hand. */
async function webhook(paid: Paid, refunds: Stripe.Refund[], charge = paid.charge) {
  const about = { paymentId: paid.paymentId, paymentTransactionId: charge.id, refunds };
  await transactions.recordStripeRefundsAgainstTransaction(about);
  await store.settleListedDashboardRefunds(about);
}
/** A refund made by hand at that minute, and recorded a minute later. */
async function madeByHand(paid: Paid, provider: Provider, id: string, minute: number, cents = LEFT, charge = paid.charge) {
  const made = provider.dashboard(id, minute, cents, charge);
  clock(minute + 1);
  await webhook(paid, [made], charge);
  return made;
}
/** Stripe reports these refunds failed in one delivery. */
async function fail(paid: Paid, provider: Provider, refunds: Stripe.Refund[], { charge = paid.charge, minute = 90 } = {}) {
  clock(minute);
  for (const { id } of refunds) provider.becomes(id, "failed");
  await webhook(paid, provider.kept.filter((each) => each.payment_intent === charge.intentId), charge);
}
/** The officer says which card refund it repaid, or, with none, that it repaid none of them. */
const answer = async (paid: Paid, on: Row, refund: Stripe.Refund, debt: Row | null) =>
  officer.answerDashboardRefund({ operationId: on.id, stripeRefundId: refund.id, actingMemberId: names.officerId, expectedOwedCents: await stillOwed(paid, on.id), paysNone: debt === null, ...(debt ? { debtOperationId: debt.id } : {}) });
/** What Stuck States warns a Stripe refund matched to another card refund may already have paid of this one. */
const warnedOf = async ({ id }: Row) => (await anotherWay.listDeadCardRefunds()).find((row) => row.operationId === id)?.refundsMayHavePaidCents ?? 0;
/** "Paid another way", as an officer closes a card refund that has run out of tries: what the bank did not pay stays owed, unless the club keeps it. */
async function paidByBank(paid: Paid, { id }: Row, amountCents: number, rest: "still-owed" | "club-keeps" = "still-owed") {
  await db.paymentRecoveryOperation.update({ where: { id }, data: { status: "FAILED", attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, nextRetryAt: null, processingStartedAt: null } });
  const expectedOwedCents = await stillOwed(paid, id);
  const expectedMayHavePaidCents = await warnedOf({ id });
  await anotherWay.closeCardRefundPaidAnotherWay({
    operationId: id, amountCents, expectedOwedCents, expectedMayHavePaidCents, note: "Bank transfer, ref RACE 1286", actingMemberId: names.officerId,
    ...(amountCents === expectedOwedCents ? { paidBack: "full" as const } : { paidBack: "partial" as const, rest }),
  });
}

/**
 * What the member is owed, and anything they were paid beyond it (`over`), is what Stripe still holds as refunded, what the bank paid and
 * what the app lists as owed. Every figure is the case's own.
 */
async function expectSum(paid: Paid, provider: Provider, sum: { owed: number; over?: number; stripe: number; bank: number; listed: number }) {
  expect(sum.stripe + sum.bank + sum.listed).toBe(sum.owed + (sum.over ?? 0));
  const listed = figures.refundsOwedOfCashParts(figures.getNetCollectedCashParts(await paymentOf(paid)));
  expect({ stripe: provider.out(), listed }).toEqual({ stripe: sum.stripe, listed: sum.listed });
}
/** The rows raised for failed refunds: which refund, and each cent they owe by the card refund it came off. */
async function raised(paid: Paid) {
  const rows = await db.paymentRecoveryOperation.findMany({ where: { paymentId: paid.paymentId, idempotencyKey: { startsWith: "card_refund_failed_later_" } }, orderBy: { idempotencyKey: "asc" } });
  return rows.map((row) => ({
    row,
    owes: [row.idempotencyKey.split("_").at(-1), ...(row.allocationPlan as Array<{ amountCents: number; madeByOperationId: string }>).map((slice) => [slice.amountCents, slice.madeByOperationId.split("-").at(-1)])],
  }));
}
const raisedOwes = async (paid: Paid) => (await raised(paid)).map((each) => each.owes);
/** All each of them owes. */
const raisedCents = async (paid: Paid) => (await raised(paid)).map(({ row }) => [row.idempotencyKey.split("_").at(-1), row.amountCents]);
const raisedFor = (refund: Stripe.Refund) => db.paymentRecoveryOperation.findUniqueOrThrow({ where: { idempotencyKey: buildCardRefundFailedLaterRecoveryKey(refund.id) } });

/** The runner reaches R and stops it for an officer: X may have been meant for it. */
async function heldOnX(r: Row) {
  expect(await run(r)).toBe("failed");
  expect((await rowOf(r.id)).lastError).toContain("Stripe refund to check: re_");
}

/** The row as a release before `countedAtClose` closed it. */
async function asEarlierRelease(f: Row) {
  const plan = (await planOf(f.id)).map((slice) => { const rest = { ...slice }; delete rest.countedAtClose; return rest; });
  await db.paymentRecoveryOperation.update({ where: { id: f.id }, data: { allocationPlan: plan } });
}

/** R owes $70.00, F $70.00 and $20.00. X lands and counts on F's $70.00, and a bank payment of $20.00 closes F. */
async function closedOnX() {
  const { paid, provider } = await paidByCard();
  const r = await owes(paid, "R", 0, [LEFT]);
  const f = await owes(paid, "F", 1, [LEFT, BANK]);
  const x = await madeByHand(paid, provider, "X", 2);
  clock(10);
  await paidByBank(paid, f, BANK);
  expect((await planOf(f.id)).map((slice) => slice.countedAtClose)).toEqual([x.id, undefined]);
  clock(60);
  return { paid, provider, r, f, x };
}

/**
 * F's fifth attempt stalls inside Stripe for over 30 minutes, so the sweep gives the row up. X lands, the bank pays F's $20.00 and closes
 * it, and only then does the attempt end: Stripe has refunded every part of F. `beforeItEnds` runs between the close and that. `parts`: how
 * many of $70.00 F owes beside the $20.00, each paid by a hand-made refund of its own (`x`, then `more`).
 */
async function stalledWorkerEndsAfterClose(beforeClose?: (r: Row) => Promise<void>, beforeItEnds?: (made: { paid: Paid; provider: Provider; r: Row; f: Row; x: Stripe.Refund }) => Promise<void>, parts = 1) {
  const { paid, provider } = await paidByCard();
  const r = await owes(paid, "R", 0, [LEFT]);
  const f = await owes(paid, "F", 1, [...Array<number>(parts).fill(LEFT), BANK]);
  await db.paymentRecoveryOperation.update({ where: { id: f.id }, data: { attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS - 1 } });
  const refund = stripeRaceHooks.refund!;
  let end!: () => void;
  let reachStripe!: () => void;
  const ended = new Promise<void>((resolve) => { end = resolve; });
  const atStripe = new Promise<void>((resolve) => { reachStripe = resolve; });
  let isFirst = true;
  stripeRaceHooks.refund = async (args) => {
    if (isFirst) {
      isFirst = false;
      reachStripe();
      await ended;
    }
    return refund(args);
  };
  clock(1);
  const running = run(f);
  await atStripe;
  clock(40);
  await recovery.processPaymentRecoveryOperations();
  expect(await rowOf(f.id)).toMatchObject({ status: "FAILED", attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS });
  const x = await madeByHand(paid, provider, "X", 41);
  const more: Stripe.Refund[] = [];
  for (let part = 2; part <= parts; part += 1) more.push(await madeByHand(paid, provider, `X${part}`, 41));
  await beforeClose?.(r);
  clock(45);
  await paidByBank(paid, f, BANK);
  await beforeItEnds?.({ paid, provider, r, f, x });
  clock(70);
  end();
  await running;
  const late = provider.kept.filter((each) => each.metadata?.[REFUND_SLICE_KEY_METADATA]?.includes(f.id) && each.amount === LEFT);
  return { paid, provider, r, f, x, l: late[0]!, late, more };
}

/**
 * F owes these parts and $20.00. That many hand-made refunds of $70.00, or of `each`, count on it, and the bank pays all they leave. The app's own refunds of
 * the parts in `late`, whose replies were lost, are recorded after: marked on F (`isMarked`), or known by nothing but their keys. `R`: another
 * card refund of $70.00 the runner could have sent them for, which no hand-made one counts on; `Q`: that, and the first counts on it; `G`: as
 * `Q`, with $15.00 beside it, and the bank closes it too.
 */
async function lateParts({ parts, each = [LEFT], late, isMarked = false, beside }: { parts: number[]; each?: number[]; late: number[]; isMarked?: boolean; beside?: "R" | "Q" | "G" }) {
  const { paid, provider } = await paidByCard();
  const other = beside && await (beside === "G" ? owes(paid, "G", 1, [LEFT, 1_500]) : owes(paid, beside, beside === "R" ? 0 : 1, [LEFT]));
  const f = await owes(paid, "F", 1, [...parts, BANK]);
  const row = await db.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: f.id } });
  const plan = row.allocationPlan as unknown as RefundAllocationSlice[];
  const own = late.map((part) => {
    const made = provider.app(`L${part}`, 1, parts[part]!, refundSliceStripeIdempotencyKey(row.stripeKeyPrefix!, plan[part]!));
    Object.assign(made.metadata!, cardRefundOperationRefundMetadata(row));
    return made;
  });
  // The app is working on F, so it does not match a hand-made refund to it by itself.
  await db.paymentRecoveryOperation.update({ where: { id: f.id }, data: { status: "PROCESSING", processingStartedAt: dateAt(2) } });
  const hand = each.map((cents, index) => provider.dashboard(`X${index}`, 2 + index, cents));
  clock(8);
  await webhook(paid, hand);
  clock(10);
  for (const row of [f, ...(other && beside === "G" ? [other] : [])]) {
    await db.paymentRecoveryOperation.update({ where: { id: row.id }, data: { status: "FAILED", attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, nextRetryAt: null, processingStartedAt: null } });
    await paidByBank(paid, row, await stillOwed(paid, row.id));
  }
  const refunds = new Map([...hand, ...own].map((made) => [made.id.split("_").at(-1)!, made]));
  let minute = 20;
  const fails = async (...names: string[]) => {
    minute += 1;
    for (const name of names) provider.becomes(refunds.get(name)!.id, "failed");
    clock(minute);
    await webhook(paid, provider.kept.filter((made) => minute > 30 || hand.some(({ id }) => id === made.id)));
  };
  const recordLate = async () => {
    minute = 30;
    clock(minute);
    await transactions.recordStripeRefundsAgainstTransaction({ paymentId: paid.paymentId, paymentTransactionId: paid.charge.id, refunds: provider.kept });
    if (isMarked) await db.paymentRecoveryOperation.update({ where: { id: f.id }, data: { allocationPlan: (await planOf(f.id)).map((slice, part) => (late.includes(part) ? { ...slice, madeRefundId: refunds.get(`L${part}`)!.id } : slice)) as unknown as Prisma.InputJsonValue } });
  };
  return { paid, provider, f, other, fails, recordLate };
}

(RUN ? describe : describe.skip)("a hand-made refund a bank close counted on fails, on PostgreSQL (ALP-1286)", { timeout: 60_000 }, () => {
  let found: Date;
  let restoreBudget: () => void = () => {};
  beforeAll(async () => {
    const url = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
    assertSafeRaceDbUrl(url, "ALP-1286 refund failed after a bank close");
    process.env.DATABASE_URL = url;
    ({ prisma: db } = await import("@/lib/prisma"));
    store = await import("@/lib/card-refund-dashboard-answer-store");
    deadRow = await import("@/lib/card-refund-dead-row");
    transactions = await import("@/lib/payment-transactions");
    recovery = await import("@/lib/payment-recovery");
    recoveryAlert = await import("@/lib/payment-recovery-alert");
    clubFormat = await import("@/lib/club-format-settings");
    anotherWay = await import("@/lib/card-refund-paid-another-way");
    officer = await import("@/lib/card-refund-dashboard-answer-officer");
    figures = await import("@/lib/payment-net-collected");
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
  });
  afterAll(async () => {
    if (!db) return;
    await db.alertCooldown.deleteMany({ where: { key: { contains: PREFIX } } });
    await cleanHistories(db, PREFIX);
  }, 60_000);

  describe("nobody has said what it was for", () => {
    it("MUTATION: lists the $70.00 the close left out, once, tells the officers once, and never sends it", async () => {
      const { paid, provider, r, x } = await closedOnX();
      await expectSum(paid, provider, { owed: 16_000, stripe: 7_000, bank: 2_000, listed: 7_000 });
      const alerts = vi.spyOn(recoveryAlert, "alertPaymentRecoveryOfficers").mockResolvedValue(undefined as never);
      await fail(paid, provider, [x]);
      await expectSum(paid, provider, { owed: 16_000, stripe: 0, bank: 2_000, listed: 14_000 });
      expect(await raisedOwes(paid)).toEqual([["X", [7_000, "F"]]]);
      await vi.waitFor(() => expect(alerts).toHaveBeenCalledTimes(1));
      expect(alerts.mock.calls[0]![0]).toMatchObject({ amountCents: 7_000, errorMessage: expect.stringMatching(/^Stripe refund re_\S+_X failed, so \$70\.00 did not go back\. A card refund on this booking was closed without/) });

      // Stripe says it twice.
      await fail(paid, provider, [x]);
      await expectSum(paid, provider, { owed: 16_000, stripe: 0, bank: 2_000, listed: 14_000 });
      expect(await raisedOwes(paid)).toEqual([["X", [7_000, "F"]]]);
      expect(alerts).toHaveBeenCalledTimes(1);

      // The app sends R, and never the row it raised, which the officer then pays by bank.
      const held = await raisedFor(x);
      expect([await run(held), await run(r)]).toEqual(["not-claimed", "succeeded"]);
      await expectSum(paid, provider, { owed: 16_000, stripe: 7_000, bank: 2_000, listed: 7_000 });
      await paidByBank(paid, held, LEFT);
      await expectSum(paid, provider, { owed: 16_000, stripe: 7_000, bank: 9_000, listed: 0 });
    });

    it("MUTATION: another declined $70.00 on the payment keeps both its buttons, before and after the new row is paid", async () => {
      const { paid, provider, f, x } = await closedOnX();
      const { id } = await owes(paid, "D", 3, [LEFT]);
      await db.paymentRecoveryOperation.update({ where: { id }, data: { attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, nextRetryAt: null, lastError: "Your card was declined." } });
      const refusals = async () => {
        const listed = (await anotherWay.listDeadCardRefunds()).find((row) => row.operationId === id)!;
        return [listed.tryCardAgainRefusal, listed.paidAnotherWayRefusal];
      };
      await fail(paid, provider, [x]);
      expect(await refusals()).toEqual([null, null]);
      const held = await raisedFor(x);
      await paidByBank(paid, held, LEFT);
      expect(await refusals()).toEqual([null, null]);
      // One that does not say which debt it owes may be the same money.
      await db.paymentRecoveryOperation.update({ where: { id: held.id }, data: { allocationPlan: [{ paymentTransactionId: paid.charge.id, amountCents: LEFT, madeByOperationId: f.id }] } });
      expect(await refusals()).toEqual([expect.stringContaining("may be the same money"), expect.stringContaining("may be the same money")]);
    });

    it("MUTATION: with no other card refund, it having landed while the app was working on that one", async () => {
      const { paid, provider } = await paidByCard();
      const f = await owes(paid, "F", 1, [LEFT, BANK]);
      clock(2);
      await db.paymentRecoveryOperation.update({ where: { id: f.id }, data: { status: "PROCESSING", processingStartedAt: dateAt(2) } });
      const x = await madeByHand(paid, provider, "X", 2);
      clock(10);
      await paidByBank(paid, f, BANK);
      await expectSum(paid, provider, { owed: 9_000, stripe: 7_000, bank: 2_000, listed: 0 });
      await fail(paid, provider, [x]);
      await expectSum(paid, provider, { owed: 9_000, stripe: 0, bank: 2_000, listed: 7_000 });
      expect(await raisedOwes(paid)).toEqual([["X", [7_000, "F"]]]);
    });

    it("MUTATION: an earlier release closed it, which named no refund on its parts", async () => {
      const { paid, provider, f, x } = await closedOnX();
      await asEarlierRelease(f);
      await fail(paid, provider, [x]);
      await expectSum(paid, provider, { owed: 16_000, stripe: 0, bank: 2_000, listed: 14_000 });
      expect(await raisedOwes(paid)).toEqual([["X", [7_000, "F"]]]);
    });

    it("MUTATION: a replaced payment's refund, which keeps no plan: only the $30.00 it had paid of $80.00", async () => {
      const { paid, provider } = await paidByCard(8_000);
      const s = await replaced(paid, 8_000);
      const x = await madeByHand(paid, provider, "X", 2, 3_000, paid.other);
      clock(10);
      await paidByBank(paid, s, 5_000);
      await expectSum(paid, provider, { owed: 8_000, stripe: 3_000, bank: 5_000, listed: 0 });
      await fail(paid, provider, [x], { charge: paid.other });
      await expectSum(paid, provider, { owed: 8_000, stripe: 0, bank: 5_000, listed: 3_000 });
      expect(await raisedOwes(paid)).toEqual([["X", [3_000, "S"]]]);
    });

    it("MUTATION: one it paid two parts of owes each again on a slice of its own", async () => {
      const { paid, provider } = await paidByCard();
      const f = await owes(paid, "F", 1, [1_000, 3_000, 4_000, { amountCents: BANK, charge: paid.other }]);
      clock(2);
      await paidByBank(paid, f, 1_000);
      const rest = await db.paymentRecoveryOperation.findFirstOrThrow({ where: { paymentId: paid.paymentId, id: { not: f.id } } });
      await db.paymentRecoveryOperation.update({ where: { id: rest.id }, data: { createdAt: dateAt(2) } });
      const x = await madeByHand(paid, provider, "X", 40);
      clock(45);
      await paidByBank(paid, rest, BANK);
      expect((await planOf(rest.id)).map((slice) => [slice.amountCents, slice.countedAtClose])).toEqual([[3_000, x.id], [4_000, x.id], [2_000, undefined]]);
      await expectSum(paid, provider, { owed: 10_000, stripe: 7_000, bank: 3_000, listed: 0 });
      await fail(paid, provider, [x]);
      await expectSum(paid, provider, { owed: 10_000, stripe: 0, bank: 3_000, listed: 7_000 });
      expect((await raised(paid)).map(({ row }) => (row.allocationPlan as Array<{ amountCents: number }>).map((slice) => slice.amountCents))).toEqual([[3_000, 4_000]]);
    });

    it("adds nothing where the refund counted on no part of it, being of another amount", async () => {
      const { paid, provider } = await paidByCard();
      const f = await owes(paid, "F", 1, [LEFT, BANK]);
      const x = await madeByHand(paid, provider, "X", 2, 5_000);
      clock(10);
      await paidByBank(paid, f, BANK);
      // The $50.00 paid nothing here, so it is beyond the $90.00.
      await expectSum(paid, provider, { owed: 9_000, over: 5_000, stripe: 5_000, bank: 2_000, listed: 7_000 });
      await fail(paid, provider, [x]);
      await expectSum(paid, provider, { owed: 9_000, stripe: 0, bank: 2_000, listed: 7_000 });
      expect(await raisedOwes(paid)).toEqual([]);
    });
  });

  describe("an officer has said something else of it since the close", () => {
    it.each([["this release", false], ["an earlier release, which named no refund on its parts", true]])("MUTATION: that it paid none of them, closed by %s", async (_by, isEarlier) => {
      const { paid, provider, r, f, x } = await closedOnX();
      if (isEarlier) await asEarlierRelease(f);
      await heldOnX(r);
      await answer(paid, r, x, null);
      expect((await rowOf(r.id)).status).toBe("SUCCEEDED");
      await expectSum(paid, provider, { owed: 16_000, stripe: 14_000, bank: 2_000, listed: 0 });
      await fail(paid, provider, [x]);
      await expectSum(paid, provider, { owed: 16_000, stripe: 7_000, bank: 2_000, listed: 7_000 });
      expect(await raisedOwes(paid)).toEqual([["X", [7_000, "F"]]]);
    });

    it("that it repaid one still open: refused, so both are owed once it fails", async () => {
      const { paid, provider, r, x } = await closedOnX();
      await expect(answer(paid, r, x, r)).rejects.toThrow("already paid another card refund");
      await fail(paid, provider, [x]);
      await expectSum(paid, provider, { owed: 16_000, stripe: 0, bank: 2_000, listed: 14_000 });
    });

    it("MUTATION: that it repaid one the app had paid already: what the close left out is owed all the same", async () => {
      const { paid, provider } = await paidByCard();
      const r = await owes(paid, "R", 0, [LEFT]);
      clock(1);
      expect(await run(r)).toBe("succeeded");
      const f = await owes(paid, "F", 1, [LEFT, BANK]);
      const q = await owes(paid, "Q", 0, [LEFT]);
      const x = await madeByHand(paid, provider, "X", 2);
      clock(4);
      expect(await run(q)).toBe("failed");
      clock(10);
      await paidByBank(paid, f, BANK);
      clock(60);
      await answer(paid, q, x, r);
      await expectSum(paid, provider, { owed: 23_000, stripe: 21_000, bank: 2_000, listed: 0 });
      for (let delivery = 1; delivery <= 2; delivery += 1) {
        await fail(paid, provider, [x]);
        await expectSum(paid, provider, { owed: 23_000, stripe: 14_000, bank: 2_000, listed: 7_000 });
        expect(await raisedOwes(paid)).toEqual([["X", [7_000, "F"]]]);
      }
    });

    it.each([["alone, then the other", false], ["both in one delivery", true]])("MUTATION: that another refund, of $30.00, repaid the closed one: only $40.00 is owed for it (%s)", async (_how, isTogether) => {
      const { paid, provider } = await paidByCard();
      const r = await owes(paid, "R", 0, [LEFT]);
      const f = await owes(paid, "F", 1, [LEFT, BANK]);
      const x = await madeByHand(paid, provider, "X", 2);
      clock(10);
      await paidByBank(paid, f, BANK);
      const y = await madeByHand(paid, provider, "Y", 12, 3_000);
      clock(14);
      expect(await run(r)).toBe("failed");
      clock(60);
      await answer(paid, r, y, f);
      if (isTogether) {
        await fail(paid, provider, [x, y]);
      } else {
        await fail(paid, provider, [x]);
        await expectSum(paid, provider, { owed: 16_000, stripe: 3_000, bank: 2_000, listed: 11_000 });
        expect(await raisedOwes(paid)).toEqual([["X", [4_000, "F"]]]);
        await fail(paid, provider, [y]);
      }
      await expectSum(paid, provider, { owed: 16_000, stripe: 0, bank: 2_000, listed: 14_000 });
    });
  });

  // The stalled attempt also sends F's $20.00, which the bank had paid: the member keeps that $20.00 twice over.
  describe("a late refund of the app's own pays the part the close counted it on", () => {
    const TWICE = 2_000;

    /** X is named for F and R is sent, before the stalled attempt ends. */
    const namedForF = () => stalledWorkerEndsAfterClose(undefined, async ({ paid, r, f, x }) => {
      clock(60);
      await heldOnX(r);
      await answer(paid, r, x, f);
      expect((await rowOf(r.id)).status).toBe("SUCCEEDED");
    });
    const start = { owed: 16_000, bank: 2_000 };

    it("MUTATION: hand-made first: nothing is owed while the late one stands, and the $70.00 once when it fails too", async () => {
      const { paid, provider, x, l } = await namedForF();
      // R, X, L and F's second part: F's $70.00 has been paid twice too.
      await expectSum(paid, provider, { ...start, over: TWICE + LEFT, stripe: 23_000, listed: 0 });
      await fail(paid, provider, [x]);
      await expectSum(paid, provider, { ...start, over: TWICE, stripe: 16_000, listed: 0 });
      await fail(paid, provider, [l]);
      await expectSum(paid, provider, { ...start, over: TWICE, stripe: 9_000, listed: 7_000 });
      expect(await raised(paid)).toHaveLength(1);
    });

    // INV-PAY-142: L's failure is held for a check though X, which an officer named for F, still pays it. The list is $70.00 too long until X fails.
    it("MUTATION: late one first: its $70.00 is listed early, for an officer to check, and not again when the hand-made one fails", async () => {
      const { paid, provider, x, l } = await namedForF();
      await fail(paid, provider, [l]);
      await expectSum(paid, provider, { ...start, over: TWICE + LEFT, stripe: 16_000, listed: 7_000 });
      expect((await raisedFor(l)).attempts).toBe(MAX_PAYMENT_RECOVERY_ATTEMPTS);
      await fail(paid, provider, [x]);
      await expectSum(paid, provider, { ...start, over: TWICE, stripe: 9_000, listed: 7_000 });
      expect(await raised(paid)).toHaveLength(1);
    });

    const heldBeforeClose = async (r: Row) => {
      clock(43);
      await heldOnX(r);
    };

    /** R is held on X, whose question stays open: the app refuses to have it repay R too. */
    const notNamed = async () => {
      const made = await stalledWorkerEndsAfterClose(heldBeforeClose);
      clock(80);
      await expect(answer(made.paid, made.r, made.x, made.r)).rejects.toThrow("already paid another card refund");
      await expectSum(made.paid, made.provider, { ...start, over: TWICE, stripe: 16_000, listed: 0 });
      return made;
    };

    it.each([["hand-made first", ["x", "l"]], ["late one first", ["l", "x"]]] as const)("MUTATION: with no answer given: %s", async (_order, order) => {
      const { paid, provider, ...made } = await notNamed();
      await fail(paid, provider, [made[order[0]]]);
      await expectSum(paid, provider, { ...start, over: TWICE, stripe: 9_000, listed: 7_000 });
      await fail(paid, provider, [made[order[1]]]);
      await expectSum(paid, provider, { ...start, over: TWICE, stripe: 2_000, listed: 14_000 });
      expect(await raised(paid)).toHaveLength(1);
    });

    // The $70.00 is on the list while the late one pays it: the email says to check first whether the member has had it.
    it.each([["nobody having said what it was for", false], ["it being named for that card refund", true]])("MUTATION: the hand-made one fails before the late one is even recorded, %s: it is on one row, still, once both have failed", async (_said, isNamed) => {
      const { paid, provider, l } = await stalledWorkerEndsAfterClose(heldBeforeClose, async ({ paid: by, provider: stripe, r, f, x }) => {
        clock(50);
        if (isNamed) await answer(by, r, x, f);
        await fail(by, stripe, [x], { minute: 60 });
        expect(await raisedOwes(by)).toEqual([["X", [7_000, "F"]]]);
      });
      // Named for F, X left R to be sent. Unanswered, R is still held.
      const sent = isNamed ? LEFT : 0;
      await expectSum(paid, provider, { ...start, over: TWICE + LEFT, stripe: 9_000 + sent, listed: 14_000 - sent });
      const alerts = vi.spyOn(recoveryAlert, "alertPaymentRecoveryOfficers").mockResolvedValue(undefined as never);
      await fail(paid, provider, [l]);
      await expectSum(paid, provider, { ...start, over: TWICE, stripe: 2_000 + sent, listed: 14_000 - sent });
      const [only, ...more] = await raised(paid);
      expect([only!.owes, more]).toEqual([["X", [7_000, "F"]], []]);
      expect(only!.row.lastError).toContain(l.id);
      await vi.waitFor(() => expect(alerts.mock.calls.map(([args]) => (args as { operationId?: string }).operationId)).toContain(only!.row.id));
    });

    /** F owes $70.00 and $20.00, the bank pays that much of the $20.00, and X is counted on the $70.00. The app's own refund of it, whose reply was lost, is recorded after. */
    const recordedLate = async (bankCents: number, closedByEarlier = false) => {
      const { paid, provider } = await paidByCard();
      const f = await owes(paid, "F", 0, [LEFT, BANK]);
      const row = await db.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: f.id } });
      const l = provider.app("L", 1, LEFT, refundSliceStripeIdempotencyKey(row.stripeKeyPrefix!, { paymentTransactionId: paid.charge.id, amountCents: LEFT }));
      Object.assign(l.metadata!, cardRefundOperationRefundMetadata(row));
      // The app is working on F, so it does not match X to it by itself.
      await db.paymentRecoveryOperation.update({ where: { id: f.id }, data: { status: "PROCESSING", processingStartedAt: dateAt(2) } });
      const x = provider.dashboard("X", 2);
      clock(3);
      await webhook(paid, [x]);
      clock(10);
      await paidByBank(paid, f, bankCents);
      expect((await planOf(f.id))[0]!.countedAtClose).toBe(x.id);
      if (closedByEarlier) await asEarlierRelease(f);
      clock(20);
      await webhook(paid, provider.kept);
      return { paid, provider, x, l };
    };

    it.each([
      ["the bank having paid only $10.00 of the $20.00, whose rest is on a row of its own: hand-made first", 1_000, false, ["x", "l"]],
      ["the bank having paid only $10.00 of the $20.00, whose rest is on a row of its own: late one first", 1_000, false, ["l", "x"]],
      ["an earlier release having closed it: hand-made first", 2_000, true, ["x", "l"]],
      ["an earlier release having closed it: late one first", 2_000, true, ["l", "x"]],
    ] as const)("MUTATION: with no reply to say so, %s: the $70.00 is owed once when both have failed", async (_how, bank, closedByEarlier, order) => {
      const made = await recordedLate(bank, closedByEarlier);
      for (const [index, which] of order.entries()) await fail(made.paid, made.provider, [made[which]], { minute: 90 + index });
      await expectSum(made.paid, made.provider, { owed: 9_000, stripe: 0, bank, listed: 9_000 - bank });
    });

    // F owes $70.00 twice. A hand-made refund paid each, and the stalled attempt sends both again. R's $70.00 is never sent.
    it("MUTATION: one for each of two equal parts: the row raised for the first to fail does not owe the second's", async () => {
      const { paid, provider, f, x, late, more } = await stalledWorkerEndsAfterClose(undefined, undefined, 2);
      expect((await planOf(f.id)).map((slice) => slice.countedAtClose)).toEqual([x.id, more[0]!.id, undefined]);
      const owed = { ...start, owed: 23_000, over: TWICE };
      // The late ones pay F, so by its amount one of the hand-made two reads as paying R until they fail.
      await expectSum(paid, provider, { ...owed, over: TWICE + LEFT, stripe: 30_000, listed: 0 });
      await fail(paid, provider, [x, ...more]);
      await expectSum(paid, provider, { ...owed, stripe: 16_000, listed: 7_000 });
      await fail(paid, provider, [late[0]!], { minute: 95 });
      await expectSum(paid, provider, { ...owed, stripe: 9_000, listed: 14_000 });
      await fail(paid, provider, [late[1]!], { minute: 100 });
      await expectSum(paid, provider, { ...owed, stripe: 2_000, listed: 21_000 });
    });

    it.each([
      ["with no answer given", notNamed, 2_000, 14_000],
      ["named for it", namedForF, 9_000, 7_000],
    ] as const)("MUTATION: both in one delivery, whichever Stripe lists first, list the $70.00 once: %s", async (_answered, make, stripe, listed) => {
      for (const isReversed of [false, true]) {
        clock(0);
        const { paid, provider, x, l } = await make();
        if (isReversed) provider.kept.reverse();
        await fail(paid, provider, [x, l]);
        await expectSum(paid, provider, { ...start, over: TWICE, stripe, listed });
        expect(await raised(paid)).toHaveLength(1);
        resetStripeRaceHooks();
      }
    });
  });

  /**
   * Which of two equal parts a refund paid cannot be told, so what a late one's failure owes is worked out in cents: what F is short of after
   * the bank, the refunds that still count there and the rows raised for it. `LATE`: the app records its own refunds.
   */
  describe("equal parts, and the app's own late refunds of them", () => {
    const LATE = "LATE";
    type Case = { of: Parameters<typeof lateParts>[0]; owed: number; bank: number; then: Array<[string | string[], number]> };
    // INV-PAY-142: a late one that fails while nothing is short is still listed once, for a check: a bank payment closed the card refund that made it.
    const cases: Array<[string, Case]> = [
      ["two, one counted: hand-made first, before the late one is recorded", { of: { parts: [7_000, 7_000], late: [0] }, owed: 16_000, bank: 9_000, then: [["X0", 7_000], [LATE, 7_000], ["L0", 7_000]] }],
      ["two, one counted: and the late one of the other part", { of: { parts: [7_000, 7_000], late: [1] }, owed: 16_000, bank: 9_000, then: [["X0", 7_000], [LATE, 7_000], ["L1", 7_000]] }],
      ["two, one counted, both late ones", { of: { parts: [7_000, 7_000], late: [0, 1] }, owed: 16_000, bank: 9_000, then: [["X0", 7_000], [LATE, 7_000], ["L0", 7_000], ["L1", 7_000]] }],
      ["two, both counted: both hand-made ones, then both late ones", { of: { parts: [7_000, 7_000], each: [7_000, 7_000], late: [0, 1] }, owed: 16_000, bank: 2_000, then: [["X0", 7_000], ["X1", 14_000], [LATE, 14_000], ["L0", 14_000], ["L1", 14_000]] }],
      ["three, one counted: hand-made first", { of: { parts: [7_000, 7_000, 7_000], late: [0, 1, 2] }, owed: 23_000, bank: 16_000, then: [["X0", 7_000], [LATE, 7_000], ["L2", 7_000], [["L0", "L1"], 7_000]] }],
      ["three, two counted: a late one of either lands between", { of: { parts: [7_000, 7_000, 7_000], each: [7_000, 7_000], late: [0, 2] }, owed: 23_000, bank: 9_000, then: [["X0", 7_000], [LATE, 7_000], ["X1", 7_000], ["L2", 7_000], ["L0", 14_000]] }],
      ["three, all counted: all hand-made ones, then all late ones", { of: { parts: [7_000, 7_000, 7_000], each: [7_000, 7_000, 7_000], late: [0, 1, 2] }, owed: 23_000, bank: 2_000, then: [["X0", 7_000], ["X1", 14_000], ["X2", 21_000], [LATE, 21_000], ["L0", 21_000], [["L1", "L2"], 21_000]] }],
      ["both counted, each part marked with its late one since: a hand-made one the amounts no longer place is still what the close counted", { of: { parts: [7_000, 7_000], each: [7_000, 7_000], late: [0, 1], isMarked: true }, owed: 16_000, bank: 2_000, then: [[LATE, 0], [["L0", "L1"], 7_000], ["X0", 7_000], ["X1", 14_000]] }],
      ["one of them named by its key though another card refund could have sent it", { of: { parts: [7_000, 7_000], late: [0], beside: "R" }, owed: 23_000, bank: 9_000, then: [["X0", 14_000], [LATE, 14_000], ["L0", 14_000]] }],
      ["two, one counted, the late one having taken an open card refund's place by its amount", { of: { parts: [7_000, 7_000], each: [7_000, 7_000], late: [1], beside: "Q" }, owed: 23_000, bank: 9_000, then: [[LATE, 0], ["X1", 0], [["X0", "L1"], 14_000]] }],
      ["three, two counted, the same", { of: { parts: [7_000, 7_000, 7_000], each: [7_000, 7_000, 7_000], late: [0, 1, 2], beside: "Q" }, owed: 30_000, bank: 9_000, then: [[LATE, 0], ["X0", 0], ["L2", 7_000], ["X2", 7_000], ["X1", 7_000], ["L0", 14_000], ["L1", 21_000]] }],
      ["two bank-closed card refunds, each owing one, a late one of the first standing in for the second's", { of: { parts: [7_000, 7_000], each: [7_000, 7_000], late: [0, 1], beside: "G" }, owed: 24_500, bank: 10_500, then: [["X1", 7_000], [LATE, 7_000], ["L1", 7_000], ["X0", 7_000], ["L0", 14_000]] }],
      ["two bank-closed card refunds, each owing one, a late one and a hand-made one failing together", { of: { parts: [7_000, 7_000], each: [7_000, 7_000], late: [1], beside: "G" }, owed: 24_500, bank: 10_500, then: [[LATE, 0], ["X1", 0], [["L1", "X0"], 14_000]] }],
    ];
    it.each(cases)("MUTATION: %s", async (_shape, { of, owed, bank, then }) => {
      const { paid, provider, fails, recordLate } = await lateParts(of);
      for (const [step, listed] of then) {
        if (step === LATE) await recordLate();
        else await fails(...[step].flat());
        const listedNow = figures.refundsOwedOfCashParts(figures.getNetCollectedCashParts(await paymentOf(paid)));
        expect([step, listedNow]).toEqual([step, listed]);
      }
      await expectSum(paid, provider, { owed, stripe: 0, bank, listed: then.at(-1)![1] });
    });
  });

  // ALP-1347: what the answer, the mark and the close say of a refund is not all that its failure leaves unpaid.
  describe("and what is left is on no list", () => {
    /** The row has run out of tries, held on nothing. */
    const stops = ({ id }: Row) => db.paymentRecoveryOperation.update({ where: { id }, data: { status: "FAILED", attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, nextRetryAt: null, processingStartedAt: null, lastError: "Request timed out" } });
    const keptByClub = async (paid: Paid) => (await db.manualRefundTask.findMany({ where: { paymentId: paid.paymentId } })).reduce((cents, { amountCents, raisedAmountCents }) => cents + (raisedAmountCents ?? 0) - (amountCents ?? 0), 0);

    /** The app pays D1's $80.00. H, $50.00 by hand, is recorded for D1, so Stuck States warns that it may have paid part of D0's $80.00. */
    async function warnedOnD0() {
      const { paid, provider } = await paidByCard();
      const d1 = await owes(paid, "D1", 0, [8_000]);
      expect(await run(d1)).toBe("succeeded");
      const d0 = await owes(paid, "D0", 1, [8_000]);
      await stops(d0);
      const h = await madeByHand(paid, provider, "H", 3, 5_000);
      clock(20);
      await answer(paid, d0, h, d1);
      expect([await stillOwed(paid, d0.id), await warnedOf(d0)]).toEqual([8_000, 5_000]);
      clock(22);
      return { paid, provider, d0, h };
    }

    it("MUTATION: an officer pays $30.00 and leaves out the $50.00 it was warned of, which fails: it is listed once, for an officer to pay", async () => {
      const { paid, provider, d0, h } = await warnedOnD0();
      await paidByBank(paid, d0, 3_000, "club-keeps");
      expect((await planOf(d0.id)).map(({ amountCents, madeRefundId }) => [amountCents, madeRefundId])).toEqual([[3_000, undefined], [5_000, h.id]]);
      expect([await keptByClub(paid), (await db.manualRefundTask.findFirstOrThrow({ where: { paymentId: paid.paymentId } })).reason]).toEqual([0, expect.stringContaining("paid back in full")]);
      await expectSum(paid, provider, { owed: 16_000, stripe: 13_000, bank: 3_000, listed: 0 });

      for (let delivery = 1; delivery <= 2; delivery += 1) {
        await fail(paid, provider, [h]);
        await expectSum(paid, provider, { owed: 16_000, stripe: 8_000, bank: 3_000, listed: 5_000 });
        expect(await raisedOwes(paid)).toEqual([["H", [5_000, "D0"]]]);
      }
      const held = await raisedFor(h);
      expect(await run(held)).toBe("not-claimed");
      await paidByBank(paid, held, 5_000);
      await expectSum(paid, provider, { owed: 16_000, stripe: 8_000, bank: 8_000, listed: 0 });
    });

    it("MUTATION: an officer pays $20.00 with $50.00 warned: the $10.00 no refund has is kept, and only the $50.00 is owed again", async () => {
      const { paid, provider, d0, h } = await warnedOnD0();
      await paidByBank(paid, d0, 2_000, "club-keeps");
      expect(await keptByClub(paid)).toBe(1_000);
      await expectSum(paid, provider, { owed: 15_000, stripe: 13_000, bank: 2_000, listed: 0 });
      await fail(paid, provider, [h]);
      await expectSum(paid, provider, { owed: 15_000, stripe: 8_000, bank: 2_000, listed: 5_000 });
      expect(await raisedOwes(paid)).toEqual([["H", [5_000, "D0"]]]);
    });

    it("what was left to a Stripe refund cannot be taken back by undoing its answer, which the bank payment followed", async () => {
      const { paid, provider, d0, h } = await warnedOnD0();
      await paidByBank(paid, d0, 3_000, "club-keeps");
      const { id: answerId, paymentRecoveryOperationId } = await db.cardRefundDashboardAnswer.findFirstOrThrow({ where: { stripeRefundId: h.id, undoneAt: null } });
      await expect(officer.undoDashboardRefundAnswer({ operationId: paymentRecoveryOperationId!, stripeRefundId: h.id, answerId, actingMemberId: names.officerId })).rejects.toThrow("An officer has closed another card refund on this booking");
      await expectSum(paid, provider, { owed: 16_000, stripe: 13_000, bank: 3_000, listed: 0 });
    });

    it.each([["still stopped", false], ["closed by that answer", true]] as const)("MUTATION: an answer on A, %s, is undone after B was closed counting $50.00 of the same refund: A is owed again and B keeps its mark", async (_how, hasClosed) => {
      const { paid, provider } = await paidByCard();
      const a = await owes(paid, "A", 0, [8_000]);
      const b = await owes(paid, "B", 1, [8_000]);
      for (const row of [a, b]) await stops(row);
      const h = await madeByHand(paid, provider, "H", 3, 13_000);
      if (hasClosed) await db.paymentRecoveryOperation.update({ where: { id: a.id }, data: { lastError: refundsToCheckSentence([h.id]) } });
      clock(10);
      await answer(paid, a, h, a);
      expect((await rowOf(a.id)).status).toBe(hasClosed ? "SUCCEEDED" : "FAILED");
      clock(12);
      expect(await warnedOf(b)).toBe(5_000);
      await paidByBank(paid, b, 3_000, "club-keeps");
      const planOfB = await planOf(b.id);
      await expectSum(paid, provider, { owed: 16_000, stripe: 13_000, bank: 3_000, listed: 0 });
      const undo = async (on: Row) => {
        const { id: answerId } = await db.cardRefundDashboardAnswer.findFirstOrThrow({ where: { stripeRefundId: h.id, undoneAt: null, answered: true } });
        await officer.undoDashboardRefundAnswer({ operationId: on.id, stripeRefundId: h.id, answerId, actingMemberId: names.officerId });
      };
      // From B's side it stays refused, in words that are true of B.
      await expect(undo(b)).rejects.toThrow("An officer has closed the rest of this card refund");
      await undo(a);
      expect(await planOf(b.id)).toEqual(planOfB);
      await expectSum(paid, provider, { owed: 16_000, over: 8_000, stripe: 13_000, bank: 3_000, listed: 8_000 });
      const open = (await db.paymentRecoveryOperation.findFirstOrThrow({ where: { paymentId: paid.paymentId, status: { not: "SUCCEEDED" } } }));
      // The other $80.00 of the refund may have paid it, and the officer is told so. They can pay it by bank all the same.
      expect(await warnedOf(open)).toBe(8_000);
      await expect(undo(a)).rejects.toThrow();
      await paidByBank(paid, open, 8_000);
      await expectSum(paid, provider, { owed: 16_000, over: 8_000, stripe: 13_000, bank: 11_000, listed: 0 });
      await fail(paid, provider, [h]);
      await expectSum(paid, provider, { owed: 16_000, stripe: 0, bank: 11_000, listed: 5_000 });
      expect(await raisedOwes(paid)).toEqual([["H", [5_000, "B"]]]);
    });

    it("MUTATION: the same on a card refund that keeps no plan of what it would send", async () => {
      const { paid, provider, d0, h } = await warnedOnD0();
      await db.paymentRecoveryOperation.update({ where: { id: d0.id }, data: { allocationPlan: Prisma.DbNull } });
      expect(await warnedOf(d0)).toBe(5_000);
      await paidByBank(paid, d0, 3_000, "club-keeps");
      await expectSum(paid, provider, { owed: 16_000, stripe: 13_000, bank: 3_000, listed: 0 });
      await fail(paid, provider, [h]);
      await expectSum(paid, provider, { owed: 16_000, stripe: 8_000, bank: 3_000, listed: 5_000 });
      expect(await raisedOwes(paid)).toEqual([["H", [5_000, "D0"]]]);
    });

    it("MUTATION: refused, with nothing written, where another refund of just the $30.00 would then read as paying that too", async () => {
      const { paid, provider, d0 } = await warnedOnD0();
      const y = await madeByHand(paid, provider, "Y", 21, 3_000);
      const before = await rowOf(d0.id);
      await expect(paidByBank(paid, d0, 3_000, "club-keeps")).rejects.toThrow("Another Stripe refund on this booking may also have paid part of this card refund");
      expect([await rowOf(d0.id), await db.manualRefundTask.count({ where: { paymentId: paid.paymentId } })]).toEqual([{ ...before, lastError: expect.anything() }, 0]);
      await answer(paid, d0, y, null);
      await paidByBank(paid, d0, 3_000, "club-keeps");
      expect(await keptByClub(paid)).toBe(0);
    });

    it("MUTATION: a refund of just the $30.00 that the app made, which no card refund records and nobody is asked about, does not stop the close", async () => {
      const { paid, provider, d0, h } = await warnedOnD0();
      const l = provider.app("L", 21, 3_000, "a-key-no-card-refund-has");
      await transactions.recordStripeRefundsAgainstTransaction({ paymentId: paid.paymentId, paymentTransactionId: paid.charge.id, refunds: [l] });
      await paidByBank(paid, d0, 3_000, "club-keeps");
      expect((await planOf(d0.id)).map(({ amountCents, madeRefundId, countedAtClose }) => [amountCents, madeRefundId, countedAtClose])).toEqual([[3_000, undefined, undefined], [5_000, h.id, undefined]]);
      expect(await keptByClub(paid)).toBe(0);
      await fail(paid, provider, [h]);
      await expectSum(paid, provider, { owed: 16_000, over: 3_000, stripe: 11_000, bank: 3_000, listed: 5_000 });
      expect(await raisedOwes(paid)).toEqual([["H", [5_000, "D0"]]]);
    });

    it("MUTATION: $50.00 the club keeps with no warning stays waived, whatever refund fails later", async () => {
      const { paid, provider } = await paidByCard();
      const d1 = await owes(paid, "D1", 0, [8_000]);
      await run(d1);
      const d0 = await owes(paid, "D0", 1, [8_000]);
      clock(10);
      expect(await warnedOf(d0)).toBe(0);
      await paidByBank(paid, d0, 3_000, "club-keeps");
      const h = await madeByHand(paid, provider, "H", 12, 5_000);
      await expectSum(paid, provider, { owed: 11_000, over: 5_000, stripe: 13_000, bank: 3_000, listed: 0 });
      await fail(paid, provider, [h]);
      await expectSum(paid, provider, { owed: 11_000, stripe: 8_000, bank: 3_000, listed: 0 });
      expect(await raisedOwes(paid)).toEqual([]);
    });

    it("MUTATION: the payment held only $70.00 of the $80.00, so the bank was asked for no more: the other $10.00 is listed once the hand-made refund fails", async () => {
      const { paid, provider } = await paidByCard(1_000);
      const a = await owes(paid, "A", 0, [50_000]);
      clock(1);
      expect(await run(a)).toBe("succeeded");
      const h = await madeByHand(paid, provider, "H", 2, 4_000);
      const b = await owes(paid, "B", 3, [8_000]);
      clock(10);
      expect(await stillOwed(paid, b.id)).toBe(7_000);
      await paidByBank(paid, b, 7_000);
      await expectSum(paid, provider, { owed: 58_000, over: 3_000, stripe: 54_000, bank: 7_000, listed: 0 });
      await fail(paid, provider, [h]);
      await expectSum(paid, provider, { owed: 58_000, stripe: 50_000, bank: 7_000, listed: 1_000 });
      expect(await raisedOwes(paid)).toEqual([["H", [1_000, "B"]]]);
      // Another declined card refund on the payment is other money, and keeps both its buttons.
      const c = await owes(paid, "C", 3, [500]);
      await db.paymentRecoveryOperation.update({ where: { id: c.id }, data: { attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, nextRetryAt: null, lastError: "Your card was declined." } });
      const listed = (await anotherWay.listDeadCardRefunds()).find((row) => row.operationId === c.id)!;
      expect([listed.tryCardAgainRefusal, listed.paidAnotherWayRefusal]).toEqual([null, null]);
    });

    it("MUTATION: a card refund that re-sends a failed one, covered by a hand-made refund and closed with Nothing left owed, which leaves no mark", async () => {
      const actions = await import("@/lib/card-refund-dead-row-actions");
      const { paid, provider } = await paidByCard();
      const d = await owes(paid, "D", 0, [8_000]);
      await db.paymentRecoveryOperation.update({ where: { id: d.id }, data: { allocationPlan: [{ paymentTransactionId: paid.charge.id, amountCents: 8_000, failedRefundIds: ["re_old"], stripeKeySuffix: "refused1" }] } });
      await stops(d);
      const h = await madeByHand(paid, provider, "H", 3, 8_000);
      clock(20);
      await actions.closeCardRefundNothingLeftOwed({ operationId: d.id, expectedStripeRefundIds: [h.id], actingMemberId: names.officerId });
      expect((await planOf(d.id)).map(({ madeRefundId }) => madeRefundId)).toEqual([undefined]);
      await fail(paid, provider, [h]);
      await expectSum(paid, provider, { owed: 8_000, stripe: 0, bank: 0, listed: 8_000 });
      expect(await raisedOwes(paid)).toEqual([["H", [8_000, "D"]]]);
    });

    describe("two refunds of $80.00 by hand, one counted on D, closed with Nothing left owed, and one on R, still open", () => {
      const ORDERS = [["H1 first", [["H1"], ["H2"]]], ["H2 first", [["H2"], ["H1"]]], ["together", [["H1", "H2"]]], ["together, the other way round", [["H2", "H1"]]]] as const;
      const SHAPES = [["D re-sends a failed refund", false], ["D keeps no plan", true]] as const;
      it.each(SHAPES.flatMap(([shape, isReplaced]) => ORDERS.map(([order, deliveries]) => [shape, order, isReplaced, deliveries] as const)))("MUTATION: %s, both fail, %s: all $160.00 is listed, and each email says what to pay", async (_shape, _order, isReplaced, deliveries) => {
        const actions = await import("@/lib/card-refund-dead-row-actions");
        const { paid, provider } = await paidByCard(16_000);
        const charge = isReplaced ? paid.other : paid.charge;
        const d = isReplaced ? await replaced(paid, 8_000) : await owes(paid, "D", 0, [8_000]);
        if (!isReplaced) await db.paymentRecoveryOperation.update({ where: { id: d.id }, data: { allocationPlan: [{ paymentTransactionId: charge.id, amountCents: 8_000, failedRefundIds: ["re_old"], stripeKeySuffix: "refused1" }] } });
        const r = await owes(paid, "R", 1, [{ amountCents: 8_000, charge }]);
        for (const row of [d, r]) await stops(row);
        const made = { H1: await madeByHand(paid, provider, "H1", 3, 8_000, charge), H2: await madeByHand(paid, provider, "H2", 5, 8_000, charge) };
        clock(20);
        const { laterStripeRefunds } = (await anotherWay.listDeadCardRefunds()).find((row) => row.operationId === d.id)!;
        await actions.closeCardRefundNothingLeftOwed({ operationId: d.id, expectedStripeRefundIds: laterStripeRefunds.map(({ stripeRefundId }) => stripeRefundId), actingMemberId: names.officerId });
        await expectSum(paid, provider, { owed: 16_000, stripe: 16_000, bank: 0, listed: 0 });
        const alerts = vi.spyOn(recoveryAlert, "alertPaymentRecoveryOfficers").mockResolvedValue(undefined as never);
        for (const [index, delivery] of deliveries.entries()) await fail(paid, provider, delivery.map((name) => made[name]), { charge, minute: 90 + index });
        await expectSum(paid, provider, { owed: 16_000, stripe: 0, bank: 0, listed: 16_000 });

        const ofD = (await raised(paid)).filter(({ owes: [, ...owing] }) => owing.length === 1 && (owing[0] as [number, string])[1] === (isReplaced ? "S" : "D"));
        expect(ofD.map(({ row }) => row.amountCents)).toEqual([8_000]);
        // D's $80.00 is one to pay, in so many words. Only the other refund may be the same money as R's.
        await vi.waitFor(() => expect(alerts.mock.calls.length).toBeGreaterThanOrEqual(2));
        const told = alerts.mock.calls.map(([args]) => args as { operationId: string; amountCents: number; errorMessage: string });
        const toldOfD = told.filter(({ operationId }) => operationId === ofD[0]!.row.id);
        expect(toldOfD.map(({ amountCents, errorMessage }) => [amountCents, errorMessage.includes("If not, pay it by bank transfer"), errorMessage.includes("do not pay for both")])).toEqual([[8_000, true, false]]);
        const mayBeSame = told.filter(({ errorMessage }) => errorMessage.includes("do not pay for both"));
        expect(mayBeSame.map(({ operationId }) => operationId)).toEqual(isReplaced ? [] : [r.id]);
      });
    });

    it("MUTATION: an open card refund owes the failed refund's $40.00 again, and a closed one is $10.00 short: officers are told of both rows", async () => {
      const { paid, provider } = await paidByCard(1_000);
      const big = await owes(paid, "BIG", 0, [47_000]);
      clock(1);
      expect(await run(big)).toBe("succeeded");
      const n = await owes(paid, "N", 1, [4_000]);
      const b = await owes(paid, "B", 2, [8_000]);
      for (const row of [n, b]) await stops(row);
      const h = await madeByHand(paid, provider, "H", 3, 7_000);
      clock(10);
      await answer(paid, n, h, n);
      clock(11);
      expect(await stillOwed(paid, b.id)).toBe(7_000);
      await paidByBank(paid, b, 7_000);
      await expectSum(paid, provider, { owed: 59_000, over: 2_000, stripe: 54_000, bank: 7_000, listed: 0 });
      const alerts = vi.spyOn(recoveryAlert, "alertPaymentRecoveryOfficers").mockResolvedValue(undefined as never);
      await fail(paid, provider, [h]);
      await expectSum(paid, provider, { owed: 59_000, stripe: 47_000, bank: 7_000, listed: 5_000 });
      expect(await raisedOwes(paid)).toEqual([["H", [1_000, "B"]]]);
      const own = await raisedFor(h);
      await vi.waitFor(() => expect(alerts.mock.calls.map(([args]) => (args as { operationId?: string }).operationId).sort()).toEqual([n.id, own.id].sort()));
      // Of its own row, they are told what it is for and how to settle it.
      const toldOfOwn = alerts.mock.calls.map(([args]) => args as { operationId?: string; amountCents: number; errorMessage: string }).find(({ operationId }) => operationId === own.id)!;
      expect([toldOfOwn.amountCents, toldOfOwn.errorMessage]).toEqual([1_000, expect.stringContaining("A card refund on this booking was closed without that amount")]);
    });

    it("MUTATION: a goodwill refund fails, and what a refund named for another closed card refund has over still pays the one that is short: nothing is listed", async () => {
      const { paid, provider } = await paidByCard();
      const d0 = await owes(paid, "D0", 0, [5_000]);
      const d2 = await owes(paid, "D2", 1, [3_000, 3_000]);
      const k = await owes(paid, "K", 2, [1_000]);
      for (const row of [d0, d2, k]) await stops(row);
      const x = await madeByHand(paid, provider, "X", 3, 3_000);
      clock(10);
      await paidByBank(paid, d0, 5_000);
      clock(11);
      await paidByBank(paid, d2, 3_000);
      clock(12);
      await answer(paid, k, x, d0);
      clock(13);
      await paidByBank(paid, k, 1_000);
      await expectSum(paid, provider, { owed: 12_000, stripe: 3_000, bank: 9_000, listed: 0 });
      const g = await madeByHand(paid, provider, "G", 20, 4_000);
      await fail(paid, provider, [g]);
      await expectSum(paid, provider, { owed: 12_000, stripe: 3_000, bank: 9_000, listed: 0 });
      expect(await raisedOwes(paid)).toEqual([]);
      await fail(paid, provider, [x], { minute: 95 });
      await expectSum(paid, provider, { owed: 12_000, stripe: 0, bank: 9_000, listed: 3_000 });
      expect(await raisedOwes(paid)).toEqual([["X", [3_000, "D2"]]]);
    });

    it.each([["it paid none of them", false], ["it paid another card refund, which needed none of it", true]] as const)("MUTATION: closed with Nothing left owed on a refund an officer then said was for something else (%s): its failure is listed all the same", async (_what, isNamed) => {
      const actions = await import("@/lib/card-refund-dead-row-actions");
      const { paid, provider } = await paidByCard();
      const a = await owes(paid, "A", 0, [6_000]);
      clock(1);
      expect(await run(a)).toBe("succeeded");
      const d = await owes(paid, "D", 2, [8_000]);
      await db.paymentRecoveryOperation.update({ where: { id: d.id }, data: { allocationPlan: [{ paymentTransactionId: paid.charge.id, amountCents: 8_000, failedRefundIds: ["re_old"], stripeKeySuffix: "refused1" }] } });
      const k = await owes(paid, "K", 2, [1_000]);
      for (const row of [d, k]) await stops(row);
      const h = await madeByHand(paid, provider, "H", 3, 8_000);
      clock(10);
      await actions.closeCardRefundNothingLeftOwed({ operationId: d.id, expectedStripeRefundIds: [h.id], actingMemberId: names.officerId });
      clock(12);
      await answer(paid, k, h, isNamed ? a : null);
      await expectSum(paid, provider, { owed: 15_000, stripe: 14_000, bank: 0, listed: 1_000 });
      await fail(paid, provider, [h]);
      await expectSum(paid, provider, { owed: 15_000, stripe: 6_000, bank: 0, listed: 9_000 });
      expect(await raisedOwes(paid)).toEqual([["H", [8_000, "D"]]]);
    });

    it("MUTATION: two fail together, one a close counted and one nobody did: the debt is on the first one's row, whichever id comes first", async () => {
      const { paid, provider } = await paidByCard();
      const f = await owes(paid, "F", 0, [3_000, 2_000]);
      await stops(f);
      const r = await madeByHand(paid, provider, "R", 2, 3_000);
      const g = await madeByHand(paid, provider, "G", 4, 3_000);
      clock(10);
      await paidByBank(paid, f, 2_000);
      await fail(paid, provider, [g, r]);
      await expectSum(paid, provider, { owed: 5_000, stripe: 0, bank: 2_000, listed: 3_000 });
      expect(await raisedOwes(paid)).toEqual([["R", [3_000, "F"]]]);
    });

    it.each([["H2 first", [["H2"], ["H0"]]], ["H0 first", [["H0"], ["H2"]]], ["both in one delivery", [["H0", "H2"]]], ["both in one delivery, the other way round", [["H2", "H0"]]]] as const)("MUTATION: a close counted H0 in place of H2, and each was recorded for a third card refund: both failures are listed once (%s)", async (_order, deliveries) => {
      const { paid, provider } = await paidByCard();
      const d0 = await owes(paid, "D0", 0, [8_000]);
      const d2 = await owes(paid, "D2", 1, [3_000, 3_000]);
      for (const debt of [d0, d2]) await stops(debt);
      const made = { H0: await madeByHand(paid, provider, "H0", 2, 3_000), H2: await madeByHand(paid, provider, "H2", 4, 3_000) };
      clock(10);
      await answer(paid, d0, made.H2, d0);
      clock(12);
      await paidByBank(paid, d2, 3_000);
      clock(13);
      await paidByBank(paid, d0, 5_000);
      // Something still open is what an officer answers from.
      const k = await owes(paid, "K", 2, [1_000]);
      await stops(k);
      clock(40);
      await answer(paid, k, made.H0, d0);
      await expectSum(paid, provider, { owed: 15_000, stripe: 6_000, bank: 8_000, listed: 1_000 });
      let minute = 50;
      let gone = 0;
      for (const delivery of deliveries) {
        await fail(paid, provider, delivery.map((name) => made[name]), { minute: minute++ });
        gone += 3_000 * delivery.length;
        await expectSum(paid, provider, { owed: 15_000, stripe: 6_000 - gone, bank: 8_000, listed: 1_000 + gone });
      }
      expect(await raisedCents(paid)).toEqual([["H0", 3_000], ["H2", 3_000]]);
    });

    it.each([
      ["one refund", [8_000], false], ["two refunds", [5_000, 3_000], false],
      ["one refund an officer said repaid none of them", [8_000], true], ["two refunds an officer said repaid none of them", [5_000, 3_000], true],
    ] as const)("MUTATION: a replaced payment's refund, refunded by hand and closed with Nothing left owed: %s", async (_how, parts, isAnswered) => {
      const actions = await import("@/lib/card-refund-dead-row-actions");
      const { paid, provider } = await paidByCard(8_000);
      const s = await replaced(paid, 8_000);
      const refunds: Stripe.Refund[] = [];
      for (const [index, cents] of parts.entries()) refunds.push(await madeByHand(paid, provider, `X${index}`, 3 + index * 2, cents, paid.other));
      await stops(s);
      clock(20);
      const { laterStripeRefunds } = (await anotherWay.listDeadCardRefunds()).find((row) => row.operationId === s.id)!;
      await actions.closeCardRefundNothingLeftOwed({ operationId: s.id, expectedStripeRefundIds: laterStripeRefunds.map(({ stripeRefundId }) => stripeRefundId), actingMemberId: names.officerId });
      const d = await owes(paid, "D", 2, [1_000]);
      await db.paymentRecoveryOperation.update({ where: { id: d.id }, data: { attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, lastError: refundsToCheckSentence(refunds.map(({ id }) => id)) } });
      clock(30);
      if (isAnswered) for (const refund of refunds) await answer(paid, d, refund, null);
      const byApp = isAnswered ? 1_000 : 0;
      await expectSum(paid, provider, { owed: 9_000, stripe: 8_000 + byApp, bank: 0, listed: 1_000 - byApp });
      let gone = 0;
      for (const [index, refund] of refunds.entries()) {
        await fail(paid, provider, [refund], { charge: paid.other, minute: 90 + index });
        gone += refund.amount;
        await expectSum(paid, provider, { owed: 9_000, stripe: 8_000 + byApp - gone, bank: 0, listed: 1_000 - byApp + gone });
      }
      expect(await raisedOwes(paid)).toEqual(refunds.map((refund, index) => [`X${index}`, [refund.amount, "S"]]));
    });

    it("MUTATION: a refund saved while its match failed, and counted by a bank close since, is not matched to an equal card refund: it is asked about", async () => {
      const { paid, provider } = await paidByCard();
      const e = await owes(paid, "E", 0, [3_000]);
      const d = await owes(paid, "D", 1, [3_000, 5_000]);
      await db.paymentRecoveryOperation.update({ where: { id: e.id }, data: { status: "PROCESSING", processingStartedAt: dateAt(1) } });
      const x = provider.dashboard("X", 2, 3_000);
      clock(3);
      await transactions.recordStripeRefundsAgainstTransaction({ paymentId: paid.paymentId, paymentTransactionId: paid.charge.id, refunds: [x] });
      clock(10);
      await paidByBank(paid, d, 5_000);
      await db.paymentRecoveryOperation.update({ where: { id: e.id }, data: { status: "FAILED", attempts: 1, processingStartedAt: null } });
      clock(12);
      await webhook(paid, [x]);
      expect(await db.cardRefundDashboardAnswer.findMany({ where: { paymentId: paid.paymentId }, select: { stripeRefundId: true, answered: true } })).toEqual([{ stripeRefundId: x.id, answered: false }]);
      expect(await run(e)).toBe("failed");
      await expectSum(paid, provider, { owed: 11_000, stripe: 3_000, bank: 5_000, listed: 3_000 });
    });

    it("MUTATION: a refund a close counted on A cannot be recorded for C, closed in part with its rest still owed; recorded for A, nothing is lost", async () => {
      const { paid, provider } = await paidByCard();
      const c = await owes(paid, "C", 0, [5_000, 3_000]);
      const a = await owes(paid, "A", 1, [5_000, 3_000]);
      for (const row of [a, c]) await stops(row);
      // It fits a part of each, so the app asks. Until then its amount counts on A, the newer.
      const x = await madeByHand(paid, provider, "X", 3, 5_000);
      clock(10);
      await paidByBank(paid, a, 3_000);
      clock(11);
      await paidByBank(paid, c, 3_000);
      await expectSum(paid, provider, { owed: 16_000, stripe: 5_000, bank: 6_000, listed: 5_000 });
      const rest = await db.paymentRecoveryOperation.findFirstOrThrow({ where: { paymentId: paid.paymentId, status: { not: "SUCCEEDED" } } });
      clock(12);
      await expect(answer(paid, rest, x, c)).rejects.toThrow("already paid another card refund on this payment");
      await expectSum(paid, provider, { owed: 16_000, stripe: 5_000, bank: 6_000, listed: 5_000 });
      await answer(paid, rest, x, a);
      await paidByBank(paid, rest, 5_000);
      await expectSum(paid, provider, { owed: 16_000, stripe: 5_000, bank: 11_000, listed: 0 });
      await fail(paid, provider, [x]);
      await expectSum(paid, provider, { owed: 16_000, stripe: 0, bank: 11_000, listed: 5_000 });
    });

    it("MUTATION: an earlier release closed it, and the refund left is then named for another card refund: what the failed one had paid is listed when it fails", async () => {
      const { paid, provider } = await paidByCard();
      const d1 = await owes(paid, "D1", 0, [3_000, 5_000]);
      const d3 = await owes(paid, "D3", 1, [3_000]);
      const d4 = await owes(paid, "D4", 2, [8_000]);
      const q = await madeByHand(paid, provider, "Q", 3, 3_000);
      const r = await madeByHand(paid, provider, "R", 5, 3_000);
      for (const { id } of [d3, d4]) await db.paymentRecoveryOperation.update({ where: { id }, data: { attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, lastError: refundsToCheckSentence([q.id, r.id]) } });
      clock(10);
      await paidByBank(paid, d1, 5_000);
      await asEarlierRelease(d1);
      await expectSum(paid, provider, { owed: 19_000, stripe: 6_000, bank: 5_000, listed: 8_000 });
      await fail(paid, provider, [q], { minute: 20 });
      await expectSum(paid, provider, { owed: 19_000, stripe: 3_000, bank: 5_000, listed: 11_000 });
      clock(30);
      await answer(paid, d4, r, d4);
      // R no longer reads as D3's, so the app sends D3's own $30.00.
      await expectSum(paid, provider, { owed: 19_000, stripe: 6_000, bank: 5_000, listed: 8_000 });
      expect(await raisedOwes(paid)).toEqual([["Q", [3_000, "D1"]]]);
      await fail(paid, provider, [r], { minute: 40 });
      await expectSum(paid, provider, { owed: 19_000, stripe: 3_000, bank: 5_000, listed: 11_000 });
    });

    const IN_EVERY_ORDER = [["the first, then the second", [[0], [1]]], ["the second, then the first", [[1], [0]]], ["both in one delivery", [[0, 1]]], ["both in one delivery, the other way round", [[1, 0]]]] as const;

    /** K owes $40.00 and B $40.00 twice. The bank pays $40.00 of B and its close counts X, $40.00 by hand. An officer then says that X paid none of them. */
    async function countedOnBThenSaidToBeGoodwill() {
      const { paid, provider } = await paidByCard();
      const k = await owes(paid, "K", 0, [4_000]);
      const b = await owes(paid, "B", 1, [4_000, 4_000]);
      for (const row of [k, b]) await stops(row);
      const x = await madeByHand(paid, provider, "X", 3, 4_000);
      clock(10);
      await paidByBank(paid, b, 4_000);
      expect((await planOf(b.id)).map(({ countedAtClose }) => countedAtClose)).toEqual([x.id, undefined]);
      return { paid, provider, k, b, x };
    }

    it.each([3_000, 4_000, 6_000].flatMap((cents) => IN_EVERY_ORDER.map(([order, deliveries]) => [cents, order, deliveries] as const)))("MUTATION: an officer said X paid none of them, and a goodwill refund of %i cents fails too (%s): only X, which a bank close counted, is owed again", async (cents, _order, deliveries) => {
      const { paid, provider, k, x } = await countedOnBThenSaidToBeGoodwill();
      clock(12);
      await answer(paid, k, x, null);
      clock(13);
      await paidByBank(paid, k, 4_000);
      await expectSum(paid, provider, { owed: 12_000, stripe: 4_000, bank: 8_000, listed: 0 });
      const made = [await madeByHand(paid, provider, "G", 20, cents), x] as const;
      const standing = new Set<Stripe.Refund>(made);
      for (const [index, delivery] of deliveries.entries()) {
        await fail(paid, provider, delivery.map((each) => made[each]), { minute: 90 + index });
        for (const each of delivery) standing.delete(made[each]);
        const g = standing.has(made[0]) ? cents : 0;
        await expectSum(paid, provider, { owed: 12_000, over: g, stripe: g + (standing.has(x) ? 4_000 : 0), bank: 8_000, listed: standing.has(x) ? 0 : 4_000 });
      }
      expect(await raisedOwes(paid)).toEqual([["X", [4_000, "B"]]]);
    });

    it.each(IN_EVERY_ORDER)("MUTATION: and N, closed with Nothing left owed on Y, is owed again when Y fails, never B in its place (%s)", async (_order, deliveries) => {
      const actions = await import("@/lib/card-refund-dead-row-actions");
      const { paid, provider, k, x } = await countedOnBThenSaidToBeGoodwill();
      clock(12);
      await answer(paid, k, x, null);
      const n = await owes(paid, "N", 14, [3_000]);
      await db.paymentRecoveryOperation.update({ where: { id: n.id }, data: { allocationPlan: [{ paymentTransactionId: paid.charge.id, amountCents: 3_000, failedRefundIds: ["re_old"], stripeKeySuffix: "refused1" }] } });
      await stops(n);
      const y = await madeByHand(paid, provider, "Y", 15, 3_000);
      clock(20);
      await actions.closeCardRefundNothingLeftOwed({ operationId: n.id, expectedStripeRefundIds: [y.id], actingMemberId: names.officerId });
      await expectSum(paid, provider, { owed: 15_000, stripe: 7_000, bank: 4_000, listed: 4_000 });
      const made = [y, x] as const;
      let gone = 0;
      for (const [index, delivery] of deliveries.entries()) {
        await fail(paid, provider, delivery.map((each) => made[each]), { minute: 90 + index });
        for (const each of delivery) gone += made[each].amount;
        await expectSum(paid, provider, { owed: 15_000, stripe: 7_000 - gone, bank: 4_000, listed: 4_000 + gone });
      }
      expect(await raisedOwes(paid)).toEqual([["X", [4_000, "B"]], ["Y", [3_000, "N"]]]);
    });

    const undoOf = async (on: Row, refund: Stripe.Refund) => {
      const { id: answerId } = await db.cardRefundDashboardAnswer.findFirstOrThrow({ where: { stripeRefundId: refund.id, undoneAt: null, answered: true } });
      await officer.undoDashboardRefundAnswer({ operationId: on.id, stripeRefundId: refund.id, answerId, actingMemberId: names.officerId });
    };

    it.each([["the warned refund first", [["H"], ["G"]]], ["a goodwill refund first", [["G"], ["H"]]], ["both in one delivery", [["H", "G"]]]] as const)("MUTATION: what the club kept of V was a whole part, which the warned refund paid: an Undo on U owes U's $80.00 alone, and V's side is refused (then %s fails)", async (_order, deliveries) => {
      const { paid, provider } = await paidByCard();
      const u = await owes(paid, "U", 0, [8_000]);
      const v = await owes(paid, "V", 1, [3_000, 5_000]);
      for (const row of [u, v]) await stops(row);
      const h = await madeByHand(paid, provider, "H", 3, 13_000);
      clock(10);
      await answer(paid, u, h, u);
      clock(12);
      expect(await warnedOf(v)).toBe(5_000);
      await paidByBank(paid, v, 3_000, "club-keeps");
      const planOfV = await planOf(v.id);
      expect(planOfV.map(({ amountCents, madeRefundId }) => [amountCents, madeRefundId])).toEqual([[3_000, undefined], [5_000, h.id]]);
      await expectSum(paid, provider, { owed: 16_000, stripe: 13_000, bank: 3_000, listed: 0 });
      await expect(undoOf(v, h)).rejects.toThrow("An officer has closed the rest of this card refund");
      await undoOf(u, h);
      expect(await planOf(v.id)).toEqual(planOfV);
      await expectSum(paid, provider, { owed: 16_000, over: 8_000, stripe: 13_000, bank: 3_000, listed: 8_000 });
      const open = await db.paymentRecoveryOperation.findFirstOrThrow({ where: { paymentId: paid.paymentId, status: { not: "SUCCEEDED" } } });
      expect([open.amountCents, await warnedOf(open)]).toEqual([8_000, 8_000]);
      // Recorded for V now, it is refused from there all the same.
      await expect(undoOf(v, h)).rejects.toThrow("An officer has closed the rest of this card refund");
      await paidByBank(paid, open, 8_000);
      const made = { H: h, G: await madeByHand(paid, provider, "G", 30, 2_000) };
      for (const [index, delivery] of deliveries.entries()) await fail(paid, provider, delivery.map((name) => made[name]), { minute: 90 + index });
      await expectSum(paid, provider, { owed: 16_000, stripe: 0, bank: 11_000, listed: 5_000 });
      expect(await raisedOwes(paid)).toEqual([["H", [5_000, "V"]]]);
    });

    it("MUTATION: but a match the app made by itself, of a whole part of V, is undone after the bank paid the other part, and that part is owed again", async () => {
      const { paid, provider } = await paidByCard();
      const v = await owes(paid, "V", 1, [3_000, 5_000]);
      const h = await madeByHand(paid, provider, "H", 3, 5_000);
      expect((await planOf(v.id)).map(({ madeRefundId }) => madeRefundId)).toEqual([undefined, h.id]);
      clock(10);
      await paidByBank(paid, v, 3_000);
      await expectSum(paid, provider, { owed: 8_000, stripe: 5_000, bank: 3_000, listed: 0 });
      await undoOf(v, h);
      await expectSum(paid, provider, { owed: 8_000, over: 5_000, stripe: 5_000, bank: 3_000, listed: 5_000 });
    });

    it.each([["closed by that answer", true], ["still stopped", false]].flatMap(([how, hasClosed]) => [["H first", [["H"], ["G"]]], ["a goodwill refund first", [["G"], ["H"]]], ["both in one delivery", [["H", "G"]]]].map(([order, deliveries]) => [how, order, hasClosed, deliveries] as [string, string, boolean, Array<Array<"H" | "G">>])))("MUTATION: another card refund keeps both its buttons beside what is owed again from U, %s, and V, before and after that is paid (%s)", async (_how, _order, hasClosed, deliveries) => {
      const { paid, provider } = await paidByCard();
      const u = await owes(paid, "U", 0, [8_000]);
      const v = await owes(paid, "V", 1, [8_000]);
      const w = await owes(paid, "W", 2, [4_000]);
      for (const row of [u, v, w]) await stops(row);
      await db.paymentRecoveryOperation.update({ where: { id: w.id }, data: { lastError: "Your card was declined." } });
      const h = await madeByHand(paid, provider, "H", 3, 13_000);
      if (hasClosed) await db.paymentRecoveryOperation.update({ where: { id: u.id }, data: { lastError: refundsToCheckSentence([h.id]) } });
      clock(10);
      await answer(paid, u, h, u);
      expect((await rowOf(u.id)).status).toBe(hasClosed ? "SUCCEEDED" : "FAILED");
      clock(12);
      await paidByBank(paid, v, 3_000, "club-keeps");
      const made = { H: h, G: await madeByHand(paid, provider, "G", 30, 2_000) };
      for (const [index, delivery] of deliveries.entries()) await fail(paid, provider, delivery.map((name) => made[name]), { minute: 90 + index });
      await expectSum(paid, provider, { owed: 20_000, stripe: 0, bank: 3_000, listed: 17_000 });
      expect(await raisedOwes(paid)).toEqual([["H", [8_000, "U"], [5_000, "V"]]]);

      const buttonsOf = async ({ id }: Row) => {
        const row = (await anotherWay.listDeadCardRefunds()).find((each) => each.operationId === id)!;
        return [row.tryCardAgainRefusal, row.paidAnotherWayRefusal];
      };
      expect(await buttonsOf(w)).toEqual([null, null]);
      const own = await raisedFor(h);
      expect(await buttonsOf(own)).toEqual([expect.stringContaining("The app raised this refund for a person to settle"), null]);
      clock(95);
      await paidByBank(paid, own, 13_000);
      await expectSum(paid, provider, { owed: 20_000, stripe: 0, bank: 16_000, listed: 4_000 });
      await expect(anotherWay.closeCardRefundPaidAnotherWay({ operationId: own.id, amountCents: 13_000, expectedOwedCents: 13_000, expectedMayHavePaidCents: 0, note: "Bank transfer, ref RACE 1286", actingMemberId: names.officerId, paidBack: "full" })).rejects.toThrow();
      expect(await run(own)).toBe("not-claimed");
      await fail(paid, provider, [h], { minute: 96 });
      await expectSum(paid, provider, { owed: 20_000, stripe: 0, bank: 16_000, listed: 4_000 });
      expect(await buttonsOf(w)).toEqual([null, null]);
      await paidByBank(paid, w, 4_000);
      await expectSum(paid, provider, { owed: 20_000, stripe: 0, bank: 20_000, listed: 0 });
    });

    // Three chains a random run found, each ending short before this rule. The app has paid back most of the payment, as BIG.
    describe("most of the payment has gone back, so a bank payment is asked for less than the card refund owes", () => {
      async function mostlyRefunded(big: number, debts: Record<string, number[]>) {
        const { paid, provider } = await paidByCard(1_000);
        const rows: Record<string, Row> = {};
        for (const [name, parts] of Object.entries(debts)) rows[name] = await owes(paid, name, 0, parts);
        rows.BIG = await owes(paid, "BIG", 0, [big]);
        clock(1);
        expect(await run(rows.BIG)).toBe("succeeded");
        return { paid, provider, rows };
      }

      it("MUTATION: one answered for the card refund, one for none, and $10.00 by bank: each failure lists what it leaves unpaid", async () => {
        const { paid, provider, rows } = await mostlyRefunded(43_000, { D0: [5_000, 3_000], D1: [5_000, 3_000] });
        expect(await run(rows.D0!)).toBe("succeeded");
        await stops(rows.D1!);
        const h0 = await madeByHand(paid, provider, "H0", 2, 8_000);
        const h1 = await madeByHand(paid, provider, "H1", 4, 3_000);
        clock(6);
        await answer(paid, rows.D1!, h0, rows.D1!);
        const matched = await db.cardRefundDashboardAnswer.findFirstOrThrow({ where: { stripeRefundId: h1.id, answered: true, undoneAt: null } });
        clock(7);
        await officer.undoDashboardRefundAnswer({ operationId: matched.paymentRecoveryOperationId!, stripeRefundId: h1.id, answerId: matched.id, actingMemberId: names.officerId });
        clock(8);
        await answer(paid, rows.D1!, h1, null);
        clock(9);
        await paidByBank(paid, rows.D1!, 1_000);
        await fail(paid, provider, [h0], { minute: 10 });
        // All $70.00 the bank did not pay is on the row. The payment holds only $60.00 of it while H1, which was goodwill, stands.
        expect(await raisedCents(paid)).toEqual([["H0", 7_000]]);
        await expectSum(paid, provider, { owed: 59_000, over: 2_000, stripe: 54_000, bank: 1_000, listed: 6_000 });
        await fail(paid, provider, [h1], { minute: 11 });
        await expectSum(paid, provider, { owed: 59_000, stripe: 51_000, bank: 1_000, listed: 7_000 });
      });

      it("MUTATION: $60.00 by bank of an $80.00 card refund, and a refund named for another one fails first", async () => {
        const { paid, provider, rows } = await mostlyRefunded(46_000, { D0: [8_000], D1: [5_000] });
        for (const name of ["D0", "D1"]) await stops(rows[name]!);
        const h0 = await madeByHand(paid, provider, "H0", 2, 5_000);
        const h1 = await madeByHand(paid, provider, "H1", 4, 4_000);
        clock(6);
        await answer(paid, rows.D0!, h1, rows.D1!);
        clock(7);
        await paidByBank(paid, rows.D0!, 6_000);
        await fail(paid, provider, [h1], { minute: 8 });
        await expectSum(paid, provider, { owed: 59_000, stripe: 51_000, bank: 6_000, listed: 2_000 });
        expect(await raisedOwes(paid)).toEqual([["H1", [2_000, "D0"]]]);
        await fail(paid, provider, [h0], { minute: 9 });
        await expectSum(paid, provider, { owed: 59_000, stripe: 46_000, bank: 6_000, listed: 7_000 });
        expect(await raisedOwes(paid)).toEqual([["H1", [2_000, "D0"]]]);
      });

      it("MUTATION: $40.00 by bank of an $80.00 card refund, and a refund named for one the app had paid fails last: nothing is listed twice", async () => {
        const { paid, provider, rows } = await mostlyRefunded(45_000, { D0: [3_000, 5_000], D1: [8_000] });
        for (const name of ["D0", "D1"]) await stops(rows[name]!);
        const h0 = await madeByHand(paid, provider, "H0", 2, 4_000);
        const h1 = await madeByHand(paid, provider, "H1", 4, 8_000);
        clock(6);
        await paidByBank(paid, rows.D0!, 4_000);
        clock(7);
        await answer(paid, rows.D1!, h0, rows.BIG!);
        await fail(paid, provider, [h1], { minute: 8 });
        await expectSum(paid, provider, { owed: 61_000, stripe: 49_000, bank: 4_000, listed: 8_000 });
        await fail(paid, provider, [h0], { minute: 9 });
        await expectSum(paid, provider, { owed: 61_000, stripe: 45_000, bank: 4_000, listed: 12_000 });
      });
    });
  });
});
