import { describe, expect, it, vi } from "vitest";

import { matchesWhere } from "@/lib/__tests__/support/prisma-where";
import { findQueuedLiveCopy } from "@/lib/xero-operation-resolve-guards";
import { documentKey, documentKeys, getOperationQueueTypeHint } from "@/lib/xero-operation-queue-type-hint";
import { findResolvedSiblingSince } from "@/lib/xero-resolved-in-xero-fences";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

/** ALP-1270: a booking change's account credit note is queued under one name and retried under another, and is one document. */
const QUEUED = "booking-mod:edit_1:mod-account-credit-note:3000:v1";
const RETRIED = "booking-mod:edit_1:mod-unapplied-credit-note:3000:v1";
const share = (key: string) => key.replace("edit_1:", "edit_1:review-task:task_1:");

describe("the names one document goes by", () => {
  it("MUTATION: either name of a change's account credit note stands for both, the queued one first", () => {
    for (const key of [QUEUED, RETRIED]) {
      expect(documentKeys(key)).toEqual([QUEUED, RETRIED]);
      expect(documentKey(key)).toBe(QUEUED);
      expect(getOperationQueueTypeHint({ queueType: null, requestPayload: { creditNotes: [] }, correlationKey: key })).toBe("MODIFICATION_ACCOUNT_CREDIT_NOTE");
    }
  });

  it("MUTATION: a review task's share, whose key names its task, is never the change's own", () => {
    expect(documentKeys(share(RETRIED))).toEqual([share(QUEUED), share(RETRIED)]);
    expect(documentKeys(QUEUED)).not.toContain(documentKey(share(RETRIED)));
  });

  it.each(["booking-mod:edit_1:mod-credit-note:3000:v1", "payment:pay_1:unapplied-credit-note:5000:v1", "payment:pay_1:refund-credit-note:5000:v2", "a:constructor:b"])("%s has one name", (key) => {
    expect(documentKeys(key)).toEqual([key]);
  });
});

describe("another send of the document, whichever name it carries", () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 5, 10, 0, minute));
  const row = (id: string, correlationKey: string, over: object = {}) => ({
    id, correlationKey, entityType: "CREDIT_NOTE", operationType: "CREATE", queueType: null, status: "FAILED", lastErrorCode: "503", manuallyResolvedAt: null, xeroObjectId: null, createdAt: at(0), ...over,
  });
  const reads = (...rows: Array<ReturnType<typeof row>>) =>
    ({ xeroSyncOperation: { findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => rows.find((other) => matchesWhere(other, where)) ?? null) } }) as unknown as Parameters<typeof findResolvedSiblingSince>[1];

  it("MUTATION: the old version's Retry, resolved after a copy was queued, closes that copy; a share's does not", async () => {
    const resolved = { manuallyResolvedAt: at(5) };
    expect(await findResolvedSiblingSince(row("copy", QUEUED), reads(row("retry", RETRIED, resolved)))).toMatchObject({ id: "retry" });
    expect(await findResolvedSiblingSince(row("copy", QUEUED), reads(row("retry", share(RETRIED), resolved)))).toBeNull();
  });

  it("MUTATION: that Retry is not resolved while a copy is queued; a share's copy is no copy of it", async () => {
    expect(await findQueuedLiveCopy(row("retry", RETRIED), reads(row("copy", QUEUED, { status: "PENDING" })))).toMatchObject({ id: "copy" });
    expect(await findQueuedLiveCopy(row("retry", RETRIED), reads(row("copy", share(QUEUED), { status: "PENDING" })))).toBeNull();
  });
});
