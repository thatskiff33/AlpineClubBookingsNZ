/**
 * What is held while an officer says which refund a credit note is for, the
 * request that holds it, and what a decline puts on the payment (ALP-1230,
 * `INV-PAY-194`), on a fake transaction. PostgreSQL:
 * `bank-refund-beside-its-note.realdb.test.ts`, which the money coverage job skips.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ beside: vi.fn(), unnamed: vi.fn(), ceiling: vi.fn(), decide: vi.fn(), fold: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/email", () => ({ sendAdminBankRefundHeldAlert: vi.fn() }));
vi.mock("@/lib/xero-inbound/note-only-beside-rows", () => ({ readNoteOnlyBesideRows: m.beside }));
vi.mock("@/lib/xero-inbound/note-only-refunds", () => ({ readUnnamedRefundNotes: m.unnamed }));
vi.mock("@/lib/edit-refund-hand-back", () => ({ refundAppealApprovalCeiling: m.ceiling }));
vi.mock("@/lib/mirror-refund-fold-write", () => ({ writeMirrorRefundIntoLedger: m.fold }));
vi.mock("@/lib/superseded-capture-hold-back", () => ({ readSupersededCaptureHeldBack: async () => ({ byTransaction: new Map() }) }));
vi.mock("@/lib/xero-inbound/retire-unlisted-credit-note-allocations", () => ({ decideBankTransferRefundedTotal: m.decide }));

import { countSecondRefund, fileHeldBankRefund, type HeldBankRefund, readHeldBankRefund } from "@/lib/xero-inbound/unproved-note-refund";

const NOTE = { creditNoteId: "note-1", creditNoteNumber: "CN-1", cents: 20_000, recordedAt: new Date("2026-06-20T00:00:00.000Z"), answer: null };

let payment: { id: string; bookingId: string; source: string; status: string; amountCents: number; refundedAmountCents: number; booking: { memberId: string | null; organiserSettled: boolean; status: string } };
let waiting: { id: string; requestedAmountCents: number } | null;
let marker: { id: string; snapshot: Record<string, unknown> } | null;
const writes = { request: vi.fn(), raise: vi.fn(), event: vi.fn(), eventUpdate: vi.fn(), payment: vi.fn() };
const tx = {
  payment: { findUnique: async () => payment, findUniqueOrThrow: async () => payment, update: writes.payment },
  refundRequest: { findFirst: async () => waiting, count: async () => 1, create: writes.request, updateMany: writes.raise },
  bookingEvent: { create: writes.event, findFirst: async () => marker, update: writes.eventUpdate },
} as never;

beforeEach(() => {
  vi.clearAllMocks();
  payment = { id: "payment-1", bookingId: "booking-1", source: "INTERNET_BANKING", status: "PARTIALLY_REFUNDED", amountCents: 40_000, refundedAmountCents: 20_000, booking: { memberId: "member-1", organiserSettled: false, status: "PAID" } };
  waiting = null;
  marker = { id: "marker-1", snapshot: { kind: "bank_refund_held", paymentId: "payment-1", refundRequestId: "held_booking-1_1", cents: 10_000, notes: [{ creditNoteId: "note-1", creditNoteNumber: "CN-1", cents: 20_000, recordedAt: null }] } };
  m.beside.mockResolvedValue({ unclear: [NOTE], refundRaisedAt: new Date("2026-06-10T00:00:00.000Z") });
  m.unnamed.mockResolvedValue({ unnamed: [{ linkedNoteId: "note-1", number: "CN-1", cents: 20_000, since: null }] });
  m.ceiling.mockResolvedValue({ ceilingCents: 20_000 });
  writes.raise.mockResolvedValue({ count: 1 });
});

describe("how much is held", () => {
  it("MUTATION: what the notes may have given back, and no more than is left", async () => {
    await expect(readHeldBankRefund(tx, payment as never)).resolves.toMatchObject({ heldCents: 20_000, memberId: "member-1" });
    payment.refundedAmountCents = 35_000;
    await expect(readHeldBankRefund(tx, payment as never)).resolves.toMatchObject({ heldCents: 5_000 });
  });

  it("MUTATION: never less than a waiting request promises, even once its note is gone", async () => {
    m.beside.mockResolvedValue({ unclear: [], refundRaisedAt: null });
    waiting = { id: "held_booking-1_1", requestedAmountCents: 10_000 };
    await expect(readHeldBankRefund(tx, payment as never)).resolves.toMatchObject({ heldCents: 10_000, waiting: { requestId: "held_booking-1_1", cents: 10_000 } });
  });

  it("MUTATION: nothing for a note answered as the same refund", async () => {
    m.beside.mockResolvedValue({ unclear: [{ ...NOTE, answer: "same" }], refundRaisedAt: null });
    await expect(readHeldBankRefund(tx, payment as never)).resolves.toBeNull();
  });

  it.each([
    ["an organisation's booking", () => { payment.booking.memberId = null; }, {}],
    ["a booking the group organiser paid for", () => { payment.booking.organiserSettled = true; }, {}],
    ["a refund an officer pays anyway", () => {}, { officerPays: true }],
  ])("MUTATION: holds nothing on %s, and names the notes for its task", async (_name, arrange, options) => {
    arrange();
    await expect(readHeldBankRefund(tx, payment as never, options)).resolves.toMatchObject({ heldCents: 0, memberId: null, notes: [NOTE] });
  });

  it.each([
    ["a card payment", () => { payment.source = "STRIPE"; }],
    ["a payment with nothing refunded", () => { payment.refundedAmountCents = 0; }],
    ["a payment with nothing left", () => { payment.refundedAmountCents = 40_000; }],
  ])("answers nothing for %s", async (_name, arrange) => {
    arrange();
    await expect(readHeldBankRefund(tx, payment as never)).resolves.toBeNull();
  });
});

describe("the request", () => {
  const held = (over: Partial<HeldBankRefund> = {}): HeldBankRefund => ({ bookingId: "booking-1", paymentId: "payment-1", memberId: "member-1", waiting: null, heldCents: 20_000, notes: [NOTE], refundRaisedAt: null, ...over });

  it("MUTATION: one for exactly the refund held, numbered after the last, with the marker the email is owed on", async () => {
    await expect(fileHeldBankRefund(tx, held(), 10_000)).resolves.toEqual({ requestId: "held_booking-1_2", cents: 10_000 });
    expect(writes.request).toHaveBeenCalledWith({ data: expect.objectContaining({ id: "held_booking-1_2", memberId: "member-1", requestedAmountCents: 10_000 }) });
    expect(writes.event.mock.calls[0]![0].data).toMatchObject({ amountCents: 10_000, snapshot: { refundRequestId: "held_booking-1_2", alertSentAt: null, notes: [{ creditNoteId: "note-1", cents: 20_000 }] } });
  });

  it("MUTATION: added to the one waiting, only while it is as it was read", async () => {
    const both = held({ waiting: { requestId: "held_booking-1_1", cents: 10_000 } });
    await expect(fileHeldBankRefund(tx, both, 10_000)).resolves.toEqual({ requestId: "held_booking-1_1", cents: 20_000 });
    expect(writes.raise).toHaveBeenCalledWith({ where: { id: "held_booking-1_1", status: "PENDING", requestedAmountCents: 10_000 }, data: { requestedAmountCents: 20_000 } });
    expect(writes.request).not.toHaveBeenCalled();
    expect(writes.eventUpdate.mock.calls[0]![0].data).toMatchObject({ amountCents: 20_000, snapshot: { cents: 20_000 } });
    writes.raise.mockResolvedValue({ count: 0 });
    await expect(fileHeldBankRefund(tx, both, 10_000)).rejects.toThrow("moved under lock(1)");
  });

  it("none where nothing is newly held, or nobody could be paid", async () => {
    await expect(fileHeldBankRefund(tx, held(), 0)).resolves.toBeNull();
    await expect(fileHeldBankRefund(tx, held({ memberId: null }), 10_000)).resolves.toBeNull();
    expect(writes.request).not.toHaveBeenCalled();
    expect(writes.event).not.toHaveBeenCalled();
  });
});

describe("declined: the note was a second refund", () => {
  const decline = () => countSecondRefund(tx, { bookingId: "booking-1", refundRequestId: "held_booking-1_1" });

  it("on a live booking the total is decided again, and no row is written", async () => {
    await decline();
    expect(m.decide).toHaveBeenCalledWith(tx, { id: "payment-1", invoiceId: null, creditNoteId: null }, true);
    expect(m.fold).not.toHaveBeenCalled();
  });

  describe("on a cancelled booking", () => {
    beforeEach(() => { payment.booking.status = "CANCELLED"; });

    it("MUTATION: folds the note's own cents, not the smaller amount the policy held", async () => {
      await decline();
      expect(writes.payment).toHaveBeenCalledWith({ where: { id: "payment-1" }, data: { refundedAmountCents: 40_000, status: "REFUNDED" } });
      expect(m.fold).toHaveBeenCalledWith(tx, { id: "payment-1", status: "REFUNDED", refundedAmountCents: 40_000 }, expect.any(Map), { acceptFullyRefunded: true });
    });

    it("MUTATION: never past what is still refundable, so an open refund can still be paid", async () => {
      m.ceiling.mockResolvedValue({ ceilingCents: 15_000 });
      await decline();
      expect(writes.payment).toHaveBeenCalledWith({ where: { id: "payment-1" }, data: { refundedAmountCents: 35_000, status: "PARTIALLY_REFUNDED" } });
    });

    it("MUTATION: counts nothing for a note voided while the request waited, and no more than a cut one is now", async () => {
      m.unnamed.mockResolvedValue({ unnamed: [] });
      await decline();
      expect(writes.payment).not.toHaveBeenCalled();
      m.unnamed.mockResolvedValue({ unnamed: [{ linkedNoteId: "note-1", number: null, cents: 5_000, since: null }] });
      await decline();
      expect(writes.payment).toHaveBeenCalledWith({ where: { id: "payment-1" }, data: { refundedAmountCents: 25_000, status: "PARTIALLY_REFUNDED" } });
    });
  });
});
