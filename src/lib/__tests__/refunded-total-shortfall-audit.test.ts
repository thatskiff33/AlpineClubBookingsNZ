import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
// ALP-1068: the recount's own reading is proved in `recounted-refunded-total.realdb.test.ts`, this audit over it included.
const recount = vi.hoisted(() => vi.fn());
vi.mock("@/lib/xero-inbound/recounted-refunded-total", () => ({ readRecountedRefundedTotal: recount }));
// The live note links, read once: which payments one can reach. None by default.
const reach = vi.hoisted(() => ({ load: vi.fn(), can: vi.fn((payment: { id: string }) => payment.id === "") }));
vi.mock("@/lib/xero-inbound/live-note-link", () => ({ loadLiveNoteLinkReach: reach.load.mockImplementation(async () => reach.can) }));

import {
  auditRefundedTotalShortfalls,
  deriveRefundedTotalShortfall,
  formatRefundedTotalShortfallReport,
  type RefundedTotalShortfallRow,
} from "@/lib/refunded-total-shortfall-audit";
import { ACCOUNT_CREDIT_DISPOSITION_WHERE } from "@/lib/stripe-cash-refund-evidence";
import { CARD_REFUND_BANK_RECORD_TASK_WHERE } from "@/lib/card-refund-bank-record";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

function row(overrides: Partial<RefundedTotalShortfallRow> = {}): RefundedTotalShortfallRow {
  return {
    paymentId: "pay_1",
    bookingId: "booking_1",
    amountCents: 40000,
    refundedAmountCents: 10000,
    cardRefundCents: 5000,
    accountCreditCents: 10000,
    paidAnotherWayCents: 0,
    shortfallPaybackCents: 0,
    invoiceCorrectionCents: 0,
    recountedCents: 0,
    cancelledRowsCents: null,
    ...overrides,
  };
}

describe("deriveRefundedTotalShortfall (#3640)", () => {
  it("reports the payment the old max left behind: $100 credit + $50 card stored as $100", () => {
    expect(deriveRefundedTotalShortfall(row())).toMatchObject({
      expectedFloorCents: 15000,
      shortfallCents: 5000,
      attributableCents: 5000,
      unattributedCents: 0,
    });
  });

  it("does NOT attribute a credit with no card refund to the old arithmetic (e.g. IB cash that became credit on a cancelled booking)", () => {
    expect(
      deriveRefundedTotalShortfall(
        row({ amountCents: 30000, refundedAmountCents: 0, cardRefundCents: 0, accountCreditCents: 30000 }),
      ),
    ).toMatchObject({ shortfallCents: 30000, attributableCents: 0, unattributedCents: 30000 });
  });

  it("attributes at most the smaller of card refund and credit; the rest is another reason", () => {
    expect(
      deriveRefundedTotalShortfall(
        row({ refundedAmountCents: 0, cardRefundCents: 5000, accountCreditCents: 10000 }),
      ),
    ).toMatchObject({ shortfallCents: 15000, attributableCents: 5000, unattributedCents: 10000 });
  });

  it("reports nothing when the stored total already covers both", () => {
    expect(deriveRefundedTotalShortfall(row({ refundedAmountCents: 15000 }))).toBeNull();
  });

  it("reports nothing when the stored total is ABOVE the floor (pre-ledger refunds, folded notes)", () => {
    expect(deriveRefundedTotalShortfall(row({ refundedAmountCents: 18000 }))).toBeNull();
  });

  it("#4280: counts a Paid another way close's bank cash, and lists the total a failed late card refund left below it as another reason", () => {
    // $200 captured, closed as paid another way for $200; the late card refund
    // failed and took the total to $0 before #4280.
    expect(
      deriveRefundedTotalShortfall(
        row({ amountCents: 20000, refundedAmountCents: 0, cardRefundCents: 0, accountCreditCents: 0, paidAnotherWayCents: 20000 }),
      ),
    ).toMatchObject({ expectedFloorCents: 20000, shortfallCents: 20000, attributableCents: 0, unattributedCents: 20000 });
    // A part close: only what was paid back.
    expect(
      deriveRefundedTotalShortfall(
        row({ amountCents: 20000, refundedAmountCents: 12000, cardRefundCents: 0, accountCreditCents: 0, paidAnotherWayCents: 12000 }),
      ),
    ).toBeNull();
    // With credit beside it, capped at what was captured.
    expect(
      deriveRefundedTotalShortfall(
        row({ amountCents: 20000, refundedAmountCents: 5000, cardRefundCents: 0, accountCreditCents: 5000, paidAnotherWayCents: 20000 }),
      ),
    ).toMatchObject({ expectedFloorCents: 20000, shortfallCents: 15000 });
  });

  it("#4280: what only a close's bank cash explains is never attributed to the old arithmetic", () => {
    // $50 card + $100 credit stored as $300 with a $200 close: the floor
    // without the close ($150) is met, so none of the $50 short is attributed to
    // #3640. The figures cannot say which cause it is (a failure that took the
    // close's cash, or a #3640 loss the close's cash masks), so it is listed for
    // a person, never counted as #3640's.
    expect(
      deriveRefundedTotalShortfall(row({ refundedAmountCents: 30000, cardRefundCents: 5000, accountCreditCents: 10000, paidAnotherWayCents: 20000 })),
    ).toMatchObject({ expectedFloorCents: 35000, shortfallCents: 5000, attributableCents: 0, unattributedCents: 5000 });
    // Short below the floor without it too: #3640's part is what it was before the close counted.
    expect(
      deriveRefundedTotalShortfall(row({ refundedAmountCents: 10000, cardRefundCents: 5000, accountCreditCents: 10000, paidAnotherWayCents: 20000 })),
    ).toMatchObject({ expectedFloorCents: 35000, shortfallCents: 25000, attributableCents: 5000, unattributedCents: 20000 });
  });

  it("#4488: counts a completed card refund shortfall's bank cash beside a close's: $200 closed and $100 paid back, stored $200, is $100 short", () => {
    // Worked example 1 after a late card refund's failure took charge A down before #4488.
    expect(
      deriveRefundedTotalShortfall(
        row({ amountCents: 30000, refundedAmountCents: 20000, cardRefundCents: 0, accountCreditCents: 0, paidAnotherWayCents: 20000, shortfallPaybackCents: 10000 }),
      ),
    ).toMatchObject({ expectedFloorCents: 30000, shortfallCents: 10000, attributableCents: 0, unattributedCents: 10000 });
    // Its total still holding both: nothing short.
    expect(
      deriveRefundedTotalShortfall(
        row({ amountCents: 30000, refundedAmountCents: 30000, cardRefundCents: 0, accountCreditCents: 0, paidAnotherWayCents: 20000, shortfallPaybackCents: 10000 }),
      ),
    ).toBeNull();
  });

  it("#4488: the cap binds with shortfall cash in the sum: $150 card + $100 closed + $100 paid back on a $300 capture is a $300 floor", () => {
    // Card refunds plus the close fall short of the capture ($250), so only a
    // shortfall term kept inside min(captured, ...) holds the floor at $300.
    expect(
      deriveRefundedTotalShortfall(
        row({ amountCents: 30000, refundedAmountCents: 20000, cardRefundCents: 15000, accountCreditCents: 0, paidAnotherWayCents: 10000, shortfallPaybackCents: 10000 }),
      ),
    ).toMatchObject({ expectedFloorCents: 30000, shortfallCents: 10000 });
  });

  it("#4488: what only a shortfall's bank cash explains is never attributed to the old arithmetic", () => {
    // As #4280's close above: $50 card + $100 credit stored as $300 with a $200 shortfall paid back.
    expect(
      deriveRefundedTotalShortfall(row({ refundedAmountCents: 30000, cardRefundCents: 5000, accountCreditCents: 10000, shortfallPaybackCents: 20000 })),
    ).toMatchObject({ expectedFloorCents: 35000, shortfallCents: 5000, attributableCents: 0, unattributedCents: 5000 });
  });

  it("#4280: caps the floor at what was captured when a counted card refund and a close's cash exceed it", () => {
    // $200 captured, closed for $200, and a $50 card refund that succeeded too (paid twice): $250 > $200.
    expect(
      deriveRefundedTotalShortfall(
        row({ amountCents: 20000, refundedAmountCents: 20000, cardRefundCents: 5000, accountCreditCents: 0, paidAnotherWayCents: 20000 }),
      ),
    ).toBeNull();
  });

  it("MUTATION (ALP-1068) counts an invoice correction beside the credit a cancel gave: $300 paid, $100 corrected, $250 credited is $50 short, never #3640's", () => {
    const cancelled = { amountCents: 30000, refundedAmountCents: 25000, cardRefundCents: 0, accountCreditCents: 25000, invoiceCorrectionCents: 10000 };
    expect(deriveRefundedTotalShortfall(row(cancelled))).toMatchObject({ expectedFloorCents: 30000, shortfallCents: 5000, attributableCents: 0, unattributedCents: 5000 });
    // The cancel that knew of the correction credited $200, and its total holds both.
    expect(deriveRefundedTotalShortfall(row({ ...cancelled, refundedAmountCents: 30000, accountCreditCents: 20000 }))).toBeNull();
  });

  it("MUTATION (ALP-1068) measures a cancelled booking against its rows: the cancel's own note in Xero makes the total read whole", () => {
    // $250 credited where $200 was right: stored $300 once the $250 note is counted beside the $100 correction.
    const cancelled = { amountCents: 30000, refundedAmountCents: 30000, cardRefundCents: 0, accountCreditCents: 25000, invoiceCorrectionCents: 10000, cancelledRowsCents: 25000 };
    expect(deriveRefundedTotalShortfall(row(cancelled))).toMatchObject({ expectedFloorCents: 35000, shortfallCents: 10000, attributableCents: 0, unattributedCents: 10000 });
    // At 50%: $125 credited where $100 was right, stored $225, rows $125.
    expect(deriveRefundedTotalShortfall(row({ ...cancelled, refundedAmountCents: 22500, accountCreditCents: 12500, cancelledRowsCents: 12500 }))).toMatchObject({ expectedFloorCents: 22500, shortfallCents: 10000 });
    // The cancel that knew of the correction put it on the rows, beside its own $200, or its $100 at 50%.
    expect(deriveRefundedTotalShortfall(row({ ...cancelled, accountCreditCents: 20000, cancelledRowsCents: 30000 }))).toBeNull();
    expect(deriveRefundedTotalShortfall(row({ ...cancelled, refundedAmountCents: 20000, accountCreditCents: 10000, cancelledRowsCents: 20000 }))).toBeNull();
  });

  it.each([25000, 28000, 30000])("MUTATION (ALP-1068) lists the whole correction a cancelled booking's rows lack however much too much was credited: %i cents where 20000 was right", (credited) => {
    const cancelled = { amountCents: 30000, refundedAmountCents: 30000, cardRefundCents: 0, accountCreditCents: credited, invoiceCorrectionCents: 10000, cancelledRowsCents: credited };
    expect(deriveRefundedTotalShortfall(row(cancelled))).toMatchObject({ expectedFloorCents: credited + 10000, shortfallCents: 10000, attributableCents: 0, unattributedCents: 10000 });
  });

  it("(ALP-1068) lists late cash credited in full beside the correction, as neither is on a row: right, and the report's rule has to say so", () => {
    // $300 recorded when $200 came in after the cancel, $100 corrected: the member's $200 went to account credit and wrote no row.
    const lateCash = { amountCents: 30000, refundedAmountCents: 10000, cardRefundCents: 0, accountCreditCents: 20000, invoiceCorrectionCents: 10000, cancelledRowsCents: 0 };
    expect(deriveRefundedTotalShortfall(row(lateCash))).toMatchObject({ shortfallCents: 30000, attributableCents: 0 });
  });

  it("MUTATION (ALP-1068) never attributes more to the old arithmetic than is short: rows above the stored total", () => {
    expect(
      deriveRefundedTotalShortfall(row({ refundedAmountCents: 10000, cancelledRowsCents: 14000, invoiceCorrectionCents: 100 })),
    ).toMatchObject({ expectedFloorCents: 15100, shortfallCents: 1100, attributableCents: 1100, unattributedCents: 0 });
  });

  it("MUTATION (ALP-1068) expects at least what a recount would store: $50 handed back beside a dropped $100 correction is $100 short", () => {
    // No disposition records the $50, so the corrections alone would put the floor at $100.
    expect(
      deriveRefundedTotalShortfall(row({ amountCents: 30000, refundedAmountCents: 5000, cardRefundCents: 0, accountCreditCents: 0, invoiceCorrectionCents: 10000, recountedCents: 15000 })),
    ).toMatchObject({ expectedFloorCents: 15000, shortfallCents: 10000, attributableCents: 0, unattributedCents: 10000 });
  });

  it("MUTATION (ALP-1068) what only a correction explains is never attributed to the old arithmetic", () => {
    expect(
      deriveRefundedTotalShortfall(row({ refundedAmountCents: 15000, cardRefundCents: 5000, accountCreditCents: 10000, invoiceCorrectionCents: 10000, recountedCents: 25000 })),
    ).toMatchObject({ expectedFloorCents: 25000, shortfallCents: 10000, attributableCents: 0, unattributedCents: 10000 });
  });

  it("caps the floor at what was captured", () => {
    expect(
      deriveRefundedTotalShortfall(
        row({ refundedAmountCents: 35000, cardRefundCents: 35000, accountCreditCents: 10000 }),
      ),
    ).toMatchObject({ expectedFloorCents: 40000, shortfallCents: 5000, attributableCents: 5000 });
  });
});

describe("auditRefundedTotalShortfalls (#3640) - read only", () => {
  // Only the read methods exist: a write would throw, so the audit cannot
  // write by accident. #4280: it reads inside ONE read-only snapshot, so the
  // client's `$transaction` hands the same reads to it as its transaction.
  /** A card payment, which can hold no correction beside its rows. */
  const CARD = { source: "STRIPE", status: "PARTIALLY_REFUNDED", xeroInvoiceId: null, transactions: [] };
  function fakeDb(more: Array<Record<string, unknown>> = []) {
    const reads = {
      // `withReadOnlySnapshot`'s `SET TRANSACTION READ ONLY`, the only statement it runs.
      $executeRaw: vi.fn(async () => 0),
      payment: {
        findMany: vi.fn(async () => [
          { id: "pay_short", bookingId: "booking_short", amountCents: 40000, refundedAmountCents: 10000 },
          { id: "pay_ok", bookingId: "booking_ok", amountCents: 40000, refundedAmountCents: 15000 },
          { id: "pay_card_only", bookingId: "booking_card_only", amountCents: 20000, refundedAmountCents: 5000 },
          // IB cash paid after the booking was cancelled, held as credit: the
          // mirror was never touched, and the old arithmetic had no part in it.
          { id: "pay_ib_after_cancel", bookingId: "booking_ib", amountCents: 30000, refundedAmountCents: 0 },
          // #4280: a close's $200 taken out by a late card refund's failure, and one whose total still holds it.
          { id: "pay_paw_short", bookingId: "booking_paw_short", amountCents: 20000, refundedAmountCents: 0 },
          { id: "pay_paw_ok", bookingId: "booking_paw_ok", amountCents: 20000, refundedAmountCents: 20000 },
          // #4488: worked example 1 - a $200 close and a $100 shortfall paid back, left at $200 by a failed late card refund.
          { id: "pay_shortfall_short", bookingId: "booking_shortfall_short", amountCents: 30000, refundedAmountCents: 20000 },
          ...more,
        ].map((payment) => ({ ...CARD, ...payment }))),
      },
      paymentRefund: {
        groupBy: vi.fn(async () => [
          { paymentId: "pay_short", status: "succeeded", _sum: { amountCents: 5000 } },
          // A refund that returned no money is not counted.
          { paymentId: "pay_short", status: "failed", _sum: { amountCents: 2000 } },
          { paymentId: "pay_ok", status: "succeeded", _sum: { amountCents: 5000 } },
          { paymentId: "pay_card_only", status: "pending", _sum: { amountCents: 5000 } },
        ]),
      },
      memberCredit: {
        groupBy: vi.fn(async () => [
          { sourceBookingId: "booking_short", _sum: { amountCents: 10000 } },
          { sourceBookingId: "booking_ok", _sum: { amountCents: 10000 } },
          { sourceBookingId: "booking_ib", _sum: { amountCents: 30000 } },
        ]),
      },
      // #4280, #4488: the card refunds' bank records, through the one reader.
      manualRefundTask: {
        findMany: vi.fn(async () => [
          { paymentId: "pay_paw_short", kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: "card-refund-paid-another-way:op-1", amountCents: 20000 },
          { paymentId: "pay_paw_ok", kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: "card-refund-paid-another-way:op-2", amountCents: 20000 },
          { paymentId: "pay_shortfall_short", kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: "card-refund-paid-another-way:op-3", amountCents: 20000 },
          { paymentId: "pay_shortfall_short", kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: "cancel-card-shortfall:booking_shortfall_short", amountCents: 10000 },
        ]),
      },
    };
    const $transaction = vi.fn(async (run: (tx: typeof reads) => Promise<unknown>, options: unknown) => {
      void options;
      return run(reads);
    });
    return { ...reads, $transaction };
  }

  it("lists each payment short of card refunds + account credit, with the shortfall", async () => {
    const db = fakeDb();

    const result = await auditRefundedTotalShortfalls({ db: db as never });

    expect(result.scannedPayments).toBe(7);
    expect(result.findings).toEqual([
      expect.objectContaining({
        paymentId: "pay_short",
        cardRefundCents: 5000,
        accountCreditCents: 10000,
        expectedFloorCents: 15000,
        attributableCents: 5000,
        unattributedCents: 0,
      }),
      expect.objectContaining({
        paymentId: "pay_ib_after_cancel",
        attributableCents: 0,
        unattributedCents: 30000,
      }),
      expect.objectContaining({
        paymentId: "pay_paw_short",
        paidAnotherWayCents: 20000,
        expectedFloorCents: 20000,
        attributableCents: 0,
        unattributedCents: 20000,
      }),
      expect.objectContaining({
        paymentId: "pay_shortfall_short",
        paidAnotherWayCents: 20000,
        shortfallPaybackCents: 10000,
        expectedFloorCents: 30000,
        shortfallCents: 10000,
        attributableCents: 0,
        unattributedCents: 10000,
      }),
    ]);
    expect(result.totalAttributableCents).toBe(5000);
    expect(result.totalUnattributedCents).toBe(60000);
  });

  it("MUTATION (ALP-1068) asks the recount only for a bank transfer whose receipt is captured, with the refunds its rows carry", async () => {
    const receipt = { kind: "PRIMARY", source: "INTERNET_BANKING", status: "PARTIALLY_REFUNDED", refundedAmountCents: 5000 };
    const bank = (id: string, transactions: unknown[]) => ({
      id, bookingId: `booking_${id}`, amountCents: 30000, refundedAmountCents: 5000, source: "INTERNET_BANKING", status: "PARTIALLY_REFUNDED", xeroInvoiceId: `invoice_${id}`, transactions,
    });
    reach.load.mockClear();
    reach.can.mockImplementation((payment) => payment.id !== "pay_unreached");
    recount.mockReset().mockImplementation(async (_db: unknown, payment: { id: string }) =>
      payment.id === "pay_none"
        ? { refundedAmountCents: 9000, correctionCents: 0, rowsCarryTheCorrection: false }
        : payment.id === "pay_above" ? { refundedAmountCents: 5000, correctionCents: 10000, rowsCarryTheCorrection: true }
        : { refundedAmountCents: 15000, correctionCents: 10000, rowsCarryTheCorrection: payment.id === "pay_cancelled" });

    const result = await auditRefundedTotalShortfalls({
      db: fakeDb([
        bank("pay_dropped", [receipt]),
        bank("pay_cancelled", [receipt]),
        // ALP-1230 (`INV-PAY-194`): no correction, but its recount would store more: a refund only its note records.
        bank("pay_none", [receipt]),
        // No live note link reaches it: never decided.
        bank("pay_unreached", [receipt]),
        // Its $100 correction is on the stored $150 alone; a recount would store the rows' $50.
        { ...bank("pay_above", [receipt]), refundedAmountCents: 15000 },
        bank("pay_unpaid", [{ ...receipt, status: "PENDING" }]),
        bank("pay_card_row", [{ ...receipt, source: "STRIPE" }]),
      ]) as never,
    });

    expect(recount.mock.calls.map(([, payment, rows]) => [payment.id, rows])).toEqual([["pay_dropped", 5000], ["pay_cancelled", 5000], ["pay_none", 5000], ["pay_above", 5000]]);
    expect(reach.load).toHaveBeenCalledTimes(1);
    const found = result.findings.filter((finding) => finding.invoiceCorrectionCents > 0);
    expect(found).toEqual([
      expect.objectContaining({ paymentId: "pay_dropped", recountedCents: 15000, expectedFloorCents: 15000, attributableCents: 0, unattributedCents: 10000 }),
      // Cancelled: its rows carry the correction, so what a recount would add to them says nothing.
      // Measured against its rows, so its larger stored total hides nothing.
      expect.objectContaining({ paymentId: "pay_above", cancelledRowsCents: 5000, expectedFloorCents: 10000, shortfallCents: 5000 }),
      expect.objectContaining({ paymentId: "pay_cancelled", recountedCents: 0, cancelledRowsCents: 5000, expectedFloorCents: 10000, attributableCents: 0, unattributedCents: 5000 }),
    ]);
    expect(result.findings).toContainEqual(expect.objectContaining({ paymentId: "pay_none", invoiceCorrectionCents: 0, recountedCents: 9000, shortfallCents: 4000, attributableCents: 0 }));
    expect(result.aboveRecount).toEqual([
      { paymentId: "pay_above", bookingId: "booking_pay_above", amountCents: 30000, refundedAmountCents: 15000, wouldStoreCents: 5000, invoiceCorrectionCents: 10000 },
    ]);
    const [attributed, other, above] = formatRefundedTotalShortfallReport(result, CLUB_FORMAT_TEST).split(/^## (?:Short for another reason|Cancelled bookings).*$/m);
    expect(attributed).not.toContain("pay_dropped");
    expect(attributed).toContain("1 on a cancelled booking with a stored total the next recount would lower.");
    expect(other).toContain("booking cancelled: refunds on its payment records $50.00)");
    expect(other).toContain("or may have been right");
    // What an officer must take off or add before calling any of it given twice.
    for (const step of ["not what was given twice", "if nothing had been paid at the cancel, skip steps 1 and 2: the cash that arrived is right", "owed back, before the cancel", "less any change fee", "the refund share", "then take off its fixed fee", "not below zero", "add in full any cash that arrived after the cancel", "the hand-backs step 1 took off, and any refund appeal"]) expect(other).toContain(step);
    expect(above).toContain("pay_above  booking booking_pay_above  would fall by $100.00");
    expect(above).toContain("cannot be told apart");
    expect(other).toContain("invoice corrections $100.00)");
    expect(other).toContain("a recount dropped an invoice correction counted on a paid bank transfer");
  });

  it("counts account credit with the one definition the cash-evidence module reads", async () => {
    const db = fakeDb();

    await auditRefundedTotalShortfalls({ db: db as never });

    expect(db.memberCredit.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining(ACCOUNT_CREDIT_DISPOSITION_WHERE),
      }),
    );
  });

  it("#4280: reads every source in ONE read-only snapshot, and the card refunds' bank cash through the one reader", async () => {
    const db = fakeDb();

    await auditRefundedTotalShortfalls({ db: db as never });

    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ isolationLevel: "RepeatableRead" }));
    expect(db.$executeRaw).toHaveBeenCalledTimes(1);
    expect(String((db.$executeRaw.mock.calls[0] as unknown[] | undefined)?.[0])).toContain("SET TRANSACTION READ ONLY");
    expect(db.manualRefundTask.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { ...CARD_REFUND_BANK_RECORD_TASK_WHERE, paymentId: { not: null } } }),
    );
  });

  it("formats a report that names the payment and says nothing is repaired", async () => {
    const result = await auditRefundedTotalShortfalls({ db: fakeDb() as never });

    const report = formatRefundedTotalShortfallReport(result, CLUB_FORMAT_TEST);

    expect(report).toContain("read only");
    expect(report).toContain("Nothing here is repaired");
    expect(report).not.toContain("pay_ok");
    // The two causes are reported apart, so the #3640 repair question is asked
    // only about the payments it can explain.
    const [attributed, other] = report.split("## Short for another reason");
    expect(attributed).toContain("pay_short");
    expect(attributed).not.toContain("pay_ib_after_cancel");
    expect(other).toContain("pay_ib_after_cancel");
    // #4280 review (money F2, F3): the causes the figures cannot tell apart, said as such.
    expect(other).toContain("a #3640 loss that a later close's or shortfall's cash masked");
    expect(other).toContain("Stuck States' \"paid twice\" list");
    expect(other).toContain("still pending is transient");
    expect(other).toContain("paid another way $200.00");
    // #4488: the shortfall's bank cash is named on its line, and as a cause.
    expect(other).toContain("pay_shortfall_short  booking booking_shortfall_short  short $100.00");
    expect(other).toContain("card refund shortfall paid back $100.00");
    expect(other).toContain("after a card refund shortfall was paid back by bank");
  });

  it("#4488: the --json output carries the shortfall's bank cash on its finding", async () => {
    const result = await auditRefundedTotalShortfalls({ db: fakeDb() as never });
    const parsed = JSON.parse(JSON.stringify(result)) as { findings: Array<Record<string, unknown>> };
    expect(parsed.findings.find((finding) => finding.paymentId === "pay_shortfall_short")).toMatchObject({ shortfallPaybackCents: 10000, paidAnotherWayCents: 20000 });
  });
});
