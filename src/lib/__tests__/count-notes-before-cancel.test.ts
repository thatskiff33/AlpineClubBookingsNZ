/**
 * Which writer puts a bank transfer's uncounted note cents on its total before
 * a paid cancel (ALP-1230, `INV-PAY-196`). The real cancel does it against
 * PostgreSQL in `bank-refund-beside-its-note.realdb.test.ts` and
 * `recounted-refunded-total.realdb.test.ts`.
 */
import { beforeEach, expect, it, vi } from "vitest";
import type { Payment, Prisma } from "@prisma/client";

const mocks = vi.hoisted(() => ({ uncounted: vi.fn(), recount: vi.fn(), decide: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/xero-inbound/uncounted-note-refunds", () => ({ readUncountedNoteRefunds: mocks.uncounted }));
vi.mock("@/lib/payment-transactions", () => ({ reconcilePaymentAggregates: mocks.recount }));
vi.mock("@/lib/xero-inbound/retire-unlisted-credit-note-allocations", () => ({ decideBankTransferRefundedTotal: mocks.decide }));

import { countNotesBeforeCancel, readOvercountedNoteCents } from "@/lib/xero-inbound/uncounted-note-cancel";

const payment = { id: "pay-1", source: "INTERNET_BANKING", refundedAmountCents: 0 } as Payment;
const counted = { ...payment, refundedAmountCents: 15_000 };
const receipt = { kind: "PRIMARY", source: "INTERNET_BANKING", status: "SUCCEEDED" };
const tx = (rows: unknown[]) => ({ paymentTransaction: { findMany: async () => rows }, payment: { findUniqueOrThrow: async () => counted } }) as unknown as Prisma.TransactionClient;

beforeEach(() => {
  vi.resetAllMocks();
  mocks.uncounted.mockResolvedValue({ cents: 15_000, overCents: 0 });
});

it("recounts a transfer whose own receipt is captured, and answers the payment as it then stands", async () => {
  await expect(countNotesBeforeCancel(tx([receipt]), payment)).resolves.toBe(counted);
  expect(mocks.recount).toHaveBeenCalledTimes(1);
  expect(mocks.decide).not.toHaveBeenCalled();
});

it("MUTATION: never recounts a joiner the organiser paid for, whose total no receipt of its own holds", async () => {
  await expect(countNotesBeforeCancel(tx([]), payment)).resolves.toBe(counted);
  expect(mocks.recount).not.toHaveBeenCalled();
  expect(mocks.decide).toHaveBeenCalledTimes(1);
});

it("leaves a card payment, and a transfer whose total is right, as they are", async () => {
  await expect(countNotesBeforeCancel(tx([receipt]), { ...payment, source: "STRIPE" } as Payment)).resolves.toMatchObject({ refundedAmountCents: 0 });
  mocks.uncounted.mockResolvedValue({ cents: 0, overCents: 0 });
  await expect(countNotesBeforeCancel(tx([receipt]), payment)).resolves.toBe(payment);
  expect(mocks.recount).not.toHaveBeenCalled();
});

it("MUTATION: lowers a total of $130 to the $50 it should be, which the preview takes off too", async () => {
  const high = { ...payment, refundedAmountCents: 13_000 };
  const lowered = { ...payment, refundedAmountCents: 5_000 };
  mocks.uncounted.mockResolvedValue({ cents: 0, overCents: 8_000 });
  const store = { ...tx([receipt]), payment: { findUniqueOrThrow: async () => lowered } } as never;
  await expect(readOvercountedNoteCents(store, high)).resolves.toBe(8_000);
  await expect(countNotesBeforeCancel(store, high)).resolves.toBe(lowered);
  expect(mocks.recount).toHaveBeenCalledTimes(1);
});

it("MUTATION: never lowers a joiner's with no receipt of its own, nor a card payment's", async () => {
  mocks.uncounted.mockResolvedValue({ cents: 0, overCents: 8_000 });
  await expect(countNotesBeforeCancel(tx([]), payment)).resolves.toBe(payment);
  await expect(readOvercountedNoteCents(tx([]), payment)).resolves.toBe(0);
  await expect(readOvercountedNoteCents(tx([receipt]), { ...payment, source: "STRIPE" } as Payment)).resolves.toBe(0);
  expect(mocks.recount).not.toHaveBeenCalled();
  expect(mocks.decide).not.toHaveBeenCalled();
});
