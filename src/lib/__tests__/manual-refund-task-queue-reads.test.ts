import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/logger", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { bankRefundVoidFollowUpReviewContext, readBankRefundVoidFollowUpContext } from "@/lib/bank-refund-void-follow-up-copy";
import { readDismissedManualRefundTasks, withRetirementsStillStanding } from "@/lib/manual-refund-task-queue-reads";

const findMany = vi.fn();

beforeEach(() => {
  findMany.mockReset();
  findMany.mockResolvedValue([]);
});

describe("dismissed tasks the finance queue offers to reopen", () => {
  it("does not offer an edit review, and still offers a legacy row with no kind", async () => {
    await readDismissedManualRefundTasks(
      { manualRefundTask: { findMany } } as never,
      new Date("2026-07-01T00:00:00.000Z"),
    );

    // #4344: the NULL arm is load-bearing - `kind` is nullable, and a bare
    // `kind: { not: ... }` is `kind <> ...` in SQL, which drops every NULL row.
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: "DISMISSED",
          OR: [{ kind: null }, { kind: { not: "EDIT_FINANCIAL_REVIEW" } }],
        }),
      }),
    );
    const where = findMany.mock.calls[0]![0].where as Record<string, unknown>;
    expect(where).not.toHaveProperty("kind");
  });
});

describe("a re-confirmed refund is worded by its note as it stands now (#5678, INV-PAY-189)", () => {
  const item = (id: string, creditNoteId: string, over: Record<string, unknown> = {}) => ({
    id, kind: "CANCELLED_BOOKING_HAND_BACK" as const, occurrenceKey: `bank-refund-void:pay-1:${creditNoteId}`,
    reviewContext: bankRefundVoidFollowUpReviewContext({ voidedCreditNoteId: creditNoteId, voidedCreditNoteNumber: "CN-0123", voidedAt: "2026-06-30T00:00:00.000Z", originalTaskId: "task-0", reversedLineId: "line-1", retiredNotFoundInXero: true, refundRequestId: null }) as unknown,
    ...over,
  });
  const noteLink = (xeroObjectId: string, status: string) => ({ localModel: "Payment", xeroObjectType: "CREDIT_NOTE", xeroObjectId, role: "REFUND_CREDIT_NOTE", metadata: { status, retiredNotFoundInXero: { tenantId: "t", actorId: "officer-1", recounted: true } } });
  const retiredFlag = (task: { reviewContext: unknown }) => readBankRefundVoidFollowUpContext(task.reviewContext)?.retiredNotFoundInXero;

  it("MUTATION: retired while its retirement stands, voided once Xero voids it, and every other item unchanged", async () => {
    const links = vi.fn(async () => [noteLink("cn-standing", "DELETED"), noteLink("cn-voided", "VOIDED")]);
    const other = { id: "task-other", kind: null, occurrenceKey: null, reviewContext: null };
    const tasks = [item("task-1", "cn-standing"), item("task-2", "cn-voided"), other];
    const shown = await withRetirementsStillStanding({ xeroObjectLink: { findMany: links } } as never, tasks);
    expect(shown.map(({ id }) => id)).toEqual(["task-1", "task-2", "task-other"]);
    expect([retiredFlag(shown[0]!), retiredFlag(shown[1]!)]).toEqual([true, false]);
    expect(shown[2]).toBe(other);
    // The stored item is not changed.
    expect(retiredFlag(tasks[1]!)).toBe(true);
  });

  it("keeps what each item recorded when the notes cannot be read, so the refund list still opens", async () => {
    const tasks = [item("task-1", "cn-voided")];
    await expect(withRetirementsStillStanding({ xeroObjectLink: { findMany: vi.fn(async () => { throw new Error("connection reset"); }) } } as never, tasks)).resolves.toBe(tasks);
  });
});
