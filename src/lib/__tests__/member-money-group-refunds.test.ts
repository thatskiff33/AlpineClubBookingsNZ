/**
 * Unit witnesses for M6b (#4518): a joiner's card refund out of the group organiser's one combined payment, in exact
 * cents. The real reservation step, cash writer, closes and census run against an in-memory journal; the realdb suites
 * prove the same flows against PostgreSQL's deferred checks and locks.
 */
import { describe, expect, it } from "vitest";
import { memberMoneyEventKeys as keys, MemberMoneyReservationRefused, reverseMemberMoneyJournal } from "@/lib/member-money";
import { postCardRefundCash, postHandBackObligation, postHandBackPayment, postPaidAnotherWayClose, postRefundObligation, reserveCardRefundSlice, type CardRefundSliceReservation } from "@/lib/member-money/doors";
import { memberMoneyApplicationTotals, memberMoneyConservationProblems } from "@/lib/member-money/internal/application-state";
import { readBookingRefundCensus, releaseReservationByOperator } from "@/lib/member-money/internal/refund-census";
import { buildGroupSettlementRefundRecoveryIdempotencyKey, buildOrganiserChildCancellationRefundKey } from "@/lib/payment-recovery-keys";
import { FROZEN_TEST_CLOCK_BASE_ISO } from "./helpers/clock";
import { GROUP_TEST_CONTEXT as context, GROUP_TEST_SETTLEMENT as SETTLEMENT, groupJournal, type GroupTestChild } from "./support/member-money-group-fixture";

const AT = new Date(FROZEN_TEST_CLOCK_BASE_ISO);
const RECEIPT = keys.groupReceipt(SETTLEMENT);

/** A settled card group with, per joiner, its cancellation's refund debt and the one sender's steps for it. */
async function cardGroup(children: Record<string, GroupTestChild>) {
  const g = await groupJournal(Object.fromEntries(Object.entries(children).map(([id, child]) => [id, { kind: "CARD_CAPTURE" as const, ...child }])));
  await g.settle();
  const key = (child: string) => buildOrganiserChildCancellationRefundKey(SETTLEMENT, child);
  const root = (child: string) => keys.refundObligation("cancellation", child);
  return {
    ...g, key, root,
    owe: (child: string, amountCents: number) =>
      postRefundObligation(g.db.tx, context, { bookingId: child, scope: "cancellation", id: child, amountCents, origin: "APP", debtorRead: "booking-row" }),
    reserve: (child: string, amountCents: number, extra: Partial<CardRefundSliceReservation> = {}) =>
      reserveCardRefundSlice(g.db.tx, context, { paymentId: `${child}-payment`, obligation: { scope: "cancellation", id: child }, attemptKey: key(child), senderKeyPrefix: key(child),
        paymentTransactionId: null, heldByIntent: "pi_group", amountCents, planAttemptKeys: [key(child)], failedRefundFreesKey: true, ...extra }),
    /** The refund row the organiser-child recorder writes, which no transaction of the joiner's holds, then the cash step. */
    refund(child: string, refundId: string, amountCents: number, status = "succeeded", input: { keyed?: boolean; first?: boolean } = {}) {
      const existing = g.db.rows("paymentRefund", { stripeRefundId: refundId })[0];
      if (existing) existing.status = status;
      else g.db.seed("paymentRefund", { id: refundId, paymentId: `${child}-payment`, paymentTransactionId: null, stripeRefundId: refundId, stripePaymentIntentId: "pi_group",
        amountCents, status, stripeCreatedAt: AT, createdAt: AT, updatedAt: AT });
      return postCardRefundCash(g.db.tx, context, { paymentId: `${child}-payment`, attemptKeys: new Map(input.keyed === false ? [] : [[refundId, key(child)]]),
        firstRecorded: new Set(existing || input.first === false ? [] : [refundId]) });
    },
    family: (child: string) => memberMoneyApplicationTotals(g.db.applicationState(child)).families.get(root(child)) ?? { funded: 0, paid: 0, reserved: 0 },
    problems: (child: string) => memberMoneyConservationProblems(g.db.applicationState(child)),
    refunds: (child: string) => readBookingRefundCensus(g.db.tx, `${child}-payment`),
    reservations: () => g.db.rows("memberMoneyRefundReservation"),
  };
}

describe("M6b: a joiner's card refund out of the organiser's combined payment", () => {
  it("reserves against the joiner's own line of the group receipt before Stripe, then pays its debt from it once", async () => {
    const g = await cardGroup({ a: { cents: 6_000 }, b: { cents: 4_000 } });
    await g.owe("a", 4_500);
    expect(await g.reserve("a", 4_500)).toMatchObject({ outcome: "reserved", replayed: false, attemptKey: g.key("a") });
    // The reservation keeps the receipt's own source id, the settlement's: no PaymentTransaction holds this capture.
    expect(g.reservations()).toEqual([expect.objectContaining({ stripePaymentIntentId: "pi_group", paymentTransactionId: SETTLEMENT, amountCents: 4_500 })]);
    expect(g.family("a")).toMatchObject({ funded: 4_500, paid: 0, reserved: 4_500 });
    expect(await g.reserve("a", 4_500)).toMatchObject({ outcome: "reserved", replayed: true });
    expect(await g.refund("a", "re_a", 4_500)).toBeGreaterThan(0);
    expect(g.legs(keys.refund("re_a"))).toEqual([["REFUND_PAYABLE", "DEBIT", 4_500, "member-a", "a"], ["STRIPE_CLEARING", "CREDIT", 4_500, null, "a"]]);
    expect(g.family("a")).toMatchObject({ funded: 4_500, paid: 4_500, reserved: 0 });
    expect(await g.refunds("a")).toEqual([]);
    const writes = g.db.writes.length;
    expect(await g.refund("a", "re_a", 4_500)).toBe(0);
    expect(g.db.writes.length).toBe(writes);
    // Nothing of the other joiner's moved.
    expect(g.collected("b")).toBe(4_000);
    expect([g.problems("a"), g.problems("b")]).toEqual([[], []]);
  });

  it("MUTATION: funds each joiner only from its own line, and refuses what that line cannot hold", async () => {
    const g = await cardGroup({ a: { cents: 6_000 }, b: { cents: 4_000 } });
    // The receipt holds 10000; joiner b's share of it is 4000, so a debt of 4500 is refused before Stripe is asked.
    await g.owe("b", 4_500);
    await expect(g.reserve("b", 4_500)).rejects.toBeInstanceOf(MemberMoneyReservationRefused);
    expect(g.reservations()).toEqual([]);
    await g.owe("a", 4_500);
    await g.reserve("a", 4_500);
    const [line] = g.db.rows("memberMoneyLine", { bookingId: "a", journalId: g.journalOf(RECEIPT)!.id, account: "MEMBER_RECEIVABLE" });
    const [funding] = g.db.rows("memberMoneyApplication", { journalId: g.reservations()[0]!.fundingJournalId });
    expect(funding).toMatchObject({ sourceLineId: line!.id, amountCents: 4_500 });
  });

  it("MUTATION: a second refund of the same debt is refused at the cap", async () => {
    const g = await cardGroup({ a: { cents: 6_000 } });
    await g.owe("a", 4_500);
    await g.reserve("a", 4_500);
    await g.refund("a", "re_a", 4_500);
    await expect(g.reserve("a", 1_000, { attemptKey: "other", senderKeyPrefix: "other", planAttemptKeys: ["other"] })).rejects.toBeInstanceOf(MemberMoneyReservationRefused);
  });

  it("sends with no reservation where the settlement has no receipt, and records the refund on no debt", async () => {
    const g = await groupJournal({ a: { cents: 6_000, kind: "CARD_CAPTURE" } });
    await postRefundObligation(g.db.tx, context, { bookingId: "a", scope: "cancellation", id: "a", amountCents: 4_500, origin: "APP", debtorRead: "booking-row" });
    const key = buildOrganiserChildCancellationRefundKey(SETTLEMENT, "a");
    expect(await reserveCardRefundSlice(g.db.tx, context, { paymentId: "a-payment", obligation: { scope: "cancellation", id: "a" }, attemptKey: key, senderKeyPrefix: key,
      paymentTransactionId: null, heldByIntent: "pi_group", amountCents: 4_500, planAttemptKeys: [key] })).toEqual({ outcome: "skipped", reason: "no-receipt" });
    g.db.seed("paymentRefund", { id: "re_a", paymentId: "a-payment", paymentTransactionId: null, stripeRefundId: "re_a", stripePaymentIntentId: "pi_group", amountCents: 4_500, status: "succeeded",
      stripeCreatedAt: AT, createdAt: AT, updatedAt: AT });
    await postCardRefundCash(g.db.tx, context, { paymentId: "a-payment", attemptKeys: new Map([["re_a", key]]) });
    expect(g.legs(keys.refund("re_a"))).toEqual([["MEMBER_RECEIVABLE", "DEBIT", 4_500, "member-a", "a"], ["STRIPE_CLEARING", "CREDIT", 4_500, null, "a"]]);
  });

  it("reverses a refund Stripe failed later, and reserves the same key again only for the sender that asked Stripe", async () => {
    const g = await cardGroup({ a: { cents: 6_000 } });
    await g.owe("a", 4_500);
    await g.reserve("a", 4_500);
    await g.refund("a", "re_a", 4_500);
    await g.refund("a", "re_a", 4_500, "failed");
    expect(g.reversed(keys.refund("re_a"))).toBe(true);
    expect(g.family("a")).toMatchObject({ paid: 0, reserved: 0 });
    // CONTROL: any other sender's key stays spent by the refund Stripe made under it.
    expect(await g.reserve("a", 4_500, { failedRefundFreesKey: false })).toEqual({ outcome: "skipped", reason: "key-already-decided" });
    expect(await g.reserve("a", 4_500)).toMatchObject({ outcome: "reserved", replayed: false, attemptKey: `${g.key("a")}#2` });
    await g.refund("a", "re_a2", 4_500);
    expect(g.family("a")).toMatchObject({ paid: 4_500, reserved: 0 });
    expect(await g.refunds("a")).toEqual([]);
  });

  it("a refund Stripe refused before its row was kept frees its reservation, and the re-send reserves again", async () => {
    const g = await cardGroup({ a: { cents: 6_000 } });
    await g.owe("a", 4_500);
    await g.reserve("a", 4_500);
    await g.refund("a", "re_a", 4_500, "failed");
    expect(g.event(keys.refund("re_a"))).toBeNull();
    expect(g.family("a")).toMatchObject({ paid: 0, reserved: 0 });
    expect(await g.reserve("a", 4_500)).toMatchObject({ outcome: "reserved", attemptKey: `${g.key("a")}#2` });
  });

  it("the operator's release reads the joiner from the debt, as no PaymentTransaction names it", async () => {
    const g = await cardGroup({ a: { cents: 6_000 } });
    await g.owe("a", 4_500);
    await g.reserve("a", 4_500);
    const [reservation] = g.reservations();
    await releaseReservationByOperator(g.db.tx, context, { reservationId: reservation!.id as string });
    expect(g.family("a")).toMatchObject({ paid: 0, reserved: 0 });
  });
});

describe("ALP-1367: refunds of a settlement paid twice by card", () => {
  const SECOND = keys.groupCardReceipt(SETTLEMENT, "pi_second");
  /** Joiners a and b on the first payment, c on the second, each cancelled owing half back. */
  async function paidTwice() {
    const g = await cardGroup({ a: { cents: 6_000 }, b: { cents: 4_000 } });
    await g.payAgain({ c: { cents: 4_500 } });
    await g.owe("a", 3_000);
    await g.owe("c", 2_250);
    return g;
  }
  const creditOf = (g: Awaited<ReturnType<typeof paidTwice>>, receipt: string, child: string) =>
    g.db.rows("memberMoneyLine", { bookingId: child, journalId: g.journalOf(receipt)!.id, account: "MEMBER_RECEIVABLE" })[0]!;
  const fundedFrom = (g: Awaited<ReturnType<typeof paidTwice>>, journalId: unknown) => g.db.rows("memberMoneyApplication", { journalId }).map((row) => [row.sourceLineId, row.amountCents]);

  it("MUTATION: only this intent and this joiner fund the refund", async () => {
    const g = await paidTwice();
    expect(await g.reserve("c", 2_250, { heldByIntent: "pi_second" })).toMatchObject({ outcome: "reserved" });
    expect(await g.reserve("a", 3_000)).toMatchObject({ outcome: "reserved" });
    const [second, first] = g.reservations();
    expect([second!.stripePaymentIntentId, first!.stripePaymentIntentId]).toEqual(["pi_second", "pi_group"]);
    expect(fundedFrom(g, second!.fundingJournalId)).toEqual([[creditOf(g, SECOND, "c").id, 2_250]]);
    expect(fundedFrom(g, first!.fundingJournalId)).toEqual([[creditOf(g, RECEIPT, "a").id, 3_000]]);
  });

  it("MUTATION: a payment that did not pay for the joiner funds nothing for them, whichever way round", async () => {
    const g = await paidTwice();
    for (const [child, cents, intent] of [["c", 2_250, "pi_group"], ["a", 3_000, "pi_second"], ["c", 2_250, "pi_unknown"]] as const) {
      expect(await g.reserve(child, cents, { heldByIntent: intent })).toEqual({ outcome: "skipped", reason: "no-receipt" });
    }
    expect(g.reservations()).toEqual([]);
  });

  it("funds nothing from a receipt since reversed", async () => {
    const g = await paidTwice();
    for (const key of [keys.groupCollect(SETTLEMENT, "c"), SECOND]) {
      await reverseMemberMoneyJournal(g.db.tx, context, { reversesJournalId: g.journalOf(key)!.id as string, origin: "OFFICER",
        source: { kind: "PROVIDER_FACT", id: SETTLEMENT, version: `test:${key}` }, reason: "Synthetic reversal" });
    }
    expect(await g.reserve("c", 2_250, { heldByIntent: "pi_second" })).toEqual({ outcome: "skipped", reason: "no-receipt" });
    expect(await g.reserve("a", 3_000)).toMatchObject({ outcome: "reserved" });
  });

  it("MUTATION: a hand-back to a joiner on the second payment is funded from their own credit on it", async () => {
    const g = await cardGroup({ a: { cents: 6_000 } });
    await g.payAgain({ c: { cents: 4_500 } });
    await postHandBackObligation(g.db.tx, context, { bookingId: "c", taskId: "task", amountCents: 2_250, origin: "APP", debtorRead: "booking-row" });
    await postHandBackPayment(g.db.tx, context, { bookingId: "c", taskId: "task", cents: 2_250, account: "BANK", fundingTransactionIds: [], groupSettlementId: SETTLEMENT, actorMemberId: null, debtorRead: "booking-row" });
    const funding = g.journalOf(keys.refundFunding(`${keys.handBackPaid("task")}:${SETTLEMENT}`));
    expect(fundedFrom(g, funding!.id)).toEqual([[creditOf(g, SECOND, "c").id, 2_250]]);
  });

  it("MUTATION: a refund paid another way is funded from the joiner's own payment too", async () => {
    const g = await paidTwice();
    await postPaidAnotherWayClose(g.db.tx, context, { bookingId: "c", recordId: "close", debts: [{ obligation: { scope: "cancellation", id: "c" }, amountCents: 2_250, restCents: 0 }],
      amountCents: 2_250, restCents: 0, rest: null, attemptKeys: [], transactionIds: [], groupSettlementId: SETTLEMENT, closedAt: AT, actorMemberId: "officer" });
    const funding = g.journalOf(keys.refundFunding(`${keys.paidAnotherWay("close")}:${SETTLEMENT}`));
    expect(fundedFrom(g, funding!.id)).toEqual([[creditOf(g, SECOND, "c").id, 2_250]]);
  });

  it("MUTATION: the group census counts each refund once, against the payment it came out of", async () => {
    const g = await paidTwice();
    const card = (child: string, id: string, amountCents: number, intent: string) => g.db.seed("paymentRefund", { id, paymentId: `${child}-payment`, paymentTransactionId: null,
      stripeRefundId: id, stripePaymentIntentId: intent, amountCents, status: "succeeded", stripeCreatedAt: AT, createdAt: AT, updatedAt: AT });
    card("a", "re_a", 6_000, "pi_group");
    card("b", "re_b", 4_000, "pi_group");
    card("c", "re_c", 2_250, "pi_second");
    // The mirror line of a refund is the same money as its card row, and is only its own joiner's payment's.
    for (const [child, cents] of [["a", 6_000], ["b", 4_000], ["c", 2_250]] as const) g.db.seed("bookingLedgerLine", { id: `${child}-mirror`, bookingId: child, side: "SETTLEMENT", kind: "CARD_REFUND",
      anchorKind: "GROUP_SETTLEMENT", anchorId: SETTLEMENT, amountCents: -cents, postedAt: AT, postingKey: `${child}-mirror` });
    // 12,250 back in all: more than the second payment's 4,500, and more than neither payment's own.
    expect(await g.findings()).toEqual([]);
    card("c", "re_c2", 2_500, "pi_second");
    expect(await g.findings()).toEqual([["GROUP_REFUND_EXCEEDS_SHARE", "c", "c-share", 250], ["GROUP_REFUND_EXCEEDS_RECEIPT", null, SETTLEMENT, 250]]);
    card("a", "re_a2", 300, "pi_group");
    expect(await g.findings()).toEqual(expect.arrayContaining([["GROUP_REFUND_EXCEEDS_SHARE", "a", "a-share", 300], ["GROUP_REFUND_EXCEEDS_RECEIPT", null, "pi_group", 300]]));
  });

  it("MUTATION: a refund owed out of the earlier payment with no R05 is still named", async () => {
    const g = await cardGroup({ a: { cents: 6_000 } });
    await g.payAgain({ c: { cents: 4_500 } });
    g.db.seed("paymentRecoveryOperation", { id: "owed", type: "REFUND_BOOKING_MODIFICATION", idempotencyKey: g.key("a"), bookingId: "a", paymentId: "a-payment", paymentIntentId: "pi_group", amountCents: 3_000 });
    expect(await g.findings()).toEqual([["GROUP_REFUND_WITHOUT_OBLIGATION", "a", g.key("a"), 3_000]]);
  });

  it("a refund of a payment not in the journal is named as that, beside the one that is", async () => {
    const g = await cardGroup({ a: { cents: 6_000 } });
    await g.payAgain({ c: { cents: 4_500, charge: null } });
    g.db.seed("paymentRefund", { id: "re_c", paymentId: "c-payment", paymentTransactionId: null, stripeRefundId: "re_c", stripePaymentIntentId: "pi_second", amountCents: 2_250, status: "succeeded",
      stripeCreatedAt: AT, createdAt: AT, updatedAt: AT });
    expect(await g.findings()).toEqual([["GROUP_RECEIPT_WITHOUT_EVENT", null, SETTLEMENT, 4_500], ["GROUP_SHARE_UNBRIDGED", "c", "c-share", 4_500], ["GROUP_REFUND_BEFORE_RECEIPT", null, SETTLEMENT, 2_250]]);
  });
});

describe("M6b: what the censuses name of a group's refunds", () => {
  /** The recovery row an organiser-child door writes beside its R05. */
  const owedRow = (g: Awaited<ReturnType<typeof cardGroup>>, child: string, amountCents: number, idempotencyKey = g.key(child)) =>
    g.db.seed("paymentRecoveryOperation", { id: idempotencyKey, type: "REFUND_BOOKING_MODIFICATION", idempotencyKey, bookingId: child, paymentId: `${child}-payment`, paymentIntentId: "pi_group", amountCents });
  const card = (g: { db: Awaited<ReturnType<typeof cardGroup>>["db"] }, child: string, id: string, amountCents: number, status = "succeeded") =>
    g.db.seed("paymentRefund", { id, paymentId: `${child}-payment`, paymentTransactionId: null, stripeRefundId: id, stripePaymentIntentId: "pi_group", amountCents, status, stripeCreatedAt: AT, createdAt: AT, updatedAt: AT });

  it("nothing, while each joiner's refund stands on its own debt and comes out of the receipt", async () => {
    const g = await cardGroup({ a: { cents: 6_000 }, b: { cents: 4_000 } });
    for (const [child, cents] of [["a", 6_000], ["b", 4_000]] as const) {
      await g.owe(child, cents);
      owedRow(g, child, cents);
      await g.reserve(child, cents);
      await g.refund(child, `re_${child}`, cents);
      expect(await g.refunds(child)).toEqual([]);
    }
    expect(await g.findings()).toEqual([]);
  });

  it("MUTATION: a joiner's refund with no R12, on the joiner's own booking", async () => {
    const g = await cardGroup({ a: { cents: 6_000 } });
    await g.owe("a", 4_500);
    card(g, "a", "re_a", 4_500);
    expect((await g.refunds("a")).map((f) => f.kind)).toEqual(["CARD_REFUND_WITHOUT_EVENT"]);
  });

  it("MUTATION: a refund owed out of the receipt whose door posted no R05, until it has one", async () => {
    const g = await cardGroup({ a: { cents: 6_000 }, b: { cents: 4_000 } });
    owedRow(g, "a", 4_500);
    // A combined refund frozen before #3653 names no one joiner's debt: M9's.
    owedRow(g, "b", 4_000, buildGroupSettlementRefundRecoveryIdempotencyKey(SETTLEMENT));
    expect(await g.findings()).toEqual([["GROUP_REFUND_WITHOUT_OBLIGATION", "a", g.key("a"), 4_500]]);
    await g.owe("a", 4_500);
    expect(await g.findings()).toEqual([]);
  });

  it("MUTATION: refunds that come to more than the payment, over the whole group and not only one share", async () => {
    const g = await cardGroup({ a: { cents: 6_000 }, b: { cents: 4_000 } });
    card(g, "a", "re_a", 6_000);
    card(g, "b", "re_b", 4_000);
    card(g, "b", "re_failed", 4_000, "failed");
    expect(await g.findings()).toEqual([]);
    // On a booking that has no share of the payment, no share's own check can see it.
    g.db.seed("payment", { id: "elsewhere-payment", bookingId: "elsewhere" });
    card(g, "elsewhere", "re_c", 500);
    expect(await g.findings()).toEqual([["GROUP_REFUND_EXCEEDS_RECEIPT", null, SETTLEMENT, 500]]);
  });

  it("MUTATION: refunds of a group whose payment is not in the journal, left to M9", async () => {
    const g = await groupJournal({ a: { cents: 6_000, kind: "CARD_CAPTURE" } });
    card(g, "a", "re_a", 4_500);
    expect(await g.findings()).toEqual([
      ["GROUP_RECEIPT_WITHOUT_EVENT", null, SETTLEMENT, 6_000],
      ["GROUP_SHARE_UNBRIDGED", "a", "a-share", 6_000],
      ["GROUP_REFUND_BEFORE_RECEIPT", null, SETTLEMENT, 4_500],
    ]);
  });

  it("checks refunds against the settlement even when no share plan reconciled", async () => {
    const g = await groupJournal({ a: { cents: 0, kind: "CARD_CAPTURE", charge: null } }, { amountCents: 6_000 });
    card(g, "a", "re_a", 6_500);
    expect(await g.findings()).toEqual([
      ["GROUP_REFUND_EXCEEDS_RECEIPT", null, SETTLEMENT, 500],
      ["GROUP_REFUND_BEFORE_RECEIPT", null, SETTLEMENT, 6_500],
    ]);
  });

  it("MUTATION: a joiner the receipt credits twice, even where the two come to its share", async () => {
    const g = await cardGroup({ a: { cents: 6_000 }, b: { cents: 4_000 } });
    const [line] = g.db.rows("memberMoneyLine", { bookingId: "a", journalId: g.journalOf(RECEIPT)!.id, account: "MEMBER_RECEIVABLE" });
    line!.amountCents = 3_500;
    g.db.seed("memberMoneyLine", { ...line, id: "second-credit", amountCents: 2_500 });
    expect(await g.findings()).toContainEqual(["GROUP_CHILD_COUNTED_TWICE", "a", "a-share", 0]);
    expect((await g.findings()).map(([kind]) => kind)).not.toContain("GROUP_SHARE_UNBRIDGED");
  });
});
