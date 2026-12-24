import type { PrismaClient } from "@prisma/client";
import type Stripe from "stripe";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { memberMoneyEventKeys, postMemberMoneyEvent, readBookingRefundCensus } from "@/lib/member-money";
import { buildBookingCancellationRefundMetadata, cardRefundOperationRefundMetadata, refundSliceStripeIdempotencyKey } from "@/lib/payment-recovery-keys";
import { REFUND_SLICE_KEY_METADATA } from "@/lib/refund-slice-evidence";
import { cleanHistories, createHistoryBooking, historyNames, seedHistoryFixtures } from "./support/booking-ledger-history";
import { memberMoneyTestContext, MEMBER_MONEY_TEST_TAX_ANCHOR } from "./support/member-money-fixtures";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { resetStripeRaceHooks, stripeRaceHooks } from "./support/stripe-race-double";

/**
 * #5535 (INV-PAY-147): a debt whose own refund Stripe made but never answered for, then a dashboard refund answered
 * the debt and failed later. The failure moves the debt to a new Stripe key, so the re-send must look for the refund
 * made under the EARLIER key first, or the member is refunded twice. Every case goes through the real runner
 * (`runPaymentRecoveryOperationNow`) and the real recorders; only Stripe is doubled.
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
let sequence = 0;

type Debt = { id: string; paymentId: string; chargeId: string; intentId: string; operationId: string; key: string };

/** A 10,000 card payment, captured. In the journal (R01, R06), or on a booking the journal never held. */
async function paidByCard(journal: boolean): Promise<Debt> {
  const id = `${PREFIX}${++sequence}`;
  const paymentId = `${id}-payment`;
  await createHistoryBooking(db, names, id, { payment: { amountCents: CHARGED, source: "STRIPE" } });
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
  if (journal) {
    await db.$transaction((tx) => ledgerSync.syncBookingLedgerSettlements({ paymentId, store: tx }));
    await db.$transaction((tx) => doors.postBookingReceipts(tx, context, { paymentId, decision: { paymentIntentId: intentId, collect: true } }));
  }
  return { id, paymentId, chargeId: charge.id, intentId, operationId: `${id}-op`, key: `booking_cancel_refund_${id}_${charge.id}_${OWED}` };
}

/** That payment cancelled owing 4,000 back by card: R04 and R05 where the journal holds it, and the open recovery row. */
async function owedCardRefund(journal: boolean): Promise<Debt> {
  const debt = await paidByCard(journal);
  if (journal) {
    const booking = { bookingId: debt.id, lodgeId: names.lodgeId };
    const chargeIdentity = `booking:${debt.id}:test`;
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
      await postMemberMoneyEvent(tx, context, {
        kind: "ADJUSTMENT", eventKey: memberMoneyEventKeys.cancellation(debt.id, 0), origin: "APP", source: { kind: "BOOKING", id: debt.id, version: "cancel" }, reason: "Synthetic R04",
        legs: [
          { type: "revenue", account: "BOOKING_REVENUE", side: "DEBIT", grossCents: CHARGED, booking, chargeIdentity, evidence: {} },
          { type: "revenue", account: "BOOKING_REVENUE", side: "CREDIT", grossCents: CHARGED - OWED, booking, chargeIdentity, taxAnchorDate: MEMBER_MONEY_TEST_TAX_ANCHOR, evidence: {} },
          { type: "amount", account: "MEMBER_RECEIVABLE", side: "CREDIT", amountCents: OWED, booking, debtor: { kind: "MEMBER", memberId: names.memberId }, evidence: {} },
        ],
      });
      await doors.postRefundObligation(tx, context, { bookingId: debt.id, scope: "cancellation", id: debt.id, amountCents: OWED, origin: "APP", debtorRead: "booking-row", concession: false });
    });
  }
  await db.paymentRecoveryOperation.create({ data: { id: debt.operationId, type: "REFUND_BOOKING_MODIFICATION", bookingId: debt.id, paymentId: debt.paymentId, paymentIntentId: debt.intentId, amountCents: OWED,
    allocationPlan: [{ paymentTransactionId: debt.chargeId, amountCents: OWED }], idempotencyKey: `booking_cancel_refund_recovery_${debt.id}`, nextRetryAt: null, createdAt: RAISED_AT } });
  return debt;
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
  const listRefunds = vi.fn(async (_intentId: string) => [...made, ...elsewhere]);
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
    ] as const)("refunds once when the dashboard refund fails on the %s row and the app's own refund is recorded %s", async (shape, recorded) => {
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
      provider.elsewhere[0] = { ...dashboard, status: "failed" };
      await transactions.recordStripeRefundsAgainstTransaction({ paymentId: debt.paymentId, paymentTransactionId: debt.chargeId, refunds: provider.elsewhere });
      const [open, ...others] = await openRows(debt);
      expect(others).toEqual([]);
      expect(open!.id === debt.operationId).toBe(shape === "open");
      // 4. The re-send finds the app's own refund instead of making another.
      provider.listRefunds.mockClear();
      expect(await run(open!.id)).toBe("succeeded");
      expect(provider.made.map((refund) => refund.id)).toEqual([`re_${debt.id}_app1`]);
      expect(provider.asked).toEqual([debt.key]);
      expect(provider.listRefunds).toHaveBeenCalledTimes(1);
      expect(await rowOf(open!.id)).toMatchObject({ status: "SUCCEEDED", allocationPlan: [{ madeRefundId: provider.made[0]!.id }] });
      expect(await stillOwed(debt, open!.id)).toBe(0);
      expect(await refundedCents(debt)).toBe(OWED);
      expect(await refundNotes(debt)).toHaveLength(1);
      if (journal) expect((await db.$transaction((tx) => readBookingRefundCensus(tx, debt.paymentId))).map((finding) => finding.kind)).toEqual([]);
    });
  });

  it.each(["the cancellation's", "the first re-send's"])("a second re-send row takes a refund made under %s key", async (whose) => {
    const debt = await owedCardRefund(false);
    const { openId, firstResendKey } = await resentTwice(debt);
    const own = appRefund(debt, "own", whose === "the cancellation's" ? debt.key : firstResendKey);
    const provider = stripe(debt, { elsewhere: [own] });
    expect(await run(openId)).toBe("succeeded");
    expect(provider.asked).toEqual([]);
    expect(await rowOf(openId)).toMatchObject({ status: "SUCCEEDED", allocationPlan: [{ madeRefundId: own.id }] });
    expect(await stillOwed(debt, openId)).toBe(0);
    expect(await refundNotes(debt)).toHaveLength(1);
  });

  it("holds the row when two refunds carry earlier keys of the debt", async () => {
    const debt = await owedCardRefund(false);
    const { openId, firstResendKey } = await resentTwice(debt);
    const provider = stripe(debt, { elsewhere: [appRefund(debt, "ownA", debt.key), appRefund(debt, "ownB", firstResendKey)] });
    expect(await run(openId)).toBe("failed");
    expect(provider.asked).toEqual([]);
    const held = await rowOf(openId);
    expect(held).toMatchObject({ status: "FAILED", lastError: expect.stringContaining("under an earlier request for this debt") });
    expect(held.allocationPlan).toEqual([{ paymentTransactionId: debt.chargeId, amountCents: OWED, madeByOperationId: `${debt.id}-F1` }]);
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
    const provider = stripe(debt, { elsewhere: [own] });
    expect(await run(openId)).toBe("failed");
    expect(provider.asked).toEqual([]);
    expect(await rowOf(openId)).toMatchObject({ status: "FAILED", lastError: expect.stringContaining("under an earlier request for this debt") });
  });

  it("sends when the only app refund carries another debt's key", async () => {
    const debt = await owedCardRefund(false);
    const { openId } = await resentTwice(debt);
    const provider = stripe(debt, { elsewhere: [appRefund(debt, "other", `refund_request_other_${debt.chargeId}_${OWED}`)] });
    expect(await run(openId)).toBe("succeeded");
    expect(provider.asked).toEqual([`card_refund_failed_later_re_${debt.id}_D2_${debt.chargeId}_${OWED}`]);
    expect(await rowOf(openId)).toMatchObject({ allocationPlan: [{ madeRefundId: provider.made[0]!.id }] });
  });

  it("owes and re-sends once a refund taken this way that fails later", async () => {
    const debt = await owedCardRefund(false);
    const { openId } = await resentTwice(debt);
    const own = appRefund(debt, "own", debt.key);
    const provider = stripe(debt, { elsewhere: [own] });
    expect(await run(openId)).toBe("succeeded");
    provider.elsewhere[0] = { ...own, status: "failed" };
    await transactions.recordStripeRefundsAgainstTransaction({ paymentId: debt.paymentId, paymentTransactionId: debt.chargeId, refunds: provider.elsewhere });
    const [owed, ...others] = await openRows(debt);
    expect(others).toEqual([]);
    expect(owed!.idempotencyKey).toBe(`card_refund_failed_later_${own.id}`);
    expect((await rowOf(owed!.id)).allocationPlan).toMatchObject([{ madeByOperationId: debt.operationId }]);
    expect(await run(owed!.id)).toBe("succeeded");
    expect(provider.made).toHaveLength(1);
    expect(provider.asked).toEqual([`card_refund_failed_later_${own.id}_${debt.chargeId}_${OWED}`]);
    expect(await refundedCents(debt)).toBe(OWED);
  });

  describe("two equal edits of one kind, whose refunds carry the same metadata", () => {
    /** Both owed and closed together, neither slice marked: `re_..._one` paid the first, `re_..._two` the second. */
    async function twoEdits() {
      const debt = await paidByCard(false);
      const closedAt = new Date((refundCreatedSeconds + 100) * 1000);
      const refunds: Stripe.Refund[] = [];
      for (const [at, edit] of (["one", "two"] as const).entries()) {
        const row = { id: `${debt.id}-${edit}`, type: "REFUND_BOOKING_MODIFICATION" as const, bookingId: debt.id, idempotencyKey: `booking_modification_refund_recovery_${debt.id}-${edit}`, stripeKeyPrefix: `modify_dates_refund_${debt.id}-${edit}` };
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
      // Made before slices carried their key, so the recorded maker is all there is.
      const failing = { ...refunds[0]!, metadata: Object.fromEntries(Object.entries(refunds[0]!.metadata!).filter(([name]) => name !== REFUND_SLICE_KEY_METADATA)) };
      const provider = stripe(debt, { elsewhere: [failing, refunds[1]!] });
      await webhook(debt, provider.elsewhere);
      provider.elsewhere[0] = { ...failing, status: "failed" };
      await transactions.recordStripeRefundsAgainstTransaction({ paymentId: debt.paymentId, paymentTransactionId: debt.chargeId, refunds: provider.elsewhere });
      const [owed] = await openRows(debt);
      expect(await run(owed!.id)).toBe("failed");
      expect(provider.asked).toEqual([]);
      expect(await rowOf(owed!.id)).toMatchObject({ status: "FAILED", lastError: expect.stringContaining("under an earlier request for this debt") });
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
    for (const _attempt of [2, 3]) {
      await run(debt.operationId);
      expect(await rowOf(debt.operationId)).toMatchObject({ lastError: expect.stringContaining("The superseded-payment refund was made") });
    }
    expect(provider.made).toHaveLength(1);
    expect(provider.asked).toHaveLength(1);
    expect(await refundedCents(debt)).toBe(CHARGED);
  });
});
