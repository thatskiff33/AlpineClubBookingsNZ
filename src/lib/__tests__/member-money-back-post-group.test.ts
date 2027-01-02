/**
 * What the member-money trial run decides of a paid group (#4521, Ledger M9 part 2b), against the in-memory client: the
 * live receipt, refund and hand-back doors run unmocked, and the assertions read the journal rows they wrote. The old
 * ledger's own back-post and census are stubbed, as in `member-money-back-post.test.ts`.
 * `member-money-back-post-group.realdb.test.ts` proves the same decisions on PostgreSQL from groups the app's own writers
 * made, and `member-money-group-refunds.realdb.test.ts` a group paid twice.
 */
import type { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const legacy = vi.hoisted(() => ({ backPostBooking: vi.fn(), locked: [] as string[][], writesAtLock: [] as number[] }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/booking-ledger-back-post", () => ({
  backPostBooking: legacy.backPostBooking, lockBookingForBackPost: vi.fn(),
  lockBookingsForBackPost: async (_tx: unknown, readIds: () => Promise<string[]>, onGlobalLock?: () => void) => {
    onGlobalLock?.();
    const ids = await readIds();
    legacy.locked.push(ids);
    return ids;
  },
}));
vi.mock("@/lib/booking-ledger-projection-census-store", () => ({
  evaluateWithJournal: ({ bookingId }: { bookingId: string }) => ({ bookingId, lineCount: 1, coverage: [], bookingClass: null, bookingInstances: [], integrity: [], identities: [], info: {} }),
  readBookingLedgerCensusRow: async (tx: Prisma.TransactionClient, id: string) => ({ bookingId: id, handBacks: (await readBookingHandBackJournal(tx, [id])).get(id) }),
}));

import { NO_BACK_POST_EXTRAS } from "@/lib/booking-ledger-back-post-report";
import { groupSettlementShareKey } from "@/lib/booking-ledger-posting-keys";
import { groupOrganiserHandBackOccurrenceKey } from "@/lib/group-organiser-hand-back-rules";
import { serializeDividedRefundPlan } from "@/lib/group-settlement-refund-plan";
import { memberMoneyEventKeys as keys, postMemberMoneyEvent } from "@/lib/member-money";
import { readBookingHandBackJournal } from "@/lib/member-money/internal/hand-back-census";
import type { TrialContext } from "@/lib/member-money-back-post-booking";
import { noFindings, postCreditSubject } from "@/lib/member-money-back-post-credit";
import { postMemberCreditGrant } from "@/lib/member-money/doors";
import { readCancellationEvent } from "@/lib/member-money-back-post-dates";
import { postGroupHistory } from "@/lib/member-money-back-post-group";
import type { TrialGroupOutcome } from "@/lib/member-money-back-post-group-report";
import { GROUP_CANCEL_SETTLED_REFUND_EVENT_REASON } from "@/lib/cancel-card-refund-event-reason";
import { organiserChildRefundAllocationPlan } from "@/lib/organiser-child-refund-rearm";
import { ORGANISER_EXTRA_RECEIPT_REASON, ORGANISER_SHARE_RECEIPT_REASON } from "@/lib/organiser-extra-state";
import { buildOrganiserChildCancellationRefundKey, buildOrganiserChildModificationRefundKey } from "@/lib/payment-recovery-keys";
import { formatCentsPlain } from "@/lib/utils";
import { MEMBER_MONEY_TEST_TAX_ANCHOR, memberMoneyTestContext } from "./support/member-money-fixtures";
import { MemberMoneyMemoryDb } from "./support/member-money-memory-db";

const SETTLEMENT = "settlement";
const MAY = new Date("2026-05-20T01:00:00.000Z");
const JUNE = new Date("2026-06-10T01:00:00.000Z");
const LATER = new Date("2026-06-20T01:00:00.000Z");
const context: TrialContext = { journal: memberMoneyTestContext(), currency: "NZD", acknowledgements: [], wholeHistory: true, money: (cents) => `$${formatCentsPlain(cents)}` };
const receiptKey = keys.groupReceipt(SETTLEMENT);

/** A group paid by one payment, in the app's own records, with nothing of it in the journal. */
function paidGroup(source: "STRIPE" | "INTERNET_BANKING" = "STRIPE") {
  const db = new MemberMoneyMemoryDb();
  db.globalLockHeld = true;
  const card = source === "STRIPE";
  db.seed("booking", { id: "organiser", lodgeId: "lodge", memberId: "payer", status: "CONFIRMED", finalPriceCents: 0, createdAt: MAY });
  db.seed("groupBooking", { id: "group", organiserBookingId: "organiser" });
  const [settlement] = db.seed("groupBookingSettlement", { id: SETTLEMENT, groupBookingId: "group", source, status: "SUCCEEDED", amountCents: 0, paidAt: MAY,
    stripePaymentIntentId: card ? "pi_first" : null, xeroInvoiceId: card ? null : "invoice" }) as [Record<string, unknown>];
  /** What a joiner was sold and is charged for now, and why the (stubbed) old back-post cannot prove it, by booking. */
  const charges = new Map<string, { sold: number; now: number }>();
  const unproved = new Map<string, string>();
  legacy.backPostBooking.mockImplementation(async (tx: Prisma.TransactionClient, id: string) => {
    if (unproved.has(id)) return { ...NO_BACK_POST_EXTRAS, bookingId: id, kind: "CANNOT_POST", reason: unproved.get(id), detail: "a night has no price", disagreements: [], coverage: [], integrity: [], staleAcknowledgements: [] };
    const { sold, now } = charges.get(id)!;
    const at = { bookingId: id, lodgeId: "lodge" };
    const debtor = { kind: "MEMBER" as const, memberId: `member-${id}` };
    const nights = { account: "BOOKING_REVENUE" as const, booking: at, chargeIdentity: `booking:${id}:nights`, taxAnchorDate: MEMBER_MONEY_TEST_TAX_ANCHOR, evidence: {} };
    const posted = (eventKey: string) => db.rows("memberMoneyEvent", { eventKey }).length > 0;
    if (sold === 0 && !posted(keys.bookingCharge(id))) {
      // A free place's R01 is an explicit zero event (`planBookingChargeEvent`).
      await postMemberMoneyEvent(tx, memberMoneyTestContext({ effectiveAt: MAY.toISOString() }), { kind: "ZERO", eventKey: keys.bookingCharge(id), origin: "APP", source: { kind: "BOOKING", id, version: "1" }, reason: "R01" });
    } else if (!posted(keys.bookingCharge(id))) {
      await postMemberMoneyEvent(tx, memberMoneyTestContext({ effectiveAt: MAY.toISOString() }), { kind: "CHARGE", eventKey: keys.bookingCharge(id), origin: "APP", source: { kind: "BOOKING", id, version: "1" }, reason: "R01",
        obligations: [{ key: keys.bookingCharge(id), kind: "CHARGE", debtor, faceCents: sold, evidence: {} }],
        legs: [
          { type: "amount", account: "MEMBER_RECEIVABLE", side: "DEBIT", amountCents: sold, booking: at, debtor, obligationKey: keys.bookingCharge(id), evidence: {} },
          { type: "revenue", side: "CREDIT", grossCents: sold, ...nights },
        ] });
    }
    if (now < sold && !posted(keys.cancellation(id, 0))) {
      await postMemberMoneyEvent(tx, memberMoneyTestContext({ effectiveAt: JUNE.toISOString() }), { kind: "CHARGE", eventKey: keys.cancellation(id, 0), origin: "APP", source: { kind: "BOOKING", id, version: "cancel" }, reason: "R04",
        legs: [
          { type: "revenue", side: "DEBIT", grossCents: sold, ...nights },
          ...(now > 0 ? [{ type: "revenue" as const, side: "CREDIT" as const, grossCents: now, ...nights, account: "FEE_REVENUE" as const, chargeIdentity: `booking:${id}:kept` }] : []),
          { type: "amount", account: "MEMBER_RECEIVABLE", side: "CREDIT", amountCents: sold - now, booking: at, debtor, evidence: {} },
        ] });
    }
    return { ...NO_BACK_POST_EXTRAS, bookingId: id, kind: "POSTED", lines: 1, lineIds: [], journalBatches: 1, steps: [], classes: [] };
  });
  const line = (bookingId: string, id: string, fields: Record<string, unknown>) => db.seed("bookingLedgerLine", { id, bookingId, lodgeId: "lodge", side: "SETTLEMENT", postedAt: LATER, postingKey: id, ...fields });
  let sequence = 0;
  const t = {
    db, settlement, charges, unproved,
    /** A joiner the settlement's payment of the day paid for, with the share line the old ledger has for them. */
    join(id: string, cents: number) {
      db.seed("booking", { id, lodgeId: "lodge", memberId: `member-${id}`, createdAt: MAY, finalPriceCents: cents, status: "PAID", organiserSettled: true, parentBookingId: "organiser" });
      db.seed("groupBookingJoin", { id: `${id}-join`, groupBookingId: "group", bookingId: id });
      db.seed("payment", { id: `${id}-pay`, bookingId: id, source: settlement.source, status: "SUCCEEDED", amountCents: cents, refundedAmountCents: 0 });
      line(id, `${id}-share`, { kind: settlement.source === "STRIPE" ? "CARD_CAPTURE" : "BANK_RECEIPT", anchorKind: "GROUP_SETTLEMENT", anchorId: SETTLEMENT, amountCents: cents, postingKey: groupSettlementShareKey(SETTLEMENT, id) });
      charges.set(id, { sold: cents, now: cents });
      settlement.amountCents = (settlement.amountCents as number) + cents;
      return t;
    },
    /** A debt to the organiser's card, on the payment the settlement is on now; `made` is the day its refund was recorded, null while it is still to send. */
    owed(id: string, cents: number, made: Date | null, name = "cancel") {
      const idempotencyKey = name === "cancel" ? buildOrganiserChildCancellationRefundKey(SETTLEMENT, id) : buildOrganiserChildModificationRefundKey(name);
      db.seed("paymentRecoveryOperation", { id: `${id}-${name}`, type: "REFUND_BOOKING_MODIFICATION", status: made ? "SUCCEEDED" : "PENDING", bookingId: id, paymentId: `${id}-pay`, paymentIntentId: settlement.stripePaymentIntentId, amountCents: cents, createdAt: JUNE,
        idempotencyKey, allocationPlan: organiserChildRefundAllocationPlan(idempotencyKey, cents) });
      charges.get(id)!.now -= cents;
      if (!made) return t;
      const refund = `re_${id}_${name}`;
      db.seed("paymentRefund", { id: refund, paymentId: `${id}-pay`, paymentTransactionId: null, stripeRefundId: refund, stripePaymentIntentId: settlement.stripePaymentIntentId, amountCents: cents, status: "succeeded", stripeCreatedAt: made, createdAt: made, updatedAt: made });
      line(id, refund, { kind: "CARD_REFUND", anchorKind: "PAYMENT_REFUND", anchorId: refund, amountCents: -cents });
      return t;
    },
    /** The settlement moved to a later payment, as the app moves it once everything went back. */
    paidAgain(by: { card: string } | { invoice: string }, status: "SUCCEEDED" | "PENDING" = "SUCCEEDED") {
      Object.assign(settlement, "card" in by ? { source: "STRIPE", stripePaymentIntentId: by.card } : { source: "INTERNET_BANKING", stripePaymentIntentId: null, xeroInvoiceId: by.invoice }, { amountCents: 0, paidAt: status === "SUCCEEDED" ? LATER : MAY, status });
      return t;
    },
    /** What the cancel of a bank-paid group owes the organiser: one task, each joiner's share on it. */
    handBack(shares: Record<string, number>, completedAt: Date | null) {
      const cents = Object.values(shares).reduce((sum, each) => sum + each, 0);
      db.seed("manualRefundTask", { id: "task", bookingId: "organiser", kind: "CANCELLED_BOOKING_HAND_BACK", status: completedAt ? "COMPLETED" : "OPEN", amountCents: cents, occurrenceKey: groupOrganiserHandBackOccurrenceKey(SETTLEMENT), createdAt: JUNE, completedAt, completedByMemberId: completedAt ? "officer" : null,
        reviewContext: { groupOrganiserHandBack: { settlementId: SETTLEMENT, shares: Object.entries(shares).map(([bookingId, share]) => ({ bookingId, name: bookingId, cents: share })) } } });
      return t;
    },
    bankRefundLine(id: string, cents: number) {
      line(id, `${id}-back`, { kind: "BANK_REFUND", anchorKind: "GROUP_SETTLEMENT", anchorId: SETTLEMENT, amountCents: -cents });
      charges.get(id)!.now -= cents;
      return t;
    },
    line,
    sequence: () => ++sequence,
    run: () => postGroupHistory(db.tx, SETTLEMENT, context),
    /** Each event of the journal and the day it is dated. */
    days: () => Object.fromEntries(db.rows("memberMoneyEvent").map((event) => [event.eventKey, (event.effectiveAt as Date).toISOString().slice(0, 10)])),
    receipts: () => db.rows("memberMoneyEvent", { kind: "RECEIPT" }).map((event) => event.eventKey),
  };
  return t;
}

/** Dan joined at $0.00, which confirms at once with a $0.00 payment of the default source (`booking-zero-price-payment.ts`). */
function freeJoiner(t: ReturnType<typeof paidGroup>) {
  t.db.seed("booking", { id: "dan", lodgeId: "lodge", memberId: "member-dan", createdAt: MAY, finalPriceCents: 0, status: "PAID", organiserSettled: true, parentBookingId: "organiser" });
  t.db.seed("payment", { id: "dan-pay", bookingId: "dan", source: "STRIPE", status: "SUCCEEDED", amountCents: 0, refundedAmountCents: 0 });
  t.charges.set("dan", { sold: 0, now: 0 });
  return t;
}

const moneyOf = (outcome: TrialGroupOutcome, id: string) => (outcome.kind === "GROUP_LEFT_OUT" || outcome.kind === "GROUP_NOTHING_PAID_FOR" ? undefined : outcome.joiners.find((joiner) => joiner.bookingId === id));

beforeEach(() => {
  legacy.backPostBooking.mockReset();
  legacy.locked.length = 0;
});

describe("one payment for the whole group", () => {
  it("$90.00 by card, one joiner cancelled and $22.50 sent back: one receipt on the paid day, both owe nothing, and the refund pays its own debt", async () => {
    const t = paidGroup().join("ana", 4_500).join("ben", 4_500).owed("ben", 2_250, LATER);
    const outcome = await t.run();
    expect(outcome, JSON.stringify(outcome)).toEqual({ kind: "GROUP_READY", settlementId: SETTLEMENT, organiserBookingId: "organiser", payments: [{ cents: 9_000, by: "card", which: "current" }], notes: [], acknowledgementsGone: [], joiners: [
      { bookingId: "ana", notes: [], money: { chargeCents: 4_500, receiptCents: 4_500, cardRefundCents: 0, handBackCents: 0, leftOwingCents: 0 } },
      { bookingId: "ben", notes: [], money: { chargeCents: 2_250, receiptCents: 4_500, cardRefundCents: 2_250, handBackCents: 0, leftOwingCents: 0 } },
    ] });
    expect(t.days()).toMatchObject({ [receiptKey]: "2026-05-20", [keys.refundObligation("cancellation", "ben")]: "2026-06-10", [keys.refund("re_ben_cancel")]: "2026-06-20" });
    expect(Object.values(t.days())).not.toContain("2026-07-01"); // the day of the run
    // Every record it can touch is locked, the organiser's own booking too.
    expect(legacy.locked).toEqual([["organiser", "ana", "ben"]]);
    expect(await t.run()).toMatchObject({ kind: "GROUP_ALREADY_POSTED", joiners: [{ bookingId: "ana" }, { bookingId: "ben" }] });
  });

  it("MUTATION: one joiner who cannot be proved leaves all $90.00 out, named with their own reason, and no receipt is posted", async () => {
    const t = paidGroup().join("ana", 4_500).join("ben", 4_500);
    t.unproved.set("ben", "UNPRICED_NIGHT");
    expect(await t.run()).toMatchObject({ kind: "GROUP_LEFT_OUT", reason: "GROUP_JOINER_LEFT_OUT", joiner: { bookingId: "ben", reason: "UNPRICED_NIGHT" },
      detail: "joiner ben's $45.00 place cannot be proved, so all $90.00 of the group is left out. UNPRICED_NIGHT: a night has no price", figures: [{ receivedCents: 4_500 }, { receivedCents: 4_500 }] });
    expect(t.receipts()).toEqual([]);
  });

  it("MUTATION: the database's own checks run once, after the last posting of every joiner, and what they refuse leaves the group out", async () => {
    const t = paidGroup().join("ana", 4_500).join("ben", 4_500).owed("ben", 2_250, LATER);
    const writesAtCheck: number[] = [];
    let refusal: Error | null = null;
    const tx = { ...t.db.tx, $executeRaw: async (sql: TemplateStringsArray, ...values: unknown[]) => {
      if (sql.join("") !== "SET CONSTRAINTS ALL IMMEDIATE") return t.db.tx.$executeRaw(sql, ...values);
      writesAtCheck.push(t.db.writes.length);
      if (refusal) throw refusal;
      return 0;
    } } as Prisma.TransactionClient;
    expect(await postGroupHistory(tx, SETTLEMENT, context)).toMatchObject({ kind: "GROUP_READY" });
    expect(writesAtCheck).toEqual([t.db.writes.length]);
    refusal = new Error("the journal does not balance");
    expect(await postGroupHistory(tx, SETTLEMENT, context)).toMatchObject({ kind: "GROUP_LEFT_OUT", reason: "JOURNAL_REFUSED", joiner: null,
      detail: "the database's own money checks refuse it at the final save: the journal does not balance" });
  });

  it("MUTATION: a card payment is dated by Stripe's stored record of it, not by the day the app was told", async () => {
    const t = paidGroup().join("ana", 4_500);
    t.db.seed("stripeBalanceTransactionEvidence", { id: "txn", type: "charge", amountCents: 4_500, currency: "nzd", paymentIntentId: "pi_first", stripeCreatedAt: new Date("2026-05-18T01:00:00.000Z") });
    expect(await t.run()).toMatchObject({ kind: "GROUP_READY" });
    expect(t.days()).toMatchObject({ [receiptKey]: "2026-05-18", [keys.groupCollect(SETTLEMENT, "ana")]: "2026-05-18" });
  });

  it("a joiner whose place is free is ready with the group that was paid for", async () => {
    const outcome = await freeJoiner(paidGroup().join("ana", 4_500)).run();
    expect(outcome, JSON.stringify(outcome)).toMatchObject({ kind: "GROUP_READY", joiners: [{ bookingId: "ana" }, { bookingId: "dan", money: { chargeCents: 0, receiptCents: 0, leftOwingCents: 0 } }] });
  });

  it("no stored paid day, shares that do not add up, and a payment with no joiner left are each left out", async () => {
    const undated = paidGroup().join("ana", 4_500);
    undated.settlement.paidAt = null;
    expect(await undated.run()).toMatchObject({ reason: "DATE_UNKNOWN", detail: "nothing stored says when the organiser paid" });
    const short = paidGroup().join("ana", 4_500);
    short.settlement.amountCents = 9_000;
    expect(await short.run()).toMatchObject({ reason: "GROUP_SHARES_DO_NOT_RECONCILE", gaps: [{ columnCents: 9_000, ledgerCents: 4_500, deltaCents: 4_500 }] });
    const empty = paidGroup();
    empty.settlement.amountCents = 9_000;
    expect(await empty.run()).toMatchObject({ reason: "GROUP_SHARES_DO_NOT_RECONCILE", detail: "the organiser paid, and no joiner they paid for is left" });
  });

  it("a joiner who has joined and is not paid for yet is no part of it", async () => {
    const t = paidGroup().join("ana", 4_500);
    t.db.seed("booking", { id: "new", lodgeId: "lodge", memberId: "member-new", organiserSettled: true, parentBookingId: "organiser" });
    t.db.seed("payment", { id: "new-pay", bookingId: "new", status: "PENDING", amountCents: 4_500 });
    expect(await t.run()).toMatchObject({ kind: "GROUP_READY", joiners: [{ bookingId: "ana" }] });
    expect(legacy.locked).toEqual([["organiser", "ana"]]);
  });

  it("$10.00 more, paid later on the organiser's extra invoice for one joiner: its own receipt, and the share is still $45.00", async () => {
    const t = paidGroup("INTERNET_BANKING").join("ana", 4_500).join("ben", 4_500);
    // As the app keeps it: the extra is added to the joiner's payment, and their share gets a row of its own.
    t.db.rows("payment", { bookingId: "ana" })[0]!.amountCents = 5_500;
    t.charges.set("ana", { sold: 5_500, now: 5_500 });
    t.db.seed("paymentTransaction", { id: "ana-share-row", paymentId: "ana-pay", source: "INTERNET_BANKING", kind: "PRIMARY", status: "SUCCEEDED", amountCents: 4_500, reason: ORGANISER_SHARE_RECEIPT_REASON, createdAt: LATER, insertionSeq: t.sequence() });
    t.db.seed("paymentTransaction", { id: "extra", paymentId: "ana-pay", source: "INTERNET_BANKING", kind: "ADDITIONAL", status: "SUCCEEDED", amountCents: 1_000, reason: ORGANISER_EXTRA_RECEIPT_REASON, xeroInvoiceId: "invoice-extra", createdAt: LATER, insertionSeq: t.sequence() });
    t.line("ana", "extra-line", { kind: "BANK_RECEIPT", anchorKind: "PAYMENT_TRANSACTION", anchorId: "extra", amountCents: 1_000 });
    const outcome = await t.run();
    expect(moneyOf(outcome, "ana"), JSON.stringify(outcome)).toMatchObject({ money: { chargeCents: 5_500, receiptCents: 5_500, leftOwingCents: 0 }, notes: [{ kind: "DAY_NOT_PROVED", cents: 1_000 }] });
    // Xero told the app of both: the day either arrived is not proved.
    expect(outcome).toMatchObject({ kind: "GROUP_READY", notes: [{ kind: "DAY_NOT_PROVED", cents: 9_000 }] });
    expect(t.receipts()).toHaveLength(2);
  });

  /** $10.00 of a $30.00 grant spent on ana's place, which was sold for $55.00 and the organiser paid $45.00 of. */
  const withCredit = (approval: Record<string, unknown> = {}) => {
    const t = paidGroup().join("ana", 4_500).join("ben", 4_500);
    t.charges.set("ana", { sold: 5_500, now: 5_500 });
    t.db.seed("adminCreditAdjustmentRequest", { id: "request", memberId: "member-ana", status: "APPROVED", amountCents: 3_000, description: "Goodwill", requestedById: "asker", grantAccount: "GOODWILL", ...approval });
    t.db.seed("memberCredit", { id: "grant", memberId: "member-ana", type: "ADMIN_ADJUSTMENT", amountCents: 3_000, description: "Goodwill", approvalRequestId: "request", requestedById: "asker", approvedById: "officer", createdAt: MAY });
    t.db.seed("memberCredit", { id: "spend", memberId: "member-ana", type: "BOOKING_APPLIED", amountCents: -1_000, appliedToBookingId: "ana", description: "Applied", createdAt: MAY });
    return t;
  };
  const tryCredit = async (t: ReturnType<typeof withCredit>, bookingId: string) => {
    const findings = noFindings();
    for (;;) {
      const held = Object.fromEntries(Object.entries(t.db.tables).map(([model, rows]) => [model, [...rows]]));
      const tried = await postCreditSubject(t.db.tx, { bookingId }, findings, context);
      const applied = (eventKey: string) => t.db.rows("memberMoneyApplication", { journal: { is: { event: { is: { eventKey } } } } }).reduce((sum, row) => sum + Number(row.amountCents), 0);
      const collected = { ana: applied(keys.groupCollect(SETTLEMENT, "ana")), ben: applied(keys.groupCollect(SETTLEMENT, "ben")), credit: applied(keys.credit("spend")) };
      for (const [model, rows] of Object.entries(held)) t.db.tables[model]!.splice(0, Infinity, ...rows);
      if (tried.kind === "JUDGED") return { outcomes: tried.outcomes, collected };
    }
  };

  it("a joiner's account credit is posted with the whole group, whoever is asked for, and the organiser's money collects what it left", async () => {
    const { outcomes, collected } = await tryCredit(withCredit(), "ben");
    expect(outcomes, JSON.stringify(outcomes)).toMatchObject([{ kind: "GROUP_READY", joiners: [{ bookingId: "ana", money: { chargeCents: 5_500, receiptCents: 4_500, leftOwingCents: 0, credit: { spentCents: 1_000, givenBackCents: 0 } } }, { bookingId: "ben" }] },
      { kind: "CREDIT_READY", memberId: "member-ana", ledgerCents: 2_000, appCents: 2_000 }]);
    expect(collected).toEqual({ ana: 4_500, ben: 4_500, credit: 1_000 });
  });

  it("MUTATION: a joiner's credit that cannot be proved leaves the whole group out, and on its own the group is never ready without it", async () => {
    const { outcomes } = await tryCredit(withCredit({ description: " " }), "ana");
    expect(outcomes, JSON.stringify(outcomes)).toMatchObject([{ kind: "GROUP_LEFT_OUT", reason: "GROUP_JOINER_LEFT_OUT", joiner: { bookingId: "ana", reason: "CREDIT_LEFT_OUT" }, figures: [{ bookingId: "ana" }, { bookingId: "ben" }] },
      { kind: "CREDIT_LEFT_OUT", ledgerCents: 0, appCents: 2_000, rows: [{ creditId: "grant", reason: "incomplete approval" }, { creditId: "spend", reason: "older unposted lot" }] }]);
    expect(await withCredit().run()).toMatchObject({ kind: "GROUP_LEFT_OUT", joiner: { bookingId: "ana", reason: "JOURNAL_WOULD_NOT_PASS" }, detail: expect.stringContaining("account credit the journal does not hold") });
  });

  it("MUTATION: one joiner's credit that does not match the app leaves the group out, and the other joiner's spend on it is not called ready", async () => {
    const t = withCredit();
    t.charges.set("ben", { sold: 5_000, now: 5_000 });
    t.db.seed("adminCreditAdjustmentRequest", { id: "request-ben", memberId: "member-ben", status: "APPROVED", amountCents: 500, description: "Goodwill", requestedById: "asker", grantAccount: "GOODWILL" });
    t.db.seed("memberCredit", { id: "grant-ben", memberId: "member-ben", type: "ADMIN_ADJUSTMENT", amountCents: 500, description: "Goodwill", approvalRequestId: "request-ben", requestedById: "asker", approvedById: "officer", createdAt: MAY });
    t.db.seed("memberCredit", { id: "spend-ben", memberId: "member-ben", type: "BOOKING_APPLIED", amountCents: -500, appliedToBookingId: "ben", description: "Applied", createdAt: MAY });
    await postMemberCreditGrant(t.db.tx, memberMoneyTestContext(), { rule: "R11", classification: "officer", memberId: "member-ana", memberCreditId: "grant", cents: 2_900, reason: "Goodwill", approval: { requestId: "request", requesterId: "asker", approverId: "officer", reason: "Goodwill" } });
    const { outcomes } = await tryCredit(t, "ana");
    expect(outcomes, JSON.stringify(outcomes)).toMatchObject([{ kind: "GROUP_LEFT_OUT" },
      { kind: "CREDIT_LEFT_OUT", memberId: "member-ana", problems: expect.arrayContaining(["credit row grant is $30.00, and the journal holds $29.00 for it"]) },
      { kind: "CREDIT_LEFT_OUT", memberId: "member-ben", problems: [], rows: [{ creditId: "spend-ben", reason: "booking left out" }] }]);
  });

  it("a group that cannot be proved takes its joiners' credit with it", async () => {
    const t = withCredit();
    t.unproved.set("ben", "UNPRICED_NIGHT");
    const { outcomes } = await tryCredit(t, "ana");
    expect(outcomes, JSON.stringify(outcomes)).toMatchObject([{ kind: "GROUP_LEFT_OUT", joiner: { bookingId: "ben", reason: "UNPRICED_NIGHT" } },
      { kind: "CREDIT_LEFT_OUT", ledgerCents: 3_000, appCents: 2_000, rows: [{ creditId: "spend", reason: "booking left out", waitsFor: `group ${SETTLEMENT}` }] }]);
  });
});

describe("money that went back", () => {
  it("$10.00 and then $17.50: each refund pays the debt of its own amount", async () => {
    const t = paidGroup().join("ana", 4_500).owed("ana", 1_000, JUNE, "edit").owed("ana", 1_750, LATER);
    expect(await t.run()).toMatchObject({ kind: "GROUP_READY", joiners: [{ notes: [], money: { chargeCents: 1_750, cardRefundCents: 2_750, leftOwingCents: 0 } }] });
    const paidBy = (refund: string) => t.db.rows("memberMoneyApplication", { journal: { is: { event: { is: { eventKey: keys.refund(refund) } } } } }).map((row) => t.db.rows("memberMoneyObligation", { id: row.obligationId })[0]!.obligationKey);
    expect(paidBy("re_ana_edit")).toEqual([keys.refundObligation("modification", "edit")]);
    expect(paidBy("re_ana_cancel")).toEqual([keys.refundObligation("cancellation", "ana")]);
  });

  it("MUTATION: two of one amount, a debt closed with no refund recorded, or a refund with no debt is never paired by guess", async () => {
    const equal = paidGroup().join("ana", 4_500).owed("ana", 1_500, JUNE, "edit").owed("ana", 1_500, LATER);
    expect(await equal.run()).toMatchObject({ kind: "GROUP_LEFT_OUT", reason: "GROUP_REFUND_NOT_RECORDED", detail: "joiner ana: no record says which card refund paid which debt: $15.00 and $15.00 owed back and closed, $15.00 and $15.00 refunded", joiner: null });
    const unrecorded = paidGroup().join("ana", 4_500).owed("ana", 1_500, JUNE, "edit").owed("ana", 1_000, LATER);
    unrecorded.db.tables.paymentRefund!.splice(1, 1);
    expect(await unrecorded.run()).toMatchObject({ reason: "GROUP_REFUND_NOT_RECORDED", detail: expect.stringContaining("$10.00 and $15.00 owed back and closed, $15.00 refunded") });
  });

  it("MUTATION: a refund the journal already holds, of a debt from before it, is said as refunded and never as none", async () => {
    const t = paidGroup().join("ana", 4_500).owed("ana", 1_500, LATER, "edit");
    t.db.seed("memberMoneyEvent", { id: "live-refund", eventKey: keys.refund("re_ana_edit"), kind: "REFUND", effectiveAt: LATER });
    expect(await t.run()).toMatchObject({ kind: "GROUP_LEFT_OUT", reason: "GROUP_REFUND_NOT_RECORDED",
      detail: "joiner ana: no record says which card refund paid which debt: $15.00 owed back and closed, $15.00 refunded, $15.00 of it in the journal already" });
  });

  it("a refund still to send is owed, and its debt is paid by nothing", async () => {
    const t = paidGroup().join("ana", 4_500).owed("ana", 1_500, null);
    expect(await t.run()).toMatchObject({ kind: "GROUP_READY", joiners: [{ money: { chargeCents: 3_000, cardRefundCents: 0, leftOwingCents: 0 }, notes: [{ kind: "REFUND_STILL_OWED", cents: 1_500 }] }] });
  });

  it("one old combined refund has no record for each joiner, sent or not", async () => {
    const t = paidGroup().join("ana", 4_500).join("ben", 4_500);
    t.settlement.refundPlan = { ana: 2_250, ben: 2_250 };
    expect(await t.run()).toMatchObject({ reason: "GROUP_REFUND_NOT_RECORDED", detail: "$45.00 is still to go back in one old combined refund, with no refund record for each joiner" });
    t.settlement.status = "PARTIALLY_REFUNDED";
    expect(await t.run()).toMatchObject({ reason: "GROUP_REFUND_NOT_RECORDED", detail: "$45.00 went back in one old combined refund, with no refund record for each joiner" });
    // #5631: one Stuck States divided afresh is the same $45.00, whatever split it replaced.
    t.settlement.refundPlan = serializeDividedRefundPlan(new Map([["ana", 3_000], ["ben", 1_500]]), { ana: 1_500, ben: 1_500, cy: 1_500 });
    expect(await t.run()).toMatchObject({ reason: "GROUP_REFUND_NOT_RECORDED", detail: "$45.00 went back in one old combined refund, with no refund record for each joiner" });
  });

  it("the organiser's bank hand-back: still owed while its record is open, paid on the day it was completed", async () => {
    const cancelled = (completedAt: Date | null) => paidGroup("INTERNET_BANKING").join("ana", 4_500).bankRefundLine("ana", 2_250).handBack({ ana: 2_250 }, completedAt);
    expect(await cancelled(null).run()).toMatchObject({ kind: "GROUP_READY", joiners: [{ notes: [{ kind: "REFUND_STILL_OWED", cents: 2_250 }], money: { handBackCents: 0, leftOwingCents: 0 } }] });
    const paid = cancelled(LATER);
    expect(await paid.run()).toMatchObject({ kind: "GROUP_READY", joiners: [{ notes: [], money: { chargeCents: 2_250, handBackCents: 2_250, leftOwingCents: 0 } }] });
    expect(Object.entries(paid.days()).filter(([key]) => key.startsWith("hand-back")).map(([, day]) => day)).toEqual(["2026-06-20"]);
  });

  it("a bank refund the organiser's hand-back records do not name, joiner by joiner and to the cent, leaves the group out", async () => {
    const cancelled = () => paidGroup("INTERNET_BANKING").join("ana", 4_500).join("ben", 4_500).bankRefundLine("ana", 2_250).bankRefundLine("ben", 2_250);
    expect(await cancelled().run()).toMatchObject({ reason: "GROUP_REFUND_NOT_RECORDED", detail: "$45.00 went back to the organiser by bank transfer, and the hand-back records name $0.00 of it by joiner" });
    expect(await cancelled().handBack({ ana: 4_500 }, LATER).run()).toMatchObject({ reason: "GROUP_REFUND_NOT_RECORDED", gaps: [{ columnCents: 4_500, ledgerCents: 4_500 }] });
  });

  it("an organiser's cancel dates a joiner by its REFUNDED event, and no other refund does", async () => {
    const t = paidGroup().join("ana", 4_500);
    t.db.seed("bookingEvent", { id: "other", bookingId: "ana", type: "REFUNDED", reason: "Another refund", occurredAt: LATER });
    expect(await readCancellationEvent(t.db.tx, "ana")).toBeNull();
    t.db.seed("bookingEvent", { id: "cancel", bookingId: "ana", type: "REFUNDED", reason: GROUP_CANCEL_SETTLED_REFUND_EVENT_REASON, occurredAt: JUNE });
    expect(await readCancellationEvent(t.db.tx, "ana")).toMatchObject({ occurredAt: JUNE });
  });
});

describe("a group paid, given back whole and paid again", () => {
  /** $90.00 by card for Ana and Ben, all sent back; the first payment's history is in the journal unless it was lost. */
  async function firstPayment(journalled: boolean) {
    const t = paidGroup().join("ana", 4_500).join("ben", 4_500);
    if (journalled) expect(await t.run()).toMatchObject({ kind: "GROUP_READY" });
    for (const id of ["ana", "ben"]) t.owed(id, 4_500, JUNE);
    return t;
  }

  it.each([["card", { card: "pi_second" }, keys.groupCardReceipt(SETTLEMENT, "pi_second")], ["bank transfer", { invoice: "inv-2" }, keys.groupBankReceipt(SETTLEMENT, "inv-2")]] as const)(
    "then by %s: the second payment has its own receipt on its own day, for its own joiner", async (by, payment, second) => {
      const t = await firstPayment(true);
      t.paidAgain(payment).join("cy", 4_500);
      const outcome = await t.run();
      expect(outcome, JSON.stringify(outcome)).toMatchObject({ kind: "GROUP_READY", payments: [{ cents: 9_000, by: "card", which: "earlier" }, { cents: 4_500, by, which: "current" }] });
      expect(t.days()).toMatchObject({ [receiptKey]: "2026-05-20", [second]: "2026-06-20" });
      expect(moneyOf(outcome, "ana")).toMatchObject({ money: { receiptCents: 4_500, cardRefundCents: 4_500, leftOwingCents: 0 } });
      expect(moneyOf(outcome, "cy")).toMatchObject({ money: { receiptCents: 4_500, cardRefundCents: 0, leftOwingCents: 0 } });
    });

  it("the second asked for and not paid yet has no receipt, and its joiner is no part of the group", async () => {
    const t = await firstPayment(true);
    t.paidAgain({ card: "pi_second" }, "PENDING");
    t.settlement.amountCents = 4_500;
    expect(await t.run()).toMatchObject({ kind: "GROUP_READY", payments: [{ which: "earlier" }, { cents: 4_500, by: "card", which: "not paid yet" }], joiners: [{ bookingId: "ana" }, { bookingId: "ben" }] });
    expect(t.receipts()).toEqual([receiptKey]);
  });

  it("MUTATION: the second made too late for anyone and given back: the first is still right, and the second has no receipt", async () => {
    const t = await firstPayment(true);
    t.paidAgain({ card: "pi_late" }, "PENDING"); // the webhook then marks it refunded, and leaves the first payment's day
    Object.assign(t.settlement, { amountCents: 4_500, status: "REFUNDED" });
    const outcome = await t.run();
    expect(outcome, JSON.stringify(outcome)).toMatchObject({ kind: "GROUP_READY", payments: [{ cents: 9_000, which: "earlier" }, { cents: 4_500, by: "card", which: "paid for nobody" }] });
    expect(t.receipts()).toEqual([receiptKey]);
    // A joiner whose place is free was not what that payment was for.
    expect(await freeJoiner(t).run()).toMatchObject({ payments: [{ cents: 9_000, which: "earlier" }, { cents: 4_500, which: "paid for nobody" }], kind: "GROUP_READY" });
  });

  it("MUTATION: the only payment made too late, with one joiner whose place is free: nothing of it is wrong", async () => {
    const t = freeJoiner(paidGroup());
    Object.assign(t.settlement, { amountCents: 9_000, status: "REFUNDED", paidAt: null });
    const outcome = await t.run();
    expect(outcome, JSON.stringify(outcome)).toMatchObject({ kind: "GROUP_READY", payments: [{ cents: 9_000, which: "paid for nobody" }], joiners: [{ bookingId: "dan" }] });
    expect(t.receipts()).toEqual([]);
  });

  it("the only payment made too late for anyone and given back: nothing to post; with a paid day of its own it is left out", async () => {
    const t = paidGroup();
    Object.assign(t.settlement, { amountCents: 9_000, status: "REFUNDED", paidAt: null });
    expect(await t.run()).toEqual({ kind: "GROUP_NOTHING_PAID_FOR", settlementId: SETTLEMENT, organiserBookingId: "organiser", payments: [{ cents: 9_000, by: "card", which: "paid for nobody" }] });
    t.settlement.paidAt = MAY;
    expect(await t.run()).toMatchObject({ kind: "GROUP_LEFT_OUT", reason: "GROUP_SHARES_DO_NOT_RECONCILE" });
  });

  it("the first payment not in the journal: both payments said in dollars, and nothing posted", async () => {
    const t = await firstPayment(false);
    t.paidAgain({ invoice: "inv-2" }).join("cy", 4_500);
    const writes = t.db.writes.length;
    expect(await t.run()).toMatchObject({ kind: "GROUP_LEFT_OUT", reason: "GROUP_PAID_AGAIN", detail: "paid $90.00 by card, refunded, then $45.00 by bank transfer. The $90.00 payment is not in the journal", joiner: null });
    expect(t.db.writes.length).toBe(writes);
  });

  it("MUTATION: a receipt under the settlement's plain key is the payment its cash leg names, so the first is still missing", async () => {
    // The second payment was journalled first, when its joiner was all the journal knew, and so took the plain key.
    const t = paidGroup();
    t.paidAgain({ card: "pi_second" }).join("cy", 4_500);
    expect(await t.run()).toMatchObject({ kind: "GROUP_READY" });
    expect(t.receipts()).toEqual([receiptKey]);
    t.settlement.stripePaymentIntentId = "pi_first";
    t.join("ana", 4_500).owed("ana", 4_500, JUNE);
    Object.assign(t.settlement, { stripePaymentIntentId: "pi_second", amountCents: 4_500 });
    expect(await t.run()).toMatchObject({ kind: "GROUP_LEFT_OUT", reason: "GROUP_PAID_AGAIN", detail: "paid $45.00 by card, refunded, then $45.00 by card. The $45.00 payment is not in the journal" });
  });
});
