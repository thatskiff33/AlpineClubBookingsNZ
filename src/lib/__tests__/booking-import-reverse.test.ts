/**
 * Reversing a paid-booking import batch (#5005 child B; `INV-PAY-164`), run
 * through the real `reverse.ts` with the database doubled at the Prisma
 * boundary and the two writers it reuses (`reverseManualBookingPayment`,
 * `cancelBooking`) doubled at theirs. The doubles keep a small in-memory state
 * per booking, so the "untouched" check, the status-guarded row claim and the
 * resumable second step read what the steps before them left.
 * `booking-import.realdb.test.ts` proves the same flows on real PostgreSQL.
 */
import { BookingImportBatchStatus, BookingImportRowStatus, BookingStatus } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

type BookingState = {
  status: BookingStatus;
  checkIn: Date;
  finalPriceCents: number;
  payment: {
    id: string;
    amountCents: number;
    refundedAmountCents: number;
    manuallyMarkedPaidAt: Date | null;
    stripePaymentIntentId: string | null;
    xeroInvoiceId: string | null;
  } | null;
  modifications: number;
  tasks: number;
  refunds: number;
  cardTransactions: number;
  xeroOperations: number;
};

const h = vi.hoisted(() => {
  const bookings = new Map<string, BookingState>();
  const rowStatus = new Map<string, string>();
  const order: string[] = [];
  const db = {
    $executeRaw: vi.fn(async () => (order.push("lock(1)"), 1)),
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(db)),
    booking: { findUnique: vi.fn(async ({ where }: { where: { id: string } }) => bookings.get(where.id) ?? null) },
    bookingModification: { count: vi.fn(async ({ where }: { where: { bookingId: string } }) => bookings.get(where.bookingId)?.modifications ?? 0) },
    manualRefundTask: { count: vi.fn(async ({ where }: { where: { bookingId: string } }) => bookings.get(where.bookingId)?.tasks ?? 0) },
    paymentRefund: { count: vi.fn(async ({ where }: { where: { paymentId: string } }) => [...bookings.values()].find((b) => b.payment?.id === where.paymentId)?.refunds ?? 0) },
    paymentTransaction: { count: vi.fn(async ({ where }: { where: { paymentId: string } }) => [...bookings.values()].find((b) => b.payment?.id === where.paymentId)?.cardTransactions ?? 0) },
    xeroSyncOperation: { count: vi.fn(async ({ where }: { where: { localId: { in: string[] } } }) => bookings.get(where.localId.in[0]!)?.xeroOperations ?? 0) },
    bookingImportBatch: { findUnique: vi.fn(), updateMany: vi.fn() },
    bookingImportRow: {
      findMany: vi.fn(),
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => (rowStatus.has(where.id) ? { status: rowStatus.get(where.id) } : null)),
      updateMany: vi.fn(async ({ where, data }: { where: { id: string; status: string }; data: { status: string } }) => {
        order.push("claim row");
        if (rowStatus.get(where.id) !== where.status) return { count: 0 };
        rowStatus.set(where.id, data.status);
        return { count: 1 };
      }),
    },
  };
  return { bookings, rowStatus, order, db };
});

vi.mock("@/lib/prisma", () => ({ prisma: h.db }));
vi.mock("@/lib/capacity", () => ({ acquireLodgeCapacityLock: vi.fn(async () => { h.order.push("lodge key"); }) }));
vi.mock("@/lib/payment-reconciliation", () => ({ reverseManualBookingPayment: vi.fn() }));
vi.mock("@/lib/booking-cancel", () => ({ cancelBooking: vi.fn() }));
vi.mock("@/lib/audit", () => ({ logAudit: vi.fn() }));
vi.mock("@/lib/logger", () => ({ default: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

import { logAudit } from "@/lib/audit";
import { cancelBooking } from "@/lib/booking-cancel";
import { importedBookingTouches, planBookingImportReversal, reverseBookingImport } from "@/lib/booking-import/reverse";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { ManualBookingPaymentError } from "@/lib/manual-booking-payment-error";
import { reverseManualBookingPayment } from "@/lib/payment-reconciliation";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const TODAY = new Date("2026-07-01T00:00:00.000Z");
const IMPORTED_AT = new Date("2026-06-01T00:00:00.000Z");

function paidBooking(id: string, amountCents = 60_000, overrides: Partial<BookingState> = {}): BookingState {
  const state: BookingState = {
    status: BookingStatus.PAID,
    checkIn: new Date("2026-08-01T00:00:00.000Z"),
    finalPriceCents: amountCents,
    payment: {
      id: `pay-${id}`,
      amountCents,
      refundedAmountCents: 0,
      manuallyMarkedPaidAt: amountCents > 0 ? IMPORTED_AT : null,
      stripePaymentIntentId: null,
      xeroInvoiceId: null,
    },
    modifications: 0, tasks: 0, refunds: 0, cardTransactions: 0, xeroOperations: 0,
    ...overrides,
  };
  h.bookings.set(id, state);
  return state;
}

const row = (n: number, bookingId: string, status: string = BookingImportRowStatus.IMPORTED, amountCents = 60_000) => {
  h.rowStatus.set(`row-${n}`, status);
  return { id: `row-${n}`, bookingRef: `REF-${n}`, firstLineNumber: n * 2, status, bookingId, amountCents };
};

const input = (extra: { maxBookings?: number; afterLineNumber?: number } = {}) => ({
  batchId: "batch-1", officerMemberId: "officer-1", today: TODAY, format: CLUB_FORMAT_TEST, ipAddress: "127.0.0.1", ...extra,
});

/** What `reverseManualBookingPayment` leaves when it succeeds: the hook ran under its locks, then the payment came back. */
function reversalSucceeds() {
  vi.mocked(reverseManualBookingPayment).mockImplementation(async ({ bookingId, beforeReverse }) => {
    h.order.push("reverse payment");
    const state = h.bookings.get(bookingId)!;
    await beforeReverse!(h.db as never, { id: bookingId, paymentId: state.payment!.id });
    state.status = BookingStatus.PAYMENT_PENDING;
    state.payment!.manuallyMarkedPaidAt = null;
    return {} as never;
  });
}

function cancelSucceeds() {
  vi.mocked(cancelBooking).mockImplementation(async (bookingId) => {
    h.order.push("cancel");
    h.bookings.get(bookingId)!.status = BookingStatus.CANCELLED;
    return { status: 200 } as never;
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  h.bookings.clear();
  h.rowStatus.clear();
  h.order.length = 0;
  h.db.bookingImportBatch.findUnique.mockResolvedValue({ id: "batch-1", lodgeId: "lodge-1", status: BookingImportBatchStatus.COMPLETED });
  h.db.bookingImportBatch.updateMany.mockResolvedValue({ count: 1 });
  reversalSucceeds();
  cancelSucceeds();
});

describe("importedBookingTouches", () => {
  const touches = (bookingId: string, stage: "imported" | "reversed", importedAmountCents = 60_000) =>
    importedBookingTouches(h.db as never, { bookingId, importedAmountCents, today: TODAY, stage });

  it("finds nothing on a booking as the import left it, paid or free", async () => {
    paidBooking("b1");
    paidBooking("free", 0);
    expect(await touches("b1", "imported")).toEqual([]);
    expect(await touches("free", "imported", 0)).toEqual([]);
    // After step 1 a free stay is still PAID on its $0 payment.
    expect(await touches("free", "reversed", 0)).toEqual([]);
  });

  it("at stage reversed expects exactly what step 1 left a paid stay", async () => {
    paidBooking("b1", 60_000, { status: BookingStatus.PAYMENT_PENDING });
    h.bookings.get("b1")!.payment!.manuallyMarkedPaidAt = null;
    expect(await touches("b1", "reversed")).toEqual([]);
    h.bookings.get("b1")!.status = BookingStatus.PAID;
    expect(await touches("b1", "reversed")).toEqual(["It has been paid again"]);
  });

  it("names a booking that no longer exists or has lost its payment", async () => {
    expect(await touches("gone", "imported")).toEqual(["The booking no longer exists"]);
    paidBooking("b1", 60_000, { payment: null });
    expect(await touches("b1", "imported")).toEqual(["Its payment record is missing"]);
  });

  it("names every way a booking was touched", async () => {
    paidBooking("b1", 60_000, {
      status: BookingStatus.CANCELLED,
      checkIn: TODAY,
      finalPriceCents: 50_000,
      modifications: 1, tasks: 1, refunds: 1, cardTransactions: 1, xeroOperations: 1,
    });
    h.bookings.get("b1")!.payment = {
      id: "pay-b1", amountCents: 50_000, refundedAmountCents: 100, manuallyMarkedPaidAt: IMPORTED_AT, stripePaymentIntentId: "pi_1", xeroInvoiceId: "inv-1",
    };
    expect(await touches("b1", "imported")).toEqual([
      "It has been cancelled",
      "The stay has started",
      "It has been edited since the import",
      "It has a refund task",
      "Money has been refunded on it",
      "A card payment has been started or taken on it",
      "It has been linked to Xero",
      "Its recorded payment has changed since the import",
    ]);
  });

  it("names a refund seen only in the payment's refunded total, or only in a refund row", async () => {
    // Either half alone is a touch: the total can move with no row behind it and a row can sit beside an unmoved total.
    paidBooking("total-only").payment!.refundedAmountCents = 100;
    expect(await touches("total-only", "imported")).toEqual(["Money has been refunded on it"]);
    paidBooking("row-only", 60_000, { refunds: 1 });
    expect(await touches("row-only", "imported")).toEqual(["Money has been refunded on it"]);
  });

  it("names an unpaid booking at stage imported, and an edit seen only in the price", async () => {
    paidBooking("b1", 60_000, { status: BookingStatus.PAYMENT_PENDING, finalPriceCents: 61_000 });
    expect(await touches("b1", "imported")).toEqual(["It is no longer marked paid", "It has been edited since the import"]);
  });

  it("names a payment no longer marked manual, or newly marked manual, against the stage", async () => {
    paidBooking("b1");
    h.bookings.get("b1")!.payment!.manuallyMarkedPaidAt = null;
    expect(await touches("b1", "imported")).toEqual(["Its recorded payment has changed since the import"]);
    paidBooking("b2", 60_000, { status: BookingStatus.PAYMENT_PENDING });
    expect(await touches("b2", "reversed")).toEqual(["Its recorded payment has changed since the import"]);
  });
});

describe("planBookingImportReversal", () => {
  it("is null when there is no batch", async () => {
    h.db.bookingImportBatch.findUnique.mockResolvedValueOnce(null);
    expect(await planBookingImportReversal(h.db as never, { batchId: "nope", today: TODAY })).toBeNull();
  });

  it("sorts every row into untouched, touched, reversed or not imported, with totals and reasons", async () => {
    paidBooking("b1");
    paidBooking("b2", 40_000, { tasks: 1 });
    const stored = (n: number, status: string, bookingId: string | null, bookingStatus: BookingStatus | null, extra: object = {}) => ({
      bookingRef: `REF-${n}`, firstLineNumber: n, status, bookingId, refusalReason: null,
      amountCents: n * 1000, guestCount: n, guestNightCount: n * 2,
      booking: bookingStatus ? { status: bookingStatus } : null, ...extra,
    });
    h.db.bookingImportRow.findMany.mockResolvedValueOnce([
      { ...stored(1, BookingImportRowStatus.IMPORTED, "b1", BookingStatus.PAID), amountCents: 60_000 },
      { ...stored(2, BookingImportRowStatus.IMPORTED, "b2", BookingStatus.PAID), amountCents: 40_000 },
      stored(3, BookingImportRowStatus.REVERSED, "b3", BookingStatus.PAYMENT_PENDING),
      stored(4, BookingImportRowStatus.REVERSED, "b4", BookingStatus.CANCELLED),
      stored(5, BookingImportRowStatus.REFUSED, null, null, { refusalReason: "Member not matched\nOver capacity" }),
    ]);
    const plan = await planBookingImportReversal(h.db as never, { batchId: "batch-1", today: TODAY });
    expect(plan).toMatchObject({ batchId: "batch-1", lodgeId: "lodge-1", status: BookingImportBatchStatus.COMPLETED });
    expect(plan!.rows.map((r) => [r.bookingRef, r.state, r.cancelPending])).toEqual([
      ["REF-1", "UNTOUCHED", false],
      ["REF-2", "TOUCHED", false],
      ["REF-3", "REVERSED", true],
      ["REF-4", "REVERSED", false],
      ["REF-5", "NOT_IMPORTED", false],
    ]);
    expect(plan!.rows[1]!.reasons).toEqual(["It has a refund task"]);
    expect(plan!.rows[4]!.refusals).toEqual(["Member not matched", "Over capacity"]);
    expect(plan!.totals).toEqual({
      UNTOUCHED: { bookings: 1, guests: 1, guestNights: 2, amountCents: 60_000 },
      TOUCHED: { bookings: 1, guests: 2, guestNights: 4, amountCents: 40_000 },
      REVERSED: { bookings: 2, guests: 7, guestNights: 14, amountCents: 7000 },
      NOT_IMPORTED: { bookings: 1, guests: 5, guestNights: 10, amountCents: 5000 },
    });
  });
});

describe("reverseBookingImport", () => {
  it("reports a missing batch and refuses one still being imported", async () => {
    h.db.bookingImportBatch.findUnique.mockResolvedValueOnce(null);
    expect(await reverseBookingImport(input())).toEqual({ outcome: "not_found" });
    h.db.bookingImportBatch.findUnique.mockResolvedValueOnce({ id: "batch-1", lodgeId: "lodge-1", status: BookingImportBatchStatus.OPEN });
    expect(await reverseBookingImport(input())).toEqual({ outcome: "not_completed" });
    expect(h.db.bookingImportBatch.updateMany).not.toHaveBeenCalled();
  });

  it("takes a paid booking's payment back with the row claimed under its locks, then cancels it with no email or refund", async () => {
    paidBooking("b1");
    h.db.bookingImportRow.findMany.mockResolvedValueOnce([row(1, "b1")]);
    const result = await reverseBookingImport(input());
    expect(result).toEqual({ outcome: "reversed", batchId: "batch-1", rows: [{ bookingRef: "REF-1", outcome: "REVERSED", bookingId: "b1" }], remaining: 0, nextAfterLineNumber: 2 });
    expect(h.order).toEqual(["reverse payment", "claim row", "cancel"]);
    expect(h.rowStatus.get("row-1")).toBe(BookingImportRowStatus.REVERSED);
    expect(vi.mocked(reverseManualBookingPayment).mock.calls[0]![0]).toMatchObject({
      bookingId: "b1", actingAdminMemberId: "officer-1", note: "Import batch batch-1 reversed (Booking Ref REF-1)",
    });
    expect(vi.mocked(cancelBooking)).toHaveBeenCalledWith("b1", "officer-1", "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "card", {
      hasBookingsEditAccess: true, notifyMember: false, refuseRefund: true,
    });
    expect(h.db.bookingImportBatch.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "batch-1", status: BookingImportBatchStatus.COMPLETED },
      data: expect.objectContaining({ status: BookingImportBatchStatus.REVERSED, reversedByMemberId: "officer-1" }),
    }));
    expect(vi.mocked(logAudit)).toHaveBeenCalledWith(expect.objectContaining({
      action: "booking_import.reversed", entityId: "batch-1", metadata: { lodgeId: "lodge-1", firstRun: true, reversed: 1, kept: 0, cancelPending: 0 },
    }));
  });

  it("claims a free stay's row under lock(1) and the lodge key, with no payment to take back", async () => {
    paidBooking("free", 0);
    h.db.bookingImportRow.findMany.mockResolvedValueOnce([row(1, "free", BookingImportRowStatus.IMPORTED, 0)]);
    const result = await reverseBookingImport(input());
    expect(result).toMatchObject({ rows: [{ outcome: "REVERSED", bookingId: "free" }] });
    expect(reverseManualBookingPayment).not.toHaveBeenCalled();
    expect(h.order).toEqual(["lock(1)", "lodge key", "claim row", "cancel"]);
    expect(h.db.$transaction).toHaveBeenCalledWith(expect.any(Function), LOCK1_HOLDER_TRANSACTION_BUDGET);
  });

  it("keeps a touched booking without waiting for the locks, and carries on to the next", async () => {
    paidBooking("b1", 60_000, { modifications: 2 });
    paidBooking("b2");
    h.db.bookingImportRow.findMany.mockResolvedValueOnce([row(1, "b1"), row(2, "b2")]);
    const result = await reverseBookingImport(input());
    expect(result).toMatchObject({ rows: [
      { bookingRef: "REF-1", outcome: "KEPT", reasons: ["It has been edited since the import"] },
      { bookingRef: "REF-2", outcome: "REVERSED" },
    ] });
    expect(vi.mocked(reverseManualBookingPayment)).toHaveBeenCalledTimes(1);
    expect(h.rowStatus.get("row-1")).toBe(BookingImportRowStatus.IMPORTED);
    expect(vi.mocked(logAudit).mock.calls[0]![0]).toMatchObject({ metadata: { reversed: 1, kept: 1, cancelPending: 0 } });
  });

  it("keeps a booking touched between the cheap read and the locks, rolling the reversal back", async () => {
    paidBooking("b1");
    h.db.bookingImportRow.findMany.mockResolvedValueOnce([row(1, "b1")]);
    vi.mocked(reverseManualBookingPayment).mockImplementationOnce(async ({ bookingId, beforeReverse }) => {
      h.bookings.get(bookingId)!.tasks = 1;
      await beforeReverse!(h.db as never, { id: bookingId, paymentId: "pay-b1" });
      throw new Error("unreachable");
    });
    const result = await reverseBookingImport(input());
    expect(result).toMatchObject({ rows: [{ outcome: "KEPT", reasons: ["It has a refund task"] }] });
    expect(cancelBooking).not.toHaveBeenCalled();
  });

  it("keeps a booking the payment reversal itself refuses, with its reason", async () => {
    paidBooking("b1");
    h.db.bookingImportRow.findMany.mockResolvedValueOnce([row(1, "b1")]);
    vi.mocked(reverseManualBookingPayment).mockRejectedValueOnce(new ManualBookingPaymentError("This payment is linked to Xero.", 409));
    expect(await reverseBookingImport(input())).toMatchObject({ rows: [{ outcome: "KEPT", reasons: ["This payment is linked to Xero."] }] });
  });

  it("finishes the cancel when a concurrent reversal claimed the row first", async () => {
    paidBooking("b1");
    h.db.bookingImportRow.findMany.mockResolvedValueOnce([row(1, "b1")]);
    vi.mocked(reverseManualBookingPayment).mockImplementationOnce(async ({ bookingId, beforeReverse }) => {
      // The other run's claim and payment reversal committed first.
      h.rowStatus.set("row-1", BookingImportRowStatus.REVERSED);
      const state = h.bookings.get(bookingId)!;
      state.status = BookingStatus.PAYMENT_PENDING;
      state.payment!.manuallyMarkedPaidAt = null;
      // Under the locks this run sees the booking unpaid and keeps it, then finds the row already REVERSED.
      await beforeReverse!(h.db as never, { id: bookingId, paymentId: "pay-b1" });
      return {} as never;
    });
    const result = await reverseBookingImport(input());
    expect(result).toMatchObject({ rows: [{ outcome: "REVERSED", bookingId: "b1" }] });
    expect(cancelBooking).toHaveBeenCalledTimes(1);
  });

  it("reports an unexpected failure on its row and never stops the rows after it", async () => {
    paidBooking("b1");
    paidBooking("b2");
    h.db.bookingImportRow.findMany.mockResolvedValueOnce([row(1, "b1"), row(2, "b2")]);
    vi.mocked(reverseManualBookingPayment).mockRejectedValueOnce(new Error("connection reset"));
    const result = await reverseBookingImport(input());
    expect(result).toMatchObject({ rows: [
      { bookingRef: "REF-1", outcome: "KEPT", reasons: ["It could not be reversed just now; reverse the batch again to retry it"] },
      { bookingRef: "REF-2", outcome: "REVERSED" },
    ] });
  });

  it("reports a failure after the payment came back as cancel pending", async () => {
    paidBooking("b1");
    h.db.bookingImportRow.findMany.mockResolvedValueOnce([row(1, "b1")]);
    vi.mocked(cancelBooking).mockRejectedValueOnce(new Error("connection reset"));
    const result = await reverseBookingImport(input());
    expect(result).toMatchObject({ rows: [{ outcome: "CANCEL_PENDING", reasons: [
      "Its recorded payment was taken back, but the booking was not cancelled; check it and cancel it by hand if it should go",
      "It could not be reversed just now; reverse the batch again to retry it",
    ] }] });
    expect(vi.mocked(logAudit).mock.calls[0]![0]).toMatchObject({ metadata: { reversed: 0, kept: 0, cancelPending: 1 } });
  });

  describe("a row a stopped run reversed but did not cancel", () => {
    const reversedPaid = (id: string, overrides: Partial<BookingState> = {}) => {
      const state = paidBooking(id, 60_000, { status: BookingStatus.PAYMENT_PENDING, ...overrides });
      state.payment!.manuallyMarkedPaidAt = null;
      return state;
    };

    it("is cancelled on the next run, with no second payment reversal", async () => {
      reversedPaid("b1");
      h.db.bookingImportBatch.updateMany.mockResolvedValueOnce({ count: 0 });
      h.db.bookingImportRow.findMany.mockResolvedValueOnce([row(1, "b1", BookingImportRowStatus.REVERSED)]);
      expect(await reverseBookingImport(input())).toMatchObject({ rows: [{ outcome: "REVERSED" }] });
      expect(reverseManualBookingPayment).not.toHaveBeenCalled();
      expect(h.order).toEqual(["cancel"]);
      expect(vi.mocked(logAudit).mock.calls[0]![0]).toMatchObject({ metadata: { firstRun: false, reversed: 1 } });
    });

    it("counts as done when someone else already cancelled it", async () => {
      reversedPaid("b1", { status: BookingStatus.CANCELLED });
      h.db.bookingImportRow.findMany.mockResolvedValueOnce([row(1, "b1", BookingImportRowStatus.REVERSED)]);
      expect(await reverseBookingImport(input())).toMatchObject({ rows: [{ outcome: "REVERSED" }] });
      expect(cancelBooking).not.toHaveBeenCalled();
    });

    it("is left for an officer when it was paid again since", async () => {
      reversedPaid("b1", { status: BookingStatus.PAID });
      h.db.bookingImportRow.findMany.mockResolvedValueOnce([row(1, "b1", BookingImportRowStatus.REVERSED)]);
      const result = await reverseBookingImport(input());
      expect(result).toMatchObject({ rows: [{ outcome: "CANCEL_PENDING", reasons: [expect.stringContaining("was not cancelled"), "It has been paid again"] }] });
      expect(cancelBooking).not.toHaveBeenCalled();
    });

    it("reports the cancel's refusal, unless the booking was cancelled in between", async () => {
      reversedPaid("b1");
      reversedPaid("b2");
      h.db.bookingImportRow.findMany.mockResolvedValueOnce([row(1, "b1", BookingImportRowStatus.REVERSED), row(2, "b2", BookingImportRowStatus.REVERSED)]);
      vi.mocked(cancelBooking)
        .mockResolvedValueOnce({ status: 409, error: "This booking now has money to give back" } as never)
        .mockImplementationOnce(async (bookingId) => {
          h.bookings.get(bookingId)!.status = BookingStatus.CANCELLED;
          return { status: 409, error: "This booking is already being cancelled or has been cancelled" } as never;
        });
      const result = await reverseBookingImport(input());
      expect(result).toMatchObject({ rows: [
        { bookingRef: "REF-1", outcome: "CANCEL_PENDING", reasons: [expect.stringContaining("was not cancelled"), "This booking now has money to give back"] },
        { bookingRef: "REF-2", outcome: "REVERSED" },
      ] });
    });
  });

  it("bounds a run and carries on after the last line it tried, so kept rows never stall it", async () => {
    paidBooking("b1", 60_000, { tasks: 1 });
    paidBooking("b2");
    paidBooking("b3");
    h.db.bookingImportRow.findMany.mockResolvedValueOnce([row(1, "b1"), row(2, "b2"), row(3, "b3")]);
    const first = await reverseBookingImport(input({ maxBookings: 2 }));
    expect(first).toMatchObject({ remaining: 1, nextAfterLineNumber: 4, rows: [{ outcome: "KEPT" }, { outcome: "REVERSED" }] });

    h.db.bookingImportRow.findMany.mockResolvedValueOnce([row(3, "b3")]);
    const second = await reverseBookingImport(input({ maxBookings: 2, afterLineNumber: 4 }));
    expect(second).toMatchObject({ remaining: 0, nextAfterLineNumber: 6, rows: [{ bookingRef: "REF-3", outcome: "REVERSED" }] });
    expect(h.db.bookingImportRow.findMany.mock.calls[1]![0]).toMatchObject({ where: { batchId: "batch-1", firstLineNumber: { gt: 4 } } });
    expect(h.db.bookingImportRow.findMany.mock.calls[0]![0].where).not.toHaveProperty("firstLineNumber");
  });

  it("writes no audit row on a repeat run that reversed nothing", async () => {
    h.db.bookingImportBatch.findUnique.mockResolvedValueOnce({ id: "batch-1", lodgeId: "lodge-1", status: BookingImportBatchStatus.REVERSED });
    h.db.bookingImportBatch.updateMany.mockResolvedValueOnce({ count: 0 });
    h.db.bookingImportRow.findMany.mockResolvedValueOnce([]);
    expect(await reverseBookingImport(input())).toEqual({ outcome: "reversed", batchId: "batch-1", rows: [], remaining: 0, nextAfterLineNumber: null });
    expect(logAudit).not.toHaveBeenCalled();
  });
});
