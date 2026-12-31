/**
 * Unit witnesses for M4d's hand-back engine (#4516): R05 for a hand-back task, R14 when it is marked paid (applied to
 * its R05, unapplied without one, the excess on the receivable), the late-capture keep and its reversal, and (#5355)
 * a declined hand-back's close-out and its reversal. The real plan
 * builder, store and engine run against the in-memory journal (`support/member-money-memory-db.ts`);
 * `member-money-hand-backs.realdb.test.ts` proves the completion door, and its refused dismissal, against PostgreSQL.
 */
import { describe, expect, it, vi } from "vitest";
import logger from "@/lib/logger";
import { memberMoneyEventKeys as keys, postMemberMoneyEvent, readHandBacksPaidInCash, type MemberMoneyDebtor } from "@/lib/member-money";
import { postBookingReceipts, postHandBackCloseOut, postHandBackObligation, postHandBackPayment, postKeptCapture, restoreHandBackObligation, reverseHandBackCloseOut, reverseKeptCapture, withdrawRefundObligation } from "@/lib/member-money/doors";
import { memberMoneyApplicationTotals, memberMoneyConservationProblems } from "@/lib/member-money/internal/application-state";
import { MemberMoneyMemoryDb } from "./support/member-money-memory-db";
import { memberMoneyTestContext, MEMBER_MONEY_TEST_TAX_ANCHOR } from "./support/member-money-fixtures";
import { FROZEN_TEST_CLOCK_BASE_ISO } from "./helpers/clock";
import { CLUB_TAX_SETTINGS_DEFAULTS } from "@/lib/club-tax-settings";
import { requireCalendarDate } from "@/lib/club-time";

const context = memberMoneyTestContext();
const INACTIVE = { inactive: "unusable-currency", detail: "test club's currency cannot be charged" } as const;
const LODGE = "lodge";
const A = "member-a";
const OFFICER = "officer";
const TASK = "task-1";

/** A paid booking: R01 10000 and one capture collected by its R06; `cancel` posts a synthetic R04 keeping `kept`. */
async function setup() {
  const db = new MemberMoneyMemoryDb();
  const id = "booking";
  const owner: MemberMoneyDebtor = { kind: "MEMBER", memberId: A };
  const at = { bookingId: id, lodgeId: LODGE };
  db.seed("booking", { id, lodgeId: LODGE, createdAt: new Date(FROZEN_TEST_CLOCK_BASE_ISO), memberId: A, organisationId: null });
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
  const raise = (amountCents: number) => postHandBackObligation(db.tx, context, { bookingId: id, taskId: TASK, amountCents, origin: "APP", debtorRead: "booking-row" });
  const pay = (cents: number, funding: readonly string[], account: "BANK" | "CASH" = "BANK", ctx: Parameters<typeof postHandBackPayment>[1] = context) =>
    postHandBackPayment(db.tx, ctx, { bookingId: id, taskId: TASK, cents, account, fundingTransactionIds: funding, actorMemberId: OFFICER, debtorRead: "booking-row" });
  const state = () => db.applicationState(id);
  const event = (eventKey: string) => db.rows("memberMoneyEvent", { eventKey })[0] ?? null;
  const journalOf = (eventKey: string) => { const e = event(eventKey); return e ? db.rows("memberMoneyJournal", { eventId: e.id })[0]! : null; };
  const linesOf = (eventKey: string) => db.rows("memberMoneyLine", { journalId: journalOf(eventKey)!.id }).map((l) => `${l.side} ${l.account} ${l.amountCents}`).sort();
  const applied = (eventKey: string) => db.rows("memberMoneyApplication", { journalId: journalOf(eventKey)!.id }).reduce((sum, a) => sum + Number(a.amountCents), 0);
  return { db, id, capture, cancel, raise, pay, state, event, journalOf, linesOf, applied,
    family: (root: string) => memberMoneyApplicationTotals(state()).families.get(root) ?? { funded: 0, paid: 0, reserved: 0 },
    caps: () => memberMoneyConservationProblems(state()) };
}

/** A paid booking cancelled keeping 2000, with its 8000 hand-back debt raised. */
async function owedBack() {
  const t = await setup();
  const row = await t.capture(10_000);
  await t.cancel(2_000);
  const root = await t.raise(8_000);
  return { ...t, row, root: root! };
}

describe("R05 for a hand-back task", () => {
  it("moves the task's exact amount to its own refund debt once, keyed by the task", async () => {
    const t = await owedBack();
    expect(t.root).toBe(keys.refundObligation("hand-back", TASK));
    expect(t.linesOf(t.root)).toEqual(["CREDIT REFUND_PAYABLE 8000", "DEBIT MEMBER_RECEIVABLE 8000"]);
    expect(await t.raise(8_000)).toBe(t.root); // a replay posts nothing new
    expect(t.db.rows("memberMoneyEvent").filter((e) => String(e.eventKey).startsWith("refund-obligation|"))).toHaveLength(1);
  });

  it("posts nothing for an inactive journal", async () => {
    const t = await setup();
    expect(await postHandBackObligation(t.db.tx, INACTIVE, { bookingId: t.id, taskId: TASK, amountCents: 1, origin: "APP", debtorRead: "plain" })).toBeNull();
  });
});

describe("R14 when a hand-back is marked paid", () => {
  it("pays its R05 by bank, funded from the receipt the allocation consumed, once", async () => {
    const t = await owedBack();
    expect(await t.pay(8_000, [t.row.id])).toBeGreaterThan(0);
    const r14 = keys.handBackPaid(TASK);
    expect(t.linesOf(r14)).toEqual(["CREDIT BANK 8000", "DEBIT REFUND_PAYABLE 8000"]);
    expect(t.applied(r14)).toBe(8_000);
    expect(t.family(t.root)).toMatchObject({ funded: 8_000, paid: 8_000 });
    expect(await t.pay(8_000, [t.row.id])).toBe(0); // a replay posts nothing
    expect(t.caps()).toEqual([]);
  });

  it("credits CASH when the money went back in cash", async () => {
    const t = await owedBack();
    await t.pay(8_000, [t.row.id], "CASH");
    expect(t.linesOf(keys.handBackPaid(TASK))).toEqual(["CREDIT CASH 8000", "DEBIT REFUND_PAYABLE 8000"]);
    // ALP-1230: what the officer comparing refunds with the bank is told.
    expect(await readHandBacksPaidInCash(t.db.tx, [TASK, "never-paid"])).toEqual(new Set([TASK]));
    const byBank = await owedBack();
    await byBank.pay(8_000, [byBank.row.id]);
    expect(await readHandBacksPaidInCash(byBank.db.tx, [TASK])).toEqual(new Set());
  });

  it("is never refused for the cap: what the debt no longer has open debits the owner's receivable", async () => {
    const t = await owedBack();
    await t.pay(9_000, [t.row.id]);
    expect(t.linesOf(keys.handBackPaid(TASK))).toEqual(["CREDIT BANK 9000", "DEBIT MEMBER_RECEIVABLE 1000", "DEBIT REFUND_PAYABLE 8000"]);
    expect(t.applied(keys.handBackPaid(TASK))).toBe(8_000);
    expect(t.caps()).toEqual([]);
  });

  it("MUTATION: with no R05 in the journal (a task raised before M4d) it posts unapplied, onto no debt", async () => {
    const t = await setup();
    const row = await t.capture(10_000);
    await t.cancel(2_000);
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never);
    expect(await t.pay(8_000, [row.id])).toBe(1);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
    expect(t.linesOf(keys.handBackPaid(TASK))).toEqual(["CREDIT BANK 8000", "DEBIT MEMBER_RECEIVABLE 8000"]);
    expect(t.applied(keys.handBackPaid(TASK))).toBe(0);
  });

  it("MUTATION: a receipt the allocation did not consume never funds it", async () => {
    const t = await owedBack();
    await t.pay(8_000, []);
    expect(t.family(t.root)).toMatchObject({ funded: 0 });
  });

  it("posts nothing for an inactive journal, a booking outside the population, or no money", async () => {
    const t = await owedBack();
    expect(await t.pay(8_000, [t.row.id], "BANK", INACTIVE)).toBe(0);
    expect(await t.pay(0, [t.row.id])).toBe(0);
    t.db.seed("booking", { id: "outside", lodgeId: LODGE, memberId: A });
    expect(await postHandBackPayment(t.db.tx, context, { bookingId: "outside", taskId: "t-out", cents: 1, account: "BANK", fundingTransactionIds: [], actorMemberId: OFFICER, debtorRead: "plain" })).toBe(0);
    expect(t.event(keys.handBackPaid(TASK))).toBeNull();
  });
});

describe("an approved appeal's bank part (#4516 review A)", () => {
  /** Signed balance (debit positive) of one account across the booking's lines. */
  const balance = (t: Awaited<ReturnType<typeof setup>>, account: string) => t.db.rows("memberMoneyLine", { bookingId: t.id, account })
    .reduce((sum, l) => sum + (l.side === "DEBIT" ? 1 : -1) * Number(l.amountCents), 0);
  const appeal = (t: Awaited<ReturnType<typeof setup>>, taskId: string, concession: boolean) =>
    postHandBackObligation(t.db.tx, context, { bookingId: t.id, taskId, amountCents: 10_000, origin: "OFFICER", actorMemberId: OFFICER, debtorRead: "booking-row", concessionCents: concession ? 10_000 : 0 });

  it("MUTATION: posts the concession against goodwill, so once paid the member owes nothing and refund payable is clear", async () => {
    const t = await setup();
    const row = await t.capture(10_000); // paid in full; the cancellation (not modelled) refunded nothing
    expect(balance(t, "MEMBER_RECEIVABLE")).toBe(0);
    const root = await appeal(t, "appeal-task", true);
    expect(t.linesOf(root!)).toEqual(["CREDIT MEMBER_RECEIVABLE 10000", "CREDIT REFUND_PAYABLE 10000", "DEBIT GOODWILL 10000", "DEBIT MEMBER_RECEIVABLE 10000"]);
    await postHandBackPayment(t.db.tx, context, { bookingId: t.id, taskId: "appeal-task", cents: 10_000, account: "BANK", fundingTransactionIds: [row.id], actorMemberId: OFFICER, debtorRead: "booking-row" });
    expect(balance(t, "MEMBER_RECEIVABLE")).toBe(0);
    expect(balance(t, "GOODWILL")).toBe(10_000);
    expect(balance(t, "REFUND_PAYABLE")).toBe(0);
    expect(t.linesOf(keys.handBackPaid("appeal-task"))).toEqual(["CREDIT BANK 10000", "DEBIT REFUND_PAYABLE 10000"]);
    expect(t.caps()).toEqual([]);
  });

  it("CONTROL: without the concession the member would be left owing the whole appeal", async () => {
    const t = await setup();
    const row = await t.capture(10_000);
    await appeal(t, "appeal-task", false);
    await postHandBackPayment(t.db.tx, context, { bookingId: t.id, taskId: "appeal-task", cents: 10_000, account: "BANK", fundingTransactionIds: [row.id], actorMemberId: OFFICER, debtorRead: "booking-row" });
    expect(balance(t, "MEMBER_RECEIVABLE")).toBe(10_000);
  });

  it("an appeal's hand-back withdrawn whole reverses the concession with its debt, and a later task posts it again once (before ALP-921 the appeal's release_claim withdrew it this way)", async () => {
    const t = await setup();
    await t.capture(10_000);
    await appeal(t, "appeal-task", true);
    t.db.globalLockHeld = true; // a hand-back withdrawal holds lock(1)
    expect(await withdrawRefundObligation(t.db.tx, context, { bookingId: t.id, scope: "hand-back", id: "appeal-task", reason: "withdrawn", senderKeyPrefix: "refund_request_refund_x" })).toBe(true);
    expect(balance(t, "GOODWILL")).toBe(0);
    expect(balance(t, "REFUND_PAYABLE")).toBe(0);
    expect(balance(t, "MEMBER_RECEIVABLE")).toBe(0);
    await appeal(t, "appeal-task-2", true); // the re-approval raises a new task
    expect(balance(t, "GOODWILL")).toBe(10_000);
    expect(balance(t, "REFUND_PAYABLE")).toBe(-10_000);
    expect(t.caps()).toEqual([]);
  });

  /** Raise, dismiss (withdraw whole), then put back on the queue: what the repost carries. */
  const reopened = async (concession: boolean) => {
    const t = await setup();
    await t.capture(10_000);
    await appeal(t, "appeal-task", concession);
    t.db.globalLockHeld = true;
    await withdrawRefundObligation(t.db.tx, context, { bookingId: t.id, scope: "hand-back", id: "appeal-task", reason: "dismissed", senderKeyPrefix: "hand-back-dismiss:appeal-task" });
    const restored = await restoreHandBackObligation(t.db.tx, context, { bookingId: t.id, taskId: "appeal-task", amountCents: 10_000,
      origin: "OFFICER", actorMemberId: OFFICER, reason: "Hand-back put back on the queue by an officer: the refund is owed again" });
    return { t, restored, repost: t.db.rows("memberMoneyEvent", { kind: "REFUND_OBLIGATION" }).map((e) => String(e.eventKey)).at(-1)! };
  };

  // #5480 (INV-SSOT): the repost copies the reversed R05's own legs, never a concession worked out again from the task.
  it("#5480: put back on the queue, an R05 that carried the concession posts again with it, so the member still owes nothing", async () => {
    const { t, restored, repost } = await reopened(true);
    expect(restored).toBe("reposted");
    // MUTATION: posting the repost without the reversed R05's goodwill legs leaves the member owing the whole appeal.
    expect(t.linesOf(repost)).toEqual(["CREDIT MEMBER_RECEIVABLE 10000", "CREDIT REFUND_PAYABLE 10000", "DEBIT GOODWILL 10000", "DEBIT MEMBER_RECEIVABLE 10000"]);
    expect(balance(t, "GOODWILL")).toBe(10_000);
    expect(balance(t, "REFUND_PAYABLE")).toBe(-10_000);
    expect(balance(t, "MEMBER_RECEIVABLE")).toBe(0);
    expect(t.caps()).toEqual([]);
  });

  it("MUTATION: put back twice, an R05 whose concession is only part of it posts exactly that part each time (ALP-1230: a hold an edit and a cancel both added to)", async () => {
    const t = await setup();
    await t.capture(10_000);
    await postHandBackObligation(t.db.tx, context, { bookingId: t.id, taskId: "mixed-task", amountCents: 10_000, origin: "OFFICER", actorMemberId: OFFICER, debtorRead: "booking-row", concessionCents: 6_000 });
    t.db.globalLockHeld = true;
    const newest = () => t.linesOf(t.db.rows("memberMoneyEvent", { kind: "REFUND_OBLIGATION" }).map((e) => String(e.eventKey)).at(-1)!);
    const first = newest();
    expect(first).toEqual(["CREDIT MEMBER_RECEIVABLE 6000", "CREDIT REFUND_PAYABLE 10000", "DEBIT GOODWILL 6000", "DEBIT MEMBER_RECEIVABLE 10000"]);
    for (const time of ["first", "second"]) {
      await withdrawRefundObligation(t.db.tx, context, { bookingId: t.id, scope: "hand-back", id: "mixed-task", reason: "dismissed", senderKeyPrefix: `hand-back-dismiss:mixed-task:${time}` });
      expect(balance(t, "GOODWILL")).toBe(0);
      expect(await restoreHandBackObligation(t.db.tx, context, { bookingId: t.id, taskId: "mixed-task", amountCents: 10_000, origin: "OFFICER", actorMemberId: OFFICER, reason: "put back" })).toBe("reposted");
      expect(newest()).toEqual(first);
      expect(balance(t, "GOODWILL")).toBe(6_000);
    }
  });

  it("#5480: an R05 raised without the concession posts again without it, whatever kind the task is", async () => {
    const { t, restored, repost } = await reopened(false);
    expect(restored).toBe("reposted");
    // MUTATION: always posting the concession (or deciding it from the appeal's occurrence key) adds goodwill legs here.
    expect(t.linesOf(repost)).toEqual(["CREDIT REFUND_PAYABLE 10000", "DEBIT MEMBER_RECEIVABLE 10000"]);
    expect(balance(t, "GOODWILL")).toBe(0);
    expect(t.caps()).toEqual([]);
  });
});

describe("a late capture the treasurer keeps", () => {
  const keep = (t: Awaited<ReturnType<typeof setup>>, pi: string, billedCents: number, ctx: Parameters<typeof postKeptCapture>[1] = context) =>
    postKeptCapture(t.db.tx, ctx, { bookingId: t.id, paymentIntentId: pi, amountCents: 3_000, actorMemberId: OFFICER, debtorRead: "booking-row", billedCents });

  it("records the part no invoice bills as a retained component, and reverses it exactly before a reopened approval", async () => {
    const t = await setup();
    await t.capture(10_000);
    const late = await t.capture(3_000, false);
    expect(await keep(t, late.stripePaymentIntentId, 0)).toBe(true);
    const kept = keys.keptCapture(late.stripePaymentIntentId);
    expect(t.linesOf(kept)).toEqual(expect.arrayContaining(["DEBIT MEMBER_RECEIVABLE 3000"]));
    expect(await keep(t, late.stripePaymentIntentId, 0)).toBe(false); // a replay posts nothing
    t.db.globalLockHeld = true; // the approval holds lock(1): a revenue reversal is refused without it
    expect(await reverseKeptCapture(t.db.tx, context, { bookingId: t.id, paymentIntentId: late.stripePaymentIntentId, actorMemberId: OFFICER })).toBe(true);
    expect(t.db.rows("memberMoneyJournal", { reversesJournalId: t.journalOf(kept)!.id })).toHaveLength(1);
    expect(t.caps()).toEqual([]);
  });

  it("splits the retained component under the treatment in force when the booking was made, not on the day it is kept (#4632)", async () => {
    // Registered at 15% until 2026-08-01, then not registered. The booking was
    // made on the frozen clock's day (2026-07-01) and its late capture is kept
    // on 2026-08-15: decision A keeps the booking's own treatment for its whole life.
    const changed = memberMoneyTestContext({
      effectiveAt: "2026-08-15T00:00:00.000Z",
      taxSchedule: [CLUB_TAX_SETTINGS_DEFAULTS,
        { gstRegistered: false, taxRateBasisPoints: 0, xeroTaxType: null, effectiveFrom: requireCalendarDate("2026-08-01"), returnFrequency: null, accountingBasis: null }],
    });
    const t = await setup();
    await t.capture(10_000);
    const late = await t.capture(3_000, false);
    expect(await keep(t, late.stripePaymentIntentId, 0, changed)).toBe(true);
    // round(3000 x 0.15 / 1.15) = 391 GST; 2609 net revenue.
    expect(t.linesOf(keys.keptCapture(late.stripePaymentIntentId)))
      .toEqual(expect.arrayContaining(["CREDIT BOOKING_REVENUE 2609", "CREDIT GST_PAYABLE 391"]));
  });

  it("collects against the booking, posting no revenue, where an invoice already bills it", async () => {
    const t = await setup();
    await t.capture(7_000);
    const late = await t.capture(3_000, false);
    expect(await keep(t, late.stripePaymentIntentId, 3_000)).toBe(true);
    const kept = keys.keptCapture(late.stripePaymentIntentId);
    expect(t.db.rows("memberMoneyLine", { journalId: t.journalOf(kept)!.id })).toEqual([]);
    expect(t.applied(kept)).toBe(3_000);
  });

  it("posts and reverses nothing for an inactive journal, or with no keep to reverse", async () => {
    const t = await setup();
    const late = await t.capture(3_000, false);
    expect(await keep(t, late.stripePaymentIntentId, 0, INACTIVE)).toBe(false);
    expect(await reverseKeptCapture(t.db.tx, INACTIVE, { bookingId: t.id, paymentIntentId: late.stripePaymentIntentId, actorMemberId: OFFICER })).toBe(false);
    expect(await reverseKeptCapture(t.db.tx, context, { bookingId: t.id, paymentIntentId: late.stripePaymentIntentId, actorMemberId: OFFICER })).toBe(false);
  });
});

describe("part of a hand-back's debt withdrawn (#4516, owner decision 15 Nov 2026, comment 6893252570)", () => {
  const withdraw = (t: Awaited<ReturnType<typeof owedBack>>, part: { eventKey: ReturnType<typeof keys.handBackRestWithdrawn>; amountCents: number | "open" }) =>
    withdrawRefundObligation(t.db.tx, context, { bookingId: t.id, scope: "hand-back", id: TASK, reason: "test", senderKeyPrefix: `hand-back-reduce:${TASK}`,
      part: { ...part, debtorRead: "booking-row" } });
  const open = (t: Awaited<ReturnType<typeof owedBack>>) => 8_000 - t.family(t.root).paid;

  it("withdraws exactly the cents asked, the mirror of the R05 for them, paying it; a second part under its name is refused", async () => {
    const t = await owedBack();
    const first = keys.handBackReduced(TASK, ["dp_b", "dp_a"]);
    expect(first).toBe(keys.handBackReduced(TASK, ["dp_a", "dp_b"])); // sorted: one spelling per set of lost disputes
    expect(await withdraw(t, { eventKey: first, amountCents: 3_000 })).toBe(true);
    expect(t.linesOf(first)).toEqual(["CREDIT MEMBER_RECEIVABLE 3000", "DEBIT REFUND_PAYABLE 3000"]);
    expect(t.applied(first)).toBe(3_000);
    expect(open(t)).toBe(5_000);
    // A second part under a name already used is a different reduction (a dispute's amount changed): refused, never posted.
    await expect(withdraw(t, { eventKey: first, amountCents: 3_000 })).rejects.toThrow(/already posted/);
    expect(open(t)).toBe(5_000);
    expect(t.caps()).toEqual([]);
  });

  it("a second part under its own key, then the open rest: nothing is left open and nothing is withdrawn twice", async () => {
    const t = await owedBack();
    await withdraw(t, { eventKey: keys.handBackReduced(TASK, ["dp_a"]), amountCents: 3_000 });
    await withdraw(t, { eventKey: keys.handBackReduced(TASK, ["dp_a", "dp_b"]), amountCents: 2_000 });
    expect(open(t)).toBe(3_000);
    expect(await withdraw(t, { eventKey: keys.handBackRestWithdrawn(TASK), amountCents: "open" })).toBe(true);
    expect(t.linesOf(keys.handBackRestWithdrawn(TASK))).toEqual(["CREDIT MEMBER_RECEIVABLE 3000", "DEBIT REFUND_PAYABLE 3000"]);
    expect(open(t)).toBe(0);
    expect(await withdraw(t, { eventKey: keys.handBackRestWithdrawn(TASK), amountCents: "open" })).toBe(false);
    expect(t.caps()).toEqual([]);
  });

  it("never withdraws more than is open: a part larger than the rest is capped", async () => {
    const t = await owedBack();
    await withdraw(t, { eventKey: keys.handBackReduced(TASK, ["dp_a"]), amountCents: 6_000 });
    expect(await withdraw(t, { eventKey: keys.handBackReduced(TASK, ["dp_a", "dp_b"]), amountCents: 5_000 })).toBe(true);
    expect(t.linesOf(keys.handBackReduced(TASK, ["dp_a", "dp_b"]))).toEqual(["CREDIT MEMBER_RECEIVABLE 2000", "DEBIT REFUND_PAYABLE 2000"]);
    expect(open(t)).toBe(0);
  });

  it("CONTROL: the open rest of a debt nothing has paid is still the exact reversal", async () => {
    const t = await owedBack();
    expect(await withdraw(t, { eventKey: keys.handBackRestWithdrawn(TASK), amountCents: "open" })).toBe(true);
    expect(t.event(keys.handBackRestWithdrawn(TASK))).toBeNull();
    expect(t.journalOf(t.root)!.reversedById ?? t.db.rows("memberMoneyJournal", { reversesJournalId: t.journalOf(t.root)!.id }).length).toBeTruthy();
  });

  it("R14 after a part withdrawal pays only what is still open", async () => {
    const t = await owedBack();
    await withdraw(t, { eventKey: keys.handBackReduced(TASK, ["dp_a"]), amountCents: 3_000 });
    expect(await t.pay(5_000, [t.row.id])).toBeGreaterThan(0);
    expect(t.applied(keys.handBackPaid(TASK))).toBe(5_000);
    expect(open(t)).toBe(0);
    expect(t.caps()).toEqual([]);
  });
});

describe("a hand-back the member declined, so the club keeps it (#5355, INV-PAY-175)", () => {
  type T = Awaited<ReturnType<typeof setup>>;
  const CLOSE_OUT = keys.refundCloseOut(TASK);
  const keepIt = (t: T, amountCents = 8_000, ctx: Parameters<typeof postHandBackCloseOut>[1] = context) =>
    postHandBackCloseOut(t.db.tx, ctx, { bookingId: t.id, taskId: TASK, paymentId: `${t.id}-payment`, amountCents, actorMemberId: OFFICER });
  const putBack = (t: T, ctx: Parameters<typeof reverseHandBackCloseOut>[1] = context) =>
    reverseHandBackCloseOut(t.db.tx, ctx, { bookingId: t.id, taskId: TASK, actorMemberId: OFFICER });
  const closeOuts = (t: T) => t.db.rows("memberMoneyEvent").map((e) => String(e.eventKey)).filter((key) => key.startsWith(CLOSE_OUT));
  /** What the member is owed (negative) or owes on the receivable, over every journal line. */
  const receivable = (t: T) => t.db.rows("memberMoneyLine", { account: "MEMBER_RECEIVABLE" })
    .reduce((sum, line) => sum + (line.side === "DEBIT" ? 1 : -1) * Number(line.amountCents), 0);
  /** Not registered for GST on any date, so a fresh charge under it is untaxed whatever its tax anchor date. */
  const UNTAXED = memberMoneyTestContext({
    taxSchedule: [{ gstRegistered: false, taxRateBasisPoints: 0, xeroTaxType: null, effectiveFrom: requireCalendarDate("2000-01-01"), returnFrequency: null, accountingBasis: null }],
  });
  /** A paid booking cancelled keeping 2000 before M4d: no R05, so the 8000 owed back is a credit on the receivable. */
  const owedBackBeforeM4d = async () => {
    const t = await setup();
    await t.capture(10_000);
    await t.cancel(2_000);
    return t;
  };

  it("closes its live debt out to booking revenue, taxed as the booking, once", async () => {
    const t = await owedBack();
    expect(await keepIt(t)).toBe("posted");
    // round(8000 x 0.15 / 1.15) = 1043 GST; 6957 net revenue.
    expect(t.linesOf(CLOSE_OUT)).toEqual(["CREDIT BOOKING_REVENUE 6957", "CREDIT GST_PAYABLE 1043", "DEBIT REFUND_PAYABLE 8000"]);
    expect(t.applied(CLOSE_OUT)).toBe(8_000);
    expect(t.family(t.root)).toMatchObject({ paid: 8_000 });
    expect(await keepIt(t)).toBe("nothing"); // a replay posts nothing
    expect(closeOuts(t)).toEqual([CLOSE_OUT]);
    expect(t.caps()).toEqual([]);
  });

  it("MUTATION: a debt whose open cents differ from the task's amount is closed out at neither figure", async () => {
    const t = await owedBack();
    expect(await keepIt(t, 7_000)).toBe("debt-differs");
    expect(closeOuts(t)).toEqual([]);
    expect(t.family(t.root)).toMatchObject({ paid: 0 });
  });

  it("MUTATION: with no R05 in the journal (a task raised before M4d) it closes out unapplied, and the member is owed nothing", async () => {
    const t = await owedBackBeforeM4d();
    expect(receivable(t)).toBe(-8_000);
    expect(await keepIt(t)).toBe("posted");
    expect(t.linesOf(CLOSE_OUT)).toEqual(["CREDIT BOOKING_REVENUE 6957", "CREDIT GST_PAYABLE 1043", "DEBIT MEMBER_RECEIVABLE 8000"]);
    expect(t.applied(CLOSE_OUT)).toBe(0);
    expect(receivable(t)).toBe(0);
    expect(await keepIt(t)).toBe("nothing");
    expect(t.caps()).toEqual([]);
  });

  it("posts nothing for an inactive journal, no money, or a booking whose R01 is not in the journal", async () => {
    const t = await owedBack();
    expect(await keepIt(t, 8_000, INACTIVE)).toBe("nothing");
    expect(await keepIt(t, 0)).toBe("nothing");
    const db = new MemberMoneyMemoryDb();
    db.seed("booking", { id: "legacy", lodgeId: LODGE, createdAt: new Date(FROZEN_TEST_CLOCK_BASE_ISO), memberId: A, organisationId: null });
    expect(await postHandBackCloseOut(db.tx, context, { bookingId: "legacy", taskId: TASK, paymentId: null, amountCents: 8_000, actorMemberId: OFFICER })).toBe("nothing");
    expect(await reverseHandBackCloseOut(db.tx, context, { bookingId: "legacy", taskId: TASK, actorMemberId: OFFICER })).toBe(false);
    expect(db.rows("memberMoneyEvent")).toEqual([]);
    expect(closeOuts(t)).toEqual([]);
  });

  it("put back on the queue, the close-out is reversed exactly once and the debt is open again", async () => {
    const t = await owedBack();
    await keepIt(t);
    expect(await putBack(t, INACTIVE)).toBe(false);
    expect(await putBack(t)).toBe(true);
    expect(t.db.rows("memberMoneyJournal", { reversesJournalId: t.journalOf(CLOSE_OUT)!.id })).toHaveLength(1);
    expect(t.family(t.root)).toMatchObject({ paid: 0 });
    expect(await putBack(t)).toBe(false); // nothing live is left to reverse
    expect(t.caps()).toEqual([]);
    // Owed again, it can be paid back like any other hand-back.
    expect(await t.pay(8_000, [t.row.id])).toBeGreaterThan(0);
    expect(t.applied(keys.handBackPaid(TASK))).toBe(8_000);
  });

  it("reverses nothing where nothing was kept", async () => {
    const t = await owedBack();
    expect(await putBack(t)).toBe(false);
    expect(t.db.rows("memberMoneyJournal").filter((journal) => journal.reversesJournalId)).toEqual([]);
  });

  it("MUTATION: kept again after a reopen, it posts under the chain's next key with the first close-out's tax split", async () => {
    const t = await owedBack();
    await keepIt(t);
    await putBack(t);
    // The second keep runs where a fresh charge would be untaxed: the copy, not the setting, decides its split.
    expect(await keepIt(t, 8_000, UNTAXED)).toBe("posted");
    const [first, second, ...rest] = closeOuts(t);
    expect([first, rest]).toEqual([CLOSE_OUT, []]);
    expect(second).not.toBe(CLOSE_OUT);
    expect(t.linesOf(second!)).toEqual(["CREDIT BOOKING_REVENUE 6957", "CREDIT GST_PAYABLE 1043", "DEBIT REFUND_PAYABLE 8000"]);
    expect(t.family(t.root)).toMatchObject({ paid: 8_000 });
    expect(await keepIt(t, 8_000, UNTAXED)).toBe("nothing");
    expect(t.caps()).toEqual([]);
  });

  it("CONTROL: a different amount kept after a reopen is a fresh charge, split under the context it is posted in", async () => {
    const t = await owedBackBeforeM4d();
    await keepIt(t);
    await putBack(t);
    expect(receivable(t)).toBe(-8_000);
    expect(await keepIt(t, 5_000, UNTAXED)).toBe("posted");
    expect(t.linesOf(closeOuts(t)[1]!)).toEqual(["CREDIT BOOKING_REVENUE 5000", "DEBIT MEMBER_RECEIVABLE 5000"]);
    expect(receivable(t)).toBe(-3_000);
  });
});
