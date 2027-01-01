/**
 * Which writer puts a bank transfer's uncounted note cents on its total before
 * a paid cancel (ALP-1230, `INV-PAY-195`). The real cancel does it against
 * PostgreSQL in `bank-refund-beside-its-note.realdb.test.ts` and
 * `recounted-refunded-total.realdb.test.ts`.
 */
import { beforeEach, expect, it, vi } from "vitest";
import type { Payment, Prisma } from "@prisma/client";

const mocks = vi.hoisted(() => ({ uncounted: vi.fn(), recount: vi.fn(), decide: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/xero-inbound/uncounted-note-refunds", () => ({ readUncountedNoteRefundCents: mocks.uncounted }));
vi.mock("@/lib/payment-transactions", () => ({ reconcilePaymentAggregates: mocks.recount }));
vi.mock("@/lib/xero-inbound/retire-unlisted-credit-note-allocations", () => ({ decideBankTransferRefundedTotal: mocks.decide }));

import { countNotesBeforeCancel } from "@/lib/xero-inbound/uncounted-note-cancel";

const payment = { id: "pay-1", source: "INTERNET_BANKING", refundedAmountCents: 0 } as Payment;
const counted = { ...payment, refundedAmountCents: 15_000 };
const receipt = { kind: "PRIMARY", source: "INTERNET_BANKING", status: "SUCCEEDED" };
const tx = (rows: unknown[]) => ({ paymentTransaction: { findMany: async () => rows }, payment: { findUniqueOrThrow: async () => counted } }) as unknown as Prisma.TransactionClient;

beforeEach(() => {
  vi.resetAllMocks();
  mocks.uncounted.mockResolvedValue(15_000);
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

it("leaves a card payment alone but lowers a stale $130 bank total to $50 even when no note adds money", async () => {
  await expect(countNotesBeforeCancel(tx([receipt]), { ...payment, source: "STRIPE" } as Payment)).resolves.toMatchObject({ refundedAmountCents: 0 });
  expect(mocks.recount).not.toHaveBeenCalled();
  mocks.uncounted.mockResolvedValue(0);
  const store = tx([receipt]);
  store.payment.findUniqueOrThrow = vi.fn(async () => ({ ...payment, refundedAmountCents: 5_000 })) as never;
  await expect(countNotesBeforeCancel(store, { ...payment, refundedAmountCents: 13_000 })).resolves.toMatchObject({ refundedAmountCents: 5_000 });
  expect(mocks.recount).toHaveBeenCalledTimes(1);
});
