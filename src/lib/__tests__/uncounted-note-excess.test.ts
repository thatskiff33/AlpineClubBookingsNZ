/**
 * #5561 (`INV-PAY-179`): what a credit note that stopped counting leaves on a
 * bank transfer above its booking is recorded for an officer, in the
 * transaction that lowered the refunded total. The real-PostgreSQL void,
 * sweep and cancel are in `kept-settle-queued-cancel.realdb.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ owed: vi.fn(), handBack: vi.fn(), invoiceIds: vi.fn() }));
vi.mock("@/lib/booking-amount-owed", () => ({ readBookingAmountOwed: mocks.owed }));
vi.mock("@/lib/edit-refund-hand-back", () => ({ openNonCancellationHandBackCents: mocks.handBack }));
vi.mock("@/lib/xero-inbound/bank-transfer-payment-of-invoice", () => ({ decisionInvoiceIdsOf: mocks.invoiceIds }));

import type { Prisma } from "@prisma/client";
import { IB_UNCOUNTED_NOTE_EXCESS_EVENT_REASON, NOT_A_SETTLEMENT_MARKER_WHERE, settlementMarkerOf } from "@/lib/manual-settlement-reversal-event";
import { lowersBankTransferRefundedTotal, recordUncountedNoteExcess, type UncountedNotePayment } from "@/lib/xero-inbound/uncounted-note-excess";

const create = vi.fn();
const findUniqueOrThrow = vi.fn();
const edits = vi.fn();
const supplementaryLinks = vi.fn();
const supplementaryOperations = vi.fn();
const tx = {
  payment: { findUniqueOrThrow },
  bookingEvent: { create },
  bookingModification: { findMany: edits },
  xeroObjectLink: { findMany: supplementaryLinks },
  xeroSyncOperation: { findMany: supplementaryOperations },
} as unknown as Prisma.TransactionClient;

/** $300 recorded on a transfer with a $100 correction counted refunded, before the note stopped counting. */
const payment: UncountedNotePayment = {
  id: "pay-1",
  bookingId: "booking-1",
  source: "INTERNET_BANKING",
  amountCents: 30_000,
  refundedAmountCents: 10_000,
  xeroInvoiceId: "inv-1",
  booking: { organiserSettled: false },
};
const facts = {
  changeFeeCents: 0,
  additionalAmountCents: 0,
  additionalPaymentStatus: null as string | null,
  xeroInvoiceNumber: "INV-1",
  booking: { status: "PAID", finalPriceCents: 20_000 },
  transactions: [{ kind: "PRIMARY", status: "SUCCEEDED", bookingModificationId: null as string | null }],
};
const record = (input: { payment?: Partial<UncountedNotePayment>; refundedAmountCents?: number; unprovenUnrefund?: "no-payment-records" } = {}) =>
  recordUncountedNoteExcess(tx, {
    payment: { ...payment, ...input.payment },
    decided: { refundedAmountCents: input.refundedAmountCents ?? 0, unprovenUnrefund: input.unprovenUnrefund ?? null },
    creditNoteId: "cn-1",
  });
const recordedExcess = () => create.mock.calls.map(([call]) => call.data.amountCents);

beforeEach(() => {
  vi.clearAllMocks();
  findUniqueOrThrow.mockResolvedValue(facts);
  mocks.owed.mockResolvedValue({ dueCents: 20_000 });
  mocks.handBack.mockResolvedValue(0);
  edits.mockResolvedValue([]);
  supplementaryOperations.mockResolvedValue([]);
  mocks.invoiceIds.mockResolvedValue(new Map([["pay-1", "inv-1"]]));
});

describe("the excess a credit note that stopped counting leaves on a bank transfer (#5561)", () => {
  it("records one admin-only marker with the excess, the figures and its alert owed", async () => {
    await record();
    expect(create).toHaveBeenCalledTimes(1);
    const { data } = create.mock.calls[0]![0];
    expect(data).toEqual({
      bookingId: "booking-1",
      type: "CANCELLED",
      actorMemberId: null,
      amountCents: 10_000,
      reason: IB_UNCOUNTED_NOTE_EXCESS_EVENT_REASON,
      snapshot: {
        kind: "ib_settlement_figure_check",
        invoiceId: "inv-1",
        invoiceNumber: "INV-1",
        refusal: null,
        recordedCents: 30_000,
        cashCents: null,
        cashComplete: false,
        owedCents: 20_000,
        hasSupplementaryInvoice: false,
        uncountedNote: { creditNoteId: "cn-1", excessCents: 10_000 },
        alertSentAt: null,
      },
    });
    // It cancels nothing: every reader of cancellations leaves it out, by kind and by reason.
    expect(settlementMarkerOf(data)?.adminTitle).toBe("Bank-transfer amount needs checking");
    expect(NOT_A_SETTLEMENT_MARKER_WHERE.OR[1]).toEqual({ reason: { notIn: expect.arrayContaining([IB_UNCOUNTED_NOTE_EXCESS_EVENT_REASON]) } });
    expect(mocks.owed).toHaveBeenCalledWith({ id: "booking-1", finalPriceCents: 20_000, payment: { changeFeeCents: 0 } }, tx);
  });

  it("MUTATION: records nothing when the booking's price covers the whole net", async () => {
    mocks.owed.mockResolvedValue({ dueCents: 30_000 });
    await record();
    expect(create).not.toHaveBeenCalled();
  });

  it("MUTATION: records only the part above what the booking owes", async () => {
    mocks.owed.mockResolvedValue({ dueCents: 26_000 });
    await record();
    expect(recordedExcess()).toEqual([4_000]);
  });

  it.each([["PENDING"], ["FAILED"]])("MUTATION: an additional payment still being asked for (%s) is not on the receipt, so it explains none of the excess", async (additionalPaymentStatus) => {
    // The price rose from $200 to $250 and the extra $50 is still asked for: the $100 the note uncovered is all unexplained.
    findUniqueOrThrow.mockResolvedValue({ ...facts, additionalAmountCents: 5_000, additionalPaymentStatus });
    mocks.owed.mockResolvedValue({ dueCents: 25_000 });
    await record();
    expect(create.mock.calls[0]![0].data).toMatchObject({ amountCents: 10_000, snapshot: { owedCents: 25_000 } });
  });

  it("MUTATION: an additional payment already collected is on the receipt, and part of what the booking owes", async () => {
    findUniqueOrThrow.mockResolvedValue({ ...facts, additionalAmountCents: 5_000, additionalPaymentStatus: "SUCCEEDED" });
    mocks.owed.mockResolvedValue({ dueCents: 25_000 });
    await record();
    expect(recordedExcess()).toEqual([5_000]);
  });

  /** The price rose by $100, billed on the edit's supplementary invoice. */
  const billedRise = () => {
    edits.mockResolvedValue([
      { id: "rise-1", priceDiffCents: 9_000, changeFeeCents: 1_000 },
      { id: "cut-1", priceDiffCents: -10_000, changeFeeCents: 0 },
    ]);
    supplementaryLinks.mockImplementation(async ({ where }: { where: { localId: { in: string[] } } }) =>
      ["rise-1"].filter((id) => where.localId.in.includes(id)).map((localId) => ({ localId })),
    );
    mocks.owed.mockResolvedValue({ dueCents: 30_000 });
  };

  it("MUTATION: a rise billed on a supplementary invoice, paid or not, is never on the receipt, so it explains none of the excess", async () => {
    billedRise();
    await record();
    expect(edits).toHaveBeenCalledWith(expect.objectContaining({ where: { bookingId: "booking-1" } }));
    expect(supplementaryLinks).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ role: "SUPPLEMENTARY_INVOICE", active: true }) }));
    expect(create.mock.calls[0]![0].data).toMatchObject({ amountCents: 10_000, snapshot: { owedCents: 30_000, hasSupplementaryInvoice: true } });
  });

  it("MUTATION: a rise whose supplementary invoice has not reached Xero yet is not on the receipt either, and is asked about before the links", async () => {
    billedRise();
    supplementaryLinks.mockResolvedValue([]);
    supplementaryOperations.mockResolvedValue([{ localId: "rise-1" }]);
    await record();
    expect(create.mock.calls[0]![0].data).toMatchObject({ amountCents: 10_000, snapshot: { hasSupplementaryInvoice: true } });
    expect(supplementaryOperations.mock.invocationCallOrder[0]!).toBeLessThan(supplementaryLinks.mock.invocationCallOrder[0]!);
  });

  it("MUTATION: a supplementary-billed rise the member is also asked for is taken off once, by the ask", async () => {
    billedRise();
    // $20 of the $100 still asked for (credit took the rest): $280 of what is owed is this receipt's.
    findUniqueOrThrow.mockResolvedValue({
      ...facts,
      additionalAmountCents: 2_000,
      additionalPaymentStatus: "PENDING",
      transactions: [...facts.transactions, { kind: "ADDITIONAL", status: "PENDING", bookingModificationId: "rise-1" }],
    });
    await record();
    expect(create.mock.calls[0]![0].data).toMatchObject({ amountCents: 2_000, snapshot: { hasSupplementaryInvoice: false } });
  });

  it("MUTATION: a supplementary-billed rise already collected is in the recorded amount, so it is not taken off", async () => {
    billedRise();
    findUniqueOrThrow.mockResolvedValue({
      ...facts,
      additionalAmountCents: 10_000,
      additionalPaymentStatus: "SUCCEEDED",
      transactions: [...facts.transactions, { kind: "ADDITIONAL", status: "SUCCEEDED", bookingModificationId: "rise-1" }],
    });
    // $200 on the transfer and $100 collected extra: $300 owed, and nothing above it.
    await record();
    expect(create).not.toHaveBeenCalled();
  });

  it("MUTATION: refunds that still count are off the figure, which is not the recorded amount less what is owed", async () => {
    // $300 recorded, $150 counted refunded; the $100 note goes, a $50 refund stays: $250 kept against $200.
    await record({ payment: { refundedAmountCents: 15_000 }, refundedAmountCents: 5_000 });
    expect(create.mock.calls[0]![0].data).toMatchObject({ amountCents: 5_000, snapshot: { recordedCents: 30_000, owedCents: 20_000 } });
  });

  it("MUTATION: applied credit above the price owes nothing, never less than nothing", async () => {
    // $40 kept in all once the note stops counting; credit already covers $10 more than the price.
    mocks.owed.mockResolvedValue({ owedCents: -1_000, dueCents: 0 });
    await record({ payment: { amountCents: 4_000, refundedAmountCents: 10_000 } });
    expect(create.mock.calls[0]![0].data).toMatchObject({ amountCents: 4_000, snapshot: { owedCents: 0 } });
  });

  it("MUTATION: never blames the note for money that already stood above the booking before it", async () => {
    mocks.owed.mockResolvedValue({ dueCents: 5_000 });
    await record();
    expect(recordedExcess()).toEqual([10_000]);
  });

  it("MUTATION: leaves out the cash an open hand-back already promises the member (INV-PAY-117)", async () => {
    mocks.handBack.mockResolvedValue(7_000);
    await record();
    expect(mocks.handBack).toHaveBeenCalledWith(tx, "pay-1");
    expect(recordedExcess()).toEqual([3_000]);
  });

  it("MUTATION: a cancelled booking owes nothing more, so all the note uncovered is recorded, its price unread", async () => {
    findUniqueOrThrow.mockResolvedValue({ ...facts, booking: { status: "CANCELLED", finalPriceCents: 30_000 } });
    mocks.owed.mockResolvedValue({ dueCents: 30_000 });
    await record();
    expect(create.mock.calls[0]![0].data).toMatchObject({ amountCents: 10_000, snapshot: { owedCents: 0 } });
    expect(mocks.owed).not.toHaveBeenCalled();
  });

  it("names no invoice when no one invoice names the payment", async () => {
    mocks.invoiceIds.mockResolvedValue(new Map());
    await record({ payment: { xeroInvoiceId: null } });
    expect(create.mock.calls[0]![0].data.snapshot.invoiceId).toBeNull();
  });

  it("MUTATION: a payment with no captured row was never paid, so it records nothing", async () => {
    findUniqueOrThrow.mockResolvedValue({ ...facts, transactions: [{ kind: "PRIMARY", status: "PENDING", bookingModificationId: null }] });
    await record();
    expect(create).not.toHaveBeenCalled();
  });

  it("MUTATION: a payment from before the payment ledger, with no rows at all, is recorded", async () => {
    findUniqueOrThrow.mockResolvedValue({ ...facts, transactions: [] });
    await record({ refundedAmountCents: 4_000 });
    expect(recordedExcess()).toEqual([6_000]);
  });

  it.each([
    ["MUTATION: a total that did not fall", { refundedAmountCents: 10_000 }],
    ["MUTATION: a total that rose", { refundedAmountCents: 12_000 }],
    ["MUTATION: a card payment, whose total is Stripe's", { payment: { source: "STRIPE" as const } }],
    ["MUTATION: a joiner the group organiser paid for", { payment: { booking: { organiserSettled: true } } }],
    ["MUTATION: a total with no proof of capture, which the recount alerts for itself (#3911)", { unprovenUnrefund: "no-payment-records" as const }],
  ])("%s records nothing, and reads nothing", async (_name, input) => {
    await record(input);
    expect(findUniqueOrThrow).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it("asks for the Payment row only where a bank transfer's total falls", () => {
    expect(lowersBankTransferRefundedTotal(payment, { refundedAmountCents: 9_999 })).toBe(true);
    expect(lowersBankTransferRefundedTotal(payment, { refundedAmountCents: 10_000 })).toBe(false);
    expect(lowersBankTransferRefundedTotal({ ...payment, source: "STRIPE" }, { refundedAmountCents: 0 })).toBe(false);
  });
});
