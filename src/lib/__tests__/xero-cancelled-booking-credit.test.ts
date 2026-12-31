/**
 * ALP-1294 (`INV-PAY-194`): what became of the account credit a cancelled booking
 * was paid with, and how much of the kept part a person must allocate in Xero.
 * The real cancel's own rows are in `cancelled-booking-invoice.realdb.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ rows: vi.fn(), payment: vi.fn(), settled: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: { memberCredit: { findMany: m.rows }, payment: { findUnique: m.payment } } }));
vi.mock("@/lib/xero-applied-credit-ledger-state", async (actual) => ({ ...((await actual()) as object), appliedCreditSettledByCancel: m.settled }));

import type { Prisma } from "@prisma/client";
import { cancelGaveBackAllThatPaid, keptCreditLeftToAllocateCents } from "@/lib/xero-cancelled-booking-credit";

const applied = (cents: number) => ({ type: "BOOKING_APPLIED", amountCents: -cents, description: "Applied", restoredFromBookingId: null });
const restored = (cents: number) => ({ type: "CANCELLATION_REFUND", amountCents: cents, description: "Credit restored", restoredFromBookingId: "booking_1" });

beforeEach(() => {
  vi.resetAllMocks();
  m.settled.mockResolvedValue(true);
});

describe("whether the cancellation gave back all that paid for the booking", () => {
  it.each([
    { name: "all 200 of the credit is back", rows: [applied(20_000), restored(20_000)], settled: true, answer: true },
    { name: "a clamp gave 50 back earlier, and the cancel the other 150", rows: [applied(20_000), applied(-5_000), restored(15_000)], settled: true, answer: true },
    { name: "the club kept a cent of it", rows: [applied(20_000), restored(19_999)], settled: true, answer: false },
    { name: "none of it is back", rows: [applied(20_000)], settled: true, answer: false },
    { name: "money was captured beside it", rows: [applied(20_000), restored(20_000)], settled: false, answer: false },
    { name: "no credit paid for it", rows: [], settled: true, answer: false },
  ])("MUTATION: $name: $answer", async ({ rows, settled, answer }) => {
    m.rows.mockResolvedValue(rows);
    m.settled.mockResolvedValue(settled);
    expect(await cancelGaveBackAllThatPaid("booking_1")).toBe(answer);
  });
});

describe("the kept credit a person must allocate", () => {
  const card = { source: "STRIPE", status: "SUCCEEDED", amountCents: 15_000, refundedAmountCents: 0, creditAppliedCents: 5_000 };
  const left = (payment: object | null, settled = false) => {
    m.rows.mockResolvedValue([applied(5_000), restored(2_000)]);
    m.settled.mockResolvedValue(settled);
    m.payment.mockResolvedValue(payment);
    return keptCreditLeftToAllocateCents("booking_1");
  };

  it("is all that was kept where the engine plans nothing after the cancel, asked of no payment", async () => {
    expect(await left(card, true)).toBe(3_000);
    expect(m.payment).not.toHaveBeenCalled();
  });
  it.each([
    { name: "the club still holds card money, so the invoice's own run allocates it", payment: card, cents: 0 },
    { name: "a captured bank transfer's own operation allocates it", payment: { ...card, source: "INTERNET_BANKING" }, cents: 0 },
    { name: "the card was refunded in full, so nothing allocates it", payment: { ...card, status: "REFUNDED", refundedAmountCents: 15_000 }, cents: 3_000 },
    { name: "the booking has no payment", payment: null, cents: 0 },
  ])("MUTATION: $name: $cents", async ({ payment, cents }) => {
    expect(await left(payment)).toBe(cents);
  });
  it("reads the link's own transaction where it is given one", async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    expect(await keptCreditLeftToAllocateCents("booking_1", { memberCredit: { findMany } } as unknown as Prisma.TransactionClient)).toBe(0);
    expect(findMany).toHaveBeenCalledOnce();
    expect(m.rows).not.toHaveBeenCalled();
  });
});
