/**
 * The refunded total of a bank transfer whose refunds are partly on its rows and
 * partly only on a Xero credit note (ALP-1230, `INV-PAY-195`, `INV-ADDPAY-021`):
 * the one step every writer of that total takes, on a fake store.
 */
import { PaymentStatus } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ beside: vi.fn(), refundNoteWaits: vi.fn(), editNoteWaits: vi.fn(), voidWaits: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/xero-inbound/note-only-beside-rows", () => ({ readNoteOnlyBesideRows: m.beside }));
vi.mock("@/lib/xero-refund-note-link-repair", () => ({ findBlockingRefundCreditNoteOperationId: m.refundNoteWaits, editNoteMayStillBeRaised: m.editNoteWaits }));
vi.mock("@/lib/bank-refund-void-scan", () => ({ hasVoidAwaitingFollowUp: m.voidWaits }));

import { decideXeroRefundedColumns } from "@/lib/xero-inbound/xero-refunded-columns";

const beside = (over: Record<string, number>) => m.beside.mockResolvedValue({ rowsCents: 0, provedCents: 0, failedCardNoteCents: 0, unclearCents: 0, heldCents: 0, unclear: [], refundRaisedAt: null, ...over });
/** $400 paid. `stored` is the total now, `links` what the live notes count. */
async function decide({ stored, links, rows, corrections = 0, failed = 0, source = "INTERNET_BANKING" }: { failed?: number; stored: number; links: number; rows: number; corrections?: number; source?: string }) {
  const store = { paymentTransaction: { aggregate: async () => ({ _sum: { refundedAmountCents: rows } }) }, paymentRefund: { findMany: async () => [] } } as never;
  const payment = { id: "payment-1", bookingId: "booking-1", source, amountCents: 40_000, refundedAmountCents: stored, status: PaymentStatus.PARTIALLY_REFUNDED, booking: { organiserSettled: false } } as never;
  const { refundedAmountCents, floorAlert } = await decideXeroRefundedColumns(store, { payment, decidedCents: links, correctionCents: corrections, failedCardRefundCents: failed, creditNoteId: null });
  return { refunded: refundedAmountCents, alerted: floorAlert !== null };
}

beforeEach(() => {
  vi.clearAllMocks();
  beside({});
  m.refundNoteWaits.mockResolvedValue(null);
  m.editNoteWaits.mockResolvedValue(false);
  m.voidWaits.mockResolvedValue(false);
});

describe("a refund only its note records, beside one on the rows", () => {
  it("MUTATION: adds the two, never the larger: $360 and $40 are $400", async () => {
    beside({ rowsCents: 4_000, provedCents: 36_000 });
    await expect(decide({ stored: 36_000, links: 36_000, rows: 4_000 })).resolves.toMatchObject({ refunded: 40_000 });
  });

  it("counts the $40 once when its own note is made", async () => {
    beside({ rowsCents: 4_000, provedCents: 36_000 });
    await expect(decide({ stored: 40_000, links: 40_000, rows: 4_000 })).resolves.toEqual({ refunded: 40_000, alerted: false });
  });

  it("adds a counted invoice correction too, and never passes what was paid", async () => {
    beside({ rowsCents: 4_000, provedCents: 10_000 });
    await expect(decide({ stored: 9_000, links: 15_000, rows: 4_000, corrections: 5_000 })).resolves.toMatchObject({ refunded: 19_000 });
    beside({ rowsCents: 30_000, provedCents: 36_000 });
    await expect(decide({ stored: 36_000, links: 36_000, rows: 30_000 })).resolves.toMatchObject({ refunded: 40_000 });
  });
});

it("MUTATION: never adds a card refund Stripe failed later beside the rows, and takes off no more than the failure or the notes it may be", async () => {
  // $30 stood on the rows; the failed $80 left its note in Xero.
  beside({ rowsCents: 3_000, provedCents: 8_000, failedCardNoteCents: 8_000 });
  await expect(decide({ stored: 0, links: 3_000, rows: 3_000, failed: 8_000 })).resolves.toMatchObject({ refunded: 3_000 });
  // An older $360 bank refund's note is not the failed refund's, whatever failed since.
  beside({ rowsCents: 4_000, provedCents: 36_000 });
  await expect(decide({ stored: 36_000, links: 28_000, rows: 4_000, failed: 8_000 })).resolves.toMatchObject({ refunded: 40_000 });
  // Nor is more taken off than the links were less by.
  beside({ rowsCents: 4_000, provedCents: 20_000, failedCardNoteCents: 8_000 });
  await expect(decide({ stored: 0, links: 20_000, rows: 4_000, failed: 5_000 })).resolves.toMatchObject({ refunded: 19_000 });
});

describe("a note that may repeat a refund on the rows", () => {
  it("MUTATION: is not added until an officer answers", async () => {
    beside({ rowsCents: 20_000, unclearCents: 20_000, heldCents: 20_000 });
    await expect(decide({ stored: 20_000, links: 40_000, rows: 20_000 })).resolves.toEqual({ refunded: 20_000, alerted: false });
  });
});

describe("the officers' shortfall email", () => {
  // The edit's $40 is on the rows and Xero holds only the $360 note.
  const short = () => { beside({ rowsCents: 4_000, provedCents: 36_000 }); return decide({ stored: 40_000, links: 36_000, rows: 4_000 }); };

  it("goes where the edit's own note will never be raised", async () => {
    await expect(short()).resolves.toEqual({ refunded: 40_000, alerted: true });
  });

  it("MUTATION: not while that note can still be raised", async () => {
    m.editNoteWaits.mockResolvedValue(true);
    await expect(short()).resolves.toEqual({ refunded: 40_000, alerted: false });
  });

  it("MUTATION: not while a held refund waits, nor where the note left out is that refund's paperwork", async () => {
    beside({ rowsCents: 30_000, unclearCents: 20_000, heldCents: 20_000 });
    await expect(decide({ stored: 30_000, links: 20_000, rows: 30_000 })).resolves.toEqual({ refunded: 30_000, alerted: false });
    beside({ rowsCents: 20_000, unclearCents: 20_000 });
    await expect(decide({ stored: 20_000, links: 20_000, rows: 20_000 })).resolves.toEqual({ refunded: 20_000, alerted: false });
    // Answered, with another refund still missing its note: that one is short.
    beside({ rowsCents: 30_000, unclearCents: 20_000 });
    await expect(decide({ stored: 30_000, links: 20_000, rows: 30_000 })).resolves.toEqual({ refunded: 30_000, alerted: true });
  });
});
