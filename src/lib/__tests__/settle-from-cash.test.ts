import { describe, expect, it, vi } from "vitest";

// Pure units: no database. The modules' Prisma import is stubbed so this file
// loads without a DATABASE_URL.
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
// #4449: the keep's whole refunded total runs the real shared decision
// (`linked-refunded-total.ts`); only the readers it calls on the settle's
// transaction for which notes count, paid-back cash and #4370's failures are
// stubbed. The pure units below call none of them.
const leaves = vi.hoisted(() => ({
  noteCash: new Map<string, string>([["cn-correction", "correction"]]),
  failedCardCents: new Map<string, number>(),
}));
vi.mock("@/lib/xero-inbound/account-credit-modification-notes", () => ({
  readModificationNoteCash: async () => leaves.noteCash,
  noCashModificationNoteIds: async (ids: string[]) => new Set(ids.filter((id) => leaves.noteCash.has(id))),
  invoiceCorrectionNoteIds: async (ids: string[]) => new Set(ids.filter((id) => leaves.noteCash.get(id) === "correction")),
}));
vi.mock("@/lib/xero-inbound/refund-request-paid-back", () => ({ readRefundRequestPaidBackCentsByPaymentId: async () => new Map() }));
vi.mock("@/lib/xero-inbound/failed-card-refund-recount", () => {
  const read = async (tx: unknown, readNotes: (db: unknown) => Promise<unknown>) => ({ notesCounted: await readNotes(tx), centsByPayment: leaves.failedCardCents });
  return {
    readFailedLaterCardRefunds: async () => [],
    readFailedCardRefundRecountCentsIn: (tx: unknown, _payments: unknown, readNotes: (db: unknown) => Promise<unknown>) => read(tx, readNotes),
    readFailedCardRefundRecountCentsByPayment: () => {
      throw new Error("the settle decides on its own transaction, never the root client's snapshot");
    },
  };
});

import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { matchesWhere } from "./support/prisma-where";
import {
  IB_SETTLEMENT_FIGURE_CHECK_EVENT_KIND,
  IB_SETTLEMENT_FIGURE_CHECK_EVENT_REASON,
  IB_UNCOUNTED_NOTE_EXCESS_EVENT_REASON,
} from "@/lib/manual-settlement-reversal-event";
import {
  decideInternetBankingReceiptFigure,
  paidInvoiceFacts,
  planInternetBankingCashSettlement,
  type CashSettlementTransaction,
} from "@/lib/xero-inbound/settle-from-cash";
import { receiptCountsInvoiceCorrections } from "@/lib/xero-inbound/ib-receipt-reasons";
import { cashSettlementMarkerInTransaction, readCashSettlementNotice } from "@/lib/xero-inbound/settle-from-cash-notice";
import { ibSettlementFigureParagraph } from "@/lib/ib-settlement-figure-note";
import { adminBankTransferSettlementFigureTemplate } from "@/lib/email-templates/admin-bank-transfer-settlement";

/**
 * #3979 (`INV-PAY-125`): the one decision on whether a bank transfer's settle
 * records the cash its invoice collected. The reconcile's own suite
 * (`xero-inbound-reconciliation.test.ts`) drives it through the settle; this
 * pins every arm on its own.
 */
const primary = (overrides: Partial<CashSettlementTransaction> = {}): CashSettlementTransaction => ({
  kind: "PRIMARY",
  source: "INTERNET_BANKING",
  status: "PENDING",
  amountCents: 30_000,
  refundedAmountCents: 0,
  ...overrides,
});

const base = {
  refundedAmountCents: 0,
  transactions: [primary()],
  cash: { knownCents: 20_000, complete: true },
  matchedPayments: 1,
  secondInstrument: false,
  appliedNotes: { refundWordedCents: 0, noCashCents: 0 },
};

const rewrite = (receiptCents: number, paymentAmountCents = receiptCents, refundedAmountCents = 0, status = "SUCCEEDED") => ({
  kind: "rewrite",
  receiptCents,
  paymentAmountCents,
  refundedAmountCents,
  status,
});

describe("planInternetBankingCashSettlement (#3979, INV-PAY-125)", () => {
  it("rewrites to the cash at the transition", () => {
    expect(planInternetBankingCashSettlement(base)).toEqual(rewrite(20_000));
  });

  it("rewrites when no PRIMARY row exists yet (the settle mints one)", () => {
    expect(planInternetBankingCashSettlement({ ...base, transactions: [] })).toEqual(rewrite(20_000));
  });

  it("rewrites a FAILED PRIMARY row (a cancelled booking's never-captured payment)", () => {
    expect(planInternetBankingCashSettlement({ ...base, transactions: [primary({ status: "FAILED" })] })).toEqual(
      rewrite(20_000),
    );
  });

  it.each(["SUCCEEDED", "PARTIALLY_REFUNDED", "REFUNDED"] as const)(
    "decides nothing again once the PRIMARY row is %s (a replay)",
    (status) => {
      expect(planInternetBankingCashSettlement({ ...base, transactions: [primary({ status })] })).toEqual({ kind: "replay" });
    },
  );

  it("a card capture refunded before the switch (#1765): the receipt is the cash, the payment the cash plus the card, part refunded", () => {
    const card: CashSettlementTransaction = {
      kind: "PRIMARY",
      source: "STRIPE",
      status: "REFUNDED",
      amountCents: 30_000,
      refundedAmountCents: 30_000,
    };
    expect(
      planInternetBankingCashSettlement({ ...base, refundedAmountCents: 30_000, transactions: [card, primary()] }),
    ).toEqual(rewrite(20_000, 50_000, 30_000, "PARTIALLY_REFUNDED"));
  });

  it("arithmetic pin (#4177): a captured, unrefunded card row beside the bank receipt counts towards the payment's figure, never the receipt", () => {
    // A pin of the plan's arithmetic only, not a proof of #4177's behaviour:
    // that a paid booking whose only card capture is one the superseded-intent
    // machinery holds reaches this plan with `secondInstrument: false` is
    // proven through the settle in `issue-3638-second-instrument-conflict.test.ts`.
    const cardCapture: CashSettlementTransaction = {
      kind: "PRIMARY",
      source: "STRIPE",
      status: "SUCCEEDED",
      amountCents: 30_000,
      refundedAmountCents: 0,
    };
    expect(
      planInternetBankingCashSettlement({ ...base, transactions: [cardCapture, primary()], secondInstrument: false }),
    ).toEqual(rewrite(20_000, 50_000));
  });

  it("a captured addition counts towards the payment's figure, never the receipt", () => {
    const addition: CashSettlementTransaction = {
      kind: "ADDITIONAL",
      source: "STRIPE",
      status: "SUCCEEDED",
      amountCents: 500,
      refundedAmountCents: 0,
    };
    expect(planInternetBankingCashSettlement({ ...base, transactions: [primary(), addition] })).toEqual(
      rewrite(20_000, 20_500),
    );
  });

  it.each([
    ["second-instrument", { secondInstrument: true }],
    ["cash-incomplete", { cash: { knownCents: 20_000, complete: false } }],
    ["cash-zero", { cash: { knownCents: 0, complete: true } }],
    ["several-payments", { matchedPayments: 2 }],
    ["refund-note-applied", { appliedNotes: { refundWordedCents: 1, noCashCents: 0 } }],
    ["folded-refund", { refundedAmountCents: 1 }],
    ["several-primary-rows", { transactions: [primary(), primary()] }],
  ] as const)("keeps the stored figure: %s", (reason, overrides) => {
    expect(planInternetBankingCashSettlement({ ...base, ...overrides })).toEqual({ kind: "keep", reason });
  });

  it("a refund-worded note applied to the invoice keeps the figure even with its fold already in (review D)", () => {
    expect(
      planInternetBankingCashSettlement({
        ...base,
        refundedAmountCents: 10_000,
        appliedNotes: { refundWordedCents: 10_000, noCashCents: 0 },
      }),
    ).toEqual({ kind: "keep", reason: "refund-note-applied" });
  });

  it("clears a fold the invoice's no-cash notes exactly explain, and only then (review A)", () => {
    expect(
      planInternetBankingCashSettlement({
        ...base,
        refundedAmountCents: 10_000,
        appliedNotes: { refundWordedCents: 0, noCashCents: 10_000 },
      }),
    ).toEqual(rewrite(20_000));
    expect(
      planInternetBankingCashSettlement({
        ...base,
        refundedAmountCents: 10_000,
        appliedNotes: { refundWordedCents: 0, noCashCents: 9_999 },
      }),
    ).toEqual({ kind: "keep", reason: "folded-refund" });
  });

  it("a refunded total a row records is not a fold", () => {
    const card: CashSettlementTransaction = {
      kind: "PRIMARY",
      source: "STRIPE",
      status: "PARTIALLY_REFUNDED",
      amountCents: 30_000,
      refundedAmountCents: 10_000,
    };
    expect(
      planInternetBankingCashSettlement({ ...base, refundedAmountCents: 15_000, transactions: [card, primary()] }),
    ).toEqual({ kind: "keep", reason: "folded-refund" });
    expect(
      planInternetBankingCashSettlement({ ...base, refundedAmountCents: 10_000, transactions: [card, primary()] }),
    ).toEqual(rewrite(20_000, 50_000, 10_000, "PARTIALLY_REFUNDED"));
  });

  it("an uncaptured card row does not refuse the rewrite", () => {
    const plan = planInternetBankingCashSettlement({
      ...base,
      transactions: [primary(), { kind: "PRIMARY", source: "STRIPE", status: "FAILED", amountCents: 30_000, refundedAmountCents: 0 }],
    });
    expect(plan).toEqual(rewrite(20_000));
  });
});

describe("receiptCountsInvoiceCorrections (#3979 review A)", () => {
  const receipt = (status: CashSettlementTransaction["status"], reason: string | null) => ({
    kind: "PRIMARY" as const,
    source: "INTERNET_BANKING" as const,
    status,
    reason,
  });

  it("counts a correction against a receipt recorded at the stored figure", () => {
    expect(receiptCountsInvoiceCorrections([receipt("SUCCEEDED", "xero_invoice_paid_reconciliation")])).toBe(true);
    expect(receiptCountsInvoiceCorrections([receipt("SUCCEEDED", null)])).toBe(true);
  });

  it.each(["internet_banking_booking_payment", "internet_banking_switch_at_pay", "legacy_primary_backfill"])(
    "counts it against a receipt still carrying its birth reason %s",
    (reason) => {
      expect(receiptCountsInvoiceCorrections([receipt("SUCCEEDED", reason)])).toBe(true);
    },
  );

  it.each(["xero_part_payment_recognised_at_cancel", "manual_mark_paid", "xero_invoice_cash_never_arrived:xero_invoice_later_cash", "something_new"])(
    "MUTATION: never against a cash-sized receipt (%s) - the stored-figure reasons are an allowlist (#3979 final review)",
    (reason) => {
      expect(receiptCountsInvoiceCorrections([receipt("PARTIALLY_REFUNDED", reason)])).toBe(false);
    },
  );

  it("never against a receipt recorded from cash, or one not captured", () => {
    expect(receiptCountsInvoiceCorrections([receipt("SUCCEEDED", "xero_invoice_paid_cash")])).toBe(false);
    expect(receiptCountsInvoiceCorrections([receipt("PENDING", null)])).toBe(false);
    expect(receiptCountsInvoiceCorrections([])).toBe(false);
  });
});

describe("paidInvoiceFacts (#3979)", () => {
  it("reads the total and the applied notes in cents, dropping unreadable or empty ones", () => {
    expect(
      paidInvoiceFacts({
        total: 123.45,
        creditNotes: [
          { creditNoteID: "cn-1", appliedAmount: 20 },
          { creditNoteID: "cn-2", appliedAmount: 0 },
          { appliedAmount: 5 },
        ],
      }),
    ).toEqual({ totalCents: 12_345, appliedCreditNotes: [{ id: "cn-1", appliedCents: 2_000 }] });
    expect(paidInvoiceFacts({})).toEqual({ totalCents: null, appliedCreditNotes: [] });
  });
});

describe("readCashSettlementNotice (#3979)", () => {
  // Any read through this client fails the test: these plans ask nothing.
  const untouchable = new Proxy({}, {
    get: (_target, property) => {
      throw new Error(`unexpected read of tx.${String(property)}`);
    },
  }) as never;
  const input = {
    recordedCents: 30_000,
    cash: { knownCents: 20_000, complete: true },
    matchedPayments: 1,
    booking: { id: "b-1", finalPriceCents: 25_000, cancelled: false },
    changeFeeCents: null,
  };

  it.each([
    ["a replay", { kind: "replay" } as const],
    ["a second instrument (#3638 alerts on its own)", { kind: "keep", reason: "second-instrument" } as const],
  ])("says nothing, and reads nothing, for %s", async (_label, plan) => {
    expect(await readCashSettlementNotice(untouchable, { ...input, plan })).toBeNull();
  });

  it("does not cross-check a cancelled booking: its late-cash arm alerts on its own", async () => {
    expect(
      await readCashSettlementNotice(untouchable, {
        ...input,
        plan: rewrite(20_000) as never,
        booking: { ...input.booking, cancelled: true },
      }),
    ).toBeNull();
  });
});

describe("the settle's own marker on an invoice (#3979, #5561)", () => {
  const uncountedNoteRow = {
    id: "marker-note",
    bookingId: "b-1",
    type: "CANCELLED",
    reason: IB_UNCOUNTED_NOTE_EXCESS_EVENT_REASON,
    snapshot: { kind: IB_SETTLEMENT_FIGURE_CHECK_EVENT_KIND, invoiceId: "inv-1", alertSentAt: null, uncountedNote: { creditNoteId: "cn-1", excessCents: 10_000 } },
  };
  const settleRow = { ...uncountedNoteRow, id: "marker-settle", reason: IB_SETTLEMENT_FIGURE_CHECK_EVENT_REASON, snapshot: { kind: IB_SETTLEMENT_FIGURE_CHECK_EVENT_KIND, invoiceId: "inv-1", alertSentAt: null } };
  const markerOf = (rows: Array<typeof uncountedNoteRow | typeof settleRow>) =>
    cashSettlementMarkerInTransaction(
      { bookingEvent: { findFirst: async ({ where }: { where: Record<string, unknown> }) => rows.find((row) => matchesWhere(row, where)) ?? null } } as never,
      { bookingId: "b-1", invoiceId: "inv-1", invoiceNumber: "INV-1", notice: null },
    );

  it("MUTATION (#5561): a later delivery never takes an uncounted note's marker for the settle's own", async () => {
    await expect(markerOf([uncountedNoteRow])).resolves.toBeNull();
    await expect(markerOf([uncountedNoteRow, settleRow])).resolves.toMatchObject({ id: "marker-settle" });
  });
});

describe("the alert's words (#3979)", () => {
  it("names the kept figure's reason and who corrects it", () => {
    const text = ibSettlementFigureParagraph({ keptReason: "several-payments", owed: null, hasSupplementaryInvoice: false });
    expect(text).toContain("kept the amount it had recorded instead of the cash, because the invoice matched more than one payment");
    expect(text).toContain("the owner or a developer");
    expect(text).toContain("recorded and refunded amounts together");
  });

  it("says which way the member is out when the cash disagrees with what is owed", () => {
    expect(ibSettlementFigureParagraph({ keptReason: null, owed: "overpaid", hasSupplementaryInvoice: false })).toBe(
      "The member paid more than the booking owes: refund or credit the difference.",
    );
    expect(ibSettlementFigureParagraph({ keptReason: null, owed: "underpaid", hasSupplementaryInvoice: true })).toBe(
      "The member paid less than the booking owes, by more than its supplementary invoice bills: collect the rest.",
    );
  });

  it("#5561 (INV-PAY-180): says what a note that stopped counting left, and claims neither that it was paid nor that it was returned", () => {
    const uncounted = (hasSupplementaryInvoice: boolean, uncountedWithEarlierAlerts: string | null = null) =>
      ibSettlementFigureParagraph({ keptReason: null, owed: null, hasSupplementaryInvoice, uncountedExcess: "$100.00", uncountedWithEarlierAlerts });
    const text = uncounted(false);
    // A cut leaves part of the note still counting, so it never says the note no longer counts.
    expect(text).toContain("A Xero credit note that was taking money off this bank transfer has stopped counting, or counts for less than it did, usually because it was cancelled in Xero, taken off the invoice, or had its amount on the invoice cut. After the refunds that still count and any refund already promised to the member, that leaves $100.00 of the amount recorded above what the booking accounts for.");
    expect(text).not.toContain("no longer counts");
    expect(text).toContain("Those refunds are already taken off, so do not work the figure out again from the amounts below. It covers only this change: money an earlier change left above the booking is not in it. An extra payment still being asked for, or billed on a supplementary invoice, is not part of this bank transfer.");
    // The note may have recorded money that really went back, so the officer looks for that first.
    expect(text).toContain("The app does not know whether the member paid that $100.00, or whether it has already gone back. Check the invoice in Xero, and check first whether the money has already gone back to the member, by a cancellation, a bank transfer or a credit: this credit note may have recorded a refund, and an earlier alert may have been about the same credit note. If this same money was already given back, recorded in the app or not, do not give it back again. Refund or credit it only if the member paid it and has not had it back.");
    expect(text).not.toContain("has not given that money back");
    // A cancel can give back the same money, and only the payment's refunded amount stops it.
    expect(text).toContain("If you give the money back outside the app, or the recorded amount is wrong, ask whoever looks after the club's booking system (the owner or a developer) to correct the payment's recorded and refunded amounts together. If the booking is not cancelled yet, have that done before it is: a later cancellation may otherwise give back some or all of the same money.");
    expect(text).toContain("If that credit note is back on the invoice in full, the app counts it again and nothing is needed for this alert.");
    expect(text).not.toContain("kept the amount");
    expect(text).not.toContain("audit-ib-settled-cash");
    // The one figure in the sum a void can leave stale is named only when it is in the sum.
    const stale = "If that supplementary invoice was cancelled in Xero, the figure may be too high";
    expect(text).not.toContain(stale);
    expect(uncounted(true)).toContain(stale);
    // Two alerts about one bank transfer never add up to more than stands above it.
    expect(text).not.toContain("An earlier alert");
    expect(uncounted(false, "$120.00")).toContain("An earlier alert about this bank transfer may be about some of the same money. Together they are about no more than $120.00. If money was given back for the earlier alert, and that was not recorded on the payment before the booking was cancelled, take it off that $120.00: what is left is the most this alert can still be about, and never more than $100.00.");
  });

  it("MUTATION #5561 (INV-PAY-180): a cancel's ask gives all that was kept above the price to take a policy's money off, and a live void's never does", () => {
    const uncounted = (uncountedKeptAbove?: string | null, uncountedWithEarlierAlerts?: string) =>
      ibSettlementFigureParagraph({ keptReason: null, owed: null, hasSupplementaryInvoice: false, uncountedExcess: "$100.00", uncountedKeptAbove, uncountedWithEarlierAlerts });
    const onlyThisChange = "It covers only this change: money an earlier change left above the booking is not in it.";
    const ofTheTotal = `The app worked it out when the booking was cancelled. In all, $150.00 was kept above the booking's price and any change fee, and that can include money the club's own policy kept on an earlier change, which is not owed back. Before refunding anything, take off that $150.00 what a policy kept, and any money given back for an earlier alert that was not recorded on the payment before the booking was cancelled: what is left, up to $100.00, is the most this email can be about. To find what a policy kept, look in the booking's history for any earlier change that lowered the price, and compare that drop, less any change fee, with what was given back for it: the difference may be money the policy kept. The history does not show what was given back, so look at the member's account credit, or at the credit notes in Xero. Leave out any change made before the invoice was paid, including the one this credit note was for. Its credit note in Xero says "Invoice correction". It only lowered the invoice, so that drop is not money a policy kept.`;
    // An ask with no total reads as a live void's.
    expect(uncounted()).toBe(uncounted(null));
    expect(uncounted(null)).toContain(onlyThisChange);
    // The one sentence is all that differs.
    expect(uncounted("$150.00")).toBe(uncounted(null).replace(onlyThisChange, () => ofTheTotal));
    // Beside an earlier alert, money given back for it comes off once: in the sum above, or here where there is none.
    const both = uncounted("$150.00", "$150.00");
    expect(both).toContain("Together they are about no more than $150.00, less what a policy kept. The sum above already takes off any money given back for the earlier alert, so do not take it off a second time.");
    expect(both).not.toContain("take it off that");
    expect(both.split("not recorded on the payment before the booking was cancelled")).toHaveLength(2);
    expect(uncounted(null, "$150.00")).toContain("take it off that $150.00: what is left");
  });

  it("renders the figures through the club's format", () => {
    const html = adminBankTransferSettlementFigureTemplate(
      {
        memberName: "Ada",
        checkIn: new Date("2026-08-01T00:00:00.000Z"),
        checkOut: new Date("2026-08-02T00:00:00.000Z"),
        bookingId: "b-1",
        keptReason: "folded-refund",
        owed: null,
        hasSupplementaryInvoice: false,
        recordedCents: 30_000,
        cashCents: 20_000,
        owedCents: null,
        uncountedExcessCents: null, uncountedWithEarlierAlertsCents: null, uncountedKeptAboveCents: null,
        xeroInvoiceNumber: "INV-1",
        xeroInvoiceUrl: null,
        bookingUrl: "https://club.test/bookings/b-1",
        reviewUrl: "https://club.test/admin/payments",
      },
      CLUB_FORMAT_TEST,
    );
    expect(html).toContain("Bank Transfer Amount Needs Checking");
    expect(html).toContain("$300.00");
    expect(html).toContain("$200.00");
  });
});

describe("decideInternetBankingReceiptFigure: a keep's whole refunded total (#4449, INV-PAY-126)", () => {
  // A $300 bank transfer kept at its stored figure (Xero's amount paid cannot
  // be quantified). Its links: a $50 refund note an older Xero fold put into
  // the stored total (the receipt rows record none of it), and a $100 invoice
  // correction allocated to the invoice. The cash supports $150 of net.
  const INVOICE = "inv-4449";
  const at = new Date("2026-06-01T00:00:00.000Z");
  function linkFindMany({ where }: { where: { xeroObjectType?: string; role?: unknown; localModel?: string } }) {
    if (where.xeroObjectType === "CREDIT_NOTE" && typeof where.role === "object" && where.role !== null) {
      return [{ localId: "pay-1", xeroObjectId: "cn-refund", role: "REFUND_CREDIT_NOTE", active: true, metadata: { status: "AUTHORISED", total: 50 } }];
    }
    if (where.xeroObjectType === "CREDIT_NOTE" && where.role === "MODIFICATION_CREDIT_NOTE") {
      return [{ xeroObjectId: "cn-correction", metadata: { status: "AUTHORISED" } }];
    }
    // The correction's allocation, found by the invoice; none on the payment itself.
    if (where.xeroObjectType === "ALLOCATION" && where.localModel !== "Payment") {
      return [
        { localId: "edit-1", xeroObjectId: "alloc-1", role: "MODIFICATION_CREDIT_NOTE_ALLOCATION", updatedAt: at, metadata: { creditNoteId: "cn-correction", invoiceId: INVOICE, amountCents: 10_000 } },
      ];
    }
    return [];
  }
  function decide(input: { storedRefundedCents: number; failedCardCents?: number }) {
    leaves.failedCardCents = new Map(input.failedCardCents ? [["pay-1", input.failedCardCents]] : []);
    const tx = {
      paymentTransaction: {
        findMany: async () => [{ kind: "PRIMARY", source: "INTERNET_BANKING", status: "PENDING", amountCents: 30_000, refundedAmountCents: 0, reason: "internet_banking_booking_payment" }],
        aggregate: async () => ({ _sum: { refundedAmountCents: 0 } }),
      },
      // ALP-1230: no refund on the refund list either, so no note is weighed against one.
      manualRefundTask: { aggregate: async () => ({ _sum: { amountCents: null } }) },
      memberCredit: { findMany: async () => [] },
      xeroObjectLink: { findMany: linkFindMany },
      // #5466: no edit on the booking anchors a note.
      bookingModification: { findMany: async () => [] },
    };
    return decideInternetBankingReceiptFigure(tx as never, {
      invoiceId: INVOICE,
      payment: { id: "pay-1", bookingId: "booking-1", amountCents: 30_000, refundedAmountCents: input.storedRefundedCents },
      cash: { knownCents: 15_000, complete: false },
      matchedPayments: 1,
      secondInstrument: false,
      invoice: { totalCents: 30_000, appliedCreditNotes: [{ id: "cn-correction", appliedCents: 10_000 }] },
    });
  }

  it("MUTATION (rows-explain precondition, increment): a stored total the rows do not explain is replaced by the links' whole $150", async () => {
    // Before #4449 a stored $50 the rows do not record counted nothing (left to the after-commit recount);
    // an increment would write $50 + $150 = $200.
    const decided = await decide({ storedRefundedCents: 5_000 });
    expect(decided.plan).toMatchObject({ kind: "keep" });
    expect(decided.paymentColumns).toEqual({ amountCents: 30_000, refundedAmountCents: 15_000, status: "PARTIALLY_REFUNDED" });
    expect(decided.floorAlert).toBeNull();
  });

  it("the same $150 from a stored total of nothing, so the figure never depends on what was stored", async () => {
    await expect(decide({ storedRefundedCents: 0 })).resolves.toMatchObject({ paymentColumns: { refundedAmountCents: 15_000 } });
  });

  it("writes nothing when the stored total is already the links' figure", async () => {
    await expect(decide({ storedRefundedCents: 15_000 })).resolves.toMatchObject({ paymentColumns: null });
  });

  it("#4370 (INV-PAY-155): what failed-later card refunds take off comes off the keep's figure too", async () => {
    await expect(decide({ storedRefundedCents: 0, failedCardCents: 2_000 })).resolves.toMatchObject({ paymentColumns: { refundedAmountCents: 13_000 } });
  });
});
