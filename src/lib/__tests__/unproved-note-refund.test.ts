/**
 * What is held while an officer says which refund a credit note is for, the
 * request that holds it, and what a decline puts on the payment (ALP-1230,
 * `INV-PAY-196`), on a fake transaction. PostgreSQL:
 * `bank-refund-beside-its-note.realdb.test.ts`, which the money coverage job skips.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ beside: vi.fn(), unnamed: vi.fn(), ceiling: vi.fn(), decide: vi.fn(), fold: vi.fn(), debt: vi.fn(), bind: vi.fn(), uncounted: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/email", () => ({ sendAdminBankRefundHeldAlert: vi.fn() }));
vi.mock("@/lib/xero-inbound/note-only-beside-rows", () => ({ readNoteOnlyBesideRows: m.beside }));
vi.mock("@/lib/xero-inbound/uncounted-note-refunds", () => ({ readUncountedNoteRefunds: m.uncounted }));
vi.mock("@/lib/xero-inbound/note-only-refunds", () => ({ readUnnamedRefundNotes: m.unnamed }));
vi.mock("@/lib/edit-refund-hand-back", () => ({ refundAppealApprovalCeiling: m.ceiling, editHandBackCashCeiling: m.ceiling }));
vi.mock("@/lib/member-money/doors", () => ({ postHandBackObligation: m.debt }));
vi.mock("@/lib/organiser-extra-netting", () => ({ bindOrganiserExtraRefundToHandBack: m.bind }));
vi.mock("@/lib/mirror-refund-fold-write", () => ({ writeMirrorRefundIntoLedger: m.fold }));
vi.mock("@/lib/superseded-capture-hold-back", () => ({ readSupersededCaptureHeldBack: async () => ({ byTransaction: new Map() }) }));
vi.mock("@/lib/xero-inbound/retire-unlisted-credit-note-allocations", () => ({ decideBankTransferRefundedTotal: m.decide }));

import { answerCheckedTaskAsSecondRefund, countSecondRefund } from "@/lib/xero-inbound/count-second-refund";
import { fileHeldBankRefund, type HeldBankRefund, readHeldBankRefund } from "@/lib/xero-inbound/unproved-note-refund";

const NOTE = { creditNoteId: "note-1", creditNoteNumber: "CN-1", cents: 20_000, recordedAt: new Date("2026-06-20T00:00:00.000Z"), answer: null };

let payment: { id: string; bookingId: string; source: string; status: string; amountCents: number; refundedAmountCents: number; booking: { memberId: string | null; organiserSettled: boolean; status: string } };
let waiting: { id: string; requestedAmountCents: number } | null;
let marker: { id: string; snapshot: Record<string, unknown> } | null;
const writes = { request: vi.fn(), raise: vi.fn(), event: vi.fn(), eventUpdate: vi.fn(), payment: vi.fn(), task: vi.fn() };
const CHECKED_TASK = { kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: null as string | null, reviewContext: null, booking: { status: "CANCELLED" } };
let checkedTask = CHECKED_TASK;
let otherMarkers: Array<{ snapshot: Record<string, unknown> }>;
let otherOpenTasks: Array<{ id: string; amountCents: number; raisedAmountCents: number | null }>;
const tx = {
  booking: { findUniqueOrThrow: async () => payment.booking },
  payment: { findUnique: async () => payment, findUniqueOrThrow: async () => payment, update: writes.payment },
  refundRequest: { findFirst: async () => waiting, findMany: async () => (waiting ? [waiting] : []), count: async () => 1, create: writes.request, updateMany: writes.raise },
  bookingEvent: { create: writes.event, findFirst: async () => marker, findMany: async () => otherMarkers, updateMany: writes.eventUpdate },
  manualRefundTask: { create: writes.task, findUniqueOrThrow: async () => checkedTask, findMany: async () => otherOpenTasks },
} as never;

beforeEach(() => {
  vi.clearAllMocks();
  payment = { id: "payment-1", bookingId: "booking-1", source: "INTERNET_BANKING", status: "PARTIALLY_REFUNDED", amountCents: 40_000, refundedAmountCents: 20_000, booking: { memberId: "member-1", organiserSettled: false, status: "PAID" } };
  waiting = null;
  otherMarkers = [];
  otherOpenTasks = [];
  writes.eventUpdate.mockResolvedValue({ count: 1 });
  writes.task.mockResolvedValue({ id: "rest-1" });
  marker = { id: "marker-1", snapshot: { kind: "bank_refund_held", paymentId: "payment-1", refundRequestId: "held_booking-1_1", cents: 10_000, owedIfSecondCents: null, notes: [{ creditNoteId: "note-1", creditNoteNumber: "CN-1", cents: 20_000, recordedAt: null }] } };
  m.beside.mockResolvedValue({ rowsCents: 20_000, provedCents: 0, unclear: [NOTE], refundRaisedAt: new Date("2026-06-10T00:00:00.000Z") });
  m.unnamed.mockResolvedValue({ unnamed: [{ linkedNoteId: "note-1", number: "CN-1", cents: 20_000, since: null }] });
  m.uncounted.mockResolvedValue({ cents: 0, overCents: 0, storedCents: 0, rowsCents: 0 });
  m.ceiling.mockResolvedValue({ ceilingCents: 20_000 });
  writes.raise.mockResolvedValue({ count: 1 });
});

describe("how much is held", () => {
  it("MUTATION: what the notes may have given back, and no more than is left", async () => {
    await expect(readHeldBankRefund(tx, payment as never)).resolves.toMatchObject({ heldCents: 20_000, memberId: "member-1" });
    payment.refundedAmountCents = 35_000;
    await expect(readHeldBankRefund(tx, payment as never)).resolves.toMatchObject({ heldCents: 5_000 });
    // A cancel being previewed will first take $80 off that total, so there is more to doubt.
    await expect(readHeldBankRefund(tx, payment as never, { overcountedCents: 8_000 })).resolves.toMatchObject({ heldCents: 13_000 });
  });

  it("MUTATION: less what an open task about the same note would not owe either, as the caller nets that task whole", async () => {
    otherOpenTasks = [{ id: "task-2", amountCents: 5_000, raisedAmountCents: 5_000 }];
    otherMarkers = [{ snapshot: { kind: "bank_refund_held", manualRefundTaskId: "task-2", owedIfSecondCents: 2_000, notes: [{ creditNoteId: "note-1", cents: 20_000 }] } }];
    await expect(readHeldBankRefund(tx, payment as never)).resolves.toMatchObject({ heldCents: 17_000, leftAloneIfSecondCents: 17_000 });
    // Never below what is gone or promised already.
    waiting = { id: "held_booking-1_1", requestedAmountCents: 19_000 };
    await expect(readHeldBankRefund(tx, payment as never)).resolves.toMatchObject({ spokenForCents: 19_000, leftAloneIfSecondCents: 19_000 });
  });

  it("MUTATION: never less than a waiting request promises, even once its note is gone", async () => {
    m.beside.mockResolvedValue({ rowsCents: 20_000, provedCents: 0, unclear: [], refundRaisedAt: null });
    waiting = { id: "held_booking-1_1", requestedAmountCents: 10_000 };
    await expect(readHeldBankRefund(tx, payment as never)).resolves.toMatchObject({ heldCents: 10_000, waiting: { requestId: "held_booking-1_1", cents: 10_000 } });
  });

  it("MUTATION: nothing for a note answered as the same refund", async () => {
    m.beside.mockResolvedValue({ rowsCents: 20_000, provedCents: 0, unclear: [{ ...NOTE, answer: "same" }], refundRaisedAt: null });
    await expect(readHeldBankRefund(tx, payment as never)).resolves.toBeNull();
  });

  it.each([
    ["an organisation's booking", () => { payment.booking.memberId = null; }, {}],
    ["a booking the group organiser paid for", () => { payment.booking.organiserSettled = true; }, {}],
    ["a refund an officer pays anyway", () => {}, { officerPays: true }],
  ])("MUTATION: holds nothing on %s, and names the notes for its task", async (_name, arrange, options) => {
    arrange();
    await expect(readHeldBankRefund(tx, payment as never, options)).resolves.toMatchObject({ heldCents: 0, leftAloneIfSecondCents: 20_000, memberId: null, notes: [NOTE] });
  });

  it.each([
    ["a card payment", () => { payment.source = "STRIPE"; }],
    ["a payment with nothing left", () => { payment.refundedAmountCents = 40_000; }],
  ])("answers nothing for %s", async (_name, arrange) => {
    arrange();
    await expect(readHeldBankRefund(tx, payment as never)).resolves.toBeNull();
  });
});

it("MUTATION: what the notes show that the stored total has not caught up with is left alone, and held for nobody", async () => {
  m.beside.mockResolvedValue({ rowsCents: 20_000, provedCents: 5_000, unclear: [], refundRaisedAt: null });
  m.uncounted.mockResolvedValue({ cents: 5_000, storedCents: 21_000, rowsCents: 19_000 });
  await expect(readHeldBankRefund(tx, payment as never)).resolves.toMatchObject({ spokenForCents: 5_000, heldCents: 5_000, uncountedCents: 5_000, asRead: { storedCents: 21_000, rowsCents: 19_000 } });
  payment.refundedAmountCents = 25_000;
  m.uncounted.mockResolvedValue({ cents: 0, overCents: 0, storedCents: 0, rowsCents: 0 });
  await expect(readHeldBankRefund(tx, payment as never)).resolves.toBeNull();
});

describe("the request", () => {
  const held = (over: Partial<HeldBankRefund> = {}): HeldBankRefund => ({ bookingId: "booking-1", paymentId: "payment-1", memberId: "member-1", waiting: null, spokenForCents: 0, heldCents: 20_000, leftAloneIfSecondCents: 20_000, notes: [NOTE], refundRaisedAt: null, uncountedCents: 0, asRead: { storedCents: 20_000, rowsCents: 20_000 }, ...over });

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

describe("a task that carried the check, dismissed as raised in error", () => {
  const dismiss = (over: Partial<typeof CHECKED_TASK> = {}, lossTakenCents = 0) => {
    checkedTask = { ...CHECKED_TASK, ...over };
    return answerCheckedTaskAsSecondRefund(tx, {} as never, { task: { id: "task-1", bookingId: "booking-1", paymentId: "payment-1" }, lossTakenCents, actingMemberId: "officer-1" });
  };
  const checked = (owedIfSecondCents: number, over = {}) => { marker = { id: "marker-1", snapshot: { ...marker!.snapshot, refundRequestId: null, manualRefundTaskId: "task-1", owedIfSecondCents, ...over } }; };
  beforeEach(() => { payment.booking.status = "CANCELLED"; });

  it("MUTATION: counts the note and puts what is still owed back on the list, with its own debt", async () => {
    checked(15_000);
    await expect(dismiss()).resolves.toEqual({ stillOwedCents: 15_000 });
    expect(writes.payment).toHaveBeenCalledTimes(1);
    expect(writes.task.mock.calls[0]![0].data).toMatchObject({ amountCents: 15_000, raisedAmountCents: 15_000, occurrenceKey: null });
    expect(m.debt).toHaveBeenCalledWith(tx, {}, expect.objectContaining({ taskId: "rest-1", amountCents: 15_000 }));
    expect(m.bind).toHaveBeenCalledWith(tx, { bookingId: "booking-1", handBackTaskId: "rest-1", fromTaskId: "task-1" });
  });

  it("MUTATION: not the part a lost card dispute already gave the cardholder", async () => {
    checked(15_000);
    await expect(dismiss({}, 10_000)).resolves.toEqual({ stillOwedCents: 5_000 });
    checked(15_000);
    await expect(dismiss({}, 20_000)).resolves.toEqual({ stillOwedCents: 0 });
  });

  it("MUTATION: never more than is left, and an edit's rest stays an edit's", async () => {
    checked(15_000);
    m.ceiling.mockResolvedValue({ ceilingCents: 4_000 });
    await expect(dismiss({ occurrenceKey: "edit-refund-hand-back:edit-1" })).resolves.toEqual({ stillOwedCents: 4_000 });
    expect(writes.task.mock.calls[0]![0].data).toMatchObject({ occurrenceKey: "edit-refund-hand-back:edit-1:rest" });
  });

  it("raises nothing where nothing is owed, and counts nothing for a task answered before or with no check", async () => {
    checked(0);
    await expect(dismiss()).resolves.toEqual({ stillOwedCents: 0 });
    expect(writes.task).not.toHaveBeenCalled();
    writes.payment.mockClear();
    checked(0, { secondRefundCountedAt: "2026-06-30T00:00:00.000Z" });
    await expect(dismiss()).resolves.toBeNull();
    marker = null;
    await expect(dismiss()).resolves.toBeNull();
    expect(writes.payment).not.toHaveBeenCalled();
  });

  it.each([
    // $100 raised, $30 still owed if the note is a second refund: $70 is owed to nobody.
    ["what it was raised for", 10_000, 10_000, 3_000, 20_000, 7_000],
    ["no more than a lost dispute has left on it", 5_000, 10_000, 3_000, 20_000, 5_000],
    ["no more than the notes in common", 10_000, 10_000, 3_000, 4_000, 4_000],
  ])("MUTATION: another open task about the note crowds out only what it is owed: %s", async (_name, amountCents, raisedAmountCents, owedIfSecondCents, cents, notOwedCents) => {
    checked(15_000);
    otherOpenTasks = [{ id: "task-2", amountCents, raisedAmountCents }];
    otherMarkers = [{ snapshot: { kind: "bank_refund_held", manualRefundTaskId: "task-2", owedIfSecondCents, notes: [{ creditNoteId: "note-1", cents }, { creditNoteId: "note-9", cents: 50_000 }] } }];
    await dismiss();
    expect(m.ceiling.mock.calls.map((call) => call[2])).toEqual([{ countingNotes: true, notOwedCents }, { notOwedCents }]);
    // One about other notes still holds all of its money.
    m.ceiling.mockClear();
    otherMarkers = [{ snapshot: { kind: "bank_refund_held", manualRefundTaskId: "task-2", owedIfSecondCents, notes: [{ creditNoteId: "note-9", cents }] } }];
    await dismiss();
    expect(m.ceiling.mock.calls.map((call) => call[2])).toEqual([{ countingNotes: true, notOwedCents: 0 }, { notOwedCents: 0 }]);
  });

  it("MUTATION: nor does a waiting held request about the note, which it answers too", async () => {
    checked(15_000);
    waiting = { id: "held_booking-1_1", requestedAmountCents: 2_500 };
    otherMarkers = [{ snapshot: { kind: "bank_refund_held", refundRequestId: "held_booking-1_1", manualRefundTaskId: null, owedIfSecondCents: null, notes: [{ creditNoteId: "note-1", cents: 20_000 }] } }];
    await dismiss();
    expect(m.ceiling.mock.calls.map((call) => call[2])).toEqual([{ countingNotes: true, notOwedCents: 2_500 }, { notOwedCents: 2_500 }]);
  });

  it("MUTATION: a note another answer has counted is not counted again", async () => {
    checked(0);
    otherMarkers = [{ snapshot: { kind: "bank_refund_held", notes: [{ creditNoteId: "note-1", cents: 20_000, countedCents: 20_000 }] } }];
    await dismiss();
    expect(writes.payment).not.toHaveBeenCalled();
  });
});
