/**
 * The member-money trial run's decisions (#4521, Ledger M9 part 2a), against the
 * in-memory client: the live receipt, refund, hand-back and close doors run
 * unmocked, and the assertions read the journal rows they wrote.
 * `member-money-back-post.realdb.test.ts` proves the whole of it, with its locks,
 * its deferred checks and its rollback, on PostgreSQL. The old ledger's own
 * back-post and census are stubbed here: they have suites of their own.
 */
import type { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const legacy = vi.hoisted(() => ({
  backPostBooking: vi.fn(),
  lockBookingForBackPost: vi.fn(async (_tx: unknown, _id: string, onGlobalLock?: () => void) => { onGlobalLock?.(); return true; }),
  evaluateWithJournal: vi.fn(),
  classifyVoidedBankRefundNote: vi.fn(),
  resolveContext: vi.fn(),
  groupIds: vi.fn(async (): Promise<string[]> => []),
  postGroup: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
// One group's own decisions are `member-money-back-post-group.test.ts`'s; here it is what the run does with them.
vi.mock("@/lib/member-money-back-post-group", async (importOriginal) => ({ ...((await importOriginal()) as typeof import("@/lib/member-money-back-post-group")), postGroupHistory: legacy.postGroup,
  lockGroupForHistory: async (_tx: unknown, _id: string, onGlobalLock?: () => void) => { onGlobalLock?.(); return []; } }));
vi.mock("@/lib/booking-ledger-back-post", () => ({ backPostBooking: legacy.backPostBooking, lockBookingForBackPost: legacy.lockBookingForBackPost, lockBookingsForBackPost: vi.fn() }));
vi.mock("@/lib/booking-ledger-projection-census-store", () => ({ evaluateWithJournal: legacy.evaluateWithJournal, readBookingLedgerCensusRow: async (tx: Prisma.TransactionClient, id: string) => ({ handBacks: (await readBookingHandBackJournal(tx, [id])).get(id) }) }));
vi.mock("@/lib/bank-refund-void-scan", () => ({ classifyVoidedBankRefundNote: legacy.classifyVoidedBankRefundNote, isCardMoneyVoidReason: (reason: string) => reason === "card-refund" }));
vi.mock("@/lib/club-format-settings", async (importOriginal) => ({ ...((await importOriginal()) as typeof import("@/lib/club-format-settings")), getClubFormat: async () => CLUB_FORMAT_TEST }));
vi.mock("@/lib/member-money", async (importOriginal) => ({ ...((await importOriginal()) as typeof import("@/lib/member-money")), groupSettlementPopulationIds: legacy.groupIds }));
vi.mock("@/lib/member-money/doors", async (importOriginal) => ({ ...((await importOriginal()) as typeof import("@/lib/member-money/doors")), resolveBookingMoneyPostingContext: legacy.resolveContext }));

import { BackPostRollback, cannotPost, withFigure } from "@/lib/booking-ledger-back-post-outcome";
import { NO_BACK_POST_EXTRAS } from "@/lib/booking-ledger-back-post-report";
import { handBackKey } from "@/lib/booking-ledger-posting-keys";
import { buildCardRefundStillOwedRecoveryKey } from "@/lib/card-refund-still-owed-keys";
import { BOOKING_IMPORT_PAID_REASON, MANUAL_SETTLEMENT_REVERSAL_EVENT_KIND, MANUAL_SETTLEMENT_REVERSAL_EVENT_REASON } from "@/lib/manual-settlement-reversal-event";
import { CANCELLED_BOOKING_LATE_CAPTURE_REASON } from "@/lib/cancellation-settled-money";
import { buildCardRefundFailedLaterRecoveryKey } from "@/lib/payment-recovery-keys";
import { handBackWithdrawal } from "@/lib/manual-refund-task-hand-back-population";
import { cardRefundPaidAnotherWayOccurrenceKey, refundRequestHandBackOccurrenceKey } from "@/lib/manual-refund-task-settlement-rules";
import { MemberMoneyPlanError, memberMoneyEventKeys as keys, postMemberMoneyEvent, type MemberMoneyDebtor } from "@/lib/member-money";
import { readBookingHandBackJournal } from "@/lib/member-money/internal/hand-back-census";
import { runMemberMoneyTrial } from "@/lib/member-money-back-post";
import { amountsInDollars, postBookingHistory, type TrialContext } from "@/lib/member-money-back-post-booking";
import { accountedDebtCents, type HistoryRefundRow } from "@/lib/member-money-back-post-refunds";
import type { TrialNote, TrialOutcome } from "@/lib/member-money-back-post-report";
import { formatCentsPlain } from "@/lib/utils";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { MEMBER_MONEY_TEST_TAX_ANCHOR, memberMoneyTestContext } from "./support/member-money-fixtures";
import { MemberMoneyMemoryDb } from "./support/member-money-memory-db";

const ID = "booking";
const PAYMENT = "pay";
const OFFICER = "officer";
const MARCH = new Date("2026-03-10T00:00:00.000Z");
const APRIL = new Date("2026-04-15T00:00:00.000Z");
const MAY = new Date("2026-05-20T00:00:00.000Z");
const context: TrialContext = { journal: memberMoneyTestContext(), currency: "NZD", acknowledgements: [], wholeHistory: true, money: (cents) => `$${formatCentsPlain(cents)}` };
const REVERSED = { type: "CANCELLED", reason: MANUAL_SETTLEMENT_REVERSAL_EVENT_REASON, snapshot: { kind: MANUAL_SETTLEMENT_REVERSAL_EVENT_KIND } };
const CLEAN = { bookingId: ID, lineCount: 1, coverage: [], bookingClass: null, bookingInstances: [], integrity: [], identities: [], info: {} };

/** An old booking worth `chargeCents`, its charge history posted by the (stubbed) back-post, and a payment. */
function oldBooking(chargeCents: number) {
  const db = new MemberMoneyMemoryDb();
  db.globalLockHeld = true;
  const owner: MemberMoneyDebtor = { kind: "MEMBER", memberId: "member" };
  const at = { bookingId: ID, lodgeId: "lodge" };
  db.seed("booking", { id: ID, lodgeId: "lodge", memberId: "member", createdAt: MARCH, finalPriceCents: chargeCents });
  db.seed("payment", { id: PAYMENT, bookingId: ID, amountCents: 0, refundedAmountCents: 0 });
  legacy.backPostBooking.mockImplementation(async (tx: Prisma.TransactionClient) => {
    await postMemberMoneyEvent(tx, memberMoneyTestContext({ effectiveAt: MARCH.toISOString() }), { kind: "CHARGE", eventKey: keys.bookingCharge(ID), origin: "APP", source: { kind: "BOOKING", id: ID, version: "1" }, reason: "R01",
      obligations: [{ key: keys.bookingCharge(ID), kind: "CHARGE", debtor: owner, faceCents: chargeCents, evidence: {} }],
      legs: [
        { type: "amount", account: "MEMBER_RECEIVABLE", side: "DEBIT", amountCents: chargeCents, booking: at, debtor: owner, obligationKey: keys.bookingCharge(ID), evidence: {} },
        { type: "revenue", account: "BOOKING_REVENUE", side: "CREDIT", grossCents: chargeCents, booking: at, chargeIdentity: `booking:${ID}:nights`, taxAnchorDate: MEMBER_MONEY_TEST_TAX_ANCHOR, evidence: {} },
      ] });
    return { ...NO_BACK_POST_EXTRAS, bookingId: ID, kind: "POSTED", lines: 1, lineIds: [], journalBatches: 1, steps: [], classes: [] };
  });
  const line = (kind: string, anchorId: string, amountCents: number, extra: Record<string, unknown> = {}) =>
    db.seed("bookingLedgerLine", { id: `line-${kind}-${anchorId}`, bookingId: ID, lodgeId: "lodge", side: "SETTLEMENT", kind, anchorKind: "PAYMENT_TRANSACTION", anchorId, amountCents, postedAt: new Date("2026-06-30T00:00:00.000Z"), postingKey: `key-${kind}-${anchorId}`, ...extra });
  let sequence = 0;
  let said: TrialNote[] = [];
  return {
    db,
    /** Money taken: its row, and the line the old ledger's back-post writes for it, dated the day that ran. */
    paid: (id: string, cents: number, createdAt: Date, extra: { kind?: string; intent?: string | null; refunded?: number } = {}) => {
      db.seed("paymentTransaction", { id, paymentId: PAYMENT, source: "STRIPE", kind: "PRIMARY", status: "SUCCEEDED", amountCents: cents, refundedAmountCents: extra.refunded ?? 0,
        stripePaymentIntentId: extra.intent === undefined ? `pi_${id}` : extra.intent, createdAt, insertionSeq: ++sequence });
      line(extra.kind ?? "CARD_CAPTURE", id, cents);
    },
    refunded: (id: string, cents: number, at: Date, charge: string, status = "succeeded") => {
      db.seed("paymentRefund", { id, paymentId: PAYMENT, paymentTransactionId: charge, stripeRefundId: id, stripePaymentIntentId: `pi_${charge}`, amountCents: cents, status, stripeCreatedAt: at, createdAt: at, updatedAt: at });
      if (status === "succeeded") line("CARD_REFUND", id, -cents, { anchorKind: "PAYMENT_REFUND" });
    },
    row: (id: string, idempotencyKey: string, cents: number, extra: Record<string, unknown> = {}) =>
      db.seed("paymentRecoveryOperation", { id, type: "REFUND_BOOKING_MODIFICATION", status: "SUCCEEDED", idempotencyKey, bookingId: ID, paymentId: PAYMENT, paymentIntentId: "pi_card", amountCents: cents, stripeKeyPrefix: "sender", createdAt: APRIL, ...extra }),
    task: (id: string, fields: Record<string, unknown>) =>
      db.seed("manualRefundTask", { id, bookingId: ID, paymentId: PAYMENT, kind: "CANCELLED_BOOKING_HAND_BACK", status: "COMPLETED", reason: "Hand back", createdAt: APRIL, completedAt: MAY, completedByMemberId: OFFICER, ...fields }),
    handedBack: (taskId: string, cents: number) => line("BANK_REFUND", taskId, -cents, { anchorKind: "REVIEW_TASK", postingKey: handBackKey(taskId) }),
    line,
    run: async () => {
      const outcome = await postBookingHistory(db.tx, ID, context);
      // A payment event is seeded only where a day is under test; elsewhere the note it would save is left out.
      const dated = db.rows("bookingEvent").length > 0;
      said = "notes" in outcome ? outcome.notes.filter((note) => dated || note.kind !== "DAY_NOT_PROVED") : [];
      return "notes" in outcome ? { ...outcome, notes: said } : outcome;
    },
    notes: () => said,
    /** Each event of the booking's history: its key and the day it is dated. */
    days: () => Object.fromEntries(db.rows("memberMoneyEvent").map((event) => [event.eventKey, (event.effectiveAt as Date).toISOString().slice(0, 10)])),
    applied: (eventKey: string) => db.rows("memberMoneyApplication", { journal: { is: { event: { is: { eventKey } } } } }).reduce((sum, row) => sum + Number(row.amountCents), 0),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  legacy.lockBookingForBackPost.mockImplementation(async (_tx: unknown, _id: string, onGlobalLock?: () => void) => { onGlobalLock?.(); return true; });
  legacy.evaluateWithJournal.mockReturnValue(CLEAN);
  legacy.classifyVoidedBankRefundNote.mockResolvedValue(null);
  legacy.resolveContext.mockResolvedValue(context.journal);
  legacy.groupIds.mockResolvedValue([]);
});

const REFUND_KEY = "payment_recovery_modification_refund_edit-1";

describe("one booking's whole history", () => {
  it("$300.00 paid, cut by $60.00 and refunded: charge $240.00, left owing nothing, the refund paying the debt its row names", async () => {
    const t = oldBooking(24_000);
    t.paid("card", 30_000, MARCH);
    t.refunded("re_1", 6_000, MAY, "card");
    t.row("op", REFUND_KEY, 6_000, { allocationPlan: [{ paymentTransactionId: "card", amountCents: 6_000, madeRefundId: "re_1" }] });
    expect(await t.run()).toEqual({ kind: "READY", bookingId: ID, notes: [], acknowledgementsGone: [],
      money: { chargeCents: 24_000, receiptCents: 30_000, cardRefundCents: 6_000, handBackCents: 0, leftOwingCents: 0 } });
    expect(t.days()).toMatchObject({ [keys.capture("pi_card")]: "2026-03-10", [keys.refundObligation("modification", "edit-1")]: "2026-04-15", [keys.refund("re_1")]: "2026-05-20" });
    expect(t.applied(keys.refund("re_1"))).toBe(6_000);
    expect(Object.values(t.days())).not.toContain("2026-07-01"); // the day of the run
    expect(Object.values(t.days())).not.toContain("2026-06-30"); // the day the old lines were back-posted
  });

  it("a refund its row does not mark posts with no debt, and is said: a debt is never guessed from its amount", async () => {
    const t = oldBooking(24_000);
    t.paid("card", 30_000, MARCH);
    t.refunded("re_1", 6_000, MAY, "card");
    t.row("op", REFUND_KEY, 6_000, { allocationPlan: [{ paymentTransactionId: "card", amountCents: 6_000 }] });
    expect(await t.run()).toMatchObject({ kind: "READY", notes: [{ kind: "UNAPPLIED_REFUND", cents: 6_000 }], money: { leftOwingCents: 0 } });
    expect(t.db.rows("memberMoneyObligation", { kind: "REFUND" })).toEqual([]);
  });

  it("booked in March by bank transfer and paid in April: the money is April's, as the payment event says", async () => {
    const t = oldBooking(20_000);
    t.paid("bank", 20_000, MARCH, { kind: "BANK_RECEIPT", intent: null });
    t.db.seed("bookingEvent", { id: "paid", bookingId: ID, type: "MEMBER_PAID", occurredAt: APRIL });
    // Xero told the app that day; which day it reached the bank, nothing stored says, and the list says so.
    expect(await t.run()).toMatchObject({ kind: "READY", notes: [{ kind: "DAY_NOT_PROVED", cents: 20_000 }] });
    expect(t.days()).toMatchObject({ [keys.receipt("bank", "line-BANK_RECEIPT-bank")]: "2026-04-15" });
    // An extra asked for in March has no such event: it takes its row's day, and the list says so.
    const extra = oldBooking(25_000);
    extra.paid("card", 20_000, MARCH);
    extra.paid("extra", 5_000, MARCH);
    extra.db.rows("paymentTransaction", { id: "extra" })[0]!.kind = "ADDITIONAL";
    extra.db.seed("bookingEvent", { id: "paid", bookingId: ID, type: "MEMBER_PAID", occurredAt: APRIL });
    expect(await extra.run()).toMatchObject({ kind: "READY", notes: [{ kind: "DAY_NOT_PROVED", cents: 5_000 }] });
    expect(extra.days()).toMatchObject({ [keys.capture("pi_card")]: "2026-04-15", [keys.capture("pi_extra")]: "2026-03-10" });
  });

  it("the paid event dates the payment that settled the booking, never another first payment beside it", async () => {
    const two = (settledBy: string | null) => {
      const t = oldBooking(20_000);
      t.paid("cash", 20_000, MARCH, { kind: "CASH_RECORDED", intent: null });
      t.paid("late-card", 20_000, MARCH);
      t.db.rows("payment")[0]!.settledByTransactionId = settledBy;
      t.db.seed("bookingEvent", { id: "paid", bookingId: ID, type: "MEMBER_PAID", occurredAt: APRIL });
      return t;
    };
    const known = two("cash");
    expect(await known.run()).toMatchObject({ notes: [{ kind: "PAID_MORE", cents: 20_000 }, { kind: "DAY_NOT_PROVED", cents: 20_000 }] });
    expect(known.days()).toMatchObject({ [keys.receipt("cash", "line-CASH_RECORDED-cash")]: "2026-04-15", [keys.capture("pi_late-card")]: "2026-03-10" });
    // With no settler on record and two to choose from, neither takes it.
    const unknown = two(null);
    expect(await unknown.run()).toMatchObject({ notes: [{ kind: "PAID_MORE" }, { kind: "DAY_NOT_PROVED", cents: 40_000 }] });
  });

  it("a booking account credit paid whole has a paid event about the credit, so a card payment beside it keeps its own day", async () => {
    const t = oldBooking(20_000);
    t.db.seed("memberCredit", { id: "credit", memberId: "member", type: "BOOKING_APPLIED", amountCents: -20_000, appliedToBookingId: ID });
    t.db.seed("memberMoneyEvent", { id: "credit-event", eventKey: keys.credit("credit"), effectiveAt: APRIL }); // posted with its member's credit
    t.paid("late-card", 5_000, MARCH);
    t.db.seed("bookingEvent", { id: "paid", bookingId: ID, type: "MEMBER_PAID", amountCents: 0, occurredAt: APRIL });
    await t.run();
    expect(t.days()).toMatchObject({ [keys.capture("pi_late-card")]: "2026-03-10" });
    expect(t.notes()).toContainEqual({ kind: "DAY_NOT_PROVED", cents: 5_000 });
  });

  it("a price cut below the credit spent leaves the paid event the payment's: $150.00 credit and $50.00 in cash on $200.00, since cut to $120.00", async () => {
    const t = oldBooking(12_000);
    t.db.seed("memberCredit", { id: "credit", memberId: "member", type: "BOOKING_APPLIED", amountCents: -15_000, appliedToBookingId: ID });
    t.db.seed("memberMoneyEvent", { id: "credit-event", eventKey: keys.credit("credit"), effectiveAt: APRIL });
    t.paid("cash", 5_000, MARCH, { kind: "CASH_RECORDED", intent: null });
    t.db.seed("bookingEvent", { id: "paid", bookingId: ID, type: "MEMBER_PAID", amountCents: 5_000, occurredAt: APRIL });
    await t.run();
    expect(t.days()).toMatchObject({ [keys.receipt("cash", "line-CASH_RECORDED-cash")]: "2026-04-15" });
    expect(t.notes().map((note) => note.kind)).not.toContain("DAY_NOT_PROVED");
  });

  it("a paid event from before a payment was asked for is not that payment's", async () => {
    const t = oldBooking(20_000);
    t.paid("card", 20_000, MAY);
    t.db.seed("bookingEvent", { id: "paid", bookingId: ID, type: "MEMBER_PAID", amountCents: 20_000, occurredAt: APRIL });
    expect(await t.run()).toMatchObject({ kind: "READY", notes: [{ kind: "DAY_NOT_PROVED", cents: 20_000 }] });
    expect(t.days()).toMatchObject({ [keys.capture("pi_card")]: "2026-05-20" });
  });

  it("an imported booking's paid event is the day of the import, so the day its money arrived is not proved", async () => {
    const t = oldBooking(20_000);
    t.paid("cash", 20_000, APRIL, { kind: "CASH_RECORDED", intent: null });
    t.db.rows("payment")[0]!.manuallyMarkedPaidAt = APRIL;
    t.db.seed("bookingEvent", { id: "paid", bookingId: ID, type: "MEMBER_PAID", amountCents: 20_000, reason: BOOKING_IMPORT_PAID_REASON, occurredAt: APRIL });
    expect(await t.run()).toMatchObject({ kind: "READY", notes: [{ kind: "DAY_NOT_PROVED", cents: 20_000 }] });
  });

  it("$300.00 paid, $60.00 handed back, then $50.00 more paid on a $290.00 booking: every cent of the charge is collected", async () => {
    const t = oldBooking(29_000);
    t.paid("first", 30_000, MARCH, { kind: "BANK_RECEIPT", intent: null, refunded: 6_000 });
    t.task("task", { amountCents: 6_000 });
    t.handedBack("task", 6_000);
    t.paid("second", 5_000, new Date("2026-06-10T00:00:00.000Z"), { kind: "BANK_RECEIPT", intent: null });
    expect(await t.run()).toMatchObject({ kind: "READY", money: { chargeCents: 29_000, receiptCents: 35_000, handBackCents: 6_000, leftOwingCents: 0 } });
    expect(t.applied(keys.collect(keys.receipt("first", "line-BANK_RECEIPT-first")))).toBe(24_000);
    expect(t.applied(keys.collect(keys.receipt("second", "line-BANK_RECEIPT-second")))).toBe(5_000);
  });

  it("staff's answer to a refund made in Stripe takes the day they gave it, and its undoing the day they undid it", async () => {
    const t = oldBooking(14_000);
    t.paid("card", 20_000, MARCH);
    t.refunded("re_1", 6_000, MARCH, "card");
    t.row("op", REFUND_KEY, 6_000, { allocationPlan: [{ paymentTransactionId: "card", amountCents: 6_000, madeRefundId: "re_1" }] });
    t.db.seed("cardRefundDashboardAnswer", { id: "answer", paymentId: PAYMENT, paymentTransactionId: "card", stripeRefundId: "re_1", amountCents: 6_000, paymentRecoveryOperationId: "op", sliceIndex: 0,
      answered: true, source: "officer", answeredByMemberId: OFFICER, createdAt: APRIL });
    expect(await t.run()).toMatchObject({ kind: "READY", notes: [] });
    expect(t.days()).toMatchObject({ [keys.refund("re_1")]: "2026-03-10", [keys.refundAnswer("re_1")]: "2026-04-15" });
    t.db.rows("cardRefundDashboardAnswer")[0]!.undoneAt = MAY;
    legacy.backPostBooking.mockResolvedValue({ ...NO_BACK_POST_EXTRAS, bookingId: ID, kind: "NOTHING_TO_POST", classes: [] });
    await t.run();
    expect(Object.entries(t.days()).filter(([key]) => key.startsWith("reversal:")).map(([, day]) => day)).toEqual(["2026-05-20", "2026-05-20"]);
  });

  it("paid, taken back, then paid by card: the card takes the second paid event, not the first", async () => {
    const t = oldBooking(20_000);
    t.paid("cash", 20_000, MARCH, { kind: "CASH_RECORDED", intent: null });
    t.db.rows("paymentTransaction")[0]!.status = "FAILED";
    t.line("CASH_RECORDED", "cash", -20_000, { id: "line-back", reversesLineId: "line-CASH_RECORDED-cash", postingKey: "key-back" });
    t.paid("card", 20_000, MARCH);
    t.db.rows("payment")[0]!.settledByTransactionId = "card";
    t.db.seed("bookingEvent", { id: "first", bookingId: ID, type: "MEMBER_PAID", occurredAt: MARCH }, { id: "back", bookingId: ID, occurredAt: APRIL, ...REVERSED },
      { id: "second", bookingId: ID, type: "MEMBER_PAID", occurredAt: MAY });
    expect(await t.run()).toMatchObject({ kind: "READY" });
    expect(t.days()).toMatchObject({ [keys.capture("pi_card")]: "2026-05-20" });
  });

  it("one payment row paid, taken back and paid again has no one day, so the booking is left out", async () => {
    const t = oldBooking(20_000);
    t.paid("cash", 20_000, MARCH, { kind: "CASH_RECORDED", intent: null });
    t.line("CASH_RECORDED", "cash", -20_000, { id: "line-back", reversesLineId: "line-CASH_RECORDED-cash", postingKey: "key-back" });
    t.line("BANK_RECEIPT", "cash", 20_000);
    t.db.seed("bookingEvent", { id: "event", bookingId: ID, occurredAt: APRIL, ...REVERSED });
    expect(await t.run()).toMatchObject({ kind: "LEFT_OUT", reason: "DATE_UNKNOWN", detail: expect.stringContaining("was taken more than once") });
  });

  it("a second run posts nothing more and says so", async () => {
    const t = oldBooking(20_000);
    t.paid("card", 20_000, MARCH);
    expect(await t.run()).toMatchObject({ kind: "READY" });
    const events = t.db.rows("memberMoneyEvent").length;
    legacy.backPostBooking.mockResolvedValue({ ...NO_BACK_POST_EXTRAS, bookingId: ID, kind: "NOTHING_TO_POST", classes: [] });
    expect(await t.run()).toMatchObject({ kind: "ALREADY_POSTED" });
    expect(t.db.rows("memberMoneyEvent")).toHaveLength(events);
  });

  it("two payments each take their own day, and Stripe's stored record beats the row's", async () => {
    const t = oldBooking(25_000);
    t.paid("later", 5_000, MAY);
    t.paid("card", 20_000, APRIL);
    t.db.seed("stripeBalanceTransactionEvidence", { id: "txn", type: "charge", amountCents: 20_000, currency: "nzd", paymentIntentId: "pi_card", stripeCreatedAt: MARCH });
    expect(await t.run()).toMatchObject({ kind: "READY", money: { receiptCents: 25_000, leftOwingCents: 0 } });
    expect(t.days()).toMatchObject({ [keys.capture("pi_card")]: "2026-03-10", [keys.capture("pi_later")]: "2026-05-20" });
  });

  it("MUTATION: with account credit the journal does not hold, a booking on its own is never ready: the run posts it with the member's credit", async () => {
    const t = oldBooking(20_000);
    t.db.seed("memberCredit", { id: "credit", memberId: "member", type: "BOOKING_APPLIED", amountCents: -5_000, appliedToBookingId: ID });
    t.paid("card", 15_000, MARCH);
    expect(await t.run()).toMatchObject({ kind: "LEFT_OUT", reason: "JOURNAL_WOULD_NOT_PASS", detail: expect.stringContaining("account credit the journal does not hold: $50.00 spent and $0.00 given back") });
  });

  it("a receipt the M4b catch-up posted unapplied is collected; one its writer chose to hold is not", async () => {
    const t = oldBooking(20_000);
    t.paid("card", 20_000, MARCH);
    const { postBookingReceipts } = await import("@/lib/member-money/doors");
    const charge = legacy.backPostBooking.getMockImplementation()!;
    const withReceipt = (decision?: { transactionIds: string[]; collect: boolean }) => legacy.backPostBooking.mockImplementation(async (tx: Prisma.TransactionClient) => {
      const outcome = await charge(tx);
      await postBookingReceipts(tx, context.journal, { paymentId: PAYMENT, decision });
      return outcome;
    });
    withReceipt();
    expect(await t.run()).toMatchObject({ kind: "READY", money: { leftOwingCents: 0 } });
    expect(t.applied(keys.collect(keys.capture("pi_card")))).toBe(20_000);
    const held = oldBooking(20_000);
    held.paid("card", 20_000, MARCH);
    const heldCharge = legacy.backPostBooking.getMockImplementation()!;
    legacy.backPostBooking.mockImplementation(async (tx: Prisma.TransactionClient) => {
      const outcome = await heldCharge(tx);
      await postBookingReceipts(tx, context.journal, { paymentId: PAYMENT, decision: { transactionIds: ["card"], collect: false } });
      return outcome;
    });
    expect(await held.run()).toMatchObject({ kind: "LEFT_OUT", reason: "JOURNAL_WOULD_NOT_PASS", gaps: [{ columnCents: 20_000 }] });
  });

  it("a payment an officer took back is reversed on the day of the event that says so, and left out where none does", async () => {
    const reversed = (withEvent: boolean) => {
      const t = oldBooking(20_000);
      t.paid("cash", 20_000, MARCH, { kind: "CASH_RECORDED", intent: null });
      t.db.rows("paymentTransaction")[0]!.status = "FAILED";
      t.line("CASH_RECORDED", "cash", -20_000, { id: "line-back", reversesLineId: "line-CASH_RECORDED-cash", postingKey: "key-back" });
      if (withEvent) t.db.seed("bookingEvent", { id: "event", bookingId: ID, occurredAt: MAY, ...REVERSED });
      return t;
    };
    const dated = reversed(true);
    expect(await dated.run()).toMatchObject({ kind: "READY", notes: [{ kind: "STILL_OWED", cents: 20_000 }, { kind: "DAY_NOT_PROVED", cents: 20_000 }] });
    expect(Object.entries(dated.days()).filter(([key]) => key.startsWith("reversal:")).map(([, day]) => day)).toEqual(["2026-05-20"]);
    expect(await reversed(false).run()).toMatchObject({ kind: "LEFT_OUT", reason: "DATE_UNKNOWN", detail: "nothing stored says when the payment on row cash was taken back", figures: { priceCents: 20_000 } });
  });

  it("a hand-back is owed the day it was raised and paid the day it was completed, funded only by a payment that says some went back", async () => {
    const t = oldBooking(10_000);
    t.paid("bank", 20_000, MARCH, { kind: "BANK_RECEIPT", intent: null, refunded: 10_000 });
    t.task("task", { amountCents: 10_000 });
    t.handedBack("task", 10_000);
    expect(await t.run()).toMatchObject({ kind: "READY", money: { handBackCents: 10_000, leftOwingCents: 0 } });
    expect(t.notes()).toEqual([{ kind: "BANK_ASSUMED", cents: 10_000 }]);
    expect(t.days()).toMatchObject({ [keys.refundObligation("hand-back", "task")]: "2026-04-15", [keys.handBackPaid("task")]: "2026-05-20" });
    expect(t.applied(keys.handBackPaid("task"))).toBe(10_000);
    expect(t.applied(keys.refundFunding(`${keys.handBackPaid("task")}:bank`))).toBe(10_000);
    const unfunded = oldBooking(10_000);
    unfunded.paid("bank", 20_000, MARCH, { kind: "BANK_RECEIPT", intent: null });
    unfunded.task("task", { amountCents: 10_000 });
    unfunded.handedBack("task", 10_000);
    expect(await unfunded.run()).toMatchObject({ kind: "READY" });
    expect(unfunded.db.rows("memberMoneyEvent").some((event) => String(event.eventKey).startsWith("refund-funding"))).toBe(false);
  });

  it("an open hand-back is still owed, a dismissed one is not, and one the member declined is the club's", async () => {
    const withTask = async (fields: Record<string, unknown>) => {
      const t = oldBooking(10_000);
      t.paid("bank", 20_000, MARCH, { kind: "BANK_RECEIPT", intent: null });
      t.task("task", { amountCents: 10_000, ...fields });
      return { t, outcome: await t.run() };
    };
    expect((await withTask({ status: "OPEN", completedAt: null, completedByMemberId: null })).outcome).toMatchObject({ kind: "READY", notes: [{ kind: "REFUND_STILL_OWED", cents: 10_000 }] });
    expect((await withTask({ status: "DISMISSED" })).outcome).toMatchObject({ kind: "READY", notes: [{ kind: "PAID_MORE", cents: 10_000 }] });
    expect((await withTask({ status: "DISMISSED", dismissalOutcome: "CLUB_KEEPS" })).outcome).toMatchObject({ kind: "READY", notes: [], money: { chargeCents: 20_000, leftOwingCents: 0 } });
    // Completed with nothing in the old ledger to say cash went back by hand: no payment is made up.
    const { t } = await withTask({ status: "COMPLETED" });
    expect(t.db.rows("memberMoneyEvent", { eventKey: keys.handBackPaid("task") })).toEqual([]);
    expect((await withTask({ status: "DISMISSED", completedAt: null })).outcome).toMatchObject({ kind: "LEFT_OUT", reason: "DATE_UNKNOWN", detail: "nothing stored says when hand-back task was completed" });
  });

  it("MUTATION: a refund the app held is money the club owed, never an appeal's goodwill (ALP-1230)", async () => {
    const goodwillOf = async (requestId: string) => {
      const t = oldBooking(10_000);
      t.paid("bank", 20_000, MARCH, { kind: "BANK_RECEIPT", intent: null });
      t.task("task", { status: "OPEN", amountCents: 10_000, occurrenceKey: refundRequestHandBackOccurrenceKey(requestId), completedAt: null, completedByMemberId: null });
      await t.run();
      return t.db.rows("memberMoneyLine", { account: "GOODWILL" }).length;
    };
    expect(await goodwillOf("held_booking_1")).toBe(0);
    expect(await goodwillOf("appeal")).toBeGreaterThan(0);
  });

  it("a withdrawn hand-back says why in the live doors' own words", async () => {
    const why = async (fields: Record<string, unknown>) => {
      const t = oldBooking(10_000);
      t.paid("bank", 20_000, MARCH, { kind: "BANK_RECEIPT", intent: null });
      t.task("task", { amountCents: 10_000, status: "DISMISSED", ...fields });
      await t.run();
      return t.db.rows("memberMoneyEvent").map((event) => event.reason);
    };
    expect(await why({ dismissalOutcome: "RAISED_IN_ERROR" })).toContain(handBackWithdrawal("task", "raised-in-error").reason);
    expect(await why({ status: "COMPLETED", settledAsCreditId: "credit" })).toContain(handBackWithdrawal("task", "given-as-credit").reason);
    expect(await why({})).toContain(handBackWithdrawal("task", "no-reason-kept").reason);
    expect(handBackWithdrawal("task", "given-as-credit").senderKeyPrefix).toBe("hand-back-credit:task");
    expect(handBackWithdrawal("task", "raised-in-error").senderKeyPrefix).toBe("hand-back-dismiss:task");
  });

  it("a card refund the treasurer paid by bank pays the closed row's debt", async () => {
    const t = oldBooking(14_000);
    t.paid("card", 20_000, MARCH);
    t.row("op", REFUND_KEY, 6_000, { allocationPlan: [{ paymentTransactionId: "card", amountCents: 6_000 }] });
    t.task("close", { amountCents: 6_000, raisedAmountCents: 6_000, occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey("op", { xeroRefundNote: "now" }) });
    t.handedBack("close", 6_000);
    expect(await t.run()).toMatchObject({ kind: "READY", notes: [], money: { handBackCents: 6_000, leftOwingCents: 0 } });
    expect(t.days()).toMatchObject({ [keys.paidAnotherWay("close")]: "2026-05-20" });
    expect(t.applied(keys.paidAnotherWay("close"))).toBe(6_000);
  });
});

describe("what the app's records say and the journal would lack", () => {
  const CHARGE = [{ paymentTransactionId: "card", amountCents: 6_000 }];

  it("a card refund still to send is a debt owed; one raised again after Stripe failed the first, which names no debt, leaves the booking out", async () => {
    const t = oldBooking(24_000);
    t.paid("card", 30_000, MARCH);
    t.row("op", REFUND_KEY, 6_000, { status: "PENDING", allocationPlan: CHARGE });
    expect(await t.run()).toMatchObject({ kind: "READY", notes: [{ kind: "REFUND_STILL_OWED", cents: 6_000 }] });
    const failed = oldBooking(24_000);
    failed.paid("card", 30_000, MARCH);
    failed.refunded("re_1", 6_000, APRIL, "card", "failed");
    failed.row("op", REFUND_KEY, 6_000, { allocationPlan: [{ ...CHARGE[0], madeRefundId: "re_1" }] });
    failed.row("again", buildCardRefundFailedLaterRecoveryKey("re_1"), 6_000, { status: "PENDING", allocationPlan: CHARGE });
    expect(await failed.run()).toMatchObject({ kind: "LEFT_OUT", reason: "JOURNAL_WOULD_NOT_PASS", gaps: [{ identity: expect.stringContaining("still to send on row again"), columnCents: 6_000, ledgerCents: 0 }] });
  });

  it("an approved appeal's card refund its row does not mark: its goodwill is not in the journal, so the member is never said to owe it", async () => {
    const appeal = (madeRefundId?: string) => {
      const t = oldBooking(10_000);
      t.paid("card", 20_000, MARCH);
      t.refunded("re_cancel", 10_000, APRIL, "card");
      t.refunded("re_appeal", 5_000, MAY, "card");
      t.row("op", "refund_request_refund_request-1", 5_000, { allocationPlan: [{ paymentTransactionId: "card", amountCents: 5_000, ...(madeRefundId ? { madeRefundId } : {}) }] });
      return t;
    };
    expect(await appeal("re_appeal").run()).toMatchObject({ kind: "READY", notes: [{ kind: "UNAPPLIED_REFUND", cents: 10_000 }], money: { leftOwingCents: 0 } });
    expect(await appeal().run()).toMatchObject({ kind: "LEFT_OUT", reason: "JOURNAL_WOULD_NOT_PASS", gaps: [{ identity: expect.stringContaining("approved appeal, on row op"), columnCents: 5_000, ledgerCents: 0 }] });
  });

  it("the part of a card refund the club kept, where its debt is not provable", async () => {
    const t = oldBooking(14_000);
    t.paid("card", 20_000, MARCH);
    t.refunded("re_1", 2_000, APRIL, "card");
    t.row("op", REFUND_KEY, 6_000, { allocationPlan: [{ ...CHARGE[0], amountCents: 2_000 }, { ...CHARGE[0], amountCents: 4_000 }] });
    t.task("close", { amountCents: 3_000, raisedAmountCents: 4_000, occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey("op", { xeroRefundNote: "now" }) });
    t.handedBack("close", 3_000);
    expect(await t.run()).toMatchObject({ kind: "LEFT_OUT", gaps: [{ identity: expect.stringContaining("the club kept, on record close"), columnCents: 1_000 }] });
  });

  it("a close whose debt is not provable but which kept nothing is a bank refund with no debt, and is said", async () => {
    const t = oldBooking(14_000);
    t.paid("card", 20_000, MARCH);
    t.refunded("re_1", 2_000, APRIL, "card");
    t.row("op", REFUND_KEY, 6_000, { allocationPlan: [{ ...CHARGE[0], amountCents: 2_000 }, { ...CHARGE[0], amountCents: 4_000 }] });
    t.task("close", { amountCents: 4_000, raisedAmountCents: 4_000, occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey("op", { xeroRefundNote: "now" }) });
    t.handedBack("close", 4_000);
    expect(await t.run()).toMatchObject({ kind: "READY", notes: [{ kind: "UNAPPLIED_REFUND", cents: 6_000 }], money: { leftOwingCents: 0 } });
  });

  it("a late card payment the club kept, and a hand-back the member declined that nobody is named on", async () => {
    const kept = oldBooking(10_000);
    kept.paid("late", 8_000, MARCH);
    kept.task("decision", { kind: "LATE_CAPTURE_APPROVAL", status: "DISMISSED", amountCents: 8_000, lateCaptureApprovalIntentId: "pi_late" });
    expect(await kept.run()).toMatchObject({ kind: "LEFT_OUT", gaps: [{ identity: expect.stringContaining("Late card payment the club kept"), columnCents: 8_000 }] });
    const declined = oldBooking(10_000);
    declined.paid("bank", 20_000, MARCH, { kind: "BANK_RECEIPT", intent: null });
    declined.task("task", { status: "DISMISSED", amountCents: 10_000, dismissalOutcome: "CLUB_KEEPS", completedByMemberId: null });
    expect(await declined.run()).toMatchObject({ kind: "LEFT_OUT", gaps: [{ identity: expect.stringContaining("Hand-back the member declined"), columnCents: 10_000 }] });
  });

  it("a declined hand-back put back on the queue is owed again, though its close-out was once posted", async () => {
    const t = oldBooking(10_000);
    t.paid("bank", 20_000, MARCH, { kind: "BANK_RECEIPT", intent: null });
    t.task("task", { status: "OPEN", amountCents: 10_000, completedAt: null });
    const { postHandBackCloseOut, reverseHandBackCloseOut } = await import("@/lib/member-money/doors");
    const charge = legacy.backPostBooking.getMockImplementation()!;
    legacy.backPostBooking.mockImplementation(async (tx: Prisma.TransactionClient) => {
      const outcome = await charge(tx);
      await postHandBackCloseOut(tx, context.journal, { bookingId: ID, taskId: "task", paymentId: PAYMENT, amountCents: 10_000, actorMemberId: OFFICER });
      await reverseHandBackCloseOut(tx, context.journal, { bookingId: ID, taskId: "task", actorMemberId: OFFICER });
      return outcome;
    });
    expect(await t.run()).toMatchObject({ kind: "READY", notes: [{ kind: "REFUND_STILL_OWED", cents: 10_000 }] });
  });

  it("a hand-back still to pay, whose payment the journal already holds with no debt, leaves the booking out", async () => {
    const t = oldBooking(10_000);
    t.paid("bank", 20_000, MARCH, { kind: "BANK_RECEIPT", intent: null });
    t.task("task", { status: "OPEN", amountCents: 10_000, completedAt: null });
    const { postHandBackPayment } = await import("@/lib/member-money/doors");
    const charge = legacy.backPostBooking.getMockImplementation()!;
    legacy.backPostBooking.mockImplementation(async (tx: Prisma.TransactionClient) => {
      const outcome = await charge(tx);
      await postHandBackPayment(tx, context.journal, { bookingId: ID, taskId: "task", cents: 10_000, account: "CASH", fundingTransactionIds: [], actorMemberId: OFFICER, debtorRead: "booking-row" });
      return outcome;
    });
    const outcome = await t.run();
    expect(outcome).toMatchObject({ kind: "LEFT_OUT", reason: "JOURNAL_WOULD_NOT_PASS" });
    expect(JSON.stringify(outcome)).toContain("Hand-back still to pay, on task task");
  });

  it("a hand-back its door already posted with no debt is left as it is, and gets none now", async () => {
    const t = oldBooking(10_000);
    t.paid("bank", 20_000, MARCH, { kind: "BANK_RECEIPT", intent: null, refunded: 10_000 });
    t.task("task", { amountCents: 10_000 });
    t.handedBack("task", 10_000);
    const { postHandBackPayment } = await import("@/lib/member-money/doors");
    const charge = legacy.backPostBooking.getMockImplementation()!;
    legacy.backPostBooking.mockImplementation(async (tx: Prisma.TransactionClient) => {
      const outcome = await charge(tx);
      await postHandBackPayment(tx, context.journal, { bookingId: ID, taskId: "task", cents: 10_000, account: "CASH", fundingTransactionIds: [], actorMemberId: OFFICER, debtorRead: "booking-row" });
      return outcome;
    });
    await t.run();
    expect(t.db.rows("memberMoneyObligation", { kind: "REFUND" })).toEqual([]);
    expect(t.db.rows("memberMoneyEvent", { eventKey: keys.handBackPaid("task") })).toHaveLength(1);
  });
});

describe("what leaves a booking out", () => {
  it.each([
    ["the back-post's refusal, with the gap its words name", withFigure(cannotPost(ID, "CONFIRMATION_DOES_NOT_RECONCILE", "18000, 20000"), "Final price", 20_000, 18_000), [{ columnCents: 20_000, ledgerCents: 18_000, deltaCents: 2_000 }]],
  ])("%s", async (_name, refused, gaps) => {
    const t = oldBooking(20_000);
    legacy.backPostBooking.mockRejectedValue(new BackPostRollback(refused.outcome, refused.figure));
    expect(await t.run()).toMatchObject({ kind: "LEFT_OUT", reason: "CONFIRMATION_DOES_NOT_RECONCILE", gaps, figures: { priceCents: 20_000 } });
  });

  it("names a record this run wrote by its lasting name, and one that was there by its id", async () => {
    const t = oldBooking(20_000);
    t.line("CARD_CAPTURE", "old", 100);
    legacy.backPostBooking.mockImplementation(async () => {
      t.paid("fresh-row", 20_000, MARCH, { intent: "pi_1" });
      t.line("CARD_REFUND", "x", -1, { id: "fresh-line", postingKey: "capture:fresh-row" });
      throw new BackPostRollback({ ...cannotPost(ID, "EDIT_NOT_DERIVABLE", "a finding"), integrity: ["DRIFT on line fresh-line", "DRIFT on line line-CARD_CAPTURE-old"] });
    });
    expect(await t.run()).toMatchObject({ detail: "a finding; DRIFT on line capture:PRIMARY pi_1; DRIFT on line line-CARD_CAPTURE-old" });
  });

  it.each([
    ["undo", { kind: "undo", amountCents: 6_000 }, 6_000],
    ["unmatched", { kind: "unmatched", remainingCents: 4_000 }, 4_000],
    ["asked", { kind: "asked", followUpTaskId: "task", amountCents: 5_000 }, 5_000],
    ["deferred", { kind: "deferred" }, null],
    ["awaiting-heal", { kind: "awaiting-heal" }, null],
  ])("a voided bank refund note left %s is the officer's question", async (_kind, classification, cents) => {
    const t = oldBooking(20_000);
    t.db.seed("xeroObjectLink", { id: "link", localModel: "Payment", localId: PAYMENT, xeroObjectType: "CREDIT_NOTE", role: "REFUND_CREDIT_NOTE", xeroObjectId: "note" });
    legacy.classifyVoidedBankRefundNote.mockResolvedValue({ link: { xeroObjectId: "note" }, classification });
    expect(await t.run()).toMatchObject({ kind: "LEFT_OUT", reason: "HAND_BACK_QUESTION", gaps: cents === null ? [] : [{ columnCents: cents }] });
  });

  it("a voided note only the nightly check is still working on says to wait, and asks nobody anything", async () => {
    const t = oldBooking(20_000);
    t.db.seed("xeroObjectLink", { id: "link", localModel: "Payment", localId: PAYMENT, xeroObjectType: "CREDIT_NOTE", role: "REFUND_CREDIT_NOTE", xeroObjectId: "note" });
    legacy.classifyVoidedBankRefundNote.mockResolvedValue({ link: { xeroObjectId: "note" }, classification: { kind: "deferred" } });
    expect(await t.run()).toMatchObject({ detail: "the app's nightly check has not finished with voided Xero note(s) note: run this again on a newer copy once the live site has" });
  });

  it.each(["handled", "spare", "not-in-scope", "unmatched"])("one that is %s is not (unmatched: because it recorded card money)", async (kind) => {
    const t = oldBooking(20_000);
    t.db.seed("xeroObjectLink", { id: "link", localModel: "Payment", localId: PAYMENT, xeroObjectType: "CREDIT_NOTE", role: "REFUND_CREDIT_NOTE", xeroObjectId: "note" });
    legacy.classifyVoidedBankRefundNote.mockResolvedValue({ link: { xeroObjectId: "note" }, classification: { kind, reason: "card-refund" } });
    expect(await t.run()).toMatchObject({ kind: "READY" });
  });

  it("the old ledger holding card money the journal does not: both figures and the gap", async () => {
    const t = oldBooking(30_000);
    t.paid("card", 30_000, MARCH);
    t.line("CARD_CAPTURE", "gone", 1_000);
    expect(await t.run()).toMatchObject({ kind: "LEFT_OUT", reason: "JOURNAL_WOULD_NOT_PASS", gaps: [{ identity: expect.stringContaining("Card money"), columnCents: 31_000, ledgerCents: 30_000, deltaCents: 1_000 }] });
  });

  it("the old ledger holding bank money the journal does not, the same", async () => {
    const t = oldBooking(30_000);
    t.line("BANK_REFUND", "nobody", -2_000);
    expect(await t.run()).toMatchObject({ kind: "LEFT_OUT", reason: "JOURNAL_WOULD_NOT_PASS", gaps: [{ identity: expect.stringContaining("Bank and cash"), columnCents: -2_000, ledgerCents: 0 }] });
  });

  it.each([["P2028", "Transaction already closed"], ["55P03", "canceling statement due to lock timeout"]])("running out of time at the final checks (%s) is the transaction's failure, never the journal's refusal", async (code, message) => {
    const t = oldBooking(20_000);
    t.paid("card", 20_000, MARCH);
    const failing = new Proxy(t.db.tx, { get: (target, key) => key !== "$executeRaw" ? Reflect.get(target, key)
      : async (sql: TemplateStringsArray, ...values: unknown[]) => {
        if (sql.join("").includes("SET CONSTRAINTS ALL IMMEDIATE")) throw Object.assign(new Error(message), { code });
        return target.$executeRaw(sql, ...values);
      } });
    await expect(postBookingHistory(failing, ID, context)).rejects.toThrow(message);
  });

  it("a disagreement the census finds once the money is in", async () => {
    const t = oldBooking(20_000);
    legacy.evaluateWithJournal.mockReturnValue({ ...CLEAN, identities: [{ identity: "JOURNAL_REFUND_PAYABLE", status: "DISAGREE", columnCents: 6_000, ledgerCents: 0, deltaCents: 6_000, explainedBy: [] }] });
    expect(await t.run()).toMatchObject({ kind: "LEFT_OUT", reason: "JOURNAL_WOULD_NOT_PASS", gaps: [{ identity: "JOURNAL_REFUND_PAYABLE", deltaCents: 6_000 }] });
  });

  it("says the old back-post's raw cents in dollars, and leaves a date, an id, a key and an issue number alone", () => {
    expect(amountsInDollars("the night rows come to 18000, the final price is 20000", context.money)).toBe("the night rows come to $180.00, the final price is $200.00");
    expect(amountsInDollars("EDIT_NOT_DERIVABLE (planned -500, the edits moved 1500)", context.money)).toBe("EDIT_NOT_DERIVABLE (planned $-5.00, the edits moved $15.00)".replace("$-5.00", context.money(-500)));
    const names = "night 2027-08-01 of race-4521t-a on key capture:12|3 and 12:30, pi_1, #3879";
    expect(amountsInDollars(names, context.money)).toBe(names);
  });

  it("prints a refusal's own words in dollars", async () => {
    const t = oldBooking(20_000);
    legacy.backPostBooking.mockRejectedValue(new BackPostRollback({ ...cannotPost(ID, "CENSUS_WOULD_NOT_PASS", "a finding"), integrity: ["SOURCE_DRIFT on line x: refund holds 6000, line 5000"] }));
    expect(await t.run()).toMatchObject({ detail: "a finding; SOURCE_DRIFT on line x: refund holds $60.00, line $50.00" });
  });
});

describe("a booking with no charge to post", () => {
  const unconfirmed = (status: string) => {
    const t = oldBooking(20_000);
    t.db.rows("booking")[0]!.status = status;
    legacy.backPostBooking.mockResolvedValue({ ...NO_BACK_POST_EXTRAS, bookingId: ID, kind: "NOTHING_TO_POST", classes: [] });
    return t;
  };
  const cancelledIn = (t: ReturnType<typeof unconfirmed>, at: Date) => t.db.seed("bookingEvent", { id: "cancelled", bookingId: ID, type: "CANCELLED", occurredAt: at });
  const NO_SALE = { kind: "NOT_A_SALE", bookingId: ID, receivedCents: 0, givenBackCents: 0, awaitingCents: 0, acknowledgementsGone: [] };

  it("paid and cancelled before events were kept: a sale with no day, its dollars said", async () => {
    const t = unconfirmed("CANCELLED");
    t.paid("card", 20_000, MARCH);
    expect(await t.run()).toMatchObject({ kind: "LEFT_OUT", reason: "DATE_UNKNOWN", detail: expect.stringContaining("money was received on it"), figures: { receivedCents: 20_000 } });
  });

  it("one from before payments kept rows still says what it took", async () => {
    const t = unconfirmed("CANCELLED");
    Object.assign(t.db.rows("payment")[0]!, { status: "REFUNDED", amountCents: 20_000, refundedAmountCents: 20_000 });
    t.db.seed("bookingEvent", { id: "paid", bookingId: ID, type: "MEMBER_PAID", amountCents: 20_000, occurredAt: MARCH });
    expect(await t.run()).toMatchObject({ kind: "LEFT_OUT", reason: "DATE_UNKNOWN", figures: { receivedCents: 20_000, refundedCents: 20_000 } });
    // Asked for and never paid, its total took nothing.
    t.db.rows("payment")[0]!.status = "FAILED";
    expect(await t.run()).toMatchObject({ kind: "LEFT_OUT", figures: { receivedCents: 0 } });
  });

  it("the same, where the old ledger's census is what stops it: the missing day is the reason, with the census's gaps", async () => {
    const t = unconfirmed("CANCELLED");
    t.paid("card", 20_000, MARCH);
    const refused = new BackPostRollback({ ...cannotPost(ID, "CENSUS_WOULD_NOT_PASS", "a disagreement"), disagreements: [{ identity: "OWED", columnCents: 10_000, ledgerCents: 0, deltaCents: 10_000 }] });
    legacy.backPostBooking.mockRejectedValue(refused);
    expect(await t.run()).toMatchObject({ kind: "LEFT_OUT", reason: "DATE_UNKNOWN", gaps: [{ identity: "OWED" }] });
    t.line("NIGHT", "confirmed", 20_000, { side: "CHARGE", anchorKind: "CONFIRMATION" });
    expect(await t.run()).toMatchObject({ kind: "LEFT_OUT", reason: "CENSUS_WOULD_NOT_PASS" });
  });

  it("paid, refunded in full, then cancelled: a sale whose charge nothing stored says", async () => {
    const t = unconfirmed("CANCELLED");
    t.paid("card", 20_000, MARCH, { refunded: 20_000 });
    t.refunded("re_1", 20_000, APRIL, "card");
    t.db.seed("bookingEvent", { id: "paid", bookingId: ID, type: "MEMBER_PAID", amountCents: 20_000, occurredAt: MARCH });
    cancelledIn(t, MAY);
    expect(await t.run()).toMatchObject({ kind: "LEFT_OUT", reason: "SALE_WITHOUT_CHARGE", detail: expect.stringContaining("an event recorded it paid") });
  });

  it("a paid event alone says it was sold, and so does money alone", async () => {
    const event = unconfirmed("CANCELLED");
    event.db.seed("bookingEvent", { id: "paid", bookingId: ID, type: "NON_MEMBER_CONFIRMED", amountCents: 0, occurredAt: MARCH });
    cancelledIn(event, MAY);
    expect(await event.run()).toMatchObject({ reason: "SALE_WITHOUT_CHARGE", detail: expect.not.stringContaining("money was received") });
    const money = unconfirmed("PAYMENT_PENDING");
    money.paid("card", 2_000, MARCH);
    expect(await money.run()).toMatchObject({ reason: "SALE_WITHOUT_CHARGE", detail: expect.not.stringContaining("an event") });
  });

  it("account credit the cancellation kept, or whose return has no day, was a sale; credit all given back was not", async () => {
    const credit = (restored: number, withEvent: boolean) => {
      const t = unconfirmed("CANCELLED");
      t.db.seed("memberCredit", { id: "spent", memberId: "member", type: "BOOKING_APPLIED", amountCents: -20_000, appliedToBookingId: ID });
      if (restored) t.db.seed("memberCredit", { id: "back", memberId: "member", type: "CANCELLATION_REFUND", amountCents: restored, sourceBookingId: ID, restoredFromBookingId: ID });
      if (withEvent) cancelledIn(t, MAY);
      return t;
    };
    expect(await credit(10_000, true).run()).toMatchObject({ reason: "SALE_WITHOUT_CHARGE", detail: expect.stringContaining("account credit was spent") });
    expect(await credit(20_000, false).run()).toMatchObject({ reason: "DATE_UNKNOWN" });
    expect(await credit(20_000, true).run()).toEqual(NO_SALE);
    // Held on a booking still asked for, it has bought nothing yet.
    const asked = unconfirmed("PAYMENT_PENDING");
    asked.db.seed("memberCredit", { id: "spent", memberId: "member", type: "BOOKING_APPLIED", amountCents: -5_000, appliedToBookingId: ID });
    expect(await asked.run()).toEqual(NO_SALE);
  });

  it("a card payment that landed after the cancellation settled nothing: no sale, and what it came to is said", async () => {
    const t = unconfirmed("CANCELLED");
    t.paid("late", 2_000, MAY);
    t.db.rows("paymentTransaction")[0]!.reason = CANCELLED_BOOKING_LATE_CAPTURE_REASON;
    cancelledIn(t, APRIL);
    expect(await t.run()).toEqual({ ...NO_SALE, receivedCents: 2_000 });
  });

  const paidEvent = (t: ReturnType<typeof unconfirmed>, id: string, at: Date, amountCents: number, extra: object = {}) =>
    t.db.seed("bookingEvent", { id, bookingId: ID, type: "MEMBER_PAID", amountCents, occurredAt: at, ...extra });

  it("a free booking, cancelled, was no sale; its $0.00 paid event on a booking credit paid whole says one was", async () => {
    const free = () => {
      const t = unconfirmed("CANCELLED");
      t.db.rows("booking")[0]!.finalPriceCents = 0;
      paidEvent(t, "paid", MARCH, 0);
      cancelledIn(t, MAY);
      return t;
    };
    expect(await free().run()).toEqual(NO_SALE);
    const byCredit = free();
    byCredit.db.rows("booking")[0]!.finalPriceCents = 20_000;
    byCredit.db.seed("memberCredit", { id: "spent", memberId: "member", type: "BOOKING_APPLIED", amountCents: -20_000, appliedToBookingId: ID });
    byCredit.db.seed("memberCredit", { id: "back", memberId: "member", type: "CANCELLATION_REFUND", amountCents: 20_000, sourceBookingId: ID, restoredFromBookingId: ID });
    expect(await byCredit.run()).toMatchObject({ kind: "LEFT_OUT", reason: "SALE_WITHOUT_CHARGE", detail: expect.stringContaining("an event recorded it paid"), figures: { creditSpentCents: 20_000, creditGivenBackCents: 20_000 } });
    // Cut to nothing since, the credit alone still says it was bought.
    byCredit.db.rows("booking")[0]!.finalPriceCents = 0;
    expect(await byCredit.run()).toMatchObject({ reason: "SALE_WITHOUT_CHARGE", detail: expect.stringContaining("an event recorded it paid") });
    // Money on a $0.00 booking is never explained by its being free.
    const money = free();
    money.paid("card", 2_000, MARCH);
    expect(await money.run()).toMatchObject({ reason: "SALE_WITHOUT_CHARGE", detail: expect.stringContaining("an event recorded it paid") });
  });

  it("a payment recorded by mistake and taken back sold nothing; one recorded since did", async () => {
    const t = unconfirmed("PAYMENT_PENDING");
    Object.assign(t.db.rows("payment")[0]!, { source: "INTERNET_BANKING", status: "PENDING", amountCents: 20_000 });
    paidEvent(t, "mistake", MARCH, 20_000);
    t.db.seed("bookingEvent", { id: "reversed", bookingId: ID, occurredAt: APRIL, amountCents: 20_000, ...REVERSED });
    expect(await t.run()).toEqual({ ...NO_SALE, awaitingCents: 20_000 });
    paidEvent(t, "again", MAY, 20_000);
    expect(await t.run()).toMatchObject({ kind: "LEFT_OUT", reason: "SALE_WITHOUT_CHARGE", detail: expect.stringContaining("an event recorded it paid") });
  });

  it("cancelled unpaid, event or none, is no sale", async () => {
    expect(await unconfirmed("CANCELLED").run()).toEqual(NO_SALE);
    expect(await unconfirmed("DRAFT").run()).toEqual(NO_SALE);
  });
});

describe("a booking the live journal already holds", () => {
  const LIVE = new Date("2026-06-01T00:00:00.000Z");
  /** $200.00 collected on a $200.00 charge, posted by the live doors, then whatever `after` does. */
  const held = async (options: { bank?: true; before?: (tx: Prisma.TransactionClient) => Promise<void>; after: (tx: Prisma.TransactionClient) => Promise<void> }) => {
    const t = oldBooking(20_000);
    t.paid("card", 20_000, MARCH, options.bank ? { kind: "BANK_RECEIPT", intent: null } : {});
    const charged = await legacy.backPostBooking(t.db.tx, ID, context);
    await options.before?.(t.db.tx);
    const { postBookingReceipts } = await import("@/lib/member-money/doors");
    await postBookingReceipts(t.db.tx, context.journal, { paymentId: PAYMENT, decision: { transactionIds: ["card"], collect: true } });
    await options.after(t.db.tx);
    legacy.backPostBooking.mockResolvedValue({ ...charged, kind: "NOTHING_TO_POST" });
    return t;
  };
  const cut = (cents: number) => (tx: Prisma.TransactionClient) => postMemberMoneyEvent(tx, memberMoneyTestContext({ effectiveAt: LIVE.toISOString() }), { kind: "CHARGE", eventKey: keys.cancellation(ID, 0), origin: "APP", source: { kind: "BOOKING", id: ID, version: "cancel" }, reason: "R04", legs: [
    { type: "revenue", account: "BOOKING_REVENUE", side: "DEBIT", grossCents: 20_000, booking: { bookingId: ID, lodgeId: "lodge" }, chargeIdentity: `booking:${ID}:nights`, taxAnchorDate: MEMBER_MONEY_TEST_TAX_ANCHOR, evidence: {} },
    { type: "revenue", account: "FEE_REVENUE", side: "CREDIT", grossCents: 20_000 - cents, booking: { bookingId: ID, lodgeId: "lodge" }, chargeIdentity: `booking:${ID}:kept`, taxAnchorDate: MEMBER_MONEY_TEST_TAX_ANCHOR, evidence: {} },
    { type: "amount", account: "MEMBER_RECEIVABLE", side: "CREDIT", amountCents: cents, booking: { bookingId: ID, lodgeId: "lodge" }, debtor: { kind: "MEMBER", memberId: "member" }, evidence: {} },
  ] } as Parameters<typeof postMemberMoneyEvent>[2]).then(() => undefined);

  it("cancelled at 50% with the hand-back still open is right: collected $200.00 on a charge of $100.00", async () => {
    const t = await held({ bank: true, after: cut(10_000) });
    t.task("task", { status: "OPEN", amountCents: 10_000, completedAt: null, completedByMemberId: null });
    expect(await t.run()).toMatchObject({ bookingId: ID, kind: "READY", notes: [{ kind: "REFUND_STILL_OWED", cents: 10_000 }], money: { chargeCents: 10_000, receiptCents: 20_000 } });
    legacy.evaluateWithJournal.mockReturnValue(CLEAN);
    expect(await t.run()).toMatchObject({ kind: "ALREADY_POSTED" });
  });

  it("a charge, its collection and its cut recorded in one instant are read the same", async () => {
    const t = await held({ after: cut(10_000) });
    for (const event of t.db.rows("memberMoneyEvent")) event.recordedAt = LIVE;
    expect(await t.run()).not.toMatchObject({ kind: "LEFT_OUT" });
  });

  it("collected beyond what the cut explains still fails, with both figures", async () => {
    const t = await held({ after: cut(10_000) });
    const [collection] = t.db.rows("memberMoneyApplication");
    collection!.amountCents = 25_000;
    expect(await t.run()).toMatchObject({ kind: "LEFT_OUT", reason: "JOURNAL_WOULD_NOT_PASS", gaps: expect.arrayContaining([expect.objectContaining({ identity: expect.stringContaining("OVER_COLLECTED"), columnCents: 15_000, ledgerCents: 10_000, holder: "ledger" })]) });
  });

  describe("part refunded, each step a minute after the last", () => {
    const later = () => vi.setSystemTime(new Date(Date.now() + 60_000));
    /** $200.00 collected, cut by $100.00 with $50.00 of it refunded, the refund's funding taken back out of the collection. */
    const partRefunded = async (since: (tx: Prisma.TransactionClient) => Promise<unknown> = async () => undefined) => {
      const t = await held({ after: async (tx) => { later(); await cut(10_000)(tx); } });
      const { postRefundObligation, recoveryRowSlices, reserveCardRefundSlice } = await import("@/lib/member-money/doors");
      t.row("op", REFUND_KEY, 5_000, { status: "PENDING", allocationPlan: [{ paymentTransactionId: "card", amountCents: 5_000 }] });
      const { slices, senderKeyPrefix } = recoveryRowSlices(t.db.rows("paymentRecoveryOperation")[0] as unknown as HistoryRefundRow);
      const obligation = { scope: "modification", id: "edit-1" } as const;
      later();
      await postRefundObligation(t.db.tx, context.journal, { bookingId: ID, ...obligation, amountCents: 5_000, origin: "APP", debtorRead: "booking-row" });
      expect(await reserveCardRefundSlice(t.db.tx, context.journal, { paymentId: PAYMENT, obligation, attemptKey: slices[0]!.attemptKey, senderKeyPrefix, paymentTransactionId: "card", amountCents: 5_000, planAttemptKeys: [slices[0]!.attemptKey] })).toMatchObject({ outcome: "reserved" });
      later();
      await since(t.db.tx);
      return t;
    };
    const overCollected = (columnCents: number, ledgerCents: number) => ({ kind: "LEFT_OUT", reason: "JOURNAL_WOULD_NOT_PASS", gaps: expect.arrayContaining([expect.objectContaining({ identity: expect.stringContaining("OVER_COLLECTED"), columnCents, ledgerCents })]) });
    const collections = (t: Awaited<ReturnType<typeof held>>) => t.db.rows("memberMoneyApplication").filter((row) => !row.reversesApplicationId);

    it("taking the collection back for the refund and collecting the rest is no new collection: $150.00 on a charge of $100.00 is right", async () => {
      const t = await partRefunded();
      expect(await t.run()).toMatchObject({ kind: "ALREADY_POSTED", money: { chargeCents: 10_000 }, notes: expect.arrayContaining([{ kind: "REFUND_STILL_OWED", cents: 5_000 }]) });
    });

    it("explains no more than the cut less what was taken back for the refund", async () => {
      const t = await partRefunded();
      collections(t).find((row) => row.amountCents === 20_000)!.amountCents = 21_000;
      expect(await t.run()).toMatchObject(overCollected(6_000, 5_000));
    });

    it("a second collection made after the cut is explained by none of it", async () => {
      const t = await partRefunded();
      const again = { ...collections(t).find((row) => row.amountCents === 20_000)!, id: "again", applicationKey: "again", amountCents: 1_000, journalId: "again-journal" };
      t.db.seed("memberMoneyEvent", { ...t.db.rows("memberMoneyEvent")[0]!, id: "again-event", eventKey: "collect|again", recordedAt: new Date() });
      t.db.seed("memberMoneyJournal", { id: "again-journal", eventId: "again-event" });
      t.db.seed("memberMoneyApplication", again);
      expect(await t.run()).toMatchObject(overCollected(6_000, 0));
    });
  });

  it("collected on a charge already cut before it is not explained by that cut", async () => {
    const t = await held({ before: cut(5_000), after: async () => undefined });
    expect(t.db.rows("memberMoneyApplication")[0]!.amountCents).toBe(15_000);
    t.db.rows("memberMoneyApplication")[0]!.amountCents = 20_000;
    expect(await t.run()).toMatchObject({ kind: "LEFT_OUT", gaps: expect.arrayContaining([expect.objectContaining({ identity: expect.stringContaining("OVER_COLLECTED"), columnCents: 5_000, ledgerCents: 0 })]) });
  });

  it("the same state made by the trial's own posting is not excused: only the live journal's is", async () => {
    const t = oldBooking(20_000);
    t.paid("card", 20_000, MARCH);
    const charge = legacy.backPostBooking.getMockImplementation()!;
    const { postBookingReceipts } = await import("@/lib/member-money/doors");
    legacy.backPostBooking.mockImplementation(async (tx: Prisma.TransactionClient) => {
      const outcome = await charge(tx);
      await postBookingReceipts(tx, context.journal, { paymentId: PAYMENT, decision: { transactionIds: ["card"], collect: true } });
      await cut(10_000)(tx);
      return outcome;
    });
    expect(await t.run()).toMatchObject({ kind: "LEFT_OUT", gaps: [{ identity: expect.stringContaining("OVER_COLLECTED"), columnCents: 10_000, ledgerCents: 0 }] });
  });

  it.each([
    ["still open", "PENDING", "ALREADY_POSTED"],
    ["closed", "SUCCEEDED", "LEFT_OUT"],
  ])("a reservation whose card refund row is %s", async (_name, status, kind) => {
    const SLICE = { paymentTransactionId: "card", amountCents: 10_000 };
    const t = await held({ after: cut(10_000) });
    t.row("op", REFUND_KEY, 10_000, { status: "PENDING", allocationPlan: [SLICE] });
    const { postRefundObligation, recoveryRowSlices, reserveCardRefundSlice } = await import("@/lib/member-money/doors");
    const { slices, senderKeyPrefix } = recoveryRowSlices(t.db.rows("paymentRecoveryOperation")[0] as unknown as HistoryRefundRow);
    const obligation = { scope: "modification", id: "edit-1" } as const;
    await postRefundObligation(t.db.tx, context.journal, { bookingId: ID, ...obligation, amountCents: 10_000, origin: "APP", debtorRead: "booking-row" });
    expect(await reserveCardRefundSlice(t.db.tx, context.journal, { paymentId: PAYMENT, obligation, attemptKey: slices[0]!.attemptKey, senderKeyPrefix, paymentTransactionId: "card", amountCents: 10_000, planAttemptKeys: [slices[0]!.attemptKey] }))
      .toMatchObject({ outcome: "reserved" });
    t.db.rows("paymentRecoveryOperation")[0]!.status = status;
    const outcome = await t.run();
    expect(outcome, JSON.stringify(outcome)).toMatchObject({ kind });
    if (kind === "LEFT_OUT") expect(outcome).toMatchObject({ gaps: [{ identity: expect.stringContaining("STRANDED_RESERVATION"), columnCents: 10_000, ledgerCents: 0 }] });
    else expect(outcome).toMatchObject({ notes: [{ kind: "REFUND_STILL_OWED", cents: 10_000 }] });
  });
});

describe("how much of a card refund row's debt its own records account for", () => {
  const row = (extra: Partial<HistoryRefundRow>): HistoryRefundRow => ({ id: "op", type: "REFUND_BOOKING_MODIFICATION", status: "SUCCEEDED", idempotencyKey: REFUND_KEY, bookingId: ID, paymentId: PAYMENT, paymentIntentId: "pi_card",
    amountCents: 6_000, stripeKeyPrefix: "sender", allocationPlan: null, createdAt: APRIL, ...extra });
  const slice = (amountCents: number, madeRefundId?: string) => ({ paymentTransactionId: "card", amountCents, ...(madeRefundId ? { madeRefundId } : {}) });
  const close = (id: string, op: string, amountCents: number, raisedAmountCents: number) => ({ id, amountCents, raisedAmountCents, occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey(op, { xeroRefundNote: "now" }) });
  const accounted = (subject: HistoryRefundRow, facts: { rows?: HistoryRefundRow[]; closes?: ReturnType<typeof close>[]; recorded?: string[] } = {}) =>
    accountedDebtCents(subject, { rows: facts.rows ?? [], closes: facts.closes ?? [], recordedRefundIds: new Set(facts.recorded ?? ["re_1"]) });

  it("counts a refund Stripe made of it, and not one that failed or that no slice marks", () => {
    expect(accounted(row({ allocationPlan: [slice(6_000, "re_1")] }))).toBe(6_000);
    expect(accounted(row({ allocationPlan: [slice(6_000, "re_failed")] }))).toBe(0);
    expect(accounted(row({ allocationPlan: [slice(6_000)] }))).toBe(0);
    expect(accounted(row({}))).toBe(0);
  });

  it("counts what an open row still has to send, and not on a closed one", () => {
    expect(accounted(row({ status: "PENDING", allocationPlan: [slice(2_000, "re_1"), slice(4_000)] }))).toBe(6_000);
    expect(accounted(row({ allocationPlan: [slice(2_000, "re_1"), slice(4_000)] }))).toBe(2_000);
  });

  it("counts what a close paid, kept, or carried to a row that accounts for itself", () => {
    const made = [slice(2_000, "re_1"), slice(4_000)];
    expect(accounted(row({ allocationPlan: made }), { closes: [close("c", "op", 4_000, 4_000)] })).toBe(6_000);
    expect(accounted(row({ allocationPlan: made }), { closes: [close("c", "op", 1_000, 4_000)] })).toBe(6_000);
    const carried = row({ id: "rest", idempotencyKey: buildCardRefundStillOwedRecoveryKey("c"), amountCents: 3_000, status: "PENDING", allocationPlan: [slice(3_000)] });
    expect(accounted(row({ allocationPlan: made }), { rows: [carried], closes: [close("c", "op", 1_000, 1_000)] })).toBe(6_000);
    expect(accounted(row({ allocationPlan: made }), { rows: [{ ...carried, status: "SUCCEEDED" }], closes: [close("c", "op", 1_000, 1_000)] })).toBe(3_000);
  });
});

describe("the run", () => {
  /** Nobody here has account credit: a member's is `member-money-back-post-credit.test.ts`'s. */
  const noCredit = { findMany: async () => [], findFirst: async () => null };
  type Booking = { id: string; organiserSettled?: boolean; parentBookingId?: string; payment?: { status: string } | null };
  /** A client whose transactions say whether any was allowed to finish, which would have saved it. `locked` is what a transaction reads of a booking instead. */
  function client(bookings: Booking[], { failing, locked = {} }: { failing?: (nth: number) => unknown; locked?: Record<string, Partial<Booking>> } = {}) {
    const saved: unknown[] = [];
    let opened = 0;
    const rows = bookings.map((booking) => ({ organiserSettled: false, parentBookingId: null, payment: null, ...booking }));
    const findUnique = (over: Record<string, Partial<Booking>>) => async ({ where }: { where: { id: string } }) => ({ ...rows.find((row) => row.id === where.id), ...over[where.id] });
    return { saved, client: {
      booking: {
        findUnique: findUnique({}),
        findMany: async ({ where, take }: { where: { id?: { gt?: string; in?: string[] } }; take?: number }) =>
          rows.filter((row) => !where.id || (where.id.in ? where.id.in.includes(row.id) : row.id > where.id.gt!)).slice(0, take),
      },
      memberCredit: noCredit,
      groupBookingSettlement: { findFirst: async () => null, findMany: async ({ where }: { where: { id: { in: string[] } } }) => where.id.in.map((id) => ({ id, amountCents: 9_000, source: "STRIPE", status: "SUCCEEDED", groupBooking: { organiserBookingId: `${id}-organiser` } })) },
      $transaction: async (work: (tx: unknown) => Promise<unknown>) => {
        const failure = failing?.(++opened);
        if (failure) throw failure;
        saved.push(await work({ booking: { findUnique: findUnique(locked) }, memberCredit: noCredit }));
      },
    } as unknown as Parameters<typeof runMemberMoneyTrial>[0]["client"] };
  }
  const lost = () => legacy.lockBookingForBackPost.mockImplementation(async (_tx: unknown, _id: string, onGlobalLock?: () => void) => { onGlobalLock?.(); return false; });
  const PAID = { status: "SUCCEEDED" };
  const subjects = (outcomes: TrialOutcome[]) => outcomes.map((outcome) => ("bookingId" in outcome ? outcome.bookingId : "settlementId" in outcome ? outcome.settlementId : outcome.memberId));
  /** The joiners each group's outcome speaks for. */
  const spokenFor: Record<string, string[]> = {};
  beforeEach(() => {
    spokenFor.g1 = ["a", "b"];
    legacy.postGroup.mockImplementation(async (_tx: unknown, settlementId: string, _context: unknown, onGlobalLock?: () => void): Promise<TrialOutcome> => {
      onGlobalLock?.();
      return { kind: "GROUP_READY", settlementId, organiserBookingId: `${settlementId}-organiser`, payments: [], notes: [], acknowledgementsGone: [],
        joiners: (spokenFor[settlementId] ?? []).map((bookingId) => ({ bookingId, notes: [], money: { chargeCents: 0, receiptCents: 0, cardRefundCents: 0, handBackCents: 0, leftOwingCents: 0 } })) };
    });
  });

  it("rolls every booking back, whatever became of it", async () => {
    lost();
    const t = client([{ id: "a" }, { id: "b" }]);
    const result = await runMemberMoneyTrial({ client: t.client, pauseMs: 0 });
    expect(result.outcomes.map((outcome) => outcome.kind)).toEqual(["NOT_A_SALE", "NOT_A_SALE"]);
    expect(result.locks.map((lock) => lock.of)).toEqual(["a", "b"]);
    expect(t.saved).toEqual([]);
  });

  it("tries a paid group once, where the first of its joiners falls, and one with no joiners left at the end; each rolled back", async () => {
    lost();
    legacy.groupIds.mockResolvedValue(["g1", "g2"]);
    const joiner = { organiserSettled: true, parentBookingId: "g1-organiser", payment: PAID };
    const bookings = [{ id: "a", ...joiner }, { id: "b", ...joiner }, { id: "c", organiserSettled: true, parentBookingId: "unpaid-organiser" }, { id: "g1-organiser" }];
    const whole = client(bookings);
    const result = await runMemberMoneyTrial({ client: whole.client, pauseMs: 0 });
    expect(subjects(result.outcomes)).toEqual(["g1", "c", "g1-organiser", "g2"]);
    expect(result.locks.map((lock) => lock.of)).toEqual(["g1", "c", "g1-organiser", "g2"]);
    expect(whole.saved).toEqual([]);
    expect(subjects((await runMemberMoneyTrial({ client: client(bookings).client, bookingIds: ["b", "a"], pauseMs: 0 })).outcomes)).toEqual(["g1"]);
    // A whole group counts as one of the first so many.
    expect(subjects((await runMemberMoneyTrial({ client: client(bookings).client, limit: 2, pauseMs: 0 })).outcomes)).toEqual(["g1", "c"]);
  });

  it("a joiner of a paid group whom nobody has paid for yet is tried as a booking", async () => {
    lost();
    legacy.groupIds.mockResolvedValue(["g1"]);
    const bookings = [{ id: "new", organiserSettled: true, parentBookingId: "g1-organiser", payment: { status: "PENDING" } }];
    expect(subjects((await runMemberMoneyTrial({ client: client(bookings).client, bookingIds: ["new"], pauseMs: 0 })).outcomes)).toEqual(["new"]);
    expect(legacy.postGroup).not.toHaveBeenCalled();
  });

  it("MUTATION: one the organiser pays for before its locks are taken is tried with the whole group, never alone", async () => {
    legacy.groupIds.mockResolvedValueOnce([]).mockResolvedValue(["g1"]);
    const t = client([{ id: "a", organiserSettled: true, parentBookingId: "g1-organiser", payment: { status: "PENDING" } }], { locked: { a: { payment: PAID } } });
    const result = await runMemberMoneyTrial({ client: t.client, bookingIds: ["a"], pauseMs: 0 });
    expect(subjects(result.outcomes)).toEqual(["g1"]);
    expect(result.locks.map((lock) => lock.of)).toEqual(["a", "g1"]);
    expect(t.saved).toEqual([]);
  });

  it("one first paid for after the run listed the paid groups is tried with the whole group, never alone", async () => {
    lost();
    legacy.groupIds.mockResolvedValueOnce([]).mockResolvedValue(["g1"]);
    const t = client([{ id: "a", organiserSettled: true, parentBookingId: "g1-organiser", payment: PAID }]);
    expect(subjects((await runMemberMoneyTrial({ client: t.client, bookingIds: ["a"], pauseMs: 0 })).outcomes)).toEqual(["g1"]);
  });

  it("MUTATION: a group first paid for after the run has passed its joiners still gets its line", async () => {
    lost();
    legacy.groupIds.mockResolvedValueOnce([]).mockResolvedValue(["g1"]);
    const { outcomes } = await runMemberMoneyTrial({ client: client([{ id: "a", organiserSettled: true, parentBookingId: "g1-organiser", payment: { status: "PENDING" } }]).client, pauseMs: 0 });
    expect(subjects(outcomes)).toEqual(["a", "g1"]);
  });

  it("MUTATION: one the organiser pays for after the run has tried the group is listed to run again, never dropped", async () => {
    lost();
    spokenFor.g1 = ["a"];
    legacy.groupIds.mockResolvedValue(["g1"]);
    const joiner = { organiserSettled: true, parentBookingId: "g1-organiser", payment: PAID };
    const { outcomes } = await runMemberMoneyTrial({ client: client([{ id: "a", ...joiner }, { id: "new", ...joiner }]).client, pauseMs: 0 });
    expect(outcomes).toMatchObject([{ kind: "GROUP_READY", settlementId: "g1" }, { kind: "LEFT_OUT", bookingId: "new", reason: "PAID_DURING_THE_RUN", figures: null }]);
  });

  it("MUTATION: one with account credit on their place, paid for after the run has tried the group, is listed too, with their member", async () => {
    lost();
    spokenFor.g1 = ["a"];
    legacy.groupIds.mockResolvedValue(["g1"]);
    const joiner = { organiserSettled: true, parentBookingId: "g1-organiser", payment: PAID };
    const { client: db } = client([{ id: "a", ...joiner }, { id: "new", ...joiner }]);
    const since = () => legacy.postGroup.mock.calls.length > 0;
    const credit = { memberId: "m", type: "BOOKING_APPLIED", description: "Applied", appliedToBookingId: "new", sourceBookingId: null, restoredFromBookingId: null };
    Object.assign(db, { memberCredit: { findMany: async ({ where }: { where: unknown }) => (since() && JSON.stringify(where).includes('"new"') ? [credit] : []), findFirst: async () => null },
      groupBookingSettlement: { ...db.groupBookingSettlement, findFirst: async () => (since() ? { id: "g1" } : null) } });
    const { outcomes } = await runMemberMoneyTrial({ client: db, pauseMs: 0 });
    expect(outcomes, JSON.stringify(outcomes)).toMatchObject([{ kind: "GROUP_READY", settlementId: "g1" }, { kind: "CREDIT_NOT_TRIED", memberId: "m", reason: "CREDIT_DURING_THE_RUN" }, { kind: "LEFT_OUT", bookingId: "new", reason: "PAID_DURING_THE_RUN" }]);
  });

  it("a group whose transaction fails is left out with its payment, and its joiners' dollars are counted as not read", async () => {
    legacy.groupIds.mockResolvedValue(["g1"]);
    legacy.postGroup.mockRejectedValue(Object.assign(new Error("Transaction already closed"), { code: "P2028" }));
    const { outcomes } = await runMemberMoneyTrial({ client: client([{ id: "a", organiserSettled: true, parentBookingId: "g1-organiser", payment: PAID }]).client, pauseMs: 0 });
    expect(outcomes).toEqual([{ kind: "GROUP_LEFT_OUT", settlementId: "g1", organiserBookingId: "g1-organiser", payments: [{ cents: 9_000, by: "card", which: "current" }], reason: "TOOK_TOO_LONG",
      detail: expect.stringContaining("did not finish within"), joiner: null, gaps: [], figures: null }]);
  });

  it.each([
    [Object.assign(new Error("Transaction already closed"), { code: "P2028" }), "TOOK_TOO_LONG"],
    [Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" }), "LOCK_TIMEOUT"],
    [new Error("record cmr1b88yo001avxo5og6kd53z of a"), "UNEXPECTED_ERROR"],
  ])("%s ends only its own booking, as %s", async (failure, reason) => {
    lost();
    const t = client([{ id: "a" }, { id: "b" }], { failing: (nth) => (nth === 1 ? failure : null) });
    const { outcomes } = await runMemberMoneyTrial({ client: t.client, pauseMs: 0 });
    expect(outcomes).toMatchObject([{ kind: "LEFT_OUT", bookingId: "a", reason }, { kind: "NOT_A_SALE", bookingId: "b" }]);
    if (reason === "UNEXPECTED_ERROR") expect(outcomes[0]).toMatchObject({ detail: "record <record> of a" });
  });

  it("the journal's own refusal of a posting is said as one", async () => {
    const t = oldBooking(20_000);
    legacy.backPostBooking.mockRejectedValue(new MemberMoneyPlanError(["C1_source_cap: broken"]));
    expect(await t.run()).toMatchObject({ reason: "JOURNAL_REFUSED", detail: expect.stringContaining("C1_source_cap"), figures: { priceCents: 20_000 } });
  });

  it("a booking named twice is tried once, and one that is not there stops the run before it starts", async () => {
    lost();
    expect((await runMemberMoneyTrial({ client: client([{ id: "a" }]).client, bookingIds: ["a", "a"], pauseMs: 0 })).outcomes).toHaveLength(1);
    await expect(runMemberMoneyTrial({ client: client([{ id: "a" }]).client, bookingIds: ["a", "typo"], pauseMs: 0 })).rejects.toThrow("No booking typo in this database.");
  });

  it("a sign-off for a booking a whole run did not meet is said, and a club whose journal is off has nothing to try", async () => {
    lost();
    const signed = [{ bookingId: "gone", identity: "CAPTURED" as const, cents: 100, reference: "signed" }];
    expect((await runMemberMoneyTrial({ client: client([{ id: "a" }]).client, acknowledgements: signed, pauseMs: 0 })).acknowledgementsNotFound).toEqual(signed);
    expect((await runMemberMoneyTrial({ client: client([{ id: "a" }]).client, acknowledgements: signed, limit: 1, pauseMs: 0 })).acknowledgementsNotFound).toEqual([]);
    legacy.resolveContext.mockResolvedValue({ inactive: "unusable-currency", detail: "no card can be charged in it" });
    await expect(runMemberMoneyTrial({ client: client([]).client })).rejects.toThrow("no card can be charged in it");
  });
});
