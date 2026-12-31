/**
 * A later bank transfer on a cancelled booking's invoice (ALP-1117, ALP-1131,
 * `INV-PAY-025`, `INV-PAY-184`): each decision of the rule, on a fake store. The settle, the
 * overlaps and the ledger run on PostgreSQL in
 * `later-cash-after-cancel.realdb.test.ts` and
 * `late-cash-paid-before-cancel.realdb.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { ORGANISATION_LATE_CASH_REASON_V0_15 } from "./support/organisation-late-cash";

const mocks = vi.hoisted(() => ({
  creditedCents: vi.fn(),
  retirePendingClearingNote: vi.fn(),
  postHandBackObligation: vi.fn(),
  reconcilePaymentAggregates: vi.fn(),
  refundedCentsNoRowShows: vi.fn(),
  sendAlert: vi.fn(),
  noteOnlyRefunds: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/email", () => ({ sendAdminPaymentFailureAlert: mocks.sendAlert }));
vi.mock("@/lib/internet-banking-late-cash-credit", () => ({ sumInternetBankingMintedCentsForBookings: mocks.creditedCents }));
vi.mock("@/lib/invoice-clearing-note-evidence", () => ({ retirePendingClearingNote: mocks.retirePendingClearingNote, hasInvoiceClearingNote: vi.fn() }));
vi.mock("@/lib/member-money/doors", () => ({ postHandBackObligation: mocks.postHandBackObligation }));
vi.mock("@/lib/payment-transactions", () => ({ reconcilePaymentAggregates: mocks.reconcilePaymentAggregates }));
vi.mock("@/lib/xero-inbound/organisation-hand-back-fold", () => ({ refundedCentsNoRowShows: mocks.refundedCentsNoRowShows, foldCorrectionBesideHandBack: vi.fn() }));
vi.mock("@/lib/xero-inbound/note-only-refunds", () => ({ readNoteOnlyRefunds: mocks.noteOnlyRefunds }));

import { laterCashHandBackOccurrenceKey, lateCashNoted, ORGANISATION_LATE_CASH_MARK } from "@/lib/late-cash-task-marks";
import { automaticCancelledBookingRefundTaskReasons } from "@/lib/late-capture-reason-sentences";
import { cancelCardShortfallOccurrenceKey, editRefundHandBackOccurrenceKey, refundRequestHandBackOccurrenceKey } from "@/lib/manual-refund-task-settlement-rules";
import { IB_LATE_CASH_UNPROVED_EVENT_KIND } from "@/lib/manual-settlement-reversal-event";
import { PART_PAYMENT_RECOGNISED_REASON } from "@/lib/part-payment-recognition-reason";
import { IB_LATE_CAPACITY_CANCEL_REASON, IB_LATER_CASH_REASON, IB_RECEIPT_FROM_CASH_REASON, IB_RECEIPT_KEPT_REASON, neverArrivedReceiptReason, receiptCountsInvoiceCorrections } from "@/lib/xero-inbound/ib-receipt-reasons";
import { MANUAL_REFUND_TASK_REASON_MAX } from "@/lib/manual-subscription-payment";
import { type LateCashDelivery, lateCashHandledCents, laterCashAlert, oweLaterCashAfterCancel, provenReceivedCents, unreceiptedCents } from "@/lib/xero-inbound/later-cash-hand-back";
import { handBackOrganisationLateCash, lateCashCents, noteRefundSentence, organisationHandBackAlert } from "@/lib/xero-inbound/organisation-hand-back";
import { cashOfOtherBookings } from "@/lib/xero-inbound/other-bookings-cash";

type Tasks = Parameters<typeof lateCashHandledCents>[0]["tasks"];
type Receipts = Parameters<typeof lateCashHandledCents>[0]["receipts"];

const task = (cents: number, overrides: Record<string, unknown> = {}) =>
  ({ id: "task-1", createdAt: new Date("2026-06-01T00:00:00.000Z"), completedAt: null, dismissalOutcome: null, lateCashXeroPaymentIds: [], lateCashReceiptId: null, neverArrivedReceiptCents: null, kind: "CANCELLED_BOOKING_HAND_BACK", status: "OPEN", occurrenceKey: null, partPaymentReviewPaymentId: null, amountCents: cents, raisedAmountCents: cents, reason: `Booking X. So return the money ${ORGANISATION_LATE_CASH_MARK}.`, ...overrides }) as Tasks[number];
const receipt = (amountCents: number, reason: string | null = IB_RECEIPT_FROM_CASH_REASON, overrides: Record<string, unknown> = {}) =>
  ({ id: `receipt-${amountCents}`, createdAt: new Date("2026-06-01T00:00:00.000Z"), kind: "PRIMARY", source: "INTERNET_BANKING", status: "SUCCEEDED", reason, amountCents, ...overrides }) as Receipts[number];
const handled = (creditedCents: number, tasks: Tasks, receipts: Receipts = []) => lateCashHandledCents({ creditedCents, tasks, receipts });

describe("what a cancellation already credited or handed back (ALP-1117)", () => {
  it.each([
    ["nothing on record", []],
    ["a cancellation's own hand-back for cash that came first", [task(12_000, { reason: "Booking X was cancelled." })]],
    ["a part-payment review", [task(12_000, { partPaymentReviewPaymentId: "payment-1" })]],
    ["an edit's hand-back", [task(12_000, { occurrenceKey: "edit-refund-hand-back:mod-1" })]],
  ])("MUTATION: answers nothing when no transfer is on record as late: %s", (_name, tasks) => {
    expect(handled(0, tasks)).toBeNull();
  });

  it("counts a member's late-cash credit, and an organisation's late-cash task", () => {
    expect(handled(12_000, [])).toBe(12_000);
    expect(handled(0, [task(12_000)])).toBe(12_000);
  });

  it("knows a later transfer's task by its key, and counts it beside the credit", () => {
    expect(handled(12_000, [task(18_000, { occurrenceKey: laterCashHandBackOccurrenceKey("payment-1", 30_000, null), reason: "More money." })])).toBe(30_000);
  });

  it.each(["OPEN", "COMPLETED", "DISMISSED"])("MUTATION: counts a task that is %s", (status) => {
    expect(handled(0, [task(12_000, { status })])).toBe(12_000);
  });

  it("MUTATION: knows a late-cash task raised by v0.15.0 or older, whose sentence was another", () => {
    expect(handled(0, [task(12_000, { reason: ORGANISATION_LATE_CASH_REASON_V0_15 })])).toBe(12_000);
  });

  it("MUTATION: counts a dismissed hand-back and the approved request that paid it once, at the larger", () => {
    const appeal = (cents: number, status = "OPEN") => task(cents, { occurrenceKey: refundRequestHandBackOccurrenceKey("request-1"), reason: "Appeal", status });
    expect(handled(0, [task(12_000, { status: "DISMISSED" }), appeal(12_000)])).toBe(12_000);
    expect(handled(0, [task(12_000, { status: "DISMISSED" }), appeal(15_000)])).toBe(15_000);
    expect(handled(0, [task(12_000, { status: "DISMISSED" }), appeal(15_000, "DISMISSED")])).toBe(12_000);
  });

  it.each([
    ["a card payment captured late", { kind: "DELETED_BOOKING_LATE_CAPTURE", reason: "Captured after the booking was deleted." }],
    ["one from before tasks had a kind", { kind: null, reason: automaticCancelledBookingRefundTaskReasons("intent-1")[0] }],
    ["an edit's review", { kind: "EDIT_FINANCIAL_REVIEW", reason: "Review." }],
    ["a card refund that fell short", { occurrenceKey: cancelCardShortfallOccurrenceKey("booking-1", "bank"), reason: "Shortfall." }],
  ])("MUTATION: a task that is not this cancellation's own hand-back is not money given back for the invoice: %s", (_name, overrides) => {
    expect(handled(12_000, [task(4_000, overrides)])).toBe(12_000);
  });

  it("MUTATION: never reads less than receipts sized from the cash, but a receipt kept at the stored figure cannot say", () => {
    expect(handled(0, [task(4_000)], [receipt(12_000)])).toBe(12_000);
    expect(handled(0, [task(4_000)], [receipt(12_000, IB_RECEIPT_KEPT_REASON)])).toBe(4_000);
  });

  it("MUTATION: ALP-1136: the receipts do not count what an older server took as dealt with: 120 credited, a mistaken 180 never arrived, its 10 dollar task for a real 190", () => {
    const hour = (h: number) => new Date(Date.UTC(2026, 5, 30, h));
    const later = (id: string, cents: number, overrides: Record<string, unknown>) => task(cents, { id, occurrenceKey: `later-cash-hand-back:payment-1:${id}`, reason: "A later transfer", ...overrides });
    const mistake = later("mistake", 18_000, { status: "DISMISSED", dismissalOutcome: "RAISED_IN_ERROR", neverArrivedReceiptCents: 18_000, lateCashXeroPaymentIds: ["xero-mistake"], lateCashReceiptId: "receipt-mistake", createdAt: hour(4), completedAt: hour(5) });
    const receipts = [
      receipt(12_000, IB_RECEIPT_FROM_CASH_REASON, { id: "receipt-first", createdAt: hour(1) }),
      receipt(0, `xero_invoice_cash_never_arrived:${IB_LATER_CASH_REASON}`, { id: "receipt-mistake", createdAt: hour(4) }),
      receipt(19_000, IB_LATER_CASH_REASON, { id: "receipt-real", createdAt: hour(8) }),
    ];
    // 120 credited + its 10: the 180 dollars the receipt holds beyond them are still to be owed.
    expect(handled(12_000, [mistake, later("real", 1_000, { createdAt: hour(8) })], receipts)).toBe(13_000);
    // CONTROL: this release's own task names its receipt, so the receipts count in full, as after a reopen lowered it.
    expect(handled(12_000, [mistake, later("real", 1_000, { createdAt: hour(8), lateCashReceiptId: "receipt-real", lateCashXeroPaymentIds: ["xero-real"] })], receipts)).toBe(31_000);
  });
});

describe("what a payment's receipts prove was paid before the cancel (ALP-1131)", () => {
  it("is the sum of its bank receipts, each sized from the invoice's cash, a refunded one included", () => {
    expect(provenReceivedCents([receipt(30_000)])).toBe(30_000);
    expect(provenReceivedCents([receipt(15_000, PART_PAYMENT_RECOGNISED_REASON, { status: "PARTIALLY_REFUNDED" })])).toBe(15_000);
    expect(provenReceivedCents([receipt(30_000, IB_RECEIPT_FROM_CASH_REASON, { status: "REFUNDED" }), receipt(10_000, IB_LATER_CASH_REASON)])).toBe(40_000);
    // A receipt nothing was captured on says nothing either way.
    expect(provenReceivedCents([receipt(30_000), receipt(5_000, null, { source: "STRIPE", status: "FAILED" })])).toBe(30_000);
  });

  it.each([
    ["no receipt", []],
    ["none captured", [receipt(30_000, IB_RECEIPT_FROM_CASH_REASON, { status: "PENDING" })]],
    ["one kept at the stored figure", [receipt(30_000, IB_RECEIPT_KEPT_REASON)]],
    ["one with no reason", [receipt(30_000, null)]],
    ["one whose reason no list names", [receipt(30_000, "corrected_by_officer")]],
    ["a card payment beside it", [receipt(30_000), receipt(5_000, "additional", { source: "STRIPE", kind: "ADDITIONAL" })]],
    ["a further part of another kind", [receipt(30_000), receipt(5_000, IB_RECEIPT_FROM_CASH_REASON, { kind: "ADDITIONAL" })]],
  ])("MUTATION: proves nothing with %s", (_name, receipts) => {
    expect(provenReceivedCents(receipts)).toBeNull();
  });
});

describe("the cash no receipt holds yet (ALP-1117)", () => {
  const lacking = (receipts: Receipts, listedCorrectionCents = 0) => unreceiptedCents({ bookingCashCents: 30_000, receipts, listedCorrectionCents });

  it("is what the captured bank receipts leave over", () => {
    expect(lacking([receipt(12_000)])).toBe(18_000);
    expect(lacking([receipt(12_000), receipt(18_000, IB_LATER_CASH_REASON)])).toBe(0);
    expect(lacking([receipt(12_000), receipt(18_000, null, { status: "PENDING" })])).toBe(18_000);
    expect(lacking([receipt(12_000), receipt(18_000, null, { source: "STRIPE" })])).toBe(18_000);
  });

  it("MUTATION: takes the corrections out of a receipt kept at the stored figure, and only of that", () => {
    expect(lacking([receipt(30_000, IB_RECEIPT_KEPT_REASON)], 10_000)).toBe(10_000);
    expect(lacking([receipt(20_000)], 10_000)).toBe(10_000);
  });

  it("MUTATION: a later transfer's own receipt does not change what the first one says about corrections", () => {
    expect(receiptCountsInvoiceCorrections([receipt(30_000, IB_RECEIPT_KEPT_REASON), receipt(5_000, IB_LATER_CASH_REASON)])).toBe(true);
    // MUTATION: nor one whose money never arrived (ALP-1136): it holds nothing, and the first receipt still answers.
    expect(receiptCountsInvoiceCorrections([receipt(30_000, IB_RECEIPT_KEPT_REASON), receipt(0, neverArrivedReceiptReason(IB_LATER_CASH_REASON))])).toBe(true);
    expect(receiptCountsInvoiceCorrections([receipt(12_000), receipt(5_000, IB_LATER_CASH_REASON)])).toBe(false);
    expect(receiptCountsInvoiceCorrections([receipt(5_000, IB_LATER_CASH_REASON)])).toBe(false);
  });
});

describe("owing a later transfer back (ALP-1117)", () => {
  const taskFindMany = vi.fn();
  const taskCreate = vi.fn();
  const receiptFindMany = vi.fn();
  const receiptCreate = vi.fn();
  const noticeFindMany = vi.fn();
  const noticeCreate = vi.fn();
  const cancelCount = vi.fn();
  const linkFindFirst = vi.fn();
  const linkFindMany = vi.fn();
  const editFindMany = vi.fn();
  const entryFindMany = vi.fn();
  const entry = (act: "dismiss" | "reopen", metadata: Record<string, unknown>) => ({ entityId: "task-false", action: `booking-payment.manual-refund-task.${act}`, createdAt: new Date("2026-07-01T00:00:00.000Z"), metadata });
  const tx = {
    auditLog: { findMany: entryFindMany },
    manualRefundTask: { findMany: taskFindMany, create: taskCreate },
    paymentTransaction: { findMany: receiptFindMany, create: receiptCreate },
    bookingEvent: { count: cancelCount, findMany: noticeFindMany, create: noticeCreate },
    xeroObjectLink: { findFirst: linkFindFirst, findMany: linkFindMany },
    bookingModification: { findMany: editFindMany },
  } as never;
  const journal = { journal: true } as never;
  const ALONE = { invoicePaymentIds: ["payment-1"], newReceiptIds: [], stampedInvoiceId: "invoice-1" };
  const owe = (knownCents: number, { delivery, ...overrides }: Record<string, unknown> & { delivery?: Partial<LateCashDelivery> } = {}) =>
    oweLaterCashAfterCancel(tx, {
      payment: { id: "payment-1", bookingId: "booking-1", reference: "BOOKING-1" },
      journal,
      invoice: { id: "invoice-1", number: "INV-1" },
      cash: { knownCents, complete: true },
      otherBookingsCents: 0,
      listedCorrections: [],
      delivery: { ...ALONE, ...delivery },
      ...overrides,
    } as Parameters<typeof oweLaterCashAfterCancel>[1]);
  const wroteNothing = () => {
    expect(taskCreate).not.toHaveBeenCalled();
    expect(receiptCreate).not.toHaveBeenCalled();
    expect(mocks.postHandBackObligation).not.toHaveBeenCalled();
    expect(mocks.retirePendingClearingNote).not.toHaveBeenCalled();
  };

  beforeEach(() => {
    vi.resetAllMocks();
    mocks.creditedCents.mockResolvedValue(0);
    mocks.noteOnlyRefunds.mockResolvedValue({ cents: 0, doubt: null });
    taskFindMany.mockResolvedValue([task(12_000)]);
    receiptFindMany.mockResolvedValue([receipt(12_000)]);
    noticeFindMany.mockResolvedValue([]);
    cancelCount.mockResolvedValue(0);
    linkFindFirst.mockResolvedValue(null);
    linkFindMany.mockResolvedValue([]);
    editFindMany.mockResolvedValue([]);
    entryFindMany.mockResolvedValue([]);
    taskCreate.mockResolvedValue({ id: "task-later" });
    receiptCreate.mockResolvedValue({ id: "receipt-later" });
  });

  it("raises one keyed task for the 180 dollars, a receipt that holds it and the debt", async () => {
    await expect(owe(30_000)).resolves.toEqual({ cents: 18_000, invoiceCashCents: 30_000, alreadyHandledCents: 12_000, receiptId: "receipt-later" });
    expect(taskCreate).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({ bookingId: "booking-1", paymentId: "payment-1", kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: "later-cash-hand-back:payment-1:30000", amountCents: 18_000, raisedAmountCents: 18_000 }),
      select: { id: true },
    });
    expect(receiptCreate).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({ paymentId: "payment-1", kind: "PRIMARY", source: "INTERNET_BANKING", status: "SUCCEEDED", amountCents: 18_000, reason: IB_LATER_CASH_REASON }),
      select: { id: true },
    });
    expect(mocks.reconcilePaymentAggregates).toHaveBeenCalledExactlyOnceWith({ paymentId: "payment-1", store: tx });
    expect(mocks.retirePendingClearingNote).toHaveBeenCalledExactlyOnceWith(tx, "booking-1");
    expect(mocks.postHandBackObligation).toHaveBeenCalledExactlyOnceWith(tx, journal, { bookingId: "booking-1", taskId: "task-later", amountCents: 18_000, origin: "XERO", debtorRead: "plain" });
  });

  it("MUTATION: the task says what the invoice shows, whole, within the length a task's reason may have", async () => {
    await owe(30_000);
    const { reason } = (taskCreate.mock.calls[0][0] as { data: { reason: string } }).data;
    expect(reason).toContain("Its Xero invoice now shows more money than was dealt with: this task is for the difference.");
    // Its last words are there, so nothing was cut off the end.
    expect(reason).toMatch(/if it was already added as account credit by hand, as "Raised in error"; if it never arrived, as "The money never arrived"\.$/);
    expect(reason.length).toBeLessThanOrEqual(MANUAL_REFUND_TASK_REASON_MAX);
  });

  it("MUTATION: raises nothing until the invoice's cash can be read in full", async () => {
    await expect(owe(30_000, { cash: { knownCents: 30_000, complete: false } })).resolves.toBeNull();
    wroteNothing();
  });

  describe("when the earlier money came before the cancel (ALP-1131)", () => {
    const notice = (invoiceCashCents: number, invoiceId = "invoice-1") => ({
      snapshot: { kind: IB_LATE_CASH_UNPROVED_EVENT_KIND, paymentId: "payment-1", invoiceId, invoiceNumber: "INV-1", invoiceCashCents, receiptCents: 12_000, alertClaimedAt: null, alertSentAt: null },
    });
    const told = () => noticeCreate.mock.calls.map(([{ data }]) => ({ cents: data.amountCents, invoiceCashCents: data.snapshot.invoiceCashCents, receiptCents: data.snapshot.receiptCents }));
    const recorded = () => noticeCreate.mock.calls.map(([{ data }]) => ({ toldOfCents: data.snapshot.toldOfCents, justRecordedCents: data.snapshot.justRecordedCents }));

    beforeEach(() => taskFindMany.mockResolvedValue([]));

    it("MUTATION: owes what the invoice holds beyond the receipts, whatever the policy gave back", async () => {
      // The cancel's own hand-back for the policy's share is not the late money, and is not counted.
      taskFindMany.mockResolvedValue([task(6_000, { reason: "Booking X was cancelled." })]);
      await expect(owe(30_000)).resolves.toEqual({ cents: 18_000, invoiceCashCents: 30_000, alreadyHandledCents: 12_000, receiptId: "receipt-later" });
      expect(taskCreate).toHaveBeenCalledTimes(1);
      expect(noticeCreate).not.toHaveBeenCalled();
    });

    it("owes a part payment the cancel recognised the rest, where the booking has one invoice", async () => {
      receiptFindMany.mockResolvedValue([receipt(15_000, PART_PAYMENT_RECOGNISED_REASON)]);
      editFindMany.mockResolvedValue([{ id: "edit-1" }]);
      await expect(owe(30_000)).resolves.toMatchObject({ cents: 15_000, alreadyHandledCents: 15_000 });
    });

    it.each([12_000, 9_000])("MUTATION: owes and says nothing for %s cents the receipts already hold", async (cents) => {
      await expect(owe(cents)).resolves.toBeNull();
      wroteNothing();
      expect(noticeCreate).not.toHaveBeenCalled();
    });

    it.each<[string, () => { delivery?: Partial<LateCashDelivery> } | void, number?, number?]>([
      ["another payment on the invoice", () => ({ delivery: { invoicePaymentIds: ["payment-1", "payment-2"] } })],
      ["the payment stamped with another invoice", () => ({ delivery: { stampedInvoiceId: "invoice-0" } })],
      ["the payment linked to another invoice", () => void linkFindFirst.mockResolvedValue({ id: "link-1" })],
      ["a part payment read across the booking's other invoices", () => {
        receiptFindMany.mockResolvedValue([receipt(12_000, PART_PAYMENT_RECOGNISED_REASON)]);
        editFindMany.mockResolvedValue([{ id: "edit-1" }]);
        linkFindMany.mockImplementation(async ({ where }) => (where.role === "SUPPLEMENTARY_INVOICE" ? [{ xeroObjectId: "invoice-2" }] : []));
      }],
      ["the booking cancelled by the settle for want of beds, with no credit or task", () => {
        cancelCount.mockImplementation(async ({ where }) => (where.reason === IB_LATE_CAPACITY_CANCEL_REASON ? 1 : 0));
      }],
      ["a receipt that is not sized from cash", () => void receiptFindMany.mockResolvedValue([receipt(12_000, IB_RECEIPT_KEPT_REASON)])],
      ["the officers told once before, for less", () => void noticeFindMany.mockResolvedValue([notice(20_000)]), 10_000, 20_000],
      ["the officers told of more, on another invoice", () => void noticeFindMany.mockResolvedValue([notice(40_000, "invoice-2")])],
    ])("MUTATION: proves nothing with %s, so it raises no task and records one notice", async (_name, arrange, cents = 18_000, toldOfCents) => {
      const given = arrange() ?? {};
      // Another booking's payment on the invoice has no receipt of its own here.
      if (given.delivery?.invoicePaymentIds) receiptFindMany.mockImplementation(async ({ where }) => (where.paymentId === "payment-1" ? [receipt(12_000)] : []));
      await expect(owe(30_000, given)).resolves.toBeNull();
      wroteNothing();
      expect(told()).toEqual([{ cents, invoiceCashCents: 30_000, receiptCents: 12_000 }]);
      expect(recorded()).toEqual([{ toldOfCents: toldOfCents ?? null, justRecordedCents: 0 }]);
      // Only another booking on the invoice is named as one whose money this may be.
      expect(noticeCreate.mock.calls[0][0].data.snapshot).toMatchObject({ sharedInvoice: (given.delivery?.invoicePaymentIds?.length ?? 1) > 1 });
      expect(noticeCreate.mock.calls[0][0].data).toMatchObject({ bookingId: "booking-1", type: "CANCELLED", actorMemberId: null, snapshot: { paymentId: "payment-1", invoiceId: "invoice-1", invoiceNumber: "INV-1", alertClaimedAt: null, alertSentAt: null } });
    });

    it("MUTATION TOLD BEFORE: a second notice asks for all that is new since the first, whatever the receipts hold by then", async () => {
      receiptFindMany.mockResolvedValue([receipt(10_000, IB_RECEIPT_KEPT_REASON)]);
      await owe(15_000);
      noticeFindMany.mockResolvedValue([notice(13_000), notice(15_000), notice(90_000, "invoice-2")]);
      await owe(17_000);
      receiptFindMany.mockResolvedValue([receipt(16_000, IB_RECEIPT_KEPT_REASON)]);
      await owe(17_000);
      expect(told()).toEqual([
        { cents: 5_000, invoiceCashCents: 15_000, receiptCents: 10_000 },
        { cents: 2_000, invoiceCashCents: 17_000, receiptCents: 10_000 },
        { cents: 2_000, invoiceCashCents: 17_000, receiptCents: 16_000 },
      ]);
      expect(recorded().map((row) => row.toldOfCents)).toEqual([null, 15_000, 15_000]);
    });

    it("MUTATION: a receipt this delivery captured is its own cash, not money held before it", async () => {
      receiptFindMany.mockResolvedValue([{ ...receipt(30_000), id: "receipt-new" }]);
      await expect(owe(30_000, { delivery: { newReceiptIds: ["receipt-new"] } })).resolves.toBeNull();
      wroteNothing();
      expect(told()).toEqual([{ cents: 30_000, invoiceCashCents: 30_000, receiptCents: 0 }]);
      expect(recorded()).toEqual([{ toldOfCents: null, justRecordedCents: 30_000 }]);
    });

    it.each([[[30_000]], [[20_000, 40_000]]])("MUTATION: told of %s cents already, a report of 30000 cents says nothing", async (toldOf) => {
      noticeFindMany.mockResolvedValue(toldOf.map((cents) => notice(cents)));
      await expect(owe(30_000)).resolves.toBeNull();
      wroteNothing();
      expect(noticeCreate).not.toHaveBeenCalled();
      expect(noticeFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ bookingId: "booking-1", AND: [{ snapshot: { path: ["paymentId"], equals: "payment-1" } }] }) }));
    });

    it("MUTATION: a stored receipt still includes the corrections on the invoice, which are no cash", async () => {
      receiptFindMany.mockResolvedValue([receipt(30_000, IB_RECEIPT_KEPT_REASON)]);
      const listedCorrections = [{ id: "note-1", appliedCents: 10_000 }];
      await owe(20_000, { listedCorrections });
      expect(noticeCreate).not.toHaveBeenCalled();
      await owe(25_000, { listedCorrections });
      expect(told()).toEqual([{ cents: 5_000, invoiceCashCents: 25_000, receiptCents: 20_000 }]);
    });

    it.each([
      ["recorded", receipt(18_000), []],
      ["still waiting to be recorded", receipt(18_000, null, { status: "PENDING" }), [{ cents: 23_000, invoiceCashCents: 35_000, receiptCents: 12_000 }]],
    ])("MUTATION: another booking's money on the invoice, %s, is spoken for", async (_name, others, toldAt35) => {
      receiptFindMany.mockImplementation(async ({ where }) => (where.paymentId === "payment-1" ? [receipt(12_000)] : [others]));
      const delivery = { invoicePaymentIds: ["payment-1", "payment-2"] };
      await owe(30_000, { delivery });
      expect(noticeCreate).not.toHaveBeenCalled();
      await owe(35_000, { delivery });
      expect(told()).toEqual(toldAt35.length > 0 ? toldAt35 : [{ cents: 5_000, invoiceCashCents: 35_000, receiptCents: 30_000 }]);
    });

    it("MUTATION: says nothing either until the invoice's cash can be read in full", async () => {
      receiptFindMany.mockResolvedValue([receipt(12_000, IB_RECEIPT_KEPT_REASON)]);
      await expect(owe(30_000, { cash: { knownCents: 30_000, complete: false } })).resolves.toBeNull();
      expect(noticeCreate).not.toHaveBeenCalled();
    });
  });

  it.each([12_000, 9_000])("raises nothing for %s cents already dealt with", async (cents) => {
    await expect(owe(cents)).resolves.toBeNull();
    wroteNothing();
  });

  it("MUTATION: raises nothing twice for one cash total, even once an officer's reopen lowered the task", async () => {
    receiptFindMany.mockResolvedValue([receipt(30_000, IB_RECEIPT_KEPT_REASON)]);
    taskFindMany.mockResolvedValue([task(12_000), task(8_000, { occurrenceKey: laterCashHandBackOccurrenceKey("payment-1", 30_000, null) })]);
    await expect(owe(30_000)).resolves.toBeNull();
    wroteNothing();
  });

  describe("a task put back for less because an approved request took the rest (ALP-1218)", () => {
    const own = (cents: number, overrides: Record<string, unknown> = {}) => task(cents, { id: "task-own", occurrenceKey: laterCashHandBackOccurrenceKey("payment-1", 36_000, null), reason: "More money.", ...overrides });
    const request = (id: string, cents: number, status: string) => task(cents, { id, occurrenceKey: refundRequestHandBackOccurrenceKey(id), reason: "Appeal", status, dismissalOutcome: status === "DISMISSED" ? "CLUB_KEEPS" : null });
    /** One put-back's entry, as the reopen writes it. */
    const putBack = (entityId: string, ...requestTook: Array<{ taskId?: string; requestTaskId: string; cents: number }>) => ({ ...entry("reopen", { requestTook: requestTook.map((row) => ({ taskId: entityId, ...row })) }), entityId });
    const took = (cents: number, requestTaskId = "request-1") => ({ requestTaskId, cents });

    beforeEach(() => {
      // $300 credited beside a receipt kept at the stored figure; $60 more came, and its task went back for $20 since.
      mocks.creditedCents.mockResolvedValue(30_000);
      receiptFindMany.mockResolvedValue([receipt(30_000, IB_RECEIPT_KEPT_REASON), receipt(6_000, IB_LATER_CASH_REASON)]);
      entryFindMany.mockResolvedValue([putBack("task-own", took(4_000))]);
    });

    it.each([
      ["open", own(2_000), "OPEN"],
      ["paid", own(2_000), "COMPLETED"],
      ["closed", own(2_000), "DISMISSED"],
      ["closed, and the task paid", own(2_000, { status: "COMPLETED" }), "DISMISSED"],
      ["open, and the task closed again", own(2_000, { status: "DISMISSED", dismissalOutcome: "RAISED_IN_ERROR" }), "OPEN"],
      ["closed, and the task closed again as kept", own(2_000, { status: "DISMISSED", dismissalOutcome: "CLUB_KEEPS" }), "DISMISSED"],
    ])("MUTATION: the request %s: all 60 dollars are dealt with, and a further 10 is owed alone", async (_name, ownTask, status) => {
      taskFindMany.mockResolvedValue([ownTask, request("request-1", 4_000, status)]);
      await expect(owe(36_000)).resolves.toBeNull();
      wroteNothing();
      await expect(owe(37_000)).resolves.toMatchObject({ cents: 1_000, alreadyHandledCents: 36_000 });
    });

    it("MUTATION: closed as never arrived since, what the request took from it counts nothing", async () => {
      taskFindMany.mockResolvedValue([own(2_000, { status: "DISMISSED", dismissalOutcome: "RAISED_IN_ERROR", neverArrivedReceiptCents: 6_000, lateCashXeroPaymentIds: ["false"] }), request("request-1", 4_000, "DISMISSED")]);
      receiptFindMany.mockResolvedValue([receipt(30_000, IB_RECEIPT_KEPT_REASON), receipt(0, neverArrivedReceiptReason(IB_LATER_CASH_REASON))]);
      await expect(owe(36_000, { cash: { knownCents: 36_000, complete: true, listedIds: ["first", "real"] } })).resolves.toMatchObject({ cents: 6_000, alreadyHandledCents: 30_000 });
    });

    it.each([
      ["one request, which only the first put-back recorded", [putBack("task-own", took(4_000)), putBack("task-other")], [request("request-1", 4_000, "DISMISSED")], 38_000],
      ["a request each", [putBack("task-own", took(4_000)), putBack("task-other", took(4_000, "request-2"))], [request("request-1", 4_000, "DISMISSED"), request("request-2", 4_000, "DISMISSED")], 42_000],
      ["the second put-back naming what the first had lowered too", [putBack("task-own"), putBack("task-other", { taskId: "task-own", ...took(1_000) }, took(3_000))], [request("request-1", 4_000, "DISMISSED")], 38_000],
      ["one of them put back twice", [putBack("task-own", took(1_000)), putBack("task-own", took(3_000)), putBack("task-other", took(4_000, "request-2"))], [request("request-1", 4_000, "DISMISSED"), request("request-2", 4_000, "OPEN")], 42_000],
    ])("two tasks put back for 20 dollars each: %s", async (_name, entries, requests, handledCents) => {
      taskFindMany.mockResolvedValue([own(2_000), own(2_000, { id: "task-other", occurrenceKey: laterCashHandBackOccurrenceKey("payment-1", 42_000, null) }), ...requests]);
      entryFindMany.mockResolvedValue(entries);
      await expect(owe(50_000)).resolves.toMatchObject({ alreadyHandledCents: handledCents });
    });

    it("asks for the entries of the cancellation's own tasks, and for none where the payment has no request", async () => {
      taskFindMany.mockResolvedValue([own(2_000), request("request-1", 4_000, "DISMISSED")]);
      await owe(37_000);
      expect(entryFindMany.mock.calls.map(([{ where }]) => where.entityId)).toEqual([{ in: ["task-own"] }]);
      entryFindMany.mockClear();
      taskFindMany.mockResolvedValue([own(2_000)]);
      // Nothing says a request took the $40, so it is owed again: the safe way round.
      await expect(owe(37_000)).resolves.toMatchObject({ cents: 5_000, alreadyHandledCents: 32_000 });
      expect(entryFindMany).not.toHaveBeenCalled();
    });
  });

  it("MUTATION: leaves out what other bookings on the invoice were credited", async () => {
    await expect(owe(30_000, { otherBookingsCents: 10_000 })).resolves.toMatchObject({ cents: 8_000, alreadyHandledCents: 12_000 });
  });

  describe("after an officer closed a task (ALP-1136)", () => {
    const closed = (overrides: Record<string, unknown> = {}) =>
      task(18_000, { id: "task-false", status: "DISMISSED", dismissalOutcome: "RAISED_IN_ERROR", occurrenceKey: laterCashHandBackOccurrenceKey("payment-1", 30_000, null), reason: "More money.", lateCashXeroPaymentIds: ["first", "false"], ...overrides });
    const neverArrived = (overrides: Record<string, unknown> = {}) => closed({ neverArrivedReceiptCents: 18_000, ...overrides });
    const listing = (knownCents: number, ...listedIds: string[]) => ({ cash: { knownCents, complete: true, listedIds } });
    const newTask = () => (taskCreate.mock.calls[0][0] as { data: Record<string, unknown> }).data;
    const resting = () => noticeCreate.mock.calls.map(([{ data }]) => ({ cents: data.amountCents, told: data.snapshot.toldOfCents, closedTask: data.snapshot.closedTask }));

    it("records the payments the invoice listed, and the receipt it wrote", async () => {
      await owe(30_000, listing(30_000, "first", "second"));
      expect(newTask()).toMatchObject({ lateCashXeroPaymentIds: ["first", "second"], lateCashReceiptId: "receipt-later" });
    });

    it("records none when Xero named none, and no receipt when it wrote none", async () => {
      receiptFindMany.mockResolvedValue([receipt(30_000, IB_RECEIPT_KEPT_REASON)]);
      await owe(30_000, { cash: { knownCents: 30_000, complete: true, listedIds: null } });
      expect(newTask()).toMatchObject({ lateCashXeroPaymentIds: [], lateCashReceiptId: null });
    });

    it("MUTATION: owes a real transfer of the same size once its mistake never arrived, under a key of its own", async () => {
      taskFindMany.mockResolvedValue([task(12_000), neverArrived()]);
      await expect(owe(30_000, listing(30_000, "first", "real"))).resolves.toMatchObject({ cents: 18_000, alreadyHandledCents: 12_000 });
      expect(newTask()).toMatchObject({ occurrenceKey: "later-cash-hand-back:payment-1:30000:after:task-false" });
      expect(noticeCreate).not.toHaveBeenCalled();
      taskFindMany.mockResolvedValue([task(12_000), neverArrived(), task(18_000, { id: "task-real", occurrenceKey: "later-cash-hand-back:payment-1:30000:after:task-false" })]);
      await expect(owe(30_000, listing(30_000, "first", "real"))).resolves.toBeNull();
    });

    it("MUTATION: while the mistake is still in Xero its cents are owed to nobody, and only what is beside it is", async () => {
      taskFindMany.mockResolvedValue([task(12_000), neverArrived()]);
      await expect(owe(30_000, listing(30_000, "first", "false"))).resolves.toBeNull();
      wroteNothing();
      await expect(owe(48_000, listing(48_000, "first", "false", "real"))).resolves.toMatchObject({ cents: 18_000 });
      expect(receiptCreate.mock.calls[0][0]).toMatchObject({ data: { amountCents: 18_000 } });
    });

    it("MUTATION: stays on record at nothing, so a payment with no other late cash is still owed by a task", async () => {
      taskFindMany.mockResolvedValue([neverArrived()]);
      receiptFindMany.mockResolvedValue([receipt(12_000), receipt(0, "xero_invoice_cash_never_arrived:xero_invoice_later_cash")]);
      await expect(owe(30_000, listing(30_000, "first", "real"))).resolves.toMatchObject({ cents: 18_000, alreadyHandledCents: 12_000 });
      expect(noticeCreate).not.toHaveBeenCalled();
    });

    it("MUTATION: closed as raised in error it still counts, so the same money again raises nothing and officers are told once", async () => {
      taskFindMany.mockResolvedValue([task(12_000), closed()]);
      await expect(owe(30_000, listing(30_000, "first", "false"))).resolves.toBeNull();
      expect(noticeCreate).not.toHaveBeenCalled();
      await expect(owe(30_000, listing(30_000, "first", "real"))).resolves.toBeNull();
      wroteNothing();
      expect(resting()).toEqual([{ cents: 18_000, told: null, closedTask: { taskIds: ["task-false"], taskCents: 18_000, restingCents: 18_000, raisedCents: 0, toldPaymentGone: false, listedIds: ["first", "real"] } }]);
      noticeFindMany.mockResolvedValue([{ snapshot: noticeCreate.mock.calls[0][0].data.snapshot }]);
      await owe(30_000, listing(30_000, "first", "real"));
      expect(noticeCreate).toHaveBeenCalledTimes(1);
      await owe(35_000, listing(35_000, "first", "third"));
      expect(resting()[1]).toMatchObject({ told: 30_000, closedTask: { toldPaymentGone: true } });
    });

    it("MUTATION: one an older server put back and closed again as raised in error is read by its audit entries: nothing raised, officers told once", async () => {
      taskFindMany.mockResolvedValue([task(12_000), neverArrived({ lateCashReceiptId: "receipt-zeroed" })]);
      receiptFindMany.mockResolvedValue([receipt(12_000), { ...receipt(0, "xero_invoice_cash_never_arrived:xero_invoice_later_cash"), id: "receipt-zeroed" }]);
      entryFindMany.mockResolvedValue([entry("dismiss", { dismissReason: "never-arrived" }), entry("reopen", {}), entry("dismiss", { dismissReason: "raised-in-error" })]);
      await expect(owe(30_000, listing(30_000, "first", "real"))).resolves.toBeNull();
      wroteNothing();
      expect(entryFindMany.mock.calls.map(([asked]) => asked.where.entityId)).toEqual([{ in: ["task-false"] }]);
      expect(resting()).toMatchObject([{ cents: 18_000, closedTask: { taskIds: ["task-false"], restingCents: 18_000 } }]);
      // Its receipt reads as put back, so money above it is sized against 300 dollars of receipts, not 120.
      noticeCreate.mockClear();
      await expect(owe(35_000, listing(35_000, "first", "real", "third"))).resolves.toMatchObject({ cents: 5_000 });
      expect(receiptCreate.mock.calls[0][0]).toMatchObject({ data: { amountCents: 5_000 } });
    });

    it("MUTATION: the NEWEST entry decides: closed never arrived after an earlier raised in error, the real transfer is owed", async () => {
      taskFindMany.mockResolvedValue([task(12_000), neverArrived()]);
      entryFindMany.mockResolvedValue([entry("dismiss", { dismissReason: "raised-in-error" }), entry("reopen", {}), entry("dismiss", { dismissReason: "never-arrived" })]);
      await expect(owe(30_000, listing(30_000, "first", "real"))).resolves.toMatchObject({ cents: 18_000 });
      expect(noticeCreate).not.toHaveBeenCalled();
    });

    it("reads no audit entry when no task was closed as never arrived", async () => {
      taskFindMany.mockResolvedValue([task(12_000), closed()]);
      await owe(30_000, listing(30_000, "first", "false"));
      expect(entryFindMany).not.toHaveBeenCalled();
    });

    it("MUTATION: a receipt an older server's reopen left at 0 is not written a second time", async () => {
      taskFindMany.mockResolvedValue([task(12_000), neverArrived({ status: "OPEN", dismissalOutcome: null, lateCashReceiptId: "receipt-zeroed" })]);
      receiptFindMany.mockResolvedValue([receipt(12_000), { ...receipt(0, "xero_invoice_cash_never_arrived:xero_invoice_later_cash"), id: "receipt-zeroed" }]);
      await expect(owe(48_000, listing(48_000, "first", "false", "real"))).resolves.toMatchObject({ cents: 18_000 });
      expect(receiptCreate.mock.calls[0][0]).toMatchObject({ data: { amountCents: 18_000 } });
    });

    it("MUTATION: the money above everything dealt with is owed by a task, beside the notice", async () => {
      taskFindMany.mockResolvedValue([task(12_000), closed()]);
      await expect(owe(35_000, listing(35_000, "first", "real"))).resolves.toMatchObject({ cents: 5_000 });
      expect(resting()).toMatchObject([{ cents: 18_000, closedTask: { restingCents: 18_000, raisedCents: 5_000 } }]);
    });

    it("MUTATION: a notice about the payment's other invoice does not speak for this one", async () => {
      taskFindMany.mockResolvedValue([task(12_000), closed()]);
      noticeFindMany.mockResolvedValue([{ snapshot: { kind: IB_LATE_CASH_UNPROVED_EVENT_KIND, paymentId: "payment-1", invoiceId: "invoice-2", invoiceNumber: "INV-2", invoiceCashCents: 90_000, receiptCents: 12_000, closedTask: { taskIds: ["task-other"], taskCents: 18_000, restingCents: 18_000, raisedCents: 0, listedIds: null }, alertClaimedAt: null, alertSentAt: null } }]);
      await owe(30_000, { cash: { knownCents: 30_000, complete: true, listedIds: null } });
      expect(resting()).toMatchObject([{ cents: 18_000, told: null }]);
    });

    it("MUTATION: a notice about a closed task is not one about what was paid before the cancel", async () => {
      taskFindMany.mockResolvedValue([]);
      noticeFindMany.mockResolvedValue([{ snapshot: { kind: IB_LATE_CASH_UNPROVED_EVENT_KIND, paymentId: "payment-1", invoiceId: "invoice-1", invoiceNumber: "INV-1", invoiceCashCents: 90_000, receiptCents: 12_000, closedTask: { taskIds: ["task-false"], taskCents: 18_000, restingCents: 18_000, raisedCents: 0, listedIds: null }, alertClaimedAt: null, alertSentAt: null } }]);
      await expect(owe(30_000)).resolves.toMatchObject({ cents: 18_000 });
    });
  });

  it("writes no receipt when the receipts hold the cash already, and no debt when the booking keeps no journal", async () => {
    receiptFindMany.mockResolvedValue([receipt(30_000, IB_RECEIPT_KEPT_REASON)]);
    await expect(owe(30_000, { journal: null })).resolves.toMatchObject({ cents: 18_000, receiptId: null });
    expect(receiptCreate).not.toHaveBeenCalled();
    expect(mocks.reconcilePaymentAggregates).not.toHaveBeenCalled();
    expect(mocks.postHandBackObligation).not.toHaveBeenCalled();
    expect(taskCreate).toHaveBeenCalledTimes(1);
  });

  describe("beside a refund only its Xero note records (ALP-1245)", () => {
    const told = () => noticeCreate.mock.calls.map(([{ data }]) => ({ asked: data.amountCents, ...data.snapshot.noteRefund }));
    const earlier = (reason: string, cents: number, receiptCents = 12_000) => ({
      snapshot: { kind: IB_LATE_CASH_UNPROVED_EVENT_KIND, paymentId: "payment-1", invoiceId: "invoice-1", invoiceNumber: "INV-1", invoiceCashCents: 1, receiptCents, noteRefund: { reason, cents, askedCents: 0, raisedCents: 0 }, alertClaimedAt: null, alertSentAt: null },
    });
    const noted = (cents: number, doubt: string | null = null) => mocks.noteOnlyRefunds.mockResolvedValue({ cents, doubt });

    it("MUTATION: counts it as dealt with where the receipt is the stored figure", async () => {
      taskFindMany.mockResolvedValue([task(8_000)]);
      receiptFindMany.mockResolvedValue([receipt(20_000, IB_RECEIPT_KEPT_REASON)]);
      noted(12_000);
      await expect(owe(25_000)).resolves.toMatchObject({ cents: 5_000, alreadyHandledCents: 20_000 });
      expect(noticeCreate).not.toHaveBeenCalled();
    });

    it("MUTATION: a receipt sized from the cash holds it already, so it is not taken off twice", async () => {
      taskFindMany.mockResolvedValue([task(8_000)]);
      receiptFindMany.mockResolvedValue([receipt(20_000)]);
      noted(12_000);
      await expect(owe(25_000)).resolves.toMatchObject({ cents: 5_000, alreadyHandledCents: 20_000 });
      expect(noticeCreate).not.toHaveBeenCalled();
    });

    it.each([
      ["with nothing on record as late: a refund the receipts hold takes nothing", 12_000, 18_000, []],
      ["with nothing on record as late: only what is above the receipts comes off", 20_000, 10_000, [{ asked: 8_000, reason: "above-cash", cents: 8_000, askedCents: 0, raisedCents: 10_000 }]],
      ["with nothing on record as late: a refund above it all owes nothing", 40_000, 0, [{ asked: 18_000, reason: "above-cash", cents: 18_000, askedCents: 0, raisedCents: 0 }]],
    ])("MUTATION: %s", async (_name, noteCents, cents, notices) => {
      taskFindMany.mockResolvedValue([]);
      noted(noteCents);
      const owed = await owe(30_000);
      expect(owed?.cents ?? 0).toBe(cents);
      expect(told()).toEqual(notices);
      if (cents === 0) wroteNothing();
    });

    it("MUTATION: one not proved raises the transfer's own cash at most, and its task, alert and notice agree on the rest", async () => {
      taskFindMany.mockResolvedValue([task(8_000)]);
      receiptFindMany.mockResolvedValue([receipt(20_000, IB_RECEIPT_KEPT_REASON)]);
      noted(0, "voided");
      const owed = await owe(25_000);
      expect(owed).toMatchObject({ cents: 5_000, leftOutCents: 12_000 });
      // The reason is the doubt, so the notice does not say it a second time.
      expect(noticeCreate.mock.calls[0]![0].data.snapshot).not.toHaveProperty("noteRefundDoubt");
      expect(told()).toEqual([{ asked: 12_000, reason: "voided", cents: 12_000, askedCents: 0, raisedCents: 5_000, tasks: { openCents: 8_000, paidCents: 0, closedUnpaidCents: 0 } }]);
      const { reason } = (taskCreate.mock.calls[0]![0] as { data: { reason: string } }).data;
      expect(reason).toContain("this task is for part of it, and an email to finance covers the rest.");
      expect(reason).toMatch(/as "The money never arrived"\.$/);
      expect(laterCashAlert(owed!, CLUB_FORMAT_TEST).errorMessage).toContain("$120.00 of the money on the invoice is not in that task");
    });

    it("MUTATION: one not proved is told of where a receipt sized from the cash would hide it", async () => {
      // $200 came, $80 was credited beside a $120 refund whose note was then voided: the receipt holds all $200.
      taskFindMany.mockResolvedValue([task(8_000)]);
      receiptFindMany.mockResolvedValue([receipt(20_000)]);
      noted(0, "voided");
      await expect(owe(25_000)).resolves.toEqual({ cents: 5_000, invoiceCashCents: 25_000, alreadyHandledCents: 8_000, receiptId: "receipt-later", leftOutCents: 12_000 });
      expect(told()).toMatchObject([{ asked: 12_000, reason: "voided", raisedCents: 5_000 }]);
    });

    it("MUTATION: one not proved says nothing of money received before the cancel, which the club may have kept", async () => {
      // $300 was paid before the cancel and half kept; the later $100 has its task, and the same report comes again.
      taskFindMany.mockResolvedValue([task(10_000, { occurrenceKey: laterCashHandBackOccurrenceKey("payment-1", 40_000, null), reason: "More money." })]);
      receiptFindMany.mockResolvedValue([receipt(30_000), receipt(10_000, IB_LATER_CASH_REASON)]);
      noted(0, "edit-refund");
      await expect(owe(40_000)).resolves.toBeNull();
      expect(told()).toEqual([]);
    });

    it("MUTATION: one not proved that leaves nothing out is still named in the alert", async () => {
      noted(0, "set-aside");
      const owed = await owe(30_000);
      expect(owed).toMatchObject({ cents: 18_000, doubt: "set-aside" });
      expect(told()).toEqual([]);
      expect(laterCashAlert(owed!, CLUB_FORMAT_TEST).errorMessage).toContain("the app has set aside a Xero credit note for a refund on this payment, and Xero may still hold it. The app can't tell whether that refund should come off this money");
    });

    it("MUTATION: one not proved is named beside cash a proved one took", async () => {
      noted(15_000, "voided");
      const owed = await owe(30_000);
      expect(owed).toMatchObject({ doubt: "voided", leftOutCents: 15_000, cents: 3_000 });
      expect(told()).toMatchObject([{ asked: 15_000, reason: "above-cash" }]);
      expect(noticeCreate.mock.calls[0]![0].data.snapshot).toMatchObject({ noteRefundDoubt: "voided" });
      expect(laterCashAlert(owed!, CLUB_FORMAT_TEST).errorMessage).toMatch(/\$150\.00 of the money on the invoice is not in that task.*has been voided/);
    });

    it.each([
      ["$200 dismissed as covered by it: counted once", 20_000, 20_000, [], 5_000],
      ["$200 dismissed, then $80 paid by an approved request beside it", 20_000, 20_000, [8_000], 5_000],
      ["$80 dismissed, the refund taken off it already: both count", 8_000, 20_000, [], 5_000],
      ["$300 refunded beside $200 dismissed: what did go back always counts", 20_000, 20_000, [], 0, 30_000],
      ["$200 dismissed, then all of it paid by an approved request: both went back, so both count", 20_000, 20_000, [20_000], 0],
    ] as Array<[string, number, number, number[], number, number?]>)("MUTATION: an item an officer dismissed and the refund a note records are not one money told twice: %s", async (_name, dismissedCents, receiptCents, appeals, expected, noteCents = 12_000) => {
      taskFindMany.mockResolvedValue([
        task(dismissedCents, { status: "DISMISSED", dismissalOutcome: "RAISED_IN_ERROR" }),
        ...appeals.map((cents) => task(cents, { id: "appeal", status: "COMPLETED", occurrenceKey: refundRequestHandBackOccurrenceKey("request-1"), reason: "Appeal" })),
      ]);
      receiptFindMany.mockResolvedValue([receipt(receiptCents)]);
      noted(noteCents);
      const owed = await owe(25_000);
      expect(owed?.cents ?? 0).toBe(expected);
      // Taken for one money, never proved: whoever is to pay the later transfer is told to check.
      if (dismissedCents === 20_000 && expected > 0) expect(laterCashAlert(owed!, CLUB_FORMAT_TEST).errorMessage).toContain("a refund task on this booking was closed without being paid here, and a Xero credit note on its payment may be for the same money");
      else expect(owed?.doubt).toBeUndefined();
      // The notice about cash resting on the closed task itself is ALP-1136's, and says so on its own.
      expect(told().filter((one) => one.reason)).toMatchObject(expected > 0 ? [] : [{ asked: 5_000, reason: "above-cash" }]);
    });

    it("MUTATION: a notice says an earlier one may have asked about the same money, and only then", async () => {
      taskFindMany.mockResolvedValue([task(3_000)]);
      receiptFindMany.mockResolvedValue([receipt(20_000, IB_RECEIPT_KEPT_REASON)]);
      noted(0, "voided");
      // The first of two notes was told of at $120. The second is voided too, so all $170 is asked about again.
      noticeFindMany.mockResolvedValue([earlier("voided", 12_000)]);
      await owe(21_000);
      expect(told()).toMatchObject([{ asked: 17_000, reason: "voided", mayOverlapEarlier: true }]);
      noticeCreate.mockClear();
      noticeFindMany.mockResolvedValue([]);
      await owe(21_000);
      expect(told()[0]).not.toHaveProperty("mayOverlapEarlier");
      // Cash a proved refund took is asked about only as it grows, so no part of it was asked about before.
      noticeCreate.mockClear();
      taskFindMany.mockResolvedValue([]);
      receiptFindMany.mockResolvedValue([receipt(12_000)]);
      noted(40_000);
      noticeFindMany.mockResolvedValue([earlier("above-cash", 5_000)]);
      await owe(30_000);
      expect(told()[0]).not.toHaveProperty("mayOverlapEarlier");
    });

    it("MUTATION: one not proved is told once for its reason and amount, and again for another", async () => {
      taskFindMany.mockResolvedValue([task(8_000)]);
      receiptFindMany.mockResolvedValue([receipt(20_000, IB_RECEIPT_KEPT_REASON)]);
      noted(0, "voided");
      noticeFindMany.mockResolvedValue([earlier("voided", 12_000, 25_000)]);
      await owe(25_000);
      expect(told()).toEqual([]);
      // A lower total read after it is an older one, delivered late, though it leaves out another figure.
      noticeFindMany.mockResolvedValue([{ snapshot: { ...earlier("voided", 11_000).snapshot, invoiceCashCents: 25_100 } }]);
      await owe(25_000);
      expect(told()).toEqual([]);
      noticeFindMany.mockResolvedValue([earlier("retired", 12_000), earlier("voided", 4_000)]);
      await owe(25_000);
      expect(told()).toMatchObject([{ asked: 12_000, reason: "voided" }]);
    });

    it("MUTATION: cash a proved refund took is asked about as it grows, from the same receipts only", async () => {
      taskFindMany.mockResolvedValue([]);
      noted(40_000);
      noticeFindMany.mockResolvedValue([earlier("above-cash", 5_000)]);
      await owe(30_000);
      expect(told()).toMatchObject([{ asked: 13_000, cents: 18_000, askedCents: 5_000 }]);
      noticeCreate.mockClear();
      noticeFindMany.mockResolvedValue([earlier("above-cash", 18_000)]);
      await owe(30_000);
      expect(told()).toEqual([]);
      // The earlier cash is in a receipt now, so this is other money.
      noticeFindMany.mockResolvedValue([earlier("above-cash", 18_000, 1_000)]);
      await owe(30_000);
      expect(told()).toMatchObject([{ asked: 18_000 }]);
    });

    it("MUTATION: a 170 dollar item already on a refund list is not re-sized, and the next transfer raises only what is left of it all", async () => {
      taskFindMany.mockResolvedValue([task(8_000), task(17_000, { id: "task-2", occurrenceKey: laterCashHandBackOccurrenceKey("payment-1", 25_000, null), reason: "More money." })]);
      receiptFindMany.mockResolvedValue([receipt(20_000, IB_RECEIPT_KEPT_REASON), receipt(5_000, IB_LATER_CASH_REASON)]);
      noted(12_000);
      // The same report again, then $30 more: $370 is out already.
      await expect(owe(25_000)).resolves.toBeNull();
      expect(told()).toEqual([]);
      await expect(owe(28_000)).resolves.toBeNull();
      wroteNothing();
      expect(told()).toMatchObject([{ asked: 3_000, reason: "above-cash" }]);
      await expect(owe(40_000)).resolves.toMatchObject({ cents: 3_000 });
    });

    it("MUTATION: where the receipts prove nothing, the notice gives the refund the app does know of", async () => {
      taskFindMany.mockResolvedValue([]);
      receiptFindMany.mockResolvedValue([receipt(20_000, IB_RECEIPT_KEPT_REASON)]);
      noted(30_000);
      await expect(owe(25_000)).resolves.toBeNull();
      expect(noticeCreate.mock.calls[0]![0].data).toMatchObject({ amountCents: 5_000, snapshot: { refundedByNoteCents: 30_000 } });
    });

    it("MUTATION: a doubt known where the receipts answer is carried into the alert, not dropped", async () => {
      // $200 came beside a $200 note, so nothing was owed; the note was then voided.
      taskFindMany.mockResolvedValue([]);
      receiptFindMany.mockResolvedValue([receipt(20_000)]);
      noted(0, "voided");
      const owed = await owe(25_000);
      expect(owed).toMatchObject({ cents: 5_000, alreadyHandledCents: 20_000, doubt: "voided" });
      expect(laterCashAlert(owed!, CLUB_FORMAT_TEST).errorMessage).toContain("the app counts $200.00 of it as dealt with before, but can't prove all of that");
      expect(told()).toEqual([]);
    });

    it("MUTATION: a notice names the refund tasks beside the note, by what became of them, but not one that never arrived", async () => {
      taskFindMany.mockResolvedValue([
        task(8_000),
        task(5_000, { id: "task-2", status: "COMPLETED" }),
        task(3_000, { id: "task-3", status: "DISMISSED", dismissalOutcome: "RAISED_IN_ERROR" }),
        task(1_000, { id: "task-4", status: "DISMISSED", dismissalOutcome: "RAISED_IN_ERROR", neverArrivedReceiptCents: 1_000 }),
        // Not the cancellation's own: none of their money is in the sum.
        task(9_000, { id: "task-5", occurrenceKey: editRefundHandBackOccurrenceKey("edit-1") }),
        task(7_000, { id: "task-6", status: "COMPLETED", partPaymentReviewPaymentId: "payment-1" }),
      ]);
      receiptFindMany.mockResolvedValue([receipt(20_000)]);
      noted(12_000);
      await expect(owe(23_000)).resolves.toBeNull();
      expect(told().filter((one) => one.reason)).toMatchObject([{ reason: "above-cash", tasks: { openCents: 8_000, paidCents: 5_000, closedUnpaidCents: 3_000 } }]);
    });

    it("MUTATION: such a notice does not mark the payment as one whose receipts prove nothing (`INV-PAY-184`)", async () => {
      taskFindMany.mockResolvedValue([]);
      noticeFindMany.mockResolvedValue([earlier("above-cash", 5_000)]);
      await expect(owe(30_000)).resolves.toMatchObject({ cents: 18_000 });
    });
  });

  it("tells the officers the extra, the invoice's cash and what was dealt with before", () => {
    const alert = laterCashAlert({ cents: 18_000, invoiceCashCents: 30_000, alreadyHandledCents: 12_000, receiptId: null }, CLUB_FORMAT_TEST);
    expect(alert.amountCents).toBe(18_000);
    // It may be an invoice changed in Xero, not a new transfer, so it says what the invoice holds and not what arrived.
    expect(alert.errorMessage).toMatch(/^The invoice of a cancelled booking holds \$180\.00 of Internet Banking cash that has not been dealt with \(/);
    for (const text of ["$180.00", "$300.00", "$120.00", "manual refund task has been raised"]) expect(alert.errorMessage).toContain(text);
  });
});

describe("an organisation's late cash that Xero did not give in full (ALP-1136)", () => {
  const taskCreate = vi.fn();
  const tx = { manualRefundTask: { findFirst: vi.fn(), create: taskCreate } } as never;
  const raise = async (arm: "alreadyCancelled" | "noBedsLeft", mint: { cashUnverified: boolean; cashUnread: boolean }, complete = false, newReceiptIds = ["receipt-1"]) => {
    taskCreate.mockReset().mockResolvedValue({ id: "task-1" });
    await handBackOrganisationLateCash(tx, {
      arm, owed: true, due: { cents: 30_000, noteRefund: null, doubt: null }, journal: null, review: { routed: false }, mint: { ...mint, aggregateCapped: false },
      payment: { id: "payment-1", bookingId: "clxbooking0000000000000001", xeroRefundCreditNoteId: null, booking: { organisationId: "organisation-1" } },
      delivery: { invoiceId: "invoice-1", cash: { knownCents: 30_000, complete, listedIds: ["xero-1"] }, newReceiptIds },
    });
    return (taskCreate.mock.calls[0]![0] as { data: { reason: string; lateCashXeroPaymentIds: string[]; lateCashReceiptId: string | null } }).data;
  };

  it.each([
    ["alreadyCancelled", { cashUnverified: true, cashUnread: false }],
    ["alreadyCancelled", { cashUnverified: false, cashUnread: true }],
    ["noBedsLeft", { cashUnverified: true, cashUnread: false }],
    ["noBedsLeft", { cashUnverified: false, cashUnread: true }],
  ] as const)("MUTATION: %s with %o says what to do if nothing arrived, whole, within a task's length", async (arm, mint) => {
    const { reason } = await raise(arm, mint);
    expect(reason).toMatch(/ Check the bank statement first\. If nothing arrived, dismiss this as "The money never arrived"\. If another amount did, dismiss it as "Raised in error", return that and raise its Xero credit note by hand\.$/);
    expect(reason.length).toBeLessThanOrEqual(MANUAL_REFUND_TASK_REASON_MAX);
  });

  it.each([
    ["alreadyCancelled", { cashUnverified: true, cashUnread: false }],
    ["alreadyCancelled", { cashUnverified: false, cashUnread: true }],
    ["noBedsLeft", { cashUnverified: true, cashUnread: false }],
    ["noBedsLeft", { cashUnverified: false, cashUnread: true }],
  ] as const)("MUTATION: %s with %o and several receipts sends the officer to the treasurer, never to a close that is refused", async (arm, mint) => {
    const { reason } = await raise(arm, mint, false, ["receipt-1", "receipt-2"]);
    expect(reason).toMatch(/ If nothing arrived, choose "Not now" and ask the treasurer\. If another amount did, dismiss it as "Raised in error", return that and raise its Xero credit note by hand\.$/);
    expect(reason).not.toContain("The money never arrived");
    expect(reason.length).toBeLessThanOrEqual(MANUAL_REFUND_TASK_REASON_MAX);
  });

  it("MUTATION: the officers' email about it says the same as the task", async () => {
    const said = (severalReceipts: boolean) => organisationHandBackAlert("alreadyCancelled", { outcome: "task", cents: 30_000, noteRefund: null, doubt: null, figure: "assumed", severalReceipts, aggregateCapped: false, clearingNoteAlreadyIssued: false }, 30_000, CLUB_FORMAT_TEST)!.errorMessage;
    expect(said(false)).toContain('dismiss this as "The money never arrived"');
    expect(said(true)).toContain('choose "Not now" and ask the treasurer');
    expect(said(true)).not.toContain("The money never arrived");
  });

  it("MUTATION: records the payments only from a full reading, and the receipt from any", async () => {
    await expect(raise("alreadyCancelled", { cashUnverified: false, cashUnread: true })).resolves.toMatchObject({ lateCashXeroPaymentIds: [], lateCashReceiptId: "receipt-1" });
    await expect(raise("alreadyCancelled", { cashUnverified: false, cashUnread: false }, true)).resolves.toMatchObject({ lateCashXeroPaymentIds: ["xero-1"], lateCashReceiptId: "receipt-1" });
  });

  it("MUTATION: records neither when the delivery captured several receipts, so a close as never arrived is refused, not half done", async () => {
    await expect(raise("alreadyCancelled", { cashUnverified: false, cashUnread: false }, true, ["receipt-1", "receipt-2"])).resolves.toMatchObject({ lateCashXeroPaymentIds: [], lateCashReceiptId: null });
  });
});

describe("the late cents a cancelled booking is credited or owed (ALP-1117)", () => {
  const due = (cashUnread: boolean, countedCents: number, listedCents: number[], noteOnlyCents = 0, doubt: string | null = null, invoiceCashCents = 30_000) => {
    mocks.refundedCentsNoRowShows.mockResolvedValue(countedCents);
    mocks.noteOnlyRefunds.mockResolvedValue({ cents: noteOnlyCents, doubt });
    return lateCashCents({} as never, "payment-1", { mintableCents: 30_000, cashUnread }, listedCents.map((appliedCents, index) => ({ id: `note-${index}`, appliedCents })), invoiceCashCents);
  };
  const sized = async (...args: Parameters<typeof due>) => (await due(...args)).cents;

  it.each([
    ["a readable amount, less the refund", false, 0, 12_000, 18_000],
    ["a readable amount, whatever else was corrected", false, 5_000, 12_000, 18_000],
    ["a refund above it leaves nothing, never less", false, 0, 40_000, 0],
    ["no amount to read, the stored total counting the refund already: taken off once", true, 12_000, 12_000, 18_000],
    ["no amount to read, the stored total not counting it yet", true, 0, 12_000, 18_000],
    ["no amount to read, a correction counted and the refund not yet: both come off", true, 10_000, 12_000, 8_000, [10_000]],
    ["no amount to read, both counted: taken off once", true, 22_000, 12_000, 8_000, [10_000]],
  ] as Array<[string, boolean, number, number, number, number[]?]>)("MUTATION: takes off a refund only its Xero note records (ALP-1245): %s", async (_name, unread, counted, noteOnly, expected, listed = []) => {
    await expect(due(unread, counted, listed, noteOnly)).resolves.toEqual({ cents: expected, noteRefund: { cashCents: unread ? null : 30_000, uncountedCents: 0, refundCents: noteOnly }, doubt: null });
  });

  it("MUTATION: a refund nobody can prove leaves a readable amount as it is (ALP-1245)", async () => {
    await expect(due(false, 12_000, [], 0, "hold-released")).resolves.toEqual({ cents: 30_000, noteRefund: null, doubt: "hold-released" });
  });

  it("MUTATION: cash on the invoice beyond what was counted for the payment is named, not hidden in the sum (ALP-1245)", async () => {
    const capped = await due(false, 0, [], 12_000, null, 35_000);
    expect(capped.noteRefund).toEqual({ cashCents: 30_000, uncountedCents: 5_000, refundCents: 12_000 });
    expect(noteRefundSentence(capped, CLUB_FORMAT_TEST)).toContain("Xero shows $350.00 received on this invoice, and $300.00 of it was counted for this payment. Less the $120.00 already refunded on this payment, which the app knows only from its Xero credit notes, $180.00 is left to give back. The other $50.00 is not in that sum: check what it is for.");
  });

  it("MUTATION: the first alert says which refund nobody can prove, and nothing where all are proved (ALP-1245)", async () => {
    expect(noteRefundSentence(await due(false, 0, [], 0, "retired"), CLUB_FORMAT_TEST)).toBe(" Check the payment's credit notes in Xero before you return anything: a Xero credit note for a refund on this payment was retired here as not found in Xero. The app can't tell whether that refund should come off this money, so the amount here may be too high or too low.");
    expect(noteRefundSentence(await due(false, 0, []), CLUB_FORMAT_TEST)).toBe("");
  });

  it("MUTATION: an organisation's alert gives the cash, the refund and what is left, never that the cash came to nothing (ALP-1245)", () => {
    const said = (cents: number, cashCents: number | null, refundCents: number) => organisationHandBackAlert("alreadyCancelled", {
      outcome: cents > 0 ? "task" : "nothing", cents, noteRefund: { cashCents, uncountedCents: 0, refundCents }, doubt: null, figure: cashCents === null ? "assumed" : "read", severalReceipts: false, aggregateCapped: false, clearingNoteAlreadyIssued: false,
    }, 20_000, CLUB_FORMAT_TEST)!;
    // What is left to give back is never called what arrived.
    expect(said(8_000, 20_000, 12_000).errorMessage).toContain("$80.00 of Internet Banking cash is owed back for an already-cancelled booking that belongs to an ORGANISATION.");
    expect(said(8_000, 20_000, 12_000).errorMessage).not.toContain("$80.00 arrived");
    expect(said(8_000, 20_000, 12_000)).toMatchObject({ amountCents: 8_000, errorMessage: expect.stringContaining("Xero shows $200.00 received. Less the $120.00 already refunded on this payment, which the app knows only from its Xero credit notes, $80.00 is left to give back.") });
    const nothing = said(0, 15_000, 30_000);
    expect(nothing.amountCents).toBe(15_000);
    expect(nothing.errorMessage).toContain("No refund task was raised. Xero shows $150.00 received. Less the $300.00 already refunded on this payment, which the app knows only from its Xero credit notes, nothing is left to give back.");
    expect(nothing.errorMessage).not.toContain("come to zero");
    expect(said(0, null, 30_000).errorMessage).toContain("Xero did not say how much arrived, so the payment's own amount was used, less any invoice corrections and the $300.00 already refunded");
  });

  it("is Xero's figure when it gave one, whatever was corrected", async () => {
    await expect(sized(false, 10_000, [10_000])).resolves.toBe(30_000);
  });

  it.each([
    ["the stored total's reading", 10_000, [], 20_000],
    ["the invoice's list", 0, [4_000, 6_000], 20_000],
    ["the larger of the two, never both", 10_000, [10_000], 20_000],
    ["everything, never below zero", 0, [40_000], 0],
  ])("MUTATION: with no amount to read, takes the corrections off: %s", async (_name, counted, listed, expected) => {
    await expect(sized(true, counted, listed)).resolves.toBe(expected);
  });
});

it("MUTATION: another booking on the invoice has its own late credit and the refund only its note records left out of this one's share (ALP-1245)", async () => {
  mocks.creditedCents.mockResolvedValue(8_000);
  mocks.noteOnlyRefunds.mockReset().mockResolvedValue({ cents: 12_000, doubt: null });
  const payments = [{ id: "payment-1", bookingId: "booking-1" }, { id: "payment-2", bookingId: "booking-2" }];
  await expect(cashOfOtherBookings({} as never, payments, "booking-1")).resolves.toBe(20_000);
  expect(mocks.creditedCents).toHaveBeenLastCalledWith({}, ["booking-2"]);
  expect(mocks.noteOnlyRefunds).toHaveBeenCalledExactlyOnceWith({}, "payment-2");
});

it("compares a review's noted cash by its date and its cents (ALP-1117)", () => {
  const at = new Date("2026-07-01T00:00:00.000Z");
  expect(lateCashNoted(null)).toBe(lateCashNoted({ partPaymentReviewXeroPaidAt: null, partPaymentReviewXeroPaidCents: null }));
  expect(lateCashNoted({ partPaymentReviewXeroPaidAt: at, partPaymentReviewXeroPaidCents: 12_000 })).not.toBe(lateCashNoted({ partPaymentReviewXeroPaidAt: at, partPaymentReviewXeroPaidCents: 30_000 }));
  expect(lateCashNoted({ partPaymentReviewXeroPaidAt: at, partPaymentReviewXeroPaidCents: 0 })).not.toBe(lateCashNoted(null));
});
