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

import { IB_UNCOUNTED_NOTE_EXCESS_CLOSED_EVENT_REASON, IB_UNCOUNTED_NOTE_EXCESS_EVENT_REASON } from "@/lib/manual-settlement-reversal-event";
import { readStoppedNoteCapCents } from "@/lib/xero-inbound/stopped-note-cents";
import { recordCancelKeptNoteExcess } from "@/lib/xero-inbound/uncounted-note-cancel";

const create = vi.fn();
const asks = vi.fn();
const update = vi.fn();
const noteLinks = vi.fn();
const tx = { bookingEvent: { create, findMany: asks, updateMany: update }, xeroObjectLink: { findMany: noteLinks } } as unknown as Prisma.TransactionClient;

const payment = {
  id: "pay-1", bookingId: "booking-1", source: "INTERNET_BANKING", amountCents: 30_000, refundedAmountCents: 0, xeroInvoiceId: "inv-1", xeroInvoiceNumber: "INV-1",
} as Payment;
const allocation = (creditNoteId: string, amountCents: number, options: { active?: boolean; invoiceId?: string; at?: number } = {}) => ({
  id: `${creditNoteId}-${amountCents}`, localId: "edit-1", xeroObjectId: `${creditNoteId}:${amountCents}`, role: "MODIFICATION_CREDIT_NOTE_ALLOCATION",
  active: options.active ?? false, updatedAt: new Date(options.at ?? 0), metadata: { creditNoteId, invoiceId: options.invoiceId ?? "inv-1", amountCents },
});
/** An ask already on the booking: emailed unless `sent` is false, and by default for all the cents its note stopped counting. */
const standingAsk = (creditNoteId: string | null, excessCents: number, options: { sent?: boolean; stoppedCents?: number } = {}) => ({
  id: `ask-${creditNoteId}`,
  snapshot: {
    kind: "ib_settlement_figure_check", alertSentAt: options.sent === false ? null : "2026-06-30T00:00:00.000Z",
    uncountedNote: { creditNoteId, stoppedCents: options.stoppedCents ?? excessCents, excessCents, withEarlierAlertsCents: null },
  },
});
/** What a live void's ask holds after the cancel settles it: no total of the cancel's. */
const voidsNote = (creditNoteId: string | null, excessCents: number, options: { stoppedCents?: number; withEarlierAlertsCents?: number } = {}) => ({
  creditNoteId, stoppedCents: options.stoppedCents ?? excessCents, excessCents, withEarlierAlertsCents: options.withEarlierAlertsCents ?? null,
});
/** What an ask the cancel wrote itself holds, with all it kept above the price: `record`'s own by default. */
const note = (creditNoteId: string | null, excessCents: number, options: { stoppedCents?: number; withEarlierAlertsCents?: number; keptAboveCents?: number } = {}) => ({
  ...voidsNote(creditNoteId, excessCents, options), keptAboveCents: options.keptAboveCents ?? 10_000,
});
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
  update.mockResolvedValue({ count: 1 });
});

describe("what a paid cancel keeps for a credit note no void reported (#5561)", () => {
  it("records the same marker the void would have, its alert owed", async () => {
    await record();
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]![0].data).toMatchObject({
      bookingId: "booking-1", type: "CANCELLED", actorMemberId: null, amountCents: 10_000, reason: IB_UNCOUNTED_NOTE_EXCESS_EVENT_REASON,
      snapshot: { invoiceId: "inv-1", invoiceNumber: "INV-1", recordedCents: 30_000, cashCents: null, owedCents: 0, uncountedNote: note("cn-1", 10_000), alertSentAt: null },
    });
    expect(mocks.allocations).toHaveBeenCalledWith(["cn-1"], tx, { includeInactive: true });
  });

  it("MUTATION: never more than the cancel keeps above the price", async () => {
    await record({ paidAboveRefundableCents: 2_500 });
    expect(recorded()).toEqual([note("cn-1", 2_500, { stoppedCents: 10_000, keptAboveCents: 2_500 })]);
  });

  it("MUTATION: an ask for less than the cancel keeps above the price carries the whole of it, for the officer to take a policy's money off", async () => {
    await record({ paidAboveRefundableCents: 15_000 });
    expect(recorded()).toEqual([note("cn-1", 10_000, { keptAboveCents: 15_000 })]);
  });

  it("MUTATION: a voided note takes nothing off, even while its allocation is still on", async () => {
    mocks.allocations.mockResolvedValue([allocation("cn-1", 10_000, { active: true })]);
    noteLinks.mockResolvedValue([{ xeroObjectId: "cn-1", metadata: { status: "VOIDED" } }]);
    await record();
    expect(recorded()).toEqual([note("cn-1", 10_000)]);
  });

  it("MUTATION: a cut note is asked about for the cents it no longer takes off, by the allocation written last", async () => {
    mocks.allocations.mockResolvedValue([allocation("cn-1", 10_000, { active: true, at: 1 }), allocation("cn-1", 6_000, { active: true, at: 2 })]);
    await record();
    expect(recorded()).toEqual([note("cn-1", 4_000)]);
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
    expect(recorded()).toEqual([note(null, 7_000)]);
  });

  it("MUTATION: cents a standing ask reported are not asked about again", async () => {
    asks.mockResolvedValue([standingAsk("cn-1", 10_000)]);
    await record();
    // Reported in full, though the price then covered part of it: only the rest was ever asked about.
    asks.mockResolvedValue([standingAsk("cn-1", 6_000, { stoppedCents: 10_000 })]);
    await record();
    // One still to be emailed that named no note may be about any of them.
    asks.mockResolvedValue([standingAsk(null, 10_000, { sent: false })]);
    await record({ paidAboveRefundableCents: 15_000 });
    expect(create).not.toHaveBeenCalled();
    expect(asks).toHaveBeenCalledWith(expect.objectContaining({ where: { bookingId: "booking-1", type: "CANCELLED", reason: IB_UNCOUNTED_NOTE_EXCESS_EVENT_REASON } }));
  });

  it("MUTATION: an ask already answered never hides another note's money", async () => {
    // $100 of cn-1 asked about, given back and recorded: what is left above the price is cn-2's, which nothing reported.
    asks.mockResolvedValue([standingAsk("cn-1", 10_000)]);
    mocks.noteIds.mockResolvedValue(["cn-1", "cn-2"]);
    mocks.allocations.mockResolvedValue([allocation("cn-1", 10_000), allocation("cn-2", 5_000)]);
    await record({ paidAboveRefundableCents: 5_000 });
    expect(recorded()).toEqual([note("cn-2", 5_000, { withEarlierAlertsCents: 5_000, keptAboveCents: 5_000 })]);
  });

  it("MUTATION: a note cut before the alert and voided after it is asked about for the cents only the cut took", async () => {
    asks.mockResolvedValue([standingAsk("cn-1", 6_000)]);
    await record();
    expect(recorded()).toEqual([note("cn-1", 4_000)]);
  });

  it("MUTATION: where an emailed ask may cover the same money, the total both can be about is recorded", async () => {
    asks.mockResolvedValue([standingAsk("cn-1", 10_000)]);
    mocks.noteIds.mockResolvedValue(["cn-1", "cn-2"]);
    mocks.allocations.mockResolvedValue([allocation("cn-1", 10_000), allocation("cn-2", 5_000)]);
    await record({ paidAboveRefundableCents: 12_000 });
    await record({ paidAboveRefundableCents: 15_000 });
    expect(recorded()).toEqual([note("cn-2", 5_000, { withEarlierAlertsCents: 12_000, keptAboveCents: 12_000 }), note("cn-2", 5_000, { keptAboveCents: 15_000 })]);
  });

  it("MUTATION: an emailed ask that named no note never silences another note's money", async () => {
    // The recount's $100 was cn-1's, since put back in full: the $50 kept is cn-2's, which nothing reported.
    asks.mockResolvedValue([standingAsk(null, 10_000)]);
    mocks.noteIds.mockResolvedValue(["cn-1", "cn-2"]);
    mocks.allocations.mockResolvedValue([allocation("cn-1", 10_000, { active: true }), allocation("cn-2", 5_000)]);
    await record({ paidAboveRefundableCents: 5_000 });
    expect(recorded()).toEqual([note("cn-2", 5_000, { withEarlierAlertsCents: 5_000, keptAboveCents: 5_000 })]);
    // It may ask about the same note again; the email says to look for money an earlier alert gave back (`settle-from-cash.test.ts`).
    mocks.allocations.mockResolvedValue([allocation("cn-1", 5_000)]);
    asks.mockResolvedValue([standingAsk(null, 5_000)]);
    await record({ paidAboveRefundableCents: 10_000 });
    expect(recorded()[1]).toEqual(note("cn-1", 5_000));
  });

  it("MUTATION: an ask not yet emailed that may share money with an emailed one says so too, though its figure stands", async () => {
    asks.mockResolvedValue([standingAsk("cn-1", 10_000), standingAsk("cn-2", 5_000, { sent: false })]);
    mocks.noteIds.mockResolvedValue(["cn-1", "cn-2"]);
    mocks.allocations.mockResolvedValue([allocation("cn-1", 10_000), allocation("cn-2", 5_000)]);
    await record({ paidAboveRefundableCents: 11_000 });
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "ask-cn-2" }),
      data: { amountCents: 5_000, snapshot: expect.objectContaining({ uncountedNote: voidsNote("cn-2", 5_000, { withEarlierAlertsCents: 11_000 }) }) },
    });
    expect(create).not.toHaveBeenCalled();
    // Room for both: nothing to say.
    await record({ paidAboveRefundableCents: 15_000 });
    expect(update).toHaveBeenCalledTimes(1);
  });

  it("MUTATION: an ask whose email failed since the read is read again and still closed; one sent meanwhile stands", async () => {
    const failedOnce = standingAsk("cn-1", 10_000, { sent: false });
    const bumped = { ...failedOnce, snapshot: { ...failedOnce.snapshot, alertUndeliveredCount: 1 } };
    update.mockResolvedValueOnce({ count: 0 });
    asks.mockResolvedValueOnce([failedOnce]).mockResolvedValueOnce([bumped]);
    await record({ paidAboveRefundableCents: 0 });
    expect(update).toHaveBeenCalledTimes(2);
    expect(update).toHaveBeenLastCalledWith({
      where: { id: "ask-cn-1", snapshot: { equals: bumped.snapshot } },
      data: { reason: IB_UNCOUNTED_NOTE_EXCESS_CLOSED_EVENT_REASON, amountCents: null },
    });

    update.mockClear().mockResolvedValueOnce({ count: 0 });
    asks.mockResolvedValueOnce([failedOnce]).mockResolvedValueOnce([standingAsk("cn-1", 10_000)]);
    await record({ paidAboveRefundableCents: 0 });
    expect(update).toHaveBeenCalledTimes(1);
  });

  it("MUTATION: an ask not yet emailed is cut to what the cancel keeps above the price, and closed where it keeps nothing", async () => {
    asks.mockResolvedValue([standingAsk("cn-1", 10_000, { sent: false })]);
    await record({ paidAboveRefundableCents: 4_000 });
    expect(update).toHaveBeenLastCalledWith({
      where: { id: "ask-cn-1", snapshot: { equals: standingAsk("cn-1", 10_000, { sent: false }).snapshot } },
      data: { amountCents: 4_000, snapshot: expect.objectContaining({ uncountedNote: voidsNote("cn-1", 4_000, { stoppedCents: 10_000 }) }) },
    });
    await record({ paidAboveRefundableCents: 0 });
    expect(update).toHaveBeenLastCalledWith({ where: expect.objectContaining({ id: "ask-cn-1" }), data: { reason: IB_UNCOUNTED_NOTE_EXCESS_CLOSED_EVENT_REASON, amountCents: null } });
    expect(update).toHaveBeenCalledTimes(2);
    expect(create).not.toHaveBeenCalled();
  });

  it("MUTATION: an ask not yet emailed whose note is back on the invoice is closed, and leaves the money to the note it is for", async () => {
    asks.mockResolvedValue([standingAsk("cn-1", 10_000, { sent: false })]);
    mocks.noteIds.mockResolvedValue(["cn-1", "cn-2"]);
    mocks.allocations.mockResolvedValue([allocation("cn-1", 10_000, { active: true }), allocation("cn-2", 5_000)]);
    await record({ paidAboveRefundableCents: 5_000 });
    expect(update).toHaveBeenCalledWith({ where: expect.objectContaining({ id: "ask-cn-1" }), data: { reason: IB_UNCOUNTED_NOTE_EXCESS_CLOSED_EVENT_REASON, amountCents: null } });
    expect(recorded()).toEqual([note("cn-2", 5_000, { keptAboveCents: 5_000 })]);
  });

  it("MUTATION: an ask not yet emailed is cut to what its note, part put back, still leaves", async () => {
    asks.mockResolvedValue([standingAsk("cn-1", 10_000, { sent: false })]);
    mocks.allocations.mockResolvedValue([allocation("cn-1", 10_000), allocation("cn-1", 7_000, { active: true })]);
    await record();
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ amountCents: 3_000 }) }));
    expect(create).not.toHaveBeenCalled();
  });

  it("MUTATION: an ask naming a note the cancel can read nothing about is never closed for it", async () => {
    asks.mockResolvedValue([standingAsk("cn-other", 10_000, { sent: false })]);
    mocks.allocations.mockResolvedValue([]);
    await record();
    expect(update).not.toHaveBeenCalled();
  });

  it("MUTATION: an ask already emailed, or one the cancel keeps in full, is left as it is", async () => {
    asks.mockResolvedValue([standingAsk("cn-1", 10_000)]);
    await record({ paidAboveRefundableCents: 0 });
    asks.mockResolvedValue([standingAsk("cn-1", 10_000, { sent: false })]);
    await record({ paidAboveRefundableCents: 10_000 });
    expect(update).not.toHaveBeenCalled();
  });

  it("MUTATION: cents an ask not yet emailed holds are off what the rest can be asked about", async () => {
    asks.mockResolvedValue([standingAsk("cn-1", 10_000, { sent: false })]);
    mocks.noteIds.mockResolvedValue(["cn-1", "cn-2"]);
    mocks.allocations.mockResolvedValue([allocation("cn-1", 10_000), allocation("cn-2", 5_000)]);
    await record({ paidAboveRefundableCents: 12_000 });
    expect(update).not.toHaveBeenCalled();
    expect(recorded()).toEqual([note("cn-2", 2_000, { stoppedCents: 5_000, keptAboveCents: 12_000 })]);
  });

  it.each([
    ["MUTATION: a cancel that keeps nothing above the price", { paidAboveRefundableCents: 0 }],
    ["MUTATION: a card payment", { payment: { source: "STRIPE" as const } }],
    ["MUTATION: a joiner the group organiser paid for", { organiserSettled: true }],
  ])("%s records nothing, and reads no note", async (_name, input) => {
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

describe("what caps the recheck of an ask that names its note (#5561)", () => {
  /** The links as the reader gives them: the switched-off ones only when asked for. */
  const allocated = (links: Array<ReturnType<typeof allocation>>) =>
    mocks.allocations.mockImplementation(async (_ids, _tx, options?: { includeInactive?: boolean }) => links.filter((link) => link.active || options?.includeInactive));

  it("a note on this payment's invoice alone caps at what it takes less off it than it once did", async () => {
    allocated([allocation("cn-1", 10_000), allocation("cn-1", 7_000, { active: true })]);
    expect(await readStoppedNoteCapCents(tx, payment, "cn-1")).toBe(3_000);
    allocated([allocation("cn-1", 10_000, { active: true })]);
    expect(await readStoppedNoteCapCents(tx, payment, "cn-1")).toBe(0);
  });

  it.each([{ active: true }, { active: false }])("MUTATION: a note with a link to another invoice, active $active, gives no cap: its cents there counted on this payment too", async ({ active }) => {
    allocated([allocation("cn-1", 10_000, { active: true }), allocation("cn-1", 5_000, { active, invoiceId: "inv-2" })]);
    expect(await readStoppedNoteCapCents(tx, payment, "cn-1")).toBeNull();
  });

  it("a note no allocation was ever read for gives no cap", async () => {
    allocated([]);
    expect(await readStoppedNoteCapCents(tx, payment, "cn-1")).toBeNull();
  });
});
