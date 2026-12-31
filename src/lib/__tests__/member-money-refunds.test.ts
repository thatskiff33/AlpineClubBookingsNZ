/**
 * Unit witnesses for M4c's card refund engine (#4516): R05, the reservation step, R12/R13 in the cash writer, a
 * "Paid another way" close, the lazy D4 refund successor, the recovery-row map, the census and the rollback rules.
 * The real plan builder, store and engine run against the in-memory journal (`support/member-money-memory-db.ts`);
 * `member-money-refunds.realdb.test.ts` proves the same flows against PostgreSQL's deferred checks and locks.
 */
import { describe, expect, it, vi } from "vitest";
import logger from "@/lib/logger";
import { memberMoneyEventKeys as keys, postMemberMoneyEvent, isCardRefundReservationRefusal, MemberMoneyReservationRefused, readBookingReceiptCensus, type MemberMoneyDebtor } from "@/lib/member-money";
import {
  cardRefundObligationOfRecoveryKey,
  closeKeptCaptureReturn,
  postBookingReceipts,
  postCardRefundCash,
  postHandBackObligation,
  postHandBackPayment,
  postMemberMergeTransfer,
  postPaidAnotherWayClose,
  postRefundObligation,
  reserveCardRefundSlice,
  resolveCardRefundObligation,
  resolveCardRefundSliceObligations,
  restoreHandBackObligation,
  withdrawRefundObligation,
  type CardRefundObligationRef,
} from "@/lib/member-money/doors";
import { memberMoneyApplicationTotals, memberMoneyConservationProblems, type ApplicationObligation } from "@/lib/member-money/internal/application-state";
import { isRefundReservationOpen, readBookingRefundCensus, readUnbalancedRefundFindings, reconcileMadeRefundReservations, releaseReservationByOperator, repairBookingRefundFamilies } from "@/lib/member-money/internal/refund-census";
import { isMemberMoneyCapProblem, MEMBER_MONEY_CAP_PROBLEMS } from "@/lib/member-money/internal/cap-problems";
import { readBookingHandBackJournal } from "@/lib/member-money/internal/hand-back-census";
import { closeWithdrawnRefundFamily, planRefundFamilyClose, refundFamilyTip, reservationGenerationKey, stripeKeyOfReservation } from "@/lib/member-money/internal/refund-family";
import { reverseMemberMoneyJournal } from "@/lib/member-money/internal/post";
import { buildLateCaptureRefundStripeKeyPrefix, buildOrganiserChildAppealRefundKey, buildOrganiserChildCancellationRefundKey, buildOrganiserChildModificationRefundKey, isStripeKeyOfSenderPrefix, refundSliceStripeIdempotencyKey } from "@/lib/payment-recovery-keys";
import { refundDoorOfObligationKey } from "@/lib/member-money/internal/refund-obligation-map";
import { MemberMoneyPlanError } from "@/lib/member-money/internal/plan";
import { PartialRefundError } from "@/lib/payment-transactions";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { MemberMoneyMemoryDb } from "./support/member-money-memory-db";
import { memberMoneyTestContext, MEMBER_MONEY_TEST_TAX_ANCHOR } from "./support/member-money-fixtures";
import { FROZEN_TEST_CLOCK_BASE_ISO } from "./helpers/clock";

const context = memberMoneyTestContext();
const INACTIVE = { inactive: "unusable-currency", detail: "test club's currency cannot be charged" } as const;
const LODGE = "lodge";
const A = "member-a";
const B = "member-b";
const OFFICER = "officer";
const R05 = (scope: CardRefundObligationRef["scope"], id: string) => keys.refundObligation(scope, id);

/** A paid card booking: R01 10000, one capture collected by its R06; `cancel` posts a synthetic R04 keeping `kept`. */
async function setup(input: { owner?: MemberMoneyDebtor; db?: MemberMoneyMemoryDb; id?: string } = {}) {
  const db = input.db ?? new MemberMoneyMemoryDb();
  const id = input.id ?? "booking";
  const owner = input.owner ?? { kind: "MEMBER", memberId: A };
  const at = { bookingId: id, lodgeId: LODGE };
  db.seed("booking", { id, lodgeId: LODGE, createdAt: new Date(FROZEN_TEST_CLOCK_BASE_ISO), memberId: owner.kind === "MEMBER" ? owner.memberId : null, organisationId: owner.kind === "ORGANISATION" ? owner.organisationId : null });
  db.seed("payment", { id: `${id}-payment`, bookingId: id });
  await postMemberMoneyEvent(db.tx, context, { kind: "CHARGE", eventKey: keys.bookingCharge(id), origin: "APP", source: { kind: "BOOKING", id, version: "1" }, reason: "Synthetic R01",
    obligations: [{ key: keys.bookingCharge(id), kind: "CHARGE", debtor: owner, faceCents: 10_000, evidence: {} }],
    legs: [
      { type: "amount", account: "MEMBER_RECEIVABLE", side: "DEBIT", amountCents: 10_000, booking: at, debtor: owner, obligationKey: keys.bookingCharge(id), evidence: {} },
      { type: "revenue", account: "BOOKING_REVENUE", side: "CREDIT", grossCents: 10_000, booking: at, chargeIdentity: `booking:${id}:nights`, taxAnchorDate: MEMBER_MONEY_TEST_TAX_ANCHOR, evidence: {} },
    ] });
  let sequence = 0;
  const capture = async (cents: number, collect = true) => {
    const n = ++sequence;
    const row = db.seed("paymentTransaction", { id: `${id}-tx-${n}`, paymentId: `${id}-payment`, source: "STRIPE", kind: "PRIMARY", status: "SUCCEEDED",
      amountCents: cents, stripePaymentIntentId: `${id}-pi-${n}` })[0] as { id: string; stripePaymentIntentId: string };
    db.seed("bookingLedgerLine", { id: `${id}-line-${n}`, bookingId: id, side: "SETTLEMENT", kind: "CARD_CAPTURE", anchorId: row.id, reversesLineId: null,
      amountCents: cents, postedAt: new Date(Date.UTC(2026, 5, 20, 0, n)), postingKey: `posting-${n}` });
    await postBookingReceipts(db.tx, context, { paymentId: `${id}-payment`, decision: { paymentIntentId: row.stripePaymentIntentId, collect } });
    return row;
  };
  const cancel = async (kept: number) => {
    db.globalLockHeld = true;
    await postMemberMoneyEvent(db.tx, context, { kind: "ADJUSTMENT", eventKey: keys.cancellation(id, 0), origin: "APP", source: { kind: "BOOKING", id, version: "cancel" }, reason: "Synthetic R04",
      legs: [
        { type: "revenue", account: "BOOKING_REVENUE", side: "DEBIT", grossCents: 10_000, booking: at, chargeIdentity: `booking:${id}:nights`, evidence: {} },
        { type: "revenue", account: "BOOKING_REVENUE", side: "CREDIT", grossCents: kept, booking: at, chargeIdentity: `booking:${id}:nights`, taxAnchorDate: MEMBER_MONEY_TEST_TAX_ANCHOR, evidence: {} },
        { type: "amount", account: "MEMBER_RECEIVABLE", side: "CREDIT", amountCents: 10_000 - kept, booking: at, debtor: owner, evidence: {} },
      ] });
  };
  const r05 = (scope: CardRefundObligationRef["scope"], scopeId: string, amountCents: number, extra: { concession?: boolean; debtorRead?: "booking-row" | "plain" } = {}) =>
    postRefundObligation(db.tx, context, { bookingId: id, scope, id: scopeId, amountCents, origin: "APP", debtorRead: extra.debtorRead ?? "booking-row", concession: extra.concession });
  /** A key's sender: the cancel's own prefix, or (a test key) what comes before its first underscore. */
  const senderOf = (attemptKey: string) => attemptKey.startsWith(`booking_cancel_refund_${id}`) ? `booking_cancel_refund_${id}` : attemptKey.split("_")[0]!;
  const reserve = (row: { id: string }, obligation: CardRefundObligationRef, attemptKey: string, amountCents: number, planAttemptKeys = [attemptKey], senderKeyPrefix = senderOf(attemptKey)) =>
    reserveCardRefundSlice(db.tx, context, { paymentId: `${id}-payment`, obligation, attemptKey, senderKeyPrefix, paymentTransactionId: row.id, amountCents, planAttemptKeys });
  /** A card refund row as the legacy writer records it, then the one cash writer's journal step for the payment. */
  const refund = (row: { id: string; stripePaymentIntentId: string }, refundId: string, amountCents: number, status = "succeeded", attemptKey?: string) => {
    const existing = db.rows("paymentRefund", { stripeRefundId: refundId })[0];
    if (existing) existing.status = status;
    else db.seed("paymentRefund", { id: refundId, paymentId: `${id}-payment`, paymentTransactionId: row.id, stripeRefundId: refundId, stripePaymentIntentId: row.stripePaymentIntentId,
      amountCents, status, stripeCreatedAt: new Date(context.effectiveAt), createdAt: new Date(context.effectiveAt), updatedAt: new Date(context.effectiveAt) });
    return postCardRefundCash(db.tx, context, { paymentId: `${id}-payment`, attemptKeys: new Map(attemptKey ? [[refundId, attemptKey]] : []),
      firstRecorded: new Set(existing ? [] : [refundId]) });
  };
  const state = () => db.applicationState(id);
  const family = (root: string) => memberMoneyApplicationTotals(state()).families.get(root) ?? { funded: 0, paid: 0, reserved: 0 };
  const event = (eventKey: string) => db.rows("memberMoneyEvent", { eventKey })[0] ?? null;
  const journalOf = (eventKey: string) => { const e = event(eventKey); return e ? db.rows("memberMoneyJournal", { eventId: e.id })[0]! : null; };
  const reversed = (eventKey: string) => { const j = journalOf(eventKey); return j ? db.rows("memberMoneyJournal", { reversesJournalId: j.id }).length === 1 : false; };
  const reservation = (attemptKey: string) => db.rows("memberMoneyRefundReservation", { attemptKey })[0] ?? null;
  const release = (attemptKey: string) => { const r = reservation(attemptKey); return r ? db.rows("memberMoneyRefundReservationRelease", { reservationId: r.id })[0] ?? null : null; };
  return { db, id, owner, capture, cancel, r05, reserve, refund, state, family, event, journalOf, reversed, reservation, release,
    caps: () => memberMoneyConservationProblems(state()), census: () => readBookingRefundCensus(db.tx, `${id}-payment`) };
}

/** #5668: what the nightly booking money check reads of these bookings' refund families, as `censusRows` asks for it. */
async function nightly(db: MemberMoneyMemoryDb, bookingIds: string[]) {
  const facts = await readBookingHandBackJournal(db.tx, bookingIds);
  return readUnbalancedRefundFindings(db.tx, bookingIds.filter((id) => facts.get(id)!.hasUnsettledRefundDebt));
}

/** A card booking cancelled keeping 2000, its 8000 card refund owed (R05). */
async function cancelled(input: Parameters<typeof setup>[0] = {}) {
  const t = await setup(input);
  const row = await t.capture(10_000);
  await t.cancel(2_000);
  await t.r05("cancellation", t.id, 8_000);
  return { ...t, row, key: `booking_cancel_refund_${t.id}_${row.id}_8000`, root: R05("cancellation", t.id) };
}

describe("R05 at a card refund door", () => {
  it("moves the door's exact debt to its own obligation once: Dr AR, Cr RP, keyed by its scope", async () => {
    const t = await cancelled();
    expect(t.db.rows("memberMoneyObligation", { obligationKey: t.root })[0]).toMatchObject({ kind: "REFUND", faceCents: 8_000, memberId: A });
    const lines = t.db.rows("memberMoneyLine", { journalId: t.journalOf(t.root)!.id }).map((l) => `${l.side} ${l.account} ${l.amountCents}`).sort();
    expect(lines).toEqual(["CREDIT REFUND_PAYABLE 8000", "DEBIT MEMBER_RECEIVABLE 8000"]);
    expect(await t.r05("cancellation", t.id, 8_000)).toBe(t.root);
    expect(t.db.rows("memberMoneyEvent").filter((e) => String(e.eventKey).startsWith("refund-obligation|"))).toHaveLength(1);
  });

  it("an approved appeal posts its concession against approved goodwill first, in the same batch", async () => {
    const t = await cancelled();
    await t.r05("refund-request", "appeal-1", 1_500, { concession: true });
    const lines = t.db.rows("memberMoneyLine", { journalId: t.journalOf(R05("refund-request", "appeal-1"))!.id }).map((l) => `${l.side} ${l.account} ${l.amountCents}`).sort();
    expect(lines).toEqual(["CREDIT MEMBER_RECEIVABLE 1500", "CREDIT REFUND_PAYABLE 1500", "DEBIT GOODWILL 1500", "DEBIT MEMBER_RECEIVABLE 1500"]);
  });

  it("posts nothing for an inactive journal, a booking outside the population, or no money", async () => {
    const t = await setup();
    expect(await postRefundObligation(t.db.tx, INACTIVE, { bookingId: t.id, scope: "cancellation", id: t.id, amountCents: 1, origin: "APP", debtorRead: "plain" })).toBeNull();
    expect(await t.r05("cancellation", t.id, 0)).toBeNull();
    t.db.seed("booking", { id: "outside", lodgeId: LODGE, memberId: A });
    expect(await postRefundObligation(t.db.tx, context, { bookingId: "outside", scope: "cancellation", id: "outside", amountCents: 1, origin: "APP", debtorRead: "plain" })).toBeNull();
  });

  // #5877 review L3 narrowed `withdrawRefundObligation` to `scope: "hand-back"`. The two guards below stayed live
  // for a whole hand-back withdrawal (no `part`); their only tests had used the retired refund-request door.
  it("a hand-back already paid in part cannot be withdrawn whole", async () => {
    const t = await setup();
    const row = await t.capture(10_000);
    await t.cancel(2_000);
    t.db.globalLockHeld = true;
    const root = (await postHandBackObligation(t.db.tx, context, { bookingId: t.id, taskId: "check-task", amountCents: 8_000, origin: "APP", debtorRead: "booking-row" }))!;
    await postHandBackPayment(t.db.tx, context, { bookingId: t.id, taskId: "check-task", cents: 3_000, account: "BANK", fundingTransactionIds: [row.id], actorMemberId: OFFICER, debtorRead: "booking-row" });
    await expect(withdrawRefundObligation(t.db.tx, context, { bookingId: t.id, scope: "hand-back", id: "check-task", reason: "too late",
      senderKeyPrefix: "hand-back-credit:check-task" })).rejects.toThrow(/is already paid in part/);
    expect(t.reversed(root)).toBe(false);
    expect(t.family(root).paid).toBe(3_000);
  });

  it("MUTATION (review F3): a hand-back withdraws only its own keys' reservations; another sender's open one refuses the withdrawal", async () => {
    const t = await setup();
    const row = await t.capture(10_000);
    await t.cancel(2_000);
    t.db.globalLockHeld = true;
    const root = (await postHandBackObligation(t.db.tx, context, { bookingId: t.id, taskId: "check-task", amountCents: 8_000, origin: "APP", debtorRead: "booking-row" }))!;
    await t.reserve(row, { scope: "hand-back", id: "check-task" }, "other_key", 8_000);
    await expect(withdrawRefundObligation(t.db.tx, context, { bookingId: t.id, scope: "hand-back", id: "check-task", reason: "dismissed",
      senderKeyPrefix: "hand-back-dismiss:check-task" })).rejects.toThrow(/is reserved by another sender \(other_key\)/);
    expect(t.release("other_key")).toBeNull();
    expect(t.reversed(root)).toBe(false);
  });

  it("review M5: a door naming its debt again for another amount keeps the first face, and says so", async () => {
    const t = await cancelled();
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never);
    expect(await t.r05("cancellation", t.id, 7_000)).toBe(t.root);
    expect(t.db.rows("memberMoneyObligation", { obligationKey: t.root })[0]).toMatchObject({ faceCents: 8_000 });
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ faceCents: 8_000, doorCents: 7_000 }), expect.stringContaining("#4516"));
    warn.mockClear();
    await t.r05("cancellation", t.id, 8_000);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe("the reservation step", () => {
  it("MUTATION (probe 15): funds the slice from its own receipt, taking back exactly the shortfall of that receipt's collection, then reserves", async () => {
    const t = await cancelled();
    expect(await t.reserve(t.row, { scope: "cancellation", id: t.id }, t.key, 8_000)).toMatchObject({ outcome: "reserved", replayed: false });
    expect(t.family(t.root)).toMatchObject({ funded: 8_000, reserved: 8_000, paid: 0 });
    expect(memberMoneyApplicationTotals(t.state()).collected).toBe(2_000);
    expect(t.event(keys.refundUncollect(keys.refundFunding(t.key)))).not.toBeNull();
    expect(t.caps()).toEqual([]);
    // A retry under the same key replays the reservation; nothing is funded twice.
    expect(await t.reserve(t.row, { scope: "cancellation", id: t.id }, t.key, 8_000)).toMatchObject({ outcome: "reserved", replayed: true });
    expect(t.family(t.root)).toMatchObject({ funded: 8_000, reserved: 8_000 });
  });

  it("MUTATION (probe 15): takes back collection only from the receipt of the slice's own capture, never another", async () => {
    const t = await setup();
    const first = await t.capture(6_000);
    const second = await t.capture(4_000);
    await t.cancel(2_000);
    await t.r05("cancellation", t.id, 8_000);
    const applied = (row: { stripePaymentIntentId: string }) => {
      const line = t.db.rows("memberMoneyLine", { journalId: t.journalOf(keys.capture(row.stripePaymentIntentId))!.id, account: "MEMBER_RECEIVABLE", side: "CREDIT" })[0]!;
      return memberMoneyApplicationTotals(t.state()).sources.get(line.id as string) ?? 0;
    };
    await t.reserve(first, { scope: "cancellation", id: t.id }, "k_first", 3_000);
    expect([applied(first), applied(second)]).toEqual([6_000, 4_000]); // 3000 collected + 3000 funded; untouched
    await t.reserve(second, { scope: "cancellation", id: t.id }, "k_second", 4_000, ["k_first", "k_second"]);
    expect(t.db.rows("memberMoneyApplication").filter((a) => a.reversesApplicationId !== null).length).toBe(2);
    expect(memberMoneyApplicationTotals(t.state()).collected).toBe(3_000);
    expect([applied(first), applied(second)]).toEqual([6_000, 4_000]);
    expect(t.family(R05("cancellation", t.id))).toMatchObject({ funded: 7_000, reserved: 7_000 });
    expect(t.caps()).toEqual([]);
  });

  it("MUTATION (probe 14): a re-plan to a new key releases the superseded reservation, reverses its funding, and funds again", async () => {
    const t = await cancelled();
    await t.reserve(t.row, { scope: "cancellation", id: t.id }, t.key, 8_000);
    await t.reserve(t.row, { scope: "cancellation", id: t.id }, `${t.key}_refused1`, 8_000, [`${t.key}_refused1`]);
    expect(t.release(t.key)).toMatchObject({ reason: "SUPERSEDED_KEY" });
    expect(t.reversed(keys.refundFunding(t.key))).toBe(true);
    expect(t.family(t.root)).toMatchObject({ funded: 8_000, reserved: 8_000 });
    expect(t.caps()).toEqual([]);
  });

  it("keeps a reservation the whole plan still carries (a made slice is answered, never superseded)", async () => {
    const t = await cancelled();
    await t.reserve(t.row, { scope: "cancellation", id: t.id }, t.key, 8_000);
    const other = await t.capture(500, false);
    await t.r05("modification", "edit", 500);
    await t.reserve(other, { scope: "modification", id: "edit" }, "edit_key", 500, ["edit_key", t.key]);
    expect(t.release(t.key)).toBeNull();
  });

  it("MUTATION (probes 2, 4): refuses before Stripe when the receipt cannot fund a second debt, writing nothing", async () => {
    const t = await cancelled();
    await t.reserve(t.row, { scope: "cancellation", id: t.id }, t.key, 8_000);
    await t.r05("refund-request", "appeal", 5_000, { concession: true });
    const writes = t.db.writes.length;
    const refusal = await t.reserve(t.row, { scope: "refund-request", id: "appeal" }, "appeal_key", 5_000).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(MemberMoneyReservationRefused);
    expect(isCardRefundReservationRefusal(refusal)).toBe(true);
    expect(t.db.writes.length).toBe(writes);
  });

  it("MUTATION (probe 3): C3 counts the whole family: a reservation beyond the root face is refused", async () => {
    const t = await cancelled();
    await t.reserve(t.row, { scope: "cancellation", id: t.id }, t.key, 8_000);
    const second = await t.capture(1_000, false);
    await expect(t.reserve(second, { scope: "cancellation", id: t.id }, "over_key", 1_000)).rejects.toBeInstanceOf(MemberMoneyReservationRefused);
  });

  it("skips, never refuses: an inactive journal, a booking outside the population, a capture with no receipt, a debt not in the journal, an answered key", async () => {
    const t = await cancelled();
    expect(await reserveCardRefundSlice(t.db.tx, INACTIVE, { paymentId: `${t.id}-payment`, obligation: { scope: "cancellation", id: t.id }, attemptKey: "k", senderKeyPrefix: "k", paymentTransactionId: t.row.id, amountCents: 1, planAttemptKeys: ["k"] }))
      .toEqual({ outcome: "skipped", reason: "inactive" });
    t.db.seed("booking", { id: "outside", lodgeId: LODGE, memberId: A });
    t.db.seed("payment", { id: "outside-payment", bookingId: "outside" });
    expect(await reserveCardRefundSlice(t.db.tx, context, { paymentId: "outside-payment", obligation: { scope: "cancellation", id: "outside" }, attemptKey: "k", senderKeyPrefix: "k", paymentTransactionId: t.row.id, amountCents: 1, planAttemptKeys: ["k"] }))
      .toEqual({ outcome: "skipped", reason: "outside-population" });
    const bare = t.db.seed("paymentTransaction", { id: "bare", paymentId: `${t.id}-payment`, source: "STRIPE", kind: "ADDITIONAL", status: "SUCCEEDED", amountCents: 100, stripePaymentIntentId: "pi-bare" })[0] as { id: string };
    expect(await t.reserve(bare, { scope: "cancellation", id: t.id }, "k_bare", 100)).toEqual({ outcome: "skipped", reason: "no-receipt" });
    expect(await t.reserve(t.row, { scope: "modification", id: "missing" }, "k_missing", 100)).toEqual({ outcome: "skipped", reason: "no-obligation" });
    await t.reserve(t.row, { scope: "cancellation", id: t.id }, t.key, 8_000);
    await t.refund(t.row, "re_1", 8_000, "succeeded", t.key); // ANSWERED: Stripe made it, and replays it to this key
    expect(await t.reserve(t.row, { scope: "cancellation", id: t.id }, t.key, 8_000)).toEqual({ outcome: "skipped", reason: "key-already-decided" });
  });

  it("MUTATION (review F4): a key released without a refund reserves its next generation; a replayed refusal leaves it open until the sender's next key supersedes it", async () => {
    const t = await cancelled();
    await t.reserve(t.row, { scope: "cancellation", id: t.id }, t.key, 8_000);
    await t.refund(t.row, "re_refused", 8_000, "failed", t.key); // REFUSED, first recorded in this delivery
    expect(t.release(t.key)).toMatchObject({ reason: "REFUSED" });
    // The same Stripe key asked again: never sent unreserved.
    expect(await t.reserve(t.row, { scope: "cancellation", id: t.id }, t.key, 8_000)).toMatchObject({ outcome: "reserved", attemptKey: `${t.key}#2`, replayed: false });
    expect(await t.reserve(t.row, { scope: "cancellation", id: t.id }, t.key, 8_000)).toMatchObject({ outcome: "reserved", attemptKey: `${t.key}#2`, replayed: true });
    // Within Stripe's 24 hours the key replays the same failed refund: not first recorded, so it releases nothing.
    expect(await t.refund(t.row, "re_refused", 8_000, "failed", t.key)).toBe(0);
    expect(t.release(`${t.key}#2`)).toBeNull();
    // The runner's re-plan moves the slice to its next refused key: the same sender's, so the open generation goes.
    const next = `${t.key}_refused1`;
    await t.reserve(t.row, { scope: "cancellation", id: t.id }, next, 8_000, [next]);
    expect(t.release(`${t.key}#2`)).toMatchObject({ reason: "SUPERSEDED_KEY" });
    expect(await t.refund(t.row, "re_made", 8_000, "succeeded", next)).toBe(1);
    expect(t.release(next)).toMatchObject({ reason: "ANSWERED", stripeRefundId: "re_made" });
    expect(t.family(t.root)).toMatchObject({ paid: 8_000, reserved: 0 });
    expect(t.caps()).toEqual([]);
  });

  it("review F4: a generation reserved after a release is answered by a refund its key really makes", async () => {
    // Beyond Stripe's 24 hours the same key makes a new refund (preflight's evidence adoption guards the replay).
    const t = await cancelled();
    await t.reserve(t.row, { scope: "cancellation", id: t.id }, t.key, 8_000);
    await t.refund(t.row, "re_refused", 8_000, "failed", t.key);
    await t.reserve(t.row, { scope: "cancellation", id: t.id }, t.key, 8_000);
    expect(await t.refund(t.row, "re_made_later", 8_000, "succeeded", t.key)).toBe(1);
    expect(t.release(`${t.key}#2`)).toMatchObject({ reason: "ANSWERED", stripeRefundId: "re_made_later" });
    expect(t.caps()).toEqual([]);
  });

  it("MUTATION (review L1): a retry replays its claim only for the same slice; a key reserved for other cents is refused before Stripe", async () => {
    const t = await setup();
    await t.capture(10_000);
    const late = await t.capture(3_000, false);
    const debt = { scope: "capture-return" as const, id: late.stripePaymentIntentId, ensureFaceCents: 3_000 };
    await t.reserve(late, debt, "superseded", 3_000);
    await expect(t.reserve(late, debt, "superseded", 2_000)).rejects.toBeInstanceOf(MemberMoneyReservationRefused);
    expect(await t.reserve(late, debt, "superseded", 3_000)).toMatchObject({ outcome: "reserved", replayed: true });
  });

  it("MUTATION (round-2 review C): a key the sender found unused at Stripe is resized: its stale reservation released, the next generation reserved at the new cents", async () => {
    const t = await setup();
    await t.capture(10_000);
    const late = await t.capture(3_000, false);
    const debt = { scope: "capture-return" as const, id: late.stripePaymentIntentId, ensureFaceCents: 3_000 };
    const resize = (row: { id: string }, amountCents: number) => reserveCardRefundSlice(t.db.tx, context, { paymentId: `${t.id}-payment`, obligation: debt,
      attemptKey: "superseded", senderKeyPrefix: "superseded", paymentTransactionId: row.id, amountCents, planAttemptKeys: ["superseded"], unsentKeyMayResize: true });
    await t.reserve(late, debt, "superseded", 3_000); // reserved, then the attempt died before Stripe
    // Another capture, or another charge on the same capture, is still another slice: refused, resize or not.
    const other = await t.capture(500, false);
    await expect(resize(other, 2_000)).rejects.toBeInstanceOf(MemberMoneyReservationRefused);
    const sameCapture = t.db.seed("paymentTransaction", { id: `${t.id}-tx-twin`, paymentId: `${t.id}-payment`, source: "STRIPE", kind: "ADDITIONAL", status: "SUCCEEDED",
      amountCents: 3_000, stripePaymentIntentId: late.stripePaymentIntentId })[0] as { id: string };
    await expect(resize(sameCapture, 2_000)).rejects.toBeInstanceOf(MemberMoneyReservationRefused);
    // A dashboard refund of 1000 since: the row now asks 2000 under the same key.
    expect(await resize(late, 2_000)).toMatchObject({ outcome: "reserved", attemptKey: "superseded#2", replayed: false });
    expect(t.release("superseded")).toMatchObject({ reason: "SUPERSEDED_KEY" });
    expect(t.family(R05("capture-return", late.stripePaymentIntentId))).toMatchObject({ funded: 2_000, reserved: 2_000 });
    // The same cents again is the new generation's retry.
    expect(await resize(late, 2_000)).toMatchObject({ outcome: "reserved", attemptKey: "superseded#2", replayed: true });
    expect(t.caps()).toEqual([]);
  });

  it("MUTATION (review F3): a sender supersedes only its own keys; another sender's open reservation on the same debt stands, and caps refuse the second", async () => {
    const t = await setup();
    await t.capture(10_000);
    const late = await t.capture(3_000, false);
    const debt = { scope: "capture-return" as const, id: late.stripePaymentIntentId, ensureFaceCents: 3_000 };
    await t.reserve(late, debt, "webhook_key", 3_000, ["webhook_key"], "webhook");
    const refusal = await t.reserve(late, debt, "repair_key", 3_000, ["repair_key"], "repair").catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(MemberMoneyReservationRefused);
    expect(t.release("webhook_key")).toBeNull();
    // The same sender's re-plan does supersede its own.
    expect(await t.reserve(late, debt, "webhook_key_refused1", 3_000, ["webhook_key_refused1"], "webhook")).toMatchObject({ outcome: "reserved" });
    expect(t.release("webhook_key")).toMatchObject({ reason: "SUPERSEDED_KEY" });
  });

  it("MUTATION (round-2 review G): a sender's own Stripe keys are exactly those its prefix builds, and never another sender's", () => {
    const slice = { paymentTransactionId: "txn_1", amountCents: 3_000 };
    const webhook = buildLateCaptureRefundStripeKeyPrefix("b-1", "pi_late");
    for (const key of [refundSliceStripeIdempotencyKey(webhook, slice), refundSliceStripeIdempotencyKey(webhook, { ...slice, stripeKeySuffix: "refused1" }), webhook]) {
      expect(isStripeKeyOfSenderPrefix(key, webhook)).toBe(true);
    }
    const repair = "late_cancel_refund_repair_b-1";
    expect(isStripeKeyOfSenderPrefix(refundSliceStripeIdempotencyKey(repair, slice), webhook)).toBe(false);
    expect(isStripeKeyOfSenderPrefix(refundSliceStripeIdempotencyKey(webhook, slice), repair)).toBe(false);
    expect(isStripeKeyOfSenderPrefix(`${webhook}x_txn_1_3000`, webhook)).toBe(false);
  });

  it("a reservation's attempt key: generation 1 is the Stripe key, later ones are marked, and the Stripe key is read back from either", () => {
    expect(reservationGenerationKey("k_1_100", 1)).toBe("k_1_100");
    expect(reservationGenerationKey("k_1_100", 3)).toBe("k_1_100#3");
    expect(stripeKeyOfReservation("k_1_100#3")).toBe("k_1_100");
    expect(stripeKeyOfReservation("k_1_100")).toBe("k_1_100");
    expect(() => reservationGenerationKey("k#1", 1)).toThrow(MemberMoneyPlanError);
    expect(() => reservationGenerationKey("k", 0)).toThrow(MemberMoneyPlanError);
  });

  it("posts a deferred R05 (a superseded capture's return) sized as its door gave it", async () => {
    const t = await setup();
    await t.capture(10_000);
    const late = await t.capture(3_000, false);
    expect(await t.reserve(late, { scope: "capture-return", id: late.stripePaymentIntentId, ensureFaceCents: 3_000 }, "superseded_key", 3_000)).toMatchObject({ outcome: "reserved" });
    expect(t.db.rows("memberMoneyObligation", { obligationKey: R05("capture-return", late.stripePaymentIntentId) })[0]).toMatchObject({ faceCents: 3_000 });
  });

  it("skips a receipt on a member a merge moved away from: applications never cross debtors", async () => {
    const t = await cancelled();
    t.db.rows("booking", { id: t.id })[0]!.memberId = B;
    expect(await t.reserve(t.row, { scope: "cancellation", id: t.id }, t.key, 8_000)).toEqual({ outcome: "skipped", reason: "merged-debtor" });
    // The tip moved to B lazily, under the Payment row, carrying what was still owed.
    expect(t.db.rows("memberMoneyObligation", { obligationKey: `${t.root}|for|MEMBER|${B}` })[0]).toMatchObject({ memberId: B, faceCents: 8_000 });
  });
});

describe("R12 and R13 in the one cash writer", () => {
  it("MUTATION (probe 8, 11): R12 is applied only through the reservation its key names, keyed by the refund's id; with no key it posts unapplied", async () => {
    const t = await cancelled();
    await t.reserve(t.row, { scope: "cancellation", id: t.id }, t.key, 8_000);
    expect(await t.refund(t.row, "re_dash", 1_000)).toBe(1);
    expect(t.db.rows("memberMoneyLine", { journalId: t.journalOf(keys.refund("re_dash"))!.id }).map((l) => `${l.side} ${l.account}`).sort()).toEqual(["CREDIT STRIPE_CLEARING", "DEBIT MEMBER_RECEIVABLE"]);
    expect(await t.refund(t.row, "re_keyed", 8_000, "succeeded", t.key)).toBe(1);
    expect(t.release(t.key)).toMatchObject({ reason: "ANSWERED", stripeRefundId: "re_keyed" });
    expect(t.family(t.root)).toMatchObject({ paid: 8_000, reserved: 0 });
    expect(await t.refund(t.row, "re_keyed", 8_000, "succeeded", t.key)).toBe(0);
    expect((await t.census()).map((f) => f.kind)).toEqual(["UNAPPLIED_CARD_REFUND"]);
    expect(t.caps()).toEqual([]);
  });

  it("a key whose reservation names another capture or other cents posts unapplied", async () => {
    const t = await cancelled();
    await t.reserve(t.row, { scope: "cancellation", id: t.id }, t.key, 8_000);
    await t.refund(t.row, "re_other_cents", 7_000, "succeeded", t.key);
    expect(t.release(t.key)).toBeNull();
    expect(t.db.rows("memberMoneyApplication", { journalId: t.journalOf(keys.refund("re_other_cents"))!.id })).toEqual([]);
  });

  it("MUTATION (probe 7): a key arriving after an unapplied R12 answers it once, only while the refund counts", async () => {
    const t = await cancelled();
    await t.refund(t.row, "re_late", 8_000);
    await t.reserve(t.row, { scope: "cancellation", id: t.id }, t.key, 8_000);
    expect(await t.refund(t.row, "re_late", 8_000, "succeeded", t.key)).toBe(1);
    expect(t.event(keys.refundAnswer("re_late"))).not.toBeNull();
    expect(t.family(t.root)).toMatchObject({ paid: 8_000, reserved: 0 });
    expect(await t.refund(t.row, "re_late", 8_000, "succeeded", t.key)).toBe(0);
    expect(await t.census()).toEqual([]);

    const u = await cancelled({ id: "second" });
    await u.refund(u.row, "re_failed", 8_000);
    await u.reserve(u.row, { scope: "cancellation", id: u.id }, u.key, 8_000);
    // The key arrives in the same delivery that says the refund failed: the failure wins, nothing answers it,
    // and (review L3) the reservation it never answered is released, REFUSED, with its funding.
    await u.refund(u.row, "re_failed", 8_000, "failed", u.key);
    expect(u.event(keys.refundAnswer("re_failed"))).toBeNull();
    expect(u.reversed(keys.refund("re_failed"))).toBe(true);
    expect(u.release(u.key)).toMatchObject({ reason: "REFUSED" });
    expect(u.family(u.root)).toMatchObject({ funded: 0, paid: 0, reserved: 0 });
  });

  it("MUTATION (review L3): only the delivery that first records a refused refund releases a reservation for it; a redelivery leaves a re-send's generation alone", async () => {
    const t = await cancelled();
    await t.reserve(t.row, { scope: "cancellation", id: t.id }, t.key, 8_000);
    await t.refund(t.row, "re_first", 8_000, "failed", t.key);
    expect(t.release(t.key)).toMatchObject({ reason: "REFUSED" });
    await t.reserve(t.row, { scope: "cancellation", id: t.id }, t.key, 8_000); // generation 2, in flight
    // A redelivery of the same failure, keyed by its evidence, records nothing first.
    await t.refund(t.row, "re_first", 8_000, "failed", t.key);
    expect(t.release(`${t.key}#2`)).toBeNull();
    expect(await isRefundReservationOpen(t.db.tx, t.key)).toBe(true);
  });

  it("R13 reverses the answer, the cash and the answered reservation's funding once, so the re-send funds again", async () => {
    const t = await cancelled();
    await t.refund(t.row, "re_r13", 8_000, "pending");
    await t.reserve(t.row, { scope: "cancellation", id: t.id }, t.key, 8_000);
    await t.refund(t.row, "re_r13", 8_000, "pending", t.key); // answered
    expect(await t.refund(t.row, "re_r13", 8_000, "failed")).toBe(3);
    expect(t.reversed(keys.refundAnswer("re_r13")) && t.reversed(keys.refund("re_r13")) && t.reversed(keys.refundFunding(t.key))).toBe(true);
    expect(t.family(t.root)).toMatchObject({ funded: 0, paid: 0, reserved: 0 });
    expect(await t.refund(t.row, "re_r13", 8_000, "failed")).toBe(0);
    expect(await t.reserve(t.row, { scope: "cancellation", id: t.id }, `${t.key}_refused1`, 8_000, [`${t.key}_refused1`])).toMatchObject({ outcome: "reserved" });
    expect(t.caps()).toEqual([]);
  });

  it("a refund refused before it counted releases its reservation, REFUSED, with its funding", async () => {
    const t = await cancelled();
    await t.reserve(t.row, { scope: "cancellation", id: t.id }, t.key, 8_000);
    expect(await t.refund(t.row, "re_refused", 8_000, "canceled", t.key)).toBe(1);
    expect(t.release(t.key)).toMatchObject({ reason: "REFUSED" });
    expect(t.family(t.root)).toMatchObject({ funded: 0, reserved: 0 });
  });

  it("posts nothing for an inactive journal or a booking outside the population", async () => {
    const t = await cancelled();
    expect(await postCardRefundCash(t.db.tx, INACTIVE, { paymentId: `${t.id}-payment`, attemptKeys: new Map() })).toBe(0);
    t.db.seed("booking", { id: "outside", lodgeId: LODGE, memberId: A });
    t.db.seed("payment", { id: "outside-payment", bookingId: "outside" });
    expect(await postCardRefundCash(t.db.tx, context, { paymentId: "outside-payment", attemptKeys: new Map() })).toBe(0);
  });

  it("D4: a refund after a merge pays the survivor's successor, and the family's caps hold", async () => {
    const t = await cancelled();
    await t.reserve(t.row, { scope: "cancellation", id: t.id }, t.key, 8_000);
    t.db.rows("booking", { id: t.id })[0]!.memberId = B;
    await t.refund(t.row, "re_merged", 8_000, "succeeded", t.key);
    const successor = t.db.rows("memberMoneyObligation", { obligationKey: `${t.root}|for|MEMBER|${B}` })[0]!;
    expect(memberMoneyApplicationTotals(t.state()).obligations.get(successor.id as string)).toBe(8_000);
    expect(t.family(t.root)).toMatchObject({ paid: 8_000, reserved: 0 });
    expect(t.caps()).toEqual([]);
  });
});

/**
 * #5535: a debt's recovery row and an unapplied dashboard refund of its 8000, with the answer a writer then records.
 * With `siblingCents`, that much of the 8000 is a second slice of the row on the same capture, and the refund paid the rest.
 */
async function dashboardRefund(input: { recoveryKey?: string; siblingCents?: number } = {}) {
  const t = await cancelled();
  const cents = 8_000 - (input.siblingCents ?? 0);
  const operation = t.db.seed("paymentRecoveryOperation", { id: "op", type: "REFUND_BOOKING_MODIFICATION", idempotencyKey: input.recoveryKey ?? `booking_cancel_refund_recovery_${t.id}`,
    bookingId: t.id, paymentId: `${t.id}-payment`, paymentIntentId: t.row.stripePaymentIntentId, amountCents: 8_000 })[0]!;
  const mark = (madeRefundId?: string) => { operation.allocationPlan = [{ paymentTransactionId: t.row.id, amountCents: cents, ...(madeRefundId ? { madeRefundId } : {}) },
    ...(input.siblingCents ? [{ paymentTransactionId: t.row.id, amountCents: input.siblingCents }] : [])]; };
  mark();
  await t.refund(t.row, "re_dash", cents);
  const follow = (undone?: { stripeRefundId: string; memberId: string }, justAnswered?: ReadonlySet<string>) => postCardRefundCash(t.db.tx, context, { paymentId: `${t.id}-payment`, attemptKeys: new Map(), undone, justAnswered });
  let live: Record<string, unknown> | undefined;
  const answer = (source: "automatic" | "officer", extra: Record<string, unknown> = {}) => {
    mark("re_dash");
    live = t.db.seed("cardRefundDashboardAnswer", { id: `answer-${t.db.rows("cardRefundDashboardAnswer").length}`, paymentId: `${t.id}-payment`, stripeRefundId: "re_dash", amountCents: cents,
      paymentRecoveryOperationId: "op", sliceIndex: 0, answered: true, source, answeredByMemberId: source === "officer" ? OFFICER : null, ...extra })[0]!;
    return follow(undefined, new Set(["re_dash"]));
  };
  /** An Undo as a release before #5535 recorded it, without the journal's step. */
  const undoRecordOnly = () => { mark(); live!.undoneAt = new Date(context.effectiveAt); };
  const undo = () => { undoRecordOnly(); return follow({ stripeRefundId: "re_dash", memberId: OFFICER }); };
  const applied = () => t.family(t.root).paid;
  const answers = (refundId = "re_dash") => t.db.rows("memberMoneyEvent").filter((e) => String(e.eventKey).startsWith(keys.refundAnswer(refundId)))
    .map((e) => ({ origin: e.origin, actor: e.actorMemberId, standing: !t.reversed(String(e.eventKey)) }));
  return { ...t, operation, mark, follow, answer, undo, undoRecordOnly, applied, answers };
}

describe("the journal follows a dashboard refund's answer (#5535, INV-PAY-176)", () => {
  it("MUTATION: an answer applies the refund to the debt its row marks, once; Undo reverses it and its funding, once; answering again applies it again", async () => {
    const t = await dashboardRefund();
    expect((await t.census()).map((f) => f.kind)).toEqual(["UNAPPLIED_CARD_REFUND"]);
    expect(await t.answer("automatic")).toBe(1);
    expect(t.answers()).toEqual([{ origin: "APP", actor: null, standing: true }]);
    expect([t.applied(), await t.follow(), await t.census()]).toEqual([8_000, 0, []]);

    expect(await t.undo()).toBe(2);
    expect([t.applied(), t.family(t.root).funded, await t.follow({ stripeRefundId: "re_dash", memberId: OFFICER })]).toEqual([0, 0, 0]);
    expect(t.reversed(keys.refund("re_dash"))).toBe(false);
    expect((await t.census()).map((f) => f.kind)).toEqual(["UNAPPLIED_CARD_REFUND"]);

    expect(await t.answer("officer")).toBe(1);
    expect(t.answers()).toEqual([{ origin: "APP", actor: null, standing: false }, { origin: "OFFICER", actor: OFFICER, standing: true }]);
    expect(t.applied()).toBe(8_000);
    // Stripe fails it later: the standing answer, the cash and that answer's own funding, never the first answer's again.
    expect(await t.refund(t.row, "re_dash", 8_000, "failed")).toBe(3);
    expect([t.applied(), t.family(t.root).funded, await t.census()]).toEqual([0, 0, []]);
    expect(t.caps()).toEqual([]);
  });

  it("MUTATION: an undone answer says nothing of what the refund paid; one only Stripe's failure reversed still does", async () => {
    const t = await dashboardRefund();
    const failedLater = { type: "REFUND_BOOKING_MODIFICATION", idempotencyKey: "card_refund_failed_later_re_dash", bookingId: t.id, paymentIntentId: "pi", amountCents: 8_000 };
    await t.answer("automatic");
    await t.undo();
    expect(await resolveCardRefundObligation(t.db.tx, failedLater)).toBeNull();
    await t.answer("officer");
    await t.refund(t.row, "re_dash", 8_000, "failed");
    expect(await resolveCardRefundObligation(t.db.tx, failedLater)).toEqual({ scope: "cancellation", id: t.id });
  });

  it("MUTATION: an answered slice is refused a send; undone, its own key is free to send, and that send's refund then spends it", async () => {
    const t = await dashboardRefund();
    const send = () => t.reserve(t.row, { scope: "cancellation", id: t.id }, t.key, 8_000);
    await t.answer("officer");
    await expect(send()).rejects.toMatchObject({ name: "MemberMoneyReservationRefused", message: expect.stringContaining("re_dash") });
    t.mark(); // a row that has lost the mark: the record still numbers the slice it paid
    await expect(send()).rejects.toBeInstanceOf(MemberMoneyReservationRefused);
    t.mark("re_dash");
    await t.undo();
    expect(await send()).toMatchObject({ outcome: "reserved", attemptKey: `${t.key}#2`, replayed: false });
    await t.refund(t.row, "re_sent", 8_000, "succeeded", t.key);
    await t.refund(t.row, "re_sent", 8_000, "failed"); // reversed, but Stripe replays it to this key
    expect(await send()).toEqual({ outcome: "skipped", reason: "key-already-decided" });
  });

  it("MUTATION: a slice the record says a dashboard refund paid is refused a send though the journal posted no answer, and only that slice", async () => {
    const t = await dashboardRefund({ siblingCents: 3_000 });
    const sender = `booking_cancel_refund_${t.id}_${t.row.id}`;
    const debt = { scope: "cancellation" as const, id: t.id };
    t.db.rows("paymentRefund", { stripeRefundId: "re_dash" })[0]!.stripePaymentIntentId = "another-capture"; // no answer can post
    expect(await t.answer("automatic")).toBe(0);
    await expect(t.reserve(t.row, debt, `${sender}_5000`, 5_000)).rejects.toBeInstanceOf(MemberMoneyReservationRefused);
    expect(await t.reserve(t.row, debt, `${sender}_3000`, 3_000)).toMatchObject({ outcome: "reserved" });
    // Not a debt in the journal: the record alone holds the send.
    await expect(t.reserve(t.row, { scope: "modification", id: "absent" }, `${sender}_5000`, 5_000)).rejects.toBeInstanceOf(MemberMoneyReservationRefused);
    await expect(reserveCardRefundSlice(t.db.tx, INACTIVE, { paymentId: `${t.id}-payment`, obligation: debt, attemptKey: `${sender}_5000`, senderKeyPrefix: sender,
      paymentTransactionId: t.row.id, amountCents: 5_000, planAttemptKeys: [] })).rejects.toBeInstanceOf(MemberMoneyReservationRefused);
    // Stripe has failed that refund, and this run has not yet released its answer: it paid nothing.
    t.db.rows("paymentRefund", { stripeRefundId: "re_dash" })[0]!.status = "failed";
    expect(await t.reserve(t.row, { scope: "modification", id: "absent" }, `${sender}_5000`, 5_000)).toEqual({ outcome: "skipped", reason: "no-obligation" });
  });

  /** The app reserved the slice and sent it, and Stripe's reply was lost; the dashboard refund's answer then consumed that reservation. */
  async function lostReply() {
    const t = await dashboardRefund();
    await t.reserve(t.row, { scope: "cancellation", id: t.id }, t.key, 8_000);
    expect(await t.answer("automatic")).toBe(1);
    expect(t.reservation(`${t.key}#2`)).toBeNull();
    /** The app's own refund turns up, by the key it was sent under. */
    const lateRefund = (attemptKey = t.key, cents = 8_000) => t.refund(t.row, "re_app", cents, "succeeded", attemptKey);
    const paidByOurs = async () => {
      expect(t.answers("re_app")).toEqual([{ origin: "APP", actor: null, standing: true }]);
      expect(t.family(t.root)).toMatchObject({ funded: 8_000, paid: 8_000, reserved: 0 });
      expect([(await t.census()).map((f) => f.identity).filter((id) => id !== "re_dash"), t.caps()]).toEqual([[], []]);
      expect([await t.follow(), await t.refund(t.row, "re_app", 8_000, "succeeded", t.key)]).toEqual([0, 0]);
    };
    return { ...t, lateRefund, paidByOurs };
  }

  it.each(["before the Undo", "after the Undo", "before Stripe fails the dashboard refund", "after Stripe fails the dashboard refund"])(
    "MUTATION: the app's own refund, its reply lost, answers its debt when it turns up %s", async (order) => {
      const t = await lostReply();
      const ends = async () => {
        if (order.includes("Undo")) await t.undo();
        else await t.refund(t.row, "re_dash", 8_000, "failed");
      };
      if (order.startsWith("before")) {
        expect(await t.lateRefund()).toBe(1);
        // The record says the dashboard refund paid the slice, so its answer stands and ours is listed.
        expect([t.answers("re_app"), (await t.census()).map((f) => f.identity)]).toEqual([[], ["re_app"]]);
        await ends();
      } else {
        await ends();
        expect(await t.lateRefund()).toBe(2);
      }
      await t.paidByOurs();
    });

  it("MUTATION: a late refund answers only its own key's slice, and only while nothing but undone answers used that key", async () => {
    const stays = async (t: Awaited<ReturnType<typeof lostReply>>) => {
      expect(t.answers("re_app")).toEqual([]);
      expect((await t.census()).map((f) => f.identity)).toContain("re_app");
    };
    const before = await lostReply(); // a key that reserved nothing: a refund from before M4c
    await before.undo();
    await before.lateRefund("before_m4c_key");
    await stays(before);

    const other = await lostReply(); // other cents than the slice's
    await other.undo();
    const error = vi.spyOn(logger, "error").mockImplementation(() => undefined as never);
    await other.lateRefund(other.key, 7_999);
    await stays(other);
    expect(error).not.toHaveBeenCalled(); // never this slice's, so nothing was claimed for it
    error.mockRestore();

    const released = await lostReply(); // a later claim of the key, released with no refund: who paid is no longer exact
    await released.undo();
    await released.reserve(released.row, { scope: "cancellation", id: released.id }, released.key, 8_000);
    await releaseReservationByOperator(released.db.tx, context, { reservationId: released.reservation(`${released.key}#2`)!.id as string });
    await released.lateRefund();
    await stays(released);

    const spent = await lostReply(); // another refund of ours already answers the key
    await spent.undo();
    await spent.refund(spent.row, "re_first", 8_000, "succeeded", spent.key);
    expect(spent.answers("re_first")).toHaveLength(1);
    await spent.lateRefund();
    await stays(spent);
  });

  it("MUTATION: a late refund never takes a claim still waiting on Stripe, and supersedes no other claim", async () => {
    const t = await lostReply();
    await t.lateRefund();
    await t.undo();
    await t.paidByOurs();
    const waiting = await lostReply();
    await waiting.undo();
    await waiting.reserve(waiting.row, { scope: "cancellation", id: waiting.id }, waiting.key, 8_000); // sent again, in flight
    waiting.db.seed("paymentRefund", { id: "re_app", paymentId: `${waiting.id}-payment`, paymentTransactionId: waiting.row.id, stripeRefundId: "re_app", stripePaymentIntentId: waiting.row.stripePaymentIntentId,
      amountCents: 8_000, status: "succeeded", createdAt: new Date(context.effectiveAt), updatedAt: new Date(context.effectiveAt) });
    await waiting.follow(); // this run does not know the refund's key, so its R12 names none
    expect([waiting.answers("re_app"), waiting.release(`${waiting.key}#2`)]).toEqual([[], null]);

    // The slice's re-planned key is reserved beside it: ours is refused for want of room, and leaves that claim open.
    const beside = await lostReply();
    await beside.undo();
    const replanned = `${beside.key}_refused1`;
    await beside.reserve(beside.row, { scope: "cancellation", id: beside.id }, replanned, 8_000);
    const error = vi.spyOn(logger, "error").mockImplementation(() => undefined as never);
    expect(await beside.lateRefund()).toBe(1); // its cash alone
    expect(error).toHaveBeenCalledTimes(1);
    error.mockRestore();
    expect([beside.release(replanned), beside.answers("re_app"), beside.caps()]).toEqual([null, [], []]);
  });

  it("MUTATION: a late refund refused in the run that reverses the dashboard answer is an error, and a warning on each run after", async () => {
    const t = await lostReply();
    expect(await t.lateRefund()).toBe(1); // the spare while the dashboard answer stands
    const reservations = t.db.tx.memberMoneyRefundReservation; // the journal refuses its claim, on every run
    reservations.createMany = (async () => { throw new MemberMoneyPlanError([`${MEMBER_MONEY_CAP_PROBLEMS.C1}: no receipt left`]); }) as unknown as typeof reservations.createMany;
    const [error, warn] = [vi.spyOn(logger, "error").mockImplementation(() => undefined as never), vi.spyOn(logger, "warn").mockImplementation(() => undefined as never)];
    await t.refund(t.row, "re_dash", 8_000, "failed");
    expect([t.answers("re_app"), error.mock.calls.length, warn.mock.calls.length]).toEqual([[], 1, 0]);
    expect(await t.follow()).toBe(0);
    expect([error.mock.calls.length, warn.mock.calls.length]).toEqual([1, 1]);
    error.mockRestore();
    warn.mockRestore();
  });

  it.each(["dashboard", "own key"])("MUTATION: a stored state already past a cap refuses the %s answer alone: the payment's other refunds are still recorded", async (kind) => {
    const t = await dashboardRefund();
    await t.reserve(t.row, { scope: "cancellation", id: t.id }, t.key, 8_000);
    t.db.rows("memberMoneyObligation", { obligationKey: t.root })[0]!.faceCents = 5_000; // the claim now holds more than the debt
    if (kind === "dashboard") {
      t.mark("re_dash");
      t.db.seed("cardRefundDashboardAnswer", { id: "stored", paymentId: `${t.id}-payment`, stripeRefundId: "re_dash", amountCents: 8_000, paymentRecoveryOperationId: "op", sliceIndex: 0, answered: true, source: "automatic" });
    }
    const [error, warn] = [vi.spyOn(logger, "error").mockImplementation(() => undefined as never), vi.spyOn(logger, "warn").mockImplementation(() => undefined as never)];
    const other = await t.capture(1_000, false);
    if (kind === "dashboard") expect(await t.refund(other, "re_other", 1_000)).toBe(1);
    else expect(await t.refund(t.row, "re_dash", 8_000, "succeeded", t.key)).toBe(0);
    expect(await t.refund(other, "re_another", 500)).toBe(1);
    expect(t.answers()).toEqual([]);
    expect(t.release(t.key)).toBeNull();
    expect([error.mock.calls.length, warn.mock.calls.length]).toEqual([0, kind === "dashboard" ? 2 : 1]); // met before: not an error on every run
    error.mockRestore();
    warn.mockRestore();
  });

  it("a fault that is not the journal's refusal is never swallowed by a catch-up", async () => {
    const t = await dashboardRefund();
    const reservations = t.db.tx.memberMoneyRefundReservation;
    reservations.createMany = (async () => { throw new Error("connection lost"); }) as unknown as typeof reservations.createMany;
    await expect(t.answer("automatic")).rejects.toThrow("connection lost");
  });

  it("applies nothing for an answer that it paid none of the debts, an open question, a debt not in the journal, or a slice not marked", async () => {
    const none = await dashboardRefund();
    expect(await none.answer("officer", { paymentRecoveryOperationId: null, sliceIndex: null })).toBe(0);
    const question = await dashboardRefund();
    expect(await question.answer("automatic", { answered: false })).toBe(0);
    const unposted = await dashboardRefund({ recoveryKey: "booking_modification_refund_missing" });
    expect(await unposted.answer("automatic")).toBe(0);
    const unmarked = await dashboardRefund();
    unmarked.db.seed("cardRefundDashboardAnswer", { id: "unmarked", paymentId: `${unmarked.id}-payment`, stripeRefundId: "re_dash", paymentRecoveryOperationId: "op", answered: true, source: "automatic" });
    expect(await unmarked.follow()).toBe(0);
    for (const t of [none, question, unposted, unmarked]) {
      expect(t.answers()).toEqual([]);
      expect((await t.census()).map((f) => f.kind)).toEqual(["UNAPPLIED_CARD_REFUND"]);
    }
  });

  it("MUTATION: a refund the reservation it would consume cannot answer leaves no reservation behind", async () => {
    const t = await dashboardRefund();
    t.db.rows("paymentRefund", { stripeRefundId: "re_dash" })[0]!.stripePaymentIntentId = "another-capture";
    expect(await t.answer("automatic")).toBe(0);
    expect(t.reservation(t.key)).toBeNull();
    expect(t.family(t.root)).toMatchObject({ funded: 0, reserved: 0 });
  });

  it("MUTATION: a cap the debt cannot meet takes back what it posted, says so, and leaves the refund listed", async () => {
    const t = await dashboardRefund();
    await t.reserve(t.row, { scope: "cancellation", id: t.id }, "other_sender", 5_000); // in flight elsewhere: no room for the whole slice
    // The slice's own sender's superseded key, which the reservation step releases before the cap refuses it.
    const stale = `booking_cancel_refund_${t.id}_${t.row.id}_3000`;
    await t.reserve(t.row, { scope: "cancellation", id: t.id }, stale, 3_000);
    const error = vi.spyOn(logger, "error").mockImplementation(() => undefined as never);
    const events = t.db.rows("memberMoneyEvent").length;
    expect(await t.answer("automatic")).toBe(0);
    expect(t.db.rows("memberMoneyEvent")).toHaveLength(events);
    expect(t.db.rows("memberMoneyRefundReservationRelease")).toEqual([]);
    expect(t.family(t.root)).toMatchObject({ funded: 8_000, reserved: 8_000 });
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ stripeRefundId: "re_dash" }), expect.stringContaining("#5535"));
    // Refused again on every later run, which is not news: a warning.
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never);
    expect(await t.follow()).toBe(0);
    expect([error.mock.calls.length, warn.mock.calls.length]).toEqual([1, 1]);
    warn.mockRestore();
    error.mockRestore();
    expect((await t.census()).map((f) => f.kind)).toContain("UNAPPLIED_CARD_REFUND");
  });

  it("MUTATION (review): an answer to one slice leaves the row's other slice reserved, and that slice's own refund then pays it", async () => {
    const t = await dashboardRefund({ siblingCents: 3_000 });
    const sender = `booking_cancel_refund_${t.id}_${t.row.id}`;
    const sibling = `${sender}_3000`;
    await t.reserve(t.row, { scope: "cancellation", id: t.id }, sibling, 3_000, [`${sender}_5000`, sibling]); // sent, its outcome not yet known
    expect(await t.answer("automatic")).toBe(1);
    expect(t.release(sibling)).toBeNull();
    expect(t.family(t.root)).toMatchObject({ funded: 8_000, paid: 5_000, reserved: 3_000 });
    await t.refund(t.row, "re_sibling", 3_000, "succeeded", sibling);
    expect(t.family(t.root)).toMatchObject({ funded: 8_000, paid: 8_000, reserved: 0 });
    expect([await t.census(), t.caps()]).toEqual([[], []]);
  });

  it("MUTATION (review): one run catches up an Undo and the answer that took over its slice, whichever refund sorts first", async () => {
    const t = await dashboardRefund();
    await t.refund(t.row, "re_aaa", 8_000); // sorts before re_dash, whose standing answer still spends the slice's key
    await t.answer("automatic");
    t.undoRecordOnly();
    t.mark("re_aaa");
    t.db.seed("cardRefundDashboardAnswer", { id: "taken-over", paymentId: `${t.id}-payment`, stripeRefundId: "re_aaa", amountCents: 8_000, paymentRecoveryOperationId: "op", sliceIndex: 0, answered: true, source: "automatic" });
    expect(await t.follow()).toBe(3);
    expect(t.answers("re_aaa")).toEqual([{ origin: "APP", actor: null, standing: true }]);
    expect(t.answers()).toEqual([{ origin: "APP", actor: null, standing: false }]);
    expect([t.applied(), await t.follow(), t.caps()]).toEqual([8_000, 0, []]);
    expect((await t.census()).map((f) => f.identity)).toEqual(["re_dash"]);
  });

  it("MUTATION (review): a failed refund frees its slice before another refund's answer to it posts, whichever sorts first", async () => {
    const t = await dashboardRefund();
    await t.refund(t.row, "re_aaa", 8_000);
    await t.answer("officer");
    // Failed with the journal's step missed, and the slice since recorded as paid by re_aaa.
    t.db.rows("paymentRefund", { stripeRefundId: "re_dash" })[0]!.status = "failed";
    t.mark("re_aaa");
    t.db.seed("cardRefundDashboardAnswer", { id: "after-failure", paymentId: `${t.id}-payment`, stripeRefundId: "re_aaa", amountCents: 8_000, paymentRecoveryOperationId: "op", sliceIndex: 0, answered: true, source: "automatic" });
    expect(await t.follow()).toBe(4); // re_dash's answer, cash and funding, then re_aaa's answer
    expect(t.answers()).toEqual([{ origin: "OFFICER", actor: OFFICER, standing: false }]);
    expect(t.answers("re_aaa")).toEqual([{ origin: "APP", actor: null, standing: true }]);
    expect([t.applied(), await t.follow(), await t.census(), t.caps()]).toEqual([8_000, 0, [], []]);
  });

  it("MUTATION (review): an Undo caught up later, or beside another refund's, names no officer who did not make it", async () => {
    const t = await dashboardRefund();
    await t.answer("automatic");
    t.undoRecordOnly();
    // Another officer has since recorded that it paid none: they made that answer, not the Undo.
    t.db.seed("cardRefundDashboardAnswer", { id: "none-since", paymentId: `${t.id}-payment`, stripeRefundId: "re_dash", amountCents: 8_000, answered: true, source: "officer", answeredByMemberId: "other-officer" });
    expect(await t.follow({ stripeRefundId: "re_other", memberId: OFFICER })).toBe(2);
    const reversal = t.db.rows("memberMoneyEvent", { eventKey: keys.reversal(t.journalOf(keys.refundAnswer("re_dash"))!.id as string) })[0]!;
    expect(reversal).toMatchObject({ origin: "OFFICER", actorMemberId: null });
    expect(t.family(t.root)).toMatchObject({ funded: 0, paid: 0, reserved: 0 });
  });

  it("MUTATION (review): an answer moves with the slice its row marks, and stands while the row marks none", async () => {
    const t = await dashboardRefund();
    await t.answer("officer");
    t.mark(); // the row's mark is gone, but the record still names the debt
    expect(await t.follow()).toBe(0);
    expect(t.answers()).toEqual([{ origin: "OFFICER", actor: OFFICER, standing: true }]);
    t.operation.allocationPlan = [{ paymentTransactionId: t.row.id, amountCents: 8_000, madeRefundId: "re_dash", stripeKeySuffix: "refused1" }];
    expect(await t.follow()).toBe(3); // another of the row's keys: reversed with its funding, then answered under that key
    expect(t.answers().map((a) => a.standing)).toEqual([false, true]);
    expect([t.applied(), t.family(t.root).funded, await t.follow(), await t.census(), t.caps()]).toEqual([8_000, 8_000, 0, [], []]);
  });

  it("MUTATION: the census lists a dashboard refund the journal pays and its record does not, until a run puts it right", async () => {
    const listed = async (t: { census: () => Promise<{ kind: string; identity: string }[]> }) => (await t.census()).map((f) => [f.kind, f.identity]);
    const undone = await dashboardRefund();
    await undone.answer("automatic");
    undone.undoRecordOnly();
    expect(await listed(undone)).toEqual([["DASHBOARD_ANSWER_DISAGREES", "re_dash"]]);
    await undone.follow();
    expect(await listed(undone)).toEqual([["UNAPPLIED_CARD_REFUND", "re_dash"]]);

    // Undone and answered as paying none of the debts, the journal left alone both times.
    const none = await dashboardRefund();
    await none.answer("automatic");
    none.undoRecordOnly();
    none.db.seed("cardRefundDashboardAnswer", { id: "none", paymentId: `${none.id}-payment`, stripeRefundId: "re_dash", amountCents: 8_000, answered: true, source: "officer", answeredByMemberId: OFFICER });
    expect(await listed(none)).toEqual([["DASHBOARD_ANSWER_DISAGREES", "re_dash"]]);
    await none.follow();
    expect(await listed(none)).toEqual([["UNAPPLIED_CARD_REFUND", "re_dash"]]);
  });

  it("MUTATION: a dashboard refund whose cash itself paid the debt is listed once its answer is undone, and no run moves its cash", async () => {
    const t = await dashboardRefund();
    await t.refund(t.row, "re_dash", 8_000, "failed");
    await t.reserve(t.row, { scope: "cancellation", id: t.id }, t.key, 8_000);
    await t.refund(t.row, "re_paid", 8_000, "succeeded", t.key); // its R12 posted applied
    t.mark("re_paid");
    const record = t.db.seed("cardRefundDashboardAnswer", { id: "paid", paymentId: `${t.id}-payment`, stripeRefundId: "re_paid", amountCents: 8_000, paymentRecoveryOperationId: "op", sliceIndex: 0, answered: true, source: "automatic" })[0]!;
    expect([await t.follow(), await t.census()]).toEqual([0, []]);
    t.mark();
    record.undoneAt = new Date(context.effectiveAt);
    for (const run of [1, 2]) {
      expect((await t.census()).map((f) => [f.kind, f.identity]), `run ${run}`).toEqual([["DASHBOARD_ANSWER_DISAGREES", "re_paid"]]);
      expect(await t.follow()).toBe(0);
    }
  });

  it("MUTATION (review): a failure an older release recorded, leaving a second answer standing, is put right by the next run", async () => {
    const t = await dashboardRefund();
    await t.answer("automatic");
    await t.undo();
    await t.answer("officer");
    const cash = t.journalOf(keys.refund("re_dash"))!.id as string;
    await reverseMemberMoneyJournal(t.db.tx, context, { origin: "STRIPE", reversesJournalId: cash, source: { kind: "REFUND", id: "re_dash", version: keys.reversal(cash) }, reason: "The older release's R13" });
    // The older release released the record with the refund; the census says so until a run puts the journal right.
    t.undoRecordOnly();
    const row = t.db.rows("paymentRefund", { stripeRefundId: "re_dash" })[0]!;
    row.status = "failed";
    expect((await t.census()).map((f) => [f.kind, f.identity])).toEqual([["DASHBOARD_ANSWER_DISAGREES", "re_dash"]]);
    expect(await t.refund(t.row, "re_dash", 8_000, "failed")).toBe(2);
    expect(await t.census()).toEqual([]);
    expect(t.answers().map((a) => a.standing)).toEqual([false, false]);
    expect(t.family(t.root)).toMatchObject({ funded: 0, paid: 0, reserved: 0 });
    expect([await t.follow(), t.caps()]).toEqual([0, []]);
  });
});

describe("a Paid another way close", () => {
  const close = (t: Awaited<ReturnType<typeof cancelled>>, recordId: string, amountCents: number, restCents: number, rest: "club-keeps" | "still-owed" | null) =>
    postPaidAnotherWayClose(t.db.tx, context, { bookingId: t.id, debts: [{ obligation: { scope: "cancellation", id: t.id }, amountCents, restCents }], recordId, amountCents, restCents, rest,
      attemptKeys: [t.key], transactionIds: [t.row.id], closedAt: new Date(context.effectiveAt), actorMemberId: OFFICER });

  it("club keeps the rest: closes the reservation without a refund, pays the bank cash, retains and collects the rest", async () => {
    const t = await cancelled();
    await t.reserve(t.row, { scope: "cancellation", id: t.id }, t.key, 8_000);
    expect(await close(t, "record", 5_000, 3_000, "club-keeps")).toBeGreaterThanOrEqual(3);
    expect(t.release(t.key)).toMatchObject({ reason: "CLOSED_WITHOUT_REFUND" });
    expect(t.family(t.root)).toMatchObject({ funded: 5_000, paid: 8_000, reserved: 0 });
    expect(memberMoneyApplicationTotals(t.state()).collected).toBe(5_000);
    expect(t.db.rows("memberMoneyLine", { chargeIdentity: `booking:${t.id}:refund-close-out:record` }).length).toBeGreaterThan(0);
    expect(t.caps()).toEqual([]);
    expect(await close(t, "record", 5_000, 3_000, "club-keeps")).toBe(0);
  });

  it("MUTATION (review M1): two kept rests of one debt each post their own close-out, so neither is left open", async () => {
    const t = await cancelled();
    await close(t, "first", 4_000, 1_000, "club-keeps");
    await close(t, "second", 2_000, 1_000, "club-keeps");
    expect(t.event(keys.refundCloseOut("first"))).not.toBeNull();
    expect(t.event(keys.refundCloseOut("second"))).not.toBeNull();
    expect(t.family(t.root)).toMatchObject({ paid: 8_000 });
    expect(t.caps()).toEqual([]);
  });

  it("still owed: the debt stays open for the rest, and a later close pays only that", async () => {
    const t = await cancelled();
    await close(t, "part", 5_000, 3_000, "still-owed");
    expect(t.event(keys.refundCloseOut("part"))).toBeNull();
    expect(t.family(t.root)).toMatchObject({ paid: 5_000 });
    await close(t, "rest", 3_000, 0, null);
    expect(t.family(t.root)).toMatchObject({ funded: 8_000, paid: 8_000 });
    expect(t.caps()).toEqual([]);
  });

  it("MUTATION (probe 9): cash is never refused for a cap: a close whose receipts cannot fund it still posts its bank cash, funding trimmed", async () => {
    const t = await cancelled();
    await t.reserve(t.row, { scope: "cancellation", id: t.id }, t.key, 8_000);
    await t.refund(t.row, "re_cancel", 8_000, "succeeded", t.key); // the capture's 8000 refunded; 2000 left collected
    await t.r05("refund-request", "appeal", 3_000, { concession: true });
    const posted = await postPaidAnotherWayClose(t.db.tx, context, { bookingId: t.id, debts: [{ obligation: { scope: "refund-request", id: "appeal" }, amountCents: 3_000, restCents: 0 }], recordId: "appeal-close",
      amountCents: 3_000, restCents: 0, rest: null, attemptKeys: [], transactionIds: [t.row.id], closedAt: new Date(context.effectiveAt), actorMemberId: OFFICER });
    expect(posted).toBeGreaterThan(0);
    expect(t.db.rows("memberMoneyLine", { journalId: t.journalOf(keys.paidAnotherWay("appeal-close"))!.id }).map((l) => `${l.side} ${l.account} ${l.amountCents}`).sort())
      .toEqual(["CREDIT BANK 3000", "DEBIT REFUND_PAYABLE 3000"]);
    expect(t.family(R05("refund-request", "appeal"))).toMatchObject({ funded: 2_000, paid: 3_000 });
    expect(t.caps()).toEqual([]);
  });

  it("MUTATION (review M3): a debt not in the journal, or a row that maps to none, still posts its bank cash, unapplied; an inactive journal posts nothing", async () => {
    const t = await cancelled();
    expect(await postPaidAnotherWayClose(t.db.tx, context, { bookingId: t.id, debts: [{ obligation: { scope: "modification", id: "missing" }, amountCents: 100, restCents: 0 }], recordId: "r", amountCents: 100, restCents: 0, rest: null,
      attemptKeys: [], transactionIds: [], closedAt: new Date(context.effectiveAt), actorMemberId: OFFICER })).toBe(1);
    expect(t.db.rows("memberMoneyLine", { journalId: t.journalOf(keys.paidAnotherWay("r"))!.id }).map((l) => `${l.side} ${l.account} ${l.amountCents} ${l.memberId ?? ""}`).sort())
      .toEqual(["CREDIT BANK 100 ", `DEBIT MEMBER_RECEIVABLE 100 ${A}`]);
    expect(t.db.rows("memberMoneyApplication", { journalId: t.journalOf(keys.paidAnotherWay("r"))!.id })).toEqual([]);
    expect(await postPaidAnotherWayClose(t.db.tx, context, { bookingId: t.id, debts: [{ obligation: { scope: "modification", id: "missing" }, amountCents: 100, restCents: 0 }], recordId: "r", amountCents: 100, restCents: 0, rest: null,
      attemptKeys: [], transactionIds: [], closedAt: new Date(context.effectiveAt), actorMemberId: OFFICER })).toBe(0);
    expect(await postPaidAnotherWayClose(t.db.tx, context, { bookingId: t.id, debts: [{ obligation: null, amountCents: 1, restCents: 0 }], recordId: "r2", amountCents: 1, restCents: 0, rest: null,
      attemptKeys: [], transactionIds: [], closedAt: new Date(context.effectiveAt), actorMemberId: OFFICER })).toBe(1);
    expect(await postPaidAnotherWayClose(t.db.tx, INACTIVE, { bookingId: t.id, debts: [{ obligation: { scope: "cancellation", id: t.id }, amountCents: 1, restCents: 0 }], recordId: "r", amountCents: 1, restCents: 0, rest: null,
      attemptKeys: [], transactionIds: [], closedAt: new Date(context.effectiveAt), actorMemberId: OFFICER })).toBe(0);
  });
});

describe("which debt a recovery row pays", () => {
  const row = (idempotencyKey: string, type = "REFUND_BOOKING_MODIFICATION") => ({ type, idempotencyKey, bookingId: "b", paymentIntentId: "pi", amountCents: 700 });

  it("MUTATION: maps every door's key exactly, and nothing it cannot", () => {
    expect(cardRefundObligationOfRecoveryKey(row("booking_cancel_refund_recovery_b"))).toEqual({ kind: "door", ref: { scope: "cancellation", id: "b" } });
    expect(cardRefundObligationOfRecoveryKey(row("capacity_claim_failed_refund_recovery_b_pi_race"))).toEqual({ kind: "door", ref: { scope: "capture-return", id: "pi_race" } });
    expect(cardRefundObligationOfRecoveryKey(row("duplicate_capture_b_pi_dup"))).toEqual({ kind: "door", ref: { scope: "capture-return", id: "pi_dup" } });
    expect(cardRefundObligationOfRecoveryKey(row("late_capture_approval_refund_recovery_pi_late"))).toEqual({ kind: "door", ref: { scope: "capture-return", id: "pi_late" } });
    expect(cardRefundObligationOfRecoveryKey(row("refund_request_refund_req"))).toEqual({ kind: "door", ref: { scope: "refund-request", id: "req" } });
    expect(cardRefundObligationOfRecoveryKey(row("payment_recovery_modification_refund_mod"))).toEqual({ kind: "door", ref: { scope: "modification", id: "mod" } });
    expect(cardRefundObligationOfRecoveryKey(row("edit_financial_review_refund_recovery_task"))).toEqual({ kind: "door", ref: { scope: "review", id: "task" } });
    expect(cardRefundObligationOfRecoveryKey(row("payment_recovery_refund_tx_pi", "REFUND_SUPERSEDED_PAYMENT"))).toEqual({ kind: "door", ref: { scope: "capture-return", id: "pi", ensureFaceCents: 700 } });
    expect(cardRefundObligationOfRecoveryKey(row("card_refund_failed_later_re_1"))).toEqual({ kind: "failed-later", stripeRefundId: "re_1" });
    expect(cardRefundObligationOfRecoveryKey(row("card_refund_still_owed_record"))).toEqual({ kind: "still-owed", source: { kind: "part-close", recordId: "record" } });
    // M6b (#4518): an organiser child's own debt, whose row's booking is the child; its edit, its cancellation or its appeal.
    expect(cardRefundObligationOfRecoveryKey(row(buildOrganiserChildModificationRefundKey("mod")))).toEqual({ kind: "door", ref: { scope: "modification", id: "mod" } });
    expect(cardRefundObligationOfRecoveryKey(row(buildOrganiserChildCancellationRefundKey("settlement", "b")))).toEqual({ kind: "door", ref: { scope: "cancellation", id: "b" } });
    expect(cardRefundObligationOfRecoveryKey(row(buildOrganiserChildAppealRefundKey("req")))).toEqual({ kind: "door", ref: { scope: "refund-request", id: "req" } });
    for (const key of ["organiser_child_refund_other_x", "group_settlement_refund_recovery_s", "payment_recovery_cancel_tx_pi", "something_else"]) {
      expect(cardRefundObligationOfRecoveryKey(row(key))).toBeNull();
    }
    expect(cardRefundObligationOfRecoveryKey(row("booking_cancel_refund_recovery_b", "CANCEL_PAYMENT_INTENT"))).toBeNull();
    expect(refundDoorOfObligationKey(`${R05("review", "t")}|after|j1|for|MEMBER|m`)).toEqual({ scope: "review", id: "t" });
    expect(refundDoorOfObligationKey("booking-charge:b")).toBeNull();
  });

  it("resolves a failed refund's row to the debt its R12 paid, and a still-owed row through its close's own row", async () => {
    const t = await cancelled();
    await t.reserve(t.row, { scope: "cancellation", id: t.id }, t.key, 8_000);
    await t.refund(t.row, "re_paid", 8_000, "succeeded", t.key);
    await t.refund(t.row, "re_unapplied", 100);
    expect(await resolveCardRefundObligation(t.db.tx, row("card_refund_failed_later_re_paid"))).toEqual({ scope: "cancellation", id: t.id });
    expect(await resolveCardRefundObligation(t.db.tx, row("card_refund_failed_later_re_unapplied"))).toBeNull();
    const hand = { kind: "CANCELLED_BOOKING_HAND_BACK", status: "COMPLETED" };
    t.db.seed("paymentRecoveryOperation", { id: "op-cancel", type: "REFUND_BOOKING_MODIFICATION", idempotencyKey: `booking_cancel_refund_recovery_${t.id}`, bookingId: t.id, paymentIntentId: "pi", amountCents: 8_000 });
    t.db.seed("manualRefundTask", { id: "record-1", occurrenceKey: "card-refund-paid-another-way:op-cancel:no-xero-note", ...hand });
    expect(await resolveCardRefundObligation(t.db.tx, row("card_refund_still_owed_record-1"))).toEqual({ scope: "cancellation", id: t.id });
    // A rest of a rest is followed back to the row it was first owed on.
    t.db.seed("paymentRecoveryOperation", { id: "op-rest", type: "REFUND_BOOKING_MODIFICATION", idempotencyKey: "card_refund_still_owed_record-1", bookingId: t.id, paymentIntentId: "pi", amountCents: 3_000 });
    t.db.seed("manualRefundTask", { id: "record-2", occurrenceKey: "card-refund-paid-another-way:op-rest", ...hand });
    expect(await resolveCardRefundObligation(t.db.tx, row("card_refund_still_owed_record-2"))).toEqual({ scope: "cancellation", id: t.id });
    expect(await resolveCardRefundObligation(t.db.tx, row("card_refund_still_owed_missing"))).toBeNull();
    // A record of another kind is no close, so it names nothing.
    t.db.seed("manualRefundTask", { id: "record-3", occurrenceKey: "card-refund-paid-another-way:op-cancel", kind: "EDIT_FINANCIAL_REVIEW", status: "COMPLETED" });
    expect(await resolveCardRefundObligation(t.db.tx, row("card_refund_still_owed_record-3"))).toBeNull();
  });

  it("MUTATION: a hand-made refund nobody answered for has no debt, but its row's slice names the card refund a bank close left short of it (ALP-1286)", async () => {
    const t = await cancelled();
    await t.refund(t.row, "re_hand", 5_000);
    const paymentId = `${t.id}-payment`;
    const seed = (id: string, idempotencyKey: string, allocationPlan: object[]) => t.db.seed("paymentRecoveryOperation", { id, type: "REFUND_BOOKING_MODIFICATION", idempotencyKey, bookingId: t.id, paymentId, paymentIntentId: "pi", amountCents: 5_000, succeededAt: null, allocationPlan })[0]!;
    const part = { paymentTransactionId: t.row.id, amountCents: 5_000 };
    seed("op-cancel", `booking_cancel_refund_recovery_${t.id}`, [{ ...part, countedAtClose: "re_hand" }]);
    const raised = seed("op-raised", "card_refund_failed_later_re_hand", [{ ...part, madeByOperationId: "op-cancel" }, { ...part, madeByOperationId: null }]);
    expect(await resolveCardRefundObligation(t.db.tx, raised as never)).toBeNull();
    expect(await resolveCardRefundSliceObligations(t.db.tx, raised as never)).toEqual([{ scope: "cancellation", id: t.id }, null]);
    expect(await resolveCardRefundSliceObligations(t.db.tx, { ...raised, allocationPlan: null } as never)).toEqual([null]);
  });

  it("MUTATION (review L4): a failed refund's row resolves through the answer that applied an unapplied R12", async () => {
    const t = await cancelled();
    await t.refund(t.row, "re_answered", 8_000); // unapplied first
    await t.reserve(t.row, { scope: "cancellation", id: t.id }, t.key, 8_000);
    await t.refund(t.row, "re_answered", 8_000, "succeeded", t.key); // answered later
    expect(await resolveCardRefundObligation(t.db.tx, row("card_refund_failed_later_re_answered"))).toEqual({ scope: "cancellation", id: t.id });
  });
});

/** A cancelled booking's debt, carried to B by a merge and then withdrawn whole on A alone, as before #5438: A at -8000, B at +8000. */
async function withdrawnAfterMerge(input: Parameters<typeof setup>[0] = {}) {
  const t = await cancelled(input);
  t.db.rows("booking", { id: t.id })[0]!.memberId = B;
  await refundFamilyTip(t.db.tx, context, { bookingId: t.id, lodgeId: LODGE }, t.root, { kind: "MEMBER", memberId: B });
  await reverseMemberMoneyJournal(t.db.tx, context, { reversesJournalId: t.journalOf(t.root)!.id as string, origin: "OFFICER", source: { kind: "BOOKING", id: t.id, version: "legacy" }, reason: "legacy withdrawal" });
  return t;
}

describe("#5668: the nightly booking money check reads the owner's report's unbalanced refund families", () => {
  it("MUTATION: a debt at minus 8000 on one member and plus 8000 on the other, which the booking's total cannot show, is found with the report's own fields", async () => {
    const t = await withdrawnAfterMerge();
    const facts = (await readBookingHandBackJournal(t.db.tx, [t.id])).get(t.id)!;
    expect([facts.openRefundPayableCents, facts.hasUnsettledRefundDebt]).toEqual([0, true]);
    const report = await t.census();
    expect(report).toEqual([expect.objectContaining({ kind: "REFUND_PAYABLE_UNBALANCED", identity: t.root, cents: 8_000, repairable: true })]);
    expect((await nightly(t.db, [t.id])).get(t.id)).toEqual(report);
    // The owner's repair closes it, and the next night reads nothing more of it.
    expect(await repairBookingRefundFamilies(t.db.tx, context, t.id)).toHaveLength(1);
    expect((await nightly(t.db, [t.id])).size).toBe(0);
  });

  it("one the repair cannot close is found too, marked not repairable: a withdrawn family that does not sum to 0, and a live debt below 0", async () => {
    const t = await withdrawnAfterMerge();
    const credit = t.db.rows("memberMoneyLine", { account: "REFUND_PAYABLE", side: "CREDIT" })[0]!;
    t.db.seed("memberMoneyLine", { ...credit, id: "stray-credit", amountCents: 1_000 });
    const live = await cancelled({ db: t.db, id: "live" });
    const own = t.db.rows("memberMoneyLine", { account: "REFUND_PAYABLE", bookingId: "live" })[0]!;
    t.db.seed("memberMoneyLine", { ...own, id: "stray-debit", side: "DEBIT", amountCents: 9_000 });
    const found = await nightly(t.db, [t.id, live.id]);
    expect([...found.values()].flat().map((f) => [f.bookingId, f.repairable])).toEqual([[t.id, false], ["live", false]]);
    expect([found.get(t.id), found.get("live")]).toEqual([await t.census(), await live.census()]);
  });

  it("a balanced debt is not found: one still owed, and one refunded in full, which is not even read", async () => {
    const owed = await cancelled();
    expect((await nightly(owed.db, [owed.id])).get(owed.id)).toEqual([]);
    const paid = await cancelled({ db: owed.db, id: "paid" });
    await paid.reserve(paid.row, { scope: "cancellation", id: paid.id }, paid.key, 8_000);
    await paid.refund(paid.row, "re_paid", 8_000, "succeeded", paid.key);
    expect((await readBookingHandBackJournal(paid.db.tx, [paid.id])).get(paid.id)!.hasUnsettledRefundDebt).toBe(false);
  });

  it("one family with lines on two bookings is listed on each, by the one root key the alert is held under", async () => {
    const t = await withdrawnAfterMerge();
    const other = await setup({ db: t.db, id: "other" });
    // Part of each member's share sits on the other booking, so both bookings hold an unsettled part of the one family.
    for (const line of t.db.rows("memberMoneyLine", { account: "REFUND_PAYABLE", bookingId: t.id })) {
      t.db.seed("memberMoneyLine", { ...line, id: `${line.id}-other`, bookingId: other.id, amountCents: 500 });
    }
    const found = await nightly(t.db, [t.id, other.id]);
    expect(found.get(t.id)).toEqual(await t.census());
    expect(found.get(other.id)).toEqual(await other.census());
    expect([...found].map(([id, own]) => [id, own.map((f) => f.identity)])).toEqual([[t.id, [t.root]], [other.id, [t.root]]]);
  });

  it("each booking is judged on its own debts, whatever else is on the page, as the report and the repair judge it", async () => {
    const t = await withdrawnAfterMerge();
    const other = await setup({ db: t.db, id: "other" });
    // The successor's lines sit on the other booking alone: neither booking's repair can see the whole family.
    for (const line of t.db.rows("memberMoneyLine", { account: "REFUND_PAYABLE", memberId: B })) line.bookingId = other.id;
    const found = await nightly(t.db, [t.id, other.id]);
    expect([found.get(t.id), found.get(other.id)]).toEqual([await t.census(), await other.census()]);
    expect([...found.values()].flat().map((f) => f.repairable)).toEqual([false]);
    expect(await repairBookingRefundFamilies(t.db.tx, context, t.id)).toEqual([]);
  });

  it("MUTATION: makes the same four reads for one unbalanced booking as for eight, and none for a page with every debt settled", async () => {
    const db = new MemberMoneyMemoryDb();
    const ids: string[] = [];
    for (let n = 0; n < 8; n++) ids.push((await withdrawnAfterMerge({ db, id: `b${n}` })).id);
    const reads: string[] = [];
    const counting = (model: "memberMoneyObligation" | "memberMoneyLine" | "memberMoneyJournal") =>
      ({ findMany: (args: never) => { reads.push(model); return (db.tx[model].findMany as (args: never) => Promise<unknown>)(args); } });
    const tx = { memberMoneyObligation: counting("memberMoneyObligation"), memberMoneyLine: counting("memberMoneyLine"), memberMoneyJournal: counting("memberMoneyJournal") } as unknown as typeof db.tx;
    const count = async (bookingIds: string[]) => { reads.length = 0; const found = await readUnbalancedRefundFindings(tx, bookingIds); return [found.size, reads.length]; };
    expect(await count(["b0"])).toEqual([1, 4]);
    expect(await count(ids)).toEqual([8, 4]);
    expect(await count([])).toEqual([0, 0]);
  });
});

describe("the refund census and the rollback rules", () => {
  it("#5438: lists a family withdrawn whole after a merge that does not net 0, with each member's net, and the repair closes it on the survivor once", async () => {
    const t = await cancelled();
    // The owner merged A into B, then D4 carried the debt on to B; the R05 then reversed with no close, as before #5438.
    t.db.rows("booking", { id: t.id })[0]!.memberId = B;
    await refundFamilyTip(t.db.tx, context, { bookingId: t.id, lodgeId: LODGE }, t.root, { kind: "MEMBER", memberId: B });
    const r05 = t.journalOf(t.root)!;
    await reverseMemberMoneyJournal(t.db.tx, context, { reversesJournalId: r05.id as string, origin: "OFFICER", source: { kind: "BOOKING", id: t.id, version: "legacy" }, reason: "legacy withdrawal" });
    const successor = `${t.root}|for|MEMBER|${B}`;
    expect(await t.census()).toEqual([{ bookingId: t.id, identity: t.root, kind: "REFUND_PAYABLE_UNBALANCED", cents: 8_000, repairable: true,
      nets: [{ obligationKey: t.root, memberId: A, cents: -8_000 }, { obligationKey: successor, memberId: B, cents: 8_000 }] }]);
    t.db.globalLockHeld = false;
    expect(await repairBookingRefundFamilies(t.db.tx, INACTIVE, t.id)).toEqual([]);
    expect(t.db.globalLockHeld).toBe(false);
    const close = keys.refundSuccessorClose(keys.reversal(r05.id as string), successor);
    expect(await repairBookingRefundFamilies(t.db.tx, context, t.id)).toEqual([{ rootKey: t.root, eventKey: close,
      legs: [{ obligationKey: successor, memberId: B, side: "DEBIT", cents: 8_000 }, { obligationKey: t.root, memberId: A, side: "CREDIT", cents: 8_000 }] }]);
    expect(t.event(close)).not.toBeNull();
    expect(await t.census()).toEqual([]);
    expect(await repairBookingRefundFamilies(t.db.tx, context, t.id)).toEqual([]);
    expect(t.db.rows("memberMoneyEvent").filter((e) => String(e.eventKey).startsWith("refund-successor-close|"))).toHaveLength(1);
  });

  it("MUTATION (#5438): planRefundFamilyClose, the one rule the close posts by and the census reports: nothing, refused, or a close", () => {
    const o = (id: string, key: string, memberId: string) => ({ id, key, memberId }) as ApplicationObligation;
    const [root, b, c] = [o("o-a", "r05", A), o("o-b", "r05|for|MEMBER|b", B), o("o-c", "r05|for|MEMBER|b|for|MEMBER|c", "member-c")];
    const nets = (a: number, bb: number, cc: number) => new Map([["o-a", a], ["o-b", bb], ["o-c", cc]]);
    // No successor owing anything: a family with no successor, or one closed already (a replay).
    expect(planRefundFamilyClose("r05", [root], nets(0, 0, 0))).toEqual({ kind: "nothing" });
    expect(planRefundFamilyClose("r05", [root, b, c], nets(0, 0, 0))).toEqual({ kind: "nothing" });
    // A middle member left owing: one close debits B and C and credits A their total.
    expect(planRefundFamilyClose("r05", [c, root, b], nets(-3_000, 1_000, 2_000))).toEqual({ kind: "close", legs: [
      { obligation: b, side: "DEBIT", cents: 1_000 }, { obligation: c, side: "DEBIT", cents: 2_000 }, { obligation: root, side: "CREDIT", cents: 3_000 }] });
    // A successor owing less than nothing is refused by name, before the sum is looked at.
    expect(planRefundFamilyClose("r05", [root, b, c], nets(-1_000, -500, 1_500))).toEqual({ kind: "refused",
      problem: "refund family r05 has r05|for|MEMBER|b at -500 below 0, so it cannot close on the survivor" });
    // A family that does not sum to 0 cannot close to 0 on every member.
    expect(planRefundFamilyClose("r05", [root, b, c], nets(-3_000, 1_000, 1_000))).toEqual({ kind: "refused",
      problem: "refund family r05 nets -1000 across its members, so no close brings every member to 0" });
  });

  it("MUTATION (#5438): a family that does not sum to 0 is listed as not repairable, and a close of it refuses, so its caller rolls back", async () => {
    const t = await cancelled();
    t.db.rows("booking", { id: t.id })[0]!.memberId = B;
    await refundFamilyTip(t.db.tx, context, { bookingId: t.id, lodgeId: LODGE }, t.root, { kind: "MEMBER", memberId: B });
    const r05 = t.journalOf(t.root)!;
    await reverseMemberMoneyJournal(t.db.tx, context, { reversesJournalId: r05.id as string, origin: "OFFICER", source: { kind: "BOOKING", id: t.id, version: "legacy" }, reason: "legacy withdrawal" });
    const debt = t.db.rows("memberMoneyLine", { account: "REFUND_PAYABLE", side: "CREDIT" })[0]!;
    t.db.seed("memberMoneyLine", { ...debt, id: "stray-credit", amountCents: 1_000 });
    expect((await t.census()).map((f) => [f.identity, f.repairable])).toEqual([[t.root, false]]);
    expect(await repairBookingRefundFamilies(t.db.tx, context, t.id)).toEqual([]);
    // The close, reached directly: its plan refuses (the root would be left at +1000), and nothing posts.
    await t.db.tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    const refused = closeWithdrawnRefundFamily(t.db.tx, context, { bookingId: t.id, lodgeId: LODGE }, t.root, keys.reversal(r05.id as string),
      { origin: "OFFICER", reason: "repair" });
    await expect(refused).rejects.toBeInstanceOf(MemberMoneyPlanError);
    await expect(refused).rejects.toThrow(`refund family ${t.root} nets 1000 across its members, so no close brings every member to 0`);
    expect(t.db.rows("memberMoneyEvent").filter((e) => String(e.eventKey).startsWith("refund-successor-close|"))).toHaveLength(0);
  });

  it("#5438: a live family owing less than nothing is listed, not repairable, and never repaired", async () => {
    const t = await cancelled();
    const debt = t.db.rows("memberMoneyLine", { account: "REFUND_PAYABLE" })[0]!;
    t.db.seed("memberMoneyLine", { ...debt, id: "stray-debit", side: "DEBIT", amountCents: 9_000 });
    expect(await t.census()).toEqual([{ bookingId: t.id, identity: t.root, kind: "REFUND_PAYABLE_UNBALANCED", cents: 1_000, repairable: false,
      nets: [{ obligationKey: t.root, memberId: A, cents: -1_000 }] }]);
    expect(await repairBookingRefundFamilies(t.db.tx, context, t.id)).toEqual([]);
  });

  describe("ALP-1367: succeeded refund cents differ from R12", () => {
    const drift = (id: string, identity: string, rowCents: number, journalCents: number) =>
      ({ bookingId: id, identity, kind: "CARD_REFUND_AMOUNT_DRIFT", cents: rowCents - journalCents, rowCents, journalCents });
    /** The refund row refreshed from Stripe's later copy; its posted R12 never changes. */
    const refresh = (t: Awaited<ReturnType<typeof cancelled>>, id: string, change: { amountCents?: number; status?: string }) =>
      Object.assign(t.db.rows("paymentRefund", { stripeRefundId: id })[0]!, change);

    it.each([[8_001, 1], [7_999, -1]])("MUTATION: an applied refund at %i is listed as %i, and nothing is written", async (amountCents, cents) => {
      const t = await cancelled();
      await t.reserve(t.row, { scope: "cancellation", id: t.id }, t.key, 8_000);
      await t.refund(t.row, "re_1", 8_000, "succeeded", t.key);
      expect(await t.census()).toEqual([]);
      refresh(t, "re_1", { amountCents });
      const writes = t.db.writes.length;
      expect(await t.census()).toEqual([drift(t.id, "re_1", amountCents, 8_000)]);
      expect((await t.census())[0]!.cents).toBe(cents);
      expect(t.db.writes.length).toBe(writes);
    });

    it("lists one beside the finding that it is applied to no debt, and one whose R12 has since been reversed", async () => {
      const t = await cancelled();
      await t.refund(t.row, "re_1", 8_000);
      refresh(t, "re_1", { amountCents: 8_001 });
      expect(await t.census()).toEqual([drift(t.id, "re_1", 8_001, 8_000), { bookingId: t.id, identity: "re_1", kind: "UNAPPLIED_CARD_REFUND", cents: 8_001 }]);
      const r12 = t.journalOf(keys.refund("re_1"))!.id as string;
      await reverseMemberMoneyJournal(t.db.tx, context, { origin: "STRIPE", reversesJournalId: r12, source: { kind: "REFUND", id: "re_1", version: keys.reversal(r12) }, reason: "R13" });
      expect(await t.census()).toEqual([drift(t.id, "re_1", 8_001, 8_000)]);
    });

    it("CONTROL: says nothing of cents for a refund not succeeded, or with no R12", async () => {
      const t = await cancelled();
      await t.refund(t.row, "re_1", 8_000);
      for (const status of ["pending", "failed", "canceled"]) {
        refresh(t, "re_1", { amountCents: 8_001, status });
        expect((await t.census()).map((f) => f.kind)).not.toContain("CARD_REFUND_AMOUNT_DRIFT");
      }
      t.db.seed("paymentRefund", { id: "re_unposted", paymentId: `${t.id}-payment`, paymentTransactionId: t.row.id, stripeRefundId: "re_unposted", stripePaymentIntentId: t.row.stripePaymentIntentId, amountCents: 500, status: "succeeded" });
      expect((await t.census()).filter((f) => f.identity === "re_unposted")).toEqual([{ bookingId: t.id, identity: "re_unposted", kind: "CARD_REFUND_WITHOUT_EVENT", cents: 500 }]);
    });

    it("MUTATION: reads only what left Stripe clearing, and lists two refunds whose differences cancel out", async () => {
      const t = await cancelled();
      await t.refund(t.row, "re_1", 5_000);
      await t.refund(t.row, "re_2", 3_000);
      const [clearing] = t.db.rows("memberMoneyLine", { journalId: t.journalOf(keys.refund("re_1"))!.id, account: "STRIPE_CLEARING" });
      t.db.seed("memberMoneyLine", { ...clearing, id: "other-account", account: "BANK", amountCents: 1 }, { ...clearing, id: "other-side", side: "DEBIT", amountCents: 1 });
      expect((await t.census()).map((f) => f.kind)).not.toContain("CARD_REFUND_AMOUNT_DRIFT");
      refresh(t, "re_1", { amountCents: 5_001 });
      refresh(t, "re_2", { amountCents: 2_999 });
      expect((await t.census()).filter((f) => f.kind === "CARD_REFUND_AMOUNT_DRIFT")).toEqual([drift(t.id, "re_1", 5_001, 5_000), drift(t.id, "re_2", 2_999, 3_000)]);
    });
  });

  it("lists a stranded reservation, answers one a recovery row marks made, and releases another only by the OPERATOR", async () => {
    const t = await cancelled();
    await t.reserve(t.row, { scope: "cancellation", id: t.id }, t.key, 8_000);
    await t.refund(t.row, "re_stranded", 8_000); // recorded without the journal's key
    expect((await t.census()).map((f) => f.kind).sort()).toEqual(["STRANDED_RESERVATION", "UNAPPLIED_CARD_REFUND"]);
    t.db.seed("paymentRecoveryOperation", { id: "op", type: "REFUND_BOOKING_MODIFICATION", idempotencyKey: `booking_cancel_refund_recovery_${t.id}`, bookingId: t.id,
      paymentId: `${t.id}-payment`, paymentIntentId: t.row.stripePaymentIntentId, amountCents: 8_000, stripeKeyPrefix: null,
      allocationPlan: [{ paymentTransactionId: t.row.id, amountCents: 8_000, madeRefundId: "re_stranded" }] });
    expect((await t.census()).map((f) => f.kind).sort()).toEqual(["ANSWERABLE_RESERVATION", "UNAPPLIED_CARD_REFUND"]);
    expect(await reconcileMadeRefundReservations(t.db.tx, context, `${t.id}-payment`)).toBe(1);
    expect(await t.census()).toEqual([]);
    expect(await reconcileMadeRefundReservations(t.db.tx, INACTIVE, `${t.id}-payment`)).toBe(0);

    const u = await cancelled({ id: "other" });
    await u.reserve(u.row, { scope: "cancellation", id: u.id }, u.key, 8_000);
    expect(await releaseReservationByOperator(u.db.tx, context, { reservationId: u.reservation(u.key)!.id as string })).toMatchObject({ bookingId: u.id, attemptKey: u.key, amountCents: 8_000 });
    expect(u.release(u.key)).toMatchObject({ reason: "OPERATOR" });
    expect(u.family(u.root)).toMatchObject({ funded: 0, reserved: 0 });
    await expect(releaseReservationByOperator(u.db.tx, context, { reservationId: "missing" })).rejects.toBeInstanceOf(MemberMoneyPlanError);
    await expect(releaseReservationByOperator(u.db.tx, INACTIVE, { reservationId: "missing" })).rejects.toBeInstanceOf(MemberMoneyPlanError);
  });

  it("MUTATION (review M3): lists a close with no R14, and a kept rest with no close-out, from the close's own record", async () => {
    const t = await cancelled();
    t.db.seed("paymentRecoveryOperation", { id: "op", type: "REFUND_BOOKING_MODIFICATION", idempotencyKey: `booking_cancel_refund_recovery_${t.id}`, bookingId: t.id,
      paymentId: `${t.id}-payment`, paymentIntentId: t.row.stripePaymentIntentId, amountCents: 8_000 });
    t.db.seed("manualRefundTask", { id: "before", occurrenceKey: "card-refund-paid-another-way:op", kind: "CANCELLED_BOOKING_HAND_BACK", status: "COMPLETED", amountCents: 3_000, raisedAmountCents: 8_000 });
    expect(await t.census()).toEqual([{ bookingId: t.id, identity: "before", kind: "PAID_ANOTHER_WAY_WITHOUT_EVENT", cents: 3_000 }]);
    // R14 posts, but nothing closes out the 5000 its record says the club kept.
    await postPaidAnotherWayClose(t.db.tx, context, { bookingId: t.id, debts: [{ obligation: { scope: "cancellation", id: t.id }, amountCents: 3_000, restCents: 5_000 }], recordId: "before", amountCents: 3_000, restCents: 5_000,
      rest: "still-owed", attemptKeys: [], transactionIds: [t.row.id], closedAt: new Date(context.effectiveAt), actorMemberId: OFFICER });
    expect(await t.census()).toEqual([{ bookingId: t.id, identity: "before", kind: "KEPT_REST_WITHOUT_CLOSE_OUT", cents: 5_000 }]);
  });

  it("MUTATION (round-2 review E): a close whose R14 posted unapplied has no debt to close out, so it is not listed", async () => {
    const t = await cancelled();
    t.db.seed("paymentRecoveryOperation", { id: "op-old", type: "REFUND_BOOKING_MODIFICATION", idempotencyKey: "payment_recovery_modification_refund_old", bookingId: t.id,
      paymentId: `${t.id}-payment`, paymentIntentId: t.row.stripePaymentIntentId, amountCents: 4_000 });
    t.db.seed("manualRefundTask", { id: "old-close", occurrenceKey: "card-refund-paid-another-way:op-old", kind: "CANCELLED_BOOKING_HAND_BACK", status: "COMPLETED", amountCents: 1_000, raisedAmountCents: 4_000 });
    await postPaidAnotherWayClose(t.db.tx, context, { bookingId: t.id, debts: [{ obligation: { scope: "modification", id: "old" }, amountCents: 1_000, restCents: 3_000 }], recordId: "old-close", amountCents: 1_000, restCents: 3_000,
      rest: "club-keeps", attemptKeys: [], transactionIds: [t.row.id], closedAt: new Date(context.effectiveAt), actorMemberId: OFFICER });
    expect(t.event(keys.paidAnotherWay("old-close"))).not.toBeNull();
    expect(await t.census()).toEqual([]);
  });

  it("a counted refund with no R12 is listed until the next cash-writer run posts it", async () => {
    const t = await cancelled();
    t.db.seed("paymentRefund", { id: "r", paymentId: `${t.id}-payment`, paymentTransactionId: t.row.id, stripeRefundId: "re_missing", stripePaymentIntentId: t.row.stripePaymentIntentId,
      amountCents: 500, status: "succeeded", stripeCreatedAt: null, createdAt: new Date(context.effectiveAt), updatedAt: new Date(context.effectiveAt) });
    expect((await t.census()).map((f) => f.kind)).toEqual(["CARD_REFUND_WITHOUT_EVENT"]);
  });
});

describe("a kept late capture (review M5)", () => {
  it("MUTATION: the keep reverses the capture's refund debt an automatic refund posted, once nothing pays or holds it", async () => {
    const t = await setup();
    await t.capture(10_000);
    const late = await t.capture(3_000, false);
    const root = R05("capture-return", late.stripePaymentIntentId);
    const keep = () => closeKeptCaptureReturn(t.db.tx, context, { bookingId: t.id, paymentIntentId: late.stripePaymentIntentId, actorMemberId: OFFICER });
    expect(await keep()).toBe(false); // nothing posted yet
    await t.reserve(late, { scope: "capture-return", id: late.stripePaymentIntentId, ensureFaceCents: 3_000 }, "late_key", 3_000);
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never);
    expect(await keep()).toBe(false); // held by an open reservation
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
    await t.refund(late, "re_refused", 3_000, "failed", "late_key"); // Stripe refused it
    expect(await keep()).toBe(true);
    expect(t.reversed(root)).toBe(true);
    expect(await keep()).toBe(false);
    expect(await closeKeptCaptureReturn(t.db.tx, INACTIVE, { bookingId: t.id, paymentIntentId: late.stripePaymentIntentId, actorMemberId: OFFICER })).toBe(false);
    expect(t.caps()).toEqual([]);
  });
});

describe("a refund debt reversed after its owner merged away (#5191)", () => {
  const C = "member-c";
  type T = Awaited<ReturnType<typeof setup>>;
  /** The member merge's order: the owner move, then the D4 transfer of the merged-away member's balances. */
  const merge = async (t: T, from: string, to: string) => {
    t.db.rows("booking", { id: t.id })[0]!.memberId = to;
    await postMemberMergeTransfer(t.db.tx, context, { fromMemberId: from, toMemberId: to, actorMemberId: OFFICER });
  };
  const receivable = (t: T, memberId: string) => t.db.rows("memberMoneyLine", { bookingId: t.id, account: "MEMBER_RECEIVABLE", debtorKind: "MEMBER", memberId })
    .reduce((sum, l) => sum + (l.side === "DEBIT" ? 1 : -1) * Number(l.amountCents), 0);
  const residues = (t: T) => t.db.rows("memberMoneyEvent").filter((e) => String(e.eventKey).startsWith("merge-residue:")).length;
  const mergedDebtorFindings = async (t: T) => (await readBookingReceiptCensus(t.db.tx, `${t.id}-payment`)).filter((f) => f.kind === "MERGED_DEBTOR_BALANCE");
  /** The owner's balance after the reversal is what it would be with no merge: the booking's own, now on the survivor. */
  const expectFollowed = async (t: T, gone: readonly string[], survivor: string, cents: number) => {
    for (const memberId of gone) expect(receivable(t, memberId)).toBe(0);
    expect(receivable(t, survivor)).toBe(cents);
    expect(await mergedDebtorFindings(t)).toEqual([]);
    expect(t.caps()).toEqual([]);
  };

  /** A card refund shortfall's part to check (no concession): Dr AR, Cr RP on the owner. */
  const checkPart = (t: T) => postHandBackObligation(t.db.tx, context, { bookingId: t.id, taskId: "check-task", amountCents: 700, origin: "APP", debtorRead: "booking-row" });
  /** Its dismissal, as `recordHandBackDismissal` asks: nothing paid, so the whole R05 is reversed. */
  const dismiss = (t: T) => withdrawRefundObligation(t.db.tx, context, { bookingId: t.id, scope: "hand-back", id: "check-task", reason: "dismissed",
    senderKeyPrefix: "hand-back-dismiss:check-task", part: { eventKey: keys.handBackRestWithdrawn("check-task"), amountCents: "open", debtorRead: "booking-row" } });

  it("a kept late capture: the capture-return debt's reversal follows the merge to the survivor", async () => {
    const t = await setup();
    await t.capture(10_000);
    const late = await t.capture(3_000, false);
    await t.reserve(late, { scope: "capture-return", id: late.stripePaymentIntentId, ensureFaceCents: 3_000 }, "late_key", 3_000);
    await t.refund(late, "re_refused", 3_000, "failed", "late_key");
    const before = receivable(t, A);
    await merge(t, A, B);
    expect(await closeKeptCaptureReturn(t.db.tx, context, { bookingId: t.id, paymentIntentId: late.stripePaymentIntentId, actorMemberId: OFFICER })).toBe(true);
    await expectFollowed(t, [A], B, before - 3_000);
    expect(residues(t)).toBe(1);
  });

  it("a dismissed part to check: the hand-back debt's reversal follows the merge to the survivor", async () => {
    const t = await cancelled();
    await checkPart(t);
    const before = receivable(t, A);
    await merge(t, A, B);
    expect(await dismiss(t)).toBe(true);
    expect(t.reversed(R05("hand-back", "check-task"))).toBe(true);
    await expectFollowed(t, [A], B, before - 700);
    expect(residues(t)).toBe(1);
  });

  it("a debt posted on the merged-away member after the merge's snapshot moves with its reversal, so neither stays behind", async () => {
    const t = await cancelled();
    const before = receivable(t, A);
    // The snapshot, then the debt from a stale owner read (a reservation reads it unlocked), then the owner move.
    await postMemberMergeTransfer(t.db.tx, context, { fromMemberId: A, toMemberId: B, actorMemberId: OFFICER });
    await checkPart(t);
    t.db.rows("booking", { id: t.id })[0]!.memberId = B;
    expect(receivable(t, A)).toBe(700);
    expect(await dismiss(t)).toBe(true);
    await expectFollowed(t, [A], B, before);
    expect(residues(t)).toBe(2);
    expect(await dismiss(t)).toBe(false);
    expect(residues(t)).toBe(2);
  });

  it("two hops: one residue move per merge, ending on the last survivor; a replay moves nothing again", async () => {
    const t = await cancelled();
    await checkPart(t);
    const before = receivable(t, A);
    await merge(t, A, B);
    await merge(t, B, C);
    expect(await dismiss(t)).toBe(true);
    await expectFollowed(t, [A, B], C, before - 700);
    expect(residues(t)).toBe(2);
    expect(await dismiss(t)).toBe(false);
    expect(residues(t)).toBe(2);
  });

  it("a reduced, dismissed part to check restored after a late win: the withdrawal's reversal follows the merge too (#5197)", async () => {
    const t = await cancelled();
    await checkPart(t);
    const before = receivable(t, A);
    expect(await withdrawRefundObligation(t.db.tx, context, { bookingId: t.id, scope: "hand-back", id: "check-task", reason: "reduced",
      senderKeyPrefix: "hand-back-reduce:check-task", part: { eventKey: keys.handBackReduced("check-task", ["dp_a"]), amountCents: 300, debtorRead: "booking-row" } })).toBe(true);
    expect(await dismiss(t)).toBe(true);
    await merge(t, A, B);
    const restore = () => restoreHandBackObligation(t.db.tx, context, { bookingId: t.id, taskId: "check-task", amountCents: 400, origin: "STRIPE",
      actorMemberId: null, reason: "late win" });
    expect(await restore()).toBe("rest-restored");
    await expectFollowed(t, [A], B, before - 300);
    expect(residues(t)).toBe(1);
  });

  it("moves nothing without a merge, or when the merge came after the reversal and its snapshot netted it", async () => {
    const plain = await cancelled();
    await checkPart(plain);
    expect(await dismiss(plain)).toBe(true);
    expect(residues(plain)).toBe(0);

    const t = await cancelled();
    await checkPart(t);
    const before = receivable(t, A);
    expect(await dismiss(t)).toBe(true);
    await merge(t, A, B);
    await expectFollowed(t, [A], B, before - 700);
    expect(residues(t)).toBe(0);
  });
});

describe("the refund caps' codes (review L6)", () => {
  it("names a cap by its code, bare or with what broke it, and nothing else", () => {
    expect(isMemberMoneyCapProblem(MEMBER_MONEY_CAP_PROBLEMS.C3)).toBe(true);
    expect(isMemberMoneyCapProblem(`${MEMBER_MONEY_CAP_PROBLEMS.C1}: applications exceed their source line`)).toBe(true);
    expect(isMemberMoneyCapProblem("C2: collect exceeds the booking's live charge")).toBe(false);
    expect(isMemberMoneyCapProblem("C1")).toBe(false);
    expect(isMemberMoneyCapProblem("C4_capture_cap_extra")).toBe(false);
  });
});

describe("the one test for a refused reservation", () => {
  it("knows the refusal bare or as a sender's PartialRefundError cause, and nothing else", () => {
    const refusal = new MemberMoneyReservationRefused(["C4_capture_cap: x"]);
    expect(isCardRefundReservationRefusal(refusal)).toBe(true);
    expect(isCardRefundReservationRefusal(new PartialRefundError({ completedRefundCents: 0, refunds: [], cause: refusal, format: CLUB_FORMAT_TEST }))).toBe(true);
    expect(isCardRefundReservationRefusal(new PartialRefundError({ completedRefundCents: 0, refunds: [], cause: new Error("network"), format: CLUB_FORMAT_TEST }))).toBe(false);
    expect(isCardRefundReservationRefusal(new MemberMoneyPlanError(["C1"]))).toBe(false);
  });
});
