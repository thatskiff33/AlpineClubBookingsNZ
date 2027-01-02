import { beforeEach, describe, expect, it, vi } from "vitest";
import logger from "@/lib/logger";
import {
  clearCoveredVoidedCharge,
  closeSubscriptionCharge,
  lockSubscriptionChargesOfMembers,
  postHeldSubscriptionManualReceipt,
  postJoiningFee,
  postJoiningFeeXeroReceipt,
  postSubscriptionCharge,
  postSubscriptionExemption,
  postSubscriptionManualReceipt,
  postSubscriptionXeroReceipt,
  restoreClearedVoidedCharge,
  reverseJoiningFeeXeroReceipt,
  reverseJoiningFeeXeroReceiptsOfVoid,
  reverseSubscriptionManualReceipt,
  reverseSubscriptionXeroReceipt,
  reverseSubscriptionXeroReceiptsOfVoid,
  topUpSubscriptionManualReceipt,
  voidedChargeBooks,
  waiveSubscriptionCharge,
  type BookingJournalContext,
} from "@/lib/member-money/doors";
import { memberMoneyEventKeys as keys, readSubscriptionHeldCents } from "@/lib/member-money";
import { requireCalendarDate } from "@/lib/club-time";
import { MemberMoneyMemoryDb } from "./support/member-money-memory-db";
import { memberMoneyTestContext } from "./support/member-money-fixtures";

/**
 * #4519 (Ledger M7): what the subscription doors decide, on the in-memory journal
 * with the real plan builder and store: what they refuse, what they cap, and the
 * postings each leaves. `member-money-subscriptions.realdb.test.ts` proves the
 * same doors against PostgreSQL's deferred checks and locks.
 */
const context = memberMoneyTestContext();
const INACTIVE: BookingJournalContext = { inactive: "unusable-currency", detail: "test" };
const CREATED = new Date("2026-06-30T12:00:00Z");
const PAID_AT = new Date("2026-06-21T02:00:00Z");
const SAM = "sam";
let db: MemberMoneyMemoryDb;
beforeEach(() => {
  db = new MemberMoneyMemoryDb();
  // As the doors that take revenue back require of their callers.
  db.globalLockHeld = true;
  vi.restoreAllMocks();
});

const facts = (chargeId: string, components: number[], memberId = SAM) => ({
  chargeId, recipientMemberId: memberId, billingBasis: "PER_MEMBER", chargedAmountCents: components.reduce((sum, c) => sum + c, 0), coveredSubscriptionIds: [`${chargeId}-s`],
  components: components.map((c, index) => ({ id: `k${index}`, label: `Part ${index}`, chargedAmountCents: c })),
});
/** A charge row; `bill` posts its R18 as well. */
function row(chargeId: string, components: number[], memberId = SAM) {
  db.seed("membershipSubscriptionCharge", { id: chargeId, recipientMemberId: memberId });
  db.seed("membershipSubscriptionChargeComponent", ...components.map((_, index) => ({ id: `k${index}`, chargeId, sortOrder: index })));
  return facts(chargeId, components, memberId);
}
const confirm = (charge: ReturnType<typeof facts>, voidedChargeIds: string[] = []) => postSubscriptionCharge(db.tx, context, { facts: charge, createdAt: CREATED, voidedChargeIds });
async function bill(chargeId: string, components: number[], memberId = SAM) {
  expect(await confirm(row(chargeId, components, memberId))).toBe("posted");
}
const xero = (chargeId: string, paymentId: string, amountCents: number, over: { currency?: string; paidOn?: null } = {}) => postSubscriptionXeroReceipt(db.tx, context, {
  chargeId, tenantId: "t", paymentId, invoiceId: "inv", amountCents, currency: over.currency ?? "NZD", paidOn: over.paidOn === null ? null : requireCalendarDate("2026-06-20") });
const xeroGone = (chargeId: string, paymentId: string) => reverseSubscriptionXeroReceipt(db.tx, context, { chargeId, tenantId: "t", paymentId });
const mark = (chargeId: string) => postSubscriptionManualReceipt(db.tx, context, { chargeId, paidAt: PAID_AT, actorMemberId: "officer" });
const unmark = (chargeId: string) => reverseSubscriptionManualReceipt(db.tx, context, { chargeId, actorMemberId: "officer" });
const topUp = (chargeId: string) => topUpSubscriptionManualReceipt(db.tx, context, { chargeId });
const clear = (chargeId: string) => clearCoveredVoidedCharge(db.tx, context, { chargeId });
const restore = (chargeId: string) => restoreClearedVoidedCharge(db.tx, context, { chargeId });
const booksOf = async (chargeId: string) => (await voidedChargeBooks(db.tx, [chargeId])).get(chargeId);
const waive = (chargeId: string, participantId: string, cents: number | "unpaid") => waiveSubscriptionCharge(db.tx, context, { chargeId, waiver: { kind: "cancellation", participantId }, cents });

/** The one event's legs, in the order posted, each as account, side, cents and member; undefined when it was never posted. */
function postingOf(eventKey: string) {
  const event = db.rows("memberMoneyEvent", { eventKey })[0];
  const journal = event && db.rows("memberMoneyJournal", { eventId: event.id as string })[0];
  return journal && db.rows("memberMoneyLine", { journalId: journal.id as string }).map((l) => [l.account, l.side, l.amountCents, l.memberId]);
}
const events = () => db.tables.memberMoneyEvent!.length;
const signed = (rows: Record<string, unknown>[], positive: string) => rows.reduce((sum, r) => sum + (r.side === positive ? 1 : -1) * ((r.grossCents ?? r.amountCents) as number), 0);
const balance = (memberId = SAM) => signed(db.rows("memberMoneyLine", { account: "MEMBER_RECEIVABLE", memberId }), "DEBIT");
const live = (chargeId: string) => signed(db.rows("memberMoneyLine", { account: "SUBSCRIPTION_REVENUE", chargeIdentity: { startsWith: `subscription:${chargeId}:` } }), "CREDIT");
const cash = (account: "BANK" | "CASH") => signed(db.rows("memberMoneyLine", { account }), "DEBIT");
/** What the charge's obligations have collected. */
function collected(chargeId: string) {
  const owed = new Set(db.rows("memberMoneyObligation", { obligationKey: { startsWith: keys.subscriptionCharge(chargeId) } }).map((o) => o.id));
  return db.tables.memberMoneyApplication!.filter((a) => owed.has(a.obligationId)).reduce((sum, a) => sum + (a.reversesApplicationId ? -1 : 1) * (a.amountCents as number), 0);
}
const held = async (chargeId: string) => (await readSubscriptionHeldCents(db.tx, [chargeId])).get(chargeId) ?? 0;
/** A merge as `member-merge.ts` leaves it: the charge names the survivor, and the balance has moved. */
async function merged(chargeId: string, from: string, to: string) {
  const { postMemberMergeTransfer } = await import("@/lib/member-money/doors");
  db.rows("membershipSubscriptionCharge", { id: chargeId })[0]!.recipientMemberId = to;
  await postMemberMergeTransfer(db.tx, context, { fromMemberId: from, toMemberId: to, actorMemberId: to });
}

describe("what posts nothing (#4519)", () => {
  it("a club whose journal is paused posts nothing at any door", async () => {
    const charge = row("c", [11_500]);
    const at = { chargeId: "c" };
    expect(await postSubscriptionCharge(db.tx, INACTIVE, { facts: charge, createdAt: CREATED })).toBe("journal-inactive");
    await postSubscriptionExemption(db.tx, INACTIVE, { subscriptionId: "s" });
    expect([
      await postJoiningFee(db.tx, INACTIVE, { memberId: SAM, feeAmountCents: 2_300, chargedAt: CREATED }),
      await postSubscriptionManualReceipt(db.tx, INACTIVE, { ...at, paidAt: PAID_AT }),
      await postHeldSubscriptionManualReceipt(db.tx, INACTIVE, { ...at, paidAt: PAID_AT }),
      await topUpSubscriptionManualReceipt(db.tx, INACTIVE, at),
      await reverseSubscriptionManualReceipt(db.tx, INACTIVE, at),
      await postSubscriptionXeroReceipt(db.tx, INACTIVE, { ...at, tenantId: "t", paymentId: "p", invoiceId: "i", amountCents: 100, currency: "NZD", paidOn: null }),
      await reverseSubscriptionXeroReceipt(db.tx, INACTIVE, { ...at, tenantId: "t", paymentId: "p" }),
      await reverseSubscriptionXeroReceiptsOfVoid(db.tx, INACTIVE, { ...at, invoiceId: "inv" }),
    ]).toEqual([false, false, false, false, false, false, false, false]);
    expect(await closeSubscriptionCharge(db.tx, INACTIVE, at)).toEqual({ heldCents: 0 });
    expect([await clearCoveredVoidedCharge(db.tx, INACTIVE, at), await restoreClearedVoidedCharge(db.tx, INACTIVE, at)]).toEqual([0, 0]);
    expect(await waiveSubscriptionCharge(db.tx, INACTIVE, { ...at, waiver: { kind: "cancellation", participantId: "p" }, cents: "unpaid" })).toBe(0);
    expect(events()).toBe(0);
  });

  it("no later event invents an R18 the journal never held, or one posted as ZERO", async () => {
    row("old", [11_500]);
    await postSubscriptionCharge(db.tx, context, { facts: { ...row("free", []), billingBasis: "NO_INVOICE" }, createdAt: CREATED });
    const before = events();
    for (const chargeId of ["old", "free"]) {
      expect([await xero(chargeId, "p", 11_500), await mark(chargeId), await postHeldSubscriptionManualReceipt(db.tx, context, { chargeId, paidAt: PAID_AT }), await topUp(chargeId), await unmark(chargeId), await xeroGone(chargeId, "p")])
        .toEqual([false, false, false, false, false, false]);
      expect(await waive(chargeId, chargeId, "unpaid")).toBe(0);
      expect(await closeSubscriptionCharge(db.tx, context, { chargeId })).toEqual({ heldCents: 0 });
      expect([await clear(chargeId), await restore(chargeId), await booksOf(chargeId)]).toEqual([0, 0, undefined]);
    }
    expect(events()).toBe(before);
  });

  it("a payment in another currency is not posted, and says so", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    await bill("c", [11_500]);
    expect(await xero("c", "aud", 11_500, { currency: "AUD" })).toBe(false);
    expect([balance(), cash("BANK")]).toEqual([11_500, 0]);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ currency: "AUD", paymentId: "aud" }), expect.stringContaining("another currency"));
  });

  it("a paid charge takes no hand payment, a let-off one no more let off, and an unpaid one nothing to top up", async () => {
    await bill("c", [11_500]);
    await xero("c", "p", 11_500);
    expect([await mark("c"), await topUp("c"), await waive("c", "p1", "unpaid")]).toEqual([false, false, 0]);
    await bill("d", [9_200]);
    expect(await topUp("d")).toBe(false);
    expect(await waive("d", "p2", "unpaid")).toBe(9_200);
    expect([await mark("d"), await waive("d", "p3", 100)]).toEqual([false, 0]);
    expect(cash("CASH")).toBe(0);
  });
});

describe("a bill, once (#4519)", () => {
  it("R18 posts its components with their GST, and a repeat posts nothing", async () => {
    const charge = row("c", [10_000, 1_500]);
    expect([await confirm(charge), await confirm(charge)]).toEqual(["posted", "already-posted"]);
    expect(postingOf(keys.subscriptionCharge("c"))).toEqual([
      ["MEMBER_RECEIVABLE", "DEBIT", 11_500, SAM], ["SUBSCRIPTION_REVENUE", "CREDIT", 8_696, null], ["GST_PAYABLE", "CREDIT", 1_304, null],
      ["SUBSCRIPTION_REVENUE", "CREDIT", 1_304, null], ["GST_PAYABLE", "CREDIT", 196, null],
    ]);
    expect([balance(), live("c")]).toEqual([11_500, 11_500]);
  });

  it("an exemption is one ZERO and a joining fee one charge, whatever the fee says later", async () => {
    await postSubscriptionExemption(db.tx, context, { subscriptionId: "s" });
    await postSubscriptionExemption(db.tx, context, { subscriptionId: "s" });
    expect(postingOf(keys.subscriptionExemption("s"))).toEqual([]);
    expect([await postJoiningFee(db.tx, context, { memberId: SAM, feeAmountCents: 2_300, chargedAt: CREATED }), await postJoiningFee(db.tx, context, { memberId: SAM, feeAmountCents: 9_900, chargedAt: CREATED })]).toEqual([true, false]);
    expect(postingOf(keys.joiningFee(SAM))).toEqual([["MEMBER_RECEIVABLE", "DEBIT", 2_300, SAM], ["JOINING_FEE_REVENUE", "CREDIT", 2_000, null], ["GST_PAYABLE", "CREDIT", 300, null]]);
    expect(events()).toBe(2);
  });

  it("a re-bill takes the voided, unpaid bill out exactly, and what is left of one partly let off", async () => {
    await bill("old", [11_500]);
    expect(await confirm(row("new", [9_200]), ["old", "new", "never-posted"])).toBe("posted");
    expect([live("old"), live("new"), balance()]).toEqual([0, 9_200, 9_200]);
    await waive("new", "p", 2_300);
    expect(await confirm(row("third", [11_500]), ["old", "new"])).toBe("posted");
    expect(postingOf(keys.subscriptionWithdrawn("new"))).toContainEqual(["MEMBER_RECEIVABLE", "CREDIT", 6_900, SAM]);
    expect([live("new"), live("third"), balance()]).toEqual([0, 11_500, 11_500]);
    // Let off whole: nothing is left to take out.
    await waive("third", "p2", "unpaid");
    expect(await confirm(row("fourth", [100]), ["third"])).toBe("posted");
    expect(postingOf(keys.subscriptionWithdrawn("third"))).toBeUndefined();
    expect(balance()).toBe(100);
  });

  it("a voided bill that keeps a payment is not replaced: nothing moves, and it says so", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    await bill("old", [11_500]);
    await xero("old", "p", 5_000);
    const before = events();
    expect(await confirm(row("new", [9_200]), ["old"])).toBe("voided-charge-paid");
    expect([events(), live("old"), balance(), postingOf(keys.subscriptionCharge("new"))]).toEqual([before, 11_500, 6_500, undefined]);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ voidedChargeIds: ["old"] }), expect.any(String));
  });

  it("refuses to take revenue back without the global lock", async () => {
    await bill("old", [11_500]);
    db.globalLockHeld = false;
    await expect(confirm(row("new", [9_200]), ["old"])).rejects.toThrow(/global advisory key 1/);
    await expect(waive("old", "p", 100)).rejects.toThrow(/global advisory key 1/);
  });
});

describe("payments, and what they pay (#4519)", () => {
  it("each payment posts whole and collects no more than is owed", async () => {
    await bill("c", [11_500]);
    expect([await xero("c", "a", 5_000), await xero("c", "a", 5_000), await xero("c", "b", 8_000, { paidOn: null })]).toEqual([true, false, true]);
    expect(postingOf(keys.subscriptionXeroReceipt("t", "b"))).toEqual([["BANK", "DEBIT", 8_000, null], ["MEMBER_RECEIVABLE", "CREDIT", 8_000, SAM]]);
    expect([cash("BANK"), collected("c"), await held("c"), balance()]).toEqual([13_000, 11_500, 1_500, -1_500]);
  });

  it("a hand payment is for what is unpaid; unmarking takes it back and marking again is a new receipt", async () => {
    await bill("c", [11_500]);
    await xero("c", "a", 5_000);
    expect([await mark("c"), await mark("c")]).toEqual([true, false]);
    expect(postingOf(keys.subscriptionManualReceipt("c"))).toEqual([["CASH", "DEBIT", 6_500, null], ["MEMBER_RECEIVABLE", "CREDIT", 6_500, SAM]]);
    expect([await unmark("c"), await unmark("c"), cash("CASH"), balance()]).toEqual([true, false, 0, 6_500]);
    expect([await mark("c"), cash("CASH"), balance()]).toEqual([true, 6_500, 0]);
    // Xero's own answer takes a mark out too, and names nobody.
    expect(await reverseSubscriptionManualReceipt(db.tx, context, { chargeId: "c" })).toBe(true);
    expect(db.tables.memberMoneyEvent!.at(-1)).toMatchObject({ origin: "XERO", actorMemberId: null });
  });

  it("a deleted payment's place is taken by the cash already held, in as many parts as it takes", async () => {
    await bill("c", [11_500]);
    await xero("c", "a", 10_000);
    await xero("c", "b", 4_000);
    await xero("c", "d", 9_000);
    expect([collected("c"), await held("c")]).toEqual([11_500, 11_500]);
    expect([await xeroGone("c", "a"), await xeroGone("c", "a")]).toEqual([true, false]);
    expect([collected("c"), await held("c"), balance()]).toEqual([11_500, 1_500, -1_500]);
    await xeroGone("c", "b");
    expect([collected("c"), await held("c"), balance()]).toEqual([9_000, 0, 2_500]);
    await xeroGone("c", "d");
    expect([collected("c"), cash("BANK"), balance()]).toEqual([0, 0, 11_500]);
  });

  it("unmarking lets cash from Xero that was held pay the bill instead", async () => {
    await bill("c", [11_500]);
    await mark("c");
    await xero("c", "late", 11_500);
    expect(await held("c")).toBe(11_500);
    await unmark("c");
    expect([collected("c"), await held("c"), balance()]).toEqual([11_500, 0, 0]);
  });

  it("a hand mark is topped up to the whole bill once the payment beside it is gone, on the mark's day, and an unmark takes back both", async () => {
    await bill("c", [11_500]);
    await xero("c", "a", 5_000);
    await mark("c");
    expect(await topUp("c")).toBe(false);
    await xeroGone("c", "a");
    expect([await topUp("c"), await topUp("c")]).toEqual([true, false]);
    expect([cash("CASH"), cash("BANK"), collected("c"), balance()]).toEqual([11_500, 0, 11_500, 0]);
    const receipts = db.rows("memberMoneyEvent", { kind: "RECEIPT", eventKey: { startsWith: keys.subscriptionManualReceipt("c") } });
    expect(receipts.map((event) => [event.effectiveAt, event.actorMemberId])).toEqual([[PAID_AT, "officer"], [PAID_AT, "officer"]]);
    await unmark("c");
    expect([cash("CASH"), collected("c"), balance()]).toEqual([0, 0, 11_500]);
    expect([await mark("c"), cash("CASH")]).toEqual([true, 11_500]);
  });

  it("a void takes out every payment its invoice had and leaves the debt, the hand payment and another bill alone", async () => {
    await bill("c", [11_500]);
    await bill("other", [9_200]);
    await xero("c", "a", 3_000);
    await xero("c", "b", 2_000);
    await xero("other", "o", 9_200);
    await mark("c");
    expect([await reverseSubscriptionXeroReceiptsOfVoid(db.tx, context, { chargeId: "c", invoiceId: "inv" }), await reverseSubscriptionXeroReceiptsOfVoid(db.tx, context, { chargeId: "c", invoiceId: "inv" })]).toEqual([true, false]);
    expect([live("c"), collected("c"), cash("CASH"), cash("BANK"), collected("other")]).toEqual([11_500, 6_500, 6_500, 9_200, 9_200]);
  });

  it("a void takes out only the payments of its own invoice", async () => {
    await bill("c", [11_500]);
    await xero("c", "a", 3_000);
    expect([await reverseSubscriptionXeroReceiptsOfVoid(db.tx, context, { chargeId: "c", invoiceId: "an-earlier-one" }), collected("c")]).toEqual([false, 3_000]);
  });

  // ALP-1394: the same engine on a joining fee, whose one row says who owes it now.
  it("a joining fee takes part payments, holds what is over, and gives back only a voided invoice's own", async () => {
    db.seed("memberJoiningFeeCharge", { id: SAM, memberId: SAM });
    await postJoiningFee(db.tx, context, { memberId: SAM, feeAmountCents: 7_500, chargedAt: CREATED });
    const paid = (paymentId: string, amountCents: number, invoiceId = "first") => postJoiningFeeXeroReceipt(db.tx, context,
      { chargeId: SAM, tenantId: "t", paymentId, invoiceId, amountCents, currency: "NZD", paidOn: requireCalendarDate("2026-06-20") });
    expect([await paid("a", 3_000), await paid("a", 3_000), balance()]).toEqual([true, false, 4_500]);
    await paid("b", 6_000);
    expect([balance(), [...await readSubscriptionHeldCents(db.tx, [SAM])]]).toEqual([-1_500, [[SAM, 1_500]]]);
    // The held $15.00 takes part of the deleted $30.00's place.
    expect([await reverseJoiningFeeXeroReceipt(db.tx, context, { chargeId: SAM, tenantId: "t", paymentId: "a" }), balance()]).toEqual([true, 1_500]);
    await paid("c", 1_500, "second");
    expect([await reverseJoiningFeeXeroReceiptsOfVoid(db.tx, context, { chargeId: SAM, invoiceId: "first" }), balance()]).toEqual([true, 6_000]);
  });

  it("one bill's held cash never pays another of the same member", async () => {
    await bill("c", [11_500]);
    await xero("c", "over", 20_000);
    await bill("other", [9_200]);
    await xero("other", "o", 9_200);
    await xeroGone("other", "o");
    expect([collected("other"), await held("c"), balance()]).toEqual([0, 8_500, 700]);
  });
});

describe("a closed bill (#4519)", () => {
  it("reverses the charge, holds what was received, and applies none of it afterwards", async () => {
    await bill("c", [11_500]);
    await xero("c", "a", 5_000);
    await mark("c");
    expect(await closeSubscriptionCharge(db.tx, context, { chargeId: "c", actorMemberId: "officer" })).toEqual({ heldCents: 11_500 });
    expect([live("c"), collected("c"), balance()]).toEqual([0, 0, -11_500]);
    await xeroGone("c", "a");
    expect([await topUp("c"), collected("c"), await held("c"), balance()]).toEqual([false, 0, 6_500, -6_500]);
    expect(await closeSubscriptionCharge(db.tx, context, { chargeId: "c" })).toEqual({ heldCents: 0 });
  });

  it("lets go of a payment that paid the bill in two parts", async () => {
    await bill("c", [11_500]);
    await xero("c", "a", 10_000);
    await xero("c", "b", 4_000);
    await xeroGone("c", "a");
    expect(await closeSubscriptionCharge(db.tx, context, { chargeId: "c" })).toEqual({ heldCents: 4_000 });
    expect([collected("c"), await held("c"), balance()]).toEqual([0, 4_000, -4_000]);
  });

  it("a mark after the close records what the close took out, held, once, less any cash still there", async () => {
    const again = (chargeId: string) => postHeldSubscriptionManualReceipt(db.tx, context, { chargeId, paidAt: PAID_AT, actorMemberId: "officer" });
    await bill("c", [11_500]);
    expect(await again("c")).toBe(false);
    await mark("c");
    await closeSubscriptionCharge(db.tx, context, { chargeId: "c" });
    expect(await again("c")).toBe(false);
    await unmark("c");
    expect(balance()).toBe(0);
    expect([await again("c"), await again("c")]).toEqual([true, false]);
    expect([cash("CASH"), collected("c"), await held("c"), balance()]).toEqual([11_500, 0, 11_500, -11_500]);
    // Partly let off before it was closed: only what was left.
    await bill("d", [10_000], "ella");
    await waive("d", "p", 4_000);
    await closeSubscriptionCharge(db.tx, context, { chargeId: "d" });
    expect([await again("d"), balance("ella")]).toEqual([true, -6_000]);
    await bill("partial", [11_500], "sam");
    await xero("partial", "partial-payment", 4_000);
    await closeSubscriptionCharge(db.tx, context, { chargeId: "partial" });
    expect([await again("partial"), await held("partial")]).toEqual([true, 11_500]);
  });
});

describe("what is let off (#4519)", () => {
  it("takes off at most what is unpaid, shared over the parts, once each, and says when it was asked for more", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    await bill("c", [10_000, 5_000]);
    await xero("c", "a", 6_000);
    expect([await waive("c", "p", 15_000), await waive("c", "p", 15_000)]).toEqual([9_000, 0]);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ cents: 15_000, unpaidCents: 9_000 }), expect.any(String));
    expect(postingOf(keys.subscriptionCancellation("p"))).toEqual(expect.arrayContaining([
      ["SUBSCRIPTION_REVENUE", "CREDIT", 3_478, null], ["SUBSCRIPTION_REVENUE", "CREDIT", 1_739, null], ["MEMBER_RECEIVABLE", "CREDIT", 9_000, SAM]]));
    expect([live("c"), collected("c"), balance()]).toEqual([6_000, 6_000, 0]);
  });

  it("an age-up credit has its own key, so it stands beside a cancellation", async () => {
    await bill("c", [10_000]);
    expect(await waiveSubscriptionCharge(db.tx, context, { chargeId: "c", waiver: { kind: "age-up-credit", adjustmentId: "adj" }, cents: 2_500 })).toBe(2_500);
    expect(await waive("c", "p", "unpaid")).toBe(7_500);
    expect(postingOf(keys.subscriptionAgeUpCredit("adj"))).toContainEqual(["MEMBER_RECEIVABLE", "CREDIT", 2_500, SAM]);
    expect([live("c"), balance()]).toEqual([0, 0]);
  });
});

describe("a voided bill another invoice covers (ALP-1396)", () => {
  it("is taken out exactly and brought back exactly, each once however often it is asked", async () => {
    await bill("c", [6_900, 4_600]);
    expect([await restore("c"), await booksOf("c")]).toEqual([0, { state: "owed", holdsPayment: false }]);
    expect([await clear("c"), live("c"), balance(), await booksOf("c")]).toEqual([11_500, 0, 0, { state: "cleared", holdsPayment: false }]);
    const before = events();
    expect([await clear("c"), events()]).toEqual([0, before]);
    expect([await restore("c"), live("c"), balance(), await booksOf("c")]).toEqual([11_500, 11_500, 11_500, { state: "owed", holdsPayment: false }]);
    const back = events();
    expect([await restore("c"), events()]).toEqual([0, back]);
    expect([await clear("c"), balance(), await restore("c"), balance()]).toEqual([11_500, 0, 11_500, 11_500]);
    // An untouched bill only ever goes by exact reversal, never by a correction.
    expect(postingOf(keys.subscriptionWithdrawn("c"))).toBeUndefined();
  });

  it("while it is cleared nothing pays it; once back it is paid, unpaid, let off and billed again as any other", async () => {
    await bill("c", [11_500]);
    await clear("c");
    expect([await mark("c"), await xero("c", "p", 11_500), await waive("c", "p1", "unpaid")]).toEqual([false, false, 0]);
    await restore("c");
    expect([await mark("c"), collected("c"), balance()]).toEqual([true, 11_500, 0]);
    // It holds a payment: never cleared.
    expect([await clear("c"), await booksOf("c")]).toEqual([0, { state: "owed", holdsPayment: true }]);
    await unmark("c");
    expect([collected("c"), await clear("c"), await restore("c"), balance()]).toEqual([0, 11_500, 11_500, 11_500]);
    expect(await confirm(row("new", [9_200]), ["c"])).toBe("posted");
    expect([live("c"), live("new"), balance()]).toEqual([0, 9_200, 9_200]);
  });

  it("a cleared bill billed again is owed once, on the new bill", async () => {
    await bill("c", [11_500]);
    await clear("c");
    expect(await confirm(row("new", [9_200]), ["c"])).toBe("posted");
    expect([live("c"), balance()]).toEqual([0, 9_200]);
  });

  it("money held on it, paying nothing, keeps it too", async () => {
    await bill("c", [11_500]);
    await xero("c", "a", 11_500);
    await xero("c", "again", 11_500);
    await waive("c", "p", "unpaid");
    expect([await held("c"), await clear("c")]).toEqual([11_500, 0]);
  });

  it("partly let off, what was left goes and comes back, however often, and what was let off stays off", async () => {
    await bill("c", [6_900, 4_600]);
    await waive("c", "p", 2_500);
    for (const _round of [1, 2, 3]) {
      expect([await clear("c"), live("c"), balance()]).toEqual([9_000, 0, 0]);
      expect([await clear("c"), (await booksOf("c"))?.state]).toEqual([0, "cleared"]);
      expect([await restore("c"), live("c"), balance()]).toEqual([9_000, 9_000, 9_000]);
      const back = events();
      expect([(await booksOf("c"))?.state, await restore("c"), events()]).toEqual(["owed", 0, back]);
    }
    // Let off after it came back, it is no longer untouched, and still goes whole.
    await waive("c", "p2", 1_000);
    expect([await clear("c"), balance()]).toEqual([8_000, 0]);
  });

  it("let off whole, it was never cleared: nothing to take out and nothing to bring back", async () => {
    await bill("c", [11_500]);
    await waive("c", "p", "unpaid");
    expect([await clear("c"), await restore("c"), await booksOf("c"), balance()]).toEqual([0, 0, undefined, 0]);
  });

  it("follows a merge made while it was owed, and one made while it was cleared", async () => {
    await bill("c", [11_500]);
    await merged("c", SAM, "kept");
    await clear("c");
    expect([balance(), balance("kept")]).toEqual([0, 0]);
    await merged("c", "kept", "third");
    await restore("c");
    expect([balance(), balance("kept"), balance("third")]).toEqual([0, 0, 11_500]);
    await mark("c");
    expect([balance("third"), collected("c")]).toEqual([0, 11_500]);
  });

  it("neither moves revenue without the global lock", async () => {
    await bill("c", [11_500]);
    db.globalLockHeld = false;
    await expect(clear("c")).rejects.toThrow(/global advisory key 1/);
    db.globalLockHeld = true;
    await clear("c");
    db.globalLockHeld = false;
    await expect(restore("c")).rejects.toThrow(/global advisory key 1/);
  });
});

describe("after a member merge (#4519)", () => {
  it("every later event lands on the survivor, held cash included", async () => {
    await bill("c", [11_500]);
    await xero("c", "a", 11_500);
    await xero("c", "again", 11_500);
    await merged("c", SAM, "kept");
    await xeroGone("c", "a");
    expect([collected("c"), await held("c"), balance(), balance("kept")]).toEqual([11_500, 0, 0, 0]);
    await xeroGone("c", "again");
    expect([balance(), balance("kept")]).toEqual([0, 11_500]);
    await mark("c");
    await unmark("c");
    await waive("c", "p", 1_500);
    expect([balance(), balance("kept"), live("c")]).toEqual([0, 10_000, 10_000]);
    await closeSubscriptionCharge(db.tx, context, { chargeId: "c" });
    expect([balance(), balance("kept")]).toEqual([0, 0]);
  });

  it("refuses books it cannot read: a charge with no live obligation, or parts under two tax codes", async () => {
    await bill("c", [11_500]);
    const obligations = db.tables.memberMoneyObligation!.splice(0);
    await expect(mark("c")).rejects.toThrow(/has no live obligation/);
    db.tables.memberMoneyObligation!.push(...obligations);
    const leg = db.rows("memberMoneyLine", { account: "SUBSCRIPTION_REVENUE" })[0]!;
    db.seed("memberMoneyLine", { ...leg, id: "stray", taxCode: "GST_INCLUSIVE_1000BP" });
    await expect(mark("c")).rejects.toThrow(/more than one tax treatment/);
  });

  it("a merge holds every charge that names or covers either member, in id order", async () => {
    const taken: unknown[] = [];
    const findMany = vi.fn(async () => [{ id: "b" }, { id: "a" }, { id: "b" }]);
    await lockSubscriptionChargesOfMembers({ membershipSubscriptionCharge: { findMany }, $executeRaw: async (_sql: unknown, id: string) => taken.push(id) } as never, ["m1", "m2"]);
    const mine = { in: ["m1", "m2"] };
    expect(findMany).toHaveBeenCalledWith({ where: { OR: [{ recipientMemberId: mine }, { coverage: { some: { subscription: { memberId: mine } } } }] }, select: { id: true } });
    expect(taken).toEqual(["a", "b"]);
  });
});
