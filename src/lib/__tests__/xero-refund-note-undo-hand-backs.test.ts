/**
 * Unit proof of which open hand-backs stop an undone refund note from counting again (#5678, `INV-PAY-189`), and which
 * one the officer is told of. The real-database suite (`xero-refund-note-undo-retirement.realdb.test.ts`) proves the
 * reads, and that the way on each refusal gives works; here the payment's open items are held in memory.
 */
import { describe, expect, it, vi } from "vitest";

import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { laterCashHandBackOccurrenceKey } from "@/lib/late-cash-task-marks";
import { MANUAL_REFUND_TASK_REOPEN_ACTION } from "@/lib/manual-refund-task-reopen-audit";
import { openHandBackRefusal } from "@/lib/xero-refund-note-undo-hand-backs";

const SINCE = new Date("2026-06-20T00:00:00.000Z");
const [JUNE_10, JUNE_15, JUNE_25, JUNE_28] = ["10", "15", "25", "28"].map((day) => new Date(`2026-06-${day}T00:00:00.000Z`));
const EDIT = "edit-refund-hand-back:change-1";
const REQUEST = "refund-request-hand-back:request-1";
const LATER = laterCashHandBackOccurrenceKey("pay-1", 32_000, null);
const RECONFIRM = "bank-refund-void:pay-1:cn-1";

type Item = { key: string | null; cents: number | null; at: Date; putBack?: Date[]; cancelled?: boolean };

/** $400.00 paid, $120.00 of it refunded with the note counted, unless the case says otherwise. */
async function ask(items: Item[], over: { refundedCents?: number; paidCents?: number; retired?: { at: Date; certain: boolean } | null; markedPaid?: boolean } = {}) {
  const manualRefundTask = {
    findMany: vi.fn(async () => items.map((item, index) => ({
      id: `item-${index}`, kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: item.key, amountCents: item.cents, createdAt: item.at, booking: { status: item.cancelled ? "CANCELLED" : "PAID" },
    }))),
  };
  const auditLog = {
    findMany: vi.fn(async () => items.flatMap((item, index) => (item.putBack ?? []).map((createdAt) => ({ entityId: `item-${index}`, createdAt }))).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())),
  };
  const message = await openHandBackRefusal({ manualRefundTask, auditLog } as never, {
    name: "Credit note CN-0120", payment: { id: "pay-1", bookingId: "booking-1", amountCents: over.paidCents ?? 40_000, manuallyMarkedPaidAt: over.markedPaid ? JUNE_10 : null },
    refundedCents: over.refundedCents ?? 12_000, retired: over.retired === undefined ? { at: SINCE, certain: true } : over.retired, format: CLUB_FORMAT_TEST,
  });
  return { message, manualRefundTask, auditLog };
}
const refusal = async (...asked: Parameters<typeof ask>) => (await ask(...asked)).message;

describe("openHandBackRefusal", () => {
  it("reads the payment's open hand-backs, a part payment to check included, and when each was put back", async () => {
    const { message, manualRefundTask, auditLog } = await ask([{ key: null, cents: 1_000, at: JUNE_10 }]);
    expect(message).toBeNull();
    expect(manualRefundTask.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { status: "OPEN", kind: "CANCELLED_BOOKING_HAND_BACK", OR: [{ paymentId: "pay-1" }, { partPaymentReviewPaymentId: "pay-1" }] },
    }));
    expect(auditLog.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { entityType: "ManualRefundTask", entityId: { in: ["item-0"] }, action: MANUAL_REFUND_TASK_REOPEN_ACTION } }));
  });

  it("asks nothing more where none is a new promise", async () => {
    const { message, auditLog } = await ask([{ key: RECONFIRM, cents: 90_000, at: JUNE_25 }, { key: LATER, cents: 90_000, at: JUNE_25 }]);
    expect(message).toBeNull();
    expect(auditLog.findMany).not.toHaveBeenCalled();
  });

  describe("more than was paid", () => {
    it.each([["a cancellation's", null], ["a refund request's", REQUEST], ["an edit's", EDIT]] as const)("MUTATION: %s, raised before the retirement, passes when it fits to the cent and stops the undo at the next", async (_name, key) => {
      await expect(refusal([{ key, cents: 28_000, at: JUNE_10 }])).resolves.toBeNull();
      await expect(refusal([{ key, cents: 28_001, at: JUNE_10 }])).resolves.toContain("come to $120.00 of the $400.00 paid, so sending that $280.01 too would give back more than was paid.");
      // The records already hold the refund, so no date is asked about, but the sum still is.
      await expect(refusal([{ key, cents: 28_001, at: JUNE_10 }], { retired: null })).resolves.toContain("would give back more than was paid");
    });

    it.each([["a bank refund to re-confirm", RECONFIRM], ["a later transfer's", LATER]] as const)("MUTATION: counts %s item, and never names it, though it is the newest", async (_name, key) => {
      const beside = (cents: number) => refusal([{ key: null, cents: 20_000, at: JUNE_10 }, { key, cents, at: JUNE_28 }]);
      await expect(beside(8_000)).resolves.toBeNull();
      const message = await beside(8_001);
      expect(message).toContain("while a hand-back of $200.00 for cancelled booking");
      expect(message).toContain("come to $200.01 of the $400.00 paid");
    });

    it("MUTATION: names the item last put on the refund list, raised or put back, not an older edit's", async () => {
      const edit = { key: EDIT, cents: 20_000, at: JUNE_15 };
      await expect(refusal([edit, { key: null, cents: 15_000, at: JUNE_25 }])).resolves.toContain("while a hand-back of $150.00 for cancelled booking");
      await expect(refusal([edit, { key: null, cents: 15_000, at: JUNE_10, putBack: [JUNE_25] }])).resolves.toContain("while a hand-back of $150.00 for cancelled booking");
      await expect(refusal([edit, { key: REQUEST, cents: 15_000, at: JUNE_10, putBack: [JUNE_25] }])).resolves.toContain("while a refund of $150.00 from a refund request on booking");
      // Put back twice, its last time counts; an edit's put back later still is the newest.
      await expect(refusal([{ ...edit, putBack: [JUNE_10, JUNE_28] }, { key: null, cents: 15_000, at: JUNE_25 }])).resolves.toContain("while a refund of $200.00 from a change to booking");
    });

    it("MUTATION: passes over an edit's that cannot be dismissed on a cancelled booking, unless it alone is too much", async () => {
      const edit = (cents: number) => ({ key: EDIT, cents, at: JUNE_28, cancelled: true });
      const own = { key: null, cents: 10_000, at: JUNE_10, cancelled: true };
      const other = await refusal([edit(28_000), own]);
      expect(other).toContain("while a hand-back of $100.00 for cancelled booking");
      expect(other).toContain("Dismiss that item on the refund list");
      const stuck = await refusal([edit(28_001), own]);
      expect(stuck).toContain("while a refund of $280.01 from a change to booking");
      expect(stuck).toContain("cannot be dismissed. Do not send it: take it to the treasurer to correct the cancelled booking first.");
      expect(stuck).not.toContain("Dismiss that item");
    });

    it("MUTATION: says so where the other refunds alone already pass what was paid", async () => {
      // $120.00 and three refunds of $200.00, $200.00 and $40.00: without the last put on, the others come to $520.00.
      const several = await refusal([{ key: null, cents: 20_000, at: JUNE_10 }, { key: REQUEST, cents: 20_000, at: JUNE_15 }, { key: null, cents: 4_000, at: JUNE_25 }]);
      expect(several).toContain("while a hand-back of $40.00 for cancelled booking");
      expect(several).toContain("sent or still to send, already come to $520.00, which is more than the $400.00 paid, before that $40.00 is sent. Dismiss that item");
      expect(several).not.toContain("so sending that");
      // The others at exactly what was paid: it is this one that passes it.
      await expect(refusal([{ key: null, cents: 28_000, at: JUNE_10 }, { key: null, cents: 4_000, at: JUNE_25 }])).resolves.toContain("come to $400.00 of the $400.00 paid, so sending that $40.00 too would give back more than was paid.");
    });

    it("never names one with no amount", async () => {
      await expect(refusal([{ key: null, cents: 30_000, at: JUNE_10 }, { key: null, cents: null, at: JUNE_28 }])).resolves.toContain("while a hand-back of $300.00 for");
    });
  });

  describe("one that fits, but was worked out while the note was retired", () => {
    it.each([["a cancellation's", null, true], ["a refund request's", REQUEST, true], ["an edit's", EDIT, false]] as const)("MUTATION: %s, raised at the moment of the retirement", async (_name, key, stops) => {
      const message = await refusal([{ key, cents: 1_000, at: SINCE }]);
      if (stops) expect(message).toContain("cannot be counted again yet: ");
      else expect(message).toBeNull();
      await expect(refusal([{ key, cents: 1_000, at: new Date(SINCE.getTime() - 1) }])).resolves.toBeNull();
      // Where the records held the refund, whatever was left was worked out with it.
      await expect(refusal([{ key, cents: 1_000, at: SINCE }], { retired: null })).resolves.toBeNull();
    });

    it.each([["a cancellation's", null, 20_000, true], ["a refund request's", REQUEST, 20_000, true], ["one with no amount", null, null, true], ["an edit's", EDIT, 20_000, false]] as const)("MUTATION: %s counts from when it was last put back, not from when it was raised", async (_name, key, cents, stops) => {
      await expect(refusal([{ key, cents, at: JUNE_10 }])).resolves.toBeNull();
      await expect(refusal([{ key, cents, at: JUNE_10, putBack: [JUNE_15] }])).resolves.toBeNull();
      const message = await refusal([{ key, cents, at: JUNE_10, putBack: [JUNE_15, JUNE_25] }]);
      if (stops) expect(message).toMatch(/was put on the refund list after the note was retired and is still open/);
      else expect(message).toBeNull();
      if (cents === null) {
        expect(message).toContain("a hand-back with no amount yet, for booking");
        expect(message).toContain("Then put the item back on the queue if it still needs checking.");
      }
      // Put back beside records that hold the refund, it was held to what they left.
      await expect(refusal([{ key, cents, at: JUNE_10, putBack: [JUNE_25] }], { retired: null })).resolves.toBeNull();
    });

    it("says whether the item was, or only may have been, raised after the retirement", async () => {
      const raised = (certain: boolean) => refusal([{ key: null, cents: 1_000, at: JUNE_25 }], { retired: { at: SINCE, certain } });
      await expect(raised(true)).resolves.toMatch(/for cancelled booking \S+ was put on the refund list after the note was retired/);
      await expect(raised(false)).resolves.toMatch(/for cancelled booking \S+ may have been put on the refund list after the note was retired/);
    });
  });

  describe("the way on", () => {
    const DISMISS = 'Dismiss that item on the refund list (if it asks why, as "Raised in error"), then undo the retirement.';
    const WORK_OUT = "Then have the treasurer work out what is owed now that the note's refund counts. Put back on the queue, the item returns at its old amount, or at what the payment still holds if that is less, so put it back only if that is the amount owed.";

    it.each([
      ["a refund appeal", false, "If less is owed, leave it dismissed and have the member, or a Full Admin for them, use Request Refund Appeal on the booking for the amount owed, then approve it."],
      ["the treasurer, where the payment was marked paid by hand", true, "If less is owed, leave it dismissed and have the treasurer settle it, because a refund appeal cannot be approved on a payment marked paid by hand."],
    ] as const)("MUTATION: sends a smaller amount owed on a cancellation's to %s", async (_name, markedPaid, smaller) => {
      // Too much, and one that fits but was worked out without the refund: the same advice.
      for (const cents of [28_001, 20_000]) await expect(refusal([{ key: null, cents, at: JUNE_25 }], { markedPaid })).resolves.toContain(`${DISMISS} ${WORK_OUT} ${smaller} Nothing was changed.`);
    });

    it("MUTATION: promises no put-back for less on an edit's or a refund request's", async () => {
      const MAY_NOT = "The item cannot go back on the queue unless the payment still holds that much, so have the treasurer check whether any of it is still owed.";
      for (const key of [EDIT, REQUEST]) await expect(refusal([{ key, cents: 28_001, at: JUNE_25 }])).resolves.toContain(`${DISMISS} ${MAY_NOT} Nothing was changed.`);
    });
  });
});
