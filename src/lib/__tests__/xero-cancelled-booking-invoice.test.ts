/**
 * ALP-1294 (`INV-PAY-194`): what a cancelled booking's Xero invoice holds, and
 * who is told of the rest, rule by rule. The same rules over the real cancel,
 * workers and PostgreSQL are in `cancelled-booking-invoice.realdb.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  prisma: {
    booking: { findUniqueOrThrow: vi.fn() },
    payment: { findUniqueOrThrow: vi.fn() },
    memberCredit: { findMany: vi.fn() },
    xeroObjectLink: { findMany: vi.fn() },
    xeroSyncOperation: { findMany: vi.fn(), findUnique: vi.fn() },
    paymentTransaction: { findMany: vi.fn() },
  },
  evidence: vi.fn(), creditGivenBack: vi.fn(), late: vi.fn(), gap: vi.fn(), gapWithEvidence: vi.fn(), atLink: vi.fn(),
  task: vi.fn(), complete: vi.fn(), queueNotes: vi.fn(), queueCreditNote: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({ prisma: m.prisma }));
vi.mock("@/lib/cancellation-refund-decision-evidence", () => ({ loadCancellationRefundDecisionEvidence: m.evidence }));
vi.mock("@/lib/xero-cancelled-booking-credit", () => ({ cancelGaveBackAllThatPaid: m.creditGivenBack }));
vi.mock("@/lib/refund-note-eligible-cash", () => ({ findLateCaptureIntentsOnPayment: m.late }));
vi.mock("@/lib/xero-refund-credit-note-gap", () => ({ readRefundCreditNoteGap: m.gap, readRefundCreditNoteGapWithEvidence: m.gapWithEvidence }));
vi.mock("@/lib/xero-primary-invoice-gap-anchors", () => ({ readPrimaryInvoiceFeeAtLink: m.atLink }));
vi.mock("@/lib/xero-primary-invoice-review-task", () => ({ raisePrimaryInvoiceReviewTask: m.task }));
vi.mock("@/lib/xero-sync", () => ({ completeXeroSyncOperation: m.complete }));
vi.mock("@/lib/missing-refund-notes", () => ({ queueMissingRefundNotes: m.queueNotes }));
vi.mock("@/lib/xero-operation-outbox", () => ({ enqueueXeroAccountCreditNoteOperation: m.queueCreditNote }));

import { cancellationCreditDescription } from "@/lib/cancellation-settled-money";
import { cancelledBookingNoInvoiceReason, isCancelledBookingNoInvoiceRefusal } from "@/lib/xero-cancelled-booking-invoice-copy";
import {
  cardMoneyCapturedSince,
  cardMoneyForCancelledBooking,
  closeInvoiceOfCancelledBooking,
  queueNotesOfCancelledBooking,
  tellOfShortfallNotBilled,
  whyCancelledBookingOwesNoInvoice,
} from "@/lib/xero-cancelled-booking-invoice";

const BOOKING = "booking_1";
const credit = (id: string, amountCents: number) => ({ id, type: "CANCELLATION_REFUND", description: cancellationCreditDescription(BOOKING), amountCents });

beforeEach(() => {
  vi.resetAllMocks();
  m.late.mockResolvedValue(new Set());
  m.prisma.memberCredit.findMany.mockResolvedValue([]);
  m.prisma.xeroObjectLink.findMany.mockResolvedValue([]);
  m.prisma.xeroSyncOperation.findMany.mockResolvedValue([]);
});

describe("whether a cancelled booking owes an invoice", () => {
  const booking = (over: object = {}) => ({ id: BOOKING, status: "CANCELLED", organiserSettled: false, payment: { status: "SUCCEEDED" }, ...over });
  const decided = (recovery: string[]) => m.evidence.mockResolvedValue({ bookingId: BOOKING, cancelledEvents: [], creditsFromCancellation: [], cancellationRefundRecoveryOperations: recovery.map((status) => ({ status })) });

  it("owes none where the cancel decided nothing about captured money, though money was captured since", async () => {
    decided([]);
    expect(await whyCancelledBookingOwesNoInvoice(booking())).toBe("cancelled-booking-owes-no-invoice");
    expect(m.creditGivenBack).not.toHaveBeenCalled();
  });
  it("owes one where the cancel settled money", async () => {
    decided(["SUCCEEDED"]);
    m.creditGivenBack.mockResolvedValue(false);
    expect(await whyCancelledBookingOwesNoInvoice(booking())).toBeNull();
  });
  it("MUTATION: owes none where all it settled was account credit, given back in full", async () => {
    decided(["SUCCEEDED"]);
    m.creditGivenBack.mockResolvedValue(true);
    expect(await whyCancelledBookingOwesNoInvoice(booking())).toBe("cancelled-booking-credit-given-back");
  });
  it("asks nothing of a live booking, or of one its group organiser's captured payment covers", async () => {
    expect(await whyCancelledBookingOwesNoInvoice(booking({ status: "PAID" }))).toBeNull();
    expect(await whyCancelledBookingOwesNoInvoice(booking({ organiserSettled: true }))).toBeNull();
    expect(m.evidence).not.toHaveBeenCalled();
  });
  it("closes the operation CANCELLED with its reason, and needs no operation to close", async () => {
    await closeInvoiceOfCancelledBooking(BOOKING, "cancelled-booking-owes-no-invoice", null);
    expect(m.complete).not.toHaveBeenCalled();
    const claim = { id: "op_1" } as Parameters<typeof closeInvoiceOfCancelledBooking>[2];
    await closeInvoiceOfCancelledBooking(BOOKING, "cancelled-booking-owes-no-invoice", claim);
    expect(m.complete).toHaveBeenCalledWith(claim, { status: "CANCELLED", responsePayload: expect.objectContaining({ skipped: true, refusal: "cancelled-booking-owes-no-invoice" }) });
  });
  it("says why in its own words, and reads back only its own reasons", () => {
    expect(cancelledBookingNoInvoiceReason(BOOKING, "cancelled-booking-owes-no-invoice")).toMatch(/settled no money taken for it, so nothing is owed/);
    expect(cancelledBookingNoInvoiceReason(BOOKING, "cancelled-booking-credit-given-back")).toMatch(/paid with account credit.*all of it back, so nothing is owed/);
    expect(isCancelledBookingNoInvoiceRefusal("cancelled-booking-credit-given-back")).toBe(true);
    for (const other of ["toString", "gap-invoice-not-in-xero", null]) expect(isCancelledBookingNoInvoiceRefusal(other)).toBe(false);
  });
});

describe("the card money on its invoice", () => {
  const payment = (refundedAmountCents: number, amountCents = 20_000) => ({ id: "pay_1", bookingId: BOOKING, amountCents, refundedAmountCents });
  const capture = (paymentIntentId: string, netCents: number, refundedCents: number) => ({ paymentIntentId, netCents, refundedCents });
  const refunds = (cashRefundCents: number, over: { awaitingOfficerCents?: number; noneNeededCents?: number; late?: number; neverReceived?: string[] } = {}) =>
    m.gapWithEvidence.mockResolvedValue({
      gap: { cashRefundCents, awaitingOfficerCents: over.awaitingOfficerCents ?? 0, noneNeededCents: over.noneNeededCents ?? 0 },
      eligible: { lateCaptureEligibleCents: over.late ?? 0, neverReceivedPaymentIntentIds: over.neverReceived ?? [] },
    });

  it("is the whole capture where a note takes the refund back out: 200 paid, 150 refunded", async () => {
    refunds(15_000);
    expect(await cardMoneyForCancelledBooking(payment(15_000), [capture("pi", 5_000, 15_000)])).toEqual({ netCapturedCents: 20_000, capturesAtBuild: [capture("pi", 20_000, 0)] });
  });
  it("is the net capture where nothing was refunded, and asks for no refund evidence", async () => {
    expect(await cardMoneyForCancelledBooking(payment(0), [capture("pi", 20_000, 0)])).toMatchObject({ netCapturedCents: 20_000 });
    expect(m.gapWithEvidence).not.toHaveBeenCalled();
  });
  it.each([
    { name: "held for an officer", over: { awaitingOfficerCents: 15_000 } },
    { name: "needing no note", over: { noneNeededCents: 15_000 } },
  ])("leaves off a refund $name", async ({ over }) => {
    refunds(15_000, over);
    expect(await cardMoneyForCancelledBooking(payment(15_000), [capture("pi", 5_000, 15_000)])).toEqual({ netCapturedCents: 5_000, capturesAtBuild: [capture("pi", 5_000, 15_000)] });
  });
  it("puts no refund on a duplicate Xero never received", async () => {
    refunds(15_000, { neverReceived: ["dup"] });
    expect(await cardMoneyForCancelledBooking(payment(35_000, 40_000), [capture("dup", 0, 20_000), capture("pi", 5_000, 15_000)])).toEqual({
      netCapturedCents: 20_000, capturesAtBuild: [capture("dup", 0, 20_000), capture("pi", 20_000, 0)],
    });
  });
  it("leaves off a late capture and the refund of it, which are on a receipt of its own", async () => {
    m.late.mockResolvedValue(new Set(["late"]));
    refunds(17_000, { late: 2_000 });
    expect(await cardMoneyForCancelledBooking(payment(17_000, 25_000), [capture("pi", 5_000, 15_000), capture("late", 3_000, 2_000)])).toEqual({
      netCapturedCents: 20_000, capturesAtBuild: [capture("pi", 20_000, 0)],
    });
  });

  describe("150 given back as account credit", () => {
    const money = async () => (await cardMoneyForCancelledBooking(payment(15_000), [capture("pi", 20_000, 0)])).netCapturedCents;
    beforeEach(() => {
      refunds(0);
      m.prisma.memberCredit.findMany.mockResolvedValue([credit("credit_1", 15_000)]);
    });
    it.each([
      { name: "its note is in Xero", links: [{ active: true, metadata: null }], rows: [], cents: 20_000 },
      { name: "its note was voided in Xero", links: [{ active: true, metadata: { status: "VOIDED" } }], rows: [], cents: 5_000 },
      { name: "its note failed and has its Retry", links: [], rows: [{ status: "FAILED", manuallyResolvedAt: null, responsePayload: null }], cents: 20_000 },
      { name: "its note was cancelled here", links: [], rows: [{ status: "CANCELLED", manuallyResolvedAt: null, responsePayload: null }], cents: 5_000 },
      { name: "its note was never queued", links: [], rows: [], cents: 20_000 },
    ])("$name", async ({ links, rows, cents }) => {
      m.prisma.xeroObjectLink.findMany.mockResolvedValue(links);
      m.prisma.xeroSyncOperation.findMany.mockResolvedValue(rows);
      expect(await money()).toBe(cents);
    });
  });

  it("counts what was captured since the create read the booking, but no late capture", async () => {
    const tx = { paymentTransaction: { findMany: vi.fn() } };
    const since = () => cardMoneyCapturedSince("pay_1", [capture("pi", 20_000, 0)], tx as unknown as Parameters<typeof cardMoneyCapturedSince>[2]);
    tx.paymentTransaction.findMany.mockResolvedValueOnce([]);
    expect(await since()).toBe(0);
    tx.paymentTransaction.findMany.mockResolvedValueOnce([{ stripePaymentIntentId: "change", amountCents: 5_000 }, { stripePaymentIntentId: "late", amountCents: 3_000 }]);
    m.late.mockResolvedValue(new Set(["late"]));
    expect(await since()).toBe(5_000);
    expect(tx.paymentTransaction.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ stripePaymentIntentId: { not: null, notIn: ["pi"] } }) }));
  });
});

describe("a shortfall not billed because the booking was cancelled", () => {
  const input = { bookingId: BOOKING, paymentId: "pay_1", xeroInvoiceId: "inv_1" };
  const shortfall = { gapCents: 5_000, queueOperationId: null, reviewOperationId: null };
  beforeEach(() => {
    m.prisma.booking.findUniqueOrThrow.mockResolvedValue({ status: "CANCELLED" });
    m.atLink.mockResolvedValue({ atLink: { paymentIntentIdsRecordedAtLink: ["pi"] } });
    m.prisma.paymentTransaction.findMany.mockResolvedValue([{ id: "txn_change", stripePaymentIntentId: "change", amountCents: 5_000 }]);
  });

  it("tells the treasurer of the card money taken for it", async () => {
    await tellOfShortfallNotBilled(shortfall, input);
    expect(m.task).toHaveBeenCalledWith(expect.objectContaining({ kind: "CARD_MONEY_LEFT_OFF", xeroInvoiceId: "inv_1", gapCents: 5_000 }));
  });
  it("tells them only of the part the first invoice did not take", async () => {
    m.atLink.mockResolvedValue({ atLink: { paymentIntentIdsRecordedAtLink: ["pi"], partiallyRecordedCaptureAtLink: { paymentIntentId: "change", cents: 2_000 } } });
    await tellOfShortfallNotBilled(shortfall, input);
    expect(m.task).toHaveBeenCalledWith(expect.objectContaining({ gapCents: 3_000 }));
  });
  it.each([
    { name: "the booking is live as it stands now", arrange: () => m.prisma.booking.findUniqueOrThrow.mockResolvedValue({ status: "PAID" }) },
    { name: "a receipt of its own has the payment", arrange: () => m.prisma.xeroSyncOperation.findMany.mockResolvedValue([{ localId: "txn_change" }]) },
    { name: "the payment came after the cancel", arrange: () => m.late.mockResolvedValue(new Set(["change"])) },
    { name: "the link kept no record of what it took", arrange: () => m.atLink.mockResolvedValue(null) },
  ])("tells nobody where $name", async ({ arrange }) => {
    arrange();
    await tellOfShortfallNotBilled(shortfall, input);
    expect(m.task).not.toHaveBeenCalled();
  });
  it("reads nothing where there is no shortfall, or it has its invoice or its task", async () => {
    for (const settled of [{ gapCents: 0 }, { queueOperationId: "op" }, { reviewOperationId: "task" }]) await tellOfShortfallNotBilled({ ...shortfall, ...settled }, input);
    expect(m.prisma.booking.findUniqueOrThrow).not.toHaveBeenCalled();
    expect(m.task).not.toHaveBeenCalled();
  });
});

describe("the cancellation's credit notes, once the invoice is linked", () => {
  const run = () => queueNotesOfCancelledBooking({ bookingId: BOOKING, paymentId: "pay_1", xeroInvoiceId: "inv_1", createdByMemberId: "officer" });
  beforeEach(() => {
    m.prisma.payment.findUniqueOrThrow.mockResolvedValue({ id: "pay_1", bookingId: BOOKING, source: "STRIPE", refundedAmountCents: 15_000, xeroInvoiceId: "inv_1" });
    m.gap.mockResolvedValue({ uncoveredCents: 15_000, cardNoteRaisableCents: 15_000, paidAnotherWayUncoveredCents: 0 });
    m.queueNotes.mockResolvedValue({ queued: 1, refusedCents: 0 });
  });

  it("queues a missing card refund's note, with no task", async () => {
    await run();
    expect(m.queueNotes).toHaveBeenCalledWith(expect.objectContaining({ paymentId: "pay_1", refundedAmountCents: 15_000, cardNoteRaisableCents: 15_000 }), { createdByMemberId: "officer" });
    expect(m.queueCreditNote).not.toHaveBeenCalled();
    expect(m.task).not.toHaveBeenCalled();
  });
  it("asks for none where the refund is covered", async () => {
    m.gap.mockResolvedValue({ uncoveredCents: 0 });
    await run();
    expect(m.queueNotes).not.toHaveBeenCalled();
  });
  it("makes one that is refused the treasurer's task", async () => {
    m.queueNotes.mockResolvedValue({ queued: 0, refusedCents: 15_000 });
    await run();
    expect(m.task).toHaveBeenCalledWith(expect.objectContaining({ kind: "REFUND_NOTE_REFUSED", gapCents: 15_000 }));
  });
  it("queues a member credit's note that was never queued, naming the credit only where there is one", async () => {
    m.gap.mockResolvedValue({ uncoveredCents: 0 });
    m.prisma.memberCredit.findMany.mockResolvedValueOnce([credit("credit_1", 15_000)]).mockResolvedValueOnce([credit("credit_1", 10_000), credit("credit_2", 5_000)]);
    await run();
    await run();
    expect(m.queueCreditNote.mock.calls).toEqual([
      ["pay_1", 15_000, { createdByMemberId: "officer", memberCreditId: "credit_1" }],
      ["pay_1", 15_000, { createdByMemberId: "officer", memberCreditId: undefined }],
    ]);
  });
});
