import type { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { memberMoneyEventKeys, postMemberMoneyEvent, readBookingRefundCensus, reconcileMadeRefundReservations, releaseReservationByOperator } from "@/lib/member-money";
import { dashboardRefundRefusedAdvice } from "@/lib/dashboard-refund-match-note";
import { buildSupersededPaymentRefundRecoveryIdempotencyKey, cardRefundOperationRefundMetadata } from "@/lib/payment-recovery-keys";
import { readMemberMoneyApplicationState } from "@/lib/member-money/internal/application-read";
import { memberMoneyApplicationTotals, memberMoneyConservationProblems } from "@/lib/member-money/internal/application-state";
import { madeRefundIdsOfPlan } from "@/lib/refund-slice-evidence";
import { cleanHistories, createHistoryBooking, historyNames, seedHistoryFixtures } from "./support/booking-ledger-history";
import { createRaceMember, previewMerge } from "./support/member-merge-race";
import { memberMoneyTestContext, MEMBER_MONEY_TEST_TAX_ANCHOR } from "./support/member-money-fixtures";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { backendPid, untilBlockedBy } from "./support/race-lock-waits";
import { releaseOnDisconnect } from "./support/release-on-disconnect";
import { resetStripeRaceHooks, stripeRaceHooks } from "./support/stripe-race-double";
import { randomTestTag } from "./support/random-test-tag";

/**
 * #5535 (INV-PAY-176) with #4516 (Ledger M4c): what the member-money journal records when a Stripe dashboard refund is
 * answered onto a card refund debt, on main's real writers: the refund recorder, the automatic answer, the officer's
 * answer and Undo. Each case reads the journal and the refund census after every step, so a dashboard refund on record
 * as paying a debt can never go on standing as `UNAPPLIED_CARD_REFUND`. The last group undoes a match after the runner
 * closed its card refund: the debt is owed once, on a row of its own, in the app's figure and in the journal, and
 * nothing is sent.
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
const PREFIX = "race-5535j-";
const names = historyNames(PREFIX);
/** Fresh each run: a merge's journal event is keyed by its members, so fixed ids would meet the last run's merge. */
const MERGE_MEMBERS = `${PREFIX}${randomTestTag()}-`;
const context = memberMoneyTestContext();
const OWED = 8_000;
const RAISED_AT = new Date("2026-06-20T00:00:00.000Z");
const LEDGER_MIGRATION = "20260509090000_enrich_payment_refund_ledger";
const CUTOFF_MIGRATION = "20261115010000_card_refund_failed_later_cutoff";
/** After the migrations its writers read finished on this database. */
let refundCreatedSeconds = 0;
let db: PrismaClient;
/** Its own client, so the row it holds is never one the raced writers' pool could be waiting to borrow a connection for. */
let holderClient: PrismaClient;
let doors: typeof import("@/lib/member-money/doors");
let officer: typeof import("@/lib/card-refund-dashboard-answer-officer");
let store: typeof import("@/lib/card-refund-dashboard-answer-store");
let reconcileRun: typeof import("@/lib/refund-reservation-reconcile");
let deadRow: typeof import("@/lib/card-refund-dead-row");
let deadRowActions: typeof import("@/lib/card-refund-dead-row-actions");
let matches: typeof import("@/lib/dashboard-refund-matches");
let ledgerSync: typeof import("@/lib/booking-ledger-settlement-sync");
let transactions: typeof import("@/lib/payment-transactions");
let recovery: typeof import("@/lib/payment-recovery");
let inlineSettle: typeof import("@/lib/pre-persisted-refund-settle");
let clubFormat: typeof import("@/lib/club-format-settings");
let paidAnotherWay: typeof import("@/lib/card-refund-paid-another-way");
let paidTwice: typeof import("@/lib/card-refund-paid-twice");
let statusSync: typeof import("@/lib/card-refund-status-sync");
let netCollected: typeof import("@/lib/payment-net-collected");
let matchAlert: typeof import("@/lib/dashboard-refund-match-alert");
let heldBackReads: typeof import("@/lib/card-plan-held-back");
let voidScan: typeof import("@/lib/card-refund-void-scan");
let voidAnswer: typeof import("@/lib/card-refund-void-answer");
let onceEverOwedKey: typeof import("@/lib/admin-alert-once-replayable").onceEverOwedKey;
let sequence = 0;

type Debt = { id: string; paymentId: string; row: { id: string; stripePaymentIntentId: string }; operationId: string; key: string; refundId: string };

/**
 * A card payment cancelled owing 8000 back by card: R01, R06, R04 and R05 posted, and an open recovery row. It took
 * 10000 unless a case needs it to still hold enough to owe the 8000 again.
 */
async function owedCardRefund(row: { status: "PENDING" | "FAILED"; attempts: number; faceCents?: number; paidCents?: number; memberId?: string }): Promise<Debt> {
  const paidCents = row.paidCents ?? 10_000;
  const id = `${PREFIX}${++sequence}`;
  const where = { bookingId: id, lodgeId: names.lodgeId };
  const memberId = row.memberId ?? names.memberId;
  const debtor = { kind: "MEMBER" as const, memberId };
  const component = `booking:${id}:test`;
  await createHistoryBooking(db, { ...names, memberId }, id, { payment: { amountCents: paidCents, source: "STRIPE" } });
  await db.$transaction((tx) => postMemberMoneyEvent(tx, context, {
    kind: "CHARGE", eventKey: memberMoneyEventKeys.bookingCharge(id), origin: "APP", source: { kind: "BOOKING", id, version: "1" }, reason: "Synthetic R01",
    obligations: [{ key: memberMoneyEventKeys.bookingCharge(id), kind: "CHARGE", debtor, faceCents: paidCents, evidence: {} }],
    legs: [
      { type: "amount", account: "MEMBER_RECEIVABLE", side: "DEBIT", amountCents: paidCents, booking: where, debtor, obligationKey: memberMoneyEventKeys.bookingCharge(id), evidence: {} },
      { type: "revenue", account: "BOOKING_REVENUE", side: "CREDIT", grossCents: paidCents, booking: where, chargeIdentity: component, taxAnchorDate: MEMBER_MONEY_TEST_TAX_ANCHOR, evidence: {} },
    ] }));
  const paymentId = `${id}-payment`;
  const captured = await db.paymentTransaction.create({ data: { paymentId, source: "STRIPE", kind: "PRIMARY", status: "SUCCEEDED", amountCents: paidCents, stripePaymentIntentId: `${id}-capture` } });
  await db.$transaction((tx) => ledgerSync.syncBookingLedgerSettlements({ paymentId, store: tx }));
  await db.$transaction((tx) => doors.postBookingReceipts(tx, context, { paymentId, decision: { paymentIntentId: captured.stripePaymentIntentId!, collect: true } }));
  await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    await postMemberMoneyEvent(tx, context, { kind: "ADJUSTMENT", eventKey: memberMoneyEventKeys.cancellation(id, 0), origin: "APP",
      source: { kind: "BOOKING", id, version: "cancel" }, reason: "Synthetic R04",
      legs: [
        { type: "revenue", account: "BOOKING_REVENUE", side: "DEBIT", grossCents: paidCents, booking: where, chargeIdentity: component, evidence: {} },
        ...(paidCents > OWED ? [{ type: "revenue" as const, account: "BOOKING_REVENUE" as const, side: "CREDIT" as const, grossCents: paidCents - OWED, booking: where, chargeIdentity: component, taxAnchorDate: MEMBER_MONEY_TEST_TAX_ANCHOR, evidence: {} }] : []),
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
/** Another open debt of the payment's, its retries spent, as old as the first. */
const alsoOwed = async (debt: Debt, name: string): Promise<Debt> => {
  const { id } = await db.paymentRecoveryOperation.create({ data: { type: "REFUND_BOOKING_MODIFICATION", status: "FAILED", attempts: 5, bookingId: debt.id, paymentId: debt.paymentId, paymentIntentId: debt.row.stripePaymentIntentId,
    amountCents: OWED, allocationPlan: [{ paymentTransactionId: debt.row.id, amountCents: OWED }], idempotencyKey: `payment_recovery_modification_refund_${debt.id}_${name}`, nextRetryAt: null, createdAt: RAISED_AT } });
  return { ...debt, operationId: id };
};
/** The officer's Undo of the answer their screen shows: the live one, unless a case holds an older screen. */
const undo = async (debt: Debt, shown?: string) => {
  const live = await db.cardRefundDashboardAnswer.findFirst({ where: { stripeRefundId: debt.refundId, answered: true, undoneAt: null }, select: { id: true } });
  return officer.undoDashboardRefundAnswer({ operationId: debt.operationId, stripeRefundId: debt.refundId, answerId: shown ?? live?.id ?? "none", actingMemberId: names.officerId });
};

const census = async (debt: Debt) => (await db.$transaction((tx) => readBookingRefundCensus(tx, debt.paymentId))).map((finding) => finding.kind);
/** The refund's answers, first to last: a later one's key extends the first's, and the frozen clock ties `recordedAt`. */
const answers = (debt: Debt) => db.memberMoneyEvent.findMany({ where: { eventKey: { startsWith: memberMoneyEventKeys.refundAnswer(debt.refundId) } }, orderBy: { eventKey: "asc" },
  select: { eventKey: true, origin: true, actorMemberId: true, sourceKind: true, sourceIdentity: true, journal: { select: { reversedBy: { select: { event: { select: { origin: true, actorMemberId: true } } } }, applications: { select: { amountCents: true } } } } } });
const cash = (debt: Debt, refundId = debt.refundId) => db.memberMoneyEvent.findUnique({ where: { eventKey: memberMoneyEventKeys.refund(refundId) }, select: { journal: { select: { reversedBy: { select: { id: true } }, applications: { select: { id: true } } } } } });
/** Every event naming the booking or its refunds, a ZERO one with no lines included: what a broken savepoint leaves behind has none. */
const events = (debt: Debt) => db.memberMoneyEvent.count({ where: { OR: [{ eventKey: { contains: `${debt.id}_` } }, { eventKey: { contains: `${debt.id}|` } }, { eventKey: { endsWith: debt.id } }] } });
const takenBack = (attemptKey: string) => db.memberMoneyEvent.count({ where: { eventKey: memberMoneyEventKeys.refundUncollect(memberMoneyEventKeys.refundFunding(attemptKey)) } });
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
/** The app's own refund for the slice, whose reply was lost: found by the key Stripe returns with it. */
const recordLate = (debt: Debt) => transactions.recordStripeRefundsAgainstTransaction({ paymentId: debt.paymentId, paymentTransactionId: debt.row.id,
  refunds: [{ ...listed(debt), id: `re_${debt.id}_own`, metadata: { refundSliceKey: debt.key } }] });
/** The sender's reservation of the debt's slice, as it makes it before asking Stripe. */
const send = (debt: Debt) => db.$transaction((tx) => doors.reserveCardRefundSlice(tx, context, { paymentId: debt.paymentId, obligation: { scope: "cancellation", id: debt.id }, attemptKey: debt.key,
  senderKeyPrefix: `booking_cancel_refund_${debt.id}`, paymentTransactionId: debt.row.id, amountCents: OWED, planAttemptKeys: [debt.key] }));
/** An Undo by a release that left the journal alone. */
const undoneByOldRelease = async (debt: Debt) => {
  await db.paymentRecoveryOperation.update({ where: { id: debt.operationId }, data: { allocationPlan: [{ paymentTransactionId: debt.row.id, amountCents: OWED }] } });
  await db.cardRefundDashboardAnswer.updateMany({ where: { stripeRefundId: debt.refundId }, data: { undoneAt: RAISED_AT } });
};
/** Two writers queued on the held Payment (or recovery) row in this order, each seen waiting by `pg_blocking_pids`, then let go. */
async function raced(debt: Debt, first: () => Promise<unknown>, second: () => Promise<unknown>, on: "Payment" | "PaymentRecoveryOperation" = "Payment") {
  const queued: Promise<unknown>[] = [];
  await holderClient.$transaction(async (tx) => {
    if (on === "Payment") await tx.$queryRaw`SELECT "id" FROM "Payment" WHERE "id" = ${debt.paymentId} FOR UPDATE`;
    else await tx.$queryRaw`SELECT "id" FROM "PaymentRecoveryOperation" WHERE "id" = ${debt.operationId} FOR UPDATE`;
    const holder = await backendPid(tx);
    queued.push(first());
    queued[0]!.catch(() => {}); // its refusal is read below
    const ahead = await untilBlockedBy(db, [holder]);
    queued.push(second());
    queued[1]!.catch(() => {});
    await untilBlockedBy(db, [holder, ...ahead], 2);
  }, { timeout: 20_000, maxWait: 5_000 });
  return Promise.allSettled(queued);
}
/** What the app's own figure says the payment owes back, over all its rows. */
const appOwes = async (debt: Debt) => netCollected.refundsOwedOfCashParts(netCollected.getNetCollectedCashParts(
  await db.payment.findUniqueOrThrow({ where: { id: debt.paymentId }, select: deadRow.DEAD_CARD_REFUND_PAYMENT_SELECT })));
/** What the journal says the club owes the member, by account. */
const journalOwes = async (debt: Debt) => {
  const lines = await db.memberMoneyLine.findMany({ where: { bookingId: debt.id, account: { in: ["REFUND_PAYABLE", "MEMBER_RECEIVABLE"] } }, orderBy: { id: "asc" }, select: { account: true, side: true, amountCents: true } });
  const of = (account: string) => lines.reduce((cents, line) => (line.account === account ? cents + (line.side === "CREDIT" ? line.amountCents : -line.amountCents) : cents), 0);
  return { payable: of("REFUND_PAYABLE"), receivable: of("MEMBER_RECEIVABLE") };
};
/** The rows an Undo after the close raised for this booking, first to last. */
const owedAgain = (debt: Debt) => db.paymentRecoveryOperation.findMany({ where: { bookingId: debt.id, idempotencyKey: { startsWith: "card_refund_still_owed_answer-" } }, orderBy: { id: "asc" } });
const row = (id: string) => db.paymentRecoveryOperation.findUniqueOrThrow({ where: { id } });
const again = async (debt: Debt): Promise<Debt> => {
  const rows = await owedAgain(debt);
  expect(rows).toHaveLength(1);
  return { ...debt, operationId: rows[0]!.id };
};
/** The app matched the refund by itself and the runner closed the card refund, sending nothing. Room is left to owe it again. */
async function closedMatch(over: { paidCents?: number; memberId?: string } = {}): Promise<{ debt: Debt; sent: string[] }> {
  const debt = await owedCardRefund({ status: "PENDING", attempts: 0, paidCents: 20_000, ...over });
  await record(debt);
  await settle(debt);
  const sent: string[] = [];
  stripeRaceHooks.refund = async (args) => {
    sent.push(args.idempotencyKey ?? "");
    throw new Error("no case here may send a refund");
  };
  stripeRaceHooks.listRefunds = async () => [listed(debt)];
  await db.paymentRecoveryOperation.update({ where: { id: debt.operationId }, data: { nextRetryAt: RAISED_AT } });
  expect(await recovery.runPaymentRecoveryOperationNow(debt.operationId, await clubFormat.getClubFormat())).toBe("succeeded");
  expect((await row(debt.operationId)).status).toBe("SUCCEEDED");
  await answered(debt);
  expect(await appOwes(debt)).toBe(0);
  return { debt, sent };
}
const closeNothingLeft = (debt: Debt, ...stripeRefundIds: string[]) =>
  deadRowActions.closeCardRefundNothingLeftOwed({ operationId: debt.operationId, expectedStripeRefundIds: stripeRefundIds, actingMemberId: names.officerId });
/** What the member holds: the card refunds that stand, and the bank transfers an officer recorded. */
const memberGot = async (debt: Debt) => {
  const cards = await db.paymentRefund.aggregate({ where: { paymentId: debt.paymentId, status: "succeeded" }, _sum: { amountCents: true } });
  const banks = await db.manualRefundTask.aggregate({ where: { paymentId: debt.paymentId, status: "COMPLETED" }, _sum: { amountCents: true } });
  return (cards._sum.amountCents ?? 0) + (banks._sum.amountCents ?? 0);
};
/** A second card refund debt of the payment's, closed by the app's own refund, which Stripe can fail later. */
const paidBeside = async (debt: Debt, amountCents: number) => {
  const beside = await db.paymentRecoveryOperation.create({ data: { type: "REFUND_BOOKING_MODIFICATION", status: "PENDING", attempts: 1, bookingId: debt.id, paymentId: debt.paymentId, paymentIntentId: debt.row.stripePaymentIntentId,
    amountCents, allocationPlan: [{ paymentTransactionId: debt.row.id, amountCents }], idempotencyKey: `payment_recovery_modification_refund_${debt.id}_beside`, nextRetryAt: null, createdAt: RAISED_AT } });
  const made = { ...listed(debt), id: `re_${debt.id}_beside`, amount: amountCents, metadata: cardRefundOperationRefundMetadata(beside) };
  await transactions.recordStripeRefundsAgainstTransaction({ paymentId: debt.paymentId, paymentTransactionId: debt.row.id, refunds: [made] });
  await db.paymentRecoveryOperation.update({ where: { id: beside.id }, data: { status: "SUCCEEDED", succeededAt: new Date((refundCreatedSeconds + 3_600) * 1000) } });
  return { failsLater: () => statusSync.recordRefusedCardRefund({ ...made, status: "failed" } as never) };
};
const closeAnotherWay = async (debt: Debt, expectedOwedCents = OWED) =>
  paidAnotherWay.closeCardRefundPaidAnotherWay({ operationId: debt.operationId, amountCents: expectedOwedCents, paidBack: "full", expectedOwedCents, note: "Paid by bank transfer", actingMemberId: names.officerId });
/** Another charge of the payment's, taken `days` after its first (before it, when negative). */
const alsoTook = async (debt: Debt, name: string, amountCents: number, { days, source = "STRIPE" }: { days: number; source?: "STRIPE" | "INTERNET_BANKING" }) => {
  const first = await db.paymentTransaction.findUniqueOrThrow({ where: { id: debt.row.id } });
  const taken = await db.paymentTransaction.create({ data: { paymentId: debt.paymentId, source, kind: "ADDITIONAL", status: "SUCCEEDED", amountCents, stripePaymentIntentId: source === "STRIPE" ? `${debt.id}-${name}` : null,
    createdAt: new Date(first.createdAt.getTime() + days * 86_400_000) } });
  await db.$transaction((tx) => transactions.reconcilePaymentAggregates({ paymentId: debt.paymentId, store: tx }));
  return taken.id;
};
/** What each charge has given back, what the open card refunds hold on it, and what is free: the base a cancellation is sized on. */
const cashOn = async (debt: Debt) => {
  const held = await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    return heldBackReads.readCardPlanHeldBack(tx, debt.paymentId);
  });
  const charges = await db.paymentTransaction.findMany({ where: { paymentId: debt.paymentId } });
  const byId = Object.fromEntries(charges.map((charge) => [charge.id, { refunded: charge.refundedAmountCents, held: held.byTransaction.get(charge.id) ?? 0 }]));
  return { byId, freeCents: charges.reduce((sum, charge) => sum + charge.amountCents - charge.refundedAmountCents, 0) - heldBackReads.cardPlanHeldBackCents(held) };
};
/** The officers' alerts stored as owed for this refund's answers: one per automatic match, written by the match's own transaction. */
const owedMatchAlerts = async (where: { stripeRefundId: string } | { paymentId: { startsWith: string } }) => {
  const matched = await db.cardRefundDashboardAnswer.findMany({ where, select: { id: true } });
  return { key: { in: matched.map(({ id }) => onceEverOwedKey(`dashboard-refund-matched:${id}`)) } };
};
/** `cleanHistories`, after what only these cases write: the matches' owed alerts, a note's link, the merged pair and the admin who merged them. */
async function cleanup() {
  await db.alertCooldown.deleteMany({ where: await owedMatchAlerts({ paymentId: { startsWith: PREFIX } }) });
  await db.xeroObjectLink.deleteMany({ where: { localId: { startsWith: PREFIX } } });
  await cleanHistories(db, PREFIX);
  const members = { startsWith: PREFIX };
  await db.auditLog.deleteMany({ where: { OR: [{ memberId: members }, { actorMemberId: members }, { targetId: members }] } });
  await db.memberAccessRole.deleteMany({ where: { memberId: members } });
  await db.member.deleteMany({ where: { id: members } });
}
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
    const [{ PrismaClient: SeparatePrismaClient }, { createPrismaPgAdapter }] = await Promise.all([import("@prisma/client"), import("@/lib/prisma-adapter")]);
    holderClient = releaseOnDisconnect(new SeparatePrismaClient<Prisma.PrismaClientOptions>({ adapter: createPrismaPgAdapter(url) }));
    doors = await import("@/lib/member-money/doors");
    officer = await import("@/lib/card-refund-dashboard-answer-officer");
    store = await import("@/lib/card-refund-dashboard-answer-store");
    reconcileRun = await import("@/lib/refund-reservation-reconcile");
    deadRow = await import("@/lib/card-refund-dead-row");
    deadRowActions = await import("@/lib/card-refund-dead-row-actions");
    matches = await import("@/lib/dashboard-refund-matches");
    ledgerSync = await import("@/lib/booking-ledger-settlement-sync");
    transactions = await import("@/lib/payment-transactions");
    recovery = await import("@/lib/payment-recovery");
    inlineSettle = await import("@/lib/pre-persisted-refund-settle");
    clubFormat = await import("@/lib/club-format-settings");
    paidAnotherWay = await import("@/lib/card-refund-paid-another-way");
    paidTwice = await import("@/lib/card-refund-paid-twice");
    statusSync = await import("@/lib/card-refund-status-sync");
    netCollected = await import("@/lib/payment-net-collected");
    matchAlert = await import("@/lib/dashboard-refund-match-alert");
    heldBackReads = await import("@/lib/card-plan-held-back");
    voidScan = await import("@/lib/card-refund-void-scan");
    voidAnswer = await import("@/lib/card-refund-void-answer");
    ({ onceEverOwedKey } = await import("@/lib/admin-alert-once-replayable"));
    const rows = await db.$queryRaw<Array<{ finished_at: Date | null }>>`
      SELECT "finished_at" FROM "_prisma_migrations" WHERE "migration_name" IN (${LEDGER_MIGRATION}, ${CUTOFF_MIGRATION})`;
    if (rows.length !== 2 || rows.some((row) => row.finished_at === null)) {
      throw new Error("The race database lacks the refund ledger migrations: run prisma migrate deploy against it first.");
    }
    refundCreatedSeconds = Math.max(...rows.map((row) => Math.floor(row.finished_at!.getTime() / 1000))) + 3_600;
    await cleanup();
    await seedHistoryFixtures(db, PREFIX);
  }, 60_000);
  afterEach(() => resetStripeRaceHooks());
  afterAll(async () => {
    if (db) await cleanup();
    await holderClient?.$disconnect();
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
    const alerts = async () => db.alertCooldown.findMany({ where: await owedMatchAlerts({ stripeRefundId: debt.refundId }), select: { lastAlertedAt: true } });
    const owedAlerts = await alerts();
    expect(owedAlerts).toHaveLength(1);

    // A redelivery of the webhook, and a later recorder run on the payment, post and owe nothing more.
    const posted = await events(debt);
    await record(debt);
    await settle(debt);
    await record(debt);
    expect(await events(debt)).toBe(posted);
    expect(await alerts()).toEqual(owedAlerts);
  });

  it("the officers' alert is stored by the match's own transaction: one that rolls back leaves none", async () => {
    const key = onceEverOwedKey(`dashboard-refund-matched:${PREFIX}rolled-back`);
    await expect(db.$transaction(async (tx) => {
      await matchAlert.oweDashboardRefundMatchedAlerts(tx, [`${PREFIX}rolled-back`]);
      expect(await tx.alertCooldown.count({ where: { key } })).toBe(1);
      throw new Error("rolled back");
    })).rejects.toThrow("rolled back");
    expect(await db.alertCooldown.count({ where: { key } })).toBe(0);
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
    // The slice's key was never sent to Stripe, so the undone answer does not spend it.
    expect(await send(debt)).toMatchObject({ outcome: "reserved", replayed: false });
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
    await undoneByOldRelease(debt);
    await db.cardRefundDashboardAnswer.create({ data: { paymentId: debt.paymentId, paymentTransactionId: debt.row.id, stripeRefundId: debt.refundId, amountCents: OWED, answered: false, source: "automatic" } });
    expect(await family(debt)).toMatchObject({ paid: OWED }); // the journal still says it paid the debt, and the census says they disagree
    expect(await census(debt)).toEqual(["DASHBOARD_ANSWER_DISAGREES"]);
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

  it("the owner's --reconcile carries on past a payment that fails, names it, and catches up the one after it", async () => {
    const debt = await owedCardRefund({ status: "FAILED", attempts: 5 });
    await record(debt);
    await settle(debt);
    await undoneByOldRelease(debt);
    expect(await census(debt)).toEqual(["DASHBOARD_ANSWER_DISAGREES"]);
    const run = await reconcileRun.reconcileRefundReservations(context, [`${PREFIX}absent-1`, debt.paymentId, `${PREFIX}absent-2`]);
    expect(run).toEqual({ posted: 2, failed: [{ paymentId: `${PREFIX}absent-1`, error: expect.any(String) }, { paymentId: `${PREFIX}absent-2`, error: expect.any(String) }] });
    await unanswered(debt);
    expect(await reconcileRun.reconcileRefundReservations(context, [debt.paymentId])).toEqual({ posted: 0, failed: [] });
  });

  it("the recorder waits for the Payment row past Prisma's five-second default", async () => {
    const debt = await owedCardRefund({ status: "FAILED", attempts: 5 });
    let recording: Promise<unknown> | undefined;
    await holderClient.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Payment" WHERE "id" = ${debt.paymentId} FOR UPDATE`;
      recording = record(debt);
      recording.catch(() => {});
      await untilBlockedBy(db, [await backendPid(tx)]);
      await tx.$queryRaw`SELECT pg_sleep(6)::text`;
    }, { timeout: 20_000, maxWait: 5_000 });
    await recording;
    await unanswered(debt);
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
    expect(await send(debt)).toMatchObject({ outcome: "reserved" });
  });

  it("an answer the journal's caps refuse still stands on the debt, and leaves the journal whole with the refund listed", async () => {
    // The journal's debt is smaller than the slice, so funding the whole slice breaks the family cap.
    const debt = await owedCardRefund({ status: "FAILED", attempts: 5, faceCents: OWED - 1_000 });
    await record(debt);
    const posted = await events(debt);
    expect(posted).toBeGreaterThan(5); // the charge, its receipt, the cancel, the debt, the cash and their applications
    await settle(debt);
    expect(await takenBack(debt.key)).toBe(0);
    expect(await db.cardRefundDashboardAnswer.count({ where: { stripeRefundId: debt.refundId, answered: true, undoneAt: null } })).toBe(1);
    expect(await events(debt)).toBe(posted);
    await unanswered(debt);
  });

  it.each([["before the Undo", false], ["after the Undo", true], ["after Stripe fails the dashboard refund", true]] as const)(
    "the app's own refund, its reply lost, answers its debt when it turns up %s", async (order, endsFirst) => {
      const debt = await owedCardRefund({ status: "FAILED", attempts: 1 });
      await send(debt); // reserved and sent; Stripe's reply never came
      await record(debt);
      await settle(debt);
      await answered(debt);
      const ends = () => (order.includes("Undo") ? undo(debt) : record(debt, "failed"));
      if (endsFirst) await ends();
      await recordLate(debt);
      if (!endsFirst) {
        expect(await census(debt)).toEqual(["UNAPPLIED_CARD_REFUND"]); // two refunds, one debt: ours is the spare while the answer stands
        await ends();
      }
      expect(await family(debt)).toMatchObject({ funded: OWED, paid: OWED, reserved: 0 });
      expect(await cash(debt, `re_${debt.id}_own`)).toEqual({ journal: { reversedBy: null, applications: [] } });
      expect(await db.memberMoneyEvent.count({ where: { eventKey: memberMoneyEventKeys.refundAnswer(`re_${debt.id}_own`) } })).toBe(1);
      expect(await census(debt)).toEqual(order.includes("Undo") ? ["UNAPPLIED_CARD_REFUND"] : []); // the undone dashboard refund, which paid nothing
      const posted = await events(debt);
      await recordLate(debt);
      expect(await events(debt)).toBe(posted);
    });

  it("one --reconcile puts right a refund of ours recorded unapplied beside an answer an older release undid", async () => {
    const debt = await owedCardRefund({ status: "FAILED", attempts: 1 });
    await send(debt);
    await record(debt);
    await settle(debt);
    await recordLate(debt); // unapplied, its key kept only on its cash, as the old release's own send of a used key leaves it
    await undoneByOldRelease(debt);
    expect(await reconcileRun.reconcileRefundReservations(context, [debt.paymentId])).toEqual({ posted: 3, failed: [] });
    expect(await family(debt)).toMatchObject({ funded: OWED, paid: OWED, reserved: 0 });
    expect(await db.memberMoneyEvent.count({ where: { eventKey: memberMoneyEventKeys.refundAnswer(`re_${debt.id}_own`) } })).toBe(1);
    expect(await census(debt)).toEqual(["UNAPPLIED_CARD_REFUND"]); // the undone dashboard refund
  });

  it("two automatic answers queued on one Payment row post one answer", async () => {
    const debt = await owedCardRefund({ status: "PENDING", attempts: 0 });
    await record(debt);
    expect((await raced(debt, () => settle(debt), () => settle(debt))).map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(await db.cardRefundDashboardAnswer.count({ where: { stripeRefundId: debt.refundId } })).toBe(1);
    expect(await answers(debt)).toHaveLength(1);
    await answered(debt);
  });

  it.each(["the answer", "the sender"])("the automatic answer and the slice's own send, %s first: a send is refused after the answer, and reserved before it", async (first) => {
    const debt = await owedCardRefund({ status: "PENDING", attempts: 0 });
    await record(debt);
    const results = await (first === "the answer" ? raced(debt, () => settle(debt), () => send(debt)) : raced(debt, () => send(debt), () => settle(debt)));
    expect(results.map((r) => r.status)).toEqual(["fulfilled", first === "the answer" ? "rejected" : "fulfilled"]);
    if (results[1]!.status === "rejected") expect(results[1]!.reason).toMatchObject({ name: "MemberMoneyReservationRefused", message: expect.stringContaining(debt.refundId) });
    else expect(results[0]).toMatchObject({ value: { outcome: "reserved" } });
    await answered(debt); // either way the dashboard refund pays the debt, once
    expect(await answers(debt)).toHaveLength(1);
  });

  it.each(["the Undo", "the recorder"])("an Undo and the recorder saving the refund as failed, %s first, reverse its answer, cash and funding once", async (first) => {
    const debt = await owedCardRefund({ status: "FAILED", attempts: 5 });
    await record(debt);
    await settle(debt);
    const [undoing, failing] = [() => undo(debt), () => record(debt, "failed")];
    const results = await (first === "the Undo" ? raced(debt, undoing, failing) : raced(debt, failing, undoing));
    // The recorder releases the answer it saw fail, so an Undo that comes second has none left to undo.
    expect(results.map((r) => r.status)).toEqual(["fulfilled", first === "the Undo" ? "fulfilled" : "rejected"]);
    if (results[1]!.status === "rejected") expect(results[1]!.reason).toMatchObject({ status: 409 });
    expect((await answers(debt)).map((answer) => answer.journal?.reversedBy?.event.origin)).toEqual([first === "the Undo" ? "OFFICER" : "STRIPE"]);
    expect((await cash(debt))?.journal?.reversedBy).not.toBeNull();
    expect(await family(debt)).toMatchObject({ funded: 0, paid: 0, reserved: 0 });
    expect(await census(debt)).toEqual([]);
    expect(await send(debt)).toMatchObject({ outcome: "reserved" });
  });

  it.each([["the officer", "succeeded"], ["the recorder", "succeeded"], ["the officer", "failed"], ["the recorder", "failed"]])(
    "an officer's answer and the recorder, %s first with the refund %s, leave one answer or none", async (first, status) => {
      const debt = await owedCardRefund({ status: "FAILED", attempts: 5 });
      await record(debt);
      await db.cardRefundDashboardAnswer.create({ data: { paymentId: debt.paymentId, paymentTransactionId: debt.row.id, stripeRefundId: debt.refundId, amountCents: OWED, answered: false, source: "automatic" } });
      const [answering, recording] = [() => officerAnswers(debt), () => record(debt, status)];
      const results = await (first === "the officer" ? raced(debt, answering, recording) : raced(debt, recording, answering));
      expect(results.map((r) => r.status)).toEqual(["fulfilled", first === "the recorder" && status === "failed" ? "rejected" : "fulfilled"]);
      if (status === "succeeded") {
        expect(await answers(debt)).toHaveLength(1);
        await answered(debt);
        return;
      }
      expect((await answers(debt)).map((answer) => answer.journal?.reversedBy?.event.origin)).toEqual(first === "the officer" ? ["STRIPE"] : []);
      expect((await cash(debt))?.journal?.reversedBy).not.toBeNull();
      expect(await family(debt)).toMatchObject({ funded: 0, paid: 0, reserved: 0 });
      expect(await census(debt)).toEqual([]);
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

  // Lane round 2, M1: $80.00 owed, and the dashboard refund took the last $80.00 the payment held, or all but $30.00 of it.
  describe("an answer taken off a card refund that is still open, on a payment that holds too little to owe it", () => {
    const listedRow = async (debt: Debt) => (await paidAnotherWay.listDeadCardRefunds()).find((each) => each.operationId === debt.operationId);
    const asked = (debt: Debt) => db.cardRefundDashboardAnswer.create({ data: { paymentId: debt.paymentId, paymentTransactionId: debt.row.id, stripeRefundId: debt.refundId, amountCents: OWED, answered: false, source: "automatic" } });

    it.each(["an Undo", "an answer that it paid none"])("MUTATION: %s is refused when the row would owe nothing, writes nothing, and the row stays listed until Nothing left owed closes it", async (which) => {
      const debt = await owedCardRefund({ status: "FAILED", attempts: 5, paidCents: OWED });
      await record(debt);
      if (which === "an Undo") await settle(debt);
      else await asked(debt); // the app could not tell, so an officer is asked
      const read = async () => [await row(debt.operationId), await db.cardRefundDashboardAnswer.findMany({ where: { stripeRefundId: debt.refundId } }), await events(debt)];
      const before = await read();
      await expect(which === "an Undo" ? undo(debt) : officerAnswers(debt, true)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("Everything this payment took has already gone back") });
      expect(await read()).toEqual(before);
      expect(await listedRow(debt)).toMatchObject({ owedCents: 0 });

      await closeNothingLeft(debt, debt.refundId); // the exit, with the question still open
      expect((await row(debt.operationId)).status).toBe("SUCCEEDED");
      expect(await listedRow(debt)).toBeUndefined();
      expect([await appOwes(debt), await memberGot(debt)]).toEqual([0, OWED]);
    });

    it("is undone where the payment still holds $30.00: the row is listed at $30.00 and closes at $30.00", async () => {
      const debt = await owedCardRefund({ status: "FAILED", attempts: 5, paidCents: 11_000 });
      await record(debt);
      await settle(debt);
      await undo(debt);
      await officerAnswers(debt, true);
      expect(await listedRow(debt)).toMatchObject({ owedCents: 3_000 });
      await closeAnotherWay(debt, 3_000);
      expect((await row(debt.operationId)).status).toBe("SUCCEEDED");
      expect(await listedRow(debt)).toBeUndefined();
      expect([await appOwes(debt), await memberGot(debt)]).toEqual([0, 11_000]);
    });
  });

  describe("a match undone after its card refund closed", () => {
    it("is owed once in the app's figure and in the journal, on a row nothing sends; a repeat Undo and a replayed webhook change nothing", async () => {
      const { debt, sent } = await closedMatch();
      const [match] = await db.cardRefundDashboardAnswer.findMany({ where: { stripeRefundId: debt.refundId } });
      await undo(debt);

      expect(await appOwes(debt)).toBe(OWED);
      await unanswered(debt); // the debt stands unpaid; the refund's cash entry is untouched
      expect((await answers(debt)).map((answer) => answer.journal?.reversedBy?.event.origin)).toEqual(["OFFICER"]);
      expect(await row(debt.operationId)).toMatchObject({ status: "SUCCEEDED", allocationPlan: [{ paymentTransactionId: debt.row.id, amountCents: OWED, owedAgain: true }] });
      const owing = await again(debt);
      expect(await row(owing.operationId)).toMatchObject({ status: "PENDING", attempts: 5, nextRetryAt: null, amountCents: OWED, idempotencyKey: `card_refund_still_owed_answer-${match!.id}`,
        allocationPlan: [{ paymentTransactionId: debt.row.id, amountCents: OWED, undoneRefundId: debt.refundId, owedSince: RAISED_AT.toISOString(), madeByOperationId: debt.operationId }] });
      expect(await owed(owing)).toBe(OWED);
      expect(await db.auditLog.count({ where: { targetId: debt.id, action: "booking-payment.card-refund.dashboard-answer-undo", entityId: match!.id } })).toBe(1);

      const posted = await events(debt);
      await expect(undo(debt)).rejects.toMatchObject({ status: 409 });
      await record(debt);
      await settle(debt);
      const format = await clubFormat.getClubFormat();
      for (const id of [debt.operationId, owing.operationId]) expect(await recovery.runPaymentRecoveryOperationNow(id, format)).toBe("not-claimed");
      expect(await events(debt)).toBe(posted);
      expect(await owedAgain(debt)).toHaveLength(1);
      expect(await appOwes(debt)).toBe(OWED);
      expect(await db.cardRefundDashboardAnswer.findMany({ where: { stripeRefundId: debt.refundId, undoneAt: null } })).toMatchObject([{ answered: false, source: "undo" }]);
      await unanswered(debt);
      expect(sent).toEqual([]);
    });

    it("two officers undoing it at once: one does, the other is told so with a 409, and one row owes it", async () => {
      const { debt } = await closedMatch();
      const results = await raced(debt, () => undo(debt), () => undo(debt));
      expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
      expect((results[1] as PromiseRejectedResult).reason).toMatchObject({ status: 409, message: expect.stringContaining("undone it already") });
      expect(await owedAgain(debt)).toHaveLength(1);
      expect(await appOwes(debt)).toBe(OWED);
      expect((await answers(debt)).map((answer) => answer.journal?.reversedBy?.event.origin)).toEqual(["OFFICER"]);
      await unanswered(debt);
    });

    it("is refused while a runner's claim holds the card refund", async () => {
      const debt = await owedCardRefund({ status: "PENDING", attempts: 0, paidCents: 20_000 });
      await record(debt);
      await settle(debt);
      await db.paymentRecoveryOperation.update({ where: { id: debt.operationId }, data: { status: "PROCESSING", attempts: 1, processingStartedAt: RAISED_AT } });
      await expect(undo(debt)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("being sent") });
      expect(await db.cardRefundDashboardAnswer.count({ where: { stripeRefundId: debt.refundId, answered: true, undoneAt: null } })).toBe(1);
      await answered(debt);
    });

    it.each(["the runner", "the Undo"])("racing the runner on an open card refund, %s first: the loser changes nothing, and the money stays whole", async (first) => {
      const debt = await owedCardRefund({ status: "PENDING", attempts: 0, paidCents: 20_000 });
      await record(debt);
      await settle(debt);
      const sent: string[] = [];
      stripeRaceHooks.refund = async (args) => {
        sent.push(args.idempotencyKey ?? "");
        throw new Error("no case here may send a refund");
      };
      stripeRaceHooks.listRefunds = async () => [listed(debt)];
      await db.paymentRecoveryOperation.update({ where: { id: debt.operationId }, data: { nextRetryAt: RAISED_AT } });
      const format = await clubFormat.getClubFormat();
      // Each reads the row before it writes it, and queues on the row's write: the second's write is on a row that moved.
      const [running, undoing] = [() => recovery.runPaymentRecoveryOperationNow(debt.operationId, format), () => undo(debt)];
      const results = await (first === "the runner" ? raced(debt, running, undoing, "PaymentRecoveryOperation") : raced(debt, undoing, running, "PaymentRecoveryOperation"));
      if (first === "the runner") {
        expect(results).toMatchObject([{ value: "succeeded" }, { status: "rejected", reason: { status: 409 } }]);
        await answered(debt);
        expect(await db.cardRefundDashboardAnswer.count({ where: { stripeRefundId: debt.refundId, answered: true, undoneAt: null } })).toBe(1);
        await undo(debt); // the row has closed, so the officer's next Undo owes the debt on its own row
        expect(await owedAgain(debt)).toHaveLength(1);
      } else {
        expect(results).toMatchObject([{ status: "fulfilled" }, { value: "not-claimed" }]);
        expect(await owedAgain(debt)).toEqual([]); // the open row owes it itself, held
        expect(await row(debt.operationId)).toMatchObject({ status: "FAILED", allocationPlan: [{ paymentTransactionId: debt.row.id, amountCents: OWED }] });
      }
      expect(await appOwes(debt)).toBe(OWED);
      await unanswered(debt);
      expect(sent).toEqual([]);
    });

    it.each(["the Undo", "the failure"])("Stripe failing the refund beside the Undo, %s first, leaves one debt, never two", async (first) => {
      const { debt } = await closedMatch();
      const [undoing, failing] = [() => undo(debt), () => statusSync.recordRefusedCardRefund(listed(debt, "failed") as never)];
      const results = await (first === "the Undo" ? raced(debt, undoing, failing) : raced(debt, failing, undoing));
      expect(results.map((r) => r.status)).toEqual(["fulfilled", first === "the Undo" ? "fulfilled" : "rejected"]);
      expect(await owedAgain(debt)).toHaveLength(first === "the Undo" ? 1 : 0);
      expect(await db.paymentRecoveryOperation.count({ where: { idempotencyKey: `card_refund_failed_later_${debt.refundId}` } })).toBe(first === "the Undo" ? 0 : 1);
      expect(await appOwes(debt)).toBe(OWED);
      expect((await cash(debt))?.journal?.reversedBy).not.toBeNull();
      expect(await family(debt)).toMatchObject({ funded: 0, paid: 0, reserved: 0 });
      expect(await census(debt)).toEqual([]);
    });

    it("a mistaken Undo is put right by matching the refund to the new row, which can be undone again, before and after that row closes", async () => {
      const { debt } = await closedMatch();
      const matched = await db.cardRefundDashboardAnswer.findFirstOrThrow({ where: { stripeRefundId: debt.refundId, undoneAt: null } });
      await undo(debt);
      const owing = await again(debt);
      await officerAnswers(owing);
      expect(await appOwes(debt)).toBe(0);
      await answered(debt);
      // A screen opened before all that still shows the automatic match: it cannot undo the officer's own record.
      await expect(undo(owing, matched.id)).rejects.toMatchObject({ status: 409 });
      await answered(debt);

      await undo(owing); // the new row is open, so it owes the debt itself again
      expect(await owedAgain(debt)).toHaveLength(1);
      expect(await appOwes(debt)).toBe(OWED);
      await unanswered(debt);

      await officerAnswers(owing);
      await db.paymentRecoveryOperation.update({ where: { id: owing.operationId }, data: { status: "SUCCEEDED", succeededAt: RAISED_AT, nextRetryAt: null } });
      await undo(owing); // closed now, so a second row owes it
      expect(await owedAgain(debt)).toHaveLength(2);
      expect(await appOwes(debt)).toBe(OWED);
      await unanswered(debt);
      const last = (await owedAgain(debt)).find((each) => each.id !== owing.operationId)!;
      await officerAnswers({ ...debt, operationId: last.id });
      expect(await appOwes(debt)).toBe(0);
      await answered(debt); // the journal follows both Undos back to the debt first owed
    });

    it.each(["the match", "Paid another way"])("matching the refund to the new row and closing that row as paid another way at once, %s first: one is refused", async (first) => {
      const { debt } = await closedMatch();
      await undo(debt);
      const owing = await again(debt);
      const [matching, closing] = [() => officer.answerDashboardRefund({ operationId: owing.operationId, stripeRefundId: debt.refundId, actingMemberId: names.officerId, expectedOwedCents: OWED, paysNone: false }), () => closeAnotherWay(owing)];
      const results = await (first === "the match" ? raced(debt, matching, closing) : raced(debt, closing, matching));
      expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
      expect((results[1] as PromiseRejectedResult).reason).toMatchObject({ status: 409 });
      expect(await appOwes(debt)).toBe(0);
      expect(await family(debt)).toMatchObject({ funded: OWED, paid: OWED, reserved: 0 });
      expect(await db.manualRefundTask.count({ where: { bookingId: debt.id } })).toBe(first === "the match" ? 0 : 1);
    });

    it("paid another way, the new row writes its own Xero note for the whole amount beside the dashboard refund's", async () => {
      const { debt } = await closedMatch();
      await db.payment.update({ where: { id: debt.paymentId }, data: { xeroInvoiceId: `inv_${debt.id}` } });
      // The dashboard refund's own card note, queued when it was recorded, and written.
      const { enqueueXeroRefundCreditNoteOperation } = await import("@/lib/xero-operation-outbox");
      const { queueOperationId: cardNote } = await enqueueXeroRefundCreditNoteOperation(debt.paymentId, OWED, { refundMethod: "card" });
      await db.xeroSyncOperation.update({ where: { id: cardNote! }, data: { status: "SUCCEEDED", xeroObjectId: `cn_${debt.id}` } });
      await db.xeroObjectLink.create({ data: { localModel: "Payment", localId: debt.paymentId, xeroObjectType: "CREDIT_NOTE", xeroObjectId: `cn_${debt.id}`, role: "REFUND_CREDIT_NOTE", active: true, metadata: { amountCents: OWED } } });
      await undo(debt);
      expect((await closeAnotherWay(await again(debt))).xeroQueued).toBe("refund-note");
      const queued = await db.xeroSyncOperation.findMany({ where: { localModel: "Payment", localId: debt.paymentId, id: { not: cardNote! } } });
      expect(queued).toMatchObject([{ queueType: "REFUND_CREDIT_NOTE", requestPayload: { refundMethod: "internet-banking", refundAmountCents: OWED } }]);
      expect(await db.xeroSyncOperation.findUniqueOrThrow({ where: { id: cardNote! } })).toMatchObject({ status: "SUCCEEDED" });
      expect(await appOwes(debt)).toBe(0);
    });

    it("asks about a dashboard refund made after the close, on the new row; recording it there means the member is not owed twice", async () => {
      const { debt } = await closedMatch({ paidCents: 40_000 });
      const other = { ...debt, refundId: `re_${debt.id}_real` };
      const later = { ...listed(other), created: refundCreatedSeconds + 60 };
      await transactions.recordStripeRefundsAgainstTransaction({ paymentId: debt.paymentId, paymentTransactionId: debt.row.id, refunds: [later] });
      await store.settleListedDashboardRefunds({ paymentId: debt.paymentId, paymentTransactionId: debt.row.id, refunds: [listed(debt), later] });
      expect(await db.cardRefundDashboardAnswer.count({ where: { stripeRefundId: other.refundId } })).toBe(0); // nothing was open for it to pay
      stripeRaceHooks.listRefunds = async () => [listed(debt), later];
      // The Undo comes after both refunds: Stripe's times here follow the database's clock, which is ahead of the frozen one.
      const frozenNow = new Date();
      try {
        vi.setSystemTime(new Date((refundCreatedSeconds + 7_200) * 1000));
        await undo(debt);
      } finally {
        vi.setSystemTime(frozenNow);
      }
      expect(await db.cardRefundDashboardAnswer.findMany({ where: { paymentId: debt.paymentId, undoneAt: null }, orderBy: { stripeRefundId: "asc" } }))
        .toMatchObject([{ stripeRefundId: debt.refundId, answered: false }, { stripeRefundId: other.refundId, answered: false }]);
      expect(await appOwes(debt)).toBe(OWED); // asked, never matched by itself
      const owing = await again(debt);
      await officerAnswers({ ...owing, refundId: other.refundId });
      expect(await appOwes(debt)).toBe(0);
      expect(await family(debt)).toMatchObject({ funded: OWED, paid: OWED, reserved: 0 });
      expect(await owedAgain(debt)).toHaveLength(1);
    });

    // Stripe may list a refund before its webhook records it; only a recorded one tells the app if it later fails.
    it("asks about a refund the app has not recorded only once its webhook records it, and once more if the first ask lost a plan to the runner", async () => {
      const { debt } = await closedMatch({ paidCents: 40_000 });
      const other = { ...debt, refundId: `re_${debt.id}_real` };
      const later = { ...listed(other), created: refundCreatedSeconds + 60 };
      const askedAbout = () => db.cardRefundDashboardAnswer.count({ where: { stripeRefundId: other.refundId, undoneAt: null, answered: false } });
      stripeRaceHooks.listRefunds = async () => [listed(debt), later];
      const settles = vi.spyOn(store, "settleListedDashboardRefunds").mockRejectedValueOnce(new Error("Dashboard refund answer lost the plan claim (INV-PAY-176)"));
      const frozenNow = new Date();
      try {
        vi.setSystemTime(new Date((refundCreatedSeconds + 7_200) * 1000));
        await undo(debt);
        expect(settles.mock.calls.map(([input]) => input.refunds.map((refund) => refund.id))).toEqual([[debt.refundId], [debt.refundId]]);
      } finally {
        settles.mockRestore();
        vi.setSystemTime(frozenNow);
      }
      expect(await askedAbout()).toBe(0);
      await transactions.recordStripeRefundsAgainstTransaction({ paymentId: debt.paymentId, paymentTransactionId: debt.row.id, refunds: [later] });
      await store.settleListedDashboardRefunds({ paymentId: debt.paymentId, paymentTransactionId: debt.row.id, refunds: [listed(debt), later] });
      expect(await askedAbout()).toBe(1);
      expect(await appOwes(debt)).toBe(OWED);
    });

    // The runner's claim on another debt is written while the ask waits on that row, so the ask's own plan claim is lost.
    it("MUTATION: asks again after a real lost claim: the debt the runner took meanwhile is not matched, and its refund is a question", async () => {
      const { debt } = await closedMatch({ paidCents: 40_000 });
      const { type, bookingId, paymentId, paymentIntentId } = await row(debt.operationId);
      const beside = await db.paymentRecoveryOperation.create({ data: { type, bookingId, paymentId, paymentIntentId, status: "FAILED", attempts: 1, amountCents: 3_000, allocationPlan: [{ paymentTransactionId: debt.row.id, amountCents: 3_000 }],
        idempotencyKey: `payment_recovery_modification_refund_${debt.id}`, nextRetryAt: RAISED_AT, createdAt: RAISED_AT } });
      const second = { ...listed(debt), id: `re_${debt.id}_second`, amount: 3_000, created: refundCreatedSeconds + 60 };
      await transactions.recordStripeRefundsAgainstTransaction({ paymentId: debt.paymentId, paymentTransactionId: debt.row.id, refunds: [second] });
      let claimed: Promise<unknown> = Promise.resolve();
      stripeRaceHooks.listRefunds = async () => {
        await new Promise<void>((held, notHeld) => {
          claimed = holderClient.$transaction(async (tx) => {
            await tx.paymentRecoveryOperation.update({ where: { id: beside.id }, data: { status: "PROCESSING", attempts: 2 } });
            const holder = await backendPid(tx);
            held();
            await untilBlockedBy(db, [holder]);
          }, { timeout: 20_000, maxWait: 5_000 });
          claimed.catch(notHeld);
        });
        return [listed(debt), second];
      };
      const settles = vi.spyOn(store, "settleListedDashboardRefunds");
      try {
        await undo(debt);
        await claimed;
        expect(settles).toHaveBeenCalledTimes(2);
        await expect(settles.mock.results[0]!.value).rejects.toThrow("lost the plan claim");
      } finally {
        settles.mockRestore();
      }
      expect(await db.cardRefundDashboardAnswer.findMany({ where: { stripeRefundId: second.id } })).toMatchObject([{ answered: false, undoneAt: null }]);
      expect(await row(beside.id)).toMatchObject({ status: "PROCESSING", allocationPlan: [{ paymentTransactionId: debt.row.id, amountCents: 3_000 }] });
      expect(await owedAgain(debt)).toHaveLength(1);
    });

    // The listing can show a failure before its webhook does. That webhook's writer reads the refund's answer to find the
    // debt it paid, so the Undo's own read must not release it first: nobody would be owed the closed debt again.
    it("leaves a refund Stripe lists as failed to the writer that records the failure, which owes its closed debt again", async () => {
      const { debt } = await closedMatch({ paidCents: 40_000 });
      const other = { ...debt, refundId: `re_${debt.id}_other`, operationId: "" };
      const beside = await db.paymentRecoveryOperation.create({ data: { type: "REFUND_BOOKING_MODIFICATION", status: "FAILED", attempts: 5, bookingId: debt.id, paymentId: debt.paymentId, paymentIntentId: debt.row.stripePaymentIntentId,
        amountCents: OWED, allocationPlan: [{ paymentTransactionId: debt.row.id, amountCents: OWED }], idempotencyKey: `booking_modification_refund_recovery_${debt.id}`, nextRetryAt: null, createdAt: RAISED_AT } });
      other.operationId = beside.id;
      await record(other);
      await settle(other);
      await db.paymentRecoveryOperation.update({ where: { id: beside.id }, data: { status: "SUCCEEDED", succeededAt: new Date((refundCreatedSeconds + 3_600) * 1000) } });
      expect(await appOwes(debt)).toBe(0);

      stripeRaceHooks.listRefunds = async () => [listed(debt, "failed"), listed(other, "failed")];
      await undo(debt);
      const live = () => db.cardRefundDashboardAnswer.findMany({ where: { paymentId: debt.paymentId, undoneAt: null }, orderBy: { stripeRefundId: "asc" } });
      expect(await live()).toMatchObject([{ stripeRefundId: debt.refundId, answered: false }, { stripeRefundId: other.refundId, answered: true, paymentRecoveryOperationId: beside.id }]
        .sort((a, b) => a.stripeRefundId.localeCompare(b.stripeRefundId)));
      expect(await appOwes(debt)).toBe(OWED);

      await statusSync.recordRefusedCardRefund(listed(other, "failed") as never);
      expect(await db.paymentRecoveryOperation.count({ where: { idempotencyKey: `card_refund_failed_later_${other.refundId}` } })).toBe(1);
      expect(await appOwes(debt)).toBe(2 * OWED);
      await statusSync.recordRefusedCardRefund(listed(debt, "failed") as never); // the undone one: already owed again, so nothing more
      expect(await db.paymentRecoveryOperation.count({ where: { idempotencyKey: `card_refund_failed_later_${debt.refundId}` } })).toBe(0);
      expect(await appOwes(debt)).toBe(2 * OWED);
      expect(await live()).toEqual([]);
    });

    it("stands when Stripe can't be read afterwards", async () => {
      const { debt } = await closedMatch();
      stripeRaceHooks.listRefunds = async () => { throw new Error("Stripe is unreachable"); };
      await undo(debt);
      expect(await appOwes(debt)).toBe(OWED);
      expect(await owedAgain(debt)).toHaveLength(1);
    });

    it("is refused, changing nothing, when the app's own refund, its reply lost, turned up before the row closed", async () => {
      const debt = await owedCardRefund({ status: "FAILED", attempts: 1, paidCents: 40_000 });
      await send(debt);
      await record(debt);
      await settle(debt);
      await recordLate(debt);
      await db.paymentRecoveryOperation.update({ where: { id: debt.operationId }, data: { status: "SUCCEEDED", succeededAt: new Date((refundCreatedSeconds + 3_600) * 1000), nextRetryAt: null } });
      const posted = await events(debt);
      await expect(undo(debt)).rejects.toMatchObject({ status: 409, message: `Stripe refund re_${debt.id}_own, for the same amount on the same card payment, looks to have paid this card refund too, so the app will not owe it again. One refund can pay only one card refund: if another match names it too, count it for one of them. ${dashboardRefundRefusedAdvice(debt.refundId)}` });
      expect([await appOwes(debt), await events(debt), (await owedAgain(debt)).length]).toEqual([0, posted, 0]);
    });

    it("a listing read before Stripe failed the refund matches nothing once the failure is recorded", async () => {
      const debt = await owedCardRefund({ status: "FAILED", attempts: 5, paidCents: 20_000 });
      await record(debt, "failed");
      await settle(debt); // the older listing still says it was made
      expect(await db.cardRefundDashboardAnswer.count({ where: { stripeRefundId: debt.refundId } })).toBe(0);
      expect(await appOwes(debt)).toBe(OWED);
    });

    it("a refund recorded on the new row, failing after the old row's other half was paid another way, waits for a person", async () => {
      // One card refund of $80.00 and $50.00: the app matched the $80.00, an officer paid the $50.00 by bank and that closed the row.
      const { debt } = await closedMatch({ paidCents: 40_000 });
      const paid = { paymentTransactionId: debt.row.id, amountCents: 5_000 };
      await db.paymentRecoveryOperation.update({ where: { id: debt.operationId }, data: { amountCents: OWED + 5_000, allocationPlan: [{ paymentTransactionId: debt.row.id, amountCents: OWED, madeRefundId: debt.refundId }, paid] } });
      await db.manualRefundTask.create({ data: { bookingId: debt.id, paymentId: debt.paymentId, kind: "CANCELLED_BOOKING_HAND_BACK", status: "COMPLETED", amountCents: 5_000, raisedAmountCents: 5_000,
        occurrenceKey: `card-refund-paid-another-way:${debt.operationId}:no-xero-note`, reason: "Synthetic close" } });
      await undo(debt);
      const owing = await again(debt);
      await officerAnswers(owing);
      await db.paymentRecoveryOperation.update({ where: { id: owing.operationId }, data: { status: "SUCCEEDED", succeededAt: RAISED_AT, nextRetryAt: null } });
      await statusSync.recordRefusedCardRefund(listed(debt, "failed") as never);
      const raised = await db.paymentRecoveryOperation.findUniqueOrThrow({ where: { idempotencyKey: `card_refund_failed_later_${debt.refundId}` } });
      expect(raised).toMatchObject({ status: "PENDING", attempts: 5, amountCents: OWED });
    });

    it("MUTATION: a refund recorded on the new row, failing after a row raised for the old row's own failed refund was paid by bank, waits for a person", async () => {
      // One card refund of two $80.00 halves on one charge. The app's own request for one of them, its reply lost, names neither.
      const { debt } = await closedMatch({ paidCents: 40_000 });
      const mark = (madeRefundId: string) => ({ paymentTransactionId: debt.row.id, amountCents: OWED, madeRefundId });
      await db.paymentRecoveryOperation.update({ where: { id: debt.operationId }, data: { amountCents: 2 * OWED, allocationPlan: [mark(debt.refundId), mark(`re_${debt.id}_other`)] } });
      await undo(debt);
      const owing = await again(debt);
      await officerAnswers(owing);
      await db.paymentRecoveryOperation.update({ where: { id: owing.operationId }, data: { status: "SUCCEEDED", succeededAt: RAISED_AT, nextRetryAt: null } });
      const own = { ...listed(debt), id: `re_${debt.id}_own`, metadata: cardRefundOperationRefundMetadata(await row(debt.operationId)) };
      await transactions.recordStripeRefundsAgainstTransaction({ paymentId: debt.paymentId, paymentTransactionId: debt.row.id, refunds: [own] });
      await statusSync.recordRefusedCardRefund({ ...own, status: "failed" } as never);
      const held = await db.paymentRecoveryOperation.findUniqueOrThrow({ where: { idempotencyKey: `card_refund_failed_later_${own.id}` } });
      expect(held).toMatchObject({ status: "PENDING", attempts: 5 }); // either half could have sent it
      await db.paymentRecoveryOperation.update({ where: { id: held.id }, data: { status: "SUCCEEDED", succeededAt: new Date(), nextRetryAt: null } });
      await db.manualRefundTask.create({ data: { bookingId: debt.id, paymentId: debt.paymentId, kind: "CANCELLED_BOOKING_HAND_BACK", status: "COMPLETED", amountCents: OWED, raisedAmountCents: OWED,
        occurrenceKey: `card-refund-paid-another-way:${held.id}:no-xero-note`, reason: "Synthetic close" } });
      await statusSync.recordRefusedCardRefund(listed(debt, "failed") as never);
      expect(await db.paymentRecoveryOperation.findUniqueOrThrow({ where: { idempotencyKey: `card_refund_failed_later_${debt.refundId}` } })).toMatchObject({ status: "PENDING", attempts: 5, amountCents: OWED });
    });

    // F2 of the lane's review: the app's $80.00 failed later, the treasurer had already refunded $80.00 in Stripe.
    it("MUTATION: a mistaken 'paid none', undone, leaves the refund paying the debt it always paid, and the row closes", async () => {
      const debt = await owedCardRefund({ status: "PENDING", attempts: 1, paidCents: 40_000 });
      const made = { ...listed(debt), id: `re_${debt.id}_own`, metadata: { ...cardRefundOperationRefundMetadata(await row(debt.operationId)), refundSliceKey: debt.key } };
      await transactions.recordStripeRefundsAgainstTransaction({ paymentId: debt.paymentId, paymentTransactionId: debt.row.id, refunds: [made] });
      await db.paymentRecoveryOperation.update({ where: { id: debt.operationId }, data: { status: "SUCCEEDED", succeededAt: new Date((refundCreatedSeconds + 60) * 1000), nextRetryAt: null } });
      await statusSync.recordRefusedCardRefund({ ...made, status: "failed" } as never);
      const raised = await db.paymentRecoveryOperation.findUniqueOrThrow({ where: { idempotencyKey: `card_refund_failed_later_${made.id}` } });
      await db.paymentRecoveryOperation.update({ where: { id: raised.id }, data: { status: "FAILED", attempts: 5, nextRetryAt: null } });
      const failed = { ...debt, operationId: raised.id };
      expect(await appOwes(debt)).toBe(OWED);
      await record(debt);
      await settle(debt);
      expect(await appOwes(debt)).toBe(0);

      await officerAnswers(failed, true);
      expect(await appOwes(debt)).toBe(OWED);
      await undo(failed);
      expect(await db.cardRefundDashboardAnswer.findMany({ where: { stripeRefundId: debt.refundId, undoneAt: null } })).toMatchObject([{ answered: false, source: "automatic" }]);
      expect(await appOwes(debt)).toBe(0);
      await settle(debt); // still a question: the app never matches it by itself again
      expect(await db.cardRefundDashboardAnswer.count({ where: { stripeRefundId: debt.refundId, answered: true, undoneAt: null } })).toBe(0);
      await closeNothingLeft(failed, debt.refundId);
      expect([await appOwes(debt), await memberGot(debt)]).toEqual([0, OWED]); // $80.00 once
    });

    it("MUTATION: a 'paid none' undone after a match was undone still pays nothing by its amount", async () => {
      const { debt } = await closedMatch();
      await undo(debt);
      const owing = await again(debt);
      await officerAnswers(owing, true);
      await undo(owing);
      expect(await db.cardRefundDashboardAnswer.findMany({ where: { stripeRefundId: debt.refundId, undoneAt: null } })).toMatchObject([{ answered: false, source: "undo" }]);
      expect(await appOwes(debt)).toBe(OWED);
    });

    // F3: "Paid another way" is refused beside a refund Stripe failed later, so the Undo must not raise a row nobody can close.
    it("MUTATION: is refused, changing nothing, while a refund Stripe failed later is on the payment; the list says so first", async () => {
      const { debt } = await closedMatch({ paidCents: 40_000 });
      const beside = await paidBeside(debt, 1_000);
      const [match] = await db.cardRefundDashboardAnswer.findMany({ where: { stripeRefundId: debt.refundId } });
      expect(await matches.readDashboardRefundMatch(match!.id)).toMatchObject({ undoRefusal: null });
      await beside.failsLater();
      const refusal = "A refund that Stripe failed later is on this payment, so the app could not let you close the debt again.";
      expect(await matches.readDashboardRefundMatch(match!.id)).toMatchObject({ undoRefusal: refusal });
      const before = [await events(debt), await row(debt.operationId)];
      await expect(undo(debt)).rejects.toMatchObject({ status: 409, message: `${refusal} ${dashboardRefundRefusedAdvice(debt.refundId)}` });
      expect([await events(debt), await row(debt.operationId)]).toEqual(before);
      expect(await owedAgain(debt)).toEqual([]);
      expect(await appOwes(debt)).toBe(1_000);
    });

    it("MUTATION: a refund Stripe fails after the Undo keeps the row from closing, and the refusal says not to pay twice", async () => {
      const { debt } = await closedMatch({ paidCents: 40_000 });
      const beside = await paidBeside(debt, 1_000);
      await undo(debt);
      const owing = await again(debt);
      await beside.failsLater();
      await expect(closeAnotherWay(owing)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("If you have already paid the member, do not pay it a second time because it is still listed: tell whoever looks after the site.") });
      expect(await appOwes(debt)).toBe(OWED + 1_000);
      expect(await db.manualRefundTask.count({ where: { paymentId: debt.paymentId } })).toBe(0);
    });

    // #6010 (INV-ADDPAY-069): the row an Undo raises owes a debt, but the dashboard refund it came off still stands, so nothing failed at Stripe.
    describe("beside a card refund's voided Xero credit note", () => {
      const noteId = (debt: Debt, name: string) => `${debt.id}-${name}`;
      const heldOn = async (debt: Debt) => (await voidScan.listCardRefundVoidsToAnswer()).filter((each) => each.paymentId === debt.paymentId).map(({ linkId, heldCents }) => ({ linkId, heldCents }));
      const noneNeeded = (debt: Debt) => voidAnswer.answerVoidedCardRefundNote({ linkId: noteId(debt, "voided"), expectedHeldCents: OWED, actingMemberId: names.officerId, answer: "none-needed", reason: "The treasurer corrected it in the accounts" });
      /** The $80.00 dashboard refund's note voided, and a live one for the $10.00 beside it: a failed card refund would refuse "None is needed". */
      const voidedNote = async () => {
        const { debt } = await closedMatch({ paidCents: 40_000 });
        await paidBeside(debt, 1_000);
        for (const [name, amountCents, active] of [["voided", OWED, false], ["live", 1_000, true]] as const) {
          await db.xeroObjectLink.create({ data: { id: noteId(debt, name), localModel: "Payment", localId: debt.paymentId, xeroObjectType: "CREDIT_NOTE", xeroObjectId: noteId(debt, name), xeroObjectNumber: `CN-${name}`, role: "REFUND_CREDIT_NOTE",
            active, metadata: { amountCents, status: active ? "AUTHORISED" : "VOIDED" } } });
        }
        expect(await heldOn(debt)).toEqual([{ linkId: noteId(debt, "voided"), heldCents: OWED }]);
        await undo(debt);
        return { debt, owing: await again(debt) };
      };

      it("MUTATION: the Undo leaves the amount waiting on the note alone, and \"None is needed\" is taken: the new row is no failed refund", async () => {
        const { debt, owing } = await voidedNote();
        expect(await heldOn(debt)).toEqual([{ linkId: noteId(debt, "voided"), heldCents: OWED }]);
        await expect(noneNeeded(debt)).resolves.toMatchObject({ answer: "none-needed", amountCents: OWED });
        expect(await heldOn(debt)).toEqual([]);
        // The answer moves no money: the $80.00 is still owed, once, and closes as before.
        expect([await appOwes(debt), await owed(owing)]).toEqual([OWED, OWED]);
        await closeAnotherWay(owing);
        expect([await appOwes(debt), await memberGot(debt)]).toEqual([0, 2 * OWED + 1_000]); // the undone refund was for something else
      });

      it("a refund recorded on the new row that Stripe then fails is one: the amount stands, and \"None is needed\" waits until the row is settled", async () => {
        const { debt, owing } = await voidedNote();
        const second = { ...owing, refundId: `re_${debt.id}_second` };
        await record(second);
        await settle(second); // the payment's one open debt, of its exact amount: matched
        expect(await appOwes(debt)).toBe(0);
        await record(second, "failed");
        expect(await appOwes(debt)).toBe(OWED);
        expect(await heldOn(debt)).toEqual([{ linkId: noteId(debt, "voided"), heldCents: OWED }]);
        await expect(noneNeeded(debt)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("A card refund on this payment failed") });
        expect(await heldOn(debt)).toEqual([{ linkId: noteId(debt, "voided"), heldCents: OWED }]);
      });
    });

    // F4: two $80.00 debts and one $80.00 refund. Undoing the match would have $240.00 paid where $160.00 is owed.
    it("MUTATION: the list warns of another card refund of the same amount, and not of the row an Undo already moved", async () => {
      const { debt } = await closedMatch({ paidCents: 40_000 });
      const [match] = await db.cardRefundDashboardAnswer.findMany({ where: { stripeRefundId: debt.refundId } });
      expect(await matches.readDashboardRefundMatch(match!.id)).toMatchObject({ equalDebt: false });
      const { type, bookingId, paymentId, paymentIntentId } = await row(debt.operationId);
      await db.paymentRecoveryOperation.create({ data: { type, bookingId, paymentId, paymentIntentId, status: "FAILED", attempts: 5, amountCents: OWED, allocationPlan: [{ paymentTransactionId: debt.row.id, amountCents: OWED }],
        idempotencyKey: `payment_recovery_modification_refund_${debt.id}`, nextRetryAt: null, createdAt: RAISED_AT } });
      expect(await matches.readDashboardRefundMatch(match!.id)).toMatchObject({ equalDebt: true, undoRefusal: null });
      expect(await matches.listDashboardRefundMatches()).toEqual(expect.arrayContaining([expect.objectContaining({ answerId: match!.id, equalDebt: true })]));
    });

    // K3: a refund Stripe lists that the app has not recorded, or that was refused, could be the one that paid the debt.
    it.each(["not recorded yet", "refused"])("MUTATION: matches no refund by itself while an equal one Stripe lists is %s", async (state) => {
      const { debt } = await closedMatch({ paidCents: 40_000 });
      // Another card refund of $30.00 is open on the charge, and Stripe lists two refunds of $30.00.
      const { type, bookingId, paymentId, paymentIntentId } = await row(debt.operationId);
      const beside = await db.paymentRecoveryOperation.create({ data: { type, bookingId, paymentId, paymentIntentId, status: "FAILED", attempts: 5, amountCents: 3_000, allocationPlan: [{ paymentTransactionId: debt.row.id, amountCents: 3_000 }],
        idempotencyKey: `payment_recovery_modification_refund_${debt.id}`, nextRetryAt: null, createdAt: RAISED_AT } });
      const at = (id: string, seconds: number, status = "succeeded") => ({ ...listed(debt, status), id: `re_${debt.id}_${id}`, amount: 3_000, created: refundCreatedSeconds + seconds });
      const [second, third] = [at("second", 60), at("third", 120, state === "refused" ? "failed" : "succeeded")];
      await transactions.recordStripeRefundsAgainstTransaction({ paymentId: debt.paymentId, paymentTransactionId: debt.row.id, refunds: [second] });
      stripeRaceHooks.listRefunds = async () => [listed(debt), second, third];
      await undo(debt);
      expect(await db.cardRefundDashboardAnswer.findMany({ where: { stripeRefundId: second.id } })).toMatchObject([{ answered: false }]);
      expect(await db.cardRefundDashboardAnswer.count({ where: { stripeRefundId: third.id } })).toBe(0);
      expect((await row(beside.id)).allocationPlan).toEqual([{ paymentTransactionId: debt.row.id, amountCents: 3_000 }]);
    });

    // K4: a late charge's refund the app has asked Stripe for has only a reservation until Stripe answers.
    it("MUTATION: is refused while a late charge's refund on its way back takes what the payment holds, and goes ahead once it is let go", async () => {
      const { debt } = await closedMatch(); // took 200.00, gave back 80.00: 120.00 left, and 80.00 to owe
      const attemptKey = `late_capture_refund_${debt.id}`;
      const reserved = await db.$transaction((tx) => doors.reserveCardRefundSlice(tx, context, { paymentId: debt.paymentId, obligation: { scope: "capture-return", id: debt.row.stripePaymentIntentId, ensureFaceCents: 5_000 },
        attemptKey, senderKeyPrefix: attemptKey, paymentTransactionId: debt.row.id, amountCents: 5_000, planAttemptKeys: [attemptKey] }));
      expect(reserved).toMatchObject({ outcome: "reserved" });
      await expect(undo(debt)).rejects.toMatchObject({ status: 409, message: `This payment has too little left to owe this amount as well as its other refunds, so the app cannot owe it to the member again. ${dashboardRefundRefusedAdvice(debt.refundId)}` });
      expect(await appOwes(debt)).toBe(0);
      const { id: reservationId } = await db.memberMoneyRefundReservation.findUniqueOrThrow({ where: { attemptKey } });
      await db.$transaction((tx) => releaseReservationByOperator(tx, context, { reservationId }));
      await undo(debt);
      expect(await appOwes(debt)).toBe(OWED);
    });

    // The debt's own charge is empty, so the bank transfer comes out of another: never out of cash another card refund still has to send.
    it.each([["older", -1, 1, 3_000], ["newer", 1, -1, 0]])("MUTATION: paid by bank, the new row leaves alone what another card refund still owes on the %s charge", async (_, owingDays, freeDays, sparedCents) => {
      const { debt } = await closedMatch({ paidCents: 8_100 }); // the dashboard refund took 80.00 of it
      const owingCharge = await alsoTook(debt, "owing", 8_000, { days: owingDays });
      const freeCharge = await alsoTook(debt, "free", 8_000, { days: freeDays });
      await undo(debt);
      const { type, bookingId, paymentId, paymentIntentId } = await row(debt.operationId);
      await db.paymentRecoveryOperation.create({ data: { type, bookingId, paymentId, paymentIntentId, status: "FAILED", attempts: 5, amountCents: 5_000, allocationPlan: [{ paymentTransactionId: owingCharge, amountCents: 5_000 }],
        idempotencyKey: `payment_recovery_modification_refund_${debt.id}`, nextRetryAt: null, createdAt: RAISED_AT } });
      expect((await cashOn(debt)).freeCents).toBe(3_100); // 241.00 taken, 80.00 gone, 80.00 and 50.00 owed
      await closeAnotherWay(await again(debt));
      expect(await cashOn(debt)).toEqual({ freeCents: 3_100, byId: { [debt.row.id]: { refunded: 8_100, held: 0 }, [owingCharge]: { refunded: sparedCents, held: 5_000 }, [freeCharge]: { refunded: 7_900 - sparedCents, held: 0 } } });
      expect([await appOwes(debt), await memberGot(debt)]).toEqual([5_000, 2 * OWED]);
    });

    // A late charge goes back whole or not at all, on its own charge: the debt takes the bank transfer's cash, then the oldest card charge's.
    it("MUTATION: holds nothing on a late card charge, and paying it by bank writes nothing there", async () => {
      const { debt } = await closedMatch({ paidCents: 8_100 });
      const bank = await alsoTook(debt, "bank", 12_000, { days: 1, source: "INTERNET_BANKING" });
      await undo(debt);
      const late = await alsoTook(debt, "late", 5_000, { days: 2 });
      expect((await cashOn(debt)).byId).toEqual({ [debt.row.id]: { refunded: 8_000, held: 100 }, [bank]: { refunded: 0, held: 7_900 }, [late]: { refunded: 0, held: 0 } });
      await closeAnotherWay(await again(debt));
      expect((await cashOn(debt)).byId).toEqual({ [debt.row.id]: { refunded: 8_100, held: 0 }, [bank]: { refunded: 7_900, held: 0 }, [late]: { refunded: 0, held: 0 } });
      expect([await appOwes(debt), await memberGot(debt)]).toEqual([0, 2 * OWED]);
    });

    it("does not count the undone refund as paying an equal debt beside it", async () => {
      const { debt } = await closedMatch({ paidCents: 40_000 });
      await db.paymentRecoveryOperation.create({ data: { type: "REFUND_BOOKING_MODIFICATION", status: "FAILED", attempts: 5, bookingId: debt.id, paymentId: debt.paymentId, paymentIntentId: debt.row.stripePaymentIntentId,
        amountCents: OWED, allocationPlan: [{ paymentTransactionId: debt.row.id, amountCents: OWED }], idempotencyKey: `booking_modification_refund_recovery_${debt.id}`, nextRetryAt: null, createdAt: RAISED_AT } });
      expect(await appOwes(debt)).toBe(OWED);
      await undo(debt);
      expect(await appOwes(debt)).toBe(2 * OWED);
    });

    it("after the member was merged into another, is owed once and the journal's debt stays whole", async () => {
      const [duplicate, survivor] = [`${MERGE_MEMBERS}duplicate`, `${MERGE_MEMBERS}survivor`];
      const admin = `${MERGE_MEMBERS}admin`;
      await createRaceMember(db, admin, { role: "ADMIN", canLogin: true, accessRoles: { create: { role: "ADMIN" } } });
      await createRaceMember(db, duplicate);
      await createRaceMember(db, survivor);
      const { debt } = await closedMatch({ memberId: duplicate });
      await (await previewMerge(survivor, duplicate, admin))();
      expect(await db.booking.findUniqueOrThrow({ where: { id: debt.id }, select: { memberId: true } })).toEqual({ memberId: survivor });
      await undo(debt);
      expect(await appOwes(debt)).toBe(OWED);
      await unanswered(debt);
      await closeAnotherWay(await again(debt));
      expect(await appOwes(debt)).toBe(0);
      expect(await family(debt)).toMatchObject({ paid: OWED, reserved: 0 });
    });

    // F1 of the lane's review: the app's own earlier refund for the debt, its reply lost, is recorded and fails after the
    // Undo moved the debt. $400.00 paid, $80.00 owed, one dashboard refund of $80.00 that an officer says paid none of it.
    describe("the app's own earlier refund, first recorded after the Undo", () => {
      /** As the runner sent it: its own metadata, and the key of the slice it was for unless a case drops that evidence. */
      const own = async (debt: Debt, over: { status?: string; unkeyed?: boolean } = {}) => ({ ...listed(debt, over.status), id: `re_${debt.id}_own`,
        metadata: { ...cardRefundOperationRefundMetadata(await row(debt.operationId)), ...(over.unkeyed ? {} : { refundSliceKey: debt.key }) } });
      const recordOwn = async (debt: Debt, over: { unkeyed?: boolean } = {}) =>
        transactions.recordStripeRefundsAgainstTransaction({ paymentId: debt.paymentId, paymentTransactionId: debt.row.id, refunds: [await own(debt, over)] });
      const failOwn = async (debt: Debt, over: { unkeyed?: boolean } = {}) => statusSync.recordRefusedCardRefund(await own(debt, { ...over, status: "failed" }) as never);
      const failTold = async (debt: Debt) => {
        const refunds = [await own(debt, { status: "failed" })];
        return db.$transaction((tx) => transactions.recordStripeRefundsAgainstTransaction({ paymentId: debt.paymentId, paymentTransactionId: debt.row.id, refunds, store: tx }));
      };
      const raisedFor = (debt: Debt) => db.paymentRecoveryOperation.findMany({ where: { idempotencyKey: `card_refund_failed_later_re_${debt.id}_own` } });
      const stillOwedRows = (debt: Debt) => db.paymentRecoveryOperation.findMany({ where: { bookingId: debt.id, idempotencyKey: { startsWith: "card_refund_still_owed_" } }, orderBy: { id: "asc" } });
      let frozenNow: Date;
      beforeEach(() => { frozenNow = new Date(); });
      afterEach(() => { vi.setSystemTime(frozenNow); });
      /** In real order: Stripe made both refunds, the card refund closed, then the Undo. `undoneFirst`: the Undo reads as before them. */
      const undone = async (undoneFirst = false) => {
        const { debt, sent } = await closedMatch({ paidCents: 40_000 });
        if (!undoneFirst) {
          await db.paymentRecoveryOperation.update({ where: { id: debt.operationId }, data: { succeededAt: new Date((refundCreatedSeconds + 3_600) * 1000) } });
          vi.setSystemTime(new Date((refundCreatedSeconds + 7_200) * 1000));
        }
        await undo(debt);
        const owing = await again(debt);
        await officerAnswers(owing, true); // the dashboard refund paid none of these debts
        expect(await appOwes(debt)).toBe(OWED);
        return { debt, owing, sent };
      };
      const closePart = (debt: Debt, cents: number) => paidAnotherWay.closeCardRefundPaidAnotherWay({ operationId: debt.operationId, amountCents: cents, paidBack: "partial", rest: "still-owed",
        expectedOwedCents: OWED, note: "Part paid by bank transfer", actingMemberId: names.officerId });

      it.each([["", false], [", even one that counted on that row by its amount", true]])("MUTATION: raises nothing more while the row the Undo raised still owes it%s", async (_, undoneFirst) => {
        const { debt, owing } = await undone(undoneFirst);
        const before = (await row(owing.operationId)).allocationPlan as object[];
        await recordOwn(debt, { unkeyed: true });
        // As an earlier release recorded it, with no mark on the new row.
        await db.paymentRecoveryOperation.update({ where: { id: owing.operationId }, data: { allocationPlan: before } });
        await failOwn(debt, { unkeyed: true });
        expect(await raisedFor(debt)).toEqual([]);
        expect(await appOwes(debt)).toBe(OWED);
        await closeAnotherWay(owing);
        expect([await appOwes(debt), await memberGot(debt)]).toEqual([0, 2 * OWED]); // $160.00: the refund for something else, and this debt once
      });

      it("MUTATION: waits for a person, never sent, once that row was paid by bank", async () => {
        const { debt, owing, sent } = await undone();
        await closeAnotherWay(owing);
        await recordOwn(debt);
        await failOwn(debt);
        const [raised, ...more] = await raisedFor(debt);
        expect(more).toEqual([]);
        expect(raised).toMatchObject({ status: "PENDING", attempts: 5, amountCents: OWED, lastError: expect.stringContaining("or one raised for the same debt, was closed") });
        expect(await recovery.runPaymentRecoveryOperationNow(raised!.id, await clubFormat.getClubFormat())).toBe("not-claimed");
        expect(sent).toEqual([]);
        expect(await memberGot(debt)).toBe(2 * OWED);
      });

      // Lane round 2, K3: the officer's bank transfer and the recorder meet on the Payment row.
      it.each(["the recorder", "Paid another way"])("racing Paid another way on the row the Undo raised, %s first: the debt is paid once, or listed as paid twice", async (first) => {
        const { debt, owing, sent } = await undone();
        const closing = () => closeAnotherWay(owing);
        // Each reads the time once it holds the Payment row, so the second's is later. The recorder moves the frozen clock on itself, holding
        // that row: moved on when the close returns, the clock could still read the close's own time to a recorder its commit had let go.
        const recordingLater = async () => {
          const refunds = [await own(debt)];
          await db.$transaction(async (tx) => {
            await transactions.lockPaymentForRefundedTotal(tx, debt.paymentId);
            vi.setSystemTime(new Date((refundCreatedSeconds + 7_260) * 1000));
            await transactions.recordStripeRefundsAgainstTransaction({ paymentId: debt.paymentId, paymentTransactionId: debt.row.id, refunds, store: tx });
          }, { timeout: 20_000, maxWait: 5_000 });
        };
        const results = await (first === "the recorder" ? raced(debt, () => recordOwn(debt), closing) : raced(debt, closing, recordingLater));
        const twice = (await paidTwice.listCardRefundsPaidTwice()).filter((each) => each.bookingId === debt.id);
        if (first === "the recorder") {
          expect(results).toMatchObject([{ status: "fulfilled" }, { status: "rejected", reason: { status: 409 } }]); // told before the bank transfer is on record
          expect((await row(owing.operationId))).toMatchObject({ status: "PENDING", allocationPlan: [{ madeRefundId: `re_${debt.id}_own` }] });
          expect([twice, await memberGot(debt)]).toEqual([[], 2 * OWED]);
        } else {
          expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
          expect(twice).toEqual([expect.objectContaining({ operationId: owing.operationId, paidAnotherWayCents: OWED, refundedByCardCents: OWED })]);
          expect(await memberGot(debt)).toBe(3 * OWED);
        }
        expect([await appOwes(debt), sent]).toEqual([0, []]);
      });

      // Lane round 2, M2: D closed on the dashboard refund, E was paid by bank, and only then was the app's own refund for D recorded.
      it.each([["", false], [", without its slice's key", true]])("MUTATION: paid the debt, though its amount counts on an equal one paid by bank before it was recorded: the Undo is refused and names it%s", async (_, unkeyed) => {
        const { debt, sent } = await closedMatch({ paidCents: 40_000 });
        const other = await alsoOwed(debt, "other");
        const at = (seconds: number) => new Date((refundCreatedSeconds + seconds) * 1000);
        await db.paymentRecoveryOperation.update({ where: { id: debt.operationId }, data: { succeededAt: at(3_600) } });
        vi.setSystemTime(at(7_200));
        await closeAnotherWay(other);
        vi.setSystemTime(at(10_800));
        await recordOwn(debt, { unkeyed });
        const before = [await row(debt.operationId), await row(other.operationId), await events(debt)];
        // The other row then reads as paid twice, by bank and by that refund: the refusal says not to recover it.
        expect((await paidTwice.listCardRefundsPaidTwice()).filter((each) => each.bookingId === debt.id)).toMatchObject([{ operationId: other.operationId, refundedByCardCents: OWED }]);
        await expect(undo(debt)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(new RegExp(`re_${debt.id}_own.*do not ask the member for that money`)) });
        expect([await row(debt.operationId), await row(other.operationId), await events(debt)]).toEqual(before);
        // $160.00 for the two debts and $80.00 for something else: nothing more is owed.
        expect([await owedAgain(debt), await appOwes(debt), await memberGot(debt), sent]).toEqual([[], 0, 3 * OWED, []]);
      });

      it("MUTATION: paid the debt, still open and matched, though its amount counts on a newer equal one paid by bank before it was recorded: the Undo leaves it paid by that refund", async () => {
        const debt = await owedCardRefund({ status: "FAILED", attempts: 5, paidCents: 40_000 });
        await record(debt);
        await settle(debt);
        const other = await alsoOwed(debt, "other");
        await db.paymentRecoveryOperation.update({ where: { id: other.operationId }, data: { createdAt: new Date(RAISED_AT.getTime() + 60_000) } });
        expect((await row(debt.operationId)).allocationPlan).toMatchObject([{ madeRefundId: debt.refundId }]);
        vi.setSystemTime(new Date((refundCreatedSeconds + 7_200) * 1000));
        await closeAnotherWay(other);
        vi.setSystemTime(new Date((refundCreatedSeconds + 10_800) * 1000));
        await recordOwn(debt);
        const twice = async () => (await paidTwice.listCardRefundsPaidTwice()).filter((each) => each.bookingId === debt.id);
        expect(await twice()).toMatchObject([{ operationId: other.operationId }]);
        await undo(debt);
        expect((await row(debt.operationId)).allocationPlan).toMatchObject([{ madeRefundId: `re_${debt.id}_own` }]);
        // $160.00 for the two debts and $80.00 for something else: nothing more is owed, and nobody is asked to pay any back.
        expect([await appOwes(debt), await memberGot(debt), await twice()]).toEqual([0, 3 * OWED, []]);
      });

      it("MUTATION: is refused where marking that refund would make a third equal debt, paid by its own late refund, read as owed", async () => {
        const debt = await owedCardRefund({ status: "FAILED", attempts: 5, paidCents: 50_000 });
        await record(debt);
        await settle(debt);
        const [third, other] = [await alsoOwed(debt, "third"), await alsoOwed(debt, "other")];
        for (const [each, seconds] of [[third, -60], [other, 60]] as const) await db.paymentRecoveryOperation.update({ where: { id: each.operationId }, data: { createdAt: new Date(RAISED_AT.getTime() + seconds * 1000) } });
        vi.setSystemTime(new Date((refundCreatedSeconds + 7_200) * 1000));
        await closeAnotherWay(other);
        vi.setSystemTime(new Date((refundCreatedSeconds + 10_800) * 1000));
        await recordOwn(debt);
        await transactions.recordStripeRefundsAgainstTransaction({ paymentId: debt.paymentId, paymentTransactionId: debt.row.id,
          refunds: [{ ...listed(debt), id: `re_${debt.id}_third`, created: refundCreatedSeconds + 60, metadata: cardRefundOperationRefundMetadata(await row(third.operationId)) }] });
        expect(await appOwes(debt)).toBe(0);
        const before = [await row(debt.operationId), await row(third.operationId), await row(other.operationId), await events(debt)];
        await expect(undo(debt)).rejects.toMatchObject({ status: 409, message: expect.stringContaining(`re_${debt.id}_own`) });
        expect([await row(debt.operationId), await row(third.operationId), await row(other.operationId), await events(debt)]).toEqual(before);
        // $240.00 for the three debts and $80.00 for something else: nothing more is owed.
        expect([await appOwes(debt), await memberGot(debt)]).toEqual([0, 4 * OWED]);
      });

      // Lane round 2, M3: the row an Undo raises names the row it came off, for the version before. Here that is no re-send of it.
      it.each(["still open", "paid by bank"])("MUTATION: another part of the same card refund, its own refund failing after the Undo, is still sent again by itself, the row the Undo raised %s", async (state) => {
        const debt = await owedCardRefund({ status: "FAILED", attempts: 5, paidCents: 40_000 });
        await db.paymentRecoveryOperation.update({ where: { id: debt.operationId }, data: { amountCents: OWED + 2_000, allocationPlan: [{ paymentTransactionId: debt.row.id, amountCents: OWED }, { paymentTransactionId: debt.row.id, amountCents: 2_000 }] } });
        const part = { ...(await own(debt, { unkeyed: true })), amount: 2_000 };
        await transactions.recordStripeRefundsAgainstTransaction({ paymentId: debt.paymentId, paymentTransactionId: debt.row.id, refunds: [part] });
        await record(debt);
        await settle(debt);
        await db.paymentRecoveryOperation.update({ where: { id: debt.operationId }, data: { status: "SUCCEEDED", succeededAt: new Date((refundCreatedSeconds + 3_600) * 1000) } });
        vi.setSystemTime(new Date((refundCreatedSeconds + 7_200) * 1000));
        await undo(debt);
        const owing = await again(debt);
        expect(await row(owing.operationId)).toMatchObject({ amountCents: OWED, allocationPlan: [{ madeByOperationId: debt.operationId }] });
        if (state === "paid by bank") await closeAnotherWay(owing);
        await statusSync.recordRefusedCardRefund({ ...part, status: "failed" } as never);
        expect(await raisedFor(debt)).toMatchObject([{ status: "PENDING", attempts: 0, amountCents: 2_000 }]);
        expect(await appOwes(debt)).toBe((state === "still open" ? OWED : 0) + 2_000);
      });

      it.each(["still open", "paid by bank"])("MUTATION: follows the debt on through a part close too, the last row %s", async (last) => {
        const { debt, owing, sent } = await undone();
        await closePart(owing, 3_000);
        const rest = (await stillOwedRows(debt)).find((each) => each.id !== owing.operationId)!;
        expect(rest).toMatchObject({ status: "PENDING", attempts: 5, amountCents: 5_000 });
        if (last === "paid by bank") await closeAnotherWay({ ...debt, operationId: rest.id }, 5_000);
        vi.setSystemTime(new Date((refundCreatedSeconds + 10_800) * 1000)); // an hour after the bank transfer
        await recordOwn(debt);
        await failOwn(debt);
        const raised = await raisedFor(debt);
        if (last === "paid by bank") {
          expect(raised).toMatchObject([{ status: "PENDING", attempts: 5 }]);
          expect(await recovery.runPaymentRecoveryOperationNow(raised[0]!.id, await clubFormat.getClubFormat())).toBe("not-claimed");
        } else {
          expect(raised).toEqual([]);
          expect(await appOwes(debt)).toBe(5_000);
          await closeAnotherWay({ ...debt, operationId: rest.id }, 5_000);
          expect(await appOwes(debt)).toBe(0);
        }
        expect(sent).toEqual([]);
        expect(await memberGot(debt)).toBe(2 * OWED);
      });

      it("MUTATION: waits for a person when another card refund that never moved could have sent it", async () => {
        const { debt, owing } = await undone();
        // A second edit of the same reason sends the same metadata, for the same amount, and has closed.
        const { type, bookingId, paymentId, paymentIntentId } = await row(debt.operationId);
        await db.paymentRecoveryOperation.create({ data: { type, bookingId, paymentId, paymentIntentId, status: "SUCCEEDED", attempts: 1, succeededAt: new Date((refundCreatedSeconds + 3_600) * 1000), amountCents: OWED,
          allocationPlan: [{ paymentTransactionId: debt.row.id, amountCents: OWED }], idempotencyKey: `booking_cancel_refund_recovery_${debt.id}_twin`, nextRetryAt: null, createdAt: RAISED_AT } });
        await recordOwn(debt, { unkeyed: true });
        expect((await row(owing.operationId)).allocationPlan).not.toMatchObject([{ madeRefundId: expect.any(String) }]); // it may have paid the other
        await failOwn(debt, { unkeyed: true });
        expect(await raisedFor(debt)).toMatchObject([{ status: "PENDING", attempts: 5, lastError: expect.stringContaining("may be owed there already") }]);
      });

      it("is owed and sent again as before when nothing moved the debt", async () => {
        const debt = await owedCardRefund({ status: "PENDING", attempts: 0, paidCents: 40_000 });
        await recordOwn(debt);
        await db.paymentRecoveryOperation.update({ where: { id: debt.operationId }, data: { status: "SUCCEEDED", succeededAt: new Date((refundCreatedSeconds + 3_600) * 1000), nextRetryAt: null } });
        await failOwn(debt);
        expect(await raisedFor(debt)).toMatchObject([{ status: "PENDING", attempts: 0, amountCents: OWED }]);
        expect(await appOwes(debt)).toBe(OWED);
      });

      it.each([["", false], [", without its slice's key", true]])("MUTATION: pays the row the Undo raised, which then closes with Nothing left owed; if it fails, that row owes it once more%s", async (_, unkeyed) => {
        const { debt, owing } = await undone();
        await recordOwn(debt, { unkeyed });
        expect(await appOwes(debt)).toBe(0);
        expect((await row(owing.operationId)).allocationPlan).toMatchObject([{ madeRefundId: `re_${debt.id}_own` }]);
        // The journal pays a debt only on the evidence of its slice's key, as for every card refund.
        expect(await family(debt)).toMatchObject({ funded: unkeyed ? 0 : OWED, paid: unkeyed ? 0 : OWED, reserved: 0 });
        const plan = (await row(owing.operationId)).allocationPlan;
        await recordOwn(debt, { unkeyed }); // a replayed webhook marks nothing twice
        expect((await row(owing.operationId)).allocationPlan).toEqual(plan);

        await failOwn(debt, { unkeyed });
        expect(await raisedFor(debt)).toEqual([]);
        expect(await appOwes(debt)).toBe(OWED);
        await closeAnotherWay(owing);
        expect([await appOwes(debt), await memberGot(debt)]).toEqual([0, 2 * OWED]);
      });

      // The member has the $80.00 by bank and on the card. The list of card refunds paid back twice says so, as for a row nothing moved.
      it.each([["whole", 0, false], ["whole", 0, true], ["part", 5_000, false]] as const)("MUTATION: is listed as paid twice when that row was paid by bank first, %s, %i cents left, without a slice key: %s", async (_, leftCents, unkeyed) => {
        const { debt, owing, sent } = await undone();
        if (leftCents === 0) await closeAnotherWay(owing);
        else await closePart(owing, OWED - leftCents);
        const listedTwice = async () => (await paidTwice.listCardRefundsPaidTwice()).filter((each) => each.bookingId === debt.id);
        expect(await listedTwice()).toEqual([]);
        vi.setSystemTime(new Date((refundCreatedSeconds + 10_800) * 1000)); // an hour after the bank transfer
        await recordOwn(debt, { unkeyed });
        const listing = [expect.objectContaining({ operationId: owing.operationId, paidAnotherWayCents: OWED - leftCents, refundedByCardCents: OWED })];
        expect(await listedTwice()).toEqual(listing);
        expect(await appOwes(debt)).toBe(leftCents);
        expect(await census(debt)).toEqual(expect.arrayContaining(["UNAPPLIED_CARD_REFUND"]));
        const closed = await row(owing.operationId);
        await recordOwn(debt, { unkeyed });
        expect(await row(owing.operationId)).toEqual(closed);

        // It then fails: the member has the bank transfer alone, and the app sends nothing.
        await failOwn(debt, { unkeyed });
        expect(await listedTwice()).toEqual([]);
        const raised = await raisedFor(debt);
        expect(raised).toMatchObject(leftCents === 0 ? [{ status: "PENDING", attempts: 5, amountCents: OWED }] : []);
        if (raised[0]) expect(await recovery.runPaymentRecoveryOperationNow(raised[0].id, await clubFormat.getClubFormat())).toBe("not-claimed");
        else expect(await appOwes(debt)).toBe(leftCents);
        expect([await memberGot(debt), sent]).toEqual([2 * OWED - leftCents, []]);
      });

      // The officer records the dashboard refund on the new row first, so the app's own refund finds no room there when it comes in.
      it.each(["open", "closed"])("MUTATION: recorded while a dashboard refund stood on the new row, it still counts once that match is undone, the row %s", async (state) => {
        const { debt, owing } = await undone();
        await undo(owing); // the "paid none" was a mistake
        await officerAnswers(owing);
        if (state === "closed") await closeNothingLeft(owing, debt.refundId);
        await recordOwn(debt);
        expect((await row(owing.operationId)).allocationPlan).toMatchObject([{ madeRefundId: debt.refundId }]);
        // The list holds the app's own matches; one it made on the new row reads the same.
        const [match] = await db.cardRefundDashboardAnswer.updateManyAndReturn({ where: { stripeRefundId: debt.refundId, undoneAt: null }, data: { source: "automatic" } });
        const own = `re_${debt.id}_own`;
        if (state === "closed") {
          const refusal = `Stripe refund ${own}, for the same amount on the same card payment, looks to have paid this card refund too, so the app will not owe it again. One refund can pay only one card refund: if another match names it too, count it for one of them.`;
          expect(await matches.readDashboardRefundMatch(match!.id)).toMatchObject({ undoRefusal: refusal });
          await expect(undo(owing)).rejects.toMatchObject({ status: 409, message: `${refusal} ${dashboardRefundRefusedAdvice(debt.refundId)}` }); // the row it came off is not an equal debt
        } else {
          expect(await matches.readDashboardRefundMatch(match!.id)).toMatchObject({ undoRefusal: null, alsoPaidBy: own, holdsLess: false, notClosable: false });
          await undo(owing);
          expect((await row(owing.operationId)).allocationPlan).toMatchObject([{ madeRefundId: own }]);
          await closeNothingLeft(owing, own);
        }
        expect(await family(debt)).toMatchObject({ funded: OWED, paid: OWED, reserved: 0 });
        expect(await census(debt)).toEqual(["UNAPPLIED_CARD_REFUND"]); // the other of the two refunds
        expect([await appOwes(debt), await memberGot(debt)]).toEqual([0, 2 * OWED]);
      });

      // The dashboard refund on the new row then fails, instead of being undone: the app's own refund had paid the debt.
      it.each([["", false, false], [", without its slice's key", true, false], [", first seen in the delivery that says so", false, true]])("MUTATION: recorded while a dashboard refund stood on the new row, it pays the debt once that refund fails%s", async (_, unkeyed, together) => {
        const { debt, owing, sent } = await undone();
        await undo(owing); // the "paid none" was a mistake
        await officerAnswers(owing);
        const failed = { ...listed(debt), status: "failed" };
        if (together) {
          await transactions.recordStripeRefundsAgainstTransaction({ paymentId: debt.paymentId, paymentTransactionId: debt.row.id, refunds: [await own(debt, { unkeyed }), failed] });
        } else {
          await recordOwn(debt, { unkeyed });
          await statusSync.recordRefusedCardRefund(failed as never);
        }
        const mine = `re_${debt.id}_own`;
        const after = await row(owing.operationId);
        expect(after).toMatchObject({ status: "PENDING", attempts: 5, allocationPlan: [{ madeRefundId: mine, failedRefundIds: [debt.refundId] }], lastError: expect.stringContaining(`Refund ${mine} had already paid`) });
        expect(await db.auditLog.count({ where: { entityId: debt.refundId, action: "booking-payment.card-refund.failed-later-not-resent" } })).toBe(1);
        expect(await raisedFor(debt)).toEqual([]);
        await statusSync.recordRefusedCardRefund(failed as never); // told again, it changes nothing
        expect(await row(owing.operationId)).toEqual(after);
        expect([await appOwes(debt), await memberGot(debt), sent]).toEqual([0, OWED, []]);
        if (!unkeyed) expect(await family(debt)).toMatchObject({ funded: OWED, paid: OWED, reserved: 0 });
        await closeNothingLeft(owing, mine);
        expect((await row(owing.operationId)).status).toBe("SUCCEEDED");
        expect(await census(debt)).toEqual(unkeyed ? expect.any(Array) : []);
      });

      // A dashboard refund for something else, first seen in the delivery that says the new row's one failed: nothing shows what it paid.
      it("MUTATION: a dashboard refund for something else is never taken as paying the debt when the new row's refund fails", async () => {
        const { debt, owing } = await undone();
        const [second, other] = ["second", "other"].map((name, index) => ({ ...listed(debt), id: `re_${debt.id}_${name}`, created: refundCreatedSeconds + 60 * index }));
        const record = (refunds: object[]) => transactions.recordStripeRefundsAgainstTransaction({ paymentId: debt.paymentId, paymentTransactionId: debt.row.id, refunds: refunds as never });
        await record([second!]);
        await store.settleListedDashboardRefunds({ paymentId: debt.paymentId, paymentTransactionId: debt.row.id, refunds: [second!] });
        expect((await row(owing.operationId)).allocationPlan).toMatchObject([{ madeRefundId: second!.id }]);
        await record([other!, { ...second!, status: "failed" }]);
        const [slice] = (await row(owing.operationId)).allocationPlan as object[];
        expect(slice).toMatchObject({ failedRefundIds: [second!.id] });
        expect(slice).not.toHaveProperty("madeRefundId");
        expect(await appOwes(debt)).toBe(OWED);
        await closeAnotherWay(owing);
        expect([await appOwes(debt), await memberGot(debt)]).toEqual([0, 3 * OWED]); // two dashboard refunds for other things, and this debt once
      });

      // Recorded beside the dashboard refund, then failed as well: it paid nothing after all.
      it("MUTATION: noted beside that refund, it pays nothing once it has failed too", async () => {
        const { debt, owing } = await undone();
        await undo(owing);
        await officerAnswers(owing);
        await recordOwn(debt);
        const noted = (await row(owing.operationId)).allocationPlan;
        expect(noted).toMatchObject([{ madeRefundId: debt.refundId, ownRefundIds: [`re_${debt.id}_own`] }]);
        await recordOwn(debt); // a replayed webhook changes nothing
        expect((await row(owing.operationId)).allocationPlan).toEqual(noted);
        await failOwn(debt);
        expect([await raisedFor(debt), await appOwes(debt)]).toEqual([[], 0]);
        // The delivery that says so is also the first to show a dashboard refund for something else: no stand-in for ours.
        await transactions.recordStripeRefundsAgainstTransaction({ paymentId: debt.paymentId, paymentTransactionId: debt.row.id,
          refunds: [{ ...listed(debt), id: `re_${debt.id}_other` }, { ...listed(debt), status: "failed" }] });
        expect((await row(owing.operationId)).allocationPlan).not.toMatchObject([{ madeRefundId: expect.any(String) }]);
        expect(await appOwes(debt)).toBe(OWED);
        await closeAnotherWay(owing);
        expect([await appOwes(debt), await memberGot(debt)]).toEqual([0, 2 * OWED]);
      });

      // Another debt of the same amount: by amount alone the app's own refund counts there, but its key says which debt it paid.
      it.each(["undone", "failed"])("MUTATION: noted beside that refund, it still pays this debt and not another of the same amount once that refund is %s", async (end) => {
        const { debt, owing } = await undone();
        await undo(owing);
        await officerAnswers(owing);
        await recordOwn(debt);
        const other = await alsoOwed(debt, "equal");
        expect([await owed(owing), await owed(other)]).toEqual([0, 0]);
        if (end === "undone") {
          const [match] = await db.cardRefundDashboardAnswer.updateManyAndReturn({ where: { stripeRefundId: debt.refundId, undoneAt: null }, data: { source: "automatic" } });
          expect(await matches.readDashboardRefundMatch(match!.id)).toMatchObject({ undoRefusal: null, alsoPaidBy: `re_${debt.id}_own`, owedElsewhereCents: OWED, holdsLess: false, notClosable: false });
          await undo(owing);
        } else {
          const { failedLaterDebts } = await db.$transaction((tx) => transactions.recordStripeRefundsAgainstTransaction({ paymentId: debt.paymentId, paymentTransactionId: debt.row.id, refunds: [listed(debt, "failed")], store: tx }));
          expect(failedLaterDebts).toMatchObject([{ outcome: "owed-on-held-row", operationId: other.operationId, amountCents: OWED, stripeRefundId: debt.refundId }]); // the officers are told, in the words for a stopped row
        }
        const [slice] = (await row(owing.operationId)).allocationPlan as object[];
        expect(slice).toMatchObject({ madeRefundId: `re_${debt.id}_own` });
        expect(slice).not.toHaveProperty("ownRefundIds");
        await recordOwn(debt); // a replayed webhook moves nothing
        expect([await owed(owing), await owed(other), await appOwes(debt)]).toEqual([0, OWED, OWED]);
        await closeNothingLeft(owing, `re_${debt.id}_own`);
        await closeAnotherWay(other);
        // Two debts, $80.00 each; undone, the dashboard refund was for something else.
        expect([await appOwes(debt), await memberGot(debt)]).toEqual([0, (end === "undone" ? 3 : 2) * OWED]);
      });

      // The same, its row closed on the dashboard refund before the mistake was seen: the app's own refund still paid it, so the other debt is owed.
      it.each([["", false], [", though the app's own refund fails after all", true]])("MUTATION: noted beside that refund, an Undo once the row has closed owes the other debt of the same amount%s", async (_, fails) => {
        const { debt, owing } = await undone();
        await undo(owing);
        await officerAnswers(owing);
        await recordOwn(debt);
        const other = await alsoOwed(debt, "equal");
        await closeNothingLeft(owing, debt.refundId);
        const [match] = await db.cardRefundDashboardAnswer.updateManyAndReturn({ where: { stripeRefundId: debt.refundId, undoneAt: null }, data: { source: "automatic" } });
        const mine = `re_${debt.id}_own`;
        expect(await matches.readDashboardRefundMatch(match!.id)).toMatchObject({ undoRefusal: null, alsoPaidBy: mine, owedElsewhereCents: OWED, equalDebt: true });
        await undo(owing);
        const paidRow = { ...debt, operationId: (await db.paymentRecoveryOperation.findUniqueOrThrow({ where: { idempotencyKey: `card_refund_still_owed_answer-${match!.id}` } })).id };
        expect(await row(paidRow.operationId)).toMatchObject({ status: "PENDING", attempts: 5, allocationPlan: [{ madeRefundId: mine, undoneRefundId: debt.refundId }], lastError: expect.stringContaining(`Stripe refund ${mine} had paid it too, so nothing is owed here`) });
        await recordOwn(debt); // a replayed webhook moves nothing
        expect([await owed(paidRow), await owed(other), await appOwes(debt)]).toEqual([0, OWED, OWED]);
        expect(await family(debt)).toMatchObject({ funded: OWED, paid: OWED, reserved: 0 });
        if (fails) {
          await failOwn(debt);
          expect([await raisedFor(debt), await owed(paidRow), await owed(other)]).toEqual([[], OWED, OWED]);
          await closeAnotherWay(paidRow);
        } else {
          await closeNothingLeft(paidRow, mine);
        }
        await closeAnotherWay(other);
        expect([await appOwes(debt), await memberGot(debt)]).toEqual([0, 3 * OWED]); // two debts, $80.00 each, and a dashboard refund for something else
      });

      // The other debt closed on the count of that refund: the refund is spent there, so this debt is owed.
      it.each(["open", "closed"])("MUTATION: an equal debt that closed on that refund has spent it, so an Undo owes this one, the row %s", async (state) => {
        const { debt, owing } = await undone();
        await undo(owing);
        await officerAnswers(owing);
        await recordOwn(debt);
        const other = await alsoOwed(debt, "equal");
        // As the runner closes a row it finds nothing left to send for: no mark says which refund paid it.
        await db.paymentRecoveryOperation.update({ where: { id: other.operationId }, data: { status: "SUCCEEDED", succeededAt: new Date(Date.now() + 1_000), lastError: null } });
        if (state === "closed") await closeNothingLeft(owing, debt.refundId);
        const live = await db.cardRefundDashboardAnswer.findFirstOrThrow({ where: { stripeRefundId: debt.refundId, answered: true, undoneAt: null } });
        await undo(owing);
        const owes = state === "open" ? owing : { ...debt, operationId: (await db.paymentRecoveryOperation.findUniqueOrThrow({ where: { idempotencyKey: `card_refund_still_owed_answer-${live.id}` } })).id };
        await recordOwn(debt); // listed again, it stays spent
        expect([await owed(owes), await appOwes(debt)]).toEqual([OWED, OWED]);
        await closeAnotherWay(owes);
        await recordOwn(debt);
        expect([await appOwes(debt), await memberGot(debt)]).toEqual([0, 3 * OWED]);
      });

      // Closed with a bank transfer for its other part, so with no mark: the same refund then failing owes that debt again.
      it.each([["still open", false], ["paid by bank", true]])("MUTATION: a debt that closed on that refund is owed again when it fails, the row the Undo raised %s", async (_, paid) => {
        const { debt, owing } = await undone();
        await undo(owing);
        await officerAnswers(owing);
        await recordOwn(debt);
        const other = await alsoOwed(debt, "two-part");
        await db.paymentRecoveryOperation.update({ where: { id: other.operationId }, data: { amountCents: OWED + 4_000, allocationPlan: [{ paymentTransactionId: debt.row.id, amountCents: OWED }, { paymentTransactionId: debt.row.id, amountCents: 4_000 }] } });
        vi.setSystemTime(new Date(Date.now() + 1_000));
        await closeAnotherWay(other, 4_000);
        await undo(owing);
        if (paid) await closeAnotherWay(owing);
        await failOwn(debt);
        const [raised, ...more] = await raisedFor(debt);
        expect([raised?.amountCents, more, await appOwes(debt)]).toEqual([OWED, [], paid ? OWED : 2 * OWED]);
        const got = (await memberGot(debt)) + (await appOwes(debt));
        expect(got).toBe(3 * OWED + 4_000); // this debt, the other's two parts, and a dashboard refund for something else
      });

      // This debt paid by bank while the other read as paid: the refund listed again must not make the other owed.
      it.each(["stands", "fails"])("MUTATION: once a bank transfer paid the row the Undo raised, a refund that counts on another debt stays there; it %s", async (end) => {
        const { debt } = await closedMatch({ paidCents: 40_000 });
        const other = await alsoOwed(debt, "equal");
        await db.paymentRecoveryOperation.update({ where: { id: debt.operationId }, data: { succeededAt: new Date((refundCreatedSeconds + 3_600) * 1000) } });
        vi.setSystemTime(new Date((refundCreatedSeconds + 7_200) * 1000));
        await recordOwn(debt);
        await undo(debt);
        const owing = await again(debt);
        await officerAnswers(owing, true);
        expect([await owed(owing), await owed(other)]).toEqual([OWED, 0]);
        await closeAnotherWay(owing);
        await recordOwn(debt);
        expect([await owed(other), await appOwes(debt), await memberGot(debt)]).toEqual([0, 0, 3 * OWED]);
        if (end === "stands") return;
        // In the writer's own words, so what the officers are told is seen too: once, however often Stripe says it.
        const { failedLaterDebts } = await failTold(debt);
        expect(failedLaterDebts).toMatchObject([{ outcome: "owed-on-held-row", operationId: other.operationId, amountCents: OWED, stripeRefundId: `re_${debt.id}_own` }]);
        expect((await failTold(debt)).failedLaterDebts).toEqual([]);
        expect([await raisedFor(debt), await owed(other), await appOwes(debt)]).toEqual([[], OWED, OWED]);
        await closeAnotherWay(other);
        expect([await appOwes(debt), await memberGot(debt)]).toEqual([0, 3 * OWED]);
      });

      // Two refunds of ours, each with its reply lost, noted beside the dashboard refund: whichever still stands paid the debt.
      it.each(["the first", "the second"])("MUTATION: with two of the app's own refunds noted there, %s failing leaves the other to pay the debt", async (which) => {
        const { debt, owing } = await undone();
        await undo(owing);
        await officerAnswers(owing);
        const [mine, second] = [await own(debt, { unkeyed: true }), { ...(await own(debt, { unkeyed: true })), id: `re_${debt.id}_own2` }];
        const recordAll = (refunds: object[]) => transactions.recordStripeRefundsAgainstTransaction({ paymentId: debt.paymentId, paymentTransactionId: debt.row.id, refunds: refunds as never });
        await recordAll([mine]);
        await recordAll([second]);
        expect((await row(owing.operationId)).allocationPlan).toMatchObject([{ madeRefundId: debt.refundId, ownRefundIds: [mine.id, second.id] }]);
        const [fails, stands] = which === "the first" ? [mine, second] : [second, mine];
        await statusSync.recordRefusedCardRefund({ ...fails, status: "failed" } as never);
        await statusSync.recordRefusedCardRefund({ ...listed(debt), status: "failed" } as never);
        expect((await row(owing.operationId)).allocationPlan).toMatchObject([{ madeRefundId: stands.id }]);
        expect([await appOwes(debt), await memberGot(debt)]).toEqual([0, OWED]);
      });

      it("MUTATION: with two noted, the one that pays the debt keeps the other beside it, which pays if that one fails too", async () => {
        const { debt, owing } = await undone();
        await undo(owing);
        await officerAnswers(owing);
        await recordOwn(debt, { unkeyed: true });
        const second = { ...(await own(debt, { unkeyed: true })), id: `re_${debt.id}_own2` };
        await transactions.recordStripeRefundsAgainstTransaction({ paymentId: debt.paymentId, paymentTransactionId: debt.row.id, refunds: [second] });
        await undo(owing);
        expect((await row(owing.operationId)).allocationPlan).toMatchObject([{ madeRefundId: `re_${debt.id}_own`, ownRefundIds: [second.id] }]);
        await failOwn(debt, { unkeyed: true });
        expect((await row(owing.operationId)).allocationPlan).toMatchObject([{ madeRefundId: second.id }]);
        expect([await appOwes(debt), await memberGot(debt)]).toEqual([0, 2 * OWED]); // this debt once, and the dashboard refund for something else
      });

      it("MUTATION: once it has paid the row the Undo raised, that row closes with Nothing left owed and nobody is paid again", async () => {
        const { debt, owing, sent } = await undone();
        await recordOwn(debt);
        await closeNothingLeft(owing, `re_${debt.id}_own`);
        expect((await row(owing.operationId)).status).toBe("SUCCEEDED");
        expect(await family(debt)).toMatchObject({ funded: OWED, paid: OWED, reserved: 0 });
        expect(await census(debt)).toEqual(["UNAPPLIED_CARD_REFUND"]); // the dashboard refund, which paid none of these debts
        expect([await appOwes(debt), await memberGot(debt), sent]).toEqual([0, 2 * OWED, []]);
      });

      // C closed on R1 with its own reply lost; R1 undone to E; R2 pays E, then fails. The app's own refund already paid it.
      it.each(["still open", "closed on it"])("MUTATION: a re-send after a second refund paid the row the Undo raised and failed, that row %s, finds it and sends nothing", async (state) => {
        const { debt, owing, sent } = await undone();
        const second = { ...listed(debt), id: `re_${debt.id}_second`, created: refundCreatedSeconds + 60 };
        await transactions.recordStripeRefundsAgainstTransaction({ paymentId: debt.paymentId, paymentTransactionId: debt.row.id, refunds: [second] });
        await store.settleListedDashboardRefunds({ paymentId: debt.paymentId, paymentTransactionId: debt.row.id, refunds: [second] });
        expect((await row(owing.operationId)).allocationPlan).toMatchObject([{ madeRefundId: second.id }]);
        if (state === "closed on it") await closeNothingLeft(owing, second.id);
        await statusSync.recordRefusedCardRefund({ ...second, status: "failed" } as never);
        expect(await appOwes(debt)).toBe(OWED);
        const id = state === "still open" ? owing.operationId : (await db.paymentRecoveryOperation.findUniqueOrThrow({ where: { idempotencyKey: `card_refund_failed_later_${second.id}` } })).id;
        const lateOwn = await own(debt);
        stripeRaceHooks.listRefunds = async () => [listed(debt), lateOwn, { ...second, status: "failed" }];
        // As "Try the card again" re-arms it.
        await db.paymentRecoveryOperation.update({ where: { id }, data: { status: "PENDING", attempts: 0, nextRetryAt: RAISED_AT } });
        expect(await recovery.runPaymentRecoveryOperationNow(id, await clubFormat.getClubFormat())).toBe("failed");
        expect(sent).toEqual([]);
        expect(await row(id)).toMatchObject({ status: "FAILED", lastError: expect.stringContaining(`Stripe refund to check: ${lateOwn.id}`) });
        expect(await memberGot(debt)).toBe(2 * OWED); // $80.00 for something else, and this debt once
      });
    });

    // A refund marked on any card refund, closed too, pays no other (ALP-1085). An Undo must take that mark off first.
    describe("beside another card refund of the same amount", () => {
      const marks = async (operationId: string) => madeRefundIdsOfPlan((await row(operationId)).allocationPlan as never);

      it("the undone refund leaves no mark on the row it closed, and an officer can record it against the other debt; while matched it is refused there", async () => {
        const { debt } = await closedMatch({ paidCents: 40_000 });
        const other = await alsoOwed(debt, "other");
        expect(await marks(debt.operationId)).toEqual([debt.refundId]);
        await expect(officerAnswers(other)).rejects.toMatchObject({ status: 409 });
        // Even with its question asked again, the closed row's mark alone refuses it.
        const live = await db.cardRefundDashboardAnswer.findFirstOrThrow({ where: { stripeRefundId: debt.refundId, undoneAt: null } });
        await db.cardRefundDashboardAnswer.update({ where: { id: live.id }, data: { answered: false, paymentRecoveryOperationId: null, sliceIndex: null } });
        await expect(officerAnswers(other)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("already") });
        await db.cardRefundDashboardAnswer.update({ where: { id: live.id }, data: { answered: true, paymentRecoveryOperationId: live.paymentRecoveryOperationId, sliceIndex: live.sliceIndex } });
        expect([await appOwes(debt), await marks(other.operationId)]).toEqual([OWED, []]);

        await undo(debt);
        expect(await marks(debt.operationId)).toEqual([]);
        const owing = await again(debt);
        expect(await marks(owing.operationId)).toEqual([]);
        expect(await appOwes(debt)).toBe(2 * OWED);
        await officerAnswers(other);
        expect(await marks(other.operationId)).toEqual([debt.refundId]);
        expect(await appOwes(debt)).toBe(OWED);
        await expect(officerAnswers(owing)).rejects.toMatchObject({ status: 409 });
        await closeNothingLeft(other, debt.refundId);
        await closeAnotherWay(owing);
        expect([await appOwes(debt), await memberGot(debt)]).toEqual([0, 2 * OWED]); // two debts, $80.00 each
      });

      it("a mark Nothing left owed writes is no match of the app's: not listed, no email, nothing to undo, and no other debt can take the refund", async () => {
        const { debt } = await closedMatch({ paidCents: 40_000 });
        const two = [await alsoOwed(debt, "one"), await alsoOwed(debt, "two")];
        const second = { ...debt, refundId: `re_${debt.id}_second` };
        await record(second);
        await settle(second); // two debts it could have paid: a question
        // Until an officer answers, it counts on the first of them by its amount.
        const [closing, third] = (await owed(two[0]!)) === 0 ? [two[0]!, two[1]!] : [two[1]!, two[0]!];
        await closeNothingLeft(closing, second.refundId);
        expect(await marks(closing.operationId)).toEqual([second.refundId]);
        const asked = await db.cardRefundDashboardAnswer.findMany({ where: { stripeRefundId: second.refundId } });
        expect(asked).toMatchObject([{ answered: false, undoneAt: null }]);
        const mine = async () => (await matches.listDashboardRefundMatches(new Date())).filter((each) => each.bookingId === debt.id).map((each) => each.stripeRefundId);
        expect(await mine()).toEqual([debt.refundId]);
        expect(await matches.readDashboardRefundMatch(asked[0]!.id)).toBeNull();
        expect(await db.alertCooldown.count({ where: await owedMatchAlerts({ stripeRefundId: second.refundId }) })).toBe(0);
        await expect(undo({ ...second, operationId: closing.operationId }, asked[0]!.id)).rejects.toMatchObject({ status: 409 });
        expect(await marks(closing.operationId)).toEqual([second.refundId]);

        await undo(debt);
        const owing = await again(debt);
        for (const each of [owing, third]) await expect(officerAnswers({ ...each, refundId: second.refundId })).rejects.toMatchObject({ status: 409 });
        await settle(second);
        expect([await marks(owing.operationId), await marks(third.operationId)]).toEqual([[], []]);
        expect(await appOwes(debt)).toBe(2 * OWED);
        await closeAnotherWay(owing);
        await closeAnotherWay(third);
        expect([await appOwes(debt), await memberGot(debt)]).toEqual([0, 4 * OWED]); // three debts, and the undone refund for something else
      });
    });
  });

  // INV-PAY-190 (ALP-1203): the officer's answer settles the held card refund, and the journal follows each slice it marks and the rest the app sends.
  // ALP-1286: $50.00 of the $80.00 was refunded by hand, the bank paid the other $30.00, and the $50.00 then failed.
  it("MUTATION: paying by bank what a bank close had left to a hand-made refund nobody answered for settles the card refund it was first owed on", async () => {
    const debt = await owedCardRefund({ status: "PENDING", attempts: 0, paidCents: 20_000 });
    await db.paymentRecoveryOperation.update({ where: { id: debt.operationId }, data: { status: "PROCESSING", allocationPlan: [5_000, 3_000].map((amountCents) => ({ paymentTransactionId: debt.row.id, amountCents })) } });
    const hand = (status: string) => ({ ...listed(debt, status), amount: 5_000 });
    await transactions.recordStripeRefundsAgainstTransaction({ paymentId: debt.paymentId, paymentTransactionId: debt.row.id, refunds: [hand("succeeded")] });
    await db.paymentRecoveryOperation.update({ where: { id: debt.operationId }, data: { status: "FAILED", attempts: 5 } });
    await closeAnotherWay(debt, 3_000);
    await statusSync.recordRefusedCardRefund(hand("failed") as never);
    const raised = await db.paymentRecoveryOperation.findUniqueOrThrow({ where: { idempotencyKey: `card_refund_failed_later_${debt.refundId}` } });
    expect([await journalOwes(debt), await appOwes(debt)]).toEqual([{ payable: 5_000, receivable: 0 }, 5_000]);
    await closeAnotherWay({ ...debt, operationId: raised.id }, 5_000);
    expect([await journalOwes(debt), await appOwes(debt), await census(debt)]).toEqual([{ payable: 0, receivable: 0 }, 0, []]);
    expect(await family(debt)).toMatchObject({ funded: OWED, paid: OWED, reserved: 0 });
  });

  describe("a hand-made refund an officer says repaid part of a debt, or several", () => {
    const HAND = 5_000;
    const REST = OWED - HAND;
    afterEach(() => vi.restoreAllMocks());
    type Made = { id: string; amount: number; created: number; payment_intent: string; status: string; currency: string; metadata: Record<string, string> };
    /** Card refunds owed on one payment of $400.00, each in the journal, and what Stripe holds: made by hand, and by the app when asked. */
    async function owing(names: readonly string[] = [], paidCents = 40_000) {
      const debt = await owedCardRefund({ status: "FAILED", attempts: 1, paidCents });
      const rows = [debt];
      for (const name of names) {
        const other = await alsoOwed(debt, name);
        await db.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
          await doors.postRefundObligation(tx, context, { bookingId: debt.id, scope: "modification", id: `${debt.id}_${name}`, amountCents: OWED, origin: "APP", debtorRead: "booking-row", concession: false });
        });
        rows.push(other);
      }
      const kept: Made[] = [];
      const made = (id: string, amount: number, metadata: Record<string, string> = {}, charge = debt.row.stripePaymentIntentId) => {
        const refund: Made = { id: `re_${debt.id}_${id}`, amount, currency: "nzd", status: "succeeded", created: refundCreatedSeconds + kept.length, payment_intent: charge, metadata };
        kept.push(refund);
        return refund;
      };
      stripeRaceHooks.refund = async (args) => made(`app${kept.length}`, args.amountCents, args.metadata as Record<string, string>, args.paymentIntentId) as never;
      stripeRaceHooks.listRefunds = async (intentId: string) => kept.filter((each) => each.payment_intent === intentId) as never;
      return { debt, rows, kept, made };
    }
    const recorded = (debt: Debt, refunds: Made[], charge = debt.row.id) => transactions.recordStripeRefundsAgainstTransaction({ paymentId: debt.paymentId, paymentTransactionId: charge, refunds });
    const runs = async (operationId: string) => {
      await db.paymentRecoveryOperation.update({ where: { id: operationId }, data: { nextRetryAt: RAISED_AT } });
      return recovery.runPaymentRecoveryOperationNow(operationId, await clubFormat.getClubFormat());
    };
    /** The refund recorded and asked about, then each row reached by the runner and held; the officer looks an hour later. */
    async function held(debt: Debt, rows: Debt[], refunds: Made[], charge = debt.row.id) {
      await recorded(debt, refunds, charge);
      await store.settleListedDashboardRefunds({ paymentId: debt.paymentId, paymentTransactionId: charge, refunds });
      for (const { operationId } of rows) {
        await db.paymentRecoveryOperation.update({ where: { id: operationId }, data: { status: "FAILED", attempts: 1 } });
        expect(await runs(operationId)).toBe("failed");
        await db.paymentRecoveryOperation.update({ where: { id: operationId }, data: { updatedAt: RAISED_AT } });
      }
    }
    const says = async (debt: Debt, refund: Made, paysNone = false) => officerAnswers({ ...debt, refundId: refund.id }, paysNone);
    const total = async (debt: Debt) => {
      const state = await db.$transaction((tx) => readMemberMoneyApplicationState(tx, debt.id));
      expect(memberMoneyConservationProblems(state)).toEqual([]);
      const families = [...memberMoneyApplicationTotals(state).families.values()];
      return { paid: families.reduce((sum, each) => sum + each.paid, 0), reserved: families.reduce((sum, each) => sum + each.reserved, 0) };
    };
    /** The debit and applications of a hand-made refund's live answer, in slice order. */
    const applied = async (refund: Made) => (await db.memberMoneyApplication.findMany({ where: { journal: { event: { eventKey: { startsWith: memberMoneyEventKeys.refundAnswer(refund.id) } }, reversedBy: null } }, orderBy: { applicationKey: "asc" }, select: { amountCents: true } })).map((each) => each.amountCents);
    const notSent = () => vi.spyOn(recovery, "runPaymentRecoveryOperationNow").mockImplementationOnce(async () => "failed");
    it("$50.00 of $80.00: its answer applies $50.00 on its slice, and the app's $30.00 is reserved and then applied", async () => {
      const { debt, kept, made } = await owing();
      const x = made("X", HAND);
      await held(debt, [debt], [x]);
      expect([await census(debt), await family(debt)]).toEqual([["UNAPPLIED_CARD_REFUND"], expect.objectContaining({ paid: 0, reserved: 0 })]);
      notSent();
      await says(debt, x);
      expect([await census(debt), await family(debt), await applied(x)]).toEqual([[], expect.objectContaining({ paid: HAND, reserved: 0 }), [HAND]]);
      expect(await runs(debt.operationId)).toBe("succeeded");
      expect(kept.map((each) => each.amount)).toEqual([HAND, REST]);
      await answered(debt);
      expect(await appOwes(debt)).toBe(0);
    });
    it("a reservation of the whole $80.00 its first attempt made is released, and the $30.00 is reserved by itself", async () => {
      const { debt, made } = await owing();
      await send(debt);
      const x = made("X", HAND);
      await held(debt, [debt], [x]);
      await says(debt, x);
      await answered(debt);
      const releases = await db.memberMoneyRefundReservationRelease.findMany({ where: { reservation: { attemptKey: { startsWith: debt.key } } }, select: { reason: true, reservation: { select: { amountCents: true } } } });
      expect(releases).toEqual([{ reason: "SUPERSEDED_KEY", reservation: { amountCents: OWED } }]);
    });
    it("undone before the rest is sent: nothing is applied, and goodwill then sends and applies the whole $80.00", async () => {
      const { debt, kept, made } = await owing();
      const x = made("X", HAND);
      await held(debt, [debt], [x]);
      notSent();
      await says(debt, x);
      await undo({ ...debt, refundId: x.id });
      expect([await census(debt), await family(debt)]).toEqual([["UNAPPLIED_CARD_REFUND"], expect.objectContaining({ paid: 0, reserved: 0 })]);
      await says(debt, x, true);
      expect(kept.map((each) => each.amount)).toEqual([HAND, OWED]);
      expect([await census(debt), await family(debt)]).toEqual([["UNAPPLIED_CARD_REFUND"], expect.objectContaining({ paid: OWED, reserved: 0 })]);
    });
    it("the $50.00 fails after the $30.00 went: its $50.00 comes off the debt and the $30.00 stays applied", async () => {
      const { debt, made } = await owing();
      const x = made("X", HAND);
      await held(debt, [debt], [x]);
      await says(debt, x);
      await answered(debt);
      x.status = "failed";
      await statusSync.recordRefusedCardRefund({ ...x } as never);
      expect([await census(debt), await family(debt)]).toEqual([[], expect.objectContaining({ paid: REST, reserved: 0 })]);
      expect(await appOwes(debt)).toBe(HAND);
    });
    it("$25.00 of goodwill: it applies to nothing, and the whole $80.00 is sent and applied", async () => {
      const { debt, kept, made } = await owing();
      const x = made("X", 2_500);
      await held(debt, [debt], [x]);
      await says(debt, x, true);
      expect(kept.map((each) => each.amount)).toEqual([2_500, OWED]);
      expect([await applied(x), await census(debt), await total(debt), await appOwes(debt)]).toEqual([[], ["UNAPPLIED_CARD_REFUND"], { paid: OWED, reserved: 0 }, 0]);
    });
    it("$50.00 repaid it and $30.00 was goodwill: nothing goes after the first answer, and $30.00 after the second", async () => {
      const { debt, kept, made } = await owing();
      const [x, y] = [made("X", HAND), made("Y", REST)];
      await held(debt, [debt], [x, y]);
      await says(debt, x);
      expect([kept.length, (await total(debt)).reserved]).toEqual([2, 0]);
      await says(debt, y, true);
      expect(kept.map((each) => each.amount)).toEqual([HAND, REST, REST]);
      expect([await census(debt), await total(debt)]).toEqual([["UNAPPLIED_CARD_REFUND"], { paid: OWED, reserved: 0 }]);
    });
    it("$100.00 for two $80.00 debts: one journal answers both, $80.00 and $20.00, and the app's $60.00 pays the rest", async () => {
      const { debt, rows, kept, made } = await owing(["second"]);
      await db.paymentRecoveryOperation.update({ where: { id: rows[1]!.operationId }, data: { createdAt: new Date(RAISED_AT.getTime() + 1_000) } });
      const x = made("X", 10_000);
      await held(debt, rows, [x]);
      await says(debt, x);
      expect(kept.map((each) => each.amount)).toEqual([10_000, 6_000]);
      expect((await applied(x)).sort((a, b) => a - b)).toEqual([2_000, OWED]);
      expect([await census(debt), await total(debt), await appOwes(debt)]).toEqual([[], { paid: 2 * OWED, reserved: 0 }, 0]);
      // It fails: both debts are short of it, and neither's reservation is left behind.
      x.status = "failed";
      await statusSync.recordRefusedCardRefund({ ...x } as never);
      expect([await census(debt), await total(debt), await appOwes(debt)]).toEqual([[], { paid: 6_000, reserved: 0 }, 10_000]);
      const raised = await db.paymentRecoveryOperation.findUniqueOrThrow({ where: { idempotencyKey: `card_refund_failed_later_${x.id}` } });
      expect(raised).toMatchObject({ status: "PENDING", attempts: 5, amountCents: 10_000 });
      expect(raised.allocationPlan).toEqual(rows.map(({ operationId }, index) => ({ paymentTransactionId: debt.row.id, amountCents: index === 0 ? OWED : 2_000, madeByOperationId: operationId, carriedDebt: expect.stringMatching(new RegExp(`_${debt.row.id}_${OWED}$`)) }))); // each names its whole debt (ALP-1347)
      expect(await family(debt)).toMatchObject({ paid: 0, reserved: 0 }); // the other debt keeps the app's $60.00
      const posted = await events(debt);
      await statusSync.recordRefusedCardRefund({ ...x } as never);
      expect(await row(raised.id)).toEqual(raised);
      expect([await events(debt), await census(debt), await total(debt), await appOwes(debt)]).toEqual([posted, [], { paid: 6_000, reserved: 0 }, 10_000]);
      expect(await runs(raised.id)).toBe("not-claimed");
      expect(kept.map((each) => each.amount)).toEqual([10_000, 6_000]);
    });
    // ALP-1347: what a failed refund leaves on no other list is on its own row, and a bank payment of that row clears the journal.
    describe("a closed card refund is short of a hand-made refund that fails", () => {
      const stops = (operationId: string, amounts?: readonly number[], charge?: string) => db.paymentRecoveryOperation.update({ where: { id: operationId }, data: { status: "FAILED", attempts: 5,
        ...(amounts ? { allocationPlan: amounts.map((amountCents) => ({ paymentTransactionId: charge!, amountCents })) } : {}) } });
      const handMade = async (debt: Debt, refund: Made) => {
        await recorded(debt, [refund]);
        await store.settleListedDashboardRefunds({ paymentId: debt.paymentId, paymentTransactionId: debt.row.id, refunds: [refund] });
      };
      const recordedFor = async (on: Debt, refund: Made, operationId: string) =>
        officer.answerDashboardRefund({ operationId: on.operationId, stripeRefundId: refund.id, actingMemberId: names.officerId, expectedOwedCents: await owed(on), paysNone: false, debtOperationId: operationId });
      const fails = (debt: Debt, refund: Made) => recorded(debt, [{ ...refund, status: "failed" }]);
      /** Nothing is owed by the app or in the journal. `owing` writes no credit for what it owes beside the first card refund, so that much is taken off. */
      const expectSettled = async (debt: Debt, beside: number) => {
        const { payable, receivable } = await journalOwes(debt);
        expect([payable, receivable + beside * OWED, await appOwes(debt), await census(debt)]).toEqual([0, 0, 0, []]);
      };
      /** What each refund's own row lists, and what was owed for them; then the bank pays every one. `beside`: how many card refunds are owed with the first. */
      async function paidOff(debt: Debt, beside = 0) {
        const rows = await db.paymentRecoveryOperation.findMany({ where: { paymentId: debt.paymentId, idempotencyKey: { startsWith: "card_refund_failed_later_" } }, orderBy: { idempotencyKey: "asc" } });
        const before = [(await journalOwes(debt)).payable, await appOwes(debt)];
        for (const raised of rows) await closeAnotherWay({ ...debt, operationId: raised.id }, raised.amountCents);
        await expectSettled(debt, beside);
        return { listed: rows.map((raised) => [raised.idempotencyKey.split("_").at(-1), raised.amountCents]), before };
      }

      it.each([["$30.00 by bank, and $50.00 left out as warned", 3_000, 5_000, false], ["$20.00 by bank, $50.00 left out as warned, and $10.00 waived", 2_000, 5_000, false], ["$30.00 by bank, of a card refund that re-sends a failed one", 3_000, 5_000, true]] as const)("MUTATION: %s", async (_how, bankCents, listed, resends) => {
        const { debt, rows, made } = await owing(["D0"]);
        const d0 = rows[1]!;
        expect(await runs(debt.operationId)).toBe("succeeded");
        if (resends) await db.paymentRecoveryOperation.update({ where: { id: d0.operationId }, data: { allocationPlan: [{ paymentTransactionId: debt.row.id, amountCents: OWED, failedRefundIds: [`re_${debt.id}_old`], stripeKeySuffix: "refused1" }] } });
        const h = made("H", HAND);
        await handMade(debt, h);
        await recordedFor(d0, h, debt.operationId);
        const warned = (await paidAnotherWay.listDeadCardRefunds()).find((each) => each.operationId === d0.operationId)!.refundsMayHavePaidCents;
        expect(warned).toBe(HAND);
        await paidAnotherWay.closeCardRefundPaidAnotherWay({ operationId: d0.operationId, amountCents: bankCents, paidBack: "partial", rest: "club-keeps", expectedOwedCents: OWED, expectedMayHavePaidCents: warned, note: "bank", actingMemberId: names.officerId });
        await expectSettled(debt, 1);
        if (resends) expect((await row(d0.operationId)).allocationPlan).toEqual([expect.objectContaining({ amountCents: 3_000, failedRefundIds: [`re_${debt.id}_old`] }), expect.not.objectContaining({ failedRefundIds: expect.anything() })]);
        await fails(debt, h);
        expect(await paidOff(debt, 1)).toEqual({ listed: [["H", listed]], before: [listed, listed] });
      });

      it("MUTATION: an answer undone after another card refund closed counting $50.00 of the same refund: that one keeps its mark, and its cash in the journal", async () => {
        const { debt, rows, made } = await owing(["B"]);
        const b = rows[1]!;
        for (const { operationId } of rows) await stops(operationId);
        const h = made("H", 13_000);
        await handMade(debt, h);
        await recordedFor(debt, h, debt.operationId);
        const warned = (await paidAnotherWay.listDeadCardRefunds()).find((each) => each.operationId === b.operationId)!.refundsMayHavePaidCents;
        await paidAnotherWay.closeCardRefundPaidAnotherWay({ operationId: b.operationId, amountCents: 3_000, paidBack: "partial", rest: "club-keeps", expectedOwedCents: OWED, expectedMayHavePaidCents: warned, note: "bank", actingMemberId: names.officerId });
        expect([warned, (await journalOwes(debt)).payable, await census(debt)]).toEqual([HAND, 0, []]);
        await undo({ ...debt, refundId: h.id });
        expect([(await journalOwes(debt)).payable, await appOwes(debt), await census(debt)]).toEqual([OWED, OWED, []]);
        // The other $80.00 of the refund may have paid it, and the list says so.
        await paidAnotherWay.closeCardRefundPaidAnotherWay({ operationId: debt.operationId, amountCents: OWED, paidBack: "full", expectedOwedCents: OWED, expectedMayHavePaidCents: OWED, note: "bank", actingMemberId: names.officerId });
        expect([(await journalOwes(debt)).payable, await appOwes(debt), await census(debt)]).toEqual([0, 0, []]);
        await fails(debt, h);
        expect(await paidOff(debt, 1)).toEqual({ listed: [["H", HAND]], before: [HAND, HAND] });
      });

      it("MUTATION: the payment held $70.00 of the $80.00 and the bank paid that: the other $10.00", async () => {
        const { debt, made } = await owing([], 11_000);
        await stops(debt.operationId);
        const h = made("H", 4_000);
        await handMade(debt, h);
        expect(await owed(debt)).toBe(7_000);
        await closeAnotherWay(debt, 7_000);
        await fails(debt, h);
        expect(await paidOff(debt)).toEqual({ listed: [["H", 1_000]], before: [1_000, 1_000] });
      });

      it("MUTATION: a close counted one refund in place of another, and both fail", async () => {
        const { debt: d0, rows, made } = await owing(["D2", "K"]);
        const [, d2, k] = rows as [Debt, Debt, Debt];
        await stops(d0.operationId);
        await stops(d2.operationId, [3_000, 3_000, 2_000], d0.row.id);
        const [h0, h2] = [made("H0", 3_000), made("H2", 3_000)];
        await handMade(d0, h0);
        await handMade(d0, h2);
        await recordedFor(d0, h2, d0.operationId);
        await closeAnotherWay(d2, await owed(d2));
        await closeAnotherWay(d0, await owed(d0));
        await recordedFor(k, h0, d0.operationId);
        // K was only there to be answered from: the bank pays it.
        await closeAnotherWay(k, await owed(k));
        await fails(d0, h2);
        await fails(d0, h0);
        expect(await paidOff(d0, 2)).toEqual({ listed: [["H0", 3_000], ["H2", 3_000]], before: [6_000, 6_000] });
      });

      it("MUTATION: a replaced payment's refund, refunded by hand and closed with Nothing left owed", async () => {
        const { debt, made } = await owing();
        expect(await runs(debt.operationId)).toBe("succeeded");
        const chargeId = await alsoTook(debt, "replaced", OWED, { days: 1 });
        const intentId = `${debt.id}-replaced`;
        await db.$transaction((tx) => ledgerSync.syncBookingLedgerSettlements({ paymentId: debt.paymentId, store: tx }));
        await db.$transaction((tx) => doors.postBookingReceipts(tx, context, { paymentId: debt.paymentId, decision: { paymentIntentId: intentId, collect: false } }));
        await db.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
          await doors.postRefundObligation(tx, context, { bookingId: debt.id, scope: "capture-return", id: intentId, amountCents: OWED, origin: "APP", debtorRead: "booking-row", concession: false });
        });
        const { id: operationId } = await db.paymentRecoveryOperation.create({ data: { type: "REFUND_SUPERSEDED_PAYMENT", status: "FAILED", attempts: 5, bookingId: debt.id, paymentId: debt.paymentId, paymentTransactionId: chargeId, paymentIntentId: intentId,
          amountCents: OWED, idempotencyKey: buildSupersededPaymentRefundRecoveryIdempotencyKey(chargeId, intentId), nextRetryAt: null, createdAt: RAISED_AT } });
        const replaced = { ...debt, operationId, row: { id: chargeId, stripePaymentIntentId: intentId } };
        const h = made("H", OWED, {}, intentId);
        await handMade(replaced, h);
        await closeNothingLeft(replaced, h.id);
        // Stripe's clock here is ahead of the app's frozen one: it made the refund before the close.
        await db.paymentRecoveryOperation.update({ where: { id: operationId }, data: { succeededAt: new Date((refundCreatedSeconds + 3_600) * 1000) } });
        await fails(replaced, h);
        expect(await paidOff(replaced)).toEqual({ listed: [["H", OWED]], before: [OWED, OWED] });
      });

      it("MUTATION: an earlier release closed it, naming no refund on its parts", async () => {
        const { debt: d1, rows, made } = await owing(["D4"]);
        const d4 = rows[1]!;
        await stops(d1.operationId, [3_000, 5_000], d1.row.id);
        const [q, r] = [made("Q", 3_000), made("R", 3_000)];
        await handMade(d1, q);
        await handMade(d1, r);
        await closeAnotherWay(d1, 5_000);
        await stops(d1.operationId, [3_000, 5_000], d1.row.id);
        await db.paymentRecoveryOperation.update({ where: { id: d1.operationId }, data: { status: "SUCCEEDED" } });
        await fails(d1, q);
        await recordedFor(d4, r, d4.operationId);
        await db.paymentRecoveryOperation.update({ where: { id: d4.operationId }, data: { attempts: 1 } });
        expect(await runs(d4.operationId)).toBe("succeeded");
        expect(await paidOff(d1, 1)).toEqual({ listed: [["Q", 3_000]], before: [3_000, 3_000] });
      });
    });

    describe("$100.00 that repaid two $80.00 debts fails, and the bank pays the one row raised for both", () => {
      type Close = { cents: number; of: number; rest: "still-owed" | "club-keeps" | null };
      async function raisedForBoth() {
        const { debt, rows, made } = await owing(["second"]);
        await db.paymentRecoveryOperation.update({ where: { id: rows[1]!.operationId }, data: { createdAt: new Date(RAISED_AT.getTime() + 1_000) } });
        const x = made("X", 10_000);
        await held(debt, rows, [x]);
        await says(debt, x);
        x.status = "failed";
        await statusSync.recordRefusedCardRefund({ ...x } as never);
        const { id } = await db.paymentRecoveryOperation.findUniqueOrThrow({ where: { idempotencyKey: `card_refund_failed_later_${x.id}` } });
        expect(await paidOf(debt)).toEqual([0, 6_000]);
        return { debt, raised: { ...debt, operationId: id }, made };
      }
      /** What each of the two debts has been paid in the journal. */
      const paidOf = async (debt: Debt) => {
        const { families } = memberMoneyApplicationTotals(await db.$transaction((tx) => readMemberMoneyApplicationState(tx, debt.id)));
        return [memberMoneyEventKeys.refundObligation("cancellation", debt.id), memberMoneyEventKeys.refundObligation("modification", `${debt.id}_second`)].map((key) => families.get(key)?.paid ?? 0);
      };
      async function closes(operationId: string, { cents, of, rest }: Close) {
        const { stillOwedOperationId } = await paidAnotherWay.closeCardRefundPaidAnotherWay({ operationId, amountCents: cents, paidBack: rest ? "partial" : "full", ...(rest ? { rest } : {}),
          expectedOwedCents: of, note: "Paid by bank transfer", actingMemberId: names.officerId });
        const record = await db.manualRefundTask.findFirstOrThrow({ where: { occurrenceKey: { startsWith: `card-refund-paid-another-way:${operationId}` } }, select: { id: true } });
        return { recordId: record.id, stillOwedOperationId };
      }
      /** The rest's own close. The door refuses it while the payment holds a refund that failed later, so only what the close does with the rest and the journal runs here. */
      async function closesRest(operationId: string, { cents, of, rest }: Close) {
        const operation = await row(operationId);
        const { unsent, unsentTransactionIds } = deadRow.deadCardRefundStillOwed(await db.payment.findUniqueOrThrow({ where: { id: operation.paymentId! }, select: deadRow.DEAD_CARD_REFUND_PAYMENT_SELECT }), operationId);
        const { closePaidAnotherWayRest } = await import("@/lib/card-refund-paid-another-way-rest");
        const { readClubTimeZoneOutsideRequest } = await import("@/lib/club-time-zone-runtime");
        const journal = await doors.resolveBookingMoneyPostingContext({ zone: await readClubTimeZoneOutsideRequest() });
        const { id: recordId } = await db.manualRefundTask.create({ select: { id: true }, data: { bookingId: operation.bookingId, paymentId: operation.paymentId, kind: "CANCELLED_BOOKING_HAND_BACK",
          occurrenceKey: `card-refund-paid-another-way:${operationId}`, amountCents: cents, raisedAmountCents: cents, status: "COMPLETED", completedAt: new Date(), completedByMemberId: names.officerId, reason: "Paid" } });
        const { stillOwedOperationId } = await db.$transaction((tx) => closePaidAnotherWayRest(tx, journal, { operation: operation as never, recordId, amountCents: cents, owedCents: of, paidBack: rest ? "partial" : "full", rest,
          unsent, unsentTransactionIds, closedAt: new Date(), actingMemberId: names.officerId }));
        await db.paymentRecoveryOperation.update({ where: { id: operationId }, data: { status: "SUCCEEDED", succeededAt: new Date() } });
        return { recordId, stillOwedOperationId };
      }

      it.each<[string, Close[], number[][]]>([
        ["all of it", [{ cents: 10_000, of: 10_000, rest: null }], [[OWED, OWED]]],
        ["$90.00, then the $10.00 still owed", [{ cents: 9_000, of: 10_000, rest: "still-owed" }, { cents: 1_000, of: 1_000, rest: null }], [[OWED, 7_000], [OWED, OWED]]],
        ["$50.00, then the $50.00 still owed of both", [{ cents: HAND, of: 10_000, rest: "still-owed" }, { cents: HAND, of: HAND, rest: null }], [[HAND, 6_000], [OWED, OWED]]],
        ["$50.00, then $40.00 of the rest, then the last $10.00", [{ cents: HAND, of: 10_000, rest: "still-owed" }, { cents: 4_000, of: HAND, rest: "still-owed" }, { cents: 1_000, of: 1_000, rest: null }],
          [[HAND, 6_000], [OWED, 7_000], [OWED, OWED]]],
        ["$90.00, and the club keeps the $10.00", [{ cents: 9_000, of: 10_000, rest: "club-keeps" }], [[OWED, OWED]]],
        ["$50.00, and the club keeps the $50.00 of both", [{ cents: HAND, of: 10_000, rest: "club-keeps" }], [[OWED, OWED]]],
        ["$90.00, and the club then keeps $5.00 of the $10.00 still owed", [{ cents: 9_000, of: 10_000, rest: "still-owed" }, { cents: 500, of: 1_000, rest: "club-keeps" }], [[OWED, 7_000], [OWED, OWED]]],
      ])("MUTATION: %s: each debt gets its own cents, and the census is empty after every close", async (_, steps, paid) => {
        const { debt, raised } = await raisedForBoth();
        let operationId = raised.operationId;
        for (const [index, step] of steps.entries()) {
          const { recordId, stillOwedOperationId } = await (index === 0 ? closes : closesRest)(operationId, step);
          const bank = await db.memberMoneyLine.findMany({ where: { account: "BANK", journal: { event: { eventKey: memberMoneyEventKeys.paidAnotherWay(recordId) } } }, select: { side: true, amountCents: true } });
          expect([bank, await paidOf(debt), await census(debt), (await total(debt)).reserved]).toEqual([[{ side: "CREDIT", amountCents: step.cents }], paid[index], [], 0]);
          if (index === 0) expect(await appOwes(debt)).toBe(step.rest === "still-owed" ? step.of - step.cents : 0);
          operationId = stillOwedOperationId ?? "";
        }
      });

      it("MUTATION: a refund made by hand repays the $50.00 still owed of both: each debt gets its own cents, and is owed them again once that is undone", async () => {
        const { debt, raised, made } = await raisedForBoth();
        const { stillOwedOperationId: id } = await closes(raised.operationId, { cents: HAND, of: 10_000, rest: "still-owed" });
        await db.paymentRecoveryOperation.update({ where: { id: id! }, data: { createdAt: RAISED_AT, updatedAt: RAISED_AT } });
        const y = made("Y", HAND);
        await recorded(debt, [y]);
        await store.settleListedDashboardRefunds({ paymentId: debt.paymentId, paymentTransactionId: debt.row.id, refunds: [y] });
        await officer.answerDashboardRefund({ operationId: id!, debtOperationId: id!, stripeRefundId: y.id, actingMemberId: names.officerId, expectedOwedCents: await owed({ ...debt, operationId: id! }), paysNone: false });
        expect([await appOwes(debt), await census(debt), await paidOf(debt)]).toEqual([0, [], [OWED, OWED]]);
        await undo({ ...debt, operationId: id!, refundId: y.id });
        expect([await appOwes(debt), await census(debt), await paidOf(debt)]).toEqual([HAND, ["UNAPPLIED_CARD_REFUND"], [HAND, 6_000]]);
      });
    });
    describe("one fails, and another refund an officer named has cents to spare", () => {
      const sum = (cents: number[]) => cents.reduce((left, each) => left + each, 0);
      /** Two $80.00 debts. H0 is answered as the second, H1 as the first; `byApp`: the app had paid the first already. */
      async function bothAnswered({ h0, h1, byApp }: { h0: number; h1: number; byApp: boolean }) {
        const { debt, rows, kept, made } = await owing(["second"]);
        await db.paymentRecoveryOperation.update({ where: { id: rows[1]!.operationId }, data: { createdAt: new Date(RAISED_AT.getTime() + 1_000) } });
        if (byApp) expect(await runs(debt.operationId)).toBe("succeeded");
        const [first, second] = [made("H0", h0), made("H1", h1)];
        await held(debt, byApp ? [rows[1]!] : rows, [first, second]);
        for (const [refund, named] of [[first, rows[1]!], [second, debt]] as const) {
          await officer.answerDashboardRefund({ operationId: rows[1]!.operationId, debtOperationId: named.operationId, stripeRefundId: refund.id, actingMemberId: names.officerId, expectedOwedCents: await owed(rows[1]!), paysNone: false });
        }
        const sent = kept.map((each) => each.amount);
        expect([await appOwes(debt), await census(debt), (await total(debt)).paid]).toEqual([0, [], 2 * OWED]);
        /** Told once: the journal follows in that delivery, not in Stripe's next. */
        const fails = async (refund: Made) => {
          refund.status = "failed";
          await statusSync.recordRefusedCardRefund({ ...refund } as never);
        };
        /** The rows raised for a failed refund, each by its cents. */
        const raised = async () => (await db.paymentRecoveryOperation.findMany({ where: { paymentId: debt.paymentId, idempotencyKey: { startsWith: "card_refund_failed_later_" } }, orderBy: { createdAt: "asc" } })).map((each) => each.amountCents);
        return { debt, kept, sent, first, second, fails, raised };
      }

      it.each([
        { what: "the app paid the other's debt: it covers the whole", h0: HAND, h1: 9_000, byApp: true, raises: [], pays: [REST, HAND] },
        { what: "it is more than its own debt and than the failed one", h0: OWED, h1: 17_000, byApp: false, raises: [], pays: [OWED, OWED] },
        { what: "it has less to spare than the failed one", h0: OWED, h1: 10_000, byApp: false, raises: [6_000], pays: [OWED, 2_000] },
        { what: "the app paid the other's debt: it has less to spare", h0: HAND, h1: 6_000, byApp: true, raises: [2_000], pays: [REST, 3_000] },
      ])("MUTATION: $what: only what is short is owed again, and all it paid once it fails too", async ({ h0, h1, byApp, raises, pays }) => {
        const { debt, kept, sent, first, second, fails, raised } = await bothAnswered({ h0, h1, byApp });
        for (let told = 0; told < 2; told++) {
          await fails(first);
          expect([await raised(), await appOwes(debt), await census(debt), await applied(first), (await applied(second)).sort((a, b) => a - b)]).toEqual([raises, sum(raises), [], [], [...pays].sort((a, b) => a - b)]);
          expect(await total(debt)).toEqual({ paid: 2 * OWED - sum(raises), reserved: 0 });
        }
        for (let told = 0; told < 2; told++) {
          await fails(second);
          expect([sum(await raised()), await appOwes(debt), await census(debt), await applied(second)]).toEqual([sum(raises) + sum(pays), sum(raises) + sum(pays), [], []]);
        }
        expect(await total(debt)).toEqual({ paid: byApp ? OWED : 0, reserved: 0 });
        expect(kept.map((each) => each.amount)).toEqual(sent);
      });

      it("MUTATION: both named for one debt: the other takes over what the failed one paid, and the journal follows at once", async () => {
        const { debt, rows, made } = await owing(["second"]);
        await db.paymentRecoveryOperation.update({ where: { id: rows[1]!.operationId }, data: { createdAt: new Date(RAISED_AT.getTime() + 1_000) } });
        expect(await runs(debt.operationId)).toBe("succeeded");
        const [first, second] = [made("H0", 6_000), made("H1", 10_000)];
        await held(debt, [rows[1]!], [first, second]);
        for (const refund of [first, second]) {
          await officer.answerDashboardRefund({ operationId: rows[1]!.operationId, debtOperationId: rows[1]!.operationId, stripeRefundId: refund.id, actingMemberId: names.officerId, expectedOwedCents: await owed(rows[1]!), paysNone: false });
        }
        expect([await appOwes(debt), await census(debt), await applied(first), await applied(second)]).toEqual([0, [], [6_000], [2_000]]);
        first.status = "failed";
        await statusSync.recordRefusedCardRefund({ ...first } as never);
        expect([await appOwes(debt), await census(debt), await applied(first), sum(await applied(second))]).toEqual([0, [], [], OWED]);
      });

      it("MUTATION: both fail in one delivery: neither pays for the other", async () => {
        const { debt, first, second, raised } = await bothAnswered({ h0: HAND, h1: 9_000, byApp: true });
        first.status = second.status = "failed";
        await recorded(debt, [first, second]);
        expect([sum(await raised()), await appOwes(debt), await census(debt), await total(debt)]).toEqual([OWED, OWED, [], { paid: OWED, reserved: 0 }]);
      });
    });
    it("MUTATION: $80.00 that repaid a card refund of two parts, $60.00 and $20.00: a send of either part is refused", async () => {
      const { debt, rows, made } = await owing();
      const parts = [6_000, 2_000];
      await db.paymentRecoveryOperation.update({ where: { id: debt.operationId }, data: { allocationPlan: parts.map((amountCents) => ({ paymentTransactionId: debt.row.id, amountCents })) } });
      const x = made("X", OWED);
      await held(debt, rows, [x]);
      await says(debt, x);
      const keys = parts.map((cents) => `booking_cancel_refund_${debt.id}_${debt.row.id}_${cents}`);
      for (const [index, amountCents] of parts.entries()) {
        await expect(db.$transaction((tx) => doors.reserveCardRefundSlice(tx, context, { paymentId: debt.paymentId, obligation: { scope: "cancellation", id: debt.id }, attemptKey: keys[index]!,
          senderKeyPrefix: null, paymentTransactionId: debt.row.id, amountCents, planAttemptKeys: keys }))).rejects.toThrow(`is recorded as paid by Stripe dashboard refund ${x.id}`);
      }
    });
    it("MUTATION: $100.00 answered before the second debt was held on it: given again, its journal is posted over, $80.00 and $20.00", async () => {
      const { debt, rows, kept, made } = await owing(["second"]);
      const x = made("X", 10_000);
      await held(debt, [debt], [x]);
      await says(debt, x);
      expect([await applied(x), kept.length]).toEqual([[OWED], 1]);
      const second = rows[1]!;
      await held(debt, [second], []);
      await officer.answerDashboardRefund({ operationId: second.operationId, debtOperationId: debt.operationId, stripeRefundId: x.id, actingMemberId: names.officerId, expectedOwedCents: await owed(second), paysNone: false });
      expect((await applied(x)).sort((a, b) => a - b)).toEqual([2_000, OWED]);
      expect(kept.map((each) => each.amount)).toEqual([10_000, 6_000]);
      expect([await census(debt), await total(debt), await appOwes(debt)]).toEqual([[], { paid: 2 * OWED, reserved: 0 }, 0]);
    });
    it.each([
      { cents: OWED, asked: false, sent: [] },
      { cents: OWED, asked: true, sent: [] },
      { cents: HAND, asked: true, sent: [REST] },
    ])("MUTATION: $cents cents made on the payment's other charge (an earlier try had reserved the whole: $asked) - the debt is answered from that charge's receipt and only the rest is sent", async ({ cents, asked, sent }) => {
      const { debt, kept, made } = await owing();
      if (asked) await send(debt);
      const other = await alsoTook(debt, "other", 10_000, { days: 1 });
      await db.$transaction((tx) => ledgerSync.syncBookingLedgerSettlements({ paymentId: debt.paymentId, store: tx }));
      await db.$transaction((tx) => doors.postBookingReceipts(tx, context, { paymentId: debt.paymentId, decision: { paymentIntentId: `${debt.id}-other`, collect: true } }));
      const x = made("X", cents, {}, `${debt.id}-other`);
      await held(debt, [debt], [x], other);
      await says(debt, x);
      expect([kept.slice(1).map((each) => each.amount), (await row(debt.operationId)).status]).toEqual([sent, "SUCCEEDED"]);
      await answered(debt);
      expect(await appOwes(debt)).toBe(0);
    });
  });
});
