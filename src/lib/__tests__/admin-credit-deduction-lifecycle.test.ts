import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  db: { adminCreditDeductionCorrection: { findUnique: vi.fn(), updateMany: vi.fn() }, adminCreditDeductionCorrectionLine: { update: vi.fn(), findMany: vi.fn() }, xeroSyncOperation: { findFirst: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn() }, memberCredit: { create: vi.fn(), aggregate: vi.fn() }, $transaction: vi.fn() },
  correct: vi.fn(), untouched: vi.fn(), audit: vi.fn(), complete: vi.fn(), fail: vi.fn(), link: vi.fn(), lock: vi.fn(), reverse: vi.fn(), lots: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({ prisma: mocks.db }));
vi.mock("@/lib/member-credit", () => ({ lockMemberCreditLedger: mocks.lock }));
// #4517 (M5c): each restore's journal reversal; the door itself is proved in `member-money-credit-doors.test.ts`.
vi.mock("@/lib/member-money/doors", () => ({ postMemberCreditWriteDownReversal: mocks.reverse, resolveBookingMoneyPostingContext: async () => ({ journal: "context" }) }));
vi.mock("@/lib/xero-credit-note-correction", () => ({ correctXeroCreditNote: mocks.correct, assertXeroCreditNoteCorrectionUntouched: mocks.untouched }));
vi.mock("@/lib/xero-applied-credit-lots", () => ({ loadFreeCreditLots: mocks.lots }));
vi.mock("@/lib/audit", () => ({ createAuditLog: mocks.audit }));
vi.mock("@/lib/logger", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("@/lib/xero-sync", () => ({ completeXeroSyncOperation: mocks.complete, failXeroSyncOperation: mocks.fail, upsertXeroObjectLink: mocks.link }));
vi.mock("@/lib/club-format-server", async () => ({ clubFormatValues: async () => (await import("./support/club-format-fixture")).CLUB_FORMAT_TEST }));
import { completeAdminCreditDeductionCorrection } from "@/lib/xero-admin-credit-deduction-correction";
import { cancelAdminCreditDeductionCorrection } from "@/lib/admin-credit-deduction-cancel";
const claim = { id: "operation", startedAt: new Date("2026-07-01T00:00:00Z") };
const seenAt = new Date("2026-07-01T00:00:05Z");
/** As the real helper raises it: callers key on the name and code. */
const refusal = (code: string) => Object.assign(new Error(`${code}: refused`), { name: "XeroCreditNoteCorrectionRefusal", code });
const correction = () => ({ id: "correction", requestId: "request", memberId: "member", status: "RESERVED", providerMutationStartedAt: null, request: { amountCents: -300, description: "Mistaken grant", reviewedById: "officer" }, lines: [{ id: "line", memberCreditId: "debit", sourceMemberCreditId: "lot", xeroCreditNoteId: "note", amountCents: 300, mode: "INVOICE", xeroInvoiceId: null, xeroAllocationId: null, completedAt: null as Date | null }] });
beforeEach(() => {
  vi.resetAllMocks();
  mocks.db.$transaction.mockImplementation(async (fn) => fn(mocks.db));
  mocks.db.adminCreditDeductionCorrection.findUnique.mockResolvedValue(correction());
  mocks.db.adminCreditDeductionCorrection.updateMany.mockResolvedValue({ count: 1 });
  mocks.db.xeroSyncOperation.findUnique.mockResolvedValue({ ...claim, status: "RUNNING", idempotencyKey: "stable" });
  mocks.db.xeroSyncOperation.findFirst.mockResolvedValue({ ...claim, status: "FAILED", idempotencyKey: "stable", updatedAt: seenAt });
  mocks.db.xeroSyncOperation.updateMany.mockResolvedValue({ count: 1 });
  mocks.correct.mockResolvedValue({ xeroInvoiceId: "invoice", xeroAllocationId: "allocation" });
  mocks.complete.mockResolvedValue({ id: "operation" });
  // Each note still stands in Xero for the 3.00 the app's credit from it came to, all of it free.
  mocks.untouched.mockImplementation(async ({ noteId }) => ({ noteId, number: "CN-7", voided: false, totalCents: 300 }));
  mocks.db.memberCredit.aggregate.mockResolvedValue({ _sum: { amountCents: 300 } });
  mocks.lots.mockResolvedValue(new Map([["member", { lots: ["note", "note-2"].map((xeroCreditNoteId) => ({ xeroCreditNoteId, remainingCents: 300 })) }]]));
  mocks.db.memberCredit.create.mockImplementation(async ({ data }) => ({ id: `restore-${data.amountCents}`, ...data }));
});
describe("admin deduction completion and cancellation", () => {
  it("leaves the reserve intact when Xero fails", async () => {
    mocks.correct.mockRejectedValue(new Error("reply lost"));
    await expect(completeAdminCreditDeductionCorrection({ syncOperation: claim, payload: { queueType: "ADMIN_CREDIT_DEDUCTION_CORRECTION", correctionId: "correction" } })).rejects.toThrow("reply lost");
    expect(mocks.fail).toHaveBeenCalled();
    expect(mocks.db.memberCredit.create).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });
  it("discloses completion only after winning RESERVED to COMPLETED", async () => {
    mocks.db.adminCreditDeductionCorrection.updateMany.mockResolvedValue({ count: 0 });
    await completeAdminCreditDeductionCorrection({ syncOperation: claim, payload: { queueType: "ADMIN_CREDIT_DEDUCTION_CORRECTION", correctionId: "correction" } });
    expect(mocks.audit).not.toHaveBeenCalled();
    expect(mocks.link).not.toHaveBeenCalled();
  });
  it("refuses cancel after a provider mutation may have started", async () => {
    mocks.db.adminCreditDeductionCorrection.findUnique.mockResolvedValue({ ...correction(), providerMutationStartedAt: claim.startedAt });
    await expect(cancelAdminCreditDeductionCorrection({ memberId: "member", correctionId: "correction", adminId: "officer" })).rejects.toThrow(/nothing was restored\. Retry it once\. If it fails again .* unfinished part can then be cancelled/);
    expect(mocks.db.memberCredit.create).not.toHaveBeenCalled();
  });
  it("does not restore when the worker wins the operation claim during the Xero read", async () => {
    mocks.db.xeroSyncOperation.updateMany.mockResolvedValue({ count: 0 });
    await expect(cancelAdminCreditDeductionCorrection({ memberId: "member", correctionId: "correction", adminId: "officer" })).rejects.toThrow();
    expect(mocks.db.memberCredit.create).not.toHaveBeenCalled();
  });

});

const payload = { queueType: "ADMIN_CREDIT_DEDUCTION_CORRECTION" as const, correctionId: "correction" };
const run = () => completeAdminCreditDeductionCorrection({ syncOperation: claim, payload });
const cancel = () => cancelAdminCreditDeductionCorrection({ memberId: "member", correctionId: "correction", adminId: "officer", ipAddress: "127.0.0.1" });

describe("the deduction correction worker (#5241)", () => {
  it("fences before the write, records the line, then completes, links, discloses and alerts after commit", async () => {
    const alert = vi.fn();
    mocks.complete.mockResolvedValue({ id: "operation", deferredPostCommit: alert });
    mocks.db.xeroSyncOperation.findFirst.mockResolvedValue({ id: "operation" });
    mocks.db.adminCreditDeductionCorrectionLine.findMany.mockResolvedValue([{ xeroInvoiceId: "invoice" }, { xeroInvoiceId: null }]);
    mocks.correct.mockImplementation(async (input) => {
      await input.beforeMutation();
      return { xeroInvoiceId: "invoice", xeroAllocationId: "allocation" };
    });
    await run();
    expect(mocks.correct).toHaveBeenCalledWith(expect.objectContaining({
      noteId: "note", cents: 300, mode: "INVOICE", keyBase: "stable", reference: "Credit deduction request / note",
    }));
    expect(mocks.db.adminCreditDeductionCorrection.updateMany).toHaveBeenNthCalledWith(1, expect.objectContaining({
      where: { id: "correction", status: "RESERVED" }, data: { providerMutationStartedAt: expect.any(Date) },
    }));
    expect(mocks.db.adminCreditDeductionCorrectionLine.update).toHaveBeenCalledWith({
      where: { id: "line" }, data: { xeroInvoiceId: "invoice", xeroAllocationId: "allocation", completedAt: expect.any(Date) },
    });
    expect(mocks.link).toHaveBeenCalledTimes(1);
    expect(mocks.link).toHaveBeenCalledWith(expect.objectContaining({ xeroObjectId: "invoice", role: "CREDIT_DEDUCTION_CORRECTION" }), { store: mocks.db });
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({
      action: "member.credit.deduction.xero_correction.complete", targetId: "member", memberId: "officer",
      memberDisclosure: expect.objectContaining({ visibility: "member-facing", text: expect.stringContaining("Mistaken grant") }),
    }), mocks.db);
    expect(mocks.complete).toHaveBeenCalledWith(claim, {}, { store: mocks.db });
    expect(alert).toHaveBeenCalledTimes(1);
    expect(mocks.fail).not.toHaveBeenCalled();
  });

  it("names the officer who holds the approval when it completes, not the one read before the Xero calls (ALP-1236)", async () => {
    mocks.db.xeroSyncOperation.findFirst.mockResolvedValue({ id: "operation" });
    mocks.db.adminCreditDeductionCorrectionLine.findMany.mockResolvedValue([]);
    mocks.correct.mockImplementation(async () => {
      mocks.db.adminCreditDeductionCorrection.findUnique.mockResolvedValue({ ...correction(), request: { ...correction().request, reviewedById: "officer-kept" } });
      return { xeroInvoiceId: "invoice", xeroAllocationId: "allocation" };
    });
    await run();
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ memberId: "officer-kept" }), mocks.db);
  });

  it("skips a line Xero already confirmed and still completes", async () => {
    mocks.db.adminCreditDeductionCorrection.findUnique.mockResolvedValue({ ...correction(), lines: [{ ...correction().lines[0], completedAt: new Date() }] });
    mocks.db.adminCreditDeductionCorrectionLine.findMany.mockResolvedValue([]);
    await run();
    expect(mocks.correct).not.toHaveBeenCalled();
    expect(mocks.complete).toHaveBeenCalled();
  });

  it("writes nothing to Xero once its claim is no longer the running one", async () => {
    mocks.db.xeroSyncOperation.findUnique.mockResolvedValue({ ...claim, status: "SUCCEEDED", idempotencyKey: "stable" });
    await run();
    expect(mocks.correct).not.toHaveBeenCalled();
    expect(mocks.complete).not.toHaveBeenCalled();
  });

  it.each([
    ["a missing correction", () => mocks.db.adminCreditDeductionCorrection.findUnique.mockResolvedValue(null), /not found/],
    ["a cancelled correction", () => mocks.db.adminCreditDeductionCorrection.findUnique.mockResolvedValue({ ...correction(), status: "CANCELLED", cancelledAt: seenAt }), /cancelled/],
    ["a correction ended with its unfinished line given back (#5551)", () => mocks.db.adminCreditDeductionCorrection.findUnique.mockResolvedValue({ ...correction(), status: "COMPLETED", cancelledAt: seenAt }), /cancelled/],
    ["an operation with no key", () => mocks.db.xeroSyncOperation.findUnique.mockResolvedValue({ ...claim, status: "RUNNING", idempotencyKey: null }), /idempotency key/],
  ])("fails the operation for %s", async (_name, arrange, message) => {
    arrange();
    await expect(run()).rejects.toThrow(message);
    expect(mocks.correct).not.toHaveBeenCalled();
    expect(mocks.fail).toHaveBeenCalled();
  });

  it("refuses to write when the fence finds its claim lost", async () => {
    mocks.db.xeroSyncOperation.findFirst.mockResolvedValue(null);
    mocks.correct.mockImplementation(async (input) => { await input.beforeMutation(); return { xeroInvoiceId: null, xeroAllocationId: null }; });
    await expect(run()).rejects.toThrow(/lost its claim/);
    expect(mocks.db.adminCreditDeductionCorrection.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({ data: { providerMutationStartedAt: expect.any(Date) } }));
  });

  it("refuses to write when a cancel won the correction first", async () => {
    mocks.db.xeroSyncOperation.findFirst.mockResolvedValue({ id: "operation" });
    mocks.db.adminCreditDeductionCorrection.updateMany.mockResolvedValue({ count: 0 });
    mocks.correct.mockImplementation(async (input) => { await input.beforeMutation(); return { xeroInvoiceId: null, xeroAllocationId: null }; });
    await expect(run()).rejects.toThrow(/no longer reserved/);
  });

  it("does not record a line once the correction left RESERVED", async () => {
    mocks.db.adminCreditDeductionCorrection.findUnique
      .mockResolvedValueOnce(correction())
      .mockResolvedValueOnce({ memberId: "member" })
      .mockResolvedValueOnce({ status: "CANCELLED" });
    await expect(run()).rejects.toThrow(/no longer reserved/);
    expect(mocks.db.adminCreditDeductionCorrectionLine.update).not.toHaveBeenCalled();
  });

  it("lifts the fence after an outright Xero refusal, whether or not another line completed (#5551)", async () => {
    mocks.correct.mockRejectedValue(Object.assign(new Error("Validation"), { statusCode: 400 }));
    await expect(run()).rejects.toThrow("Validation");
    expect(mocks.db.adminCreditDeductionCorrection.updateMany).toHaveBeenCalledWith({
      where: { id: "correction", status: "RESERVED", providerMutationStartedAt: { not: null } },
      data: { providerMutationStartedAt: null },
    });
  });

  it.each([429, 408, 500])("keeps the fence after a %s, which may have landed", async (statusCode) => {
    mocks.correct.mockRejectedValue(Object.assign(new Error("busy"), { statusCode }));
    await expect(run()).rejects.toThrow("busy");
    expect(mocks.db.adminCreditDeductionCorrection.updateMany).not.toHaveBeenCalled();
  });

  it("lifts nothing once an officer failed this run and a newer one holds the operation (#5551)", async () => {
    mocks.db.xeroSyncOperation.findFirst.mockResolvedValue(null);
    mocks.correct.mockRejectedValue(Object.assign(new Error("Validation"), { statusCode: 400 }));
    await expect(run()).rejects.toThrow("Validation");
    expect(mocks.db.adminCreditDeductionCorrection.updateMany).not.toHaveBeenCalled();
  });

  const fenceLift = { where: expect.objectContaining({ providerMutationStartedAt: { not: null } }), data: { providerMutationStartedAt: null } };
  it.each([
    ["Xero's own state refused the correction before this run wrote", refusal("CORRECTION_INVOICE_CHANGED")],
    ["the call was refused before anything was sent", Object.assign(new Error("daily limit"), { name: "XeroDailyLimitError", preHttp: true })],
  ])("lifts the fence when %s, so a correction that cannot finish can be cancelled", async (_name, error) => {
    mocks.correct.mockRejectedValue(error);
    await expect(run()).rejects.toThrow(error.message);
    expect(mocks.db.adminCreditDeductionCorrection.updateMany).toHaveBeenCalledWith(fenceLift);
  });

  const twoNotes = (extra: Record<string, unknown> = {}) => ({ ...correction(), ...extra, lines: [correction().lines[0], { ...correction().lines[0], id: "line-2", memberCreditId: "debit-2", xeroCreditNoteId: "note-2" }] });
  const fenceSet = expect.objectContaining({ data: { providerMutationStartedAt: expect.any(Date) } });

  it("asks Xero about every note before the first write, so one that cannot be corrected leaves all of it cancellable", async () => {
    mocks.db.adminCreditDeductionCorrection.findUnique.mockResolvedValue(twoNotes());
    mocks.db.xeroSyncOperation.findFirst.mockResolvedValue({ id: "operation" });
    mocks.correct.mockImplementation(async (input) => {
      if (input.noteId === "note-2") throw refusal("NOTE_MIXED_LINES");
      await input.beforeMutation();
      return { xeroInvoiceId: "invoice", xeroAllocationId: "allocation" };
    });
    await expect(run()).rejects.toThrow("NOTE_MIXED_LINES");
    expect(mocks.correct.mock.calls.map(([input]) => input.noteId)).toEqual(["note", "note-2"]);
    expect(mocks.db.adminCreditDeductionCorrection.updateMany).not.toHaveBeenCalledWith(fenceSet);
    expect(mocks.db.adminCreditDeductionCorrectionLine.update).not.toHaveBeenCalled();
    expect(mocks.fail).toHaveBeenCalled();
  });

  it("writes each note once after every note passed the check", async () => {
    mocks.db.adminCreditDeductionCorrection.findUnique.mockResolvedValue(twoNotes());
    mocks.db.xeroSyncOperation.findFirst.mockResolvedValue({ id: "operation" });
    mocks.db.adminCreditDeductionCorrectionLine.findMany.mockResolvedValue([]);
    const written: string[] = [];
    mocks.correct.mockImplementation(async (input) => {
      await input.beforeMutation();
      written.push(input.noteId);
      return { xeroInvoiceId: "invoice", xeroAllocationId: "allocation" };
    });
    await run();
    expect(written).toEqual(["note", "note-2"]);
    expect(mocks.db.adminCreditDeductionCorrectionLine.update).toHaveBeenCalledTimes(2);
    expect(mocks.complete).toHaveBeenCalled();
  });

  it("does not repeat the check on a retry whose earlier write may have landed", async () => {
    mocks.db.adminCreditDeductionCorrection.findUnique.mockResolvedValue(twoNotes({ providerMutationStartedAt: claim.startedAt }));
    mocks.db.adminCreditDeductionCorrectionLine.findMany.mockResolvedValue([]);
    await run();
    expect(mocks.correct).toHaveBeenCalledTimes(2);
  });

  it("keeps the fence when Xero's state refuses after this run already wrote", async () => {
    mocks.db.xeroSyncOperation.findFirst.mockResolvedValue({ id: "operation" });
    mocks.correct.mockImplementation(async (input) => { await input.beforeMutation(); throw refusal("CORRECTION_INVOICE_CHANGED"); });
    await expect(run()).rejects.toThrow("CORRECTION_INVOICE_CHANGED");
    expect(mocks.db.adminCreditDeductionCorrection.updateMany).not.toHaveBeenCalledWith(fenceLift);
  });
});

describe("a member merge while the worker runs (ALP-1206)", () => {
  /** The provider helper's one write: fence, then Xero. */
  const write = async (input: { beforeMutation: () => Promise<void> }) => {
    await input.beforeMutation();
    return { xeroInvoiceId: "invoice", xeroAllocationId: "allocation" };
  };
  /** Who holds the correction in the database now; a merge changes it. */
  let holder: string;
  /** What each transaction did, in order: the key it took, then its writes. */
  let transactions: string[][];
  const did = (what: string) => { transactions.at(-1)!.push(what); };
  beforeEach(() => {
    holder = "member";
    transactions = [];
    mocks.db.$transaction.mockImplementation(async (fn) => { transactions.push([]); return fn(mocks.db); });
    mocks.lock.mockImplementation(async (memberId: string) => did(`lock ${memberId}`));
    mocks.db.adminCreditDeductionCorrection.findUnique.mockImplementation(async ({ include }) => (include ? correction() : { memberId: holder, status: "RESERVED", request: correction().request }));
    mocks.db.adminCreditDeductionCorrection.updateMany.mockImplementation(async ({ data }) => { did(data.status ?? "fence"); return { count: 1 }; });
    mocks.db.adminCreditDeductionCorrectionLine.update.mockImplementation(async () => did("line"));
    mocks.db.adminCreditDeductionCorrectionLine.findMany.mockResolvedValue([]);
    mocks.db.xeroSyncOperation.findFirst.mockResolvedValue({ id: "operation" });
    mocks.correct.mockImplementation(write);
  });
  const noticeTargets = () => mocks.audit.mock.calls.map(([entry]) => entry.targetId);

  it("uses the member's own key, once per transaction, when no merge happens", async () => {
    await run();
    expect(transactions).toEqual([["lock member", "fence"], ["lock member", "line"], ["lock member", "COMPLETED"]]);
    expect(noticeTargets()).toEqual(["member"]);
  });

  it.each([
    ["the fence", () => mocks.correct.mockImplementation(async (input) => { holder = "survivor"; return write(input); }),
      [["lock member"], ["lock survivor", "fence"], ["lock survivor", "line"], ["lock survivor", "COMPLETED"]]],
    ["the line's result", () => mocks.correct.mockImplementation(async (input) => { const result = await write(input); holder = "survivor"; return result; }),
      [["lock member", "fence"], ["lock member"], ["lock survivor", "line"], ["lock survivor", "COMPLETED"]]],
    ["completion", () => mocks.db.adminCreditDeductionCorrectionLine.update.mockImplementation(async () => { did("line"); holder = "survivor"; }),
      [["lock member", "fence"], ["lock member", "line"], ["lock member"], ["lock survivor", "COMPLETED"]]],
  ])("writes nothing under the old key and starts a new transaction on the survivor's when a merge lands before %s", async (_step, arrange, expected) => {
    arrange();
    await run();
    expect(transactions).toEqual(expected);
    expect(noticeTargets()).toEqual(["survivor"]);
    expect(mocks.complete).toHaveBeenCalledTimes(1);
    expect(mocks.fail).not.toHaveBeenCalled();
  });

  it("gives up after three moves, writes nothing and fails the operation so it can be retried", async () => {
    let moves = 0;
    mocks.db.adminCreditDeductionCorrection.findUnique.mockImplementation(async ({ include }) => (include ? correction() : { memberId: `survivor-${++moves}` }));
    await expect(run()).rejects.toThrow(/kept changing; retry the correction/);
    expect(transactions).toEqual([["lock member"], ["lock survivor-1"], ["lock survivor-2"]]);
    expect(mocks.complete).not.toHaveBeenCalled();
    expect(mocks.fail).toHaveBeenCalledTimes(1);
  });

  it("fails the operation when the correction is gone once its key is held", async () => {
    mocks.db.adminCreditDeductionCorrection.findUnique.mockImplementation(async ({ include }) => (include ? correction() : null));
    await expect(run()).rejects.toThrow(/not found/);
    expect(transactions).toEqual([["lock member"]]);
    expect(mocks.fail).toHaveBeenCalledTimes(1);
  });
});

describe("cancelling a deduction correction (#5241)", () => {
  it("refuses before any claim when a merge moved the correction while Xero was read (ALP-1206)", async () => {
    mocks.db.adminCreditDeductionCorrection.findUnique.mockResolvedValueOnce(correction()).mockResolvedValueOnce({ memberId: "survivor" });
    await expect(cancel()).rejects.toMatchObject({ name: "MemberCreditValidationError", message: expect.stringMatching(/merged into another member.*Open the other member/) });
    expect(mocks.lock.mock.calls.map(([memberId]) => memberId)).toEqual(["member"]);
    expect(mocks.db.xeroSyncOperation.updateMany).not.toHaveBeenCalled();
    expect(mocks.db.adminCreditDeductionCorrection.updateMany).not.toHaveBeenCalled();
    expect(mocks.db.memberCredit.create).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("restores the noteless part and each note's reserve after an untouched Xero read", async () => {
    mocks.db.adminCreditDeductionCorrection.findUnique.mockResolvedValue({ ...correction(), request: { ...correction().request, amountCents: -500 } });
    await cancel();
    expect(mocks.untouched).toHaveBeenCalledWith({ noteId: "note", mode: "INVOICE", reference: "Credit deduction request / note" });
    // The claim demands the operation exactly as it was seen before Xero was read.
    expect(mocks.db.xeroSyncOperation.updateMany).toHaveBeenCalledWith({
      where: { id: "operation", status: { in: ["PENDING", "FAILED"] }, startedAt: claim.startedAt, updatedAt: seenAt },
      data: { status: "CANCELLED", completedAt: expect.any(Date) },
    });
    expect(mocks.db.adminCreditDeductionCorrection.updateMany).toHaveBeenCalledWith({
      where: { id: "correction", status: "RESERVED", providerMutationStartedAt: null },
      data: { status: "CANCELLED", cancelledById: "officer", cancelledAt: expect.any(Date) },
    });
    const rows = mocks.db.memberCredit.create.mock.calls.map(([arg]) => arg.data);
    expect(rows).toEqual([
      expect.objectContaining({ memberId: "member", amountCents: 200, type: "ADMIN_ADJUSTMENT" }),
      expect.objectContaining({ memberId: "member", amountCents: 300, type: "ADMIN_ADJUSTMENT", xeroCreditNoteId: "note", outsideSpendConvergedAt: expect.any(Date) }),
    ]);
    expect(rows[0]).not.toHaveProperty("xeroCreditNoteId");
    // #4517 (M5c): the noteless restore reverses the request's other deduction rows, which must add up to it;
    // the noted restore reverses its own reserve row.
    expect(mocks.reverse.mock.calls.map(([, , input]) => [input.restoreRowId, input.writeDowns])).toEqual([
      ["restore-200", { memberId: "member", approvalRequestId: "request", exceptRowIds: ["debit"], cents: 200 }],
      ["restore-300", { memberId: "member", rowIds: ["debit"] }],
    ]);
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: "member.credit.deduction.xero_correction.cancel", ipAddress: "127.0.0.1" }), mocks.db);
  });

  it.each([
    ["is missing", () => mocks.db.adminCreditDeductionCorrection.findUnique.mockResolvedValue(null), /not found/],
    ["belongs to another member", () => mocks.db.adminCreditDeductionCorrection.findUnique.mockResolvedValue({ ...correction(), memberId: "other" }), /not found/],
    ["has already ended", () => mocks.db.adminCreditDeductionCorrection.findUnique.mockResolvedValue({ ...correction(), status: "COMPLETED" }), /already ended/],
    ["shows a change in Xero", () => mocks.untouched.mockRejectedValue(refusal("CORRECTION_ALREADY_STARTED")), /Retry it/],
    ["has no operation", () => mocks.db.xeroSyncOperation.findFirst.mockResolvedValue(null), /operation not found/],
    ["is running", () => mocks.db.xeroSyncOperation.findFirst.mockResolvedValue({ ...claim, status: "RUNNING", updatedAt: seenAt }), /is running/],
    ["ran while Xero was being read", () => mocks.db.xeroSyncOperation.updateMany.mockResolvedValue({ count: 0 }), /ran while it was being checked/],
    ["was fenced by a worker during the read", () => mocks.db.adminCreditDeductionCorrection.updateMany.mockResolvedValue({ count: 0 }), /Retry it/],
  ])("restores nothing when the correction %s", async (_name, arrange, message) => {
    arrange();
    await expect(cancel()).rejects.toThrow(message);
    expect(mocks.db.memberCredit.create).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it.each([
    ["Xero is unreachable", Object.assign(new Error("gateway timeout"), { statusCode: 504 })],
    ["the note cannot be verified", refusal("NOTE_CHANGED_IN_XERO")],
  ])("does not tell the officer to retry, which would perform the write, when %s", async (_name, error) => {
    mocks.untouched.mockRejectedValue(error);
    const failure = await cancel().catch((caught: Error) => caught);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(/could not be checked just now/);
    expect((failure as Error).message).not.toMatch(/retry/i);
    expect(mocks.db.xeroSyncOperation.updateMany).not.toHaveBeenCalled();
    expect(mocks.db.memberCredit.create).not.toHaveBeenCalled();
  });
});

describe("cancelling the unfinished part of a correction (#5551)", () => {
  /** 2.00 noteless, 3.00 on a corrected note, 4.00 on one that is not. */
  const partDone = (second: { completedAt: Date | null } = { completedAt: null }) => ({
    ...correction(), request: { ...correction().request, amountCents: -900 },
    lines: [
      { ...correction().lines[0], completedAt: seenAt, xeroInvoiceId: "invoice" },
      { ...correction().lines[0], id: "line-2", memberCreditId: "debit-2", xeroCreditNoteId: "note-2", amountCents: 400, ...second },
    ],
  });
  beforeEach(() => mocks.db.adminCreditDeductionCorrection.findUnique.mockResolvedValue(partDone()));

  it("reads and restores only the unfinished note, and ends COMPLETED with the cancel recorded", async () => {
    await expect(cancel()).resolves.toEqual({ outcome: "part", warning: null });
    expect(mocks.untouched.mock.calls.map(([input]) => input.noteId)).toEqual(["note-2"]);
    expect(mocks.db.adminCreditDeductionCorrection.updateMany).toHaveBeenCalledWith({
      where: { id: "correction", status: "RESERVED", providerMutationStartedAt: null },
      data: { status: "COMPLETED", completedAt: expect.any(Date), cancelledById: "officer", cancelledAt: expect.any(Date) },
    });
    expect(mocks.db.memberCredit.create.mock.calls.map(([arg]) => [arg.data.amountCents, arg.data.xeroCreditNoteId])).toEqual([[400, "note-2"]]);
    expect(mocks.reverse.mock.calls.map(([, , input]) => input.writeDowns)).toEqual([{ memberId: "member", rowIds: ["debit-2"] }]);
  });

  it("links the corrected note's invoice and tells the member only the cents that stay deducted", async () => {
    await cancel();
    expect(mocks.link.mock.calls.map(([link]) => link.xeroObjectId)).toEqual(["invoice"]);
    const entries = mocks.audit.mock.calls.map(([entry]) => entry);
    expect(entries.map((entry) => entry.action)).toEqual([
      "member.credit.deduction.xero_correction.complete", "member.credit.deduction.xero_correction.partial_cancel",
    ]);
    expect(entries[0]).toMatchObject({ memberId: "officer", targetId: "member", memberDisclosure: { text: expect.stringContaining("$5.00 deducted") } });
    expect(entries[1]).toMatchObject({ category: "payment", details: expect.stringContaining("restored $4.00; $5.00 stays deducted"), metadata: { restoredCents: 400, deductedCents: 500, unbackedCents: 0 } });
    expect(entries[0].details).toMatch(/the rest was cancelled/);
    expect(entries[1]).not.toHaveProperty("memberDisclosure");
  });

  it("restores nothing when a run corrected the line after the cancel first read it", async () => {
    mocks.db.adminCreditDeductionCorrection.findUnique.mockResolvedValueOnce(partDone()).mockResolvedValue(partDone({ completedAt: seenAt }));
    await expect(cancel()).rejects.toThrow(/ran while it was being checked/);
    expect(mocks.db.memberCredit.create).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("refuses when every note is corrected and only the completion is missing", async () => {
    mocks.db.adminCreditDeductionCorrection.findUnique.mockResolvedValue(partDone({ completedAt: seenAt }));
    await expect(cancel()).rejects.toThrow(/nothing to restore. Retry it to finish/);
    expect(mocks.db.xeroSyncOperation.updateMany).not.toHaveBeenCalled();
    expect(mocks.db.adminCreditDeductionCorrection.updateMany).not.toHaveBeenCalled();
  });
});

describe("credit a cancel finds with nothing behind it in Xero (#5551)", () => {
  /** Three lines, one corrected; or one line, none corrected. */
  const arrange = (part: boolean) => mocks.db.adminCreditDeductionCorrection.findUnique.mockResolvedValue(part
    ? { ...correction(), request: { ...correction().request, amountCents: -900 }, lines: [
      { ...correction().lines[0], id: "done", xeroCreditNoteId: "note-0", completedAt: seenAt },
      correction().lines[0], { ...correction().lines[0], id: "line-2", memberCreditId: "debit-2", xeroCreditNoteId: "note-2" },
    ] }
    : correction());
  const reads = (...readings: Array<{ voided?: boolean; totalCents?: number | null; number?: string | null }>) => readings.forEach((reading, index) =>
    mocks.untouched.mockResolvedValueOnce({ noteId: index ? "note-2" : "note", number: "CN-7", voided: false, totalCents: 300, ...reading }));
  const cancelEntry = () => mocks.audit.mock.calls.map(([entry]) => entry).find((entry) => entry.action.endsWith("cancel"));

  it.each([
    ["whole", "voided", { voided: true }, 300, "When Xero was checked, credit note CN-7 was voided, so $3.00 of this member's credit has nothing behind it in Xero. If the member should not keep it, request a deduction of all $3.00 still left on that note, not only what was just given back."],
    ["part", "voided", { voided: true }, 300, "credit note CN-7 was voided, so $3.00 of"],
    ["whole", "edited down", { totalCents: 100 }, 200, "When Xero was checked, credit note CN-7 was for only $1.00, so $2.00 of this member's credit has nothing behind it in Xero. Ask for the note to be put back to $3.00 in Xero. If the member should not keep the $2.00, then request a deduction of it."],
    ["part", "edited down", { totalCents: 100 }, 200, "credit note CN-7 was for only $1.00, so $2.00 of"],
    ["whole", "voided, with no number sent", { voided: true, number: null }, 300, "When Xero was checked, a credit note was voided"],
  ])("a %s cancel of a note %s names the dollars, records them and still restores", async (outcome, _name, reading, cents, words) => {
    arrange(outcome === "part");
    reads(reading);
    const result = await cancel();
    expect(result.outcome).toBe(outcome);
    expect(result.warning).toContain(words);
    expect(result.warning).toMatch(/Ask the treasurer before the member spends it\. The Refunds & Credits guide has the steps\.$/);
    expect(mocks.db.memberCredit.create).toHaveBeenCalledTimes(outcome === "part" ? 2 : 1);
    expect(mocks.untouched).toHaveBeenCalledTimes(outcome === "part" ? 2 : 1);
    expect(cancelEntry()).toMatchObject({ details: expect.stringContaining(`$${cents / 100}.00 of the member's credit had nothing behind it there.`), metadata: { correctionId: "correction", unbackedCents: cents } });
  });

  it.each([
    ["the total is what the app's credit came to, however much was used", { totalCents: 300 }],
    ["the note is for more than the app's credit", { totalCents: 500 }],
    ["Xero sent no exact total", { totalCents: null }],
  ])("says nothing when %s", async (_name, reading) => {
    reads(reading);
    expect(await cancel()).toEqual({ outcome: "whole", warning: null });
    expect(cancelEntry()).toMatchObject({ details: "Cancelled the untouched Xero correction and restored its reserved credit.", metadata: { unbackedCents: 0 } });
  });

  it("counts only credit the member can still spend, and says nothing when none is left", async () => {
    reads({ voided: true });
    mocks.lots.mockResolvedValue(new Map([["member", { lots: [{ xeroCreditNoteId: "note", remainingCents: 50 }, { xeroCreditNoteId: "note", remainingCents: 70 }, { xeroCreditNoteId: "other", remainingCents: 900 }] }]]));
    expect((await cancel()).warning).toContain("so $1.20 of");
    reads({ voided: true });
    mocks.lots.mockResolvedValue(new Map());
    expect((await cancel()).warning).toBeNull();
  });

  it("names each note of several and adds them up for the audit entry", async () => {
    arrange(true);
    reads({ voided: true }, { totalCents: 100, number: "CN-8" });
    const { warning } = await cancel();
    expect(warning).toMatch(/CN-7 was voided, so \$3\.00 .* When Xero was checked, credit note CN-8 was for only \$1\.00, so \$2\.00 /);
    expect(warning!.match(/Ask the treasurer/g)).toHaveLength(1);
    expect(cancelEntry()).toMatchObject({ metadata: { unbackedCents: 500 } });
  });
});
