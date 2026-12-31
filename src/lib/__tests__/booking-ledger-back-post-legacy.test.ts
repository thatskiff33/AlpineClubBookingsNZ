/**
 * The back-post's decisions about rows history never wrote (#4521 PR 1), against
 * the in-memory client: the live seeding writer and the live refund-row writer
 * run unmocked. `booking-ledger-back-post.realdb.test.ts` proves the same through
 * the whole back-post, with its locks and races, on PostgreSQL.
 */
import { describe, expect, it, vi } from "vitest";

import { completedReviewsWithoutRebase, judgeBackPost, legacyRefundFollowOn, planLegacyCardRefunds, readLegacyCardRefundPlan, recordLegacyCardRefunds, seedLegacyPaymentRows } from "@/lib/booking-ledger-back-post-legacy";
import type { BookingLedgerEvaluation, BookingLedgerIdentityResult } from "@/lib/booking-ledger-projection-census";
import type { BookingLedgerAcknowledgement } from "@/lib/booking-ledger-projection-census-report";
import type { BookingLedgerCensusRow } from "@/lib/booking-ledger-projection-census-row";
import { IntentLedgerRowOnAnotherPaymentError } from "@/lib/payment-intent-ledger-row-write";
import { LEGACY_PRIMARY_BACKFILL_REASON } from "@/lib/payment-transaction-status";
import { ensurePaymentTransactionsBackfilled } from "@/lib/payment-transactions";
import { MemberMoneyMemoryDb } from "./support/member-money-memory-db";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

const PAYMENT = "pay";
const REFUNDED_AT = new Date("2026-05-01T00:00:00.000Z");

function legacyPayment(overrides: Record<string, unknown> = {}) {
  const db = new MemberMoneyMemoryDb();
  db.seed("payment", {
    id: PAYMENT, bookingId: "b", source: "STRIPE", status: "REFUNDED", amountCents: 10_000, refundedAmountCents: 10_000,
    stripePaymentIntentId: "pi_1", additionalAmountCents: 0, ...overrides,
  });
  return db;
}

describe("a pre-ledger payment's missing rows, through the live seeding writer", () => {
  it("seeds the primary once, then nothing", async () => {
    const db = legacyPayment();
    expect(await seedLegacyPaymentRows(db.tx, PAYMENT)).toEqual([{ kind: "PRIMARY", amountCents: 10_000, refundedAmountCents: 10_000 }]);
    expect(await seedLegacyPaymentRows(db.tx, PAYMENT)).toEqual([]);
    expect(db.rows("paymentTransaction")).toHaveLength(1);
  });

  it("splits a primary and a paid additional charge, the refund taken from the primary first", async () => {
    const db = legacyPayment({ amountCents: 13_000, refundedAmountCents: 11_000, additionalPaymentIntentId: "pi_2", additionalAmountCents: 3_000, additionalPaymentStatus: "SUCCEEDED" });
    expect(await seedLegacyPaymentRows(db.tx, PAYMENT)).toEqual([
      { kind: "PRIMARY", amountCents: 10_000, refundedAmountCents: 10_000 },
      { kind: "ADDITIONAL", amountCents: 3_000, refundedAmountCents: 1_000 },
    ]);
  });

  it("seeds nothing for a payment that names no Stripe intent", async () => {
    expect(await seedLegacyPaymentRows(legacyPayment({ stripePaymentIntentId: null }).tx, PAYMENT)).toEqual([]);
  });

  /** Another writer's row lands after this payment is read and before its insert. */
  function racing(db: MemberMoneyMemoryDb, row: Record<string, unknown>) {
    const { createMany } = db.tx.paymentTransaction;
    db.tx.paymentTransaction.createMany = ((args: never) => {
      db.seed("paymentTransaction", { id: "winner", kind: "PRIMARY", source: "STRIPE", status: "REFUNDED", amountCents: 10_000, refundedAmountCents: 10_000, stripePaymentIntentId: "pi_1", insertionSeq: 1, ...row });
      return createMany(args);
    }) as never;
  }

  it("the loser of a race neither fails nor doubles the row: it reads the winner's", async () => {
    const db = legacyPayment();
    racing(db, { paymentId: PAYMENT });
    const payment = await ensurePaymentTransactionsBackfilled(db.tx, PAYMENT);
    expect(payment?.transactions.map((row) => row.id)).toEqual(["winner"]);
  });

  it("an intent whose row is on another payment is still refused, never passed over", async () => {
    const db = legacyPayment();
    racing(db, { paymentId: "someone-else" });
    await expect(ensurePaymentTransactionsBackfilled(db.tx, PAYMENT)).rejects.toThrow(IntentLedgerRowOnAnotherPaymentError);
  });
});

describe("a card refund with no refund row", () => {
  const charge = { paymentTransactionId: "tx_1", paymentIntentId: "pi_1", unexplainedCents: 10_000 };
  const took = (id: string, cents: number, overrides: Record<string, unknown> = {}) => ({
    id: `txn_${id}`, amountCents: -cents, currency: "nzd", stripeRefundId: `re_${id}`, paymentIntentId: "pi_1", stripeCreatedAt: REFUNDED_AT, ...overrides,
  });
  type Input = Parameters<typeof planLegacyCardRefunds>[0];
  const plan = (evidence: Input["evidence"], overrides: Partial<Input> = {}) =>
    planLegacyCardRefunds({ unexplainedCents: 10_000, charges: [charge], evidence, recorded: [], currency: "NZD", ...overrides });
  const proven = (result: ReturnType<typeof plan>) => (result.kind === "record" ? result.refunds.map((refund) => [refund.stripeRefundId, refund.amountCents]) : result.detail);

  it("records one refund, or each of two, under Stripe's own ids", () => {
    expect(proven(plan([took("a", 10_000)]))).toEqual([["re_a", 10_000]]);
    expect(proven(plan([took("b", 4_000), took("a", 6_000)]))).toEqual([["re_a", 6_000], ["re_b", 4_000]]);
  });

  it("with no stored record it is not proved, even where one refund of the whole total would fit", () => {
    expect(plan([])).toMatchObject({ kind: "unproven", unexplainedCents: 10_000, provenCents: 0, detail: expect.stringContaining("member-money:stripe-evidence --since") });
  });

  it.each([5_999, 6_001])("one cent out is not proved (%i with 4000)", (cents) => {
    expect(plan([took("a", cents), took("b", 4_000)])).toMatchObject({ kind: "unproven", provenCents: cents + 4_000 });
  });

  it("a refund Stripe put back is not proved, though the rest would sum", () => {
    const failed = { ...took("a", 0), id: "txn_failed", amountCents: 6_000 };
    expect(plan([took("a", 6_000), took("b", 4_000), failed])).toMatchObject({ kind: "unproven", detail: expect.stringContaining("one of them failed") });
  });

  it("another currency is not proved, though its number would sum", () => {
    expect(plan([took("a", 10_000, { currency: "aud" })])).toMatchObject({ kind: "unproven", detail: expect.stringContaining("is in aud, not NZD") });
  });

  it("two charges each answer for their own refunds: a right total on the wrong charge is not proved", () => {
    const charges = [{ ...charge, unexplainedCents: 6_000 }, { paymentTransactionId: "tx_2", paymentIntentId: "pi_2", unexplainedCents: 4_000 }];
    expect(plan([took("a", 6_000), took("b", 4_000, { paymentIntentId: "pi_2" })], { charges }).kind).toBe("record");
    expect(plan([took("a", 4_000), took("b", 6_000, { paymentIntentId: "pi_2" })], { charges })).toMatchObject({ kind: "unproven", provenCents: 10_000 });
  });

  it("asks for more of Stripe's records only where more could prove it", () => {
    const detail = (result: ReturnType<typeof plan>) => (result.kind === "unproven" ? result.detail : "");
    expect(detail(plan([took("a", 6_000)]))).toContain("member-money:stripe-evidence --since");
    // The seeding put the whole refund on the first charge; Stripe took it off the second.
    const charges = [charge, { paymentTransactionId: "tx_2", paymentIntentId: "pi_2", unexplainedCents: 0 }];
    expect(detail(plan([took("a", 10_000, { paymentIntentId: "pi_2" })], { charges }))).toContain("an officer compares the payment with Stripe");
    expect(detail(plan([took("a", 4_000, { paymentIntentId: "pi_2" })], { charges }))).toContain("an officer compares the payment with Stripe");
    for (const stuck of [took("a", 6_000, { currency: "aud" }), { ...took("a", 0), amountCents: 6_000 }]) {
      expect(detail(plan([stuck]))).toContain("an officer compares the payment with Stripe");
    }
  });

  it("is not recorded where that would raise a refund note nobody asks for today, or on a late capture", () => {
    const ask = (uncoveredCents: number, noneNeededCents = 0) => ({ uncoveredCents, noneNeededCents });
    const follow = (before: ReturnType<typeof ask>, after: ReturnType<typeof ask>, lateCaptureIntents: string[] = []) => legacyRefundFollowOn({ before, after, lateCaptureIntents });
    expect(follow(ask(4_000), ask(4_000))).toBeNull();
    expect(follow(ask(4_000), ask(0))).toBeNull();
    expect(follow(ask(4_000), ask(4_001))).toContain("refund note");
    // An officer already answered "none needed" for all of it.
    expect(follow(ask(0), ask(4_000, 4_000))).toBeNull();
    expect(follow(ask(0), ask(0), ["pi_1"])).toContain("pi_1 was captured after the booking was cancelled");
  });

  it("a refund this charge already records is left alone; one recorded any other way is not proved", () => {
    const recorded = { stripeRefundId: "re_b", paymentTransactionId: "tx_1", amountCents: 4_000, status: "succeeded" };
    const evidence = [took("a", 6_000), took("b", 4_000)];
    expect(proven(plan(evidence, { unexplainedCents: 6_000, charges: [{ ...charge, unexplainedCents: 6_000 }], recorded: [recorded] }))).toEqual([["re_a", 6_000]]);
    for (const differs of [{ amountCents: 3_999 }, { status: "failed" }, { paymentTransactionId: "tx_other" }]) {
      expect(plan(evidence, { unexplainedCents: 6_000, recorded: [{ ...recorded, ...differs }] })).toMatchObject({ kind: "unproven", detail: expect.stringContaining("already recorded differently") });
    }
  });

  it("a second record of one refund, or one naming no refund, is not proved", () => {
    expect(plan([took("a", 5_000), took("a", 5_000, { id: "txn_again" })]).kind).toBe("unproven");
    expect(plan([took("a", 10_000), took("x", 1, { stripeRefundId: null })]).kind).toBe("unproven");
  });

  /** The seeded payment as the census reads it. */
  function censusRow(db: MemberMoneyMemoryDb): BookingLedgerCensusRow {
    return {
      booking: { id: "b", status: "CANCELLED", deletedAt: null, organiserSettled: false, finalPriceCents: 10_000 },
      payment: { ...db.rows("payment")[0], creditAppliedCents: 0, changeFeeCents: 0 },
      transactions: db.rows("paymentTransaction"), refunds: db.rows("paymentRefund"),
      credits: [], tasks: [], modifications: [], recoveryOperations: [], cancellation: null, appeals: [], groupSettlement: null, groupChild: null, lines: [],
    } as unknown as BookingLedgerCensusRow;
  }

  it("reads the stored records of the seeded charge and writes each refund, leaving the refunded total as it was", async () => {
    const db = legacyPayment();
    await seedLegacyPaymentRows(db.tx, PAYMENT);
    db.seed("stripeBalanceTransactionEvidence", { ...took("a", 6_000), type: "refund" }, { ...took("b", 4_000), type: "payment_refund" }, { ...took("c", -10_000), type: "charge", stripeRefundId: null });
    const found = await readLegacyCardRefundPlan(db.tx, censusRow(db), "NZD");
    expect(found?.kind).toBe("record");
    if (found?.kind !== "record") return;
    expect(await recordLegacyCardRefunds(db.tx, PAYMENT, found.refunds)).toEqual([{ stripeRefundId: "re_a", amountCents: 6_000 }, { stripeRefundId: "re_b", amountCents: 4_000 }]);
    const [charged] = db.rows("paymentTransaction");
    expect(db.rows("paymentRefund")).toEqual([
      expect.objectContaining({ stripeRefundId: "re_a", paymentId: PAYMENT, paymentTransactionId: charged!.id, stripePaymentIntentId: "pi_1", amountCents: 6_000, currency: "nzd", status: "succeeded", stripeCreatedAt: REFUNDED_AT }),
      expect.objectContaining({ stripeRefundId: "re_b", amountCents: 4_000 }),
    ]);
    expect(charged).toMatchObject({ reason: LEGACY_PRIMARY_BACKFILL_REASON, refundedAmountCents: 10_000 });
    // Explained now: a second run finds nothing to do.
    expect(await readLegacyCardRefundPlan(db.tx, { ...censusRow(db), refunds: db.rows("paymentRefund").map((row, index) => ({ ...row, id: `r${index}` })) as never }, "NZD")).toBeNull();
  });

  it("finds a failed refund whose record names no charge", async () => {
    const db = legacyPayment();
    await seedLegacyPaymentRows(db.tx, PAYMENT);
    db.seed("stripeBalanceTransactionEvidence", { ...took("a", 10_000), type: "refund" }, { ...took("a", 0), id: "txn_failed", type: "refund_failure", amountCents: 10_000, paymentIntentId: null });
    expect(await readLegacyCardRefundPlan(db.tx, censusRow(db), "NZD")).toMatchObject({ kind: "unproven", detail: expect.stringContaining("failed") });
  });
});

describe("post or refuse, with the owner's acknowledgements", () => {
  const disagree = (identity: BookingLedgerIdentityResult["identity"], deltaCents: number): BookingLedgerIdentityResult =>
    ({ identity, status: "DISAGREE", columnCents: deltaCents, ledgerCents: 0, deltaCents, explainedBy: [] });
  const evaluation = (overrides: Partial<BookingLedgerEvaluation> = {}): BookingLedgerEvaluation => ({
    bookingId: "b", lineCount: 1, identities: [], coverage: [], bookingClass: null, bookingInstances: [], integrity: [],
    info: { unkeyedLines: 0, retainedCollectedCents: 0, ibUnallocatedAppliedCredit: null, groupSettlementUnpostable: null }, ...overrides,
  });
  const entry = (overrides: Partial<BookingLedgerAcknowledgement> = {}): BookingLedgerAcknowledgement => ({ bookingId: "b", identity: "CAPTURED", cents: 500, reference: "signed off", ...overrides });
  const captured = evaluation({ identities: [disagree("CAPTURED", 500)] });

  it("an exact entry lets its disagreement stand; without one it refuses", () => {
    expect(judgeBackPost(captured, [entry()])).toEqual({ kind: "post", used: [entry()], gone: [] });
    expect(judgeBackPost(captured, [])).toMatchObject({ kind: "refuse", reason: "CENSUS_WOULD_NOT_PASS", detail: "the census would report a disagreement" });
  });

  it("an entry for another booking, or another kind, does not", () => {
    expect(judgeBackPost(captured, [entry({ bookingId: "other" })])).toMatchObject({ kind: "refuse", reason: "CENSUS_WOULD_NOT_PASS" });
    expect(judgeBackPost(captured, [entry({ identity: "REFUNDED" })])).toMatchObject({ kind: "refuse", reason: "CENSUS_WOULD_NOT_PASS" });
    expect(judgeBackPost(captured, [entry({ identity: undefined, class: "REFUND_MIRROR_CREDIT_ALLOCATION" })])).toMatchObject({ kind: "refuse", reason: "CENSUS_WOULD_NOT_PASS" });
  });

  it.each([499, 501])("one cent out (%i) is stale, and refuses with both figures", (cents) => {
    expect(judgeBackPost(captured, [entry({ cents })])).toMatchObject({ kind: "refuse", reason: "ACKNOWLEDGEMENT_STALE", stale: [{ cents, foundCents: [500] }] });
  });

  it("a class entry matches to the cent the same way", () => {
    const classed = evaluation({ identities: [{ ...disagree("REFUNDED", 700), status: "CLASSIFIED", explainedBy: [{ name: "REFUND_MIRROR_CREDIT_ALLOCATION", cents: 700 }] }] });
    const signed = entry({ identity: undefined, class: "REFUND_MIRROR_CREDIT_ALLOCATION", cents: 700 });
    expect(judgeBackPost(classed, [signed])).toMatchObject({ kind: "post", used: [signed] });
    expect(judgeBackPost(classed, [{ ...signed, cents: 701 }])).toMatchObject({ kind: "refuse", reason: "ACKNOWLEDGEMENT_STALE" });
    // An unsigned class is still no refusal: the census reports it.
    expect(judgeBackPost(classed, [])).toMatchObject({ kind: "post", used: [] });
  });

  it("an entry whose finding is gone is handed back, never passed quietly", () => {
    expect(judgeBackPost(evaluation(), [entry()])).toEqual({ kind: "post", used: [], gone: [entry()] });
  });

  it.each(["JOURNAL", "JOURNAL_PENDING", "JOURNAL_REFUND_PAYABLE"] as const)("%s is never waived, signed off exactly or not", (identity) => {
    expect(judgeBackPost(evaluation({ identities: [disagree(identity, 500)] }), [entry({ identity })])).toMatchObject({ kind: "refuse", reason: "CENSUS_WOULD_NOT_PASS" });
  });

  it("nor is a coverage gap or an integrity finding, beside a disagreement that is", () => {
    expect(judgeBackPost({ ...captured, coverage: ["UNPOSTED_CREDIT"] }, [entry()])).toMatchObject({ kind: "refuse", detail: "the census would report coverage UNPOSTED_CREDIT" });
    expect(judgeBackPost({ ...captured, integrity: [{ bookingId: "b", lineId: "l", kind: "SOURCE_DRIFT", detail: "d" }] }, [entry()])).toMatchObject({ kind: "refuse", detail: "the census would report an integrity finding" });
  });
});

it("names the completed reviews that left no re-price row, and no other (#4521 Q4)", () => {
  const task = (id: string, overrides = {}) => ({ id, kind: "EDIT_FINANCIAL_REVIEW", status: "COMPLETED", ...overrides });
  const row = {
    tasks: [task("declined"), task("rebased"), task("open", { status: "OPEN" }), task("hand-back", { kind: "CANCELLED_BOOKING_HAND_BACK" })],
    modifications: [{ reviewRebase: { taskId: "rebased", movementCents: 0 } }, { reviewRebase: null }],
  } as unknown as BookingLedgerCensusRow;
  expect(completedReviewsWithoutRebase(row)).toEqual(["declined"]);
});
