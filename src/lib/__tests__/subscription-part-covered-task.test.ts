import type { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { matchesWhere, type WhereInput } from "./support/prisma-where";

/**
 * ALP-1396 (`INV-MONEY-062`): the officer's task about a voided family bill covered only
 * in part. Its rows are in memory; when it is raised is `subscription-void-cover-settle.test.ts`,
 * and each instruction is followed to its end in `subscription-void-cover.realdb.test.ts`.
 */
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/club-format-settings", () => ({ getClubFormat: vi.fn() }));

import { redactSensitiveText } from "@/lib/redact-sensitive-json";
import { chargesWithOpenPartCoveredTask, closePartCoveredTasks, partCoveredMessage, raisePartCoveredTask } from "@/lib/subscription-part-covered-task";
import { explainXeroFailure } from "@/lib/xero-failure-explanation";
import { resolutionLabel } from "@/lib/xero-operation-resolution";

type Row = Record<string, unknown>;
let rows: Row[];
const matching = (where: object) => rows.filter((row) => matchesWhere(row, where as WhereInput, { label: "review task", column: () => true }));
const tx = { xeroSyncOperation: {
  findMany: async ({ where }: { where: object }) => matching(where),
  findFirst: async ({ where }: { where: object }) => matching(where)[0] ?? null,
  create: async ({ data }: { data: Row }) => { rows.push({ id: `task-${rows.length + 1}`, manuallyResolvedAt: null, manuallyResolvedById: null, manuallyResolvedReason: null, ...data }); return rows.at(-1); },
  updateMany: async ({ where, data }: { where: object; data: Row }) => { const found = matching(where); for (const row of found) Object.assign(row, data); return { count: found.length }; },
} } as unknown as Prisma.TransactionClient;
const bill = { chargeId: "c", seasonYear: 2026, invoice: { id: "inv", number: "INV-0202" }, missing: 1 };
const isOpen = () => rows.map((row) => row.manuallyResolvedAt === null);

beforeEach(() => { rows = []; });

describe("the task about a family bill covered only in part", () => {
  it("is raised once, as a finding nothing can retry", async () => {
    expect([await raisePartCoveredTask(tx, bill), await raisePartCoveredTask(tx, bill)]).toEqual([true, false]);
    expect(rows).toEqual([expect.objectContaining({ entityType: "REVIEW", status: "FAILED", replayable: false, localId: "c", lastErrorCode: "VOIDED_FAMILY_BILL_PART_COVERED", correlationKey: "voided-family-bill-part-covered:c" })]);
  });

  it("says how many are left while it is open, and is neither raised again nor moved in the list", async () => {
    await raisePartCoveredTask(tx, { ...bill, missing: 2 });
    const raised = { ...rows[0]! };
    expect(raised.lastErrorMessage).toContain("found none for 2 members who are");
    vi.useFakeTimers({ now: new Date("2026-07-05T00:00:00.000Z"), toFake: ["Date"] });
    try {
      expect(await raisePartCoveredTask(tx, bill)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
    expect(rows).toEqual([{ ...raised, lastErrorMessage: expect.stringContaining("found none for 1 member who is still") }]);
    // Nothing new to say, nothing written.
    const updateMany = vi.spyOn(tx.xeroSyncOperation, "updateMany");
    expect(await raisePartCoveredTask(tx, bill)).toBe(false);
    expect(updateMany).not.toHaveBeenCalled();
    updateMany.mockRestore();
  });

  it("is closed by the app, only this bill's, says so, and opens again if the debt returns", async () => {
    await raisePartCoveredTask(tx, bill);
    await raisePartCoveredTask(tx, { ...bill, chargeId: "d" });
    await closePartCoveredTasks(tx, ["c"], "it is no longer owed.");
    expect(isOpen()).toEqual([false, true]);
    expect(rows[0]).toMatchObject({ manuallyResolvedById: null, manuallyResolvedReason: "The app closed this task itself: it is no longer owed." });
    expect(resolutionLabel(rows[0]!.manuallyResolvedReason as string)).toBe("Closed by the app, not by a person");
    expect(await raisePartCoveredTask(tx, { ...bill, missing: 2 })).toBe(true);
    expect([rows.length, isOpen()]).toEqual([2, [true, true]]);
    expect(rows[0]!.lastErrorMessage).toContain("2 members who are still with the club");
  });

  it("stays as an officer left it, whatever the app finds later", async () => {
    await raisePartCoveredTask(tx, bill);
    const answer = { manuallyResolvedAt: new Date(0), manuallyResolvedById: "officer", manuallyResolvedReason: "Left as it is" };
    Object.assign(rows[0]!, answer);
    await closePartCoveredTasks(tx, ["c"], "it is no longer owed.");
    // Nor are its words changed, once it is answered.
    expect(await raisePartCoveredTask(tx, { ...bill, missing: 2 })).toBe(false);
    expect(rows[0]!.lastErrorMessage).toContain("found none for 1 member who is");
    // Even one who typed the app's own words.
    Object.assign(rows[0]!, { manuallyResolvedReason: "The app closed this task itself, I think" });
    expect(await raisePartCoveredTask(tx, bill)).toBe(false);
    expect(rows[0]).toMatchObject({ ...answer, manuallyResolvedReason: "The app closed this task itself, I think" });
  });

  it("stays closed where it was not the app that closed it, though no officer is named on it", async () => {
    await raisePartCoveredTask(tx, bill);
    // As when that officer's record is gone.
    const answer = { manuallyResolvedAt: new Date(0), manuallyResolvedById: null, manuallyResolvedReason: "Ann's invoice is on its way" };
    Object.assign(rows[0]!, answer);
    expect(await raisePartCoveredTask(tx, bill)).toBe(false);
    expect(rows[0]).toMatchObject(answer);
  });

  it("says which bills have one open", async () => {
    for (const chargeId of ["c", "d"]) await raisePartCoveredTask(tx, { ...bill, chargeId });
    await closePartCoveredTasks(tx, ["c"], "it is no longer owed.");
    expect([...await chargesWithOpenPartCoveredTask(tx, ["c", "d", "e"])]).toEqual(["d"]);
  });

  it("closing for no bill, or looking for none, asks nothing", async () => {
    await expect(chargesWithOpenPartCoveredTask({} as never, [])).resolves.toEqual(new Set());
    await expect(closePartCoveredTasks({} as never, [], "nothing")).resolves.toBeUndefined();
  });

  it("the officer reads what to do, whole, with no member named and nothing to retry", () => {
    for (const [number, shown] of [["INV-0202", "INV-0202"], ["INV-021234567", "6d1f2a0e-3b7c-4f58-9a41-0c5e8b7d9f12"]] as const) {
      const message = partCoveredMessage({ invoice: { id: "6d1f2a0e-3b7c-4f58-9a41-0c5e8b7d9f12", number }, missing: 3 });
      expect(redactSensitiveText(message)).toBe(message);
      expect(message).toContain(`${shown} was for a family`);
      expect(message).toContain("found none for 3 members who are still with the club");
      // Works for every kind of fee; Subscription billing only for a per-member one.
      expect(message).toContain("raise an invoice in Xero on that member's own Xero contact, which must be linked to them in the app,");
      expect(message).toContain("With a per-member fee you can bill them in Subscription billing instead");
      const explained = explainXeroFailure({ code: "VOIDED_FAMILY_BILL_PART_COVERED", message, entityType: "REVIEW" });
      expect(explained).toMatchObject({ kind: "VOIDED_BILL_PART_COVERED", whatItMeans: message });
      expect(explained.nextStep).toContain("nothing to retry");
    }
  });
});
