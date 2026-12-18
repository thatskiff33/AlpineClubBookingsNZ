/**
 * Unit witnesses for the M6a organiser receipts (#4518): the real group-receipt door, later-invoice door and group
 * census run against an in-memory journal (`support/member-money-memory-db.ts`), and each case asserts the rows
 * they write. `booking-ledger-group-settlement.realdb.test.ts` and `organiser-extra-doors.realdb.test.ts`
 * separately prove the settle's locks, the legacy sync and PostgreSQL's deferred checks.
 */
import type { Invoice } from "xero-node";
import { describe, expect, it } from "vitest";
import { groupSettlementPopulationIds, memberMoneyEventKeys as keys, postMemberMoneyEvent, readGroupSettlementCensus } from "@/lib/member-money";
import { postGroupSettlementReceipt, postOrganiserExtraReceipts } from "@/lib/member-money/doors";
import { memberMoneyApplicationTotals } from "@/lib/member-money/internal/application-state";
import type { BookingJournalContext } from "@/lib/member-money/internal/journal-activity";
import { groupSettlementShareKey } from "@/lib/booking-ledger-posting-keys";
import type { BookingLedgerPosting } from "@/lib/booking-ledger-write";
import { ORGANISER_EXTRA_RECEIPT_REASON } from "@/lib/organiser-extra-state";
import { MemberMoneyMemoryDb } from "./support/member-money-memory-db";
import { memberMoneyTestContext, MEMBER_MONEY_TEST_TAX_ANCHOR } from "./support/member-money-fixtures";

const context = memberMoneyTestContext();
const INACTIVE = { inactive: "unusable-currency", detail: "test club's currency cannot be charged" } as const;
const LODGE = "lodge";
const SETTLEMENT = "settlement";
const INVOICE = "invoice-extra";
type ShareKind = "BANK_RECEIPT" | "CARD_CAPTURE" | "CASH_RECORDED";
type Child = { cents: number; charge?: number | null; kind?: ShareKind };

/** One paid group on a fresh in-memory journal: each child's R01 and the share line the legacy settle wrote. */
async function setup(children: Record<string, Child>, input: { amountCents?: number } = {}) {
  const db = new MemberMoneyMemoryDb();
  db.globalLockHeld = true;
  const kind = Object.values(children)[0]?.kind ?? "BANK_RECEIPT";
  const amountCents = input.amountCents ?? Object.values(children).reduce((sum, child) => sum + child.cents, 0);
  db.seed("groupBooking", { id: "group", organiserBookingId: "organiser" });
  db.seed("groupBookingSettlement", { id: SETTLEMENT, groupBookingId: "group", status: "SUCCEEDED", amountCents, paidAt: new Date("2026-06-20T01:00:00.000Z"),
    stripePaymentIntentId: kind === "CARD_CAPTURE" ? "pi_group" : null, xeroInvoiceId: kind === "CARD_CAPTURE" ? null : "invoice-group" });
  const postings: BookingLedgerPosting[] = [];
  for (const [id, child] of Object.entries(children)) {
    const at = { bookingId: id, lodgeId: LODGE };
    const debtor = { kind: "MEMBER" as const, memberId: `member-${id}` };
    db.seed("booking", { id, lodgeId: LODGE, memberId: debtor.memberId });
    db.seed("payment", { id: `${id}-payment`, bookingId: id });
    db.seed("groupBookingJoin", { id: `${id}-join`, groupBookingId: "group", bookingId: id });
    const root = keys.bookingCharge(id);
    const charge = child.charge === undefined ? child.cents : child.charge;
    if (charge !== null) await postMemberMoneyEvent(db.tx, context, { kind: "CHARGE", eventKey: root, origin: "APP", source: { kind: "BOOKING", id, version: "1" },
      reason: "Synthetic R01", obligations: [{ key: root, kind: "CHARGE", debtor, faceCents: charge, evidence: {} }], legs: [
        { type: "amount", account: "MEMBER_RECEIVABLE", side: "DEBIT", amountCents: charge, booking: at, debtor, obligationKey: root, evidence: {} },
        { type: "revenue", account: "BOOKING_REVENUE", side: "CREDIT", grossCents: charge, booking: at, chargeIdentity: `booking:${id}:nights`, taxAnchorDate: MEMBER_MONEY_TEST_TAX_ANCHOR, evidence: {} },
      ] });
    const postingKey = groupSettlementShareKey(SETTLEMENT, id);
    db.seed("bookingLedgerLine", { id: `${id}-share`, ...at, side: "SETTLEMENT", kind: child.kind ?? kind, anchorKind: "GROUP_SETTLEMENT", anchorId: SETTLEMENT,
      amountCents: child.cents, postedAt: new Date("2026-06-20T01:00:00.000Z"), postingKey });
    postings.push({ postingKey, unitCents: child.cents } as BookingLedgerPosting);
  }
  let sequence = 0;
  const rows = (model: string, where: Record<string, unknown> = {}) => db.rows(model, where);
  const journalOf = (eventKey: string) => {
    const event = rows("memberMoneyEvent", { eventKey })[0];
    return event ? rows("memberMoneyJournal", { eventId: event.id })[0]! : null;
  };
  return {
    db, postings,
    settle: (receiptDate?: Parameters<typeof postGroupSettlementReceipt>[4], journal: BookingJournalContext = context, shares = postings) =>
      postGroupSettlementReceipt(db.tx, journal, { id: SETTLEMENT, source: kind === "CARD_CAPTURE" ? "STRIPE" : "INTERNET_BANKING", amountCents }, shares, receiptDate),
    /** A later organiser-invoice cash row on one child, and the settlement line the legacy sync wrote for it. */
    extra(bookingId: string, cents: number) {
      const n = ++sequence;
      const row = db.seed("paymentTransaction", { id: `extra-${n}`, paymentId: `${bookingId}-payment`, source: "INTERNET_BANKING", kind: "ADDITIONAL", status: "SUCCEEDED",
        amountCents: cents, reason: ORGANISER_EXTRA_RECEIPT_REASON, xeroInvoiceId: INVOICE, createdAt: new Date(Date.UTC(2026, 5, 22, 0, n)), insertionSeq: n })[0]!;
      const line = db.seed("bookingLedgerLine", { id: `extra-line-${n}`, bookingId, lodgeId: LODGE, side: "SETTLEMENT", kind: "BANK_RECEIPT", anchorId: row.id,
        amountCents: cents, postedAt: new Date(Date.UTC(2026, 5, 22, 0, n)), postingKey: `extra-posting-${n}` })[0]!;
      return { id: row.id as string, row, line: line as { id: string } };
    },
    /** Xero deleted the payment: the legacy sync fails the row and, unless a census gap is modelled, reverses its line. */
    fail(extra: { row: Record<string, unknown>; line: { id: string } }, bookingId: string, reverseLine = true) {
      extra.row.status = "FAILED";
      if (reverseLine) db.seed("bookingLedgerLine", { id: `${extra.line.id}-reversal`, bookingId, lodgeId: LODGE, side: "SETTLEMENT", kind: "BANK_RECEIPT", anchorId: extra.row.id,
        reversesLineId: extra.line.id, amountCents: -(extra.row.amountCents as number), postedAt: new Date("2026-06-24T03:00:00.000Z"), postingKey: `${extra.line.id}-reversal` });
    },
    sync: (bookingId: string, transactionIds: string[], input: { failed?: string[]; payments?: { amount: number; date: string; status?: string }[]; journal?: BookingJournalContext; invoiceId?: string | null } = {}) =>
      postOrganiserExtraReceipts(db.tx, input.journal ?? context, { paymentId: `${bookingId}-payment`, transactionIds, failedTransactionIds: input.failed,
        invoice: { invoiceID: input.invoiceId === null ? undefined : input.invoiceId ?? INVOICE,
          payments: (input.payments ?? []).map((payment, index) => ({ paymentID: `xero-payment-${index + 1}`, status: "AUTHORISED", ...payment })) } as unknown as Invoice }),
    census: () => readGroupSettlementCensus(db.tx, SETTLEMENT),
    findings: async () => (await readGroupSettlementCensus(db.tx, SETTLEMENT)).map((f) => [f.kind, f.bookingId, f.identity, f.cents]),
    collected: (bookingId: string) => memberMoneyApplicationTotals(db.applicationState(bookingId)).collected,
    event: (eventKey: string) => rows("memberMoneyEvent", { eventKey })[0] ?? null,
    journalOf,
    reversed: (eventKey: string) => rows("memberMoneyJournal", { reversesJournalId: journalOf(eventKey)!.id }).length === 1,
    /** The journal lines of one event, as [account, side, cents, member, booking]. */
    legs(eventKey: string) {
      const journal = journalOf(eventKey);
      return journal && rows("memberMoneyLine", { journalId: journal.id }).map((l) => [l.account, l.side, l.amountCents, l.memberId, l.bookingId]).sort((x, y) => String(x).localeCompare(String(y)));
    },
    /** Whether a legacy settlement line is bridged to the journal of this event. */
    bridged: (lineId: string, journalId: unknown) => rows("memberMoneySourceLink", { bookingLedgerLineId: lineId, journalId }).length === 1,
    creditEvidence(eventKey: string) {
      return rows("memberMoneyLine", { journalId: journalOf(eventKey)!.id, account: "MEMBER_RECEIVABLE" })[0]!.evidence as Record<string, unknown>;
    },
  };
}
const day = (value: unknown) => (value as Date).toISOString().slice(0, 10);

describe("M6a group settlement receipt", () => {
  it("debits the bank once, credits each child's share and collects only what the child still owes", async () => {
    const g = await setup({ a: { cents: 6_000 }, b: { cents: 4_000, charge: 3_000 } });
    await g.settle("2026-06-18" as never);
    const receipt = keys.groupReceipt(SETTLEMENT);
    expect(g.legs(receipt)).toEqual([["BANK", "DEBIT", 10_000, null, null],
      ["MEMBER_RECEIVABLE", "CREDIT", 4_000, "member-b", "b"], ["MEMBER_RECEIVABLE", "CREDIT", 6_000, "member-a", "a"]]);
    // Xero's civil payment day, not the app's later paidAt.
    expect(day(g.event(receipt)!.effectiveDate)).toBe("2026-06-18");
    expect(g.event(receipt)!.origin).toBe("XERO");
    expect([g.collected("a"), g.collected("b")]).toEqual([6_000, 3_000]);
    expect(g.event(keys.groupCollect(SETTLEMENT, "a"))).not.toBeNull();
    expect(g.bridged("a-share", g.journalOf(receipt)!.id) && g.bridged("b-share", g.journalOf(receipt)!.id)).toBe(true);
    expect(await g.census()).toEqual([]);
    expect(await groupSettlementPopulationIds(g.db.tx)).toEqual([SETTLEMENT]);
    const writes = g.db.writes.length;
    await g.settle("2026-06-18" as never);
    expect(g.db.writes.length).toBe(writes);
  });

  it("puts a card settlement through Stripe clearing, dated by the capture the settlement recorded", async () => {
    const g = await setup({ a: { cents: 5_000, kind: "CARD_CAPTURE" } });
    await g.settle();
    const receipt = keys.groupReceipt(SETTLEMENT);
    expect(g.legs(receipt)).toEqual([["MEMBER_RECEIVABLE", "CREDIT", 5_000, "member-a", "a"], ["STRIPE_CLEARING", "DEBIT", 5_000, null, null]]);
    expect((g.event(receipt)!.effectiveAt as Date).toISOString()).toBe("2026-06-20T01:00:00.000Z");
    expect(g.event(receipt)!.origin).toBe("STRIPE");
    expect(await g.census()).toEqual([]);
  });

  it("posts nothing when a share cannot be reconciled, and the census names the missing receipt", async () => {
    const unposted = async (g: Awaited<ReturnType<typeof setup>>, ...args: Parameters<Awaited<ReturnType<typeof setup>>["settle"]>) => {
      await g.settle(...args);
      return g.event(keys.groupReceipt(SETTLEMENT));
    };
    // A child whose R01 is not in the journal.
    const uncharged = await setup({ a: { cents: 6_000 }, b: { cents: 4_000, charge: null } });
    expect(await unposted(uncharged)).toBeNull();
    expect(await uncharged.findings()).toEqual([["GROUP_RECEIPT_WITHOUT_EVENT", null, SETTLEMENT, 10_000],
      ["GROUP_SHARE_UNBRIDGED", "a", "a-share", 6_000], ["GROUP_SHARE_UNBRIDGED", "b", "b-share", 4_000]]);
    // Shares that do not add up to the cash the settlement collected.
    expect(await unposted(await setup({ a: { cents: 6_000 }, b: { cents: 4_000 } }, { amountCents: 10_500 }))).toBeNull();
    // A posting whose amount is not the line the legacy settle wrote.
    const drifted = await setup({ a: { cents: 6_000 }, b: { cents: 4_000 } });
    expect(await unposted(drifted, undefined, context, [{ ...drifted.postings[0]!, unitCents: 5_000 }, { ...drifted.postings[1]!, unitCents: 5_000 }])).toBeNull();
    // Two instruments in one settlement, an instrument that is neither card nor bank, and a settlement with no share.
    expect(await unposted(await setup({ a: { cents: 6_000 }, b: { cents: 4_000, kind: "CARD_CAPTURE" } }))).toBeNull();
    expect(await unposted(await setup({ a: { cents: 6_000, kind: "CASH_RECORDED" } }))).toBeNull();
    const empty = await setup({ a: { cents: 6_000 } });
    expect(await unposted(empty, undefined, context, [])).toBeNull();
    expect(await unposted(await setup({ a: { cents: 6_000 } }), undefined, INACTIVE)).toBeNull();
  });

  it("refuses to post outside the settle's global lock", async () => {
    const g = await setup({ a: { cents: 6_000 } });
    g.db.globalLockHeld = false;
    await expect(g.settle()).rejects.toThrow();
    expect(g.event(keys.groupReceipt(SETTLEMENT))).toBeNull();
  });

  it("reports cash that no longer matches the settlement and a refund larger than the share", async () => {
    const g = await setup({ a: { cents: 6_000 }, b: { cents: 4_000 } });
    await g.settle();
    g.db.seed("bookingLedgerLine", { id: "a-refund", bookingId: "a", lodgeId: LODGE, side: "SETTLEMENT", kind: "BANK_REFUND", anchorKind: "GROUP_SETTLEMENT",
      anchorId: SETTLEMENT, amountCents: -7_000, postedAt: new Date("2026-06-25T00:00:00.000Z"), postingKey: "a-refund" });
    expect(await g.findings()).toEqual([["GROUP_REFUND_EXCEEDS_SHARE", "a", "a-share", 1_000]]);
    g.db.rows("groupBookingSettlement")[0]!.amountCents = 11_000;
    expect((await g.findings()).slice(0, 2)).toEqual([["GROUP_RECEIPT_AMOUNT_DRIFT", null, SETTLEMENT, 1_000], ["GROUP_SHARE_AMOUNT_DRIFT", null, SETTLEMENT, 1_000]]);
  });
});

describe("M6a later organiser-invoice receipts", () => {
  /** A child whose combined share left 4,000 of its 10,000 charge open for later invoices. */
  const child = async () => {
    const g = await setup({ a: { cents: 6_000, charge: 10_000 } });
    await g.settle();
    return g;
  };

  it("posts each new cash row once under its own key, dated by its only matching Xero payment", async () => {
    const g = await child();
    const cash = g.extra("a", 3_000);
    const receipt = keys.organiserExtraReceipt(cash.id);
    expect(await g.sync("a", [cash.id], { payments: [{ amount: 30, date: "2026-06-19" }, { amount: 30, date: "2026-06-17", status: "DELETED" }] })).toBe(2);
    expect(g.legs(receipt)).toEqual([["BANK", "DEBIT", 3_000, null, "a"], ["MEMBER_RECEIVABLE", "CREDIT", 3_000, "member-a", "a"]]);
    expect(day(g.event(receipt)!.effectiveDate)).toBe("2026-06-19");
    expect(g.creditEvidence(receipt)).toMatchObject({ datedBy: "source-date", xeroPaymentId: "xero-payment-1", invoiceId: INVOICE });
    expect(g.bridged(cash.line.id, g.journalOf(receipt)!.id)).toBe(true);
    expect(g.collected("a")).toBe(9_000);
    // Not a second payment by the child under the M4b booking-receipt key.
    expect(g.event(keys.receipt(cash.id, cash.line.id))).toBeNull();
    expect(await g.census()).toEqual([]);
    expect(await g.sync("a", [cash.id], { payments: [{ amount: 30, date: "2026-06-19" }] })).toBe(0);
  });

  it("dates by the app's record when the invoice's payments cannot name one, and collects only the open charge", async () => {
    const g = await child();
    const cash = g.extra("a", 5_000);
    expect(await g.sync("a", [cash.id], { payments: [{ amount: 50, date: "2026-06-18" }, { amount: 50, date: "2026-06-19" }] })).toBe(2);
    const receipt = keys.organiserExtraReceipt(cash.id);
    expect(g.creditEvidence(receipt)).toMatchObject({ datedBy: "app-record", xeroPaymentId: null });
    expect((g.event(receipt)!.effectiveAt as Date).toISOString()).toBe("2026-06-22T00:01:00.000Z");
    expect(g.collected("a")).toBe(10_000);
  });

  it("reverses a failed row's collection, then its receipt, and posts the replacement row", async () => {
    const g = await child();
    const first = g.extra("a", 3_000);
    await g.sync("a", [first.id]);
    g.fail(first, "a");
    const second = g.extra("a", 2_500);
    expect(await g.sync("a", [second.id], { failed: [first.id] })).toBe(4);
    const receipt = keys.organiserExtraReceipt(first.id);
    expect(g.reversed(receipt) && g.reversed(keys.collect(receipt))).toBe(true);
    const reversal = g.db.rows("memberMoneyJournal", { reversesJournalId: g.journalOf(receipt)!.id })[0]!;
    expect(g.bridged(`${first.line.id}-reversal`, reversal.id)).toBe(true);
    expect(g.collected("a")).toBe(8_500);
    expect(await g.census()).toEqual([]);
    expect(await g.sync("a", [second.id], { failed: [first.id] })).toBe(0);
  });

  it("keeps a failed row's cash when the legacy reversal is missing and withholds only that delivery's replacement", async () => {
    const g = await child();
    const first = g.extra("a", 3_000);
    await g.sync("a", [first.id]);
    g.fail(first, "a", false);
    const second = g.extra("a", 2_500);
    expect(await g.sync("a", [second.id], { failed: [first.id] })).toBe(0);
    expect(g.event(keys.organiserExtraReceipt(second.id))).toBeNull();
    expect(await g.findings()).toEqual([["EXTRA_FAILED_RECEIPT_LIVE", "a", first.id, 3_000],
      ["EXTRA_RECEIPT_WITHOUT_EVENT", "a", second.id, 2_500], ["EXTRA_RECEIPT_UNBRIDGED", "a", second.line.id, 2_500]]);
    // A later, independent delivery did not fail the first row, so the retained receipt does not hold it back.
    expect(await g.sync("a", [second.id])).toBe(2);
    expect(g.collected("a")).toBe(10_000);
  });

  it("receipts a withheld replacement once, in the call that at last reverses the kept receipt, and back-posts no older row", async () => {
    const g = await child();
    // Cash this door never saw as new: history, which only M9 back-posts.
    const history = g.extra("a", 500);
    const first = g.extra("a", 3_000);
    await g.sync("a", [first.id]);
    g.fail(first, "a", false);
    const second = g.extra("a", 2_500);
    expect(await g.sync("a", [second.id], { failed: [first.id] })).toBe(0);
    // Unchanged cash while the receipt is still kept: nothing moves.
    expect(await g.sync("a", [])).toBe(0);
    expect(g.event(keys.organiserExtraReceipt(second.id))).toBeNull();
    // The block clears (here the legacy reversal arrives). The next replay names no new row.
    g.fail(first, "a");
    expect(await g.sync("a", [])).toBe(4);
    expect(g.reversed(keys.organiserExtraReceipt(first.id))).toBe(true);
    expect(g.legs(keys.organiserExtraReceipt(second.id))).toEqual([["BANK", "DEBIT", 2_500, null, "a"], ["MEMBER_RECEIVABLE", "CREDIT", 2_500, "member-a", "a"]]);
    expect(g.collected("a")).toBe(8_500);
    expect(g.event(keys.organiserExtraReceipt(history.id))).toBeNull();
    expect(await g.sync("a", [])).toBe(0);
    expect(await g.findings()).toEqual([["EXTRA_RECEIPT_WITHOUT_EVENT", "a", history.id, 500], ["EXTRA_RECEIPT_UNBRIDGED", "a", history.line.id, 500]]);
    // Nor does a replay that reverses nothing post a row it was never given as new.
    const unseen = g.extra("a", 700);
    expect(await g.sync("a", [])).toBe(0);
    expect(g.event(keys.organiserExtraReceipt(unseen.id))).toBeNull();
  });

  it("goes on withholding replacements while another failed row on the invoice still keeps its receipt", async () => {
    const g = await child();
    const first = g.extra("a", 3_000);
    await g.sync("a", [first.id]);
    g.fail(first, "a", false);
    const second = g.extra("a", 2_500);
    await g.sync("a", [second.id], { failed: [first.id] });
    const third = g.extra("a", 1_000);
    await g.sync("a", [third.id]);
    g.fail(third, "a", false);
    const fourth = g.extra("a", 400);
    await g.sync("a", [fourth.id], { failed: [third.id] });
    const unposted = () => [second, fourth].filter((cash) => g.event(keys.organiserExtraReceipt(cash.id)) === null).length;
    // The first kept receipt reverses, but the third's still stands in for cash: neither replacement posts yet.
    g.fail(first, "a");
    await g.sync("a", []);
    expect([g.reversed(keys.organiserExtraReceipt(first.id)), unposted()]).toEqual([true, 2]);
    g.fail(third, "a");
    await g.sync("a", []);
    expect([g.reversed(keys.organiserExtraReceipt(third.id)), unposted()]).toEqual([true, 0]);
    expect(g.collected("a")).toBe(8_900);
    expect(await g.census()).toEqual([]);
    expect(await g.sync("a", [])).toBe(0);
  });

  /** The receipt the pre-M6a booking hook posted for an organiser-invoice row, under its booking-receipt key. */
  const postOldKeyReceipt = (g: Awaited<ReturnType<typeof setup>>, cash: { id: string; line: { id: string } }) => {
    const at = { bookingId: "a", lodgeId: LODGE };
    return postMemberMoneyEvent(g.db.tx, context, { kind: "RECEIPT", eventKey: keys.receipt(cash.id, cash.line.id), origin: "XERO",
      source: { kind: "PAYMENT", id: cash.id, version: cash.line.id }, reason: "Synthetic M4b receipt", legs: [
        { type: "amount", account: "BANK", side: "DEBIT", amountCents: 3_000, booking: at, evidence: {} },
        { type: "amount", account: "MEMBER_RECEIVABLE", side: "CREDIT", amountCents: 3_000, booking: at, debtor: { kind: "MEMBER", memberId: "member-a" }, evidence: {} },
      ] });
  };

  it("leaves cash the M4b hook recorded under the booking-receipt key as posted, and reverses it when the row fails", async () => {
    const g = await child();
    const cash = g.extra("a", 3_000);
    const old = keys.receipt(cash.id, cash.line.id);
    await postOldKeyReceipt(g, cash);
    expect(await g.findings()).toEqual([["EXTRA_RECEIPT_UNDER_OLD_KEY", "a", cash.id, 3_000]]);
    // Already recorded once: a replayed delivery must not debit the bank again under the new key.
    expect(await g.sync("a", [cash.id])).toBe(0);
    expect(g.event(keys.organiserExtraReceipt(cash.id))).toBeNull();
    g.fail(cash, "a");
    // Failed cash still live under the old key is a receipt to reverse, not the expected older record.
    expect(await g.findings()).toEqual([["EXTRA_FAILED_RECEIPT_LIVE", "a", cash.id, 3_000]]);
    expect(await g.sync("a", [], { failed: [cash.id] })).toBe(1);
    expect(g.reversed(old)).toBe(true);
    expect(await g.census()).toEqual([]);
  });

  it("back-posts no row from before this door when an old-key failed receipt reverses, and the census still lists it", async () => {
    const g = await child();
    const old = g.extra("a", 3_000);
    await postOldKeyReceipt(g, old);
    // Never receipted and never withheld by this door: it predates it. History, which only M9 back-posts.
    const history = g.extra("a", 500);
    const historic = [["EXTRA_RECEIPT_WITHOUT_EVENT", "a", history.id, 500], ["EXTRA_RECEIPT_UNBRIDGED", "a", history.line.id, 500]];
    // This door's first receipt on the payment: cash after it is cash the door could have withheld.
    const current = g.extra("a", 700);
    expect(await g.sync("a", [current.id])).toBe(2);
    g.fail(old, "a", false);
    const survivor = g.extra("a", 2_500);
    expect(await g.sync("a", [survivor.id], { failed: [old.id] })).toBe(0);
    g.fail(old, "a");
    // The old receipt's reversal, then the withheld survivor's receipt and collection: not the historical row.
    expect(await g.sync("a", [])).toBe(3);
    expect(g.reversed(keys.receipt(old.id, old.line.id))).toBe(true);
    expect(g.event(keys.organiserExtraReceipt(survivor.id))).not.toBeNull();
    expect(g.event(keys.organiserExtraReceipt(history.id))).toBeNull();
    expect(g.collected("a")).toBe(9_200);
    expect(await g.findings()).toEqual(historic);
  });

  it("releases nothing on a payment this door has never receipted: its unreceipted rows wait for M9", async () => {
    const g = await child();
    const old = g.extra("a", 3_000);
    await postOldKeyReceipt(g, old);
    const history = g.extra("a", 500);
    g.fail(old, "a");
    expect(await g.sync("a", [], { failed: [old.id] })).toBe(1);
    expect(g.reversed(keys.receipt(old.id, old.line.id))).toBe(true);
    expect(g.event(keys.organiserExtraReceipt(history.id))).toBeNull();
    expect(await g.findings()).toEqual([["EXTRA_RECEIPT_WITHOUT_EVENT", "a", history.id, 500], ["EXTRA_RECEIPT_UNBRIDGED", "a", history.line.id, 500]]);
  });

  it("reverses both receipts of a failed row recorded under both keys, each from its own source", async () => {
    const g = await child();
    const cash = g.extra("a", 3_000);
    await g.sync("a", [cash.id]);
    await postOldKeyReceipt(g, cash);
    expect((await g.findings())[0]).toEqual(["EXTRA_DUPLICATE_BOOKING_RECEIPT", "a", cash.id, 3_000]);
    g.fail(cash, "a");
    // The current receipt's collection, then both receipts.
    expect(await g.sync("a", [], { failed: [cash.id] })).toBe(3);
    expect(g.reversed(keys.receipt(cash.id, cash.line.id)) && g.reversed(keys.organiserExtraReceipt(cash.id))).toBe(true);
    expect(g.db.rows("memberMoneySourceLink", { bookingLedgerLineId: `${cash.line.id}-reversal` })).toHaveLength(1);
    expect(g.collected("a")).toBe(6_000);
    expect(await g.census()).toEqual([]);
  });

  it("posts nothing without an invoice id, a journal or the child's charge", async () => {
    const g = await child();
    const cash = g.extra("a", 3_000);
    expect(await g.sync("a", [cash.id], { invoiceId: null })).toBe(0);
    expect(await g.sync("a", [cash.id], { journal: INACTIVE })).toBe(0);
    const uncharged = await setup({ a: { cents: 6_000, charge: null } });
    expect(await uncharged.sync("a", [uncharged.extra("a", 3_000).id])).toBe(0);
    expect(g.event(keys.organiserExtraReceipt(cash.id))).toBeNull();
  });
});
