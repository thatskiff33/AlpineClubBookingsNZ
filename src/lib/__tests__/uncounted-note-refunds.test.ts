/**
 * What a bank transfer's Xero notes show refunded beyond its stored total, and
 * the total decided again when a refund task closes unpaid (ALP-1230,
 * `INV-PAY-196`), on a fake store. PostgreSQL:
 * `bank-refund-beside-its-note.realdb.test.ts`.
 */
import { beforeEach, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ locked: vi.fn(), linked: vi.fn(), recount: vi.fn(), decide: vi.fn() }));
vi.mock("@/lib/payment-transactions", () => ({ lockPaymentForRefundedTotal: m.locked }));
vi.mock("@/lib/xero-inbound/live-note-link", () => ({ hasLiveNoteLink: m.linked }));
vi.mock("@/lib/xero-inbound/recounted-refunded-total", () => ({ readRecountedRefundedTotal: m.recount }));
vi.mock("@/lib/xero-inbound/retire-unlisted-credit-note-allocations", () => ({ decideBankTransferRefundedTotal: m.decide }));

import { countNotesOfDismissedHandBack, readUncountedNoteRefundCents, readUncountedNoteRefunds, setNotesAgainstReopenedHandBack } from "@/lib/xero-inbound/uncounted-note-refunds";

let payment: { id: string; source: string; refundedAmountCents: number };
let status: string;
const db = {
  payment: { findUnique: async () => payment },
  booking: { findUniqueOrThrow: async () => ({ status }) },
  paymentTransaction: { aggregate: async () => ({ _sum: { refundedAmountCents: 4_000 } }) },
} as never;

beforeEach(() => {
  vi.resetAllMocks();
  payment = { id: "payment-1", source: "INTERNET_BANKING", refundedAmountCents: 46_000 };
  status = "PAID";
  m.linked.mockResolvedValue(true);
  // $40 on the rows, $360 by note and a $100 invoice correction: $500, of which $460 is stored.
  m.recount.mockResolvedValue({ refundedAmountCents: 50_000 });
});

it("MUTATION: is what the next recount would add, corrections included, off the rows as they stand", async () => {
  await expect(readUncountedNoteRefundCents(db, "payment-1")).resolves.toBe(4_000);
  expect(m.recount).toHaveBeenCalledWith(db, payment, 4_000);
  payment.refundedAmountCents = 50_000;
  await expect(readUncountedNoteRefundCents(db, "payment-1")).resolves.toBe(0);
  payment.refundedAmountCents = 60_000;
  await expect(readUncountedNoteRefunds(db, "payment-1")).resolves.toMatchObject({ cents: 0, overCents: 10_000 });
});

it("is nothing for a card payment or one no live note reaches, and the recount is not read", async () => {
  m.linked.mockResolvedValue(false);
  await expect(readUncountedNoteRefundCents(db, "payment-1")).resolves.toBe(0);
  payment.source = "STRIPE";
  m.linked.mockResolvedValue(true);
  await expect(readUncountedNoteRefundCents(db, "payment-1")).resolves.toBe(0);
  expect(m.recount).not.toHaveBeenCalled();
});

it("MUTATION: a refund task dismissed has a live booking's total decided again, only where a note was waiting on it", async () => {
  const close = () => countNotesOfDismissedHandBack(db, { bookingId: "booking-1", paymentId: "payment-1" });
  await close();
  expect(m.locked).toHaveBeenCalledWith(db, "payment-1");
  expect(m.locked.mock.invocationCallOrder[0]!).toBeLessThan(m.linked.mock.invocationCallOrder[0]!);
  expect(m.decide).toHaveBeenCalledWith(db, { id: "payment-1", invoiceId: null, creditNoteId: null }, true);
  m.decide.mockClear();
  payment.refundedAmountCents = 50_000;
  await close();
  payment.refundedAmountCents = 46_000;
  status = "CANCELLED";
  await close();
  expect(m.decide).not.toHaveBeenCalled();
});

it("MUTATION: one put back on the list has a live bank transfer's total decided again, and says when no capture proves it", async () => {
  const reopen = () => setNotesAgainstReopenedHandBack(db, { bookingId: "booking-1", paymentId: "payment-1" });
  // Nothing uncounted: the stored total is too high, which only deciding it again can show.
  payment.refundedAmountCents = 60_000;
  m.decide.mockResolvedValue({ floorAlert: null, leftUnproven: true });
  await expect(reopen()).resolves.toBe(true);
  expect(m.locked.mock.invocationCallOrder[0]!).toBeLessThan(m.decide.mock.invocationCallOrder[0]!);
  expect(m.decide).toHaveBeenCalledWith(db, { id: "payment-1", invoiceId: null, creditNoteId: null }, true);
  m.decide.mockClear();
  m.linked.mockResolvedValue(false);
  await expect(reopen()).resolves.toBe(false);
  m.linked.mockResolvedValue(true);
  payment.source = "STRIPE";
  await expect(reopen()).resolves.toBe(false);
  payment.source = "INTERNET_BANKING";
  status = "CANCELLED";
  await expect(reopen()).resolves.toBe(false);
  expect(m.decide).not.toHaveBeenCalled();
});
