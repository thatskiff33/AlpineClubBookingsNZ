/**
 * Unit proof of which open hand-backs stop an undone refund note from counting again (#5678, `INV-PAY-189`), and what
 * the officer is told. The real-database suite (`xero-refund-note-undo-retirement.realdb.test.ts`) proves the reads
 * against PostgreSQL, one row a kind; here the payment's open items are held in memory.
 */
import { describe, expect, it, vi } from "vitest";

import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { laterCashHandBackOccurrenceKey } from "@/lib/late-cash-task-marks";
import {
  editHandBackPastPaid, editHandBackPastPaidMessage, handBackRaisedSince, handBackRaisedSinceMessage,
} from "@/lib/xero-refund-note-undo-hand-backs";

const SINCE = new Date("2026-06-30T00:00:00.000Z");
const LATER_KEY = laterCashHandBackOccurrenceKey("pay-1", 32_000, null);

/** The payment's open items: the newest edit's hand-back, every open one's total, and a later transfer's part of it. */
function fakeDb(state: { raised?: Array<{ occurrenceKey: string | null }>; edit?: { amountCents: number | null; status: string }; openCents?: number | null; laterCents?: number | null }) {
  const manualRefundTask = {
    findMany: vi.fn(async () => state.raised ?? []),
    findFirst: vi.fn(async () => (state.edit ? { amountCents: state.edit.amountCents, booking: { status: state.edit.status } } : null)),
    aggregate: vi.fn(async ({ where }: { where: { occurrenceKey?: unknown } }) => ({ _sum: { amountCents: (where.occurrenceKey ? state.laterCents : state.openCents) ?? null } })),
  };
  return { db: { manualRefundTask } as never, manualRefundTask };
}

describe("handBackRaisedSince", () => {
  it("reads only open items raised since the retirement", async () => {
    const { db, manualRefundTask } = fakeDb({});
    await expect(handBackRaisedSince(db, "pay-1", SINCE)).resolves.toBe(false);
    expect(manualRefundTask.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ status: "OPEN", createdAt: { gte: SINCE } }) }));
  });

  it("MUTATION: passes over a later transfer's own item and nothing else: an organisation's first late transfer stops the undo", async () => {
    const raised = (...keys: Array<string | null>) => handBackRaisedSince(fakeDb({ raised: keys.map((occurrenceKey) => ({ occurrenceKey })) }).db, "pay-1", SINCE);
    await expect(raised(LATER_KEY)).resolves.toBe(false);
    // A cancellation's own item, and an organisation's for its first late transfer, carry no key.
    await expect(raised(null)).resolves.toBe(true);
    await expect(raised(LATER_KEY, null)).resolves.toBe(true);
  });

  it("says whether the item was, or only may have been, raised after the retirement", () => {
    expect(handBackRaisedSinceMessage("Credit note CN-0120", "booking-1", true)).toContain(" was raised after it was retired and is still open");
    expect(handBackRaisedSinceMessage("Credit note CN-0120", "booking-1", false)).toContain(" may have been raised after it was retired and is still open");
  });
});

describe("editHandBackPastPaid", () => {
  /** $400.00 paid, $360.00 refunded with the note. */
  const asked = { paymentId: "pay-1", paidCents: 40_000, refundedCents: 36_000 };

  it("asks nothing more of a payment with no open edit's hand-back", async () => {
    const { db, manualRefundTask } = fakeDb({ openCents: 99_000 });
    await expect(editHandBackPastPaid(db, asked)).resolves.toBeNull();
    expect(manualRefundTask.aggregate).not.toHaveBeenCalled();
  });

  it("MUTATION: lets one that fits to the cent through, and stops the next cent", async () => {
    await expect(editHandBackPastPaid(fakeDb({ edit: { amountCents: 4_000, status: "PAID" }, openCents: 4_000 }).db, asked)).resolves.toBeNull();
    await expect(editHandBackPastPaid(fakeDb({ edit: { amountCents: 4_001, status: "PAID" }, openCents: 4_001 }).db, asked)).resolves.toEqual({ amountCents: 4_001, othersCents: 36_000, bookingCancelled: false });
  });

  it("MUTATION: counts every other open hand-back, but a later transfer's, whose cash came on top of what was paid", async () => {
    const edit = { amountCents: 4_000, status: "CANCELLED" };
    await expect(editHandBackPastPaid(fakeDb({ edit, openCents: 5_000 }).db, asked)).resolves.toEqual({ amountCents: 4_000, othersCents: 37_000, bookingCancelled: true });
    await expect(editHandBackPastPaid(fakeDb({ edit, openCents: 5_000, laterCents: 1_000 }).db, asked)).resolves.toBeNull();
  });

  it("an edit's item with no amount promises nothing on record", async () => {
    await expect(editHandBackPastPaid(fakeDb({ edit: { amountCents: null, status: "PAID" }, openCents: null }).db, asked)).resolves.toBeNull();
  });
});

describe("editHandBackPastPaidMessage", () => {
  const say = (bookingCancelled: boolean) =>
    editHandBackPastPaidMessage("Credit note CN-0120", "booking-1", { amountCents: 20_000, othersCents: 36_000, bookingCancelled }, 40_000, CLUB_FORMAT_TEST);

  it("names the item and the sums", () => {
    expect(say(false)).toContain("a refund of $200.00 from a change to booking");
    expect(say(false)).toContain("come to $360.00 of the $400.00 paid, so sending that $200.00 too would give back more than was paid.");
  });

  it("MUTATION: sends the officer to dismiss it only while the booking stands, for the refund list refuses that once it is cancelled", () => {
    expect(say(false)).toContain('Dismiss that item on the refund list (if it asks why, as "Raised in error"), then undo the retirement.');
    expect(say(true)).not.toContain("Dismiss that item");
    expect(say(true)).toContain("cannot be dismissed. Do not send it: take it to the treasurer");
    for (const message of [say(true), say(false)]) expect(message).toMatch(/Nothing was changed\.$/);
  });
});
