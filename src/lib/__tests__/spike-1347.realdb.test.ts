import type { Prisma, PrismaClient } from "@prisma/client";
import type Stripe from "stripe";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_PAYMENT_RECOVERY_ATTEMPTS } from "@/lib/payment-recovery-constants";
import { buildBookingModificationRefundRecoveryIdempotencyKey, buildCardRefundFailedLaterRecoveryKey, buildSupersededPaymentRefundRecoveryIdempotencyKey, cardRefundOperationRefundMetadata, refundSliceStripeIdempotencyKey } from "@/lib/payment-recovery-keys";
import { refundsToCheckSentence } from "@/lib/card-refund-hold-refunds";
import { REFUND_SLICE_KEY_METADATA } from "@/lib/refund-slice-evidence";
import { onOwnKeys } from "@/lib/refund-slice-retry-key";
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
const PREFIX = "race-1347s-";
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

/** The row's next run, through the runner's real claim, preflight, send and finish. */
async function run(debt: Row) {
  await db.paymentRecoveryOperation.update({ where: { id: debt.id }, data: { nextRetryAt: dateAt(0) } });
  return recovery.runPaymentRecoveryOperationNow(debt.id, await clubFormat.getClubFormat());
}
const rowOf = (id: string) => db.paymentRecoveryOperation.findUniqueOrThrow({ where: { id }, select: { status: true, attempts: true, lastError: true, allocationPlan: true } });
const planOf = async (id: string) => (await rowOf(id)).allocationPlan as Array<{ amountCents: number; countedAtClose?: string }>;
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
/** "Paid another way", as an officer closes a card refund that has run out of tries: what the bank did not pay stays owed. */
async function paidByBank(paid: Paid, { id }: Row, amountCents: number, rest: "still-owed" | "club-keeps" = "still-owed") {
  await db.paymentRecoveryOperation.update({ where: { id }, data: { status: "FAILED", attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, nextRetryAt: null, processingStartedAt: null } });
  const expectedOwedCents = await stillOwed(paid, id);
  const expectedMayHavePaidCents = (await anotherWay.listDeadCardRefunds()).find((row) => row.operationId === id)?.refundsMayHavePaidCents ?? 0;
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
    owes: [row.idempotencyKey.split("_").at(-1), ...(row.allocationPlan as Array<{ amountCents: number; madeByOperationId: string | null }>).map((slice) => [slice.amountCents, (slice.madeByOperationId ?? "none").split("-").at(-1)])],
  }));
}
const raisedOwes = async (paid: Paid) => (await raised(paid)).map((each) => each.owes);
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

(RUN ? describe : describe.skip)("a hand-made refund a bank close counted on fails, on PostgreSQL (ALP-1286)", { timeout: 3_000_000 }, () => {
  let found: Date;
  let restoreBudget: () => void = () => {};
  beforeAll(async () => {
    const url = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
    assertSafeRaceDbUrl(url, "ALP-1347 refund failed after a bank close");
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


  const out: string[] = [];
  const say = async (line: string) => { const { appendFileSync } = await import("node:fs"); appendFileSync(process.env.OUT ?? "/tmp/scratch/out.txt", line + "\n"); out.push(line); };
  const listedOf = async (paid: Paid) => figures.refundsOwedOfCashParts(figures.getNetCollectedCashParts(await paymentOf(paid)));
  const undo = async (debt: Row, refund: Stripe.Refund) => {
    const live = await db.cardRefundDashboardAnswer.findFirstOrThrow({ where: { stripeRefundId: refund.id, answered: true, undoneAt: null }, select: { id: true } });
    await officer.undoDashboardRefundAnswer({ operationId: debt.id, stripeRefundId: refund.id, answerId: live.id, actingMemberId: names.officerId });
  };
  const die = (r: Row, lastError = "Request timed out") => db.paymentRecoveryOperation.update({ where: { id: r.id }, data: { status: "FAILED", attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, nextRetryAt: null, processingStartedAt: null, lastError } });
  const holdOn = (r: Row, refunds: Stripe.Refund[]) => die(r, refundsToCheckSentence(refunds.map((x) => x.id)));
  const waits = (r: Row) => db.paymentRecoveryOperation.update({ where: { id: r.id }, data: { status: "FAILED", attempts: 1, nextRetryAt: dateAt(6_000) } });
  const warnedOf = async (id: string) => (await anotherWay.listDeadCardRefunds()).find((row) => row.operationId === id)?.refundsMayHavePaidCents ?? 0;
  async function superseded(paid: Paid, cents: number, minute = 0) {
    const { id, intentId } = paid.other;
    return db.paymentRecoveryOperation.create({ data: { id: `${paid.id}-S`, type: "REFUND_SUPERSEDED_PAYMENT", bookingId: paid.id, paymentId: paid.paymentId, paymentTransactionId: id, paymentIntentId: intentId, amountCents: cents,
      idempotencyKey: buildSupersededPaymentRefundRecoveryIdempotencyKey(id, intentId), status: "FAILED", attempts: 1, nextRetryAt: dateAt(6_000), createdAt: dateAt(minute) } });
  }
  async function show(tag: string, paid: Paid, provider: Provider, owed: number, bank: number, kept = 0) {
    const listed = await listedOf(paid); const sum = provider.out() + bank + listed + kept;
    const rows = await db.paymentRecoveryOperation.findMany({ where: { paymentId: paid.paymentId }, orderBy: { createdAt: "asc" } });
    const p = await paymentOf(paid);
    const lines = [] as string[];
    for (const r of rows) lines.push(`${r.idempotencyKey.startsWith("card_refund_failed_later") ? "RAISED(" + r.idempotencyKey.split("_").at(-1) + ")" : r.id.split("-").at(-1)}:${r.status}/${r.attempts} ${r.amountCents} owes ${r.status === "SUCCEEDED" ? 0 : deadRow.deadCardRefundStillOwed(p, r.id).owedCents} [${((r.allocationPlan ?? []) as any[]).map((s) => s.amountCents + (s.madeRefundId ? " made " + s.madeRefundId.split("_").at(-1) : "") + (s.countedAtClose ? " counted " + s.countedAtClose.split("_").at(-1) : "") + (s.madeByOperationId ? " of " + s.madeByOperationId.split("-").at(-1) : "")).join("; ")}]`);
    await say(`${tag} | owed ${owed} stripe ${provider.out()} bank ${bank} kept ${kept} listed ${listed} => ${sum === owed ? "OK" : sum < owed ? "SHORT " + (owed - sum) : "OVER " + (sum - owed)}\n      ${lines.join("\n      ")}`);
    return sum - owed;
  }
  const tryDo = async (what: string, f: () => Promise<unknown>) => { try { await f(); await say(`   ${what}: done`); return true; } catch (e) { await say(`   ${what}: REFUSED ${(e as Error).message.slice(0, 170)}`); return false; } };
  const finish = async (rows: Row[]) => { clock(400); for (const r of rows) { const now = await rowOf(r.id); if (now.status !== "SUCCEEDED") await say(`   run ${r.id.split("-").at(-1)}: ${await run(r)}`); } };
  const only = process.env.CASE;
  const test = (name: string, f: () => Promise<void>) => { if (!only || new RegExp(only).test(name)) it(name, async () => { await say(`\n### ${name}`); await f(); }); };

  for (const kind of ["this-release", "earlier-release", "no-plan"] as const) for (const then of ["D4", "none"] as const)
  test(`case2 ${kind} ${then}`, async () => {
    const { paid, provider } = await paidByCard(kind === "no-plan" ? 11_000 : CHARGED);
    const charge = kind === "no-plan" ? paid.other : paid.charge;
    const d1 = kind === "no-plan" ? await superseded(paid, 8_000) : await owes(paid, "D1", 0, [3_000, 5_000]);
    const d3 = await owes(paid, "D3", 1, [{ amountCents: 3_000, charge }]);
    const d4 = await owes(paid, "D4", 2, [8_000]);
    const q = await madeByHand(paid, provider, "Q", 3, 3_000, charge); const r = await madeByHand(paid, provider, "R", 5, 3_000, charge);
    for (const d of [d3, d4]) await holdOn(d, [q, r]);
    await die(d1);
    clock(10); await say(`   D1 owes ${await stillOwed(paid, d1.id)}`);
    await paidByBank(paid, d1, 5_000); if (kind === "earlier-release") await asEarlierRelease(d1);
    await show("bank paid D1 50", paid, provider, 19_000, 5_000);
    await fail(paid, provider, [q], { charge, minute: 20 });
    await show("Q failed", paid, provider, 19_000, 5_000);
    clock(30); await tryDo(`answer R=${then}`, () => answer(paid, d4, r, then === "D4" ? d4 : null));
    await finish([d3, d4]); await show("app ran", paid, provider, 19_000, 5_000);
    await fail(paid, provider, [r], { charge, minute: 410 }); await finish([d3, d4]);
    await show("R failed too, app ran", paid, provider, 19_000, 5_000);
  });

  // 2b: a closed plan-less row that took part of a larger hand-made refund, closed by the runner, then that refund named for a larger debt.
  for (const how of ["runner", "bank"] as const) test(`case2b ${how}`, async () => {
    const { paid, provider } = await paidByCard(11_000);
    const s = await superseded(paid, 8_000); const d4 = await owes(paid, "D4", 2, [12_000]);
    const x = await madeByHand(paid, provider, "X", 3, 10_000, paid.other);
    clock(10);
    if (how === "runner") { await waits(s); await say(`   run S: ${await run(s)}`); } else { const o = await stillOwed(paid, s.id); await say(`   S owes ${o}`); if (o > 0) await paidByBank(paid, s, o); }
    await show("S closed", paid, provider, 20_000, 0);
    await holdOn(d4, [x]); clock(30);
    await tryDo("answer X=D4", () => answer(paid, d4, x, d4)); await finish([s, d4]); await show("app ran", paid, provider, 20_000, 0);
  });
  // 2b as normal use reaches it: the charge gives back all of its own, and the refund is exactly its size.
  test(`case2b whole-charge`, async () => {
    const { paid, provider } = await paidByCard(8_000);
    const s = await superseded(paid, 8_000); const d4 = await owes(paid, "D4", 2, [12_000]);
    const x = await madeByHand(paid, provider, "X", 3, 3_000, paid.other); const y = await madeByHand(paid, provider, "Y", 5, 5_000, paid.other);
    clock(10); await waits(s); await say(`   run S: ${await run(s)}`);
    await show("S closed", paid, provider, 20_000, 0); await holdOn(d4, [x, y]); clock(30);
    await tryDo("answer X=D4", () => answer(paid, d4, x, d4)); await tryDo("answer Y=D4", () => answer(paid, d4, y, d4)); await tryDo("answer X=none", () => answer(paid, d4, x, null)); await tryDo("answer Y=none", () => answer(paid, d4, y, null));
    await finish([s, d4]); await show("app ran", paid, provider, 20_000, 0);
    await fail(paid, provider, [x], { charge: paid.other, minute: 410 }); await finish([s, d4]); await show("X failed", paid, provider, 20_000, 0);
  });

  for (const silent of [false, true]) for (const split of [[8_000], [5_000, 3_000]]) test(`nlo ${split} silent-${silent}`, async () => {
    const actions = await import("@/lib/card-refund-dead-row-actions");
    const { paid, provider } = await paidByCard(8_000);
    const s = await superseded(paid, 8_000); const d4 = await owes(paid, "D4", 2, [12_000]);
    const xs: Stripe.Refund[] = []; for (const [i, c] of split.entries()) xs.push(await madeByHand(paid, provider, `X${i}`, 3 + i * 2, c, paid.other));
    await die(s); clock(20); const later = (await anotherWay.listDeadCardRefunds()).find((r) => r.operationId === s.id)!;
    await tryDo("nothing left owed", () => actions.closeCardRefundNothingLeftOwed({ operationId: s.id, expectedStripeRefundIds: later.laterStripeRefunds.map((r) => r.stripeRefundId), actingMemberId: names.officerId }));
    await holdOn(d4, xs); clock(30);
    if (!silent) for (const x of xs) { await tryDo("answer D4", () => answer(paid, d4, x, d4)); await tryDo("answer none", () => answer(paid, d4, x, null)); }
    await finish([d4]); await show("app ran", paid, provider, 20_000, 0);
    await fail(paid, provider, xs, { charge: paid.other, minute: 410 }); await show("all failed", paid, provider, 20_000, 0);
  });

  for (const order of [["H2", "H0"], ["H0", "H2"], ["both"]] as const) test(`case8a ${order}`, async () => {
    const { paid, provider } = await paidByCard();
    const d0 = await owes(paid, "D0", 0, [8_000]); const d2 = await owes(paid, "D2", 1, [3_000, 3_000]); await die(d0); await die(d2);
    const h0 = await madeByHand(paid, provider, "H0", 2, 3_000); const h2 = await madeByHand(paid, provider, "H2", 4, 3_000);
    await say("   answers " + JSON.stringify(await db.cardRefundDashboardAnswer.findMany({ where: { paymentId: paid.paymentId, undoneAt: null }, select: { stripeRefundId: true, answered: true, paymentRecoveryOperationId: true } })));
    clock(10); await tryDo("H2 for D0", () => answer(paid, d0, h2, d0)); await show("H2 said", paid, provider, 14_000, 0);
    let bank = 0; for (const d of [d2, d0]) { clock(12 + bank / 1000); const o = await stillOwed(paid, d.id); await tryDo(`bank ${o}`, () => paidByBank(paid, d, o)); bank += o; }
    const k = await owes(paid, "K", 2, [1_000]); await die(k); 
    await show("closed", paid, provider, 15_000, bank); clock(40); await tryDo("H0 for D0", () => answer(paid, k, h0, d0)); await show("H0 said", paid, provider, 15_000, bank);
    let m = 50; for (const o of order) { await fail(paid, provider, o === "both" ? [h0, h2] : o === "H0" ? [h0] : [h2], { minute: m++ }); await show(`failed ${o}`, paid, provider, 15_000, bank); }
  });
  for (const order of ["XY", "YX", "both"] as const) for (const y of ["paid", "closed"] as const) test(`case8b ${order} Y=${y}`, async () => {
    const { paid, provider } = await paidByCard();
    const g = await owes(paid, "G", 0, [7_000]); await run(g);
    const f = await owes(paid, "F", 1, [3_000, 4_000, 2_000]); const k = await owes(paid, "K", 1, [3_000, 4_000]); await die(f); await die(k);
    const x = await madeByHand(paid, provider, "X", 2, 3_000); const yy = await madeByHand(paid, provider, "Y", 4, 4_000);
    clock(10); const o = await stillOwed(paid, f.id); const o2 = await stillOwed(paid, k.id); await say(`   F owes ${o} K ${o2}`);
    let bank = 0; const counted = o < 9_000 ? f : k; const other = counted === f ? k : f; const c = await stillOwed(paid, counted.id); if (c > 0) { await paidByBank(paid, counted, c); bank += c; }
    await show("closed", paid, provider, 23_000, bank);
    clock(20); await tryDo("X none", () => answer(paid, other, x, null)); await tryDo("Y said", () => answer(paid, other, yy, y === "paid" ? g : counted)); await show("said", paid, provider, 23_000, bank);
    let m = 30; for (const r of order === "both" ? [[x, yy]] : order === "XY" ? [[x], [yy]] : [[yy], [x]]) { await fail(paid, provider, r, { minute: m++ }); } await show("failed", paid, provider, 23_000, bank);
  });

  test(`alp1448-1`, async () => {
    const { paid, provider } = await paidByCard();
    const f = await owes(paid, "F", 0, [7_000, 3_000, 2_000]); const row = await db.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: f.id } }); const plan = row.allocationPlan as any[];
    const ls = [0, 1].map((i) => { const l = provider.app(`L${i}`, 1, plan[i].amountCents, refundSliceStripeIdempotencyKey(row.stripeKeyPrefix!, plan[i])); Object.assign(l.metadata!, cardRefundOperationRefundMetadata(row)); return l; });
    await db.paymentRecoveryOperation.update({ where: { id: f.id }, data: { status: "PROCESSING", processingStartedAt: dateAt(2) } });
    const x = provider.dashboard("X", 2, 3_000); clock(8); await webhook(paid, [x]); await die(f); clock(10); await paidByBank(paid, f, 9_000); await show("closed", paid, provider, 12_000, 9_000);
    clock(20); await transactions.recordStripeRefundsAgainstTransaction({ paymentId: paid.paymentId, paymentTransactionId: paid.charge.id, refunds: provider.kept });
    let m = 30; for (const r of [x, ...ls]) { await fail(paid, provider, [r], { minute: m++ }); await show("failed " + r.id.split("_").at(-1), paid, provider, 12_000, 9_000); }
  });
  // 2c: a refund a closed row counted; then an equal debt is open. Does the app match it by itself?
  for (const order of ["debt-first", "debt-after"] as const) for (const kind of ["this-release", "earlier-release"] as const) test(`case2c ${kind} ${order}`, async () => {
    const { paid, provider } = await paidByCard();
    const d1 = await owes(paid, "D1", 1, [3_000, 5_000]); const e = order === "debt-first" ? await owes(paid, "E", 0, [3_000]) : null;
    if (e) await db.paymentRecoveryOperation.update({ where: { id: e.id }, data: { status: "PROCESSING", processingStartedAt: dateAt(1) } });
    const r = provider.dashboard("R", 2, 3_000); clock(3); await transactions.recordStripeRefundsAgainstTransaction({ paymentId: paid.paymentId, paymentTransactionId: paid.charge.id, refunds: [r] });
    clock(10); await paidByBank(paid, d1, 5_000); if (kind === "earlier-release") await asEarlierRelease(d1);
    const e2 = e ?? await owes(paid, "E", 2, [3_000]); await waits(e2);
    clock(12); await webhook(paid, [r]); await show("webhook again", paid, provider, 11_000, 5_000);
    await say("   answers " + JSON.stringify(await db.cardRefundDashboardAnswer.findMany({ where: { paymentId: paid.paymentId }, select: { answered: true, source: true, paymentRecoveryOperationId: true, sliceIndex: true } })));
    await finish([e2]); await show("app ran", paid, provider, 11_000, 5_000);
  });
  // 4
  for (const waiver of [false, true]) test(`case4 waiver-${waiver}`, async () => {
    const { paid, provider } = await paidByCard();
    const d1 = await owes(paid, "D1", 0, [8_000]); await run(d1);
    const d0 = await owes(paid, "D0", 1, [8_000]); await die(d0);
    if (waiver) { clock(10); await paidByBank(paid, d0, 3_000, "club-keeps"); await show("closed, real waiver", paid, provider, 16_000, 3_000, 5_000); }
    const h0 = await madeByHand(paid, provider, "H0", waiver ? 12 : 3, 5_000);
    const d2 = waiver ? await owes(paid, "D2", 1, [1_000]) : d0; if (waiver) await holdOn(d2, [h0]);
    clock(20); await tryDo("answer H0=D1", () => answer(paid, d2, h0, d1));
    if (!waiver) { await say(`   D0 owes ${await stillOwed(paid, d0.id)} warned ${await warnedOf(d0.id)}`); clock(22); await tryDo("bank 30 keep 50", () => paidByBank(paid, d0, 3_000, "club-keeps")); await say("   words " + (await rowOf(d0.id)).lastError); await show("closed", paid, provider, 16_000, 3_000); }
    await fail(paid, provider, [h0], { minute: 30 }); await show("H0 failed", paid, provider, waiver ? 17_000 : 16_000, 3_000, waiver ? 5_000 : 0);
  });
  // 7
  test(`case7`, async () => {
    const { paid, provider } = await paidByCard(1_000);
    const a = await owes(paid, "A", 0, [50_000]); clock(1); await run(a);
    const h = await madeByHand(paid, provider, "H", 2, 4_000);
    const b = await owes(paid, "B", 3, [8_000]); await die(b);
    clock(10); await say(`   B owes ${await stillOwed(paid, b.id)}`); await show("B open", paid, provider, 58_000, 0);
    await paidByBank(paid, b, await stillOwed(paid, b.id)); await show("B closed", paid, provider, 58_000, 7_000);
    await fail(paid, provider, [h], { minute: 30 }); await show("H failed", paid, provider, 58_000, 7_000);
  });
  // 8: two hand refunds counted at a close, one named elsewhere, one none, both fail.
  const orders = [["X", "Y"], ["Y", "X"], ["XY"], ["YX"]] as const;
  for (const kind of ["this-release", "earlier-release", "no-plan"] as const) for (const order of orders) for (const named of ["paid", "self", "none"] as const) test(`case8 ${kind} ${order.join(",")} Y=${named}`, async () => {
    const { paid, provider } = await paidByCard(kind === "no-plan" ? 9_000 : CHARGED); const charge = kind === "no-plan" ? paid.other : paid.charge;
    const g = await owes(paid, "G", 0, [7_000]); await run(g);
    const f = kind === "no-plan" ? await superseded(paid, 9_000) : await owes(paid, "F", 1, [3_000, 4_000, 2_000]);
    const k = await owes(paid, "K", 1, [6_000]);
    const x = await madeByHand(paid, provider, "X", 2, 3_000, charge); const y = await madeByHand(paid, provider, "Y", 4, 4_000, charge);
    await die(f); await holdOn(k, [x, y]); clock(10); await paidByBank(paid, f, 2_000); if (kind === "earlier-release") await asEarlierRelease(f);
    clock(20); await tryDo("X none", () => answer(paid, k, x, null)); await tryDo("Y", () => answer(paid, k, y, named === "paid" ? g : named === "self" ? f : null));
    await finish([k]);
    let m = 410; for (const o of order) { const set = [...o].map((c) => (c === "X" ? x : y)); clock(m); for (const { id } of set) provider.becomes(id, "failed"); await webhook(paid, set.map((s) => provider.kept.find((each) => each.id === s.id)!), charge); m += 5; }
    await show("both failed", paid, provider, 22_000, 2_000);
  });
  const rng = (seed: number) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const from = Number(process.env.SEED_FROM ?? 1), to = Number(process.env.SEED_TO ?? 0);
  const EARLIER = process.env.EARLIER === "1"; const KEEPS = process.env.KEEPS === "1"; const CAPPED = process.env.CAPPED === "1";
  if (to > 0) it("chains", async () => {
    const { appendFileSync } = await import("node:fs"); const line = (l: string) => appendFileSync(process.env.CHAIN_OUT ?? "/tmp/scratch/chains.txt", l + "\n");
    for (let seed = from; seed <= to; seed += 1) {
      const rand = rng(seed); const pick = <T,>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)]!; const yes = (p = 0.5) => rand() < p;
      const log: string[] = []; const nm = (r: { id: string }) => r.id.split(/[-_]/).at(-1)!;
      const attempt = async (what: string, f: () => Promise<unknown>) => { try { await f(); log.push(what); return true; } catch (e) { const m = (e as Error).message; log.push(`${what} REFUSED(${m.slice(0, 40)})`); return false; } };
      try {
        clock(0); const { paid, provider } = await paidByCard(1_000); const CARD = 61_000;
        const shapes = [[8_000], [8_000], [3_000], [5_000], [3_000, 5_000], [5_000, 3_000], [3_000, 3_000], [3_000, 4_000, 2_000], [7_000, 2_000]];
        const debts: { r: Row; cents: number }[] = []; const n = 2 + Math.floor(rand() * 3);
        for (let i = 0; i < n; i += 1) { const parts = pick(shapes); debts.push({ r: await owes(paid, `D${i}`, i < 3 ? 0 : 1, parts), cents: parts.reduce((a, b) => a + b, 0) }); log.push(`D${i}=${parts}`); }
        if (CAPPED) { const big = CARD - debts.reduce((a, d) => a + d.cents, 0) - pick([0, 1_000, 2_000]); const r = await owes(paid, "BIG", 0, [big > 60_000 ? 60_000 : big]); clock(1); await run(r); debts.push({ r, cents: Math.min(big, 60_000) }); log.push(`BIG=${big}`); }
        if (yes(0.5)) { clock(1); log.push(`app pays D0 ${await run(debts[0]!.r)}`); }
        const open = async () => (await db.paymentRecoveryOperation.findMany({ where: { paymentId: paid.paymentId, status: { not: "SUCCEEDED" } }, orderBy: [{ createdAt: "asc" }, { idempotencyKey: "asc" }] }));
        for (const d of debts) if ((await rowOf(d.r.id)).status !== "SUCCEEDED") await die(d.r);
        let minute = 2; const hs: Stripe.Refund[] = []; let bank = 0, kept = 0; const waiting: string[] = []; const answered = new Set<string>();
        const nH = 2 + Math.floor(rand() * 2);
        const hand = async () => { const h = await madeByHand(paid, provider, `H${hs.length}`, minute, pick([3_000, 3_000, 5_000, 8_000, 4_000])); hs.push(h); waiting.push(h.id); minute += 2; log.push(`${nm(h)}=${h.amount}`); };
        for (let i = 0; i < nH; i += 1) await hand();
        const close = async () => { const rows = (await open()).filter((r) => !r.idempotencyKey.startsWith("card_refund_failed_later")); if (!rows.length) return; const r = pick(rows); clock(minute++); await die(r, r.lastError ?? "Request timed out");
          const o = await stillOwed(paid, r.id); if (o <= 0) return; const w = await warnedOf(r.id); const keep = KEEPS && w > 0 && w < o && yes(0.8);
          if (await attempt(`bank ${nm(r)} ${keep ? o - w : o}${keep ? ` keeps ${w}` : ""}`, () => paidByBank(paid, r, keep ? o - w : o, keep ? "club-keeps" : "still-owed"))) { bank += keep ? o - w : o; if (EARLIER && yes(0.7) && (await rowOf(r.id)).allocationPlan) { await asEarlierRelease(r); log.push("earlier"); } } };
        const say1 = async () => { const unsaid = hs.filter((h) => waiting.includes(h.id) && !answered.has(h.id)); const rows = await open(); if (!unsaid.length || !rows.length) return; const h = pick(unsaid); const on = pick(rows); const d = yes(0.35) ? null : pick(debts).r; clock(minute++);
          const live = await db.cardRefundDashboardAnswer.findFirst({ where: { stripeRefundId: h.id, undoneAt: null, answered: true } });
          if (live) { if (yes(0.3) && live.paymentRecoveryOperationId) await attempt(`undo ${nm(h)}`, () => undo({ id: live.paymentRecoveryOperationId! }, h)); return; }
          if (await attempt(`${nm(h)} for ${d ? nm(d) : "none"}`, () => answer(paid, on, h, d))) answered.add(h.id); };
        const runs = async () => { const rows = (await open()).filter((r) => r.attempts < MAX_PAYMENT_RECOVERY_ATTEMPTS); if (rows.length) { const r = pick(rows); clock(minute++); log.push(`run ${nm(r)} ${await run(r)}`); } };
        const failSome = async () => { const one = pick(waiting); const batch = [one, ...(yes(0.25) ? waiting.filter((w) => w !== one).slice(0, 1) : [])]; for (const id of batch) { waiting.splice(waiting.indexOf(id), 1); provider.becomes(id, "failed"); } clock(minute++); await webhook(paid, provider.kept); log.push(`FAIL ${batch.map((b) => nm({ id: b }))} listed ${await listedOf(paid)}`); };
        const steps = 5 + Math.floor(rand() * 5);
        for (let s = 0; s < steps; s += 1) { const w = rand(); if (w < 0.3) await close(); else if (w < 0.65) await say1(); else if (w < 0.8) await runs(); else if (waiting.length && s > 2) await failSome(); }
        const owed = debts.reduce((a, d) => a + d.cents, 0);
        while (waiting.length) { await failSome(); }
        const cap = CARD; const listed = await listedOf(paid); const sum = provider.out() + bank + listed;
        line(`${seed} ${sum === owed ? "ok" : sum < owed ? `LOST ${owed - sum}` : `TWICE ${sum - owed}`} | ${log.join(" | ")} | owed ${owed} out ${provider.out()} bank ${bank} listed ${listed} ${CAPPED ? cap : ""} | rows ${JSON.stringify(await raisedOwes(paid))}`);
      } catch (error) { line(`${seed} ERROR ${(error as Error).message.slice(0, 200).replaceAll("\n", " ")} | ${log.join(" | ")}`); }
    }
  });
});
