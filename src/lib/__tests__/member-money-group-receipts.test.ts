/**
 * Unit witnesses for the M6a organiser receipts (#4518): the real group-receipt door, later-invoice door and group
 * census run against an in-memory journal (`support/member-money-memory-db.ts`), and each case asserts the rows
 * they write. `booking-ledger-group-settlement.realdb.test.ts` and `organiser-extra-doors.realdb.test.ts`
 * separately prove the settle's locks, the legacy sync and PostgreSQL's deferred checks.
 */
import { describe, expect, it } from "vitest";
import { groupSettlementPopulationIds, memberMoneyEventKeys as keys, postMemberMoneyEvent, reverseMemberMoneyJournal } from "@/lib/member-money";
import { buildOrganiserChildCancellationRefundKey } from "@/lib/payment-recovery-keys";
import { readSettlementGroupReceipts } from "@/lib/member-money/internal/stripe-clearing-read";
import { GROUP_TEST_CONTEXT as context, GROUP_TEST_INVOICE as INVOICE, GROUP_TEST_LODGE as LODGE, GROUP_TEST_SETTLEMENT as SETTLEMENT, groupJournal as setup } from "./support/member-money-group-fixture";

const INACTIVE = { inactive: "unusable-currency", detail: "test club's currency cannot be charged" } as const;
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

  it("puts a card settlement through Stripe clearing, dated by the capture instant the settle was given", async () => {
    const g = await setup({ a: { cents: 5_000, kind: "CARD_CAPTURE" } });
    await g.settle(new Date("2026-06-20T01:00:00.000Z"));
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

describe("ALP-1367, ALP-1418: a settlement paid again", () => {
  const FIRST = keys.groupReceipt(SETTLEMENT);
  const SECOND = keys.groupCardReceipt(SETTLEMENT, "pi_second");
  const cardGroup = async (children = { a: { cents: 6_000 }, b: { cents: 4_000 } }) => {
    const g = await setup(Object.fromEntries(Object.entries(children).map(([id, child]) => [id, { ...child, kind: "CARD_CAPTURE" as const }])));
    await g.settle();
    return g;
  };
  const receipts = (g: Awaited<ReturnType<typeof setup>>) => g.db.rows("memberMoneyEvent").map((e) => String(e.eventKey)).filter((key) => key.startsWith("group-receipt:"));

  it("MUTATION: the same intent replays, a different intent posts once, each with its own cash, joiners and bridges", async () => {
    const g = await cardGroup();
    const { replay } = await g.payAgain({ c: { cents: 4_500 } });
    expect(receipts(g)).toEqual([FIRST, SECOND]);
    expect(g.legs(SECOND)).toEqual([["MEMBER_RECEIVABLE", "CREDIT", 4_500, "member-c", "c"], ["STRIPE_CLEARING", "DEBIT", 4_500, null, null]]);
    expect(g.creditEvidence(SECOND)).toMatchObject({ stripePaymentIntentId: "pi_second", settlementId: SETTLEMENT });
    expect([g.bridged("a-share", g.journalOf(FIRST)!.id), g.bridged("c-share", g.journalOf(SECOND)!.id)]).toEqual([true, true]);
    expect([g.collected("a"), g.collected("b"), g.collected("c")]).toEqual([6_000, 4_000, 4_500]);
    expect(await g.census()).toEqual([]);
    const writes = g.db.writes.length;
    await replay();
    expect(g.db.writes.length).toBe(writes);
  });

  it("MUTATION: tells payments of equal totals apart, and never posts the first again once a second has replaced it", async () => {
    const g = await cardGroup();
    await g.payAgain({ c: { cents: 10_000 } });
    expect(receipts(g)).toEqual([FIRST, SECOND]);
    const settlement = g.db.rows("groupBookingSettlement")[0]!;
    settlement.stripePaymentIntentId = "pi_group";
    const writes = g.db.writes.length;
    await g.settle();
    expect(g.db.writes.length).toBe(writes);
  });

  it("MUTATION: a receipt since reversed still says its payment was recorded", async () => {
    const g = await cardGroup();
    const { replay } = await g.payAgain({ c: { cents: 4_500 } });
    // Its joiner's collection comes off first, as any receipt's does.
    for (const key of [keys.groupCollect(SETTLEMENT, "c"), SECOND]) {
      const id = g.journalOf(key)!.id as string;
      await reverseMemberMoneyJournal(g.db.tx, context, { reversesJournalId: id, origin: "OFFICER", source: { kind: "PROVIDER_FACT", id: SETTLEMENT, version: `test:${key}` }, reason: "Synthetic reversal" });
    }
    await replay();
    expect(receipts(g)).toEqual([FIRST, SECOND]);
    expect(await g.findings()).toContainEqual(["GROUP_RECEIPT_AMOUNT_DRIFT", null, SETTLEMENT, 0]);
  });

  it("MUTATION: posts nothing where a receipt's evidence does not say which payment it was, and the census lists the gap", async () => {
    const g = await cardGroup();
    for (const line of g.db.rows("memberMoneyLine", { journalId: g.journalOf(FIRST)!.id })) line.evidence = {};
    await g.payAgain({ c: { cents: 4_500 } });
    expect(receipts(g)).toEqual([FIRST]);
    const found = await g.findings();
    expect(found).toContainEqual(["GROUP_RECEIPT_WITHOUT_EVENT", null, SETTLEMENT, 4_500]);
    expect(found).toContainEqual(["GROUP_SHARE_UNBRIDGED", "c", "c-share", 4_500]);
  });

  it("MUTATION: a receipt whose key names another payment than its cash is proven of neither, so nothing more posts", async () => {
    const g = await cardGroup();
    await g.payAgain({ c: { cents: 4_500 } });
    const evidence = g.db.rows("memberMoneyLine", { journalId: g.journalOf(SECOND)!.id, side: "DEBIT" })[0]!.evidence as Record<string, unknown>;
    evidence.stripePaymentIntentId = "pi_other";
    expect(await readSettlementGroupReceipts(g.db.tx, SETTLEMENT)).toEqual([
      { eventKey: FIRST, cashCents: 10_000, payment: { kind: "CARD", intent: "pi_group" } }, { eventKey: SECOND, cashCents: 4_500, payment: { kind: "UNPROVEN" } }]);
    await g.payAgain({ d: { cents: 3_000 } }, { intent: "pi_third" });
    expect(receipts(g)).toEqual([FIRST, SECOND]);
  });

  it("gives a card payment after a bank one its own receipt", async () => {
    const bank = await setup({ a: { cents: 6_000 } });
    await bank.settle();
    await bank.payAgain({ c: { cents: 4_500 } });
    expect(receipts(bank)).toEqual([FIRST, SECOND]);
    expect(await bank.census()).toEqual([]);
  });

  describe("ALP-1418: by bank transfer", () => {
    const BANK_SECOND = keys.groupBankReceipt(SETTLEMENT, "invoice-second");
    const bankGroup = async () => {
      const g = await setup({ a: { cents: 6_000 }, b: { cents: 4_000 } });
      await g.settle();
      return g;
    };
    const cashOf = (g: Awaited<ReturnType<typeof setup>>, key: string) => g.db.rows("memberMoneyLine", { journalId: g.journalOf(key)!.id, side: "DEBIT" })[0]!;

    it.each([["card", cardGroup], ["bank", bankGroup]] as const)("MUTATION: a bank payment after a %s one posts once under its invoice, with its own cash, joiner and bridge", async (_first, first) => {
      const g = await first();
      const before = g.legs(FIRST);
      const { replay } = await g.payAgain({ c: { cents: 4_500 } }, { intent: null });
      expect(receipts(g)).toEqual([FIRST, BANK_SECOND]);
      expect(g.legs(FIRST)).toEqual(before);
      expect(g.legs(BANK_SECOND)).toEqual([["BANK", "DEBIT", 4_500, null, null], ["MEMBER_RECEIVABLE", "CREDIT", 4_500, "member-c", "c"]]);
      expect(cashOf(g, BANK_SECOND).evidence).toMatchObject({ xeroInvoiceId: "invoice-second", stripePaymentIntentId: null });
      expect([g.bridged("a-share", g.journalOf(FIRST)!.id), g.bridged("c-share", g.journalOf(BANK_SECOND)!.id)]).toEqual([true, true]);
      expect(g.collected("c")).toBe(4_500);
      expect(await g.census()).toEqual([]);
      const writes = g.db.writes.length;
      await replay();
      expect(g.db.writes.length).toBe(writes);
    });

    it("MUTATION: the first bank payment's own invoice, reported again, is never a second receipt", async () => {
      const g = await bankGroup();
      await g.payAgain({ c: { cents: 4_500 } }, { intent: null, invoice: "invoice-group" });
      expect(receipts(g)).toEqual([FIRST]);
    });

    it("MUTATION: posts nothing where an earlier bank receipt names no invoice, but a card payment is still told apart from it", async () => {
      const g = await bankGroup();
      cashOf(g, FIRST).evidence = {};
      expect(await readSettlementGroupReceipts(g.db.tx, SETTLEMENT)).toEqual([{ eventKey: FIRST, cashCents: 10_000, payment: { kind: "BANK", invoice: null } }]);
      expect(await g.census()).toEqual([]);
      // Alone, it is still held to what the settlement says it took.
      const settlement = g.db.rows("groupBookingSettlement")[0]!;
      settlement.amountCents = 10_500;
      expect(await g.findings()).toContainEqual(["GROUP_RECEIPT_AMOUNT_DRIFT", null, SETTLEMENT, 500]);
      settlement.amountCents = 10_000;
      await g.payAgain({ c: { cents: 4_500 } }, { intent: null });
      expect(receipts(g)).toEqual([FIRST]);
      await g.payAgain({ d: { cents: 3_000 } });
      expect(receipts(g)).toEqual([FIRST, SECOND]);
    });

    it("MUTATION: posts nothing where the settlement names no invoice, and the census lists the gap", async () => {
      const g = await cardGroup();
      await g.payAgain({ c: { cents: 4_500 } }, { intent: null, invoice: null });
      expect(receipts(g)).toEqual([FIRST]);
      expect(await g.findings()).toEqual([["GROUP_RECEIPT_WITHOUT_EVENT", null, SETTLEMENT, 4_500], ["GROUP_SHARE_UNBRIDGED", "c", "c-share", 4_500]]);
    });

    it("MUTATION: a bank receipt whose key names another invoice than its cash is proven of neither, so nothing more posts", async () => {
      const g = await cardGroup();
      await g.payAgain({ c: { cents: 4_500 } }, { intent: null });
      cashOf(g, BANK_SECOND).evidence = { xeroInvoiceId: "invoice-other" };
      expect(await readSettlementGroupReceipts(g.db.tx, SETTLEMENT)).toEqual([
        { eventKey: FIRST, cashCents: 10_000, payment: { kind: "CARD", intent: "pi_group" } }, { eventKey: BANK_SECOND, cashCents: 4_500, payment: { kind: "UNPROVEN" } }]);
      await g.payAgain({ d: { cents: 3_000 } }, { intent: "pi_third" });
      expect(receipts(g)).toEqual([FIRST, BANK_SECOND]);
    });

    it("MUTATION: a later payment with no provider date is dated when it settles, never the earlier payment's day", async () => {
      const g = await setup({ a: { cents: 6_000, kind: "CARD_CAPTURE" } });
      await g.settle("2026-06-18" as never);
      await g.payAgain({ c: { cents: 4_500 } }, { intent: null });
      expect(day(g.event(FIRST)!.effectiveDate)).toBe("2026-06-18");
      expect(g.event(BANK_SECOND)!.effectiveAt).toEqual(new Date("2026-07-01T00:00:00.000Z"));
      // An earlier payment with no receipt leaves the settlement's own key to the later one, and still not its date.
      const unrecorded = await setup({ a: { cents: 6_000, kind: "CARD_CAPTURE" } });
      await unrecorded.payAgain({ c: { cents: 4_500 } }, { intent: null });
      expect(receipts(unrecorded)).toEqual([FIRST]);
      expect(unrecorded.event(FIRST)!.effectiveAt).toEqual(new Date("2026-07-01T00:00:00.000Z"));
    });

    it("a bank payment settled before this change is listed, and the next payment still has its own receipt", async () => {
      const g = await cardGroup();
      // The share the old settle wrote, with no receipt beside it.
      await g.payAgain({ c: { cents: 4_500, charge: null } }, { intent: null });
      expect(receipts(g)).toEqual([FIRST]);
      expect(await g.findings()).toEqual([["GROUP_RECEIPT_WITHOUT_EVENT", null, SETTLEMENT, 4_500], ["GROUP_SHARE_UNBRIDGED", "c", "c-share", 4_500]]);
      await g.payAgain({ d: { cents: 3_000 } });
      expect(receipts(g)).toEqual([FIRST, SECOND]);
      expect(await g.findings()).toEqual([["GROUP_RECEIPT_WITHOUT_EVENT", null, SETTLEMENT, 4_500], ["GROUP_SHARE_UNBRIDGED", "c", "c-share", 4_500]]);
    });

    it("MUTATION: the census holds each bank payment to its own invoice's receipt", async () => {
      const g = await bankGroup();
      // Moved to a new invoice nobody has paid: the first payment is no longer the settlement's current one.
      Object.assign(g.db.rows("groupBookingSettlement")[0]!, { status: "PENDING", xeroInvoiceId: "invoice-second", amountCents: 4_500 });
      expect(await g.census()).toEqual([]);
      g.db.rows("groupBookingSettlement")[0]!.status = "SUCCEEDED";
      await g.payAgain({ c: { cents: 4_500 } }, { intent: null });
      expect(await g.census()).toEqual([]);
      cashOf(g, FIRST).amountCents = 9_000;
      expect(await g.findings()).toEqual([["GROUP_RECEIPT_AMOUNT_DRIFT", null, "invoice-group", 1_000]]);
      cashOf(g, FIRST).amountCents = 10_000;
      cashOf(g, FIRST).evidence = { xeroInvoiceId: "invoice-second" };
      expect(await g.findings()).toContainEqual(["GROUP_CAPTURE_COUNTED_TWICE", null, "invoice-second", 4_500]);
    });

    it("MUTATION: a bank receipt naming no invoice is never the current card payment's, though it stands alone", async () => {
      const g = await bankGroup();
      cashOf(g, FIRST).evidence = {};
      // Moved to a card payment nobody has made yet.
      Object.assign(g.db.rows("groupBookingSettlement")[0]!, { source: "STRIPE", status: "PENDING", stripePaymentIntentId: "pi_unpaid", xeroInvoiceId: null, amountCents: 4_500 });
      expect(await g.census()).toEqual([]);
    });

    it("MUTATION: a bank receipt naming no invoice is not matched to a settlement whose invoice is not raised yet", async () => {
      const g = await bankGroup();
      cashOf(g, FIRST).evidence = {};
      await g.payAgain({ c: { cents: 4_500 } });
      expect(receipts(g)).toEqual([FIRST, SECOND]);
      // Moved to a bank transfer: the app clears the card payment first, and Xero names the invoice later.
      Object.assign(g.db.rows("groupBookingSettlement")[0]!, { source: "INTERNET_BANKING", status: "PENDING", stripePaymentIntentId: null, xeroInvoiceId: null, amountCents: 3_000 });
      expect(await g.census()).toEqual([]);
    });
  });

  describe("the census reads each payment on its own", () => {
    const paidTwice = async () => {
      const g = await cardGroup();
      await g.payAgain({ c: { cents: 4_500 } });
      expect(await g.census()).toEqual([]);
      return g;
    };
    const cash = (g: Awaited<ReturnType<typeof setup>>, key: string) => g.db.rows("memberMoneyLine", { journalId: g.journalOf(key)!.id, side: "DEBIT" })[0]!;

    it("MUTATION: an earlier payment is held to its own shares, the current one to the settlement's total", async () => {
      const g = await paidTwice();
      cash(g, FIRST).amountCents = 9_000;
      expect(await g.findings()).toEqual([["GROUP_RECEIPT_AMOUNT_DRIFT", null, "pi_group", 1_000]]);
      cash(g, FIRST).amountCents = 10_000;
      g.db.rows("groupBookingSettlement")[0]!.amountCents = 5_000;
      expect(await g.findings()).toEqual([["GROUP_RECEIPT_AMOUNT_DRIFT", null, SETTLEMENT, 500], ["GROUP_SHARE_AMOUNT_DRIFT", null, SETTLEMENT, 500]]);
    });

    it("a new payment minted and not yet paid is no gap", async () => {
      const g = await cardGroup();
      Object.assign(g.db.rows("groupBookingSettlement")[0]!, { status: "PENDING", stripePaymentIntentId: "pi_unpaid", amountCents: 4_500 });
      expect(await g.census()).toEqual([]);
    });

    it("MUTATION: names a payment with no receipt, by its own shares alone", async () => {
      const g = await cardGroup();
      // As before ALP-1367: the settle wrote the second payment's share, and no receipt.
      const { shares } = await g.payAgain({ c: { cents: 4_500, charge: null } });
      expect(shares).toHaveLength(1);
      expect(receipts(g)).toEqual([FIRST]);
      expect(await g.findings()).toEqual([["GROUP_RECEIPT_WITHOUT_EVENT", null, SETTLEMENT, 4_500], ["GROUP_SHARE_UNBRIDGED", "c", "c-share", 4_500]]);
    });

    /** A settled group whose settle posted no receipt, and the refunds Stripe made out of a payment. */
    const unreceipted = (kind: "CARD_CAPTURE" | "BANK_RECEIPT" = "CARD_CAPTURE") => setup({ a: { cents: 6_000, kind }, b: { cents: 4_000, kind } });
    const refund = (g: Awaited<ReturnType<typeof setup>>, child: string, cents: number, intent: string | null) => {
      g.db.seed("paymentRefund", { id: `re_${child}`, paymentId: `${child}-payment`,
        stripeRefundId: `re_${child}`, stripePaymentIntentId: intent, amountCents: cents, status: "succeeded", stripeCreatedAt: new Date("2026-06-25T00:00:00.000Z") });
      // The debt it paid, which says what payment it came out of: a refund of the joiner's own card has none.
      if (intent && intent !== "pi_own") g.db.seed("paymentRecoveryOperation", { id: `debt-${child}`, type: "REFUND_BOOKING_MODIFICATION", status: "SUCCEEDED", bookingId: child, paymentId: `${child}-payment`, paymentIntentId: intent, amountCents: cents,
        idempotencyKey: buildOrganiserChildCancellationRefundKey(SETTLEMENT, child), createdAt: new Date("2026-06-25T00:00:00.000Z") });
    };

    it("MUTATION: a group paid once with a share line missing is listed at what it paid, and its refunds are not over it", async () => {
      const g = await unreceipted();
      const lines = g.db.tables.bookingLedgerLine!;
      lines.splice(lines.findIndex((line) => line.id === "a-share"), 1);
      await g.settle();
      expect(receipts(g)).toEqual([]);
      refund(g, "a", 6_000, "pi_group");
      refund(g, "b", 4_000, "pi_group");
      expect(await g.findings()).toEqual([["GROUP_RECEIPT_WITHOUT_EVENT", null, SETTLEMENT, 10_000], ["GROUP_SHARE_UNBRIDGED", "b", "b-share", 4_000],
        ["GROUP_REFUND_BEFORE_RECEIPT", null, SETTLEMENT, 10_000]]);
    });

    it("an earlier payment with no receipt keeps its own sum beside a current one that has its receipt", async () => {
      const g = await unreceipted();
      refund(g, "a", 6_000, "pi_group");
      refund(g, "b", 4_000, "pi_group");
      await g.payAgain({ c: { cents: 4_500 } });
      expect(receipts(g)).toEqual([FIRST]);
      expect(await g.findings()).toEqual([["GROUP_RECEIPT_WITHOUT_EVENT", null, SETTLEMENT, 10_000], ["GROUP_SHARE_UNBRIDGED", "a", "a-share", 6_000],
        ["GROUP_SHARE_UNBRIDGED", "b", "b-share", 4_000], ["GROUP_REFUND_BEFORE_RECEIPT", null, SETTLEMENT, 10_000]]);
    });

    it("MUTATION: two card payments with no receipt are listed apart, the old shares never against the current total", async () => {
      const g = await unreceipted();
      refund(g, "a", 6_000, "pi_group");
      refund(g, "b", 4_000, "pi_group");
      // The second payment took 5000; its share says 4500, so nothing posts and only the total says what it took.
      await g.payAgain({ c: { cents: 4_500 } }, { amountCents: 5_000 });
      refund(g, "c", 4_500, "pi_second");
      expect(receipts(g)).toEqual([]);
      expect(await g.findings()).toEqual([
        ["GROUP_RECEIPT_WITHOUT_EVENT", null, SETTLEMENT, 10_000], ["GROUP_SHARE_UNBRIDGED", "a", "a-share", 6_000], ["GROUP_SHARE_UNBRIDGED", "b", "b-share", 4_000],
        ["GROUP_REFUND_BEFORE_RECEIPT", null, SETTLEMENT, 10_000],
        ["GROUP_RECEIPT_WITHOUT_EVENT", null, SETTLEMENT, 5_000], ["GROUP_SHARE_UNBRIDGED", "c", "c-share", 4_500], ["GROUP_REFUND_BEFORE_RECEIPT", null, SETTLEMENT, 4_500]]);
    });

    it("MUTATION: bank shares are never the current card payment's", async () => {
      const g = await unreceipted("BANK_RECEIPT");
      await g.payAgain({ c: { cents: 4_500, charge: null } });
      expect((await g.findings()).filter(([kind]) => kind === "GROUP_RECEIPT_WITHOUT_EVENT").map((finding) => finding[3])).toEqual([10_000, 4_500]);
    });

    it("MUTATION: card shares are never the current bank payment's, though no card refund says which payment they were", async () => {
      const g = await unreceipted();
      await g.payAgain({ c: { cents: 4_500, charge: null } }, { intent: null });
      expect(await g.findings()).toEqual([
        ["GROUP_RECEIPT_WITHOUT_EVENT", null, SETTLEMENT, 10_000], ["GROUP_SHARE_UNBRIDGED", "a", "a-share", 6_000], ["GROUP_SHARE_UNBRIDGED", "b", "b-share", 4_000],
        ["GROUP_RECEIPT_WITHOUT_EVENT", null, SETTLEMENT, 4_500], ["GROUP_SHARE_UNBRIDGED", "c", "c-share", 4_500]]);
    });

    it("MUTATION: a card refund naming no payment moves no share, and counts against the payment that paid for its joiner", async () => {
      const g = await unreceipted();
      refund(g, "a", 6_000, "pi_group");
      refund(g, "b", 4_000, "pi_group");
      await g.payAgain({ c: { cents: 4_500 } }, { amountCents: 5_000 });
      refund(g, "c", 2_250, null);
      expect(await g.findings()).toEqual([
        ["GROUP_RECEIPT_WITHOUT_EVENT", null, SETTLEMENT, 10_000], ["GROUP_SHARE_UNBRIDGED", "a", "a-share", 6_000], ["GROUP_SHARE_UNBRIDGED", "b", "b-share", 4_000],
        ["GROUP_REFUND_BEFORE_RECEIPT", null, SETTLEMENT, 10_000],
        ["GROUP_RECEIPT_WITHOUT_EVENT", null, SETTLEMENT, 5_000], ["GROUP_SHARE_UNBRIDGED", "c", "c-share", 4_500], ["GROUP_REFUND_BEFORE_RECEIPT", null, SETTLEMENT, 2_250]]);
    });

    it("MUTATION: a refund of a joiner's own card payment says nothing of the group's", async () => {
      const g = await unreceipted();
      g.db.seed("paymentTransaction", { id: "a-own", paymentId: "a-payment", source: "STRIPE", kind: "ADDITIONAL", status: "REFUNDED", amountCents: 700, stripePaymentIntentId: "pi_own" });
      refund(g, "a", 700, "pi_own");
      g.db.rows("paymentRefund")[0]!.paymentTransactionId = "a-own";
      // The settle posted nothing, and its settlement says it took 10500.
      g.db.rows("groupBookingSettlement")[0]!.amountCents = 10_500;
      expect(await g.findings()).toEqual([["GROUP_RECEIPT_WITHOUT_EVENT", null, SETTLEMENT, 10_500],
        ["GROUP_SHARE_UNBRIDGED", "a", "a-share", 6_000], ["GROUP_SHARE_UNBRIDGED", "b", "b-share", 4_000]]);
    });

    it("MUTATION: shares no receipt covers are not a new payment's until it is captured", async () => {
      const g = await unreceipted();
      Object.assign(g.db.rows("groupBookingSettlement")[0]!, { status: "PENDING", stripePaymentIntentId: "pi_unpaid", amountCents: 4_500 });
      expect((await g.findings())[0]).toEqual(["GROUP_RECEIPT_WITHOUT_EVENT", null, SETTLEMENT, 10_000]);
    });

    it("MUTATION: names a joiner two receipts credit, and one payment two receipts name", async () => {
      const g = await paidTwice();
      const [credit] = g.db.rows("memberMoneyLine", { journalId: g.journalOf(SECOND)!.id, bookingId: "c" });
      g.db.seed("memberMoneyLine", { ...credit, id: "second-credit", bookingId: "a" });
      expect(await g.findings()).toContainEqual(["GROUP_CHILD_COUNTED_TWICE", "a", "a-share", 4_500]);
      const twice = await paidTwice();
      cash(twice, FIRST).evidence = { stripePaymentIntentId: "pi_second" };
      expect(await twice.findings()).toContainEqual(["GROUP_CAPTURE_COUNTED_TWICE", null, "pi_second", 4_500]);
    });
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
