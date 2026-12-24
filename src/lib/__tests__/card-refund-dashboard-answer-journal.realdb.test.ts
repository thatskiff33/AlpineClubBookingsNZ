import type { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { memberMoneyEventKeys, postMemberMoneyEvent, readBookingRefundCensus, reconcileMadeRefundReservations } from "@/lib/member-money";
import { readMemberMoneyApplicationState } from "@/lib/member-money/internal/application-read";
import { memberMoneyApplicationTotals, memberMoneyConservationProblems } from "@/lib/member-money/internal/application-state";
import { cleanHistories, createHistoryBooking, historyNames, seedHistoryFixtures } from "./support/booking-ledger-history";
import { memberMoneyTestContext, MEMBER_MONEY_TEST_TAX_ANCHOR } from "./support/member-money-fixtures";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { resetStripeRaceHooks, stripeRaceHooks } from "./support/stripe-race-double";

/**
 * #5535 (INV-PAY-176) with #4516 (Ledger M4c): what the member-money journal records when a Stripe dashboard refund is
 * answered onto a card refund debt, on main's real writers: the refund recorder, the automatic answer, the officer's
 * answer and Undo. Each case reads the journal and the refund census after every step, so a dashboard refund on record
 * as paying a debt can never go on standing as `UNAPPLIED_CARD_REFUND`.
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
const PREFIX = "race-5535j-";
const names = historyNames(PREFIX);
const context = memberMoneyTestContext();
const OWED = 8_000;
const RAISED_AT = new Date("2026-06-20T00:00:00.000Z");
const LEDGER_MIGRATION = "20260509090000_enrich_payment_refund_ledger";
const CUTOFF_MIGRATION = "20261115010000_card_refund_failed_later_cutoff";
/** After the migrations its writers read finished on this database. */
let refundCreatedSeconds = 0;
let db: PrismaClient;
// Loaded in `beforeAll`, never at the top of the file. The harness imports many suites into one module graph: a module
// loaded while it is still importing them keeps the doubles registered so far, so a later suite's double, or a spy set
// on it, is missed (Stripe's, and `member-money/internal/hand-backs`, which `doors` re-exports).
let doors: typeof import("@/lib/member-money/doors");
let officer: typeof import("@/lib/card-refund-dashboard-answer-officer");
let store: typeof import("@/lib/card-refund-dashboard-answer-store");
let deadRow: typeof import("@/lib/card-refund-dead-row");
let ledgerSync: typeof import("@/lib/booking-ledger-settlement-sync");
let transactions: typeof import("@/lib/payment-transactions");
let recovery: typeof import("@/lib/payment-recovery");
let inlineSettle: typeof import("@/lib/pre-persisted-refund-settle");
let clubFormat: typeof import("@/lib/club-format-settings");
let sequence = 0;

type Debt = { id: string; paymentId: string; row: { id: string; stripePaymentIntentId: string }; operationId: string; key: string; refundId: string };

/** A card payment of 10000 cancelled owing 8000 back by card: R01, R06, R04 and R05 posted, and an open recovery row. */
async function owedCardRefund(row: { status: "PENDING" | "FAILED"; attempts: number; faceCents?: number }): Promise<Debt> {
  const id = `${PREFIX}${++sequence}`;
  const where = { bookingId: id, lodgeId: names.lodgeId };
  const debtor = { kind: "MEMBER" as const, memberId: names.memberId };
  const component = `booking:${id}:test`;
  await createHistoryBooking(db, names, id, { payment: { amountCents: 10_000, source: "STRIPE" } });
  await db.$transaction((tx) => postMemberMoneyEvent(tx, context, {
    kind: "CHARGE", eventKey: memberMoneyEventKeys.bookingCharge(id), origin: "APP", source: { kind: "BOOKING", id, version: "1" }, reason: "Synthetic R01",
    obligations: [{ key: memberMoneyEventKeys.bookingCharge(id), kind: "CHARGE", debtor, faceCents: 10_000, evidence: {} }],
    legs: [
      { type: "amount", account: "MEMBER_RECEIVABLE", side: "DEBIT", amountCents: 10_000, booking: where, debtor, obligationKey: memberMoneyEventKeys.bookingCharge(id), evidence: {} },
      { type: "revenue", account: "BOOKING_REVENUE", side: "CREDIT", grossCents: 10_000, booking: where, chargeIdentity: component, taxAnchorDate: MEMBER_MONEY_TEST_TAX_ANCHOR, evidence: {} },
    ] }));
  const paymentId = `${id}-payment`;
  const captured = await db.paymentTransaction.create({ data: { paymentId, source: "STRIPE", kind: "PRIMARY", status: "SUCCEEDED", amountCents: 10_000, stripePaymentIntentId: `${id}-capture` } });
  await db.$transaction((tx) => ledgerSync.syncBookingLedgerSettlements({ paymentId, store: tx }));
  await db.$transaction((tx) => doors.postBookingReceipts(tx, context, { paymentId, decision: { paymentIntentId: captured.stripePaymentIntentId!, collect: true } }));
  await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    await postMemberMoneyEvent(tx, context, { kind: "ADJUSTMENT", eventKey: memberMoneyEventKeys.cancellation(id, 0), origin: "APP",
      source: { kind: "BOOKING", id, version: "cancel" }, reason: "Synthetic R04",
      legs: [
        { type: "revenue", account: "BOOKING_REVENUE", side: "DEBIT", grossCents: 10_000, booking: where, chargeIdentity: component, evidence: {} },
        { type: "revenue", account: "BOOKING_REVENUE", side: "CREDIT", grossCents: 10_000 - OWED, booking: where, chargeIdentity: component, taxAnchorDate: MEMBER_MONEY_TEST_TAX_ANCHOR, evidence: {} },
        { type: "amount", account: "MEMBER_RECEIVABLE", side: "CREDIT", amountCents: OWED, booking: where, debtor, evidence: {} },
      ] });
    await doors.postRefundObligation(tx, context, { bookingId: id, scope: "cancellation", id, amountCents: row.faceCents ?? OWED, origin: "APP", debtorRead: "booking-row", concession: false });
  });
  const operationId = `${id}-op`;
  await db.paymentRecoveryOperation.create({ data: { id: operationId, type: "REFUND_BOOKING_MODIFICATION", status: row.status, attempts: row.attempts, bookingId: id, paymentId,
    paymentIntentId: captured.stripePaymentIntentId!, amountCents: OWED, allocationPlan: [{ paymentTransactionId: captured.id, amountCents: OWED }],
    idempotencyKey: `booking_cancel_refund_recovery_${id}`, nextRetryAt: null, createdAt: RAISED_AT } });
  return { id, paymentId, row: { id: captured.id, stripePaymentIntentId: captured.stripePaymentIntentId! }, operationId,
    key: `booking_cancel_refund_${id}_${captured.id}_${OWED}`, refundId: `re_${id}_dashboard` };
}

/** The refund as Stripe lists it: made in the dashboard, so it carries no slice key of ours. */
const listed = (debt: Debt, status = "succeeded") => ({ id: debt.refundId, amount: OWED, currency: "nzd", status, created: refundCreatedSeconds, payment_intent: debt.row.stripePaymentIntentId, metadata: {} });
/** The refund recorder, as the webhook and the resend preflight call it. */
const record = (debt: Debt, status?: string) =>
  transactions.recordStripeRefundsAgainstTransaction({ paymentId: debt.paymentId, paymentTransactionId: debt.row.id, refunds: [listed(debt, status)] });
/** The automatic answer, as both callers run it after the recorder. */
const settle = (debt: Debt) => store.settleListedDashboardRefunds({ paymentId: debt.paymentId, paymentTransactionId: debt.row.id, refunds: [listed(debt)] });
const owed = async (debt: Debt) =>
  deadRow.deadCardRefundStillOwed(await db.payment.findUniqueOrThrow({ where: { id: debt.paymentId }, select: deadRow.DEAD_CARD_REFUND_PAYMENT_SELECT }), debt.operationId).owedCents;
const officerAnswers = async (debt: Debt, paysNone = false) =>
  officer.answerDashboardRefund({ operationId: debt.operationId, stripeRefundId: debt.refundId, actingMemberId: names.officerId, expectedOwedCents: await owed(debt), paysNone });
const undo = (debt: Debt) => officer.undoDashboardRefundAnswer({ operationId: debt.operationId, stripeRefundId: debt.refundId, actingMemberId: names.officerId });

const census = async (debt: Debt) => (await db.$transaction((tx) => readBookingRefundCensus(tx, debt.paymentId))).map((finding) => finding.kind);
/** The refund's answers, first to last: a later one's key extends the first's, and the frozen clock ties `recordedAt`. */
const answers = (debt: Debt) => db.memberMoneyEvent.findMany({ where: { eventKey: { startsWith: memberMoneyEventKeys.refundAnswer(debt.refundId) } }, orderBy: { eventKey: "asc" },
  select: { eventKey: true, origin: true, actorMemberId: true, sourceKind: true, sourceIdentity: true, journal: { select: { reversedBy: { select: { event: { select: { origin: true, actorMemberId: true } } } }, applications: { select: { amountCents: true } } } } } });
const cash = (debt: Debt) => db.memberMoneyEvent.findUnique({ where: { eventKey: memberMoneyEventKeys.refund(debt.refundId) }, select: { journal: { select: { reversedBy: { select: { id: true } }, applications: { select: { id: true } } } } } });
const events = (debt: Debt) => db.memberMoneyEvent.count({ where: { journal: { lines: { some: { bookingId: debt.id } } } } });
/** What the debt's family has funded, paid and reserved; and the journal's caps, which must hold after every step. */
async function family(debt: Debt) {
  const state = await db.$transaction((tx) => readMemberMoneyApplicationState(tx, debt.id));
  expect(memberMoneyConservationProblems(state)).toEqual([]);
  return memberMoneyApplicationTotals(state).families.get(memberMoneyEventKeys.refundObligation("cancellation", debt.id)) ?? { funded: 0, paid: 0, reserved: 0 };
}
const answered = async (debt: Debt) => {
  expect(await census(debt)).toEqual([]);
  expect(await family(debt)).toMatchObject({ funded: OWED, paid: OWED, reserved: 0 });
};
const unanswered = async (debt: Debt) => {
  expect(await census(debt)).toEqual(["UNAPPLIED_CARD_REFUND"]);
  expect(await family(debt)).toMatchObject({ funded: 0, paid: 0, reserved: 0 });
  // The cash itself is never moved by an answer: R12 stands once, applied to nothing.
  expect(await cash(debt)).toEqual({ journal: { reversedBy: null, applications: [] } });
};

(RUN ? describe : describe.skip)("a dashboard refund's answer and the member-money journal, on PostgreSQL (#5535)", { timeout: 60_000 }, () => {
  beforeAll(async () => {
    const url = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
    assertSafeRaceDbUrl(url, "#5535 dashboard refund answers in the journal");
    process.env.DATABASE_URL = url;
    ({ prisma: db } = await import("@/lib/prisma"));
    doors = await import("@/lib/member-money/doors");
    officer = await import("@/lib/card-refund-dashboard-answer-officer");
    store = await import("@/lib/card-refund-dashboard-answer-store");
    deadRow = await import("@/lib/card-refund-dead-row");
    ledgerSync = await import("@/lib/booking-ledger-settlement-sync");
    transactions = await import("@/lib/payment-transactions");
    recovery = await import("@/lib/payment-recovery");
    inlineSettle = await import("@/lib/pre-persisted-refund-settle");
    clubFormat = await import("@/lib/club-format-settings");
    const rows = await db.$queryRaw<Array<{ finished_at: Date | null }>>`
      SELECT "finished_at" FROM "_prisma_migrations" WHERE "migration_name" IN (${LEDGER_MIGRATION}, ${CUTOFF_MIGRATION})`;
    if (rows.length !== 2 || rows.some((row) => row.finished_at === null)) {
      throw new Error("The race database lacks the refund ledger migrations: run prisma migrate deploy against it first.");
    }
    refundCreatedSeconds = Math.max(...rows.map((row) => Math.floor(row.finished_at!.getTime() / 1000))) + 3_600;
    await cleanHistories(db, PREFIX);
    await seedHistoryFixtures(db, PREFIX);
  }, 60_000);
  afterEach(() => resetStripeRaceHooks());
  afterAll(async () => {
    if (db) await cleanHistories(db, PREFIX);
  }, 60_000);

  it("the automatic answer applies the refund to its debt in the run that records the answer, once", async () => {
    const debt = await owedCardRefund({ status: "PENDING", attempts: 0 });
    await record(debt);
    await unanswered(debt); // the recorder alone: R12 posted unapplied, and the census lists it
    expect(await answers(debt)).toEqual([]);

    expect((await settle(debt))?.adoptedByOperation.get(debt.operationId)).toEqual([{ refundId: debt.refundId, sliceIndex: 0 }]);
    expect(await answers(debt)).toMatchObject([{ eventKey: memberMoneyEventKeys.refundAnswer(debt.refundId), origin: "APP", actorMemberId: null,
      sourceKind: "REFUND", sourceIdentity: debt.refundId, journal: { reversedBy: null, applications: [{ amountCents: OWED }] } }]);
    await answered(debt);
    expect(await cash(debt)).toEqual({ journal: { reversedBy: null, applications: [] } });

    // A redelivery of the webhook, and a later recorder run on the payment, post nothing more.
    const posted = await events(debt);
    await record(debt);
    await settle(debt);
    await record(debt);
    expect(await events(debt)).toBe(posted);
  });

  it("an officer's answer applies it in the officer's own transaction; Undo reverses that answer once and leaves the cash; answering again applies it again", async () => {
    const debt = await owedCardRefund({ status: "FAILED", attempts: 5 });
    await record(debt);
    await db.cardRefundDashboardAnswer.create({ data: { paymentId: debt.paymentId, paymentTransactionId: debt.row.id, stripeRefundId: debt.refundId, amountCents: OWED, answered: false, source: "automatic" } });
    await unanswered(debt);

    await officerAnswers(debt);
    expect(await answers(debt)).toMatchObject([{ eventKey: memberMoneyEventKeys.refundAnswer(debt.refundId), origin: "OFFICER", actorMemberId: names.officerId, journal: { reversedBy: null } }]);
    await answered(debt);

    await undo(debt);
    expect(await answers(debt)).toMatchObject([{ journal: { reversedBy: { event: { origin: "OFFICER", actorMemberId: names.officerId } } } }]);
    await unanswered(debt);
    // Undo runs once: the officer's second click is refused, and a later recorder run neither reverses nor re-answers.
    await expect(undo(debt)).rejects.toMatchObject({ status: 409 });
    const posted = await events(debt);
    await record(debt);
    await settle(debt);
    expect(await events(debt)).toBe(posted);
    await unanswered(debt);

    await officerAnswers(debt);
    const again = await answers(debt);
    expect(again.map((answer) => answer.journal?.reversedBy === null)).toEqual([false, true]);
    await answered(debt);
    await undo(debt);
    expect((await answers(debt)).map((answer) => answer.journal?.reversedBy === null)).toEqual([false, false]);
    await unanswered(debt);
  });

  it("an automatic answer an officer undoes is reversed the same way, and the debt can be reserved for a real send again", async () => {
    const debt = await owedCardRefund({ status: "FAILED", attempts: 5 });
    await record(debt);
    await settle(debt);
    await answered(debt);
    await undo(debt);
    await unanswered(debt);
    const send = () => db.$transaction((tx) => doors.reserveCardRefundSlice(tx, context, { paymentId: debt.paymentId, obligation: { scope: "cancellation", id: debt.id }, attemptKey: debt.key,
      senderKeyPrefix: `booking_cancel_refund_${debt.id}`, paymentTransactionId: debt.row.id, amountCents: OWED, planAttemptKeys: [debt.key] }));
    // The slice's key was never sent to Stripe, so the undone answer does not spend it.
    expect(await send()).toMatchObject({ outcome: "reserved", replayed: false });
    expect(await family(debt)).toMatchObject({ funded: OWED, paid: 0, reserved: OWED });
  });

  it("an officer's answer that it paid none of the debts applies nothing: the refund stays listed", async () => {
    const debt = await owedCardRefund({ status: "FAILED", attempts: 5 });
    await record(debt);
    await db.cardRefundDashboardAnswer.create({ data: { paymentId: debt.paymentId, paymentTransactionId: debt.row.id, stripeRefundId: debt.refundId, amountCents: OWED, answered: false, source: "automatic" } });
    await officerAnswers(debt, true);
    expect(await answers(debt)).toEqual([]);
    await unanswered(debt);
    await undo(debt);
    await unanswered(debt);
  });

  it("recording that it paid none reverses, in that transaction, an answer an older release undid without the journal", async () => {
    const debt = await owedCardRefund({ status: "FAILED", attempts: 5 });
    await record(debt);
    await settle(debt);
    await db.paymentRecoveryOperation.update({ where: { id: debt.operationId }, data: { allocationPlan: [{ paymentTransactionId: debt.row.id, amountCents: OWED }] } });
    await db.cardRefundDashboardAnswer.updateMany({ where: { stripeRefundId: debt.refundId }, data: { undoneAt: RAISED_AT } });
    await db.cardRefundDashboardAnswer.create({ data: { paymentId: debt.paymentId, paymentTransactionId: debt.row.id, stripeRefundId: debt.refundId, amountCents: OWED, answered: false, source: "automatic" } });
    await answered(debt); // the journal still says it paid the debt
    await officerAnswers(debt, true);
    await unanswered(debt);
  });

  it.each(["the next recorder run on the payment", "the owner's --reconcile"])("an answer already on record from before the journal followed it is applied by %s", async (run) => {
    const debt = await owedCardRefund({ status: "FAILED", attempts: 5 });
    await record(debt);
    await db.paymentRecoveryOperation.update({ where: { id: debt.operationId }, data: { allocationPlan: [{ paymentTransactionId: debt.row.id, amountCents: OWED, madeRefundId: debt.refundId }] } });
    await db.cardRefundDashboardAnswer.create({ data: { paymentId: debt.paymentId, paymentTransactionId: debt.row.id, stripeRefundId: debt.refundId, amountCents: OWED,
      answered: true, source: "automatic", paymentRecoveryOperationId: debt.operationId, sliceIndex: 0 } });
    await unanswered(debt);
    const reconcile = () => db.$transaction((tx) => reconcileMadeRefundReservations(tx, context, debt.paymentId));
    if (run === "the owner's --reconcile") expect(await reconcile()).toBe(1);
    else await record(debt);
    await answered(debt);
    expect(await answers(debt)).toHaveLength(1);
    expect(await reconcile()).toBe(0);
  });

  it("an answered refund Stripe later fails reverses its answer, its cash and its funding once, and the debt can be reserved again", async () => {
    const debt = await owedCardRefund({ status: "FAILED", attempts: 5 });
    await record(debt);
    await settle(debt);
    await undo(debt);
    await officerAnswers(debt); // the second answer is the one R13 must reverse
    await record(debt, "failed");
    expect((await answers(debt)).map((answer) => answer.journal?.reversedBy?.event.origin)).toEqual(["OFFICER", "STRIPE"]);
    expect((await cash(debt))?.journal?.reversedBy).not.toBeNull();
    expect(await family(debt)).toMatchObject({ funded: 0, paid: 0, reserved: 0 });
    expect(await census(debt)).toEqual([]);
    const posted = await events(debt);
    await record(debt, "failed");
    expect(await events(debt)).toBe(posted);
    expect(await db.$transaction((tx) => doors.reserveCardRefundSlice(tx, context, { paymentId: debt.paymentId, obligation: { scope: "cancellation", id: debt.id }, attemptKey: debt.key,
      senderKeyPrefix: `booking_cancel_refund_${debt.id}`, paymentTransactionId: debt.row.id, amountCents: OWED, planAttemptKeys: [debt.key] }))).toMatchObject({ outcome: "reserved" });
  });

  it("an answer the journal's caps refuse still stands on the debt, and leaves the journal whole with the refund listed", async () => {
    // The journal's debt is smaller than the slice, so funding the whole slice breaks the family cap.
    const debt = await owedCardRefund({ status: "FAILED", attempts: 5, faceCents: OWED - 1_000 });
    await record(debt);
    const posted = await events(debt);
    await settle(debt);
    expect(await db.cardRefundDashboardAnswer.count({ where: { stripeRefundId: debt.refundId, answered: true, undoneAt: null } })).toBe(1);
    expect(await events(debt)).toBe(posted);
    await unanswered(debt);
  });

  it("a dashboard refund answered to a slice before the inline send stops that send: the debt is not refunded twice, and the runner closes the row", async () => {
    // The cancel committed its row (PENDING, no attempt); the dashboard refund is answered to its slice before the send.
    const debt = await owedCardRefund({ status: "PENDING", attempts: 0 });
    await record(debt);
    await settle(debt);
    await answered(debt);

    const sent: string[] = [];
    stripeRaceHooks.refund = async (args) => {
      sent.push(args.idempotencyKey ?? "");
      return { id: `re_${debt.id}_own`, amount: args.amountCents, currency: "nzd", status: "succeeded", created: refundCreatedSeconds + 60, payment_intent: args.paymentIntentId, metadata: args.metadata };
    };
    stripeRaceHooks.listRefunds = async () => [listed(debt)];
    const format = await clubFormat.getClubFormat();
    const plan = [{ paymentTransactionId: debt.row.id, amountCents: OWED }];
    const attempt = await transactions.refundPaymentTransactions({ paymentId: debt.paymentId, amountCents: OWED, allocation: plan, idempotencyKeyPrefix: `booking_cancel_refund_${debt.id}`,
      obligation: { scope: "cancellation", id: debt.id }, format }).catch((error: unknown) => ({ error }));
    expect(sent).toEqual([]);
    expect(attempt).toMatchObject({ error: { name: "PartialRefundError", completedRefundCents: 0, cause: { name: "MemberMoneyReservationRefused" } } });
    await answered(debt);

    // The door settles its row as it always does: open, the refusal recorded on it, the slice still marked paid.
    if (!("error" in attempt)) throw new Error("the send was not refused");
    expect(await inlineSettle.settlePrePersistedCardRefundRow({ door: "cancellation", bookingId: debt.id, rowKeyOf: debt.id, plan, attempt, format })).toMatchObject({ outcome: "threw" });
    const row = () => db.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: debt.operationId } });
    expect(await row()).toMatchObject({ status: "PENDING", attempts: 0, allocationPlan: [{ paymentTransactionId: debt.row.id, amountCents: OWED, madeRefundId: debt.refundId }] });
    expect((await row()).lastError).toContain("reservation");
    expect(await db.auditLog.count({ where: { action: "booking-payment.card-refund.reservation-refused", targetId: debt.id } })).toBe(1);

    // The runner finds the slice paid, sends nothing and closes the row: it does not go on retrying.
    await db.paymentRecoveryOperation.update({ where: { id: debt.operationId }, data: { nextRetryAt: RAISED_AT } });
    expect(await recovery.runPaymentRecoveryOperationNow(debt.operationId, format)).toBe("succeeded");
    expect(sent).toEqual([]);
    expect((await row()).status).toBe("SUCCEEDED");
    await answered(debt);
  });
});
