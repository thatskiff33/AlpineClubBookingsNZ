/**
 * Where a booking's story says its held refund stands (ALP-1230,
 * `INV-PAY-196`), on a fake store. The real answers run in
 * `bank-refund-beside-its-note.realdb.test.ts`.
 */
import { expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { readHeldRefundState } from "@/lib/xero-inbound/held-refund-answers";

const row = { id: "hand-back", kind: "CANCELLED_BOOKING_HAND_BACK", paymentId: "pay-1", amountCents: 35_000, occurrenceKey: "refund-request-hand-back:held_booking-1_1", reviewContext: null };
const FOLLOW_UP = { refundRequestId: "held_booking-1_1", voidedCreditNoteId: "cn-1", voidedAt: "2026-06-30T00:00:00.000Z", originalTaskId: "hand-back", reversedLineId: "line-1" };

const state = (request: string | null, task: { status: string; dismissalOutcome: string | null } | null = null, approvedAmountCents: number | null = null, reconfirmed: { status: string; dismissalOutcome: string | null } | null = null) =>
  readHeldRefundState(
    {
      refundRequest: { findFirst: async () => request && { id: "held_booking-1_1", status: request, approvedAmountCents } },
      manualRefundTask: {
        // The hand-back, then (#4391) whatever re-confirms it after its note was voided.
        findMany: async ({ where }: { where: { paymentId?: unknown } }) =>
          where.paymentId
            ? reconfirmed ? [{ ...row, ...reconfirmed, id: "follow-up", occurrenceKey: "bank-refund-void:pay-1:cn-1", reviewContext: { refundRequestVoidFollowUp: FOLLOW_UP } }] : []
            : task ? [{ ...row, ...task }] : [],
      },
    } as never,
    "booking-1",
  );

it.each([
  ["no refund was held", null, null, undefined],
  ["nobody has answered", "PENDING", null, "waiting"],
  ["an officer called it a second refund", "REJECTED", null, "already_refunded"],
  ["approved, its refund not raised yet", "APPROVED", null, "still_owed"],
  ["approved and on the refund list", "APPROVED", { status: "OPEN", dismissalOutcome: null }, "still_owed"],
  ["approved and paid", "APPROVED", { status: "COMPLETED", dismissalOutcome: null }, "paid"],
  ["approved, then the member declined it", "APPROVED", { status: "DISMISSED", dismissalOutcome: "CLUB_KEEPS" }, "declined"],
  ["approved, then closed for another reason", "APPROVED", { status: "DISMISSED", dismissalOutcome: "RAISED_IN_ERROR" }, "closed"],
])("MUTATION: %s", async (_name, request, task, said) => {
  await expect(state(request, task)).resolves.toBe(said);
});

it("MUTATION: approved at $0, nothing was left of it to pay, so no refund is promised", async () => {
  await expect(state("APPROVED", null, 0)).resolves.toBe("nothing_left");
});

it.each([
  ["waiting to be re-confirmed", "OPEN", "still_owed"],
  ["re-confirmed as paid", "COMPLETED", "paid"],
  ["closed as kept by the club", "DISMISSED", "closed"],
])("MUTATION (#4391): once Xero voided its note, a paid refund reads as its re-confirmation says: %s", async (_name, status, said) => {
  await expect(state("APPROVED", { status: "COMPLETED", dismissalOutcome: null }, null, { status, dismissalOutcome: null })).resolves.toBe(said);
});
