/**
 * Where a booking's story says its held refund stands (ALP-1230,
 * `INV-PAY-196`), on a fake store. The real answers run in
 * `bank-refund-beside-its-note.realdb.test.ts`.
 */
import { expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { readHeldRefundState } from "@/lib/xero-inbound/held-refund-answers";

const state = (request: string | null, task: { status: string; dismissalOutcome: string | null } | null = null, approvedAmountCents: number | null = null) =>
  readHeldRefundState(
    {
      refundRequest: { findFirst: async () => request && { id: "held_booking-1_1", status: request, approvedAmountCents } },
      manualRefundTask: { findUnique: async () => task },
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
