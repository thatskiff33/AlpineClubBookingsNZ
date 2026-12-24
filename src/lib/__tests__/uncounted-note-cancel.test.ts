/**
 * #5561 (`INV-PAY-180`): a paid cancel records what it keeps above the price for
 * an invoice correction that stopped counting and that nothing reported. The
 * real cancel against real PostgreSQL is in `kept-settle-queued-cancel.realdb.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Payment, Prisma } from "@prisma/client";

const mocks = vi.hoisted(() => ({ countingReceipt: vi.fn(), corrections: vi.fn(), invoiceIds: vi.fn(), noteIds: vi.fn(), allocations: vi.fn() }));
vi.mock("@/lib/xero-inbound/invoice-correction-payments", () => ({ paymentsCountingInvoiceCorrections: mocks.countingReceipt }));
vi.mock("@/lib/xero-inbound/account-credit-modification-notes", () => ({ invoiceCorrectionNoteIds: mocks.corrections }));
vi.mock("@/lib/xero-inbound/bank-transfer-payment-of-invoice", () => ({ decisionInvoiceIdsOf: mocks.invoiceIds }));
vi.mock("@/lib/xero-inbound/shared-note-owner", () => ({ readEditNoteIdsOfBookings: mocks.noteIds, readNoteAllocationLinks: mocks.allocations }));

import { IB_UNCOUNTED_NOTE_EXCESS_EVENT_REASON } from "@/lib/manual-settlement-reversal-event";
import { recordCancelKeptNoteExcess } from "@/lib/xero-inbound/uncounted-note-cancel";

const create = vi.fn();
const asks = vi.fn();
const noteLinks = vi.fn();
const tx = { bookingEvent: { create, findMany: asks }, xeroObjectLink: { findMany: noteLinks } } as unknown as Prisma.TransactionClient;

const payment = {
  id: "pay-1", bookingId: "booking-1", source: "INTERNET_BANKING", amountCents: 30_000, refundedAmountCents: 0, xeroInvoiceId: "inv-1", xeroInvoiceNumber: "INV-1",
} as Payment;
const allocation = (creditNoteId: string, amountCents: number, options: { active?: boolean; invoiceId?: string; at?: number } = {}) => ({
  id: `${creditNoteId}-${amountCents}`, localId: "edit-1", xeroObjectId: `${creditNoteId}:${amountCents}`, role: "MODIFICATION_CREDIT_NOTE_ALLOCATION",
  active: options.active ?? false, updatedAt: new Date(options.at ?? 0), metadata: { creditNoteId, invoiceId: options.invoiceId ?? "inv-1", amountCents },
});
const standingAsk = (creditNoteId: string | null, excessCents: number) => ({ snapshot: { kind: "ib_settlement_figure_check", uncountedNote: { creditNoteId, excessCents } } });
const record = (input: { payment?: Partial<Payment>; organiserSettled?: boolean; paidAboveRefundableCents?: number } = {}) =>
  recordCancelKeptNoteExcess(tx, {
    payment: { ...payment, ...input.payment },
    organiserSettled: input.organiserSettled ?? false,
    paidAboveRefundableCents: input.paidAboveRefundableCents ?? 10_000,
  });
const recorded = () => create.mock.calls.map(([call]) => call.data.snapshot.uncountedNote);

beforeEach(() => {
  vi.resetAllMocks();
  mocks.countingReceipt.mockResolvedValue(new Set(["pay-1"]));
  mocks.invoiceIds.mockResolvedValue(new Map([["pay-1", "inv-1"]]));
  mocks.noteIds.mockResolvedValue(["cn-1"]);
  mocks.corrections.mockImplementation(async (ids: string[]) => new Set(ids));
  mocks.allocations.mockResolvedValue([allocation("cn-1", 10_000)]);
  noteLinks.mockResolvedValue([{ xeroObjectId: "cn-1", metadata: null }]);
  asks.mockResolvedValue([]);
});

describe("what a paid cancel keeps for a credit note no void reported (#5561)", () => {
  it("records the same marker the void would have, its alert owed", async () => {
    await record();
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]![0].data).toMatchObject({
      bookingId: "booking-1", type: "CANCELLED", actorMemberId: null, amountCents: 10_000, reason: IB_UNCOUNTED_NOTE_EXCESS_EVENT_REASON,
      snapshot: { invoiceId: "inv-1", invoiceNumber: "INV-1", recordedCents: 30_000, cashCents: null, owedCents: 0, uncountedNote: { creditNoteId: "cn-1", excessCents: 10_000 }, alertSentAt: null },
    });
    expect(mocks.allocations).toHaveBeenCalledWith(["cn-1"], tx, { includeInactive: true });
  });

  it("MUTATION: never more than the cancel keeps above the price", async () => {
    await record({ paidAboveRefundableCents: 2_500 });
    expect(recorded()).toEqual([{ creditNoteId: "cn-1", excessCents: 2_500 }]);
  });

  it("MUTATION: a voided note takes nothing off, even while its allocation is still on", async () => {
    mocks.allocations.mockResolvedValue([allocation("cn-1", 10_000, { active: true })]);
    noteLinks.mockResolvedValue([{ xeroObjectId: "cn-1", metadata: { status: "VOIDED" } }]);
    await record();
    expect(recorded()).toEqual([{ creditNoteId: "cn-1", excessCents: 10_000 }]);
  });

  it("MUTATION: a cut note is asked about for the cents it no longer takes off, by the allocation written last", async () => {
    mocks.allocations.mockResolvedValue([allocation("cn-1", 10_000, { active: true, at: 1 }), allocation("cn-1", 6_000, { active: true, at: 2 })]);
    await record();
    expect(recorded()).toEqual([{ creditNoteId: "cn-1", excessCents: 4_000 }]);
  });

  it("MUTATION: a note still counted in full, or one only ever on another invoice, explains nothing", async () => {
    mocks.allocations.mockResolvedValue([allocation("cn-1", 10_000, { active: true })]);
    await record();
    mocks.allocations.mockResolvedValue([allocation("cn-1", 10_000, { invoiceId: "inv-other" })]);
    await record();
    expect(create).not.toHaveBeenCalled();
  });

  it("MUTATION: two notes are asked about together, naming neither", async () => {
    mocks.noteIds.mockResolvedValue(["cn-1", "cn-2"]);
    mocks.allocations.mockResolvedValue([allocation("cn-1", 3_000), allocation("cn-2", 4_000)]);
    await record();
    expect(recorded()).toEqual([{ creditNoteId: null, excessCents: 7_000 }]);
  });

  it("MUTATION: a note a standing ask names is left out, and the cents that ask covers are off the rest", async () => {
    asks.mockResolvedValue([standingAsk("cn-1", 10_000)]);
    await record();
    expect(create).not.toHaveBeenCalled();
    expect(asks).toHaveBeenCalledWith(expect.objectContaining({ where: { bookingId: "booking-1", type: "CANCELLED", reason: IB_UNCOUNTED_NOTE_EXCESS_EVENT_REASON } }));

    mocks.noteIds.mockResolvedValue(["cn-1", "cn-2"]);
    mocks.allocations.mockResolvedValue([allocation("cn-1", 10_000), allocation("cn-2", 5_000)]);
    await record({ paidAboveRefundableCents: 12_000 });
    expect(recorded()).toEqual([{ creditNoteId: "cn-2", excessCents: 2_000 }]);
  });

  it.each([
    ["MUTATION: a cancel that keeps nothing above the price", { paidAboveRefundableCents: 0 }],
    ["MUTATION: a card payment", { payment: { source: "STRIPE" as const } }],
    ["MUTATION: a joiner the group organiser paid for", { organiserSettled: true }],
  ])("%s records nothing, and reads nothing", async (_name, input) => {
    await record(input);
    expect(mocks.countingReceipt).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it("MUTATION: a receipt recorded at the cash read counts no correction, so none can have stopped", async () => {
    mocks.countingReceipt.mockResolvedValue(new Set());
    await record();
    expect(mocks.allocations).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it("MUTATION: a note that is not an invoice correction is not asked about: it may record a refund", async () => {
    mocks.corrections.mockResolvedValue(new Set());
    await record();
    expect(create).not.toHaveBeenCalled();
  });
});
