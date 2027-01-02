/**
 * #4391 (`INV-ADDPAY-021`, `INV-ADDPAY-042`, `INV-PAY-118`): a refund request's
 * paid-back cash as the recount and the repair tool read it, once Xero voided
 * the request's own note and the nightly job undid its refund. The undone
 * hand-back stays COMPLETED, so counting it would put the refund back on the
 * total at the next recount. The real-PostgreSQL proof is
 * `refund-request-void-follow-up.realdb.test.ts`.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { bankRefundVoidFollowUpReviewContext } from "@/lib/bank-refund-void-follow-up-copy";
import { readPaidBackRefundRequests, readRefundRequestPaidBackCentsByPaymentId } from "@/lib/xero-inbound/refund-request-paid-back";

const KIND = "CANCELLED_BOOKING_HAND_BACK";
const handBack = (id: string, requestId: string, amountCents: number) => ({ id, paymentId: "pay-1", kind: KIND, status: "COMPLETED", amountCents, occurrenceKey: `refund-request-hand-back:${requestId}`, reviewContext: null });
const followUp = (id: string, status: string, originalTaskId: string, refundRequestId: string | null, amountCents = 35_000) => ({
  id, paymentId: "pay-1", kind: KIND, status, amountCents, occurrenceKey: `bank-refund-void:pay-1:cn-${id}`,
  reviewContext: bankRefundVoidFollowUpReviewContext({ voidedCreditNoteId: `cn-${id}`, voidedCreditNoteNumber: null, voidedAt: "2026-06-30T00:00:00.000Z", originalTaskId, reversedLineId: `line-${originalTaskId}`, retiredNotFoundInXero: false, refundRequestId }),
});
const read = async (...tasks: unknown[]) => {
  const db = { manualRefundTask: { findMany: async () => tasks } } as never;
  return { requests: (await readPaidBackRefundRequests(["pay-1"], db)).map(({ refundRequestId, amountCents }) => [refundRequestId, amountCents]), cents: (await readRefundRequestPaidBackCentsByPaymentId(["pay-1"], db)).get("pay-1") ?? 0 };
};

describe("a refund request's paid-back cash after its note was voided (#4391)", () => {
  it.each(["OPEN", "DISMISSED"])("MUTATION: an undone refund no longer counts while its follow-up is %s, and another request's still does", async (status) => {
    await expect(read(handBack("t1", "rr-1", 35_000), handBack("t2", "rr-2", 12_000), followUp("f1", status, "t1", "rr-1"))).resolves.toEqual({ requests: [["rr-2", 12_000]], cents: 12_000 });
  });

  it("MUTATION: once the follow-up is completed the request's cash counts again, once", async () => {
    await expect(read(handBack("t1", "rr-1", 35_000), followUp("f1", "COMPLETED", "t1", "rr-1"))).resolves.toEqual({ requests: [["rr-1", 35_000]], cents: 35_000 });
  });

  it("a second void undoes the follow-up in its turn", async () => {
    await expect(read(handBack("t1", "rr-1", 35_000), followUp("f1", "COMPLETED", "t1", "rr-1"), followUp("f2", "OPEN", "f1", "rr-1"))).resolves.toEqual({ requests: [], cents: 0 });
  });

  it("a payment's own note's follow-up is never a request's cash", async () => {
    await expect(read(handBack("t1", "rr-1", 35_000), followUp("f1", "COMPLETED", "other", null))).resolves.toEqual({ requests: [["rr-1", 35_000]], cents: 35_000 });
  });
});
