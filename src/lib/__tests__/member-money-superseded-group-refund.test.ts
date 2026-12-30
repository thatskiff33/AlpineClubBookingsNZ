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
vi.mock("@/lib/prisma", () => ({ prisma: new Proxy({}, { get: (_, name: string) => name === "$transaction"
  ? async (run: (tx: unknown) => Promise<unknown>) => { mocks.db.globalLockHeld = false; return run(mocks.db.tx); }
  : (mocks.db.tx as unknown as Record<string, unknown>)[name] }) }));
vi.mock("@/lib/stripe", () => ({ listRefundsForPaymentIntent: mocks.listRefunds }));
vi.mock("@/lib/payment-transactions", () => ({ PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS: {}, reportCardRefundReservationRefused: mocks.reportRefused }));
vi.mock("@/lib/member-money/doors", async (original) => ({ ...(await original<typeof import("@/lib/member-money/doors")>()),
  resolveBookingMoneyPostingContext: async () => mocks.journal }));

import { memberMoneyEventKeys as keys, postMemberMoneyEvent, readBookingReceiptCensus, readBookingRefundCensus } from "@/lib/member-money";
import { memberMoneyApplicationTotals, memberMoneyConservationProblems } from "@/lib/member-money/internal/application-state";
import { catchUpSupersededGroupRefund, recordRefusedSupersededGroupRefund, recordSupersededGroupRefund, reserveSupersededGroupRefund, supersededGroupRefundKey } from "@/lib/superseded-group-refund-journal";
import { GROUP_TEST_CONTEXT, GROUP_TEST_LODGE, groupJournal } from "./support/member-money-group-fixture";
import { MEMBER_MONEY_TEST_TAX_ANCHOR } from "./support/member-money-fixtures";

const INTENT = { id: "pi_group", amount: 10_000, created: 1781485200, latest_charge: { created: 1781485500 }, metadata: { type: "group_settlement", groupBookingId: "group" } } as unknown as Stripe.PaymentIntent;
const KEY = supersededGroupRefundKey("pi_group");
const CAPTURE = keys.capture("pi_group");
const DEBT = keys.refundObligation("capture-return", "pi_group");
const refund = (id: string, status = "succeeded") => ({ id, amount: 10_000, status, created: 1781489000, metadata: { groupBookingId: "group", reason: "group_settlement_superseded" } }) as unknown as Stripe.Refund;

/** A card group of two joiners whose payment has settled nothing yet, and the organiser's own booking, charged 8000. */
async function unsettledGroup(input: { organiser?: "charged" | "uncharged" | "no-payment" } = {}) {
  const g = await groupJournal({ a: { cents: 6_000, kind: "CARD_CAPTURE" }, b: { cents: 4_000, kind: "CARD_CAPTURE" } });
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
    expect(await recordRefusedSupersededGroupRefund({ ...refund("re_1", "failed"), metadata: { reason: "group_child_reduction" } } as never)).toBe(false);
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
    expect(mocks.listRefunds).toHaveBeenCalledTimes(1);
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

  it("leaves a refund already made where it is, and the group census names the payment", async () => {
    const g = await unsettledGroup();
    await reserveSupersededGroupRefund(INTENT, KEY, []);
    await recordSupersededGroupRefund(INTENT, refund("re_1"), KEY);
    await g.settleAfterAll();
    expect([g.reversed(CAPTURE), g.reversed(DEBT)]).toEqual([false, false]);
    expect(await g.named()).toEqual(["GROUP_CAPTURE_SETTLED_AND_REFUNDED"]);
  });

  it("records a refund Stripe made as the group settled as cash out and no debt's, and the group census names the payment", async () => {
    const g = await unsettledGroup();
    await reserveSupersededGroupRefund(INTENT, KEY, []);
    await g.settleAfterAll();
    await recordSupersededGroupRefund(INTENT, refund("re_1"), KEY);
    expect(g.legs(keys.refund("re_1"))).toEqual([["MEMBER_RECEIVABLE", "DEBIT", 10_000, "member-organiser", "organiser"], ["STRIPE_CLEARING", "CREDIT", 10_000, null, "organiser"]]);
    expect(await g.findings()).toEqual([["GROUP_CAPTURE_SETTLED_AND_REFUNDED", null, "pi_group", 10_000]]);
  });
});
