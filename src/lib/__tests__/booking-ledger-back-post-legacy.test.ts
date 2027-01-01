/**
 * The back-post's decisions about rows history never wrote (#4521 PR 1), against
 * the in-memory client: the live seeding writer and the live refund-row writer
 * run unmocked. `booking-ledger-back-post.realdb.test.ts` proves the same through
 * the whole back-post, with its locks and races, on PostgreSQL.
 */
import { describe, expect, it, vi } from "vitest";

import { additionalPaymentEpisodeStartedAt, resolveAdditionalPaymentChase } from "@/lib/additional-payment-chase";
import { completedReviewsWithoutRebase, judgeBackPost, legacyRefundFollowOn, planLegacyCardRefunds, readLegacyCardRefundPlan, recordLegacyCardRefunds, seedLegacyPaymentRows } from "@/lib/booking-ledger-back-post-legacy";
import type { BookingLedgerEvaluation, BookingLedgerIdentityResult } from "@/lib/booking-ledger-projection-census";
import type { BookingLedgerAcknowledgement } from "@/lib/booking-ledger-projection-census-report";
import type { BookingLedgerCensusRow } from "@/lib/booking-ledger-projection-census-row";
import { IntentLedgerRowOnAnotherPaymentError, LegacyIntentNamedTwiceError } from "@/lib/payment-intent-ledger-row-write";
import { LEGACY_PRIMARY_BACKFILL_REASON } from "@/lib/payment-transaction-status";
import { ensurePaymentTransactionsBackfilled } from "@/lib/payment-transactions";
import { MemberMoneyMemoryDb } from "./support/member-money-memory-db";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

const PAYMENT = "pay";
const PAID_AT = new Date("2026-04-01T00:00:00.000Z");
const REFUNDED_AT = new Date("2026-05-01T00:00:00.000Z");

function legacyPayment(overrides: Record<string, unknown> = {}) {
  const db = new MemberMoneyMemoryDb();
  db.seed("payment", {
    id: PAYMENT, bookingId: "b", source: "STRIPE", status: "REFUNDED", amountCents: 10_000, refundedAmountCents: 10_000,
    stripePaymentIntentId: "pi_1", additionalAmountCents: 0, createdAt: PAID_AT, ...overrides,
  });
  return db;
}

/** Stripe's stored record of a charge it took. */
const captured = (intent: string, cents: number, overrides: Record<string, unknown> = {}) => ({
  id: `txn_${intent}`, type: "charge", amountCents: cents, currency: "nzd", stripeRefundId: null, paymentIntentId: intent, stripeCreatedAt: PAID_AT, ...overrides,
});
const seed = (db: MemberMoneyMemoryDb) => seedLegacyPaymentRows(db.tx, PAYMENT, "NZD");

describe("a pre-ledger payment's missing rows, through the live seeding writer", () => {
  it("seeds the primary once, then nothing", async () => {
    const db = legacyPayment();
    expect(await seed(db)).toEqual({ kind: "seeded", rows: [{ kind: "PRIMARY", amountCents: 10_000, refundedAmountCents: 10_000 }] });
    expect(await seed(db)).toEqual({ kind: "seeded", rows: [] });
    expect(db.rows("paymentTransaction")).toHaveLength(1);
  });

  it("splits a primary and a paid additional charge, the refund taken from the primary first", async () => {
    const db = legacyPayment({ amountCents: 13_000, refundedAmountCents: 11_000, additionalPaymentIntentId: "pi_2", additionalAmountCents: 3_000, additionalPaymentStatus: "SUCCEEDED" });
    db.seed("stripeBalanceTransactionEvidence", captured("pi_1", 10_000), captured("pi_2", 3_000));
    expect(await seed(db)).toEqual({ kind: "seeded", rows: [
      { kind: "PRIMARY", amountCents: 10_000, refundedAmountCents: 10_000 },
      { kind: "ADDITIONAL", amountCents: 3_000, refundedAmountCents: 1_000 },
    ] });
  });

  it("dates each row with its payment, so an old unpaid extra starts no reminder", async () => {
    const unpaid = { status: "SUCCEEDED", refundedAmountCents: 0, additionalPaymentIntentId: "pi_2", additionalAmountCents: 5_000, additionalPaymentStatus: "PENDING" };
    const db = legacyPayment(unpaid);
    /** The reminder cron's decision, reading the extra's row as it does: automatic chasing began on 1 June. */
    const reminder = (reminderSentAt: Date | null = null) => {
      const now = new Date("2026-07-20T00:00:00.000Z");
      const extra = db.rows("paymentTransaction").find((row) => row.kind === "ADDITIONAL");
      return resolveAdditionalPaymentChase({
        now, today: now, checkIn: new Date("2026-07-22T00:00:00.000Z"), checkOut: new Date("2026-07-24T00:00:00.000Z"),
        episodeStartedAt: additionalPaymentEpisodeStartedAt({ paymentCreatedAt: PAID_AT, latestAdditionalTransactionCreatedAt: extra?.createdAt as Date | undefined }),
        reminderSentAt, finalReminderSentAt: reminderSentAt, reminderDays: 3, chaseStartsAt: new Date("2026-06-01T00:00:00.000Z"),
      });
    };
    expect(reminder()).toBeNull();
    // An extra has never reached the total while unpaid, so no warning is cleared and nothing need prove it.
    expect(await seed(db)).toMatchObject({ kind: "seeded", rows: [{ kind: "PRIMARY" }, { kind: "ADDITIONAL", amountCents: 5_000 }] });
    expect(db.rows("paymentTransaction").map((row) => row.createdAt)).toEqual([PAID_AT, PAID_AT]);
    expect(reminder()).toBeNull();
    expect(reminder(new Date("2026-05-20T00:00:00.000Z"))).toBeNull();
  });

  describe("a collected extra no row records, which Net Collected warns about", () => {
    // The card took $200.00, then $50.00 that never reached the payment's $200.00 total.
    const extra = { status: "SUCCEEDED", amountCents: 20_000, refundedAmountCents: 0, additionalPaymentIntentId: "pi_2", additionalAmountCents: 5_000, additionalPaymentStatus: "SUCCEEDED" };
    const withCaptures = async (...rows: ReturnType<typeof captured>[]) => {
      const db = legacyPayment(extra);
      db.seed("stripeBalanceTransactionEvidence", ...rows);
      return seed(db);
    };

    it("is refused where Stripe's records show other charges, with both figures", async () => {
      expect(await withCaptures(captured("pi_1", 20_000), captured("pi_2", 5_000))).toEqual({
        kind: "refused", reason: "LEGACY_CAPTURE_UNPROVEN", detail: expect.stringContaining("an officer compares the payment with Stripe"),
        figures: [{ identity: "PRIMARY charge pi_1 (column is the row it would make, ledger is Stripe's record)", columnCents: 15_000, ledgerCents: 20_000, deltaCents: -5_000 }],
      });
    });

    it("is refused where Stripe's records are not stored, and says to fetch them", async () => {
      expect(await withCaptures(captured("pi_1", 15_000))).toMatchObject({
        kind: "refused", detail: expect.stringContaining("member-money:stripe-evidence --since"), figures: [{ columnCents: 5_000, ledgerCents: 0 }],
      });
    });

    it.each([
      ["one cent out", captured("pi_2", 4_999)],
      ["in another currency", captured("pi_2", 5_000, { currency: "aud" })],
      ["of a refund, not a charge", captured("pi_2", 5_000, { type: "refund" })],
    ])("is refused on a record %s", async (_name, row) => {
      expect(await withCaptures(captured("pi_1", 15_000), row)).toMatchObject({ kind: "refused", reason: "LEGACY_CAPTURE_UNPROVEN" });
    });

    it("is refused where the charge already on record leaves it outside the total", async () => {
      const db = legacyPayment(extra);
      db.seed("paymentTransaction", { id: "first", paymentId: PAYMENT, kind: "PRIMARY", source: "STRIPE", status: "SUCCEEDED", amountCents: 20_000, refundedAmountCents: 0, stripePaymentIntentId: "pi_1", createdAt: PAID_AT, insertionSeq: 1 });
      db.seed("stripeBalanceTransactionEvidence", captured("pi_1", 20_000), captured("pi_2", 5_000));
      expect(await seed(db)).toMatchObject({ kind: "refused", figures: [{ identity: expect.stringContaining("Payment total"), columnCents: 20_000, ledgerCents: 25_000 }] });
    });

    it("is seeded where they show exactly the charges it would make", async () => {
      expect(await withCaptures(captured("pi_1", 15_000), captured("pi_2", 5_000, { type: "payment" }))).toMatchObject({ kind: "seeded", rows: [{ amountCents: 15_000 }, { amountCents: 5_000 }] });
    });
  });

  it("a stored capture at another figure refuses the split even where no warning is at stake", async () => {
    // $100.00, then a $30.00 extra the payment no longer names, then one of $50.00 not yet paid: the total is $130.00.
    const overwritten = { status: "SUCCEEDED", amountCents: 13_000, refundedAmountCents: 0, additionalPaymentIntentId: "pi_3", additionalAmountCents: 5_000, additionalPaymentStatus: "PENDING" };
    const db = legacyPayment(overwritten);
    db.seed("stripeBalanceTransactionEvidence", captured("pi_1", 10_000), captured("pi_2", 3_000));
    expect(await seed(db)).toMatchObject({ kind: "refused", reason: "LEGACY_CAPTURE_UNPROVEN", figures: [{ columnCents: 13_000, ledgerCents: 10_000 }] });
    // An unpaid extra Stripe did take is contradicted the same way.
    const taken = legacyPayment({ ...overwritten, amountCents: 10_000 });
    taken.seed("stripeBalanceTransactionEvidence", captured("pi_3", 5_000));
    expect(await seed(taken)).toMatchObject({ kind: "refused", figures: [{ columnCents: 0, ledgerCents: 5_000 }] });
  });

  it("a payment naming one intent as both charges is refused, never seeded with half its money", async () => {
    const db = legacyPayment({ amountCents: 26_000, refundedAmountCents: 0, additionalPaymentIntentId: "pi_1", additionalAmountCents: 6_000, additionalPaymentStatus: "SUCCEEDED" });
    await expect(ensurePaymentTransactionsBackfilled(db.tx, PAYMENT)).rejects.toThrow(LegacyIntentNamedTwiceError);
    expect(await seed(db)).toMatchObject({ kind: "refused", reason: "ONE_CHARGE_NAMED_TWICE", detail: expect.stringContaining("pi_1") });
    expect(db.rows("paymentTransaction")).toEqual([]);
  });

  it("seeds nothing for a payment that names no Stripe intent", async () => {
    expect(await seed(legacyPayment({ stripePaymentIntentId: null }))).toEqual({ kind: "seeded", rows: [] });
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
    expect(await seed(db)).toMatchObject({ kind: "refused", reason: "CHARGE_ON_ANOTHER_PAYMENT", detail: expect.stringContaining("someone-else") });
    // Any other failure of the writer is still the booking's unexpected error, never one of these two.
    db.tx.paymentTransaction.createMany = (async () => { throw new Error("connection lost"); }) as never;
    await expect(seed(db)).rejects.toThrow("connection lost");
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
    const follow = (before: ReturnType<typeof ask>, after: ReturnType<typeof ask>, lateCaptureIntents: string[] = []) => legacyRefundFollowOn({ before, after, lateCaptureIntents, shortBeforeCents: 0, shortAfterCents: 0 });
    expect(follow(ask(4_000), ask(4_000))).toBeNull();
    expect(follow(ask(4_000), ask(0))).toBeNull();
    expect(follow(ask(4_000), ask(4_001))).toContain("refund note");
    // An officer already answered "none needed" for all of it.
    expect(follow(ask(0), ask(4_000, 4_000))).toBeNull();
    expect(follow(ask(0), ask(0), ["pi_1"])).toContain("pi_1 was captured after the booking was cancelled");
  });

  it("is not recorded where the refunded total would then read as short", () => {
    const none = { uncoveredCents: 0, noneNeededCents: 0 };
    const short = (shortBeforeCents: number, shortAfterCents: number) => legacyRefundFollowOn({ before: none, after: none, lateCaptureIntents: [], shortBeforeCents, shortAfterCents });
    expect(short(0, 3_000)).toContain("refunded total would then read as short");
    expect(short(3_000, 3_001)).toContain("refunded total would then read as short");
    // Short already for its own reason: recording the refund adds nothing.
    expect(short(3_000, 3_000)).toBeNull();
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
    await seed(db);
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
    await seed(db);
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
