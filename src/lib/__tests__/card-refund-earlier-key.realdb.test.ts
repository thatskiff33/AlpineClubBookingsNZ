import type { PrismaClient } from "@prisma/client";
import type { MockInstance } from "vitest";
import type Stripe from "stripe";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { memberMoneyEventKeys, postMemberMoneyEvent, readBookingRefundCensus } from "@/lib/member-money";
import { buildBookingCancellationRefundMetadata, buildBookingModificationRefundRecoveryIdempotencyKey, cardRefundOperationRefundMetadata, refundSliceStripeIdempotencyKey } from "@/lib/payment-recovery-keys";
import { readMemberMoneyApplicationState } from "@/lib/member-money/internal/application-read";
import { refundFamilyKey } from "@/lib/member-money/internal/application-state";
import { APP_REFUND_HOLD_REASON, refundsToCheckIn } from "@/lib/card-refund-hold-refunds";
import { REFUND_SLICE_KEY_METADATA } from "@/lib/refund-slice-evidence";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { cleanHistories, createHistoryBooking, historyNames, seedHistoryFixtures } from "./support/booking-ledger-history";
import { memberMoneyTestContext, MEMBER_MONEY_TEST_TAX_ANCHOR } from "./support/member-money-fixtures";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { backendPid, untilBlockedBy } from "./support/race-lock-waits";
import { releaseOnDisconnect } from "./support/release-on-disconnect";
import { resetStripeRaceHooks, stripeRaceHooks } from "./support/stripe-race-double";

/**
 * #5535 (INV-PAY-147): a debt whose own refund Stripe made but never answered for, then a dashboard refund answered
 * the debt and failed later. The failure moves the debt to a new Stripe key, so the re-send must look for the refund
 * made under the EARLIER key first, or the member is refunded twice. It only ever HOLDS the row for an officer: that
 * refund counted as money sent back from the day it was recorded, so a cancellation or another row's close may have
 * used it already, and taking it here too would leave the member short with nothing owed. Every case goes through the
 * real runner (`runPaymentRecoveryOperationNow`), recorders and officer's actions; only Stripe is doubled.
 *
 * It reuses the disposable loopback PostgreSQL `concurrency-lock-races.realdb.test.ts` provisions (#1881), which
 * imports this file so CI reaches it. DATABASE_URL must point at it before any import builds the Prisma client.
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
const PREFIX = "race-1085-";
const names = historyNames(PREFIX);
const context = memberMoneyTestContext();
const CHARGED = 10_000;
const OWED = 4_000;
const RAISED_AT = new Date("2026-06-20T00:00:00.000Z");
const LEDGER_MIGRATION = "20260509090000_enrich_payment_refund_ledger";
const CUTOFF_MIGRATION = "20261115010000_card_refund_failed_later_cutoff";
/** After the migrations its writers read finished on this database. */
let refundCreatedSeconds = 0;
let db: PrismaClient;
// Loaded in `beforeAll`, never at the top of the file: the harness imports many suites into one module graph, and a
// module loaded while it is still importing them keeps the doubles registered so far.
let doors: typeof import("@/lib/member-money/doors");
let store: typeof import("@/lib/card-refund-dashboard-answer-store");
let deadRow: typeof import("@/lib/card-refund-dead-row");
let ledgerSync: typeof import("@/lib/booking-ledger-settlement-sync");
let transactions: typeof import("@/lib/payment-transactions");
let recovery: typeof import("@/lib/payment-recovery");
let notes: typeof import("@/lib/recorded-card-refund-notes");
let clubFormat: typeof import("@/lib/club-format-settings");
let actions: typeof import("@/lib/card-refund-dead-row-actions");
let anotherWay: typeof import("@/lib/card-refund-paid-another-way");
let officer: typeof import("@/lib/card-refund-dashboard-answer-officer");
let cancel: typeof import("@/lib/booking-cancel");
let page: typeof import("@/lib/cancel-card-refund-shortfall-status");
let reopen: typeof import("@/lib/manual-refund-task-reopen");
/** One connection of its own, so a case can hold a lock the app's client waits for. */
let holder: PrismaClient;
let sequence = 0;

type Debt = { id: string; paymentId: string; chargeId: string; intentId: string; operationId: string; key: string };

/** A 10,000 card payment, captured. In the journal (R01, R06), or on a booking the journal never held. */
async function paidByCard(journal: boolean, nightCents?: number): Promise<Debt> {
  const id = `${PREFIX}${++sequence}`;
  const paymentId = `${id}-payment`;
  const night = { priceCents: nightCents ?? 0, priceSource: "SOLD" as const };
  await createHistoryBooking(db, names, id, { payment: { amountCents: CHARGED, source: "STRIPE" }, ...(nightCents ? { guests: [[night, night], [night, night]] } : {}) });
  if (journal) {
    const booking = { bookingId: id, lodgeId: names.lodgeId };
    const debtor = { kind: "MEMBER" as const, memberId: names.memberId };
    const obligationKey = memberMoneyEventKeys.bookingCharge(id);
    await db.$transaction((tx) => postMemberMoneyEvent(tx, context, {
      kind: "CHARGE", eventKey: obligationKey, origin: "APP", source: { kind: "BOOKING", id, version: "1" }, reason: "Synthetic R01",
      obligations: [{ key: obligationKey, kind: "CHARGE", debtor, faceCents: CHARGED, evidence: {} }],
      legs: [
        { type: "amount", account: "MEMBER_RECEIVABLE", side: "DEBIT", amountCents: CHARGED, booking, debtor, obligationKey, evidence: {} },
        { type: "revenue", account: "BOOKING_REVENUE", side: "CREDIT", grossCents: CHARGED, booking, chargeIdentity: `booking:${id}:test`, taxAnchorDate: MEMBER_MONEY_TEST_TAX_ANCHOR, evidence: {} },
      ],
    }));
  }
  const intentId = `${id}-capture`;
  const charge = await db.paymentTransaction.create({ data: { paymentId, source: "STRIPE", kind: "PRIMARY", status: "SUCCEEDED", amountCents: CHARGED, stripePaymentIntentId: intentId } });
  await db.payment.update({ where: { id: paymentId }, data: { status: "SUCCEEDED" } });
  if (journal) {
    await db.$transaction((tx) => ledgerSync.syncBookingLedgerSettlements({ paymentId, store: tx }));
    await db.$transaction((tx) => doors.postBookingReceipts(tx, context, { paymentId, decision: { paymentIntentId: intentId, collect: true } }));
  }
  return { id, paymentId, chargeId: charge.id, intentId, operationId: `${id}-op`, key: `booking_cancel_refund_${id}_${charge.id}_${OWED}` };
}

/** A debt of 4,000 on the booking the journal holds: its charge of `chargeCents` cut by it (R02 or R04), and the refund owed (R05). */
async function owedInTheJournal(debt: Debt, scope: "cancellation" | "modification", id: string, eventKey: ReturnType<typeof memberMoneyEventKeys.cancellation>, chargeCents = CHARGED) {
  const booking = { bookingId: debt.id, lodgeId: names.lodgeId };
  const chargeIdentity = `booking:${debt.id}:test`;
  const cut = { type: "revenue" as const, account: "BOOKING_REVENUE" as const, booking, chargeIdentity, evidence: {} };
  await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    await postMemberMoneyEvent(tx, context, {
      kind: "ADJUSTMENT", eventKey, origin: "APP", source: { kind: "BOOKING", id: debt.id, version: id }, reason: "Synthetic cut of the charge",
      legs: [
        { ...cut, side: "DEBIT", grossCents: chargeCents },
        { ...cut, side: "CREDIT", grossCents: chargeCents - OWED, taxAnchorDate: MEMBER_MONEY_TEST_TAX_ANCHOR },
        { type: "amount", account: "MEMBER_RECEIVABLE", side: "CREDIT", amountCents: OWED, booking, debtor: { kind: "MEMBER", memberId: names.memberId }, evidence: {} },
      ],
    });
    await doors.postRefundObligation(tx, context, { bookingId: debt.id, scope, id, amountCents: OWED, origin: "APP", debtorRead: "booking-row", concession: false });
  });
}

/** That payment cancelled owing 4,000 back by card: R04 and R05 where the journal holds it, and the open recovery row. */
async function owedCardRefund(journal: boolean): Promise<Debt> {
  const debt = await paidByCard(journal);
  if (journal) await owedInTheJournal(debt, "cancellation", debt.id, memberMoneyEventKeys.cancellation(debt.id, 0));
  await db.paymentRecoveryOperation.create({ data: { id: debt.operationId, type: "REFUND_BOOKING_MODIFICATION", bookingId: debt.id, paymentId: debt.paymentId, paymentIntentId: debt.intentId, amountCents: OWED,
    allocationPlan: [{ paymentTransactionId: debt.chargeId, amountCents: OWED }], idempotencyKey: `booking_cancel_refund_recovery_${debt.id}`, nextRetryAt: null, createdAt: RAISED_AT } });
  return debt;
}

/**
 * An edit of that booking owing 4,000 back by card, on an open row of its own, raised `at` seconds after the first. On
 * a booking the journal holds, `chargeCents` is its charge before the edit.
 */
async function owedEdit(debt: Debt, edit: string, at = 0, chargeCents?: number) {
  if (chargeCents !== undefined) await owedInTheJournal(debt, "modification", `${debt.id}-${edit}`, memberMoneyEventKeys.modification(`${debt.id}-${edit}`), chargeCents);
  const row = { id: `${debt.id}-${edit}`, type: "REFUND_BOOKING_MODIFICATION" as const, bookingId: debt.id, idempotencyKey: buildBookingModificationRefundRecoveryIdempotencyKey(`${debt.id}-${edit}`), stripeKeyPrefix: `modify_dates_refund_${debt.id}-${edit}` };
  const slice = { paymentTransactionId: debt.chargeId, amountCents: OWED };
  await db.paymentRecoveryOperation.create({ data: { ...row, paymentId: debt.paymentId, paymentIntentId: debt.intentId, amountCents: OWED, allocationPlan: [slice], nextRetryAt: null, createdAt: new Date(RAISED_AT.getTime() + at * 1000) } });
  return { id: row.id, key: refundSliceStripeIdempotencyKey(row.stripeKeyPrefix, slice), metadata: cardRefundOperationRefundMetadata(row) };
}

/** A refund on the debt's charge, as Stripe lists it. */
const listed = (debt: Debt, id: string, overrides: Partial<Stripe.Refund> = {}) =>
  ({ id: `re_${debt.id}_${id}`, object: "refund", amount: OWED, currency: "nzd", status: "succeeded", created: refundCreatedSeconds, payment_intent: debt.intentId, metadata: {}, ...overrides }) as Stripe.Refund;
/** One the app made under this slice key, with the metadata Stripe keeps for it. */
const appRefund = (debt: Debt, id: string, key: string, overrides: Partial<Stripe.Refund> = {}) =>
  listed(debt, id, { metadata: { ...buildBookingCancellationRefundMetadata(debt.id), [REFUND_SLICE_KEY_METADATA]: key }, ...overrides });

/**
 * Stripe: keeps every refund it makes, answers a repeated key with the first one, and lists what it kept beside
 * `elsewhere`. The first `lostReplies` answers never reach the app.
 */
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

/** The row's next run, through the runner's real claim, preflight, send and finish. */
async function run(operationId: string) {
  await db.paymentRecoveryOperation.update({ where: { id: operationId }, data: { nextRetryAt: RAISED_AT } });
  return recovery.runPaymentRecoveryOperationNow(operationId, await clubFormat.getClubFormat());
}
const rowOf = (id: string) => db.paymentRecoveryOperation.findUniqueOrThrow({ where: { id }, select: { status: true, allocationPlan: true, lastError: true } });
const openRows = (debt: Debt) => db.paymentRecoveryOperation.findMany({ where: { bookingId: debt.id, status: { not: "SUCCEEDED" } }, select: { id: true, idempotencyKey: true, status: true } });
const stillOwed = async (debt: Debt, operationId: string) =>
  deadRow.deadCardRefundStillOwed(await db.payment.findUniqueOrThrow({ where: { id: debt.paymentId }, select: deadRow.DEAD_CARD_REFUND_PAYMENT_SELECT }), operationId).owedCents;
const refundNotes = (debt: Debt) => db.xeroSyncOperation.findMany({ where: { localId: { in: [debt.paymentId, debt.id] }, entityType: "CREDIT_NOTE" } });
const refundedCents = async (debt: Debt) => (await db.payment.findUniqueOrThrow({ where: { id: debt.paymentId }, select: { refundedAmountCents: true } })).refundedAmountCents;

/** The `charge.refunded` webhook for these refunds: the recorder, the dashboard answer and the credit note. */
async function webhook(debt: Debt, refunds: Stripe.Refund[]) {
  const recorded = await transactions.recordStripeRefundsAgainstTransaction({ paymentId: debt.paymentId, paymentTransactionId: debt.chargeId, refunds });
  await store.settleListedDashboardRefunds({ paymentId: debt.paymentId, paymentTransactionId: debt.chargeId, refunds });
  await notes.queueRecordedCardRefundNotes({ payment: recorded.payment!, paymentIntentId: debt.intentId, deltaCents: Math.max(recorded.appliedCents, 0), refunds, newlyCountedRefundIds: recorded.newlyCountedRefundIds });
}

/** Stripe reports these refunds failed: its list says so, and the failures are recorded in one delivery, as their webhook records them. What officers are told. */
async function failsTogether(debt: Debt, provider: ReturnType<typeof stripe>, refundIds: readonly string[]) {
  for (const list of [provider.made, provider.elsewhere]) {
    list.forEach((refund, at) => {
      if (refundIds.includes(refund.id)) list[at] = { ...refund, status: "failed" };
    });
  }
  return (await transactions.recordStripeRefundsAgainstTransaction({ paymentId: debt.paymentId, paymentTransactionId: debt.chargeId, refunds: [...provider.made, ...provider.elsewhere] })).failedLaterDebts;
}
const fails = (debt: Debt, provider: ReturnType<typeof stripe>, refundId: string) => failsTogether(debt, provider, [refundId]);
/** The row a refund's later failure raised. */
const raisedFor = (refundId: string) => db.paymentRecoveryOperation.findUniqueOrThrow({ where: { idempotencyKey: `card_refund_failed_later_${refundId}` } });
/** The row's attempts spent, so Stuck States offers its actions. */
const dead = (id: string) => db.paymentRecoveryOperation.update({ where: { id }, data: { status: "FAILED", attempts: 5, nextRetryAt: null, processingStartedAt: null } });
const nothingLeftOwed = (operationId: string, refunds: Array<{ id: string }>) =>
  actions.closeCardRefundNothingLeftOwed({ operationId, expectedStripeRefundIds: refunds.map(({ id }) => id), actingMemberId: names.officerId });
const paidAnotherWay = (operationId: string) =>
  anotherWay.closeCardRefundPaidAnotherWay({ operationId, amountCents: OWED, paidBack: "full", expectedOwedCents: OWED, note: "Bank transfer, ref RACE 1085", actingMemberId: names.officerId });
/** What the journal still owes on each of these edits' debts: its refund payable, credits less debits. */
async function owedInJournal(debt: Debt, rowIds: string[]) {
  const state = await db.$transaction((tx) => readMemberMoneyApplicationState(tx, debt.id));
  return rowIds.map((id) => {
    const debts = new Set(state.obligations.filter(({ key }) => refundFamilyKey(key) === memberMoneyEventKeys.refundObligation("modification", id)).map((each) => each.id));
    return state.sources.filter((line) => line.account === "REFUND_PAYABLE" && line.obligationId !== null && debts.has(line.obligationId))
      .reduce((cents, line) => cents + (line.side === "CREDIT" ? line.amountCents : -line.amountCents), 0);
  });
}
/**
 * What the journal owes the member on this booking: its refund debts, less what the member owes. A refund it put to no debt
 * is the member's to give back until it fails, so one debt refunded twice reads as less than nothing.
 */
async function journalOwes(debt: Debt) {
  const { sources } = await db.$transaction((tx) => readMemberMoneyApplicationState(tx, debt.id));
  return sources.filter(({ account }) => account === "REFUND_PAYABLE" || account === "MEMBER_RECEIVABLE")
    .reduce((cents, line) => cents + (line.side === "CREDIT" ? line.amountCents : -line.amountCents), 0);
}
/** What officers are told where the money a failed refund was for is still owed on a row the app will not send (#5535). */
const toldOfHeldRow = (operationId: string, stripeRefundId: string) => expect.objectContaining({ outcome: "owed-on-held-row", operationId, stripeRefundId, amountCents: OWED });
const memberFailure = async (debt: Debt) => (await page.readCancelledCardRefund(debt.id)).cardRefundFailedLater ?? [];

/** Held for an officer: a run sends nothing and marks nothing, and the row names the refunds to check where officers read them. */
async function expectHeld(provider: ReturnType<typeof stripe>, operationId: string, refunds: Array<{ id: string }>) {
  const asked = [...provider.asked];
  const before = await rowOf(operationId);
  expect(await run(operationId)).toBe("failed");
  expect(provider.asked).toEqual(asked);
  const ids = refunds.map(({ id }) => id);
  const after = await rowOf(operationId);
  expect(after).toMatchObject({ status: "FAILED", lastError: expect.stringContaining("may already have paid this debt, or may have been counted toward another one") });
  expect(after.allocationPlan).toEqual(before.allocationPlan);
  const row = (await anotherWay.listDeadCardRefunds()).find((each) => each.operationId === operationId);
  expect([...(row?.refundsToCheck ?? [])].sort()).toEqual([...ids].sort());
}

/** Runs `during` after the runner's ledger record and answers, before it reads its slice evidence. */
async function atSliceEvidence(during: () => Promise<void>): Promise<MockInstance> {
  const real = store.settleListedDashboardRefunds;
  return vi.spyOn(store, "settleListedDashboardRefunds").mockImplementationOnce(async (input) => {
    const settled = await real(input);
    await during();
    return settled;
  });
}

/** A promise and the call that settles it. */
function gate<T = void>() {
  let open!: (value: T) => void;
  const opened = new Promise<T>((resolve) => { open = resolve; });
  return { open, opened };
}

/** A row held `FOR UPDATE` on the holder's connection until released. */
async function holdRow(operationId: string) {
  const released = gate();
  const held = gate<number>();
  const done = holder.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "PaymentRecoveryOperation" WHERE "id" = ${operationId} FOR UPDATE`;
    held.open(await backendPid(tx));
    await released.opened;
  }, { timeout: 30_000 });
  // A failure to take the row surfaces here, not as a wait with no end.
  const pid = await Promise.race([held.opened, done.then(() => { throw new Error("the row was never held"); })]);
  return { pid, release: async () => { released.open(); await done; } };
}

/**
 * A debt re-sent twice already, as the failed-later writer leaves it: the cancellation's row closed on a refund that
 * failed (D1), the first re-send row closed on one that failed (D2), and the second re-send row open.
 */
async function resentTwice(debt: Debt) {
  const resent = (failed: string) => `card_refund_failed_later_re_${debt.id}_${failed}`;
  const raise = (n: 1 | 2, madeByOperationId: string, madeRefundId?: string) => db.paymentRecoveryOperation.create({ data: {
    id: `${debt.id}-F${n}`, type: "REFUND_BOOKING_MODIFICATION", bookingId: debt.id, paymentId: debt.paymentId, paymentIntentId: debt.intentId, amountCents: OWED, createdAt: RAISED_AT,
    idempotencyKey: resent(`D${n}`), stripeKeyPrefix: resent(`D${n}`), ...(madeRefundId ? { status: "SUCCEEDED" as const, succeededAt: RAISED_AT } : {}),
    allocationPlan: [{ paymentTransactionId: debt.chargeId, amountCents: OWED, madeByOperationId, ...(madeRefundId ? { madeRefundId } : {}) }] } });
  await db.paymentRecoveryOperation.update({ where: { id: debt.operationId }, data: { status: "SUCCEEDED", succeededAt: RAISED_AT, allocationPlan: [{ paymentTransactionId: debt.chargeId, amountCents: OWED, madeRefundId: `re_${debt.id}_D1` }] } });
  await raise(1, debt.operationId, `re_${debt.id}_D2`);
  await raise(2, `${debt.id}-F1`);
  return { openId: `${debt.id}-F2`, firstResendKey: `${resent("D1")}_${debt.chargeId}_${OWED}` };
}

(RUN ? describe : describe.skip)("a card refund made under an earlier key of the debt, on PostgreSQL (#5535)", { timeout: 60_000 }, () => {
  beforeAll(async () => {
    const url = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
    assertSafeRaceDbUrl(url, "#5535 card refunds made under an earlier key");
    process.env.DATABASE_URL = url;
    ({ prisma: db } = await import("@/lib/prisma"));
    doors = await import("@/lib/member-money/doors");
    store = await import("@/lib/card-refund-dashboard-answer-store");
    deadRow = await import("@/lib/card-refund-dead-row");
    ledgerSync = await import("@/lib/booking-ledger-settlement-sync");
    transactions = await import("@/lib/payment-transactions");
    recovery = await import("@/lib/payment-recovery");
    notes = await import("@/lib/recorded-card-refund-notes");
    clubFormat = await import("@/lib/club-format-settings");
    actions = await import("@/lib/card-refund-dead-row-actions");
    anotherWay = await import("@/lib/card-refund-paid-another-way");
    officer = await import("@/lib/card-refund-dashboard-answer-officer");
    cancel = await import("@/lib/booking-cancel");
    page = await import("@/lib/cancel-card-refund-shortfall-status");
    reopen = await import("@/lib/manual-refund-task-reopen");
    const [{ PrismaClient: SeparateClient }, { createPrismaPgAdapter }] = await Promise.all([import("@prisma/client"), import("@/lib/prisma-adapter")]);
    const separate = new URL(url);
    separate.searchParams.set("connection_limit", "1");
    separate.searchParams.set("application_name", "race-1085-holder");
    holder = releaseOnDisconnect(new SeparateClient<import("@prisma/client").Prisma.PrismaClientOptions>({ adapter: createPrismaPgAdapter(separate.toString()) }));
    const rows = await db.$queryRaw<Array<{ finished_at: Date | null }>>`
      SELECT "finished_at" FROM "_prisma_migrations" WHERE "migration_name" IN (${LEDGER_MIGRATION}, ${CUTOFF_MIGRATION})`;
    if (rows.length !== 2 || rows.some((row) => row.finished_at === null)) {
      throw new Error("The race database lacks the refund ledger migrations: run prisma migrate deploy against it first.");
    }
    refundCreatedSeconds = Math.max(...rows.map((row) => Math.floor(row.finished_at!.getTime() / 1000))) + 3_600;
    await cleanHistories(db, PREFIX);
    await seedHistoryFixtures(db, PREFIX);
  }, 60_000);
  // Every refund here is made before the app's clock, so a row raised for one's failure is raised after them all.
  // The race harness runs many suites on one clock, so each case hands back the instant it found.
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
    await holder?.$disconnect();
    if (!db) return;
    await db.alertCooldown.deleteMany({ where: { key: { contains: PREFIX } } });
    await cleanHistories(db, PREFIX);
  }, 60_000);

  describe.each([["outside", false], ["in", true]] as const)("on a booking %s the journal", (_where, journal) => {
    it.each([
      ["open", "at the re-send"],
      ["open", "before the re-send is raised"],
      ["closed", "at the re-send"],
      ["closed", "before the re-send is raised"],
    ] as const)("holds the app's own refund when the dashboard refund fails on the %s row and it is recorded %s", async (shape, recorded) => {
      const debt = await owedCardRefund(journal);
      const provider = stripe(debt, { lostReplies: 1 });
      // 1. Stripe makes the app's refund; its reply is lost.
      expect(await run(debt.operationId)).toBe("failed");
      expect(provider.made).toHaveLength(1);
      // 2. An officer refunds the same amount in the dashboard, which answers the debt.
      const dashboard = listed(debt, "dashboard", { created: refundCreatedSeconds + 5 });
      provider.elsewhere.push(dashboard);
      await webhook(debt, recorded === "at the re-send" ? [dashboard] : [...provider.made, dashboard]);
      expect((await rowOf(debt.operationId)).allocationPlan).toMatchObject([{ madeRefundId: dashboard.id }]);
      if (shape === "closed") expect(await run(debt.operationId)).toBe("succeeded");
      // 3. That refund fails later, so the debt is owed again, under a new key.
      await fails(debt, provider, dashboard.id);
      const [open, ...others] = await openRows(debt);
      expect(others).toEqual([]);
      expect(open!.id === debt.operationId).toBe(shape === "open");
      // 4. The re-send finds the app's own refund, sends nothing and stops for an officer.
      provider.listRefunds.mockClear();
      await expectHeld(provider, open!.id, provider.made);
      expect(provider.listRefunds).toHaveBeenCalledTimes(1);
      expect(provider.asked).toEqual([debt.key]);
      expect(await refundedCents(debt)).toBe(OWED);
      expect(await refundNotes(debt)).toHaveLength(1);
      // The open row counts the refund as its own, so it can close on it. A row raised for the failure cannot: it
      // still reads as owing, though the member has the money (ALP-1091).
      expect(await stillOwed(debt, open!.id)).toBe(shape === "open" ? 0 : OWED);
      if (shape === "open") {
        await nothingLeftOwed(open!.id, provider.made);
        expect(await openRows(debt)).toEqual([]);
      }
      if (journal && shape === "open") expect((await db.$transaction((tx) => readBookingRefundCensus(tx, debt.paymentId))).map((finding) => finding.kind)).toEqual([]);
    });
  });

  it.each(["the cancellation's", "the first re-send's"])("holds a second re-send row on a refund made under %s key", async (whose) => {
    const debt = await owedCardRefund(false);
    const { openId, firstResendKey } = await resentTwice(debt);
    const own = appRefund(debt, "own", whose === "the cancellation's" ? debt.key : firstResendKey);
    const provider = stripe(debt, { elsewhere: [own] });
    await expectHeld(provider, openId, [own]);
    expect(await refundNotes(debt)).toHaveLength(1);
  });

  it("holds the row when two refunds carry earlier keys of the debt", async () => {
    const debt = await owedCardRefund(false);
    const { openId, firstResendKey } = await resentTwice(debt);
    const both = [appRefund(debt, "ownA", debt.key), appRefund(debt, "ownB", firstResendKey)];
    await expectHeld(stripe(debt, { elsewhere: both }), openId, both);
    // Both went back to the member, so both reach the refund note even though the row is held.
    expect(await refundedCents(debt)).toBe(2 * OWED);
    expect(await refundNotes(debt)).toHaveLength(1);
  });

  it("holds the row when another row is already marked with the refund", async () => {
    const debt = await owedCardRefund(false);
    const { openId } = await resentTwice(debt);
    const own = appRefund(debt, "own", debt.key);
    await db.paymentRecoveryOperation.create({ data: { id: `${debt.id}-X`, type: "REFUND_BOOKING_MODIFICATION", status: "SUCCEEDED", succeededAt: RAISED_AT, createdAt: RAISED_AT, bookingId: debt.id, paymentId: debt.paymentId, paymentIntentId: debt.intentId,
      amountCents: OWED, idempotencyKey: `${debt.id}-X`, stripeKeyPrefix: `${debt.id}-X`, allocationPlan: [{ paymentTransactionId: debt.chargeId, amountCents: OWED, madeRefundId: own.id }] } });
    await expectHeld(stripe(debt, { elsewhere: [own] }), openId, [own]);
  });

  it("sends when the only app refund carries another debt's key", async () => {
    const debt = await owedCardRefund(false);
    const { openId } = await resentTwice(debt);
    const provider = stripe(debt, { elsewhere: [appRefund(debt, "other", `refund_request_other_${debt.chargeId}_${OWED}`)] });
    expect(await run(openId)).toBe("succeeded");
    expect(provider.asked).toEqual([`card_refund_failed_later_re_${debt.id}_D2_${debt.chargeId}_${OWED}`]);
    expect(await rowOf(openId)).toMatchObject({ allocationPlan: [{ madeRefundId: provider.made[0]!.id }] });
  });

  it("holds the app's own refund from before slices carried their key, and sends when it carries another debt's metadata", async () => {
    for (const [mine, metadata] of [[true, undefined], [false, { bookingId: "someone-else", reason: "admin_refund_appeal" }]] as const) {
      const debt = await owedCardRefund(false);
      const { openId } = await resentTwice(debt);
      const unstamped = listed(debt, "unstamped", { metadata: metadata ?? buildBookingCancellationRefundMetadata(debt.id) });
      const provider = stripe(debt, { elsewhere: [unstamped] });
      if (mine) await expectHeld(provider, openId, [unstamped]);
      else expect([await run(openId), provider.made.length]).toEqual(["succeeded", 1]);
    }
  });

  describe("money another debt already used", () => {
    it("keeps the debt owed when a cancellation was sized while both refunds counted", async () => {
      await db.cancellationPolicy.updateMany({ where: { lodgeId: names.lodgeId }, data: { refundPercentage: 100 } });
      // 10,000 paid; an edit brought the booking to 6,000 and owes 4,000 back.
      const debt = await paidByCard(false, 1_500);
      await db.booking.update({ where: { id: debt.id }, data: { status: "PAID" } });
      await db.payment.update({ where: { id: debt.paymentId }, data: { status: "SUCCEEDED" } });
      const edit = await owedEdit(debt, "edit");
      const provider = stripe(debt, { lostReplies: 1 });
      expect(await run(edit.id)).toBe("failed");
      const own = provider.made[0]!;
      const dashboard = listed(debt, "dashboard", { created: refundCreatedSeconds + 5 });
      provider.elsewhere.push(dashboard);
      await webhook(debt, [dashboard]);
      expect(await run(edit.id)).toBe("succeeded");
      await webhook(debt, [own, dashboard]);
      expect(await refundedCents(debt)).toBe(2 * OWED);
      // 100% back: only the 2,000 still held is refunded, so the cancellation has spent both refunds.
      expect((await cancel.cancelBooking(debt.id, names.officerId, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "card")).status).toBe(200);
      expect(await refundedCents(debt)).toBe(CHARGED);
      await fails(debt, provider, dashboard.id);
      const raised = await raisedFor(dashboard.id);
      await expectHeld(provider, raised.id, [own]);
      // The member has 6,000 of 10,000, and the other 4,000 still reads as owed until an officer pays it.
      expect([await refundedCents(debt), await stillOwed(debt, raised.id)]).toEqual([CHARGED - OWED, OWED]);
      await paidAnotherWay(raised.id);
      expect([await refundedCents(debt), await stillOwed(debt, raised.id)]).toEqual([CHARGED, 0]);
    });

    it.each([
      ["closed", "names its refund on the slice"],
      ["closed", "marked nothing, as an older release did"],
      ["open", "names its refund on the slice"],
    ] as const)("keeps the first debt owed when it was %s, and Nothing left owed on the other %s", async (first, marks) => {
      const debt = await paidByCard(false);
      const paid = await owedEdit(debt, "first");
      const other = await owedEdit(debt, "other", 60);
      const provider = stripe(debt, { lostReplies: 1 });
      expect(await run(paid.id)).toBe("failed");
      await dead(paid.id);
      await dead(other.id);
      const own = provider.made[0]!;
      // An officer refunds the same cents in the dashboard and says it paid the first debt.
      const dashboard = listed(debt, "dashboard", { created: refundCreatedSeconds + 5 });
      provider.elsewhere.push(dashboard);
      await webhook(debt, [dashboard]);
      await officer.answerDashboardRefund({ operationId: paid.id, stripeRefundId: dashboard.id, actingMemberId: names.officerId, expectedOwedCents: OWED, paysNone: false });
      if (first === "closed") await nothingLeftOwed(paid.id, [dashboard]);
      // The app's own refund then fills the other debt, which closes on it.
      await webhook(debt, [own, dashboard]);
      expect([await stillOwed(debt, other.id), await refundedCents(debt)]).toEqual([0, 2 * OWED]);
      await dead(other.id);
      await nothingLeftOwed(other.id, [own]);
      expect(await rowOf(other.id)).toMatchObject({ status: "SUCCEEDED", allocationPlan: [{ madeRefundId: own.id }] });
      if (marks !== "names its refund on the slice") {
        await db.paymentRecoveryOperation.update({ where: { id: other.id }, data: { allocationPlan: [{ paymentTransactionId: debt.chargeId, amountCents: OWED }] } });
      }
      await fails(debt, provider, dashboard.id);
      const owed = first === "closed" ? (await raisedFor(dashboard.id)).id : paid.id;
      // An officer had said that refund repaid the closed debt, so its row waits for one and no run sends it by itself (INV-PAY-190).
      if (first === "closed") expect(await run(owed)).toBe("not-claimed");
      else {
        await actions.tryDeadCardRefundAgain({ operationId: owed, expectedOwedCents: OWED, actingMemberId: names.officerId });
        await expectHeld(provider, owed, [own]);
      }
      // 4,000 of the 8,000 has gone back. The rest still reads as owed, once, until an officer pays it.
      expect(await refundedCents(debt)).toBe(OWED);
      expect((await openRows(debt)).map(({ id }) => id)).toEqual([owed]);
      expect(await stillOwed(debt, owed)).toBe(OWED);
      await paidAnotherWay(owed);
      expect([await refundedCents(debt), await openRows(debt)]).toEqual([2 * OWED, []]);
    });
  });

  describe("the refund under the row's present key", () => {
    /** The first debt's refund is made and its reply lost; recorded, it fills the other debt, raised later. Both rows are dead. */
    async function countedTowardTheOther(journal = false) {
      const debt = await paidByCard(journal);
      const first = await owedEdit(debt, "first", 0, journal ? CHARGED : undefined);
      const other = await owedEdit(debt, "other", 60, journal ? CHARGED - OWED : undefined);
      const provider = stripe(debt, { lostReplies: 1 });
      expect(await run(first.id)).toBe("failed");
      await webhook(debt, provider.made);
      await dead(other.id);
      expect([await stillOwed(debt, first.id), await stillOwed(debt, other.id)]).toEqual([OWED, 0]);
      return { debt, first, other, provider, own: provider.made[0]! };
    }

    it("is this row's while the other debt is open, which then owes its own", async () => {
      const { debt, first, other, provider, own } = await countedTowardTheOther();
      expect(await run(first.id)).toBe("succeeded");
      expect(provider.asked).toEqual([first.key]);
      expect((await rowOf(first.id)).allocationPlan).toMatchObject([{ madeRefundId: own.id }]);
      expect(await stillOwed(debt, other.id)).toBe(OWED);
    });

    it.each(["the close marked it", "an older release closed on it"])("holds this row when %s", async (how) => {
      const { debt, first, other, provider, own } = await countedTowardTheOther();
      await nothingLeftOwed(other.id, [own]);
      if (how !== "the close marked it") {
        // Closed at the refund's own record or later, as that release left it.
        await db.paymentRecoveryOperation.update({ where: { id: other.id }, data: { succeededAt: null, allocationPlan: [{ paymentTransactionId: debt.chargeId, amountCents: OWED }] } });
      }
      await expectHeld(provider, first.id, [own]);
      expect(await stillOwed(debt, first.id)).toBe(OWED);
    });

    it("offers no Paid another way on the held row once the refund fails, though the debt is still owed", async () => {
      const { debt, first, other, provider, own } = await countedTowardTheOther();
      await nothingLeftOwed(other.id, [own]);
      await expectHeld(provider, first.id, [own]);
      // The refund the other row closed on fails, so the other debt goes back to the card on a row of its own.
      await fails(debt, provider, own.id);
      expect(await run((await raisedFor(own.id)).id)).toBe("succeeded");
      expect([await refundedCents(debt), await stillOwed(debt, first.id)]).toEqual([OWED, OWED]);
      // The same debt can sit on several rows, so while any failed refund's row is on the payment, sent or not, the
      // bank close stays refused. What the officer does instead is in the row's own words.
      const row = (await anotherWay.listDeadCardRefunds()).find((each) => each.operationId === first.id);
      expect(row?.paidAnotherWayRefusal).toContain("A refund Stripe failed later is on this payment");
      expect(row?.paidAnotherWayRefusal).toContain("waiting will not bring it back. Work out what the member is still short, counting Stripe refunds and bank transfers already paid");
      await expect(paidAnotherWay(first.id)).rejects.toMatchObject({ status: 409, message: row?.paidAnotherWayRefusal });
      expect((await rowOf(first.id)).lastError).toContain("If Stuck States does not offer Paid another way on this row, waiting will not bring it back: work out what the member is still short");
    });

    it("KNOWN LIMIT: in the journal the refund stays on the debt whose key it carries, and the census lists the payment", async () => {
      const { debt, first, other, provider, own } = await countedTowardTheOther(true);
      await nothingLeftOwed(other.id, [own]);
      await expectHeld(provider, first.id, [own]);
      await paidAnotherWay(first.id);
      // Both debts are paid, 4,000 by card and 4,000 by bank, and nothing is listed to pay again.
      expect([await refundedCents(debt), await openRows(debt)]).toEqual([2 * OWED, []]);
      // The journal paid the refund to the first debt, by its key, and the bank close pays that debt again. Moving it
      // would reverse cash already posted, so the census names it for a person and nothing repairs it.
      expect(await owedInJournal(debt, [first.id, other.id])).toEqual([-OWED, OWED]);
      expect(await db.$transaction((tx) => readBookingRefundCensus(tx, debt.paymentId))).toMatchObject([{ kind: "REFUND_PAYABLE_UNBALANCED", cents: OWED, repairable: false }]);
      // #5668: the nightly check raises the same finding, once, as one that needs a person.
      const { censusBookingLedgerProjection } = await import("@/lib/booking-ledger-projection-census-store");
      const { listBookingMoneyCensusFindings } = await import("@/lib/booking-money-census-summary");
      const report = await censusBookingLedgerProjection(db);
      expect(report.integrity.findings.filter((finding) => finding.bookingId === debt.id && finding.kind === "REFUND_PAYABLE_UNBALANCED"))
        .toMatchObject([{ cents: OWED, repairable: false, detail: expect.stringContaining("needs a person") }]);
      expect(listBookingMoneyCensusFindings(report).filter((finding) => finding.bookingId === debt.id && finding.refundDebt))
        .toMatchObject([{ class: "integrity:REFUND_PAYABLE_UNBALANCED", refundDebt: { repairable: false } }]);
    });

    it("FORCED ORDER: an officer's close that commits first is read, and holds this row", async () => {
      const { debt, first, other, provider, own } = await countedTowardTheOther();
      const [reached, go] = [gate(), gate()];
      await atSliceEvidence(async () => { reached.open(); await go.opened; });
      const running = run(first.id);
      await reached.opened;
      // The close holds the Payment row and stops at its claim; the runner's evidence read queues behind it.
      const claim = await holdRow(other.id);
      const closing = nothingLeftOwed(other.id, [own]);
      const [closer] = await untilBlockedBy(db, [claim.pid]);
      go.open();
      await untilBlockedBy(db, [closer!]);
      await claim.release();
      await closing;
      expect(await running).toBe("failed");
      expect(provider.asked).toEqual([first.key]);
      expect(await rowOf(first.id)).toMatchObject({ status: "FAILED", allocationPlan: [{ paymentTransactionId: debt.chargeId, amountCents: OWED }], lastError: expect.stringContaining(own.id) });
      expect((await rowOf(other.id)).allocationPlan).toMatchObject([{ madeRefundId: own.id }]);
      expect([await stillOwed(debt, first.id), await stillOwed(debt, other.id)]).toEqual([OWED, 0]);
    });

    it("FORCED ORDER: a mark that commits first is read, and refuses the officer's close", async () => {
      const { debt, first, other, provider, own } = await countedTowardTheOther();
      const [reached, go] = [gate(), gate()];
      await atSliceEvidence(async () => { reached.open(); await go.opened; });
      const running = run(first.id);
      await reached.opened;
      // The runner holds the Payment row and stops at its mark; the close queues behind it.
      const mark = await holdRow(first.id);
      go.open();
      const [marker] = await untilBlockedBy(db, [mark.pid]);
      const closing = nothingLeftOwed(other.id, [own]).catch((error: unknown) => error);
      await untilBlockedBy(db, [marker!]);
      await mark.release();
      expect(await closing).toMatchObject({ status: 409 });
      expect(await running).toBe("succeeded");
      expect(provider.asked).toEqual([first.key]);
      expect((await rowOf(first.id)).allocationPlan).toMatchObject([{ madeRefundId: own.id }]);
      expect([await stillOwed(debt, first.id), await stillOwed(debt, other.id)]).toEqual([0, OWED]);
    });

    it("FORCED ORDER: a refund that fails after the ledger read is refused while the row runs, and owed once when Stripe reports it again", async () => {
      const { debt, first, provider, own } = await countedTowardTheOther();
      let refused: unknown;
      await atSliceEvidence(async () => { refused = await fails(debt, provider, own.id).catch((error: unknown) => error); });
      expect(await run(first.id)).toBe("succeeded");
      expect(refused).toMatchObject({ name: "FailedLaterRefundHeldError" });
      await fails(debt, provider, own.id);
      expect(provider.asked).toEqual([first.key]);
      expect(await refundedCents(debt)).toBe(0);
      expect([await stillOwed(debt, (await raisedFor(own.id)).id), await stillOwed(debt, `${debt.id}-other`)]).toEqual([OWED, OWED]);
    });

    it("FORCED ORDER: a refund an older release records as failed after the ledger read is not marked, and nothing is sent that run", async () => {
      const { debt, first, provider, own } = await countedTowardTheOther();
      // That release decided nothing over the running row, and refused nothing: only the refund and the totals change.
      await atSliceEvidence(async () => {
        await db.paymentRefund.update({ where: { stripeRefundId: own.id }, data: { status: "failed" } });
        await db.paymentTransaction.update({ where: { id: debt.chargeId }, data: { refundedAmountCents: 0, status: "SUCCEEDED" } });
        await db.payment.update({ where: { id: debt.paymentId }, data: { refundedAmountCents: 0, status: "SUCCEEDED" } });
      });
      expect(await run(first.id)).toBe("failed");
      expect(provider.asked).toEqual([first.key]);
      const row = await rowOf(first.id);
      expect(row.lastError).toContain("failed while its evidence was being read");
      expect(JSON.stringify(row.allocationPlan)).not.toContain("madeRefundId");
      // No money has gone back, and both debts still read as owed: the next run asks again.
      expect(await refundedCents(debt)).toBe(0);
      expect([await stillOwed(debt, first.id), await stillOwed(debt, `${debt.id}-other`)]).toEqual([OWED, OWED]);
    });
  });

  it.each(["earlier", "later"] as const)("FORCED ORDER: two rows of one debt both hold when the one raised %s reads last", async (readsLast) => {
    const debt = await owedCardRefund(false);
    const { openId, firstResendKey } = await resentTwice(debt);
    const laterId = `${debt.id}-F3`;
    await db.paymentRecoveryOperation.create({ data: { id: laterId, type: "REFUND_BOOKING_MODIFICATION", bookingId: debt.id, paymentId: debt.paymentId, paymentIntentId: debt.intentId, amountCents: OWED, createdAt: RAISED_AT,
      idempotencyKey: `card_refund_failed_later_re_${debt.id}_D3`, stripeKeyPrefix: `card_refund_failed_later_re_${debt.id}_D3`, allocationPlan: [{ paymentTransactionId: debt.chargeId, amountCents: OWED, madeByOperationId: `${debt.id}-F1` }] } });
    const own = appRefund(debt, "own", firstResendKey);
    const provider = stripe(debt, { elsewhere: [own] });
    const [last, first] = readsLast === "earlier" ? [openId, laterId] : [laterId, openId];
    // One row runs whole between the other's ledger read and its evidence read.
    await atSliceEvidence(() => expectHeld(provider, first, [own]));
    await expectHeld(provider, last, [own]);
    expect(provider.asked).toEqual([]);
    expect(await refundedCents(debt)).toBe(OWED);
  });

  describe("a refund an officer's close marked that fails later", () => {
    /**
     * The cancellation's row made the app's refund, a dashboard refund answered and closed it, and an edit's row closed
     * on the app's refund ("Nothing left owed").
     */
    async function closedOnTheCancellationsRefund() {
      const debt = await owedCardRefund(false);
      const provider = stripe(debt, { lostReplies: 1 });
      expect(await run(debt.operationId)).toBe("failed");
      const own = provider.made[0]!;
      const dashboard = listed(debt, "dashboard", { created: refundCreatedSeconds + 5 });
      provider.elsewhere.push(dashboard);
      await webhook(debt, [dashboard]);
      expect(await run(debt.operationId)).toBe("succeeded");
      const edit = await owedEdit(debt, "edit", 60);
      await webhook(debt, [own, dashboard]);
      await dead(edit.id);
      await nothingLeftOwed(edit.id, [own]);
      return { debt, provider, own, dashboard, edit };
    }

    it("is owed again for the row that was marked, and the member's page still says the cancellation was refunded", async () => {
      const { debt, provider, own, edit } = await closedOnTheCancellationsRefund();
      await fails(debt, provider, own.id);
      const raised = await raisedFor(own.id);
      // Its metadata names the cancellation, whose own refund arrived.
      expect(raised.allocationPlan).toMatchObject([{ madeByOperationId: edit.id }]);
      expect((await page.readCancelledCardRefund(debt.id)).cardRefundState).toBe("settled");
      expect(await memberFailure(debt)).toEqual([]);
      expect(await run(raised.id)).toBe("succeeded");
      expect(provider.made).toHaveLength(2);
      expect(await refundedCents(debt)).toBe(2 * OWED);
    });

    it("tells the member of the cancellation's failed refund once when both fail", async () => {
      const { debt, provider, own, dashboard } = await closedOnTheCancellationsRefund();
      await fails(debt, provider, dashboard.id);
      expect(await memberFailure(debt)).toMatchObject([{ amountCents: OWED }]);
      await fails(debt, provider, own.id);
      expect((await raisedFor(dashboard.id)).allocationPlan).toMatchObject([{ madeByOperationId: debt.operationId }]);
      expect(await memberFailure(debt)).toMatchObject([{ amountCents: OWED }]);
      expect(await refundedCents(debt)).toBe(0);
    });

    it("is owed again on a row of its own when it was a dashboard refund", async () => {
      const debt = await paidByCard(false);
      const edit = await owedEdit(debt, "edit");
      await dead(edit.id);
      const dashboard = listed(debt, "dashboard");
      const provider = stripe(debt, { elsewhere: [dashboard] });
      // Recorded only: no exact answer names it, so the officer's close does.
      await transactions.recordStripeRefundsAgainstTransaction({ paymentId: debt.paymentId, paymentTransactionId: debt.chargeId, refunds: [dashboard] });
      await nothingLeftOwed(edit.id, [dashboard]);
      await fails(debt, provider, dashboard.id);
      const raised = await raisedFor(dashboard.id);
      expect(raised.allocationPlan).toMatchObject([{ madeByOperationId: edit.id }]);
      expect(await run(raised.id)).toBe("succeeded");
      expect([provider.made.length, await refundedCents(debt)]).toEqual([1, OWED]);
    });
  });

  describe("a debt whose own refund and the dashboard refund that answered it both fail", () => {
    /** The cancellation's row closed on the dashboard refund, which failed; the row raised for that is held on the app's own. */
    async function heldOnItsOwnRefund() {
      const debt = await owedCardRefund(false);
      const provider = stripe(debt, { lostReplies: 1 });
      expect(await run(debt.operationId)).toBe("failed");
      const own = provider.made[0]!;
      const dashboard = listed(debt, "dashboard", { created: refundCreatedSeconds + 5 });
      provider.elsewhere.push(dashboard);
      await webhook(debt, [dashboard]);
      expect(await run(debt.operationId)).toBe("succeeded");
      await fails(debt, provider, dashboard.id);
      const raised = await raisedFor(dashboard.id);
      await expectHeld(provider, raised.id, [own]);
      return { debt, provider, own, raised };
    }

    it("raises the second failure for a person when the first one's row was closed Paid another way", async () => {
      const { debt, provider, own, raised } = await heldOnItsOwnRefund();
      // Stripe has failed the app's refund too, but its webhook has not arrived when the officer pays by bank.
      await paidAnotherWay(raised.id);
      await fails(debt, provider, own.id);
      const second = await raisedFor(own.id);
      expect(second).toMatchObject({ attempts: 5, lastError: expect.stringContaining('one raised for the same debt, was closed "Paid another way"') });
      const asked = [...provider.asked];
      await run(second.id);
      expect(provider.asked).toEqual(asked);
      expect(await refundedCents(debt)).toBe(OWED);
    });

    it("raises no second row when the second failure is recorded before any close, so the bank payment that closes the first settles it", async () => {
      const { debt, provider, own, raised } = await heldOnItsOwnRefund();
      const before = await db.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: raised.id } });
      expect(await fails(debt, provider, own.id)).toEqual([toldOfHeldRow(raised.id, own.id)]);
      expect((await openRows(debt)).map(({ id }) => id)).toEqual([raised.id]);
      expect(await stillOwed(debt, raised.id)).toBe(OWED);
      // The row says so too, names the refund where officers read it, and stays dead with its plan as it was.
      const after = await db.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: raised.id } });
      expect(after).toEqual({ ...before, lastError: after.lastError, updatedAt: after.updatedAt });
      expect(after.lastError).toMatch(new RegExp(`^Stripe refund to check: ${own.id}\\. Stripe has since reported ${own.id} failed`));
      expect((await anotherWay.listDeadCardRefunds()).find((each) => each.operationId === raised.id)?.refundsToCheck).toEqual([own.id]);
      const audit = await db.auditLog.findFirstOrThrow({ where: { action: "booking-payment.card-refund.failed-later-not-resent", entityId: own.id } });
      expect(audit.summary).not.toContain("nothing more is owed");
      expect(audit.summary).toContain(raised.id);
      // Reported again, nobody is told again.
      expect(await fails(debt, provider, own.id)).toEqual([]);
      // The first stays held for a person: it was stopped while the app's own refund still counted.
      expect(await run(raised.id)).toBe("not-claimed");
      await paidAnotherWay(raised.id);
      expect([provider.made.length, await openRows(debt)]).toEqual([1, []]);
    });

    describe("on an edit's own row, never closed, which is held on the app's own refund itself", () => {
      const lastErrorOf = async (id: string) => (await rowOf(id)).lastError;
      const listedRow = async (id: string) => (await anotherWay.listDeadCardRefunds()).find((each) => each.operationId === id);

      /** The dashboard refund marked the row and failed, so its slice moved; its run then stopped on the app's own. */
      async function editHeldOnItsOwnRefund(withAnother: boolean) {
        const debt = await paidByCard(false);
        const provider = stripe(debt);
        if (withAnother) {
          // An equal debt, whose first refund failed and was sent again: a row raised for a failure is on the payment for good.
          const other = await owedEdit(debt, "other");
          expect(await run(other.id)).toBe("succeeded");
          await fails(debt, provider, provider.made[0]!.id);
          expect(await run((await raisedFor(provider.made[0]!.id)).id)).toBe("succeeded");
        }
        const edit = await owedEdit(debt, "edit", 60);
        const send = stripeRaceHooks.refund!;
        stripeRaceHooks.refund = async (args) => { await send(args); stripeRaceHooks.refund = send; throw new Error("socket hang up"); };
        expect(await run(edit.id)).toBe("failed");
        const own = provider.made.at(-1)!;
        const dashboard = listed(debt, "dashboard", { created: refundCreatedSeconds + 500 });
        provider.elsewhere.push(dashboard);
        await webhook(debt, [dashboard]);
        await fails(debt, provider, dashboard.id);
        await expectHeld(provider, edit.id, [own]);
        return { debt, provider, own, edit };
      }

      it.each([[false, "alone"], [true, "beside a debt whose refund failed and was sent again"]] as const)("tells the officers that the app's own has failed, that they may have paid it already, and what to add up (%s %s)", async (...[withAnother]) => {
        const { debt, provider, own, edit } = await editHeldOnItsOwnRefund(withAnother);
        const refusal = (await listedRow(edit.id))?.paidAnotherWayRefusal;
        expect(await fails(debt, provider, own.id)).toEqual([toldOfHeldRow(edit.id, own.id)]);
        expect(await lastErrorOf(edit.id)).toMatch(new RegExp(`^Stripe refund to check: ${own.id}\\. Stripe has since reported ${own.id} failed.*An officer may have paid it already.*Add up what the member has had back`));
        expect(await stillOwed(debt, edit.id)).toBe(OWED);
        // Nothing sends it, so where the row cannot be closed as paid another way nobody is told that the card is asked again.
        const after = (await listedRow(edit.id))?.paidAnotherWayRefusal;
        expect(after).toBe(refusal);
        if (withAnother) expect(after).toContain("waiting will not bring it back");
        const asked = provider.asked.length;
        await run(edit.id);
        expect([provider.asked.length, await fails(debt, provider, own.id)]).toEqual([asked, []]);
      });

      it("names the refund that may have paid it since as one to check, and says so when that one fails too", async () => {
        const { debt, provider, own, edit } = await editHeldOnItsOwnRefund(false);
        const later = listed(debt, "later", { created: refundCreatedSeconds + 600 });
        provider.elsewhere.push(later);
        await webhook(debt, [later]);
        // The later one pays the row now, so nobody has anything to do yet: the row says which refund that is.
        expect(await fails(debt, provider, own.id)).toEqual([]);
        expect(await stillOwed(debt, edit.id)).toBe(0);
        expect(refundsToCheckIn(await lastErrorOf(edit.id))).toEqual([own.id, later.id]);
        expect(await fails(debt, provider, later.id)).toEqual([expect.objectContaining({ operationId: edit.id, stripeRefundId: later.id })]);
        expect(await lastErrorOf(edit.id)).toMatch(new RegExp(`^Stripe refunds to check: ${own.id}, ${later.id}\\. Stripe has since reported ${own.id} and ${later.id} failed`));
        expect(await stillOwed(debt, edit.id)).toBe(OWED);
      });
    });

    it.each([false, true])("of two equal debts held on one dashboard refund, names the one that owes when the newer one's own refund fails (in the journal: %s)", async (journal) => {
      const debt = await paidByCard(journal);
      const older = await owedEdit(debt, "older", 0, journal ? CHARGED : undefined);
      const newer = await owedEdit(debt, "newer", 60, journal ? CHARGED - OWED : undefined);
      const provider = stripe(debt, { lostReplies: 1 });
      expect(await run(newer.id)).toBe("failed");
      const own = provider.made[0]!;
      const dashboard = listed(debt, "dashboard", { created: refundCreatedSeconds + 500 });
      provider.elsewhere.push(dashboard);
      await webhook(debt, [dashboard]);
      for (const { id } of [older, newer]) {
        expect(await run(id)).toBe("failed");
        await dead(id);
      }
      expect(refundsToCheckIn((await rowOf(older.id)).lastError)).toContain(dashboard.id);
      const asked = [...provider.asked];
      const told = await fails(debt, provider, own.id);
      const owes = await Promise.all([older, newer].map(({ id }) => stillOwed(debt, id)));
      expect(owes).toEqual([OWED, 0]);
      expect(told).toEqual([toldOfHeldRow(older.id, own.id)]);
      expect((await rowOf(older.id)).lastError).toMatch(new RegExp(`^Stripe refunds to check: .*${own.id}.*Stripe has since reported ${own.id} failed.*Check each of the others in Stripe`));
      // The dashboard one fails as well: both debts are owed, and both rows say so.
      await fails(debt, provider, dashboard.id);
      for (const { id } of [older, newer]) {
        expect(await stillOwed(debt, id)).toBe(OWED);
        expect((await rowOf(id)).lastError).toMatch(new RegExp(`Stripe has since reported .*${dashboard.id}.* failed`));
      }
      expect(provider.asked).toEqual(asked);
    });

    // The equal debts, oldest first: `x` had its own refund made and its reply lost, `y` had none. A capital is held, with no tries left.
    it.each([
      "yyxx one by one", "YYXX one by one", "XYXY one by one", "yXx in one delivery", "YxyX in one delivery", "xYxY in one delivery", "XYXY in one delivery",
      "XXy dashboard first", "XYX dashboard first", "xYxY two dashboard ones first", "YXXY two dashboard ones, the second first", "YXYX two dashboard ones, each with one of the app's",
    ])("of equal debts and one dashboard refund or two, names once each held row that newly owes as the refunds fail: %s", async (which) => {
      const [layout, when] = [which.split(" ")[0]!, which.slice(which.indexOf(" ") + 1)];
      const debt = await paidByCard(false);
      // Four debts of 40.00 fit in what was paid.
      await db.payment.update({ where: { id: debt.paymentId }, data: { amountCents: 4 * OWED } });
      await db.paymentTransaction.update({ where: { id: debt.chargeId }, data: { amountCents: 4 * OWED } });
      const rows: Array<{ id: string; made: boolean; held: boolean }> = [];
      for (const [at, kind] of [...layout].entries()) rows.push({ id: (await owedEdit(debt, `edit${at}`, at * 20)).id, made: kind.toLowerCase() === "x", held: kind === kind.toUpperCase() });
      const provider = stripe(debt);
      const send = stripeRaceHooks.refund!;
      stripeRaceHooks.refund = async (args) => { await send(args); throw new Error("socket hang up"); };
      for (const { id, made } of rows) if (made) expect(await run(id)).toBe("failed");
      stripeRaceHooks.refund = send;
      const own = provider.made.map(({ id }) => id);
      expect(own).toHaveLength(rows.filter(({ made }) => made).length);
      const byHand = (when.startsWith("two") ? [500, 501] : [500]).map((second) => listed(debt, `dashboard${second}`, { created: refundCreatedSeconds + second }));
      const [first, second] = byHand.map(({ id }) => id);
      const recorded = [...provider.made, ...byHand];
      provider.elsewhere.push(...byHand);
      await webhook(debt, recorded);
      for (const { id, held } of rows) {
        if (!held) continue;
        await dead(id);
        await db.paymentRecoveryOperation.update({ where: { id }, data: { lastError: `Stripe refund to check: ${first}. ${APP_REFUND_HOLD_REASON}` } });
      }
      const owes = () => Promise.all(rows.map(({ id }) => stillOwed(debt, id)));
      const asked = [...provider.asked];
      const oneByOne = own.map((id) => [id]);
      const batches = {
        "in one delivery": [own, [first!]],
        "one by one": [...oneByOne, [first!]],
        "dashboard first": [[first!], ...oneByOne],
        "two dashboard ones first": [[first!], [second!], ...oneByOne],
        "two dashboard ones, the second first": [[second!], ...oneByOne, [first!]],
        "two dashboard ones, each with one of the app's": [[second!, own[0]!], [first!, ...own.slice(1)]],
      }[when]!;
      for (const batch of batches) {
        const before = await owes();
        const told = await failsTogether(debt, provider, batch) as Array<{ operationId: string; outcome: string; amountCents: number }>;
        const after = await owes();
        // No row is named twice, and each owes 40.00. The email about a refund the app did not make is another matter: it
        // says which refund that is, and names the row so that nobody pays for both.
        const named = told.map(({ operationId }) => operationId);
        const forTheRow = told.filter(({ outcome }) => outcome !== "not-resent-may-be-held").map(({ operationId }) => operationId);
        expect(new Set(forTheRow).size).toBe(forTheRow.length);
        for (const each of told) expect(each).toMatchObject({ amountCents: OWED });
        for (const [at, { id, held }] of rows.entries()) {
          const newly = after[at]! > before[at]!;
          // One with tries left sends its own, so it may go unnamed.
          if (newly && held) expect(named).toContain(id);
          if (newly && held) expect((await rowOf(id)).lastError).toMatch(new RegExp(`Stripe has since reported .*(${batch.join("|")}).* failed`));
          // The only one named that does not owe is one the app may still find paid.
          if (after[at] === 0 && named.includes(id)) expect(told.find(({ operationId }) => operationId === id)?.outcome).toMatch(/^re-planned/);
        }
      }
      // Every refund has failed, so every debt is owed, once each, and nothing was sent.
      expect([await owes(), provider.asked]).toEqual([rows.map(() => OWED), asked]);
    });

    it("MUTATION: a held row whose refund fails as the whole 100.00 goes back another way says so, though it then owes nothing", async () => {
      const debt = await paidByCard(false);
      const edit = await owedEdit(debt, "edit");
      const provider = stripe(debt, { lostReplies: 1 });
      expect(await run(edit.id)).toBe("failed");
      await webhook(debt, provider.made);
      const own = provider.made[0]!;
      await dead(edit.id);
      await db.paymentRecoveryOperation.update({ where: { id: edit.id }, data: { lastError: `Stripe refund to check: ${own.id}. ${APP_REFUND_HOLD_REASON}` } });
      // An officer saw it fail in Stripe, and sent the member all they paid from there. Stripe reports both at once.
      provider.elsewhere.push(listed(debt, "all", { amount: CHARGED, created: refundCreatedSeconds + 500 }));
      const asked = [...provider.asked];
      expect(await fails(debt, provider, own.id)).toEqual([expect.objectContaining({ outcome: "re-planned-may-be-paid", operationId: edit.id, stripeRefundId: own.id })]);
      const row = await rowOf(edit.id);
      expect([await stillOwed(debt, edit.id), row.status, provider.asked]).toEqual([0, "FAILED", asked]);
      expect(row.lastError).toMatch(new RegExp(`^Stripe refund to check: ${own.id}\\. Stripe reported refund ${own.id} failed\\. Another refund on this booking may already have paid the member`));
      expect(row.lastError).toContain(APP_REFUND_HOLD_REASON);
      // The report again says nothing more.
      expect(await fails(debt, provider, own.id)).toEqual([]);
      expect(await rowOf(edit.id)).toEqual(row);
    });

    it("does not say the card is asked again for a row held on a dashboard refund that failed, beside a debt whose refund was sent again", async () => {
      const debt = await paidByCard(false);
      const provider = stripe(debt);
      const other = await owedEdit(debt, "other");
      expect(await run(other.id)).toBe("succeeded");
      await fails(debt, provider, provider.made[0]!.id);
      expect(await run((await raisedFor(provider.made[0]!.id)).id)).toBe("succeeded");
      const edit = await owedEdit(debt, "edit", 60);
      const dashboard = listed(debt, "dashboard", { amount: 5_000, created: refundCreatedSeconds + 500 });
      provider.elsewhere.push(dashboard);
      await webhook(debt, [dashboard]);
      expect(await run(edit.id)).toBe("failed");
      expect(refundsToCheckIn((await rowOf(edit.id)).lastError)).toEqual([dashboard.id]);
      await fails(debt, provider, dashboard.id);
      expect((await anotherWay.listDeadCardRefunds()).find((each) => each.operationId === edit.id)?.paidAnotherWayRefusal).toContain("waiting will not bring it back");
    });

    it.each(["40.00 of the 100.00", "50.00 for a debt of 40.00", "25.00 and 15.00 for a debt of 40.00"] as const)("a dashboard refund a row is held on fails, and the one email names that row and what it owes: %s", async (which) => {
      const debt = await paidByCard(false);
      const superseded = which === "40.00 of the 100.00";
      if (superseded) await db.paymentRecoveryOperation.create({ data: { id: debt.operationId, type: "REFUND_SUPERSEDED_PAYMENT", bookingId: debt.id, paymentId: debt.paymentId, paymentTransactionId: debt.chargeId, paymentIntentId: debt.intentId,
        amountCents: CHARGED, idempotencyKey: `payment_recovery_cancel_${debt.chargeId}_${debt.intentId}`, createdAt: RAISED_AT } });
      const rowId = superseded ? debt.operationId : (await owedEdit(debt, "edit")).id;
      const dashboard = (superseded ? [4_000] : which.startsWith("50") ? [5_000] : [2_500, 1_500]).map((amount, at) => listed(debt, `dashboard${at}`, { amount, created: refundCreatedSeconds + 5 + at }));
      const provider = stripe(debt, { elsewhere: dashboard });
      await webhook(debt, dashboard);
      expect(await run(rowId)).toBe("failed");
      const held = refundsToCheckIn((await rowOf(rowId)).lastError);
      expect(held.length).toBeGreaterThan(0);
      const asked = [...provider.asked];
      for (const { id, amount } of dashboard) {
        const told = await fails(debt, provider, id);
        const owes = await stillOwed(debt, rowId);
        expect(told).toEqual([expect.objectContaining({ outcome: "not-resent-may-be-held", operationId: rowId, stripeRefundId: id, amountCents: amount, rowOwesCents: owes })]);
        expect((await rowOf(rowId)).lastError).toMatch(new RegExp(`^Stripe refunds? to check: .*Stripe has since reported .*${id}.* failed`));
      }
      expect(await stillOwed(debt, rowId)).toBe(superseded ? CHARGED : OWED);
      expect(provider.asked).toEqual(asked);
    });

    /** The dashboard refund that answered the debt has failed, and the row raised for it has not run yet. */
    async function raisedForTheDashboardOne() {
      const debt = await owedCardRefund(false);
      const provider = stripe(debt, { lostReplies: 1 });
      expect(await run(debt.operationId)).toBe("failed");
      const own = provider.made[0]!;
      const dashboard = listed(debt, "dashboard", { created: refundCreatedSeconds + 5 });
      provider.elsewhere.push(dashboard);
      await webhook(debt, [own, dashboard]);
      expect(await run(debt.operationId)).toBe("succeeded");
      await fails(debt, provider, dashboard.id);
      return { debt, provider, own, raised: await raisedFor(dashboard.id) };
    }

    it("tells nobody when the first one's row has not run yet: its run finds the app's own failed, and sends the 40.00", async () => {
      const { debt, provider, own, raised } = await raisedForTheDashboardOne();
      expect(await fails(debt, provider, own.id)).toEqual([]);
      expect(await rowOf(raised.id)).toMatchObject({ status: "PENDING", lastError: expect.stringContaining("is asked for again as a new request") });
      expect(await run(raised.id)).toBe("succeeded");
      expect([provider.made.length, await refundedCents(debt), await openRows(debt)]).toEqual([2, OWED, []]);
    });

    it.each(["Stripe's list", "the ledger's evidence"] as const)("FORCED ORDER: the app's own fails as the row's run is past reading %s: the 40.00 is sent once, or the officers are sent to check that refund", async (past) => {
      const { debt, provider, own, raised } = await raisedForTheDashboardOne();
      let recorded: unknown;
      const failNow = async () => { recorded = await fails(debt, provider, own.id).catch((error: unknown) => error); };
      if (past === "the ledger's evidence") await atSliceEvidence(failNow);
      else {
        const list = stripeRaceHooks.listRefunds!;
        stripeRaceHooks.listRefunds = vi.fn(async (...args: Parameters<typeof list>) => {
          stripeRaceHooks.listRefunds = list;
          const before = await list(...args);
          await failNow();
          return before;
        });
      }
      const ran = await run(raised.id);
      expect(recorded).toBeDefined();
      const row = await rowOf(raised.id);
      if (ran === "succeeded") expect([provider.made.length, await refundedCents(debt), await openRows(debt)]).toEqual([2, OWED, []]);
      else {
        // Held on a refund that by now shows failed in Stripe, which is where the email and the row send the officer.
        expect(refundsToCheckIn(row.lastError)).toEqual([own.id]);
        expect(await stillOwed(debt, raised.id)).toBe(OWED);
      }
      // Whether the delivery was recorded or refused, Stripe's next one leaves the money owed once or sent once.
      await fails(debt, provider, own.id);
      expect([await refundedCents(debt) + (await stillOwed(debt, raised.id))]).toEqual([OWED]);
    });
  });

  /**
   * Two debts of 40.00 on one charge: the app's refund of the first lost its reply, a dashboard refund was made for it too, and
   * the app's refund of the second went through. All three then fail, in every order, with and without a runner pass after
   * each, and with the first debt's row closed on either of its two refunds. 80.00 is owed at the end, once: on rows, or sent.
   * No row an officer was told to leave while a refund counted says so still once that refund has failed.
   */
  describe.each([["the dashboard refund", true], ["the app's own", false]] as const)("two equal debts, the first closed on %s, and all three refunds fail", (_what, onTheDashboardOne) => {
    const orders = [["own", "dashboard", "second"], ["own", "second", "dashboard"], ["dashboard", "own", "second"], ["dashboard", "second", "own"], ["second", "own", "dashboard"], ["second", "dashboard", "own"]] as const;
    it.each(orders)("in the order %s, %s, %s", async (...order) => {
      for (let passes = 0; passes < 8; passes += 1) {
        const debt = await paidByCard(false);
        const first = await owedEdit(debt, "first");
        const provider = stripe(debt, { lostReplies: 1 });
        expect(await run(first.id)).toBe("failed");
        const own = provider.made[0]!;
        // The second debt goes before the first is paid twice: after that, the app holds it (`INV-PAY-186`).
        expect(await run((await owedEdit(debt, "second", 60)).id)).toBe("succeeded");
        const dashboard = listed(debt, "dashboard", { created: refundCreatedSeconds + 5 });
        const refundedInTheDashboard = async () => { provider.elsewhere.push(dashboard); await webhook(debt, [dashboard]); };
        if (onTheDashboardOne) await refundedInTheDashboard();
        expect(await run(first.id)).toBe("succeeded");
        await webhook(debt, [own, ...provider.elsewhere]);
        if (!onTheDashboardOne) await refundedInTheDashboard();
        const second = provider.made[1]!;
        await webhook(debt, [own, dashboard, second]);
        const ids = { own: own.id, dashboard: dashboard.id, second: second.id };
        const what = `passes ${passes.toString(2).padStart(3, "0")}`;
        const has = () => [...provider.made, ...provider.elsewhere].reduce((cents, refund) => cents + (refund.status === "failed" ? 0 : refund.amount), 0);
        const told: string[] = [];
        for (const [at, each] of order.entries()) {
          const failed = await fails(debt, provider, ids[each]);
          told.push(...failed.map(({ operationId }) => operationId ?? "none"));
          expect(new Set(failed.map(({ operationId }) => operationId)).size, `one row named twice: ${what}`).toBe(failed.length);
          if (passes & (1 << at)) for (const { id } of await openRows(debt)) await run(id);
        }
        const rows = await db.paymentRecoveryOperation.findMany({ where: { bookingId: debt.id, status: { not: "SUCCEEDED" } } });
        let owed = 0;
        for (const { id, attempts, lastError } of rows) {
          const cents = await stillOwed(debt, id);
          owed += cents;
          if (cents === 0 || attempts < 5) continue;
          expect(told, `${id} is held and nobody was told: ${what}`).toContain(id);
          for (const named of refundsToCheckIn(lastError)) if (Object.values(ids).includes(named)) expect(/Stripe has since reported (.*?) failed,/.exec(lastError!)?.[1], what).toContain(named);
        }
        expect([owed + has(), owed + (await refundedCents(debt))], what).toEqual([2 * OWED, 2 * OWED]);
        for (let round = 0; round < 3; round += 1) for (const { id } of await openRows(debt)) await run(id);
        expect(has(), what).toBeLessThanOrEqual(2 * OWED);
      }
    });
  });

  describe.each([["outside", false], ["in", true]] as const)("one debt refunded twice, on a booking %s the journal", (_where, journal) => {
    describe.each([["with", true], ["without", false]] as const)("the app's own refund %s its slice's key", (_with, keyed) => {
      /** Stripe keeps the app's refund as an older release sent it: with the row's metadata, and no key of the slice. */
      const asSent = (provider: ReturnType<typeof stripe>) => {
        if (keyed) return;
        const metadata = { ...provider.made[0]!.metadata! };
        delete metadata[REFUND_SLICE_KEY_METADATA];
        provider.made[0] = { ...provider.made[0]!, metadata };
      };
      /** What the member has by card: every refund Stripe made that has not failed. */
      const has = (provider: ReturnType<typeof stripe>) => [...provider.made, ...provider.elsewhere].reduce((cents, refund) => cents + (refund.status === "failed" ? 0 : refund.amount), 0);
      /** Every open row run until none sends anything more, as the cron would. */
      async function sendAll(debt: Debt) {
        for (let round = 0; round < 3; round += 1) for (const { id } of await openRows(debt)) await run(id);
      }
      /** On a booking the journal holds, what it owes the member after an outcome: what is due less what they have. */
      const expectJournalOwes = async (debt: Debt, cents: number) => {
        if (journal) expect(await journalOwes(debt)).toBe(cents);
      };
      const owedNow = async (debt: Debt) => (await Promise.all((await openRows(debt)).map(({ id }) => stillOwed(debt, id)))).filter((cents) => cents > 0);

      /** 40.00 is owed. The app's refund is made and its reply lost; a dashboard refund answers the debt, whose row closes on it. */
      async function refundedTwice(recorded: "before" | "after") {
        const debt = await owedCardRefund(journal);
        const provider = stripe(debt, { lostReplies: 1 });
        expect(await run(debt.operationId)).toBe("failed");
        asSent(provider);
        const own = provider.made[0]!;
        const dashboard = listed(debt, "dashboard", { created: refundCreatedSeconds + 5 });
        provider.elsewhere.push(dashboard);
        await webhook(debt, recorded === "before" ? [own, dashboard] : [dashboard]);
        expect(await run(debt.operationId)).toBe("succeeded");
        if (recorded === "after") await webhook(debt, [own, dashboard]);
        expect((await rowOf(debt.operationId)).allocationPlan).toMatchObject([{ madeRefundId: dashboard.id }]);
        expect([await refundedCents(debt), has(provider)]).toEqual([2 * OWED, 2 * OWED]);
        return { debt, provider, own, dashboard };
      }

      it.each(["before", "after"] as const)("owes nothing when only the app's own fails: 40.00 of 40.00 is back (recorded %s the close)", async (recorded) => {
        const { debt, provider, own } = await refundedTwice(recorded);
        await fails(debt, provider, own.id);
        expect(await openRows(debt)).toEqual([]);
        await sendAll(debt);
        expect([provider.made.length, has(provider), await refundedCents(debt)]).toEqual([1, OWED, OWED]);
        await expectJournalOwes(debt, 0);
      });

      it("FORCED ORDER: holds 40.00, and never waits, when the app's own fails while a booking change that has sized its money is not yet committed", async () => {
        const { debt, provider, own } = await refundedTwice("before");
        const [sized, commit] = [gate(), gate()];
        // An edit reads what the payment has left under `lock(1)` alone, and may never take the Payment row.
        const edit = holder.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
          await tx.payment.findUniqueOrThrow({ where: { id: debt.paymentId }, select: { refundedAmountCents: true } });
          await tx.bookingModification.create({ data: { bookingId: debt.id, memberId: names.officerId, modificationType: "GUEST_REMOVE", previousData: {}, newData: {}, priceDiffCents: -CHARGED } });
          sized.open();
          await commit.opened;
        }, { timeout: 30_000 });
        await Promise.race([sized.opened, edit]);
        // Were it to wait, the edit would hold it past the case's own time limit.
        await fails(debt, provider, own.id);
        commit.open();
        await edit;
        expect(await raisedFor(own.id)).toMatchObject({ attempts: 5, lastError: expect.stringContaining("may already have paid the member what it was for") });
        await sendAll(debt);
        expect([provider.made.length, has(provider), await owedNow(debt)]).toEqual([1, OWED, [OWED]]);
      });

      it.each([
        ["an edit", "bookingModification"],
        ["account credit", "memberCredit"],
        ["money handed to a person", "manualRefundTask"],
        ["a refund no row names", "paymentRefund"],
      ] as const)("holds 40.00 when the app's own fails after %s worked out while both counted, and owes nothing after one from before them", async (_what, model) => {
        for (const since of [true, false]) {
          const { debt, provider, own } = await refundedTwice("before");
          const createdAt = new Date(since ? Date.now() + 1_000 : RAISED_AT);
          const amountCents = 1_000;
          if (model === "bookingModification") await db.bookingModification.create({ data: { bookingId: debt.id, memberId: names.officerId, modificationType: "GUEST_REMOVE", previousData: {}, newData: {}, priceDiffCents: -amountCents, createdAt } });
          if (model === "memberCredit") await db.memberCredit.create({ data: { memberId: names.memberId, type: "BOOKING_MODIFICATION_REFUND", amountCents, description: "Synthetic credit", sourceBookingId: debt.id, createdAt } });
          if (model === "manualRefundTask") await db.manualRefundTask.create({ data: { bookingId: debt.id, kind: "EDIT_FINANCIAL_REVIEW", occurrenceKey: `${debt.id}-review`, amountCents, reason: "Synthetic hand-back", createdAt, updatedAt: createdAt } });
          if (model === "paymentRefund") await db.paymentRefund.create({ data: { paymentId: debt.paymentId, paymentTransactionId: debt.chargeId, stripeRefundId: `re_${debt.id}_other`, amountCents, currency: "nzd", status: "succeeded", createdAt } });
          await fails(debt, provider, own.id);
          await sendAll(debt);
          expect([provider.made.length, has(provider), await owedNow(debt)], `since: ${since}`).toEqual([1, OWED, since ? [OWED] : []]);
        }
      });

      it.each([true, false])("holds 40.00 when the app's own fails after a hand-back dismissed before was put back on the queue for less while both counted, and owes nothing when it was not: put back %s", async (putBack) => {
        const { debt, provider, own } = await refundedTwice("before");
        const task = await db.manualRefundTask.create({ data: { bookingId: debt.id, kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: `${debt.id}-hand-back`, amountCents: CHARGED - OWED, reason: "Synthetic hand-back", status: "DISMISSED", createdAt: RAISED_AT, completedAt: RAISED_AT, updatedAt: RAISED_AT } });
        // The reopen's own write (`reopenInTransaction`), at what the payment then has left.
        if (putBack) await db.manualRefundTask.updateMany({ where: { id: task.id, status: "DISMISSED" }, data: { status: "OPEN", completedAt: null, amountCents: CHARGED - 2 * OWED } });
        await fails(debt, provider, own.id);
        await sendAll(debt);
        expect([provider.made.length, has(provider), await owedNow(debt)]).toEqual([1, OWED, putBack ? [OWED] : []]);
      });

      it("holds 40.00 when the app's own fails after an officer reopened the cancellation's dismissed 60.00 hand-back, which went back for the 20.00 left while both counted", async () => {
        const { debt, provider, own } = await refundedTwice("before");
        // Cancelled, and its hand-back dismissed, before either refund was recorded: only the reopen is since.
        await db.booking.update({ where: { id: debt.id }, data: { status: "CANCELLED" } });
        await db.bookingEvent.create({ data: { bookingId: debt.id, type: "CANCELLED", occurredAt: RAISED_AT } });
        const task = await db.manualRefundTask.create({ data: { bookingId: debt.id, paymentId: debt.paymentId, kind: "CANCELLED_BOOKING_HAND_BACK", amountCents: CHARGED - OWED, raisedAmountCents: CHARGED - OWED, reason: "Synthetic hand-back", createdAt: RAISED_AT, updatedAt: RAISED_AT,
          status: "DISMISSED", completedAt: RAISED_AT, completedByMemberId: names.officerId } });
        expect(await reopen.reopenManualRefundTask({ taskId: task.id, actingMemberId: names.officerId, note: "Not paid after all" })).toMatchObject({ reopenedForLess: { dismissedCents: CHARGED - OWED, reopenedCents: CHARGED - 2 * OWED } });
        expect(await db.manualRefundTask.findUniqueOrThrow({ where: { id: task.id } })).toMatchObject({ status: "OPEN", amountCents: 2_000, createdAt: RAISED_AT, completedAt: null });
        await fails(debt, provider, own.id);
        await sendAll(debt);
        // 100.00 is due: 40.00 is back by card, 20.00 is on the hand-back and 40.00 on the held row.
        expect([provider.made.length, has(provider), await owedNow(debt)]).toEqual([1, OWED, [OWED]]);
      });

      it.each([
        ["CANCELLED", true, [OWED]],
        ["CANCELLED", false, []],
        ["OPEN", true, []],
      ] as const)("while a booking of a group that is %s, paid for by the organiser: %s, is not cancelled and no refund is stored for it, owes %j when the app's own fails", async (status, organiserSettled, owed) => {
        const { debt, provider, own } = await refundedTwice("before");
        const [host, group] = [`${debt.id}-host`, `${debt.id}-group`];
        await createHistoryBooking(db, names, host, { payment: null });
        await db.groupBooking.create({ data: { id: group, organiserBookingId: host, organiserMemberId: names.memberId, joinCode: group, paymentMode: organiserSettled ? "ORGANISER_PAYS" : "EACH_PAYS_OWN", status } });
        if (organiserSettled) await db.groupBookingSettlement.create({ data: { id: `${debt.id}-settlement`, groupBookingId: group, source: "INTERNET_BANKING", status: "SUCCEEDED", amountCents: CHARGED } });
        await db.booking.update({ where: { id: debt.id }, data: { parentBookingId: host, organiserSettled, status: "PAID" } });
        await fails(debt, provider, own.id);
        await sendAll(debt);
        expect([provider.made.length, has(provider), await owedNow(debt)]).toEqual([1, OWED, owed]);
      });

      it.each([
        ["the app's own first", (own: string, dashboard: string) => [[own], [dashboard]]],
        ["the dashboard's first", (own: string, dashboard: string) => [[dashboard], [own]]],
        ["both in one delivery", (own: string, dashboard: string) => [[own, dashboard]]],
      ] as const)("owes 40.00 once, and sends it once, when both fail: %s", async (_order, order) => {
        for (const recorded of ["before", "after"] as const) {
          const { debt, provider, own, dashboard } = await refundedTwice(recorded);
          await expectJournalOwes(debt, -OWED);
          for (const ids of order(own.id, dashboard.id)) await failsTogether(debt, provider, ids);
          expect(await owedNow(debt)).toEqual([OWED]);
          expect([has(provider), await refundedCents(debt)]).toEqual([0, 0]);
          await expectJournalOwes(debt, OWED);
          await sendAll(debt);
          expect([has(provider), await refundedCents(debt), await openRows(debt)]).toEqual([OWED, OWED, []]);
          await expectJournalOwes(debt, 0);
          expect(provider.made).toHaveLength(2);
        }
      });

      describe("the row closed on the app's own refund, and the dashboard one recorded afterwards on no debt", () => {
        async function closedOnTheAppsOwn() {
          const debt = await owedCardRefund(journal);
          const provider = stripe(debt, { lostReplies: 1 });
          expect(await run(debt.operationId)).toBe("failed");
          expect(await run(debt.operationId)).toBe("succeeded");
          asSent(provider);
          const own = provider.made[0]!;
          const dashboard = listed(debt, "dashboard", { created: refundCreatedSeconds + 5 });
          provider.elsewhere.push(dashboard);
          await webhook(debt, [own, dashboard]);
          expect([provider.made.length, has(provider), await refundedCents(debt), await openRows(debt)]).toEqual([1, 2 * OWED, 2 * OWED, []]);
          return { debt, provider, own, dashboard };
        }

        it("holds 40.00 for an officer, and sends nothing, when only the app's own fails: 40.00 of 40.00 is back", async () => {
          const { debt, provider, own } = await closedOnTheAppsOwn();
          await fails(debt, provider, own.id);
          const held = await raisedFor(own.id);
          expect(held).toMatchObject({ attempts: 5, lastError: expect.stringContaining("may already have paid the member what it was for") });
          await sendAll(debt);
          expect([provider.made.length, has(provider), await refundedCents(debt), await owedNow(debt)]).toEqual([1, OWED, OWED, [OWED]]);
          await expectJournalOwes(debt, 0);
        });

        it("holds 40.00 for an officer when the app's own fails after the request that raised the debt closed it, and the officer had refunded it since", async () => {
          const { debt, provider, own } = await closedOnTheAppsOwn();
          // The door refunded and closed its own row: no worker ever claimed it.
          await db.paymentRecoveryOperation.update({ where: { id: debt.operationId }, data: { attempts: 0 } });
          await fails(debt, provider, own.id);
          expect(await raisedFor(own.id)).toMatchObject({ attempts: 5, lastError: expect.stringContaining("may already have paid the member what it was for") });
          await sendAll(debt);
          expect([provider.made.length, has(provider), await refundedCents(debt), await owedNow(debt)]).toEqual([1, OWED, OWED, [OWED]]);
          await expectJournalOwes(debt, 0);
        });

        it("owes nothing when only the dashboard one fails: 40.00 of 40.00 is back", async () => {
          const { debt, provider, dashboard } = await closedOnTheAppsOwn();
          await fails(debt, provider, dashboard.id);
          await sendAll(debt);
          expect([provider.made.length, has(provider), await openRows(debt)]).toEqual([1, OWED, []]);
          await expectJournalOwes(debt, 0);
        });

        it.each([
          ["the app's own first", false, (own: string, dashboard: string) => [[own], [dashboard]]],
          ["the dashboard's first", true, (own: string, dashboard: string) => [[dashboard], [own]]],
          ["both in one delivery", true, (own: string, dashboard: string) => [[own, dashboard]]],
        ] as const)("owes 40.00 once when both fail: %s, sent: %s", async (_order, sent, order) => {
          const { debt, provider, own, dashboard } = await closedOnTheAppsOwn();
          const told = [];
          for (const ids of order(own.id, dashboard.id)) told.push(...(await failsTogether(debt, provider, ids)));
          expect([has(provider), await owedNow(debt)]).toEqual([0, [OWED]]);
          // Whichever fails first, nobody is told to pay the dashboard one without a word of the 40.00 owed on the row, once there is one.
          const row = await raisedFor(own.id);
          const aboutTheDashboardOne = told.filter(({ stripeRefundId }) => stripeRefundId === dashboard.id);
          expect(aboutTheDashboardOne).toMatchObject(_order === "the dashboard's first" ? [{ outcome: "not-resent", operationId: null }] : [{ outcome: "not-resent-may-be-held", operationId: row.id, amountCents: OWED }]);
          expect(told.filter(({ stripeRefundId }) => stripeRefundId === own.id)).toMatchObject([{ operationId: row.id }]);
          await expectJournalOwes(debt, OWED);
          await sendAll(debt);
          expect([has(provider), await owedNow(debt)]).toEqual(sent ? [OWED, []] : [0, [OWED]]);
          await expectJournalOwes(debt, sent ? 0 : OWED);
        });

        it("sends 40.00 again when an officer has said the dashboard one paid none of the debts here", async () => {
          const { debt, provider, own, dashboard } = await closedOnTheAppsOwn();
          await db.cardRefundDashboardAnswer.create({
            data: { paymentId: debt.paymentId, paymentTransactionId: debt.chargeId, stripeRefundId: dashboard.id, amountCents: OWED, answered: true, source: "officer", answeredByMemberId: names.officerId },
          });
          await fails(debt, provider, own.id);
          await sendAll(debt);
          // What it was for is the officer's to say, so the 40.00 of the app's own is owed beside it.
          expect([provider.made.length, has(provider), await openRows(debt)]).toEqual([2, 2 * OWED, []]);
          await expectJournalOwes(debt, -OWED);
        });
      });

      it.each([
        ["tries left", "the dashboard one recorded first"],
        ["no tries left", "the dashboard one recorded first"],
        ["tries left", "both recorded in one delivery"],
        ["no tries left", "both recorded in one delivery"],
      ] as const)("owes nothing, and tells nobody it does, when the app's own fails and a dashboard refund pays the open row unmarked: %s, %s", async (tries, recorded) => {
        const spent = tries === "no tries left";
        const debt = await paidByCard(journal, 1_500);
        const edit = await owedEdit(debt, "edit", 0, journal ? CHARGED : undefined);
        const provider = stripe(debt, { lostReplies: 1 });
        expect(await run(edit.id)).toBe("failed");
        asSent(provider);
        const own = provider.made[0]!;
        const dashboard = listed(debt, "dashboard", { created: refundCreatedSeconds + 5 });
        provider.elsewhere.push(dashboard);
        // Recorded while the app was working the row, so neither is marked on it. The row counts the one recorded first.
        if (recorded === "the dashboard one recorded first") await transactions.recordStripeRefundsAgainstTransaction({ paymentId: debt.paymentId, paymentTransactionId: debt.chargeId, refunds: [dashboard] });
        vi.setSystemTime(new Date(Date.now() + 1_000));
        await transactions.recordStripeRefundsAgainstTransaction({ paymentId: debt.paymentId, paymentTransactionId: debt.chargeId, refunds: [own, dashboard] });
        if (spent) await dead(edit.id);
        provider.made[0] = { ...own, status: "failed" };
        const { failedLaterDebts } = await transactions.recordStripeRefundsAgainstTransaction({ paymentId: debt.paymentId, paymentTransactionId: debt.chargeId, refunds: [provider.made[0], dashboard] });
        expect([failedLaterDebts, await owedNow(debt)]).toEqual([[], []]);
        // Moved to its next key all the same, so a door that sent the failed one cannot close the row on it.
        expect(await rowOf(edit.id)).toMatchObject({ allocationPlan: [{ stripeKeySuffix: "refused1", failedRefundIds: [own.id] }], lastError: expect.stringContaining(spent ? "may already have paid the member" : `Refund ${dashboard.id} on this booking appears to have paid this card refund, and the app checks for that before it asks`) });
        expect((await openRows(debt)).map(({ id }) => id)).toEqual([edit.id]);
        if (!spent) await sendAll(debt);
        expect([provider.made.length, has(provider), await refundedCents(debt)]).toEqual([1, OWED, OWED]);
        await expectJournalOwes(debt, 0);
      });

      /**
       * 100.00 paid, and an edit owes 40.00. The app's refund and a dashboard one both go through, the dashboard one marked on
       * the row, unless the app was working the row when it heard of them. A cancellation then refunds the 20.00 left, so both
       * have been spent on it.
       */
      async function cancelledWhileBothCounted(row: "open" | "open and marked with neither" | "open, marked with neither and both recorded at once" | "closed") {
        await db.cancellationPolicy.updateMany({ where: { lodgeId: names.lodgeId }, data: { refundPercentage: 100 } });
        const debt = await paidByCard(journal, 1_500);
        await db.booking.update({ where: { id: debt.id }, data: { status: "PAID" } });
        const edit = await owedEdit(debt, "edit", 0, journal ? CHARGED : undefined);
        const provider = stripe(debt, { lostReplies: 1 });
        expect(await run(edit.id)).toBe("failed");
        asSent(provider);
        const own = provider.made[0]!;
        const dashboard = listed(debt, "dashboard", { created: refundCreatedSeconds + 5 });
        provider.elsewhere.push(dashboard);
        const beingWorked = row !== "open" && row !== "closed";
        if (beingWorked) await db.paymentRecoveryOperation.update({ where: { id: edit.id }, data: { status: "PROCESSING", processingStartedAt: new Date() } });
        if (row !== "open, marked with neither and both recorded at once") await webhook(debt, [dashboard]);
        if (row === "closed") expect(await run(edit.id)).toBe("succeeded");
        // Recorded first, it is the one the open row counts by its amount.
        if (beingWorked) vi.setSystemTime(new Date(Date.now() + 1_000));
        await webhook(debt, [own, dashboard]);
        if (beingWorked) await db.paymentRecoveryOperation.update({ where: { id: edit.id }, data: { status: "FAILED", processingStartedAt: null } });
        const [slice] = (await rowOf(edit.id)).allocationPlan as Array<{ madeRefundId?: string }>;
        expect(slice!.madeRefundId).toBe(beingWorked ? undefined : dashboard.id);
        vi.setSystemTime(new Date(Date.now() + 60_000));
        expect((await cancel.cancelBooking(debt.id, names.officerId, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "card")).status).toBe(200);
        expect([await refundedCents(debt), has(provider)]).toEqual([CHARGED, CHARGED]);
        vi.setSystemTime(new Date(Date.now() + 60_000));
        return { debt, provider, own, dashboard, edit };
      }

      /** Of the 100.00 due after the cancellation. The booking's charge has no line in the booking's ledger, so its cut of the 60.00 left of it is not in the journal. */
      const expectJournalOwesOfAll = (debt: Debt, cents: number) => expectJournalOwes(debt, cents - (CHARGED - OWED));

      it.each(["open", "closed"] as const)("reads 40.00 as owed, and sends nothing, when only the dashboard refund fails after the cancellation: 60.00 of 100.00 is back, the row %s", async (row) => {
        const { debt, provider, own, dashboard, edit } = await cancelledWhileBothCounted(row);
        await fails(debt, provider, dashboard.id);
        expect([has(provider), await refundedCents(debt)]).toEqual([6_000, 6_000]);
        const owing = await raisedFor(dashboard.id);
        expect([await owedNow(debt), await stillOwed(debt, owing.id)]).toEqual([[OWED], OWED]);
        // On the closed row's debt the runner finds the app's own refund; a row raised beside the open one is never claimed.
        if (row === "closed") await expectHeld(provider, owing.id, [own]);
        else expect(owing).toMatchObject({ attempts: 5, lastError: expect.stringContaining("may already have paid the member what it was for") });
        await sendAll(debt);
        expect([provider.made.length, has(provider), await owedNow(debt)]).toEqual([2, 6_000, [OWED]]);
        expect((await openRows(debt)).map(({ id }) => id)).toEqual([owing.id]);
        expect((await rowOf(edit.id)).status).toBe("SUCCEEDED");
        await expectJournalOwesOfAll(debt, OWED);
      });

      it.each(["open", "open and marked with neither", "open, marked with neither and both recorded at once", "closed"] as const)("holds 40.00 for an officer when only the app's own fails after the cancellation, the row %s", async (row) => {
        const { debt, provider, own } = await cancelledWhileBothCounted(row);
        await fails(debt, provider, own.id);
        const held = await raisedFor(own.id);
        expect(held.attempts).toBe(5);
        const sent = provider.asked.length;
        await run(held.id);
        expect(provider.asked).toHaveLength(sent);
        expect([has(provider), await refundedCents(debt), await stillOwed(debt, held.id)]).toEqual([6_000, 6_000, OWED]);
        await expectJournalOwesOfAll(debt, OWED);
      });

      it.each([
        ["the app's own first", "open", (own: string, dashboard: string) => [[own], [dashboard]]],
        ["the dashboard's first", "open", (own: string, dashboard: string) => [[dashboard], [own]]],
        ["both in one delivery", "open", (own: string, dashboard: string) => [[own, dashboard]]],
        ["the app's own first", "closed", (own: string, dashboard: string) => [[own], [dashboard]]],
        ["the dashboard's first", "closed", (own: string, dashboard: string) => [[dashboard], [own]]],
        ["both in one delivery", "closed", (own: string, dashboard: string) => [[own, dashboard]]],
      ] as const)("reads 80.00 as owed when both fail after the cancellation: %s, the row %s", async (_order, row, order) => {
        const { debt, provider, own, dashboard } = await cancelledWhileBothCounted(row);
        for (const ids of order(own.id, dashboard.id)) await failsTogether(debt, provider, ids);
        expect([has(provider), await refundedCents(debt)]).toEqual([2_000, 2_000]);
        expect(await owedNow(debt)).toEqual([OWED, OWED]);
        await expectJournalOwesOfAll(debt, 2 * OWED);
        // The app may still send the other 40.00, so what a held row says to add up names that too.
        const held = await db.paymentRecoveryOperation.findMany({ where: { bookingId: debt.id, status: { not: "SUCCEEDED" }, attempts: 5 }, select: { lastError: true } });
        for (const { lastError } of held) expect(lastError).toContain("what this booking's other card refunds are still to send");
        await sendAll(debt);
        // At most the 80.00 is sent, and what is not sent still reads as owed.
        const left = (await owedNow(debt)).reduce((sum, cents) => sum + cents, 0);
        expect(has(provider) + left).toBe(CHARGED);
        await expectJournalOwesOfAll(debt, left);
      });

      it("holds the second failure, and sends nothing, when an officer has paid the first one's 40.00 by bank and the row is still open", async () => {
        const { debt, provider, own, dashboard } = await cancelledWhileBothCounted("open");
        await fails(debt, provider, own.id);
        await paidAnotherWay((await raisedFor(own.id)).id);
        await fails(debt, provider, dashboard.id);
        const held = await raisedFor(dashboard.id);
        expect(held.attempts).toBe(5);
        const sent = provider.asked.length;
        await sendAll(debt);
        expect(provider.asked).toHaveLength(sent);
        // 20.00 by card and 40.00 by bank is back, of 100.00.
        expect([has(provider), await refundedCents(debt), await owedNow(debt)]).toEqual([2_000, 2_000 + OWED, [OWED]]);
        await expectJournalOwesOfAll(debt, OWED);
      });
    });
  });

  it.each([["outside", false], ["in", true]] as const)("holds 40.00 for an officer when a debt closed on one dashboard refund, a second was made, and the first fails, on a booking %s the journal", async (_where, journal) => {
    const debt = await owedCardRefund(journal);
    const provider = stripe(debt);
    const first = listed(debt, "dashboard", { created: refundCreatedSeconds + 5 });
    provider.elsewhere.push(first);
    await webhook(debt, [first]);
    expect(await run(debt.operationId)).toBe("succeeded");
    expect((await rowOf(debt.operationId)).allocationPlan).toMatchObject([{ madeRefundId: first.id }]);
    const second = listed(debt, "again", { created: refundCreatedSeconds + 60 });
    provider.elsewhere.push(second);
    await webhook(debt, [first, second]);
    await fails(debt, provider, first.id);
    const held = await raisedFor(first.id);
    expect(held).toMatchObject({ attempts: 5, lastError: expect.stringContaining("may already have paid the member what it was for") });
    for (const { id } of await openRows(debt)) await run(id);
    expect([provider.asked, await refundedCents(debt), await stillOwed(debt, held.id)]).toEqual([[], OWED, OWED]);
  });

  /**
   * The same 40.00 debt through random orders of events: runs, lost replies, a dashboard refund, webhooks, failures in one
   * delivery or two, a bank payment by an officer, and a cancellation of the whole booking. Stripe refuses to refund more
   * than it was paid. Whatever the order, the app sends nothing that takes the member past what they are due, and what
   * they are short of is on an open row.
   */
  describe.each([1, 2, 3, 4, 5, 6, 7, 8] as const)("random orders of events, seed %i", (seed) => {
    it.each([["outside the journal", false], ["in the journal", true]] as const)("sends no debt twice and loses none, %s", async (_where, journal) => {
      await db.cancellationPolicy.updateMany({ where: { lodgeId: names.lodgeId }, data: { refundPercentage: 100 } });
      for (let round = 0; round < 6; round += 1) {
        let state = (seed * 7_919 + round * 104_729 + (journal ? 1 : 0)) >>> 0;
        const below = (limit: number) => {
          state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
          return Math.floor((state / 2 ** 32) * limit);
        };
        const debt = await paidByCard(journal, 1_500);
        await db.booking.update({ where: { id: debt.id }, data: { status: "PAID" } });
        await owedEdit(debt, "edit", 0, journal ? CHARGED : undefined);
        const keyed = below(3) > 0;
        const made: Stripe.Refund[] = [];
        const byKey = new Map<string, string>();
        const steps: string[] = [];
        const overpaid: string[] = [];
        let due = OWED;
        let bank = 0;
        let cancelled = false;
        const has = () => bank + made.reduce((cents, refund) => cents + (refund.status === "failed" ? 0 : refund.amount), 0);
        const seconds = () => Math.floor(Date.now() / 1000);
        stripeRaceHooks.refund = async (args) => {
          const key = args.idempotencyKey ?? "";
          const known = made.find((each) => each.id === byKey.get(key));
          if (known) return known;
          const byCard = has() - bank;
          if (byCard + args.amountCents > CHARGED) throw new Error("Refund amount is greater than unrefunded amount on charge");
          // The runner takes a throw here for Stripe's, so it is kept for the end.
          if (has() + args.amountCents > due) overpaid.push(`${has()} + ${args.amountCents} of ${due}: ${steps.join(", ")}`);
          const unkeyed = { ...(args.metadata as Stripe.Metadata) };
          delete unkeyed[REFUND_SLICE_KEY_METADATA];
          const refund = listed(debt, `r${made.length + 1}`, { amount: args.amountCents, metadata: keyed ? (args.metadata as Stripe.Metadata) : unkeyed, created: seconds() });
          made.push(refund);
          byKey.set(key, refund.id);
          if (made.length === 1 || below(4) === 0) throw new Error("socket hang up");
          return refund;
        };
        stripeRaceHooks.listRefunds = vi.fn(async () => [...made]);
        const runAll = async () => { for (const { id } of await openRows(debt)) await run(id); };
        const record = () => (made.length ? webhook(debt, [...made]) : Promise.resolve());
        const fail = async (ids: string[]) => {
          made.forEach((refund, at) => { if (ids.includes(refund.id)) made[at] = { ...refund, status: "failed" }; });
          const deliver = () => transactions.recordStripeRefundsAgainstTransaction({ paymentId: debt.paymentId, paymentTransactionId: debt.chargeId, refunds: [...made] });
          // A row still waiting for its first run refuses the delivery, and Stripe makes it again.
          await deliver().catch(async (error: Error) => {
            if (error.name !== "FailedLaterRefundHeldError") throw error;
            await runAll();
            await deliver();
          });
        };
        const step = async (name: string, act: () => Promise<unknown>) => {
          steps.push(name);
          vi.setSystemTime(new Date(Date.now() + 60_000));
          await act();
        };
        await step("run", runAll);
        for (let event = 0; event < 7; event += 1) {
          const standing = made.filter((refund) => refund.status !== "failed");
          const pick = below(8);
          if (pick <= 1) await step("run", runAll);
          else if (pick === 2) await step("webhook", record);
          else if (pick === 3 && !made.some(({ id }) => id.endsWith("dashboard")) && has() - bank + OWED <= CHARGED) {
            made.push(listed(debt, "dashboard", { created: seconds() }));
            await step("dashboard", record);
          } else if ((pick === 4 || pick === 5) && standing.length > 0) {
            const refund = standing[below(standing.length)]!;
            await step(`fails ${refund.id.split("_").at(-1)}`, () => fail([refund.id]));
          } else if (pick === 6 && standing.length > 1) await step("fail together", () => fail(standing.slice(0, 2).map(({ id }) => id)));
          else if (pick === 7 && !cancelled) {
            cancelled = true;
            due = CHARGED;
            await step("cancel", () => cancel.cancelBooking(debt.id, names.officerId, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "card"));
          } else if (pick === 3 && bank === 0 && due - has() >= OWED) {
            const [held] = (await anotherWay.listDeadCardRefunds()).filter(({ bookingId, owedCents }) => bookingId === debt.id && owedCents === OWED);
            if (held) await step("bank", async () => { await paidAnotherWay(held.operationId); bank += OWED; });
          }
        }
        await step("webhook", record);
        for (let again = 0; again < 3; again += 1) await step("run", runAll);
        const owedOnRows = (await Promise.all((await openRows(debt)).map(({ id }) => stillOwed(debt, id)))).reduce((sum, cents) => sum + cents, 0);
        // A dashboard refund that was the answer to no debt here is no row's when it fails: the officers are told, and pay it by bank.
        const told = await db.auditLog.count({ where: { action: "booking-payment.card-refund.failed-later-not-resent", entityId: `re_${debt.id}_dashboard`, summary: { contains: "did not make it for this booking" } } });
        const owed = owedOnRows + (told > 0 && cancelled ? OWED : 0);
        const what = `${keyed ? "keyed" : "unkeyed"}: ${steps.join(", ")}`;
        const short = Math.max(0, due - has());
        // No row an officer was told to leave while a refund counted says so still once that refund has failed.
        const failedIds = made.filter(({ status }) => status === "failed").map(({ id }) => id);
        for (const { id, lastError } of await db.paymentRecoveryOperation.findMany({ where: { bookingId: debt.id, status: { not: "SUCCEEDED" }, attempts: { gte: 5 } } })) {
          if ((await stillOwed(debt, id)) === 0) continue;
          for (const named of refundsToCheckIn(lastError)) if (failedIds.includes(named)) expect(/Stripe has since reported (.*?) failed,/.exec(lastError!)?.[1], what).toContain(named);
        }
        expect(overpaid).toEqual([]);
        expect(owed, `short ${short}: ${what}`).toBeGreaterThanOrEqual(short);
        // With no cancellation there is one debt, so it is owed once, never more.
        if (!cancelled) expect(owed, `owed twice: ${what}`).toBeLessThanOrEqual(OWED);
      }
    });
  });

  describe("one dashboard refund and two equal debts", () => {
    /** The later row is dead, and closed on the dashboard refund. `asked`: the webhook recorded the question first. */
    async function closedOnTheDashboardRefund(asked: boolean) {
      const debt = await paidByCard(false);
      const first = await owedEdit(debt, "first");
      const other = await owedEdit(debt, "other", 60);
      const dashboard = listed(debt, "dashboard");
      const provider = stripe(debt, { elsewhere: [dashboard] });
      if (asked) await webhook(debt, [dashboard]);
      // The webhook recorded the refund, and its answer failed.
      else await transactions.recordStripeRefundsAgainstTransaction({ paymentId: debt.paymentId, paymentTransactionId: debt.chargeId, refunds: [dashboard] });
      await dead(other.id);
      await nothingLeftOwed(other.id, [dashboard]);
      expect((await rowOf(other.id)).allocationPlan).toMatchObject([{ madeRefundId: dashboard.id }]);
      expect(await stillOwed(debt, first.id)).toBe(OWED);
      return { debt, open: first, dashboard, provider };
    }
    const unmarked = (debt: Debt) => [{ paymentTransactionId: debt.chargeId, amountCents: OWED }];

    it("refuses an officer's answer that it paid one debt when the other is closed on it", async () => {
      const { debt, open, dashboard, provider } = await closedOnTheDashboardRefund(true);
      const answer = (paysNone: boolean) => officer.answerDashboardRefund({ operationId: open.id, stripeRefundId: dashboard.id, actingMemberId: names.officerId, expectedOwedCents: OWED, paysNone });
      await expect(answer(false)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("already paid another card refund on this payment") });
      expect([(await rowOf(open.id)).allocationPlan, await stillOwed(debt, open.id)]).toEqual([unmarked(debt), OWED]);
      // Recorded as paying none of the open debts, it no longer holds the open debt, which then goes back to the card.
      await answer(true);
      expect(await run(open.id)).toBe("succeeded");
      expect([provider.made.length, await refundedCents(debt), await openRows(debt)]).toEqual([1, 2 * OWED, []]);
    });

    it("never matches it to the open debt by itself, and does not hold that debt for it", async () => {
      const { debt, open, dashboard, provider } = await closedOnTheDashboardRefund(false);
      await webhook(debt, [dashboard]);
      expect([(await rowOf(open.id)).allocationPlan, await stillOwed(debt, open.id)]).toEqual([unmarked(debt), OWED]);
      expect(await db.cardRefundDashboardAnswer.count({ where: { paymentId: debt.paymentId } })).toBe(0);
      expect(await run(open.id)).toBe("succeeded");
      expect([provider.made.length, await refundedCents(debt), await openRows(debt)]).toEqual([1, 2 * OWED, []]);
    });
  });

  it.each([
    ["Stripe lists no refund", false],
    ["Stripe lists only a refund made elsewhere before the debt", true],
  ] as const)("sends nothing when the row was closed Paid another way while the run was stalled, and %s", async (_what, elsewhere) => {
    const debt = await owedCardRefund(false);
    const provider = stripe(debt, { elsewhere: elsewhere ? [listed(debt, "before", { amount: 1_000, created: RAISED_AT.getTime() / 1000 - 60 })] : [] });
    provider.listRefunds.mockImplementationOnce(async () => {
      // The run stalls past the stale reaper, which fails its attempt, and an officer then pays by bank.
      await dead(debt.operationId);
      await paidAnotherWay(debt.operationId);
      return provider.elsewhere;
    });
    expect(await run(debt.operationId)).toBe("failed");
    expect(provider.asked).toEqual([]);
    expect(await rowOf(debt.operationId)).toMatchObject({ status: "SUCCEEDED" });
  });

  describe("two equal edits of one kind, whose refunds carry the same metadata", () => {
    /** Both owed and closed together, neither slice marked: `re_..._one` paid the first, `re_..._two` the second. */
    async function twoEdits() {
      const debt = await paidByCard(false);
      const closedAt = new Date((refundCreatedSeconds + 100) * 1000);
      const refunds: Stripe.Refund[] = [];
      for (const [at, edit] of (["one", "two"] as const).entries()) {
        const row = { id: `${debt.id}-${edit}`, type: "REFUND_BOOKING_MODIFICATION" as const, bookingId: debt.id, idempotencyKey: buildBookingModificationRefundRecoveryIdempotencyKey(`${debt.id}-${edit}`), stripeKeyPrefix: `modify_dates_refund_${debt.id}-${edit}` };
        const slice = { paymentTransactionId: debt.chargeId, amountCents: OWED };
        await db.paymentRecoveryOperation.create({ data: { ...row, status: "SUCCEEDED", succeededAt: closedAt, createdAt: new Date(RAISED_AT.getTime() + at * 1000), paymentId: debt.paymentId, paymentIntentId: debt.intentId, amountCents: OWED, allocationPlan: [slice] } });
        refunds.push(listed(debt, edit, { created: refundCreatedSeconds + at, metadata: { ...cardRefundOperationRefundMetadata(row), [REFUND_SLICE_KEY_METADATA]: refundSliceStripeIdempotencyKey(row.stripeKeyPrefix, slice) } }));
      }
      return { debt, refunds };
    }

    it("sends the first edit's refund again when it fails, and never takes the second edit's for it", async () => {
      const { debt, refunds } = await twoEdits();
      const provider = stripe(debt, { elsewhere: refunds });
      await webhook(debt, refunds);
      provider.elsewhere[0] = { ...refunds[0]!, status: "failed" };
      await transactions.recordStripeRefundsAgainstTransaction({ paymentId: debt.paymentId, paymentTransactionId: debt.chargeId, refunds: provider.elsewhere });
      const [owed, ...others] = await openRows(debt);
      expect(others).toEqual([]);
      // The recorded maker is a guess, and here the wrong one: only the failed refund's own key names the first edit.
      expect((await rowOf(owed!.id)).allocationPlan).toMatchObject([{ madeByOperationId: `${debt.id}-two` }]);
      expect(await run(owed!.id)).toBe("succeeded");
      expect(provider.made).toHaveLength(1);
      expect(await rowOf(owed!.id)).toMatchObject({ allocationPlan: [{ madeRefundId: provider.made[0]!.id }] });
      expect(await refundedCents(debt)).toBe(2 * OWED);
    });

    it("holds the row when nothing proves which edit the failed refund paid", async () => {
      const { debt, refunds } = await twoEdits();
      await db.paymentRecoveryOperation.updateMany({ where: { paymentId: debt.paymentId }, data: { succeededAt: new Date(Date.now() + 1000) } });
      // Made before slices carried their key, so the recorded maker is all there is.
      const failing = { ...refunds[0]!, metadata: Object.fromEntries(Object.entries(refunds[0]!.metadata!).filter(([name]) => name !== REFUND_SLICE_KEY_METADATA)) };
      const provider = stripe(debt, { elsewhere: [failing, refunds[1]!] });
      await webhook(debt, provider.elsewhere);
      provider.elsewhere[0] = { ...failing, status: "failed" };
      await transactions.recordStripeRefundsAgainstTransaction({ paymentId: debt.paymentId, paymentTransactionId: debt.chargeId, refunds: provider.elsewhere });
      const [owed] = await openRows(debt);
      await expectHeld(provider, owed!.id, [refunds[1]!]);
    });
  });

  /**
   * Two debts of 40.00 on one charge, 80.00 in all. The first one's refund is made, its reply lost, and it fails. By its
   * amount it counts on the second, so its failure alone raises nothing: the first row is open, and must not close on it.
   * For 24 hours Stripe answers a repeated key with its first answer, `pending`, whatever has happened to the refund since.
   */
  describe.each([["with", true], ["without", false]] as const)("two equal debts, and the first one's refund fails, sent %s its slice's key", (_with, keyed) => {
    describe.each([["the same metadata", "modify_dates_refund_"], ["other metadata", "guest_remove_refund_"]] as const)("the second one's refunds carrying %s", (_what, prefix) => {
      type Moment = "between two runs" | "and the app's next run is the first to see it" | "before the app has recorded it" | "while the app waits for Stripe's answer" | "once its answer is recorded, and before its row closes";

      // Sent with its slice's key, the app never asks again, so there is no answer to record.
      const moments: Moment[] = ["between two runs", "and the app's next run is the first to see it", "before the app has recorded it", "while the app waits for Stripe's answer", ...(keyed ? [] : ["once its answer is recorded, and before its row closes" as const])];
      it.each(moments)(
        "gives 80.00 of 80.00 back when it fails %s", async (moment) => {
          const debt = await paidByCard(false);
          const first = await owedEdit(debt, "first");
          const second = await owedEdit(debt, "second", 60);
          await db.paymentRecoveryOperation.update({ where: { id: second.id }, data: { stripeKeyPrefix: `${prefix}${second.id}` } });
          const made: Stripe.Refund[] = [];
          const answers = new Map<string, Stripe.Refund>();
          let duringAnswer: (() => Promise<void>) | null = null;
          stripeRaceHooks.refund = async (args) => {
            const key = args.idempotencyKey ?? "";
            const answered = answers.get(key);
            if (answered) {
              const during = duringAnswer;
              duringAnswer = null;
              await during?.();
              return answered;
            }
            const metadata = { ...(args.metadata as Stripe.Metadata) };
            if (!keyed) delete metadata[REFUND_SLICE_KEY_METADATA];
            const refund = listed(debt, `app${made.length + 1}`, { status: "pending", amount: args.amountCents, metadata, created: refundCreatedSeconds + 10 * made.length });
            made.push(refund);
            answers.set(key, refund);
            if (made.length === 1) throw new Error("socket hang up");
            return refund;
          };
          stripeRaceHooks.listRefunds = vi.fn(async () => [...made]);
          const deliver = () => transactions.recordStripeRefundsAgainstTransaction({ paymentId: debt.paymentId, paymentTransactionId: debt.chargeId, refunds: [...made] });
          const firstFails = () => { made[0] = { ...made[0]!, status: "failed" }; return deliver(); };

          expect(await run(first.id)).toBe("failed");
          if (moment === "between two runs") {
            await webhook(debt, made);
            await dead(second.id); // tried before, so no worker or door is on it
            const { failedLaterDebts } = await firstFails();
            // A door still finishing closes only the plan it sent, so it cannot close the row that sent it on the failed refund.
            // An older release's refund has no slice key, so where two debts share its metadata the one it counted on is moved.
            const moved = keyed || prefix !== "modify_dates_refund_" ? first : second;
            expect((await rowOf(moved.id)).allocationPlan).toMatchObject([{ stripeKeySuffix: "refused1", failedRefundIds: [made[0]!.id] }]);
            // The second row read as paid, and has no tries left: the officers are told, once, that it owes again too, and so does its text.
            expect(failedLaterDebts).toMatchObject(
              moved === first
                ? [{ outcome: "re-planned", operationId: first.id, amountCents: OWED }, { outcome: "owed-on-held-row", operationId: second.id, amountCents: OWED }]
                : [{ outcome: "re-planned-dead", operationId: second.id, amountCents: OWED }],
            );
          } else if (moment === "and the app's next run is the first to see it") {
            await webhook(debt, made);
            made[0] = { ...made[0]!, status: "failed" };
          } else if (moment === "before the app has recorded it") {
            await firstFails();
          } else if (moment === "while the app waits for Stripe's answer") {
            const during = async () => {
              await webhook(debt, made);
              await expect(firstFails()).rejects.toMatchObject({ name: "FailedLaterRefundHeldError" });
            };
            // The app finds a keyed refund in Stripe's list.
            if (keyed) await atSliceEvidence(during);
            else duringAnswer = during;
          } else {
            // Its close waits for the row, so the failure is reported in between.
            duringAnswer = async () => {
              const row = await holdRow(first.id);
              void untilBlockedBy(db, [row.pid]).then(async () => {
                await expect(firstFails()).rejects.toMatchObject({ name: "FailedLaterRefundHeldError" });
              }).finally(() => row.release());
            };
          }
          await db.paymentRecoveryOperation.update({ where: { id: second.id }, data: { status: "PENDING", attempts: 1 } });
          await run(first.id);
          if (moment === "and the app's next run is the first to see it") {
            // The row's door may be about to close it on that refund, so nothing is recorded or sent until the next report.
            expect(await db.paymentRefund.findUniqueOrThrow({ where: { stripeRefundId: made[0]!.id }, select: { status: true } })).toEqual({ status: "pending" });
            expect([made.length, (await rowOf(first.id)).status]).toEqual([1, "FAILED"]);
          }
          // Stripe delivers a refused report again, and every open row runs until none has more to send.
          for (let round = 0; round < 4; round += 1) {
            await deliver();
            for (const { id } of await openRows(debt)) await run(id);
          }
          expect(made.map(({ status }) => status)).toEqual(["failed", "pending", "pending"]);
          expect([await refundedCents(debt), await openRows(debt)]).toEqual([2 * OWED, []]);
        });
    });
  });

  it("tells officers of each debt once when both debts' own refunds fail in one delivery, the first counted on the second", async () => {
    const debt = await paidByCard(false);
    const edits = [await owedEdit(debt, "first"), await owedEdit(debt, "second", 60)];
    const provider = stripe(debt, { lostReplies: 2 });
    for (const { id } of edits) expect(await run(id)).toBe("failed");
    await webhook(debt, provider.made);
    for (const { id } of edits) await db.paymentRecoveryOperation.update({ where: { id }, data: { allocationPlan: [{ paymentTransactionId: debt.chargeId, amountCents: OWED }] } });
    provider.made.forEach((refund, at) => { provider.made[at] = { ...refund, status: "failed" }; });
    const { failedLaterDebts } = await transactions.recordStripeRefundsAgainstTransaction({ paymentId: debt.paymentId, paymentTransactionId: debt.chargeId, refunds: provider.made });
    expect(failedLaterDebts).toMatchObject(edits.map(({ id }) => ({ outcome: "re-planned", operationId: id, amountCents: OWED })));
    expect(failedLaterDebts).toHaveLength(2);
    for (const { id } of edits) await run(id);
    expect([provider.made.length, await refundedCents(debt), await openRows(debt)]).toEqual([4, 2 * OWED, []]);
  });

  describe.each([["the older debt's own refund", false], ["a dashboard refund", true]] as const)("only the newer of two equal debts' own refund fails, and %s still counts", (_what, byDashboard) => {
    describe.each([["before", true], ["after", false]] as const)("made %s it", (_when, standingFirst) => {
      it.each([["both have tries left", null], ["the older has none", "older"], ["the newer has none", "newer"]] as const)("names every debt that reads as owed, and gives 80.00 of 80.00 back, when %s", async (_tries, spent) => {
        const debt = await paidByCard(false);
        const older = await owedEdit(debt, "older");
        const newer = await owedEdit(debt, "newer", 60);
        const provider = stripe(debt, { lostReplies: byDashboard ? 1 : 2 });
        for (const { id } of byDashboard ? [newer] : standingFirst ? [older, newer] : [newer, older]) expect(await run(id)).toBe("failed");
        if (byDashboard) provider.elsewhere.push(listed(debt, standingFirst ? "a-dashboard" : "dashboard", { created: refundCreatedSeconds + (standingFirst ? -10 : 10) }));
        const own = provider.made.find((refund) => refund.metadata?.[REFUND_SLICE_KEY_METADATA] === newer.key)!;
        await transactions.recordStripeRefundsAgainstTransaction({ paymentId: debt.paymentId, paymentTransactionId: debt.chargeId, refunds: [...provider.made, ...provider.elsewhere] });
        for (const { id } of [older, newer]) await db.paymentRecoveryOperation.update({ where: { id }, data: { status: "FAILED", attempts: 1 } });
        if (spent) await dead(spent === "older" ? older.id : newer.id);

        provider.made[provider.made.indexOf(own)] = { ...own, status: "failed" };
        const { failedLaterDebts } = await transactions.recordStripeRefundsAgainstTransaction({ paymentId: debt.paymentId, paymentTransactionId: debt.chargeId, refunds: [...provider.made, ...provider.elsewhere] });
        // The refund still standing fills one of the two by its amount, and may be the other's own.
        const owing: string[] = [];
        for (const { id } of [older, newer]) if ((await stillOwed(debt, id)) > 0) owing.push(id);
        expect(owing).toHaveLength(1);
        expect(failedLaterDebts.map((each) => each.operationId).sort()).toEqual([older.id, newer.id].sort());
        // The app finishes what it is still trying, and an officer pays each debt then left on Stuck States.
        for (const { id } of [older, newer, older]) {
          const row = await db.paymentRecoveryOperation.findUniqueOrThrow({ where: { id } });
          if (row.status !== "SUCCEEDED" && row.attempts < 5) await run(id);
        }
        let byBank = 0;
        for (const { id } of [older, newer]) {
          const left = (await rowOf(id)).status === "SUCCEEDED" ? 0 : await stillOwed(debt, id);
          if (left > 0) await paidAnotherWay(id);
          byBank += left;
        }
        const onTheCard = [...provider.made, ...provider.elsewhere].filter((refund) => refund.status !== "failed").reduce((cents, refund) => cents + refund.amount, 0);
        expect(onTheCard + byBank).toBe(2 * OWED);
      });
    });
  });

  // The plan-less superseded row (`holdSupersededRowSizedOnAnotherRefund`) needs no such search. Its request asks for
  // all that is left on the charge, so once made nothing is left for a dashboard refund to answer; and it is sized
  // again after the listing is recorded, so the made refund closes it.
  it("never sends a superseded intent's refund twice after its reply is lost", async () => {
    const debt = await paidByCard(false);
    await db.paymentRecoveryOperation.create({ data: { id: debt.operationId, type: "REFUND_SUPERSEDED_PAYMENT", bookingId: debt.id, paymentId: debt.paymentId, paymentTransactionId: debt.chargeId, paymentIntentId: debt.intentId,
      amountCents: CHARGED, idempotencyKey: `payment_recovery_cancel_${debt.chargeId}_${debt.intentId}`, createdAt: RAISED_AT } });
    const provider = stripe(debt, { lostReplies: 1 });
    expect(await run(debt.operationId)).toBe("failed");
    expect(provider.made).toMatchObject([{ amount: CHARGED }]);
    // The row waits only for its notice (no admin here can receive one), and no run of it asks Stripe again.
    for (let again = 0; again < 2; again++) {
      await run(debt.operationId);
      expect(await rowOf(debt.operationId)).toMatchObject({ lastError: expect.stringContaining("The superseded-payment refund was made") });
    }
    expect(provider.made).toHaveLength(1);
    expect(provider.asked).toHaveLength(1);
    expect(await refundedCents(debt)).toBe(CHARGED);
  });

  it("sends a superseded intent's refund again once its failure is reported, and not in the run that is the first to see it", async () => {
    const debt = await paidByCard(false);
    await db.paymentRecoveryOperation.create({ data: { id: debt.operationId, type: "REFUND_SUPERSEDED_PAYMENT", bookingId: debt.id, paymentId: debt.paymentId, paymentTransactionId: debt.chargeId, paymentIntentId: debt.intentId,
      amountCents: CHARGED, idempotencyKey: `payment_recovery_cancel_${debt.chargeId}_${debt.intentId}`, createdAt: RAISED_AT } });
    const provider = stripe(debt, { lostReplies: 1 });
    expect(await run(debt.operationId)).toBe("failed");
    const lost = provider.made[0]!;
    await webhook(debt, [lost]);
    expect(await refundedCents(debt)).toBe(CHARGED);
    provider.made[0] = { ...lost, status: "failed" };
    expect(await run(debt.operationId)).toBe("failed");
    expect([provider.made.length, await refundedCents(debt)]).toEqual([1, CHARGED]);
    await fails(debt, provider, lost.id);
    await run(debt.operationId);
    expect(provider.made.map(({ status, amount }) => [status, amount])).toEqual([["failed", CHARGED], ["succeeded", CHARGED]]);
    expect(await refundedCents(debt)).toBe(CHARGED);
  });
});
