/**
 * Unit witnesses for M6b (#4518): a group card payment that settled nothing, refunded by the webhook, in exact cents. The
 * webhook's own steps (`superseded-group-refund-journal.ts`) run over the real doors and an in-memory journal; only Stripe
 * and the audit are doubles. `member-money-group-refunds.realdb.test.ts` proves the same flow on PostgreSQL.
 */
import type Stripe from "stripe";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BookingJournalContext } from "@/lib/member-money/internal/journal-activity";
import type { MemberMoneyMemoryDb } from "./support/member-money-memory-db";

const mocks = vi.hoisted(() => ({
  db: null as unknown as MemberMoneyMemoryDb,
  journal: null as unknown as BookingJournalContext,
  listRefunds: vi.fn(),
  reportRefused: vi.fn(),
}));
// A transaction that throws leaves nothing behind, as in PostgreSQL.
vi.mock("@/lib/prisma", () => ({ prisma: new Proxy({}, { get: (_, name: string) => name === "$transaction"
  ? async (run: (tx: unknown) => Promise<unknown>) => {
    const { db } = mocks;
    db.globalLockHeld = false;
    await db.tx.$executeRaw`SAVEPOINT whole_transaction`;
    try { return await run(db.tx); } catch (error) { await db.tx.$executeRaw`ROLLBACK TO SAVEPOINT whole_transaction`; throw error; }
  }
  : (mocks.db.tx as unknown as Record<string, unknown>)[name] }) }));
vi.mock("@/lib/stripe", () => ({ listRefundsForPaymentIntent: mocks.listRefunds }));
vi.mock("@/lib/payment-transactions", () => ({ PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS: {}, reportCardRefundReservationRefused: mocks.reportRefused }));
vi.mock("@/lib/member-money/doors", async (original) => ({ ...(await original() as typeof import("@/lib/member-money/doors")),
  resolveBookingMoneyPostingContext: async () => mocks.journal }));

import { memberMoneyEventKeys as keys, postMemberMoneyEvent, readBookingReceiptCensus, readBookingRefundCensus } from "@/lib/member-money";
import { groupReceiptNamesPayment } from "@/lib/member-money/doors";
import { memberMoneyApplicationTotals, memberMoneyConservationProblems } from "@/lib/member-money/internal/application-state";
import { catchUpSupersededGroupRefund, recordHandMadeSupersededGroupRefunds, recordRefusedSupersededGroupRefund, recordSupersededGroupRefund, reserveSupersededGroupRefund, supersededGroupRefundKey } from "@/lib/superseded-group-refund-journal";
import { buildOrganiserChildCancellationRefundKey } from "@/lib/payment-recovery-keys";
import { GROUP_TEST_CONTEXT, GROUP_TEST_LODGE, groupJournal } from "./support/member-money-group-fixture";
import { MEMBER_MONEY_TEST_TAX_ANCHOR } from "./support/member-money-fixtures";

const INTENT = { id: "pi_group", amount: 10_000, created: 1781485200, latest_charge: { created: 1781485500 }, metadata: { type: "group_settlement", groupBookingId: "group" } } as unknown as Stripe.PaymentIntent;
const KEY = supersededGroupRefundKey("pi_group");
const CAPTURE = keys.capture("pi_group");
const DEBT = keys.refundObligation("capture-return", "pi_group");
const refund = (id: string, status = "succeeded") => ({ id, amount: 10_000, status, created: 1781489000, payment_intent: "pi_group", metadata: { groupBookingId: "group", reason: "group_settlement_superseded" } }) as unknown as Stripe.Refund;

/** A card group of two joiners whose payment has settled nothing yet, and the organiser's own booking, charged 8000. */
async function unsettledGroup(input: { organiser?: "charged" | "uncharged" | "no-payment"; joinerWithoutCharge?: boolean } = {}) {
  const g = await groupJournal({ a: { cents: 6_000, kind: "CARD_CAPTURE" }, b: { cents: 4_000, kind: "CARD_CAPTURE", ...input.joinerWithoutCharge ? { charge: null } : {} } });
  mocks.db = g.db;
  const settlement = g.db.rows("groupBookingSettlement")[0]!;
  settlement.status = "PENDING";
  const debtor = { kind: "MEMBER" as const, memberId: "member-organiser" };
  const booking = { bookingId: "organiser", lodgeId: GROUP_TEST_LODGE };
  g.db.seed("booking", { id: "organiser", lodgeId: GROUP_TEST_LODGE, memberId: debtor.memberId });
  if (input.organiser !== "no-payment") g.db.seed("payment", { id: "organiser-payment", bookingId: "organiser" });
  const root = keys.bookingCharge("organiser");
  if (input.organiser !== "uncharged") await postMemberMoneyEvent(g.db.tx, GROUP_TEST_CONTEXT, { kind: "CHARGE", eventKey: root, origin: "APP", source: { kind: "BOOKING", id: "organiser", version: "1" },
    reason: "Synthetic R01", obligations: [{ key: root, kind: "CHARGE", debtor, faceCents: 8_000, evidence: {} }], legs: [
      { type: "amount", account: "MEMBER_RECEIVABLE", side: "DEBIT", amountCents: 8_000, booking, debtor, obligationKey: root, evidence: {} },
      { type: "revenue", account: "BOOKING_REVENUE", side: "CREDIT", grossCents: 8_000, booking, chargeIdentity: "booking:organiser:nights", taxAnchorDate: MEMBER_MONEY_TEST_TAX_ANCHOR, evidence: {} },
    ] });
  return {
    ...g,
    /** The settle that reads the payment as its group's, as `applyGroupSettlementSucceeded` does under `lock(1)`. */
    async settleAfterAll() { settlement.status = "SUCCEEDED"; g.db.globalLockHeld = true; await g.settle(); },
    /** The same settle by the previous release, which takes nothing off: it reads no intent on the settlement. */
    async settleOnPreviousRelease() {
      settlement.stripePaymentIntentId = null;
      await this.settleAfterAll();
      settlement.stripePaymentIntentId = "pi_group";
    },
    family: () => memberMoneyApplicationTotals(g.db.applicationState("organiser")).families.get(DEBT) ?? { funded: 0, paid: 0, reserved: 0 },
    problems: () => memberMoneyConservationProblems(g.db.applicationState("organiser")),
    /** Everything the censuses say of the organiser's booking and, once it is settled, the group: only a settle writes its shares. */
    async named() {
      return [...await readBookingRefundCensus(g.db.tx, "organiser-payment"), ...await readBookingReceiptCensus(g.db.tx, "organiser-payment"), ...settlement.status === "SUCCEEDED" ? await g.census() : []].map((f) => f.kind);
    },
  };
}

beforeEach(() => { vi.clearAllMocks(); mocks.journal = GROUP_TEST_CONTEXT; mocks.listRefunds.mockResolvedValue([]); });

describe("M6b: a group card payment that settled nothing", () => {
  it("uses the settlement's organiser and keeps that booking when the intent is replaced", async () => {
    const g = await unsettledGroup();
    const conflicting = { ...INTENT, metadata: { ...INTENT.metadata, groupBookingId: "another" } };
    await reserveSupersededGroupRefund(conflicting, KEY, []);
    expect(g.family().reserved).toBe(10_000);
    g.db.rows("groupBookingSettlement")[0]!.stripePaymentIntentId = null;
    await recordSupersededGroupRefund(conflicting, refund("re_1"), KEY);
    expect(g.family()).toMatchObject({ paid: 10_000, reserved: 0 });
  });

  it.each([{ amount: 3_000 }, { metadata: { reason: "group_settlement_superseded", groupBookingId: "another" } }])("does not accept an inconsistent earlier refund as the automatic refund: %o", async (change) => {
    const g = await unsettledGroup();
    const earlier = { ...refund("re_partial"), ...change };
    expect(await reserveSupersededGroupRefund(INTENT, KEY, [earlier])).toBe("refused");
    expect(g.family()).toMatchObject({ paid: earlier.amount, reserved: 0 });
  });

  it("records the cash and the debt and reserves it before Stripe, then the refund pays it, each once", async () => {
    const g = await unsettledGroup();
    expect(await reserveSupersededGroupRefund(INTENT, KEY, [])).toBe("send");
    expect(g.legs(CAPTURE)).toEqual([["MEMBER_RECEIVABLE", "CREDIT", 10_000, "member-organiser", "organiser"], ["STRIPE_CLEARING", "DEBIT", 10_000, null, "organiser"]]);
    // Dated when Stripe took it, from the charge.
    expect((g.event(CAPTURE)!.effectiveAt as Date).toISOString()).toBe(new Date(1781485500_000).toISOString());
    expect(g.legs(DEBT)).toEqual([["MEMBER_RECEIVABLE", "DEBIT", 10_000, "member-organiser", "organiser"], ["REFUND_PAYABLE", "CREDIT", 10_000, "member-organiser", "organiser"]]);
    expect(g.db.rows("memberMoneyRefundReservation")).toEqual([expect.objectContaining({ attemptKey: KEY, stripePaymentIntentId: "pi_group", paymentTransactionId: "pi_group", amountCents: 10_000 })]);
    expect(await g.named()).toEqual(["STRANDED_RESERVATION"]);

    await recordSupersededGroupRefund(INTENT, refund("re_1"), KEY);
    expect(g.legs(keys.refund("re_1"))).toEqual([["REFUND_PAYABLE", "DEBIT", 10_000, "member-organiser", "organiser"], ["STRIPE_CLEARING", "CREDIT", 10_000, null, "organiser"]]);
    expect(g.family()).toMatchObject({ funded: 10_000, paid: 10_000, reserved: 0 });
    // No census is troubled by cash no row holds: not over-collected, not unapplied, not a missing receipt.
    expect(await g.named()).toEqual([]);
    expect(g.problems()).toEqual([]);

    const writes = g.db.writes.length;
    expect(await reserveSupersededGroupRefund(INTENT, KEY, [refund("re_1")])).toBe("send");
    await recordSupersededGroupRefund(INTENT, refund("re_1"), KEY);
    expect(g.db.writes.length).toBe(writes);
  });

  it.each([
    ["the organiser's booking has no R01", "uncharged" as const, INTENT, true],
    ["the organiser's booking has no payment", "no-payment" as const, INTENT, true],
    ["the payment names no group", "charged" as const, { ...INTENT, metadata: { type: "group_settlement" } } as unknown as Stripe.PaymentIntent, true],
    ["the journal is inactive", "charged" as const, INTENT, false],
  ])("posts nothing, and still sends the refund, when %s", async (_label, organiser, intent, active) => {
    const g = await unsettledGroup({ organiser });
    if (!active) mocks.journal = { inactive: "unusable-currency", detail: "test" };
    const writes = g.db.writes.length;
    expect(await reserveSupersededGroupRefund(intent, KEY, [])).toBe("send");
    await recordSupersededGroupRefund(intent, refund("re_1"), KEY);
    await catchUpSupersededGroupRefund(intent);
    expect(g.db.writes.length).toBe(writes);
    expect(mocks.listRefunds).not.toHaveBeenCalled();
  });

  it("posts nothing when the group was paid by it since the apply was asked", async () => {
    const g = await unsettledGroup();
    await g.settleAfterAll();
    const writes = g.db.writes.length;
    expect(await reserveSupersededGroupRefund(INTENT, KEY, [])).toBe("group-paid");
    expect(g.db.writes.length).toBe(writes);
  });

  it("MUTATION: posts nothing for a payment that paid the group, was refunded in full and has since been replaced", async () => {
    const g = await unsettledGroup();
    await g.settleAfterAll();
    // The settle's own webhook failed after it committed; the organiser then started another card payment.
    Object.assign(g.db.rows("groupBookingSettlement")[0]!, { status: "PENDING", stripePaymentIntentId: "pi_second" });
    const writes = g.db.writes.length;
    expect(await reserveSupersededGroupRefund(INTENT, KEY, [])).toBe("group-paid");
    expect(g.db.writes.length).toBe(writes);
    // CONTROL: the second payment, which no receipt names, is still recorded as owed back when it settles nothing.
    expect(await reserveSupersededGroupRefund({ ...INTENT, id: "pi_second" }, supersededGroupRefundKey("pi_second"), [])).toBe("send");
  });

  it("MUTATION: refuses a second refund of the payment, whatever its key, and reports it", async () => {
    const g = await unsettledGroup();
    await reserveSupersededGroupRefund(INTENT, KEY, []);
    await recordSupersededGroupRefund(INTENT, refund("re_1"), KEY);
    expect(await reserveSupersededGroupRefund(INTENT, `${KEY}_refused1`, [refund("re_1")])).toBe("refused");
    expect(mocks.reportRefused).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ attemptKey: `${KEY}_refused1`, amountCents: 10_000 }), expect.any(Error));
    expect(g.family()).toMatchObject({ paid: 10_000, reserved: 0 });
  });

  it("frees the reservation of a refund Stripe refused outright, and the next delivery's own key reserves it again", async () => {
    const g = await unsettledGroup();
    await reserveSupersededGroupRefund(INTENT, KEY, []);
    await recordSupersededGroupRefund(INTENT, refund("re_1", "failed"), KEY);
    expect(g.event(keys.refund("re_1"))).toBeNull();
    expect(g.family()).toMatchObject({ paid: 0, reserved: 0 });
    expect(await reserveSupersededGroupRefund(INTENT, `${KEY}_refused1`, [refund("re_1", "failed")])).toBe("send");
    await recordSupersededGroupRefund(INTENT, refund("re_2"), `${KEY}_refused1`);
    expect(g.family()).toMatchObject({ paid: 10_000, reserved: 0 });
    expect(await g.named()).toEqual([]);
  });

  it("MUTATION: the next key reserves it when the refusal of the last one was never recorded", async () => {
    const g = await unsettledGroup();
    await reserveSupersededGroupRefund(INTENT, KEY, []);
    expect(await reserveSupersededGroupRefund(INTENT, `${KEY}_refused1`, [refund("re_1", "failed")])).toBe("send");
    expect(g.family()).toMatchObject({ paid: 0, reserved: 10_000 });
    expect(mocks.reportRefused).not.toHaveBeenCalled();
  });

  it("takes the refund's cash back when Stripe fails it later, once, and only for this sender's refunds", async () => {
    const g = await unsettledGroup();
    await reserveSupersededGroupRefund(INTENT, KEY, []);
    await recordSupersededGroupRefund(INTENT, refund("re_1"), KEY);
    // Another payment's refund, or a refund this payment's journal never held.
    expect(await recordRefusedSupersededGroupRefund({ ...refund("re_1", "failed"), payment_intent: "pi_other" } as never)).toBe(false);
    expect(await recordRefusedSupersededGroupRefund(refund("re_unknown", "failed"))).toBe(false);
    expect(g.family()).toMatchObject({ paid: 10_000 });
    expect(await recordRefusedSupersededGroupRefund(refund("re_1", "failed"))).toBe(true);
    expect(g.reversed(keys.refund("re_1"))).toBe(true);
    expect(g.family()).toMatchObject({ paid: 0, reserved: 0 });
    const writes = g.db.writes.length;
    expect(await recordRefusedSupersededGroupRefund(refund("re_1", "failed"))).toBe(true);
    expect(g.db.writes.length).toBe(writes);
  });

  it("MUTATION: a refund Stripe failed and never told the app of is taken back before the next one is reserved", async () => {
    const g = await unsettledGroup();
    await reserveSupersededGroupRefund(INTENT, KEY, []);
    await recordSupersededGroupRefund(INTENT, refund("re_1"), KEY);
    expect(await reserveSupersededGroupRefund(INTENT, `${KEY}_refused1`, [refund("re_1", "failed")])).toBe("send");
    expect(g.reversed(keys.refund("re_1"))).toBe(true);
    expect(g.family()).toMatchObject({ paid: 0, reserved: 10_000 });
    expect(mocks.reportRefused).not.toHaveBeenCalled();
  });

  it("a delivery with nothing left to refund records the refund an earlier one made and lost, and otherwise asks Stripe nothing", async () => {
    const g = await unsettledGroup();
    await catchUpSupersededGroupRefund(INTENT);
    expect(mocks.listRefunds).not.toHaveBeenCalled();
    await reserveSupersededGroupRefund(INTENT, KEY, []);
    mocks.listRefunds.mockResolvedValue([refund("re_0", "failed"), refund("re_1")]);
    await catchUpSupersededGroupRefund(INTENT);
    expect(g.family()).toMatchObject({ paid: 10_000, reserved: 0 });
    await catchUpSupersededGroupRefund(INTENT);
    // The second look is for a failure Stripe told the app of before the refund was recorded; the later delivery asks nothing.
    expect(mocks.listRefunds).toHaveBeenCalledTimes(2);
  });

  it("MUTATION: takes the app's own refund back when Stripe failed it while it was being recorded, though a settle released what it answered", async () => {
    const g = await unsettledGroup();
    await reserveSupersededGroupRefund(INTENT, KEY, []);
    await g.settleAfterAll();
    // Stripe's news comes first, with nothing recorded and nothing open to wait for.
    expect(await recordRefusedSupersededGroupRefund(refund("re_1", "failed"))).toBe(false);
    mocks.listRefunds.mockResolvedValue([refund("re_1", "failed")]);
    await recordSupersededGroupRefund(INTENT, refund("re_1"), KEY);
    expect(g.reversed(keys.refund("re_1"))).toBe(true);
    expect(await g.named()).toEqual([]);
  });

  it("MUTATION: a refund Stripe failed before the app recorded making it is asked for again, not lost", async () => {
    const g = await unsettledGroup();
    await reserveSupersededGroupRefund(INTENT, KEY, []);
    await expect(recordRefusedSupersededGroupRefund(refund("re_1", "failed"))).rejects.toThrow(/before the app recorded it/);
    await recordSupersededGroupRefund(INTENT, refund("re_1"), KEY);
    expect(await recordRefusedSupersededGroupRefund(refund("re_1", "failed"))).toBe(true);
    expect(g.family()).toMatchObject({ paid: 0, reserved: 0 });
  });

  it("MUTATION: a refund made, never recorded and then failed by Stripe is released by the payment's next delivery, and its failure is then taken", async () => {
    const g = await unsettledGroup();
    await reserveSupersededGroupRefund(INTENT, KEY, []);
    // The delivery that made re_1 stopped before recording it, and Stripe failed it before the redelivery.
    mocks.listRefunds.mockResolvedValue([refund("re_1", "failed")]);
    await expect(recordRefusedSupersededGroupRefund(refund("re_1", "failed"))).rejects.toThrow(/before the app recorded it/);
    await catchUpSupersededGroupRefund(INTENT);
    expect(g.family()).toMatchObject({ paid: 0, reserved: 0 });
    expect(await recordRefusedSupersededGroupRefund(refund("re_1", "failed"))).toBe(false);
    expect(g.problems()).toEqual([]);
  });

  it("MUTATION: a standing refund the journal has no room for never answers the open request", async () => {
    const g = await unsettledGroup();
    await reserveSupersededGroupRefund(INTENT, KEY, []);
    mocks.listRefunds.mockResolvedValue([{ ...refund("re_over"), amount: 10_001 }]);
    await catchUpSupersededGroupRefund(INTENT);
    expect(g.event(keys.refund("re_over"))).toBeNull();
    expect(g.family()).toMatchObject({ paid: 0, reserved: 10_000 });
  });

  it("MUTATION: a refund already recorded as refused is not asked for again while the request that replaces it waits", async () => {
    const g = await unsettledGroup();
    await reserveSupersededGroupRefund(INTENT, KEY, []);
    await recordSupersededGroupRefund(INTENT, refund("re_1", "failed"), KEY);
    // The redelivery reserves the next key, and its Stripe call has not answered yet.
    await reserveSupersededGroupRefund(INTENT, `${KEY}_r1`, [refund("re_1", "failed")]);
    expect(g.family()).toMatchObject({ paid: 0, reserved: 10_000 });
    expect(await recordRefusedSupersededGroupRefund(refund("re_1", "failed"))).toBe(false);
    // Another refund, which that open request may yet turn out to be, still waits for it.
    await expect(recordRefusedSupersededGroupRefund(refund("re_2", "failed"))).rejects.toThrow(/before the app recorded it/);
  });
});

describe("M6b: staff refund the payment by hand in Stripe", () => {
  const byHand = (id: string, amount = 10_000, status = "succeeded") => ({ ...refund(id, status), amount, metadata: {} }) as unknown as Stripe.Refund;

  it.each([
    ["Stripe refused the app's", async () => recordSupersededGroupRefund(INTENT, refund("re_1", "failed"), KEY)],
    ["Stripe failed the app's later", async () => { await recordSupersededGroupRefund(INTENT, refund("re_1"), KEY); await recordRefusedSupersededGroupRefund(refund("re_1", "failed")); }],
    ["the app's request was never answered", async () => undefined],
  ])("MUTATION: pays the debt once after %s, and is taken back if Stripe fails it too", async (_label, before) => {
    const g = await unsettledGroup();
    await reserveSupersededGroupRefund(INTENT, KEY, []);
    await before();
    await recordHandMadeSupersededGroupRefunds("pi_group", [refund("re_1", "failed"), byHand("re_hand")]);
    expect(g.legs(keys.refund("re_hand"))).toEqual([["REFUND_PAYABLE", "DEBIT", 10_000, "member-organiser", "organiser"], ["STRIPE_CLEARING", "CREDIT", 10_000, null, "organiser"]]);
    expect(g.family()).toMatchObject({ funded: 10_000, paid: 10_000, reserved: 0 });
    expect(await g.named()).toEqual([]);
    const writes = g.db.writes.length;
    await recordHandMadeSupersededGroupRefunds("pi_group", [byHand("re_hand")]);
    expect(g.db.writes.length).toBe(writes);
    expect(await recordRefusedSupersededGroupRefund(byHand("re_hand", 10_000, "failed"))).toBe(true);
    expect(g.family()).toMatchObject({ paid: 0, reserved: 0 });
  });

  it("pays each part of it, and leaves the app's own refund to its sender", async () => {
    const g = await unsettledGroup();
    await reserveSupersededGroupRefund(INTENT, KEY, []);
    await recordHandMadeSupersededGroupRefunds("pi_group", [refund("re_1")]);
    expect(g.family()).toMatchObject({ paid: 0, reserved: 10_000 });
    await recordHandMadeSupersededGroupRefunds("pi_group", [byHand("re_a", 3_000), byHand("re_b", 7_000)]);
    expect(g.family()).toMatchObject({ paid: 10_000, reserved: 0 });
    expect(g.problems()).toEqual([]);
  });

  it("MUTATION: takes back the app's failed refund it replaces first, when Stripe's news of that failure is late", async () => {
    const g = await unsettledGroup();
    await reserveSupersededGroupRefund(INTENT, KEY, []);
    await recordSupersededGroupRefund(INTENT, refund("re_1"), KEY);
    await recordHandMadeSupersededGroupRefunds("pi_group", [refund("re_1", "failed"), byHand("re_hand")]);
    expect([g.reversed(keys.refund("re_1")), g.reversed(keys.refund("re_hand"))]).toEqual([true, false]);
    // The late news changes nothing.
    expect(await recordRefusedSupersededGroupRefund(refund("re_1", "failed"))).toBe(true);
    expect(g.family()).toMatchObject({ paid: 10_000, reserved: 0 });
    expect(await g.named()).toEqual([]);
  });

  it("MUTATION: takes one back that Stripe failed while it was being recorded", async () => {
    const g = await unsettledGroup();
    await reserveSupersededGroupRefund(INTENT, KEY, []);
    mocks.listRefunds.mockResolvedValue([byHand("re_hand", 10_000, "failed")]);
    await recordHandMadeSupersededGroupRefunds("pi_group", [byHand("re_hand")]);
    expect(g.reversed(keys.refund("re_hand"))).toBe(true);
    expect(g.family()).toMatchObject({ paid: 0, reserved: 0 });
    expect(await reserveSupersededGroupRefund(INTENT, KEY, [byHand("re_other")])).toBe("refused");
    expect(g.family()).toMatchObject({ paid: 10_000 });
  });

  it("MUTATION: a redelivery takes it back when that second look at Stripe failed", async () => {
    const g = await unsettledGroup();
    await reserveSupersededGroupRefund(INTENT, KEY, []);
    mocks.listRefunds.mockRejectedValueOnce(new Error("Stripe is down"));
    await expect(recordHandMadeSupersededGroupRefunds("pi_group", [byHand("re_hand")])).rejects.toThrow("Stripe is down");
    expect(g.family()).toMatchObject({ paid: 10_000 });
    await recordHandMadeSupersededGroupRefunds("pi_group", [byHand("re_hand", 10_000, "failed")]);
    expect(g.family()).toMatchObject({ paid: 0, reserved: 0 });
  });

  it("MUTATION: takes one back that Stripe failed while the payment's delivery was recording it", async () => {
    const g = await unsettledGroup();
    mocks.listRefunds.mockResolvedValue([byHand("re_hand", 10_000, "failed")]);
    expect(await reserveSupersededGroupRefund(INTENT, KEY, [byHand("re_hand")])).toBe("refused");
    expect(g.family()).toMatchObject({ paid: 0, reserved: 0 });
  });

  it("MUTATION: a delivery with nothing left to refund records one staff made that the journal was never told of", async () => {
    const g = await unsettledGroup();
    await reserveSupersededGroupRefund(INTENT, KEY, []);
    mocks.listRefunds.mockResolvedValue([refund("re_1", "failed"), byHand("re_hand")]);
    await catchUpSupersededGroupRefund(INTENT);
    expect(g.reversed(keys.refund("re_hand"))).toBe(false);
    expect(g.family()).toMatchObject({ paid: 10_000, reserved: 0 });
    expect(await g.named()).toEqual([]);
  });

  it("MUTATION: and does so when Stripe had refused the app's own, which released its request", async () => {
    const g = await unsettledGroup();
    await reserveSupersededGroupRefund(INTENT, KEY, []);
    await recordSupersededGroupRefund(INTENT, refund("re_1", "failed"), KEY);
    mocks.listRefunds.mockResolvedValue([refund("re_1", "failed"), byHand("re_hand")]);
    await catchUpSupersededGroupRefund(INTENT);
    expect(g.family()).toMatchObject({ paid: 10_000, reserved: 0 });
  });

  it("MUTATION: a failed hand-made refund does not release the app's own open request", async () => {
    const g = await unsettledGroup();
    await reserveSupersededGroupRefund(INTENT, KEY, []);
    mocks.listRefunds.mockResolvedValue([byHand("re_hand", 10_000, "failed")]);
    await catchUpSupersededGroupRefund(INTENT);
    expect(g.family()).toMatchObject({ paid: 0, reserved: 10_000 });
  });

  it.each(["organiser_cancellation", "organiser_child_appeal", "organiser_child_reduction"])("MUTATION: leaves a joiner's own refund (%s) to its recorder, though a stale debt of the payment is still live", async (reason) => {
    const g = await unsettledGroup();
    await reserveSupersededGroupRefund(INTENT, KEY, []);
    await g.settleOnPreviousRelease();
    const writes = g.db.writes.length;
    await recordHandMadeSupersededGroupRefunds("pi_group", [{ ...byHand("re_joiner", 6_000), metadata: { reason } } as never]);
    expect(g.db.writes.length).toBe(writes);
    expect(g.event(keys.refund("re_joiner"))).toBeNull();
  });

  it("MUTATION: leaves a joiner's own failed refund to its recorder, once the payment has settled its group", async () => {
    const g = await unsettledGroup();
    await reserveSupersededGroupRefund(INTENT, KEY, []);
    await g.settleAfterAll();
    const booking = { bookingId: "a", lodgeId: GROUP_TEST_LODGE };
    await postMemberMoneyEvent(g.db.tx, GROUP_TEST_CONTEXT, { kind: "REFUND", eventKey: keys.refund("re_joiner"), origin: "STRIPE", source: { kind: "REFUND", id: "re_joiner", version: "1" }, reason: "Synthetic R12", legs: [
      { type: "amount", account: "MEMBER_RECEIVABLE", side: "DEBIT", amountCents: 6_000, booking, debtor: { kind: "MEMBER", memberId: "member-a" }, evidence: {} },
      { type: "amount", account: "STRIPE_CLEARING", side: "CREDIT", amountCents: 6_000, booking, evidence: {} },
    ] });
    await recordHandMadeSupersededGroupRefunds("pi_group", [{ ...byHand("re_joiner", 6_000, "failed"), metadata: { reason: "organiser_child_reduction" } } as never]);
    expect(g.reversed(keys.refund("re_joiner"))).toBe(false);
  });

  it("posts nothing for a payment the journal does not say is owed back", async () => {
    const g = await unsettledGroup();
    await recordHandMadeSupersededGroupRefunds("pi_group", [byHand("re_hand")]);
    await reserveSupersededGroupRefund(INTENT, KEY, []);
    await g.settleAfterAll();
    const writes = g.db.writes.length;
    await recordHandMadeSupersededGroupRefunds("pi_group", [byHand("re_hand")]);
    expect(g.db.writes.length).toBe(writes);
  });

  it("MUTATION: one already made when the payment is delivered is recorded, and Stripe is not asked for another", async () => {
    const g = await unsettledGroup();
    expect(await reserveSupersededGroupRefund(INTENT, KEY, [byHand("re_hand")])).toBe("refused");
    expect(mocks.reportRefused).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ attemptKey: KEY }), expect.any(Error));
    expect(g.family()).toMatchObject({ paid: 10_000, reserved: 0 });
    expect(await g.named()).toEqual([]);
  });

  it("still sends the refund when the organiser's booking is outside the journal, whatever staff made", async () => {
    const g = await unsettledGroup({ organiser: "uncharged" });
    const writes = g.db.writes.length;
    expect(await reserveSupersededGroupRefund(INTENT, KEY, [byHand("re_hand")])).toBe("send");
    expect(g.db.writes.length).toBe(writes);
  });
});

describe("M6b: the payment settles its group after a delivery recorded it as owed back", () => {
  it("takes the debt, its reservation and its cash off, and counts the money once, on the group", async () => {
    const g = await unsettledGroup();
    await reserveSupersededGroupRefund(INTENT, KEY, []);
    await g.settleAfterAll();
    expect([g.reversed(CAPTURE), g.reversed(DEBT)]).toEqual([true, true]);
    expect(g.family()).toMatchObject({ paid: 0, reserved: 0 });
    expect(g.legs(keys.groupReceipt("settlement"))).toContainEqual(["STRIPE_CLEARING", "DEBIT", 10_000, null, null]);
    expect([g.collected("a"), g.collected("b")]).toEqual([6_000, 4_000]);
    expect(await g.named()).toEqual([]);
    expect(g.problems()).toEqual([]);
  });

  it("MUTATION: recognises each payment the group's receipts name, once the settlement has moved on, and no other", async () => {
    const g = await unsettledGroup();
    await g.settleAfterAll();
    await g.payAgain({ c: { cents: 4_500 } });
    // The settlement now points at a third payment, so only the receipts can answer.
    g.db.rows("groupBookingSettlement")[0]!.stripePaymentIntentId = "pi_third";
    g.db.seed("groupBooking", { id: "other-group", organiserBookingId: "organiser" });
    g.db.seed("groupBookingSettlement", { id: "other-settlement", groupBookingId: "other-group", source: "STRIPE", status: "PENDING", amountCents: 1_000, stripePaymentIntentId: null });
    const names = (group: string, intent: string) => groupReceiptNamesPayment(g.db.tx, group, intent);
    expect([await names("group", "pi_group"), await names("group", "pi_second")]).toEqual([true, true]);
    expect([await names("group", "pi_third"), await names("other-group", "pi_group"), await names("other-group", "pi_second"), await names("no-group", "pi_group")]).toEqual([false, false, false, false]);
    const writes = g.db.writes.length;
    for (const id of ["pi_group", "pi_second"]) expect(await reserveSupersededGroupRefund({ ...INTENT, id } as Stripe.PaymentIntent, supersededGroupRefundKey(id), [])).toBe("group-paid");
    expect(g.db.writes.length).toBe(writes);
  });

  it("leaves a refund already made where it is, and the group census names the payment", async () => {
    const g = await unsettledGroup();
    await reserveSupersededGroupRefund(INTENT, KEY, []);
    await recordSupersededGroupRefund(INTENT, refund("re_1"), KEY);
    await g.settleAfterAll();
    expect([g.reversed(CAPTURE), g.reversed(DEBT)]).toEqual([false, false]);
    expect(await g.named()).toEqual(["GROUP_CAPTURE_SETTLED_AND_REFUNDED"]);
  });

  it("MUTATION: names a payment refunded in part both for that part and for the rest, which is counted twice", async () => {
    const g = await unsettledGroup();
    await reserveSupersededGroupRefund(INTENT, KEY, []);
    await recordHandMadeSupersededGroupRefunds("pi_group", [{ ...refund("re_hand"), amount: 3_000, metadata: {} } as never]);
    await g.settleAfterAll();
    expect(await g.findings()).toEqual([["GROUP_CAPTURE_SETTLED_AND_REFUNDED", null, "pi_group", 3_000], ["GROUP_CAPTURE_COUNTED_TWICE", null, "pi_group", 7_000]]);
  });

  it("records a refund Stripe made as the group settled as cash out and no debt's, and the group census names the payment", async () => {
    const g = await unsettledGroup();
    await reserveSupersededGroupRefund(INTENT, KEY, []);
    await g.settleAfterAll();
    await recordSupersededGroupRefund(INTENT, refund("re_1"), KEY);
    expect(g.legs(keys.refund("re_1"))).toEqual([["MEMBER_RECEIVABLE", "DEBIT", 10_000, "member-organiser", "organiser"], ["STRIPE_CLEARING", "CREDIT", 10_000, null, "organiser"]]);
    expect(await g.findings()).toEqual([["GROUP_CAPTURE_SETTLED_AND_REFUNDED", null, "pi_group", 10_000]]);
  });

  it("MUTATION: finds that refund again when its record was lost, though the settle released what it answered", async () => {
    const g = await unsettledGroup();
    await reserveSupersededGroupRefund(INTENT, KEY, []);
    await g.settleAfterAll();
    mocks.listRefunds.mockResolvedValue([refund("re_1")]);
    await catchUpSupersededGroupRefund(INTENT);
    expect(await g.named()).toEqual(["GROUP_CAPTURE_SETTLED_AND_REFUNDED"]);
  });

  it("MUTATION: the next delivery takes the app's refund back when the second look at Stripe failed", async () => {
    const g = await unsettledGroup();
    await reserveSupersededGroupRefund(INTENT, KEY, []);
    await g.settleAfterAll();
    mocks.listRefunds.mockRejectedValueOnce(new Error("Stripe is down"));
    await expect(recordSupersededGroupRefund(INTENT, refund("re_1"), KEY)).rejects.toThrow("Stripe is down");
    mocks.listRefunds.mockResolvedValue([refund("re_1", "failed")]);
    await catchUpSupersededGroupRefund(INTENT);
    expect(g.reversed(keys.refund("re_1"))).toBe(true);
    expect(await g.named()).toEqual([]);
  });

  it("reports a settled and refunded payment even when the group's receipt was skipped", async () => {
    const g = await unsettledGroup({ joinerWithoutCharge: true });
    await reserveSupersededGroupRefund(INTENT, KEY, []);
    await recordSupersededGroupRefund(INTENT, refund("re_1"), KEY);
    const settlement = g.db.rows("groupBookingSettlement")[0]!;
    const paidAt = settlement.paidAt;
    settlement.paidAt = null;
    settlement.status = "REFUNDED";
    expect(await g.findings()).not.toContainEqual(["GROUP_CAPTURE_SETTLED_AND_REFUNDED", null, "pi_group", 10_000]);
    settlement.paidAt = paidAt;
    await g.settleAfterAll();
    expect(g.event(keys.groupReceipt("settlement"))).toBeNull();
    expect(await g.findings()).toContainEqual(["GROUP_CAPTURE_SETTLED_AND_REFUNDED", null, "pi_group", 10_000]);
  });

  describe("ALP-1367: a second payment that settled nobody, after a first the journal never recorded", () => {
    const LATER = { ...INTENT, id: "pi_second", amount: 4_500 } as unknown as Stripe.PaymentIntent;
    /** The $100.00 first payment settled its group with no receipt, the settlement moved to the $45.00 one, and that went back whole. */
    async function secondSettledNobody(status: string) {
      const g = await unsettledGroup({ joinerWithoutCharge: true });
      await g.settleAfterAll();
      expect(g.event(keys.groupReceipt("settlement"))).toBeNull();
      Object.assign(g.db.rows("groupBookingSettlement")[0]!, { status: "PENDING", stripePaymentIntentId: "pi_second", amountCents: 4_500 });
      const key = supersededGroupRefundKey("pi_second");
      expect(await reserveSupersededGroupRefund(LATER, key, [])).toBe("send");
      await recordSupersededGroupRefund(LATER, { ...refund("re_second"), amount: 4_500, payment_intent: "pi_second" } as Stripe.Refund, key);
      expect(g.legs(keys.refund("re_second"))).toContainEqual(["STRIPE_CLEARING", "CREDIT", 4_500, null, "organiser"]);
      g.db.rows("groupBookingSettlement")[0]!.status = status;
      return g;
    }

    it("MUTATION: is not said to have settled the group, while the first is listed at its own cents", async () => {
      const g = await secondSettledNobody("REFUNDED");
      for (const [child, amountCents] of [["a", 6_000], ["b", 4_000]] as const) {
        g.db.seed("paymentRefund", { id: `re_${child}`, paymentId: `${child}-payment`, stripeRefundId: `re_${child}`, stripePaymentIntentId: "pi_group", amountCents, status: "succeeded" });
        // Each refund was made from a debt that names the first payment, and that is what says it paid for the joiner (#4521).
        g.db.seed("paymentRecoveryOperation", { id: `debt-${child}`, type: "REFUND_BOOKING_MODIFICATION", status: "SUCCEEDED", bookingId: child, paymentId: `${child}-payment`, paymentIntentId: "pi_group", amountCents,
          idempotencyKey: buildOrganiserChildCancellationRefundKey("settlement", child), createdAt: new Date("2026-06-01T00:00:00.000Z") });
      }
      expect(await g.findings()).toEqual([["GROUP_RECEIPT_WITHOUT_EVENT", null, "settlement", 10_000], ["GROUP_SHARE_UNBRIDGED", "a", "a-share", 6_000],
        ["GROUP_SHARE_UNBRIDGED", "b", "b-share", 4_000], ["GROUP_REFUND_BEFORE_RECEIPT", null, "settlement", 10_000]]);
    });

    it("MUTATION: nor before its settlement says it was captured, where the first payment left no share either", async () => {
      const g = await secondSettledNobody("PENDING");
      g.db.tables.bookingLedgerLine!.length = 0;
      expect(await g.findings()).toEqual([]);
    });
  });

  it("MUTATION: takes the debt off even when the group can have no receipt", async () => {
    const g = await unsettledGroup({ joinerWithoutCharge: true });
    await reserveSupersededGroupRefund(INTENT, KEY, []);
    await g.settleAfterAll();
    expect(g.event(keys.groupReceipt("settlement"))).toBeNull();
    expect([g.reversed(CAPTURE), g.reversed(DEBT)]).toEqual([true, true]);
  });

  it("MUTATION: a debt the settle left standing, with nothing refunded, is named as counted twice and not as refunded", async () => {
    const g = await unsettledGroup();
    await reserveSupersededGroupRefund(INTENT, KEY, []);
    await g.settleOnPreviousRelease();
    expect(await g.findings()).toEqual([["GROUP_CAPTURE_COUNTED_TWICE", null, "pi_group", 10_000]]);
  });
});
