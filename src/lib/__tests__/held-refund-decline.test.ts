/**
 * An officer's "second refund" on a refund the app held (ALP-1230,
 * `INV-PAY-195`), on a fake transaction: it answers only the amount they were
 * shown, and counts the note only with a won claim. PostgreSQL:
 * `bank-refund-beside-its-note.realdb.test.ts`.
 */
import { beforeEach, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ lock1: vi.fn(), booking: vi.fn(), payment: vi.fn(), count: vi.fn(), request: { status: "PENDING", requestedAmountCents: 10_000 } }));
vi.mock("@/lib/prisma", () => ({
  prisma: { $transaction: async (run: (tx: unknown) => unknown) => run({ $executeRaw: m.lock1, refundRequest: { findUniqueOrThrow: async () => m.request } }) },
}));
vi.mock("@/lib/email", () => ({ sendEmail: vi.fn() }));
vi.mock("@/lib/member-money/doors", () => ({ lockBookingRowForOwnerRead: m.booking }));
vi.mock("@/lib/payment-transactions", () => ({ lockPaymentForRefundedTotal: m.payment }));
vi.mock("@/lib/xero-inbound/count-second-refund", () => ({ countSecondRefund: m.count }));
vi.mock("@/lib/xero-inbound/unproved-note-refund", () => ({ readHeldMarker: vi.fn() }));

import { declineHeldRefund } from "@/lib/held-refund-review";

const claim = vi.fn();
const decline = (answeredCents: number | undefined) => declineHeldRefund({ refundRequestId: "held_booking-1_1", bookingId: "booking-1", paymentId: "payment-1", answeredCents }, claim);

beforeEach(() => {
  vi.clearAllMocks();
  m.request = { status: "PENDING", requestedAmountCents: 10_000 };
  claim.mockResolvedValue({ count: 1 });
});

it("claims under lock(1), the booking row and the Payment row, then counts the note", async () => {
  await expect(decline(10_000)).resolves.toEqual({ count: 1, declinedCents: 10_000 });
  const order = [m.lock1, m.booking, m.payment, claim, m.count].map((step) => step.mock.invocationCallOrder[0]!);
  expect(order).toEqual([...order].sort((a, b) => a - b));
});

it.each([[10_000], [undefined]])("MUTATION: refused where a cancel or an edit has raised the amount since the officer was shown %s", async (answeredCents) => {
  m.request.requestedAmountCents = 30_000;
  await expect(decline(answeredCents)).resolves.toEqual({ movedToCents: 30_000 });
  expect(claim).not.toHaveBeenCalled();
  expect(m.count).not.toHaveBeenCalled();
});

it("MUTATION: a lost claim counts nothing, and one already answered is told so rather than that it moved", async () => {
  m.request = { status: "REJECTED", requestedAmountCents: 30_000 };
  claim.mockResolvedValue({ count: 0 });
  await expect(decline(10_000)).resolves.toMatchObject({ count: 0 });
  expect(m.count).not.toHaveBeenCalled();
});
