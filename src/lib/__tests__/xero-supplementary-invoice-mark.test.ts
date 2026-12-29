/**
 * ALP-1179 (`INV-PAY-183`): what an officer's mark of a supplementary invoice's
 * attempt compares, and in what order it works. The same mark raced against real
 * retries, through its routes, is in `xero-supplementary-invoice-races.realdb.test.ts`.
 */
import type { XeroSyncOperation } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const world = vi.hoisted(() => ({
  attempts: [] as Record<string, unknown>[],
  requeues: [] as Record<string, unknown>[],
  steps: [] as string[],
  lock: vi.fn(),
  committed: vi.fn(),
}));
vi.mock("@/lib/prisma", () => {
  const shareOf = (change: string) => ({
    version: 1, guestMemberId: null, bookingCheckIn: "2026-08-01", bookingCheckOut: "2026-08-03", bookingModificationId: change,
    occurrence: { bookingId: "booking-1", bookingGuestId: "guest-1", cause: "NO_STORED_NIGHT_PRICES", surrenderedNightDates: [], addedNightDates: ["2026-08-02"], storedEvidence: { guestTotalCents: null, nightPrices: [] } },
  });
  const tx = {
    $executeRaw: async (sql: TemplateStringsArray) => { world.steps.push(sql.join("?")); return 0; },
    xeroSyncOperation: {
      findMany: async ({ where }: { where: { operationType: string; correlationKey: { in: string[] } } }) =>
        world.requeues.filter((row) => row.operationType === where.operationType && where.correlationKey.in.includes(row.correlationKey as string)).map((row) => ({ ...row })),
    },
    manualRefundTask: {
      findMany: async () => [{ id: "share-1", reviewContext: shareOf("edit-1") }, { id: "share-9", reviewContext: shareOf("edit-9") }],
      findUnique: async ({ where }: { where: { id: string } }) => ({ reviewContext: where.id === "share-1" ? shareOf("edit-1") : null }),
    },
  };
  return { prisma: { ...tx, $transaction: async (run: (client: typeof tx) => Promise<unknown>) => { const answer = await run(tx); world.committed(); return answer; } } };
});
vi.mock("@/lib/xero-supplementary-invoice-enqueue", () => ({ lockSupplementaryInvoiceAnchors: world.lock }));
vi.mock("@/lib/xero-supplementary-invoice-attempts", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/xero-supplementary-invoice-attempts");
  const bills = (row: Record<string, unknown>) => actual.billedChangeIdsOfPayload(row.localId as string, row.requestPayload);
  return {
    ...actual,
    readSupplementaryInvoiceAttempts: async (_db: unknown, { changeIds }: { changeIds: readonly string[] }) => {
      world.steps.push("look");
      return { rows: world.attempts.filter((row) => bills(row).some((id) => changeIds.includes(id))).map((row) => ({ ...row })), links: [], billedChangeIds: bills };
    },
  };
});

import { primaryInvoiceGapPayload } from "@/lib/additional-capture-receipt-payload";
import { buildXeroOperationRequeueCorrelationKey } from "@/lib/xero-operation-queue";
import { markSupplementaryInvoiceAttempt, readAttemptsBeside } from "@/lib/xero-supplementary-invoice-mark";

const at = (minute: number) => new Date(Date.UTC(2026, 5, 30, 0, minute));
const attempt = (id: string, over: Partial<XeroSyncOperation> = {}) => {
  const row = { id, direction: "OUTBOUND", entityType: "INVOICE", operationType: "CREATE", status: "FAILED", localModel: "BookingModification", localId: "edit-1", correlationKey: "ninety", requestPayload: {}, startedAt: at(0), completedAt: at(1), ...over } as XeroSyncOperation;
  world.attempts.push(row as never);
  return row;
};
const requeueOf = (id: string, over: Record<string, unknown> = {}) =>
  world.requeues.push({ id: `requeue-${id}`, operationType: "REQUEUE", correlationKey: buildXeroOperationRequeueCorrelationKey(id), status: "PENDING", startedAt: null, completedAt: null, ...over });

type Says = "one-request" | "made-by-hand";
const both = ["one-request", "made-by-hand"] as const;
const write = vi.fn(async () => true);
const mark = async (operation: XeroSyncOperation, says: Says, beforeItBegins = () => {}) => {
  const beside = await readAttemptsBeside(operation);
  beforeItBegins();
  return markSupplementaryInvoiceAttempt(operation, beside, { says, write });
};
/** What another writer commits while the mark waits for the keys. */
const whileItWaits = (change: () => void) => world.lock.mockImplementation(async () => { world.steps.push("keys"); change(); });

beforeEach(() => {
  world.attempts.length = 0;
  world.requeues.length = 0;
  world.steps.length = 0;
  world.committed.mockReset();
  whileItWaits(() => {});
  write.mockReset().mockImplementation(async () => { world.steps.push("write"); return true; });
});

it.each(both)("MUTATION: %s takes the keys of every change the invoice bills, writes, and looks last", async (says) => {
  const row = attempt("combined", { requestPayload: primaryInvoiceGapPayload({ coveredCaptures: [], billedChangeIds: ["edit-1", "edit-2"] }) as never });
  await expect(mark(row, says)).resolves.toEqual({ outcome: "marked" });
  expect(world.lock).toHaveBeenCalledWith(expect.anything(), { bookingId: "", billedChangeIds: ["edit-1", "edit-2"], mayRecordUnnamedCapture: false });
  // A look at the shares' own invoices follows the look at the change's.
  expect(world.steps.filter((step, at) => step !== world.steps[at - 1]).slice(-4)).toEqual(["look", "keys", "write", "look"]);
  expect(world.committed).toHaveBeenCalledTimes(1);
});

it("MUTATION: a mark that names an invoice takes lock(1) before the changes' keys, and no other mark takes it (ALP-1198)", async () => {
  const LOCK1 = "SELECT pg_advisory_xact_lock(1)";
  const row = attempt("clicked");
  await expect(mark(row, "made-by-hand")).resolves.toEqual({ outcome: "marked" });
  expect(world.steps).not.toContain(LOCK1);
  const beside = await readAttemptsBeside(row);
  world.steps.length = 0;
  await expect(markSupplementaryInvoiceAttempt(row, beside, { says: "made-by-hand", namesAnInvoice: true, write })).resolves.toEqual({ outcome: "marked" });
  expect(world.steps[0]).toBe(LOCK1);
  expect(world.steps.filter((step) => step === LOCK1 || step === "keys")).toEqual([LOCK1, "keys"]);
});

it.each(both)("MUTATION: %s of one share's own invoice takes the key of its booking change too (ALP-1225)", async (says) => {
  await expect(mark(attempt("share", { localModel: "ManualRefundTask", localId: "share-1" }), says)).resolves.toEqual({ outcome: "marked" });
  expect(world.lock).toHaveBeenCalledWith(expect.anything(), { bookingId: "", billedChangeIds: ["share-1", "edit-1"], mayRecordUnnamedCapture: false });
});

it.each(both)("MUTATION: %s of a row that had moved is lost, whatever stands beside it", async (says) => {
  const row = attempt("clicked");
  attempt("running", { status: "RUNNING" });
  write.mockResolvedValue(false);
  await expect(mark(row, says)).resolves.toEqual({ outcome: "lost" });
});

describe("a send that may still go", () => {
  it.each([
    ["PENDING", "one-request", true], ["RUNNING", "one-request", true], ["WAITING_PAYMENT", "one-request", false], ["FAILED", "one-request", false],
    ["PENDING", "made-by-hand", true], ["RUNNING", "made-by-hand", true], ["WAITING_PAYMENT", "made-by-hand", true], ["FAILED", "made-by-hand", false],
  ] as const)("MUTATION: another row of the same invoice is %s, for %s: refused %s", async (status, says, refused) => {
    const row = attempt("clicked");
    attempt("other", { status });
    await expect(mark(row, says)).resolves.toEqual(refused ? { outcome: "overtaken", beside: expect.objectContaining({ id: "other" }) } : { outcome: "marked" });
    // Thrown out of the transaction, so what was written rolls back.
    expect(world.committed).toHaveBeenCalledTimes(refused ? 0 : 1);
  });

  it("MUTATION: another amount for the same change stops only a resolve, and another change's invoice stops neither", async () => {
    const row = attempt("clicked");
    attempt("elsewhere", { status: "RUNNING", localId: "edit-9" });
    for (const says of both) await expect(mark(row, says)).resolves.toEqual({ outcome: "marked" });
    attempt("larger", { status: "RUNNING", correlationKey: "one-twenty" });
    await expect(mark(row, "one-request")).resolves.toEqual({ outcome: "marked" });
    await expect(mark(row, "made-by-hand")).resolves.toMatchObject({ outcome: "overtaken", beside: { id: "larger" } });
  });

  it("MUTATION: a share of the same change on an invoice of its own stops only a resolve, and another change's share stops neither (ALP-1225)", async () => {
    // No key of its own, so only what the mark says keeps the share out of `one-request`.
    const row = attempt("clicked", { correlationKey: null });
    attempt("other-share", { status: "PENDING", localModel: "ManualRefundTask", localId: "share-9" });
    for (const says of both) await expect(mark(row, says)).resolves.toEqual({ outcome: "marked" });
    attempt("share", { status: "PENDING", localModel: "ManualRefundTask", localId: "share-1", correlationKey: "thirty" });
    await expect(mark(row, "one-request")).resolves.toEqual({ outcome: "marked" });
    await expect(mark(row, "made-by-hand")).resolves.toMatchObject({ outcome: "overtaken", beside: { id: "share" } });
  });

  it("MUTATION: a row that never said its key is held to every attempt of its change, since its retry's row has a key and it has none", async () => {
    const row = attempt("clicked", { correlationKey: null });
    attempt("elsewhere", { status: "RUNNING", localId: "edit-9" });
    for (const says of both) await expect(mark(row, says)).resolves.toEqual({ outcome: "marked" });
    attempt("its-retry", { status: "RUNNING", correlationKey: "ninety" });
    for (const says of both) await expect(mark(row, says)).resolves.toMatchObject({ outcome: "overtaken", beside: { id: "its-retry" } });
  });

  it.each(both)("MUTATION: %s is refused beside a queued Retry of any row it covers, and not by one that ended before", async (says) => {
    const row = attempt("clicked");
    attempt("sibling");
    requeueOf("sibling", { status: "SUCCEEDED", startedAt: at(1), completedAt: at(2) });
    await expect(mark(row, says)).resolves.toEqual({ outcome: "marked" });
    requeueOf("sibling", { id: "going" });
    await expect(mark(row, says)).resolves.toMatchObject({ outcome: "overtaken", beside: { id: "going" } });
  });
});

describe("what changed while the mark waited", () => {
  it.each([
    ["started again", { startedAt: at(5) }],
    ["finished again", { completedAt: at(6) }],
    ["billed", { status: "SUCCEEDED" }],
  ])("MUTATION: a sibling %s", async (_name, moved) => {
    const row = attempt("clicked");
    attempt("sibling");
    whileItWaits(() => Object.assign(world.attempts[1]!, moved));
    for (const says of both) {
      Object.assign(world.attempts[1]!, { status: "FAILED", startedAt: at(0), completedAt: at(1) });
      await expect(mark(row, says)).resolves.toMatchObject({ outcome: "overtaken", beside: { id: "sibling" } });
    }
  });

  it.each(both)("MUTATION: %s is refused for a whole attempt, or a whole queued Retry, that began and ended", async (says) => {
    const row = attempt("clicked");
    whileItWaits(() => { if (world.attempts.length === 1) attempt("began-and-ended"); });
    await expect(mark(row, says)).resolves.toMatchObject({ outcome: "overtaken", beside: { id: "began-and-ended" } });
    whileItWaits(() => { if (world.requeues.length === 0) requeueOf("clicked", { status: "FAILED", startedAt: at(5), completedAt: at(6) }); });
    await expect(mark(row, says)).resolves.toMatchObject({ outcome: "overtaken", beside: { id: "requeue-clicked" } });
  });

  it.each(both)("MUTATION: %s is refused for a sibling, or a queued Retry, that ran whole after the route's read and before the mark began", async (says) => {
    const row = attempt("clicked");
    attempt("sibling");
    await expect(mark(row, says, () => Object.assign(world.attempts[1]!, { startedAt: at(5), completedAt: at(6) }))).resolves.toMatchObject({ outcome: "overtaken", beside: { id: "sibling" } });
    await expect(mark(row, says, () => { attempt("its-retry", { startedAt: at(7), completedAt: at(8) }); })).resolves.toMatchObject({ outcome: "overtaken", beside: { id: "its-retry" } });
    await expect(mark(row, says, () => { requeueOf("sibling", { status: "SUCCEEDED", startedAt: at(9), completedAt: at(9) }); })).resolves.toMatchObject({ outcome: "overtaken", beside: { id: "requeue-sibling" } });
  });

  it("reads nothing beside a row that is no supplementary invoice's", async () => {
    await expect(readAttemptsBeside(attempt("note", { entityType: "CREDIT_NOTE" }))).resolves.toEqual([]);
    expect(world.steps).toEqual([]);
  });

  it.each(both)("MUTATION: %s is held to the row as the route read it: one repaired and failed again since is refused", async (says) => {
    const asRead = attempt("clicked", { status: "PARTIAL" });
    world.attempts[0] = { ...asRead, startedAt: at(5), completedAt: at(6) };
    await expect(mark(asRead, says)).resolves.toMatchObject({ outcome: "overtaken", beside: { id: "clicked" } });
  });

  it.each(both)("MUTATION: %s is not stopped by another officer's mark", async (says) => {
    const row = attempt("clicked");
    attempt("sibling");
    whileItWaits(() => Object.assign(world.attempts[1]!, { replayable: false, manuallyResolvedAt: at(5), updatedAt: at(5) }));
    await expect(mark(row, says)).resolves.toEqual({ outcome: "marked" });
  });
});

it("MUTATION: any other failure is thrown, never read as a retry beside the mark", async () => {
  write.mockRejectedValue(new Error("audit insert failed"));
  await expect(mark(attempt("clicked"), "one-request")).rejects.toThrow("audit insert failed");
});
