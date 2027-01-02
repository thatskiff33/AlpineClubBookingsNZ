/**
 * Real-PostgreSQL proof for #5241: an officer's deduction of credit that has a
 * Xero credit note reserves the cents under the member's credit-ledger lock and
 * corrects the note through the outbox handler, against the stateful Xero fake.
 * After completion the app's free credit on the note equals Xero's remaining
 * credit to the cent; a failure part-way keeps the cents reserved; a retry after
 * a lost reply applies the correction once; and racing writers leave one outcome.
 * ALP-1206: a member merge between the worker's Xero calls moves the correction to
 * the surviving member, and the worker then takes the surviving member's key.
 * #5551: with one of two notes corrected, a cancel gives back the other's cents only, once.
 *
 *   RUN_CONCURRENCY_RACE_TESTS=1 \
 *   CONCURRENCY_RACE_DATABASE_URL=postgresql://user:pass@127.0.0.1:55442/concurrency_race_1881 \
 *   pnpm exec vitest run src/lib/__tests__/admin-credit-deduction-correction.realdb.test.ts
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CreditNote, LineAmountTypes } from "xero-node";
import { XeroFake } from "@/test/providers/xero-fake";
import { xeroTransport } from "@/test/providers/xero-transport";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import type { SuiteEnvironmentRoleDeclaration } from "./helpers/environment-role";
import { arrivingWhilePaused, clearPauses, expectFulfilled, gate, holdInAnotherSession, previewMerge, settledOrBlockedBy } from "./support/member-merge-race";
import { raiseRaceTransactionBudget } from "./support/race-lock-waits";

vi.mock("@/lib/xero-api-usage", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-api-usage")),
  recordXeroApiUsage: async () => undefined,
  xeroDailyBudgetAllowsDeferrableCall: async () => true,
}));

// The approval kicks the outbox after commit; each test runs the worker itself instead.
vi.mock("@/lib/xero-operation-outbox", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-operation-outbox")),
  kickQueuedXeroOutboxOperationsIfConnected: async () => undefined,
}));

/** Passthroughs that let a merge race reach points the Xero fake cannot. */
const seam = vi.hoisted(() => ({
  /** Runs once when the worker reads the club's formats: after its first read of the correction, before any transaction. */
  onClubFormat: null as (() => Promise<void>) | null,
  /** How often a member merge found one of the two members' credit keys taken. */
  mergeFoundKeyBusy: 0,
  /** Where a case can pause a merge: straight after it takes both members' credit keys. */
  MERGE_HOLDS_KEYS: "member-merge-holds-credit-keys",
}));
vi.mock("@/lib/club-format-server", async (importOriginal) => {
  const real = (await importOriginal()) as typeof import("@/lib/club-format-server");
  return {
    ...real,
    clubFormatValues: async () => {
      const once = seam.onClubFormat;
      seam.onClubFormat = null;
      await once?.();
      return real.clubFormatValues();
    },
  };
});
vi.mock("@/lib/member-credit-ledger-lock", async (importOriginal) => {
  const real = (await importOriginal()) as typeof import("@/lib/member-credit-ledger-lock");
  const { pauseIn } = await import("./support/member-merge-race");
  return {
    ...real,
    tryLockMemberCreditLedgers: async (...args: Parameters<typeof real.tryLockMemberCreditLedgers>) => {
      try {
        await real.tryLockMemberCreditLedgers(...args);
      } catch (error) {
        if (error instanceof real.MemberCreditLedgerBusyError) seam.mergeFoundKeyBusy += 1;
        throw error;
      }
      await pauseIn(seam.MERGE_HOLDS_KEYS, args[1]);
    },
  };
});

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const MEMBER = "race-5241-member";
/** The member MEMBER is merged into (ALP-1206). */
const SURVIVOR = "race-5241-survivor";
const HOLDERS = [MEMBER, SURVIVOR];
const REQUESTER = "race-5241-requester";
const APPROVER = "race-5241-approver";
const SECOND_APPROVER = "race-5241-approver-2";
const PEOPLE = [...HOLDERS, REQUESTER, APPROVER, SECOND_APPROVER];

let db: (typeof import("@/lib/prisma"))["prisma"];
let credit: typeof import("@/lib/member-credit");
let worker: typeof import("@/lib/xero-admin-credit-deduction-correction");
let cancel: typeof import("@/lib/admin-credit-deduction-cancel");
let lots: typeof import("@/lib/xero-applied-credit-lots");
let mirror: typeof import("@/lib/xero-credit-note-mirror");
let claim: typeof import("@/lib/xero-operation-claim");
let override: typeof import("@/lib/xero-test-client-override");
let resetRateLimits: () => void;
let harnessRole: SuiteEnvironmentRoleDeclaration | undefined;

(RUN ? describe : describe.skip)("#5241: deducting credit that has a Xero note - real PostgreSQL", { timeout: 60_000 }, () => {
  let fake: XeroFake;
  let session: ReturnType<typeof xeroTransport>;
  let contactId: string;
  let sequence = 0;

  async function clean() {
    const corrections = await db.adminCreditDeductionCorrection.findMany({ where: { memberId: { in: HOLDERS } }, select: { id: true } });
    const ids = corrections.map((c) => c.id);
    await db.adminCreditDeductionCorrectionLine.deleteMany({ where: { correctionId: { in: ids } } });
    await db.xeroObjectLink.deleteMany({ where: { localModel: "AdminCreditDeductionCorrection", localId: { in: ids } } });
    await db.xeroSyncOperation.deleteMany({ where: { localModel: "AdminCreditDeductionCorrection", localId: { in: ids } } });
    await db.adminCreditDeductionCorrection.deleteMany({ where: { id: { in: ids } } });
    await db.memberCredit.deleteMany({ where: { memberId: { in: HOLDERS } } });
    await db.adminCreditAdjustmentRequest.deleteMany({ where: { memberId: { in: HOLDERS } } });
    await db.xeroSyncCursor.deleteMany({ where: { resourceType: mirror.CREDIT_NOTE_MIRROR_CURSOR_RESOURCE } });
    await db.auditLog.deleteMany({ where: { OR: [{ memberId: { in: PEOPLE } }, { targetId: { in: HOLDERS } }, { subjectMemberId: { in: HOLDERS } }] } });
    await db.member.deleteMany({ where: { id: { in: PEOPLE } } });
  }

  /** A member holding one approved grant whose Xero note (100.00) already exists. */
  async function seedNotedGrant(cents = 10_000) {
    await clean();
    await db.member.createMany({
      data: PEOPLE.map((id) => ({ id, email: `${id}@example.invalid`, passwordHash: "x", firstName: id, lastName: "Race", role: HOLDERS.includes(id) ? "USER" : "ADMIN", ageTier: "ADULT" })),
    });
    // A member merge checks that its officer is an administrator who can sign in.
    await db.member.update({ where: { id: APPROVER }, data: { canLogin: true, accessRoles: { create: { role: "ADMIN" } } } });
    contactId = fake.createContact(`contact-${++sequence}`, "Member Race").contactID;
    const response = await session.xero.accountingApi.createCreditNotes(session.tenantId, { creditNotes: [{
      type: CreditNote.TypeEnum.ACCRECCREDIT, status: CreditNote.StatusEnum.AUTHORISED,
      contact: { contactID: contactId }, lineAmountTypes: LineAmountTypes.Inclusive,
      lineItems: [{ description: "Grant", quantity: 1, unitAmount: cents / 100, accountCode: "400", taxType: "OUTPUT2" }],
    }] });
    const noteId = response.body.creditNotes![0]!.creditNoteID!;
    const lot = await db.memberCredit.create({ data: { memberId: MEMBER, amountCents: cents, type: "ADMIN_ADJUSTMENT", description: "Grant", xeroCreditNoteId: noteId } });
    return { noteId, lotId: lot.id };
  }

  async function approvedDeduction(cents: number, approver = APPROVER) {
    const { request } = await credit.createAdminAdjustmentRequest(MEMBER, -cents, "Granted by mistake", REQUESTER, `key-${++sequence}`, null);
    return credit.reviewAdminAdjustmentRequest(MEMBER, request.id, "APPROVE", approver);
  }

  /** One outbox pass over the correction's operation, as the queue runs it. */
  async function runWorker(correctionId: string) {
    const operation = await db.xeroSyncOperation.findFirstOrThrow({ where: { localModel: "AdminCreditDeductionCorrection", localId: correctionId } });
    if (operation.status === "FAILED") await db.xeroSyncOperation.update({ where: { id: operation.id }, data: { status: "PENDING" } });
    const claimed = await claim.claimXeroSyncOperationToRunning(operation.id, { direction: "OUTBOUND" });
    if (!claimed) throw new Error("operation not claimable");
    await worker.completeAdminCreditDeductionCorrection({ syncOperation: claimed, payload: { queueType: "ADMIN_CREDIT_DEDUCTION_CORRECTION", correctionId } });
  }

  const freeOnNote = async (noteId: string, holder = MEMBER) =>
    (await lots.loadFreeCreditLots(db, [holder])).get(holder)!.lots.filter((l) => l.xeroCreditNoteId === noteId).reduce((sum, l) => sum + l.remainingCents, 0);
  const xeroNote = (noteId: string) => fake.snapshot().creditNotes.find((n) => n.creditNoteID === noteId)!;
  const correctionOf = async (requestId: string) => db.adminCreditDeductionCorrection.findUniqueOrThrow({ where: { requestId }, include: { lines: true } });

  beforeAll(async () => {
    assertSafeRaceDbUrl(DB_URL, "Credit deduction correction");
    process.env.DATABASE_URL = DB_URL;
    ({ prisma: db } = await import("@/lib/prisma"));
    const { declareEnvironmentRoleForSuite } = await import("./helpers/environment-role");
    harnessRole = declareEnvironmentRoleForSuite("non-production");
    credit = await import("@/lib/member-credit");
    worker = await import("@/lib/xero-admin-credit-deduction-correction");
    cancel = await import("@/lib/admin-credit-deduction-cancel");
    lots = await import("@/lib/xero-applied-credit-lots");
    mirror = await import("@/lib/xero-credit-note-mirror");
    claim = await import("@/lib/xero-operation-claim");
    override = await import("@/lib/xero-test-client-override");
    ({ resetXeroRateLimitStateForTests: resetRateLimits } = await import("@/lib/xero-api-client"));
  });

  beforeEach(() => {
    seam.mergeFoundKeyBusy = 0;
    fake = new XeroFake();
    session = xeroTransport(fake);
    override.setXeroClientForTests(session);
  });

  afterEach(() => {
    seam.onClubFormat = null;
    override.resetXeroClientForTests();
    resetRateLimits();
  });

  afterAll(async () => {
    try {
      if (typeof db !== "undefined") {
        await clean();
        await db.$disconnect().catch(() => {});
      }
    } finally {
      harnessRole?.restore();
    }
  });

  it("a full deduction reserves the whole note, voids it in Xero, and the mirror stays quiet", async () => {
    const { noteId } = await seedNotedGrant();
    const approved = await approvedDeduction(10_000);
    expect(approved.correctionId).toBeTruthy();
    const reserved = await correctionOf(approved.request.id);
    expect(reserved).toMatchObject({ status: "RESERVED", lines: [{ mode: "VOID", amountCents: 10_000, xeroCreditNoteId: noteId }] });
    expect(await credit.getMemberCreditBalance(MEMBER)).toBe(0);
    expect(await freeOnNote(noteId)).toBe(0);
    expect(await db.auditLog.count({ where: { action: "member.credit.adjustment.approve", details: { startsWith: "Xero correction queued" } } })).toBe(1);

    await runWorker(reserved.id);
    expect(xeroNote(noteId).status).toBe("VOIDED");
    expect(fake.snapshot().invoices).toHaveLength(0);
    expect((await correctionOf(approved.request.id)).status).toBe("COMPLETED");
    const completed = await db.auditLog.findFirstOrThrow({ where: { action: "member.credit.deduction.xero_correction.complete", entityId: approved.request.id } });
    expect(completed.category).toBe("payment");

    // A stale second run of a finished operation discloses nothing twice.
    await db.xeroSyncOperation.updateMany({ where: { localModel: "AdminCreditDeductionCorrection", localId: reserved.id }, data: { status: "PENDING" } });
    await runWorker(reserved.id);
    expect(await db.auditLog.count({ where: { action: "member.credit.deduction.xero_correction.complete", entityId: approved.request.id } })).toBe(1);

    const evidence = { creditNoteId: noteId, status: "VOIDED", totalCents: 10_000, remainingCents: 0, allocations: [], payments: [], updatedAt: new Date("2026-06-01T00:00:00Z") };
    await expect(mirror.mirrorCreditNoteOutsideSpend(evidence)).resolves.toEqual({ acted: false, reason: "voided-by-deduction" });
  });

  it("a part deduction bills only the cents taken back, allocated to the note, and the mirror's change is 0", async () => {
    const { noteId } = await seedNotedGrant();
    const approved = await approvedDeduction(2_501);
    const reserved = await correctionOf(approved.request.id);
    expect(reserved.lines).toMatchObject([{ mode: "INVOICE", amountCents: 2_501 }]);

    // While the correction is open the mirror leaves the note alone: Xero still shows 100.00 free.
    const before = { creditNoteId: noteId, status: "AUTHORISED", totalCents: 10_000, remainingCents: 10_000, allocations: [], payments: [], updatedAt: new Date("2026-06-01T00:00:00Z") };
    await expect(mirror.mirrorCreditNoteOutsideSpend(before)).resolves.toEqual({ acted: false, reason: "deduction-correction-open" });

    await runWorker(reserved.id);
    const done = await correctionOf(approved.request.id);
    expect(done.status).toBe("COMPLETED");
    expect(xeroNote(noteId).remainingCreditCents).toBe(7_499);
    expect(await freeOnNote(noteId)).toBe(7_499);
    expect(await credit.getMemberCreditBalance(MEMBER)).toBe(7_499);
    const invoiceId = done.lines[0]!.xeroInvoiceId!;
    expect(fake.snapshot().allocations).toEqual([expect.objectContaining({ invoiceID: invoiceId, amountCents: 2_501 })]);
    expect(await db.xeroObjectLink.count({ where: { localModel: "AdminCreditDeductionCorrection", localId: done.id, xeroObjectId: invoiceId } })).toBe(1);

    const after = { ...before, remainingCents: 7_499, allocations: [{ invoiceId, cents: 2_501 }] };
    const outcome = await mirror.mirrorCreditNoteOutsideSpend(after);
    expect(outcome.acted).toBe(false);
    expect(await credit.getMemberCreditBalance(MEMBER)).toBe(7_499);
  });

  it("exports correction details only to the credit owner, without provider identifiers", async () => {
    const { lotId } = await seedNotedGrant();
    const { correctionId, request } = await approvedDeduction(2_501);
    await runWorker(correctionId!);
    const { readAdditionalSubjectRecords } = await import("@/lib/subject-access-export-additional");
    const own = await readAdditionalSubjectRecords(MEMBER);
    expect(own.AdminCreditDeductionCorrection).toEqual([{
      id: correctionId, requestId: request.id, status: "COMPLETED", createdAt: expect.any(Date),
      completedAt: expect.any(Date), cancelledAt: null,
    }]);
    expect(own.AdminCreditDeductionCorrectionLine).toEqual([{
      correctionId, sourceMemberCreditId: lotId, amountCents: 2_501, mode: "INVOICE", completedAt: expect.any(Date),
    }]);
    const other = await readAdditionalSubjectRecords(APPROVER);
    expect(other.AdminCreditDeductionCorrection).toEqual([]);
    expect(other.AdminCreditDeductionCorrectionLine).toEqual([]);
  });

  it("a note already part spent keeps its earlier allocation and the correction takes only free cents", async () => {
    const { noteId } = await seedNotedGrant();
    const earlier = fake.createInvoice("earlier-invoice", contactId, 4_000);
    fake.allocate("earlier-spend", noteId, earlier.invoiceID, 4_000);
    // The mirror's own record of that outside spend.
    await db.memberCredit.create({ data: { memberId: MEMBER, amountCents: -4_000, type: "ADMIN_ADJUSTMENT", description: "spent outside", xeroCreditNoteId: noteId, outsideSpendConvergedAt: new Date() } });

    await expect(approvedDeduction(6_001)).rejects.toThrow();
    const approved = await approvedDeduction(6_000);
    const reserved = await correctionOf(approved.request.id);
    expect(reserved.lines).toMatchObject([{ mode: "INVOICE", amountCents: 6_000 }]);
    await runWorker(reserved.id);
    expect(fake.snapshot().allocations.filter((a) => a.creditNoteID === noteId).map((a) => a.amountCents)).toEqual([4_000, 6_000]);
    expect(xeroNote(noteId).remainingCreditCents).toBe(0);
    expect(await freeOnNote(noteId)).toBe(0);
  });

  it("a Xero failure part-way keeps the cents reserved and refuses cancel; the retry finishes once", async () => {
    const { noteId } = await seedNotedGrant();
    const approved = await approvedDeduction(3_000);
    const reserved = await correctionOf(approved.request.id);
    // The invoice is created and the allocation lands, but its reply is lost.
    session.failAfterApply("createCreditNoteAllocation", { statusCode: 400, body: { Message: "reply lost" } });
    await expect(runWorker(reserved.id)).rejects.toThrow();
    expect((await correctionOf(approved.request.id)).status).toBe("RESERVED");
    expect(await freeOnNote(noteId)).toBe(7_000);
    expect(await credit.getMemberCreditBalance(MEMBER)).toBe(7_000);
    expect(xeroNote(noteId).remainingCreditCents).toBe(7_000);
    await expect(cancel.cancelAdminCreditDeductionCorrection({ memberId: MEMBER, correctionId: reserved.id, adminId: APPROVER })).rejects.toThrow(/retry/i);
    expect(await credit.getMemberCreditBalance(MEMBER)).toBe(7_000);

    await runWorker(reserved.id);
    expect((await correctionOf(approved.request.id)).status).toBe("COMPLETED");
    expect(fake.snapshot().invoices).toHaveLength(1);
    expect(fake.snapshot().allocations.filter((a) => a.creditNoteID === noteId)).toHaveLength(1);
    expect(xeroNote(noteId).remainingCreditCents).toBe(7_000);
  });

  it("after a lost create reply the retry finds the invoice by reference and applies it once", async () => {
    const { noteId } = await seedNotedGrant();
    const approved = await approvedDeduction(1_234);
    const reserved = await correctionOf(approved.request.id);
    session.failAfterApply("createInvoices", { statusCode: 400, body: { Message: "reply lost" } });
    await expect(runWorker(reserved.id)).rejects.toThrow();
    expect(fake.snapshot().invoices).toHaveLength(1);
    await expect(cancel.cancelAdminCreditDeductionCorrection({ memberId: MEMBER, correctionId: reserved.id, adminId: APPROVER })).rejects.toThrow(/retry/i);

    await runWorker(reserved.id);
    expect(fake.snapshot().invoices).toHaveLength(1);
    expect(fake.snapshot().allocations.filter((a) => a.creditNoteID === noteId)).toEqual([expect.objectContaining({ amountCents: 1_234 })]);
    expect(xeroNote(noteId).remainingCreditCents).toBe(10_000 - 1_234);
    expect(await freeOnNote(noteId)).toBe(10_000 - 1_234);
  });

  it("a retry under a different idempotency key still finds the invoice by reference, not by the fake's key replay", async () => {
    const { noteId } = await seedNotedGrant();
    const approved = await approvedDeduction(1_234);
    const reserved = await correctionOf(approved.request.id);
    session.failAfterApply("createInvoices", { statusCode: 400, body: { Message: "reply lost" } });
    await expect(runWorker(reserved.id)).rejects.toThrow();
    expect(fake.snapshot().invoices).toHaveLength(1);
    // The fake replays a write sent under a key it has seen, so a same-key retry passes even if the
    // reference lookup were broken. A fresh key leaves only the lookup to prevent a second invoice.
    await db.xeroSyncOperation.updateMany({
      where: { localModel: "AdminCreditDeductionCorrection", localId: reserved.id },
      data: { idempotencyKey: `race-5241-rekeyed-${++sequence}` },
    });

    await runWorker(reserved.id);
    expect((await correctionOf(approved.request.id)).status).toBe("COMPLETED");
    expect(fake.snapshot().invoices).toHaveLength(1);
    expect(fake.snapshot().allocations.filter((a) => a.creditNoteID === noteId)).toEqual([expect.objectContaining({ amountCents: 1_234 })]);
    expect(xeroNote(noteId).remainingCreditCents).toBe(10_000 - 1_234);
    expect(await freeOnNote(noteId)).toBe(10_000 - 1_234);
  });

  it("a lost reply with no status code keeps the fence up, refuses cancel, and the retry applies once", async () => {
    const { noteId } = await seedNotedGrant();
    const approved = await approvedDeduction(2_500);
    const reserved = await correctionOf(approved.request.id);
    // A connection reset after Xero applied the write: no HTTP status, so the app cannot know it was refused.
    session.failAfterApply("createInvoices", { transportError: "ECONNRESET" });
    await expect(runWorker(reserved.id)).rejects.toThrow(/ECONNRESET/);
    expect((await correctionOf(approved.request.id)).providerMutationStartedAt).not.toBeNull();
    expect(fake.snapshot().invoices).toHaveLength(1);
    await expect(cancel.cancelAdminCreditDeductionCorrection({ memberId: MEMBER, correctionId: reserved.id, adminId: APPROVER }))
      .rejects.toThrow(/may already have changed Xero/);
    expect((await correctionOf(approved.request.id)).status).toBe("RESERVED");
    expect(await credit.getMemberCreditBalance(MEMBER)).toBe(10_000 - 2_500);

    await runWorker(reserved.id);
    expect((await correctionOf(approved.request.id)).status).toBe("COMPLETED");
    expect(fake.snapshot().invoices).toHaveLength(1);
    expect(fake.snapshot().allocations.filter((a) => a.creditNoteID === noteId)).toEqual([expect.objectContaining({ amountCents: 2_500 })]);
    expect(xeroNote(noteId).remainingCreditCents).toBe(10_000 - 2_500);
    expect(await freeOnNote(noteId)).toBe(10_000 - 2_500);
    expect(await credit.getMemberCreditBalance(MEMBER)).toBe(10_000 - 2_500);
  });

  it("an untouched failed correction can be cancelled and its cents come back once", async () => {
    const { noteId } = await seedNotedGrant();
    const approved = await approvedDeduction(2_000);
    const reserved = await correctionOf(approved.request.id);
    session.failNext({ statusCode: 400, body: { Message: "note read refused" } });
    await expect(runWorker(reserved.id)).rejects.toThrow();
    await cancel.cancelAdminCreditDeductionCorrection({ memberId: MEMBER, correctionId: reserved.id, adminId: APPROVER });
    expect((await correctionOf(approved.request.id)).status).toBe("CANCELLED");
    expect(await credit.getMemberCreditBalance(MEMBER)).toBe(10_000);
    expect(await freeOnNote(noteId)).toBe(10_000);
    await expect(cancel.cancelAdminCreditDeductionCorrection({ memberId: MEMBER, correctionId: reserved.id, adminId: APPROVER })).rejects.toThrow();
    expect(await credit.getMemberCreditBalance(MEMBER)).toBe(10_000);
    expect(fake.snapshot().invoices).toHaveLength(0);
  });

  it("cancel refuses while a worker holds the operation, even before it writes to Xero", async () => {
    await seedNotedGrant();
    const approved = await approvedDeduction(2_000);
    const reserved = await correctionOf(approved.request.id);
    const operation = await db.xeroSyncOperation.findFirstOrThrow({ where: { localModel: "AdminCreditDeductionCorrection", localId: reserved.id } });
    expect(await claim.claimXeroSyncOperationToRunning(operation.id, { direction: "OUTBOUND" })).not.toBeNull();
    await expect(cancel.cancelAdminCreditDeductionCorrection({ memberId: MEMBER, correctionId: reserved.id, adminId: APPROVER })).rejects.toThrow(/running/i);
    expect((await correctionOf(approved.request.id)).status).toBe("RESERVED");
    expect(await credit.getMemberCreditBalance(MEMBER)).toBe(8_000);
  });

  it("cancel refuses when a worker reached Xero and failed while cancel was reading Xero", async () => {
    await seedNotedGrant();
    const approved = await approvedDeduction(10_000);
    const reserved = await correctionOf(approved.request.id);
    session.failNext({ statusCode: 400, body: { Message: "note read refused" } });
    await expect(runWorker(reserved.id)).rejects.toThrow();
    // During cancel's Xero read, a retried worker sets its fence, its void's reply is lost, and its run fails.
    let interleaved = false;
    const real = session.xero.accountingApi;
    override.setXeroClientForTests({ tenantId: session.tenantId, xero: { accountingApi: new Proxy(real, {
      get(target, name) {
        const method = Reflect.get(target, name) as (...args: unknown[]) => Promise<unknown>;
        if (name !== "getInvoices" || interleaved) return method;
        return async (...args: unknown[]) => {
          interleaved = true;
          await db.adminCreditDeductionCorrection.update({ where: { id: reserved.id }, data: { providerMutationStartedAt: new Date() } });
          await db.xeroSyncOperation.updateMany({ where: { localModel: "AdminCreditDeductionCorrection", localId: reserved.id }, data: { status: "FAILED" } });
          return method.apply(target, args);
        };
      },
    }) } as never });
    await expect(cancel.cancelAdminCreditDeductionCorrection({ memberId: MEMBER, correctionId: reserved.id, adminId: APPROVER })).rejects.toThrow(/retry/i);
    expect(interleaved).toBe(true);
    expect((await correctionOf(approved.request.id)).status).toBe("RESERVED");
    expect(await credit.getMemberCreditBalance(MEMBER)).toBe(0);
    expect((await db.xeroSyncOperation.findFirstOrThrow({ where: { localModel: "AdminCreditDeductionCorrection", localId: reserved.id } })).status).toBe("FAILED");
  });

  it("two officers approving the same request leave one winner and one correction", async () => {
    await seedNotedGrant();
    const { request } = await credit.createAdminAdjustmentRequest(MEMBER, -2_000, "Granted by mistake", REQUESTER, `key-${++sequence}`, null);
    const outcomes = await Promise.allSettled([
      credit.reviewAdminAdjustmentRequest(MEMBER, request.id, "APPROVE", APPROVER),
      credit.reviewAdminAdjustmentRequest(MEMBER, request.id, "APPROVE", SECOND_APPROVER),
    ]);
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    expect(await db.adminCreditDeductionCorrection.count({ where: { memberId: MEMBER } })).toBe(1);
    expect(await credit.getMemberCreditBalance(MEMBER)).toBe(8_000);
  });

  it("two deductions on one note at once never take more than its free cents", async () => {
    const { noteId } = await seedNotedGrant();
    const [a, b] = await Promise.all([6_000, 6_000].map((cents) =>
      credit.createAdminAdjustmentRequest(MEMBER, -cents, "Granted by mistake", REQUESTER, `key-${++sequence}`, null).then((r) => r.request)));
    const outcomes = await Promise.allSettled([
      credit.reviewAdminAdjustmentRequest(MEMBER, a!.id, "APPROVE", APPROVER),
      credit.reviewAdminAdjustmentRequest(MEMBER, b!.id, "APPROVE", SECOND_APPROVER),
    ]);
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    expect(await freeOnNote(noteId)).toBe(4_000);
    expect(await credit.getMemberCreditBalance(MEMBER)).toBe(4_000);
  });

  it("cancel racing the worker gives exactly one outcome", async () => {
    const { noteId } = await seedNotedGrant();
    const approved = await approvedDeduction(2_000);
    const reserved = await correctionOf(approved.request.id);
    session.failNext({ statusCode: 400, body: { Message: "note read refused" } });
    await expect(runWorker(reserved.id)).rejects.toThrow();

    const outcomes = await Promise.allSettled([
      runWorker(reserved.id),
      cancel.cancelAdminCreditDeductionCorrection({ memberId: MEMBER, correctionId: reserved.id, adminId: APPROVER }),
    ]);
    const final = await correctionOf(approved.request.id);
    if (final.status === "CANCELLED") {
      expect(outcomes[1]!.status).toBe("fulfilled");
      expect(xeroNote(noteId).remainingCreditCents).toBe(10_000);
      expect(fake.snapshot().invoices).toHaveLength(0);
      expect(await credit.getMemberCreditBalance(MEMBER)).toBe(10_000);
    } else {
      expect(final.status).toBe("COMPLETED");
      expect(outcomes[1]!.status).toBe("rejected");
      expect(xeroNote(noteId).remainingCreditCents).toBe(8_000);
      expect(await credit.getMemberCreditBalance(MEMBER)).toBe(8_000);
    }
    expect(await freeOnNote(noteId)).toBe(xeroNote(noteId).remainingCreditCents);
  });

  it("cancel restores nothing when a worker billed the correction and was refused while cancel was reading Xero; voiding that invoice in Xero then lets it cancel", async () => {
    const { noteId } = await seedNotedGrant();
    const approved = await approvedDeduction(3_000);
    const reserved = await correctionOf(approved.request.id);
    let interleaved = false;
    const real = session.xero.accountingApi;
    override.setXeroClientForTests({ tenantId: session.tenantId, xero: { accountingApi: new Proxy(real, {
      get(target, name) {
        const method = Reflect.get(target, name) as (...args: unknown[]) => Promise<unknown>;
        // Xero refuses every allocation outright. Nothing lands, so the worker lifts its own fence.
        if (name === "createCreditNoteAllocation") return async () => { throw Object.assign(new Error("Allocation refused"), { statusCode: 400 }); };
        if (name !== "getInvoices" || interleaved) return method;
        return async (...args: unknown[]) => {
          interleaved = true;
          // Cancel is shown a Xero with no correction invoice; a whole worker run then happens before it claims.
          const seenByCancel = await method.apply(target, args);
          await expect(runWorker(reserved.id)).rejects.toThrow();
          return seenByCancel;
        };
      },
    }) } as never });
    const cancelIt = () => cancel.cancelAdminCreditDeductionCorrection({ memberId: MEMBER, correctionId: reserved.id, adminId: APPROVER });

    await expect(cancelIt()).rejects.toThrow(/ran while it was being checked/);
    expect(interleaved).toBe(true);
    // The fence is down and the operation is claimable again: only the claim's memory of what it saw refused.
    expect(await correctionOf(approved.request.id)).toMatchObject({ status: "RESERVED", providerMutationStartedAt: null });
    expect(fake.snapshot().invoices).toHaveLength(1);
    expect(await credit.getMemberCreditBalance(MEMBER)).toBe(7_000);

    // The retry is refused again, so the correction can never finish while that invoice stands.
    await expect(runWorker(reserved.id)).rejects.toThrow();
    await expect(cancelIt()).rejects.toThrow(/void its correction invoice in Xero/);
    expect(await credit.getMemberCreditBalance(MEMBER)).toBe(7_000);

    fake.voidInvoice(fake.snapshot().invoices[0]!.invoiceID);
    await cancelIt();
    expect((await correctionOf(approved.request.id)).status).toBe("CANCELLED");
    expect(await credit.getMemberCreditBalance(MEMBER)).toBe(10_000);
    expect(await freeOnNote(noteId)).toBe(10_000);
    expect(xeroNote(noteId).remainingCreditCents).toBe(10_000);
  });

  it("after a lost void reply cancel is refused by Xero's own state and the retry completes without a second write", async () => {
    const { noteId } = await seedNotedGrant();
    const approved = await approvedDeduction(10_000);
    const reserved = await correctionOf(approved.request.id);
    session.failAfterApply("updateCreditNote", { statusCode: 400, body: { Message: "reply lost" } });
    await expect(runWorker(reserved.id)).rejects.toThrow();
    expect(xeroNote(noteId).status).toBe("VOIDED");
    await expect(cancel.cancelAdminCreditDeductionCorrection({ memberId: MEMBER, correctionId: reserved.id, adminId: APPROVER })).rejects.toThrow(/Retry it/);
    expect(await credit.getMemberCreditBalance(MEMBER)).toBe(0);

    await runWorker(reserved.id);
    expect((await correctionOf(approved.request.id)).status).toBe("COMPLETED");
    expect(await credit.getMemberCreditBalance(MEMBER)).toBe(0);
    expect(fake.snapshot().invoices).toHaveLength(0);
  });

  it("a note that funds two lots is corrected by one invoice for the cents taken from both", async () => {
    const { noteId, lotId } = await seedNotedGrant();
    await db.memberCredit.update({ where: { id: lotId }, data: { amountCents: 6_000 } });
    await db.memberCredit.create({ data: { memberId: MEMBER, amountCents: 4_000, type: "ADMIN_ADJUSTMENT", description: "Grant, second part", xeroCreditNoteId: noteId } });

    const approved = await approvedDeduction(7_000);
    const reserved = await correctionOf(approved.request.id);
    expect(reserved.lines).toMatchObject([{ xeroCreditNoteId: noteId, amountCents: 7_000, mode: "INVOICE" }]);
    await runWorker(reserved.id);
    expect((await correctionOf(approved.request.id)).status).toBe("COMPLETED");
    expect(fake.snapshot().allocations.filter((a) => a.creditNoteID === noteId)).toEqual([expect.objectContaining({ amountCents: 7_000 })]);
    expect(xeroNote(noteId).remainingCreditCents).toBe(3_000);
    expect(await freeOnNote(noteId)).toBe(3_000);
    expect(await credit.getMemberCreditBalance(MEMBER)).toBe(3_000);

    // Taking the rest is a second invoice under its own request, never a void of the shared note.
    const rest = await approvedDeduction(3_000);
    const restReserved = await correctionOf(rest.request.id);
    expect(restReserved.lines).toMatchObject([{ amountCents: 3_000, mode: "INVOICE" }]);
    await runWorker(restReserved.id);
    expect(xeroNote(noteId).remainingCreditCents).toBe(0);
    expect(await credit.getMemberCreditBalance(MEMBER)).toBe(0);
    expect(fake.snapshot().invoices).toHaveLength(2);
  });

  it("a deduction across two notes writes nothing to Xero when one of them can no longer be corrected, and cancels whole", async () => {
    const { noteId } = await seedNotedGrant();
    const second = await session.xero.accountingApi.createCreditNotes(session.tenantId, { creditNotes: [{
      type: CreditNote.TypeEnum.ACCRECCREDIT, status: CreditNote.StatusEnum.AUTHORISED,
      contact: { contactID: contactId }, lineAmountTypes: LineAmountTypes.Inclusive,
      lineItems: [{ description: "Second grant", quantity: 1, unitAmount: 50, accountCode: "400", taxType: "OUTPUT2" }],
    }] });
    const secondNoteId = second.body.creditNotes![0]!.creditNoteID!;
    await db.memberCredit.create({ data: { memberId: MEMBER, amountCents: 5_000, type: "ADMIN_ADJUSTMENT", description: "Second grant", xeroCreditNoteId: secondNoteId } });

    const approved = await approvedDeduction(12_000);
    const reserved = await correctionOf(approved.request.id);
    expect(reserved.lines.map((line) => line.mode).sort()).toEqual(["INVOICE", "VOID"]);
    const voidLine = reserved.lines.find((line) => line.mode === "VOID")!;
    const invoiceLine = reserved.lines.find((line) => line.mode === "INVOICE")!;
    // Someone voids the part-taken note in Xero before the correction runs: its line can never complete.
    fake.voidCreditNote(invoiceLine.xeroCreditNoteId);

    await expect(runWorker(reserved.id)).rejects.toThrow(/NOTE_CHANGED_IN_XERO/);
    expect(xeroNote(voidLine.xeroCreditNoteId).status).toBe("AUTHORISED");
    expect(fake.snapshot().invoices).toHaveLength(0);
    expect(await correctionOf(approved.request.id)).toMatchObject({ status: "RESERVED", providerMutationStartedAt: null });
    expect((await correctionOf(approved.request.id)).lines.every((line) => line.completedAt === null)).toBe(true);

    await cancel.cancelAdminCreditDeductionCorrection({ memberId: MEMBER, correctionId: reserved.id, adminId: APPROVER });
    expect((await correctionOf(approved.request.id)).status).toBe("CANCELLED");
    expect(await credit.getMemberCreditBalance(MEMBER)).toBe(15_000);
    expect([noteId, secondNoteId]).toContain(voidLine.xeroCreditNoteId);
  });

  /** Runs `work` once, just before the named Xero call is sent, or before the first call of any name once `when` holds. */
  function beforeXeroCall(name: string | { when: () => Promise<boolean> }, work: () => Promise<void>) {
    let ran = false;
    override.setXeroClientForTests({ tenantId: session.tenantId, xero: { accountingApi: new Proxy(session.xero.accountingApi, {
      get(target, key) {
        const method = Reflect.get(target, key) as (...args: unknown[]) => Promise<unknown>;
        if (ran || typeof method !== "function" || (typeof name === "string" && key !== name)) return method;
        return async (...args: unknown[]) => {
          if (typeof name === "string" || await name.when()) {
            ran = true;
            await work();
          }
          return method.apply(target, args);
        };
      },
    }) } as never });
  }

  describe("partial cancellation (#5551)", () => {
    async function interrupted(change: "void" | "stop" | "invoice") {
      const { noteId, lotId } = await seedNotedGrant();
      const second = await session.xero.accountingApi.createCreditNotes(session.tenantId, { creditNotes: [{
        type: CreditNote.TypeEnum.ACCRECCREDIT, status: CreditNote.StatusEnum.AUTHORISED,
        contact: { contactID: contactId }, lineAmountTypes: LineAmountTypes.Inclusive,
        lineItems: [{ description: "Second grant", quantity: 1, unitAmount: 50, accountCode: "400", taxType: "OUTPUT2" }],
      }] });
      const secondId = second.body.creditNotes![0]!.creditNoteID!;
      await db.memberCredit.update({ where: { id: lotId }, data: { amountCents: 5_000 } });
      await db.memberCredit.createMany({ data: [
        { memberId: MEMBER, amountCents: 5_000, type: "ADMIN_ADJUSTMENT", description: "Split", xeroCreditNoteId: noteId },
        ...[1, 2].map(part => ({ memberId: MEMBER, amountCents: 2_500, type: "ADMIN_ADJUSTMENT" as const, description: `Split ${part}`, xeroCreditNoteId: secondId })),
        { memberId: MEMBER, amountCents: 500, type: "ADMIN_ADJUSTMENT", description: "No note" },
      ] });
      const { request } = await approvedDeduction(15_500);
      const reserved = await correctionOf(request.id);
      expect(reserved.lines.map(line => line.mode)).toEqual(["INVOICE", "INVOICE"]);
      beforeXeroCall({ when: async () => (await correctionOf(request.id)).lines.some(line => line.completedAt) }, async () => {
        const remaining = (await correctionOf(request.id)).lines.find(line => !line.completedAt)!;
        if (change === "void") fake.voidCreditNote(remaining.xeroCreditNoteId);
        if (change === "stop") throw Object.assign(new Error("Stopped"), { statusCode: 400 });
        // Xero raises the second note's invoice but answers with a refusal: a live invoice, no fence, no completed line.
        if (change === "invoice") session.failAfterApply("createInvoices", { statusCode: 400, body: { Message: "reply lost" } });
      });
      await expect(runWorker(reserved.id)).rejects.toThrow(change === "void" ? /NOTE_CHANGED_IN_XERO/ : change === "stop" ? /Stopped/ : undefined);
      const cancelIt = () => cancel.cancelAdminCreditDeductionCorrection({ memberId: MEMBER, correctionId: reserved.id, adminId: APPROVER });
      if (change === "void") {
        await expect(cancelIt()).rejects.toThrow(/Retry it/);
        await expect(runWorker(reserved.id)).rejects.toThrow(/NOTE_CHANGED_IN_XERO/);
      }
      const current = await correctionOf(request.id);
      expect(current.providerMutationStartedAt).toBeNull();
      const done = current.lines.find(line => line.completedAt)!;
      const pending = current.lines.find(line => !line.completedAt)!;
      return { cancelIt, done, pending, current };
    }

    it("restores only the unfinished line once after an external void, retaining the completed invoice and noteless deduction", async () => {
      const { cancelIt, done, pending, current } = await interrupted("void");
      const results = await Promise.allSettled([cancelIt(), cancelIt()]);
      expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
      expect(results.find(result => result.status === "rejected")).toMatchObject({ reason: { name: "MemberCreditValidationError" } });
      await expect(cancelIt()).rejects.toThrow(/already ended/);
      await expect(runWorker(current.id)).rejects.toThrow(/not claimable/);
      expect(await correctionOf(current.requestId)).toMatchObject({ status: "COMPLETED", completedAt: expect.any(Date), cancelledAt: expect.any(Date), cancelledById: APPROVER });
      expect(await db.xeroSyncOperation.findFirst({ where: { localId: current.id } })).toMatchObject({ status: "CANCELLED" });
      expect(await db.memberCredit.findMany({ where: { memberId: MEMBER, description: { startsWith: "Credit deduction cancelled:" } } })).toMatchObject([{ amountCents: pending.amountCents, xeroCreditNoteId: pending.xeroCreditNoteId }]);
      expect(await credit.getMemberCreditBalance(MEMBER)).toBe(pending.amountCents);
      expect(await freeOnNote(done.xeroCreditNoteId)).toBe(xeroNote(done.xeroCreditNoteId).remainingCreditCents);
      expect(fake.snapshot().allocations).toMatchObject([{ amountCents: done.amountCents, invoiceID: done.xeroInvoiceId }]);
      expect(await db.xeroObjectLink.count({ where: { localId: current.id, xeroObjectId: done.xeroInvoiceId! } })).toBe(1);
      const { noteHasOpenDeductionCorrection } = await import("@/lib/admin-credit-deduction-note-guard");
      expect(await noteHasOpenDeductionCorrection(db, pending.xeroCreditNoteId)).toBe(false);
      const { readAdditionalSubjectRecords } = await import("@/lib/subject-access-export-additional");
      const exported = await readAdditionalSubjectRecords(MEMBER);
      expect(exported.AdminCreditDeductionCorrection).toMatchObject([{ status: "COMPLETED", cancelledAt: expect.any(Date) }]);
      expect(exported.AdminCreditDeductionCorrectionLine).toContainEqual(expect.objectContaining({ amountCents: pending.amountCents, completedAt: null }));
      expect(await db.auditLog.findMany({ where: { entityId: current.requestId, action: "member.credit.deduction.xero_correction.partial_cancel" } })).toMatchObject([{ category: "payment", metadata: expect.objectContaining({ restoredCents: pending.amountCents }) }]);
    });

    it("loses to a retry finishing the other note during the cancellation read", async () => {
      const { cancelIt, current } = await interrupted("stop");
      beforeXeroCall("getInvoices", () => runWorker(current.id));
      await expect(cancelIt()).rejects.toThrow();
      expect(fake.snapshot().allocations).toHaveLength(2);
      expect(await credit.getMemberCreditBalance(MEMBER)).toBe(0);
      expect((await correctionOf(current.requestId)).cancelledAt).toBeNull();
    });

    it("gives back an unfinished line whose note is still good, and a later run of its operation asks Xero nothing", async () => {
      const { cancelIt, done, pending, current } = await interrupted("stop");
      await expect(cancelIt()).resolves.toEqual({ outcome: "part", warning: null });
      for (const line of [done, pending]) expect(await freeOnNote(line.xeroCreditNoteId)).toBe(xeroNote(line.xeroCreditNoteId).remainingCreditCents);
      await db.xeroSyncOperation.updateMany({ where: { localId: current.id }, data: { status: "PENDING", completedAt: null } });
      let asked = false;
      beforeXeroCall({ when: async () => true }, async () => { asked = true; });
      await expect(runWorker(current.id)).rejects.toThrow(/was cancelled/);
      expect(asked).toBe(false);
      expect(fake.snapshot().allocations).toHaveLength(1);
    });

    it("keeps the voided note quiet and reports a later void of the one given back", async () => {
      const { noteId } = await seedNotedGrant();
      const second = await session.xero.accountingApi.createCreditNotes(session.tenantId, { creditNotes: [{
        type: CreditNote.TypeEnum.ACCRECCREDIT, status: CreditNote.StatusEnum.AUTHORISED,
        contact: { contactID: contactId }, lineAmountTypes: LineAmountTypes.Inclusive,
        lineItems: [{ description: "Second grant", quantity: 1, unitAmount: 50, accountCode: "400", taxType: "OUTPUT2" }],
      }] });
      const secondId = second.body.creditNotes![0]!.creditNoteID!;
      await db.memberCredit.create({ data: { memberId: MEMBER, amountCents: 5_000, type: "ADMIN_ADJUSTMENT", description: "Second grant", xeroCreditNoteId: secondId } });
      const { request, correctionId } = await approvedDeduction(15_000);
      expect((await correctionOf(request.id)).lines.map((line) => line.mode)).toEqual(["VOID", "VOID"]);
      beforeXeroCall({ when: async () => (await correctionOf(request.id)).lines.some((line) => line.completedAt) }, async () => { throw Object.assign(new Error("Stopped"), { statusCode: 400 }); });
      await expect(runWorker(correctionId!)).rejects.toThrow(/Stopped/);
      await expect(cancel.cancelAdminCreditDeductionCorrection({ memberId: MEMBER, correctionId: correctionId!, adminId: APPROVER })).resolves.toEqual({ outcome: "part", warning: null });

      const { lines } = await correctionOf(request.id);
      const given = lines.find((line) => !line.completedAt)!;
      expect(new Set(lines.map((line) => line.xeroCreditNoteId))).toEqual(new Set([noteId, secondId]));
      expect(await credit.getMemberCreditBalance(MEMBER)).toBe(given.amountCents);
      fake.voidCreditNote(given.xeroCreditNoteId);
      for (const line of lines) {
        const evidence = { creditNoteId: line.xeroCreditNoteId, status: "VOIDED", totalCents: line.amountCents, remainingCents: 0, allocations: [], payments: [], updatedAt: new Date("2026-06-01T00:00:00Z") };
        await expect(mirror.mirrorCreditNoteOutsideSpend(evidence)).resolves.toEqual({ acted: false, reason: line === given ? "note-not-active" : "voided-by-deduction" });
      }
    });

    it("refuses a live unfinished invoice until voided, then agrees with Xero on both notes", async () => {
      const { cancelIt, done, pending } = await interrupted("invoice");
      await expect(cancelIt()).rejects.toThrow(/void its correction invoice/);
      fake.voidInvoice(fake.snapshot().invoices.find(invoice => invoice.invoiceID !== done.xeroInvoiceId)!.invoiceID);
      await cancelIt();
      for (const line of [done, pending]) expect(await freeOnNote(line.xeroCreditNoteId)).toBe(xeroNote(line.xeroCreditNoteId).remainingCreditCents);
    });
  });

  describe("credit a cancel finds with nothing behind it in Xero (#5551)", () => {
    const NOTHING_BEHIND = "of this member's credit has nothing behind it in Xero";
    type Change = "void" | "edit" | "use" | "none";

    /**
     * Note B, 50.00, behind one credit, and for a part cancel note A, 50.00, ahead of it. The deduction
     * takes all of A and `takeFromB`. Someone changes B in Xero: for a part cancel once A is corrected,
     * for a whole one before the run. Runs fail as they would for an officer, then the correction is cancelled.
     */
    async function cancelAfter(kind: "part" | "whole", change: Change, takeFromB: number) {
      const first = await seedNotedGrant(5_000);
      let noteB = first.noteId;
      if (kind === "part") {
        const second = await session.xero.accountingApi.createCreditNotes(session.tenantId, { creditNotes: [{
          type: CreditNote.TypeEnum.ACCRECCREDIT, status: CreditNote.StatusEnum.AUTHORISED,
          contact: { contactID: contactId }, lineAmountTypes: LineAmountTypes.Inclusive,
          lineItems: [{ description: "Second grant", quantity: 1, unitAmount: 50, accountCode: "400", taxType: "OUTPUT2" }],
        }] });
        noteB = second.body.creditNotes![0]!.creditNoteID!;
        await db.memberCredit.create({ data: { memberId: MEMBER, amountCents: 5_000, type: "ADMIN_ADJUSTMENT", description: "Second grant", xeroCreditNoteId: noteB } });
      }
      const { request, correctionId } = await approvedDeduction((kind === "part" ? 5_000 : 0) + takeFromB);
      const ready = async () => kind === "whole" || (await correctionOf(request.id)).lines.some((line) => line.completedAt);
      beforeXeroCall({ when: ready }, async () => {
        if (change === "void") fake.voidCreditNote(noteB);
        if (change === "edit") fake.editCreditNoteTotal(noteB, 1_000);
        if (change === "use") fake.allocate("outside", noteB, fake.createInvoice("outside-invoice", contactId, 5_000).invoiceID, 5_000);
        if (change === "none") throw Object.assign(new Error("Stopped"), { statusCode: 400 });
      });
      await expect(runWorker(correctionId!)).rejects.toThrow(change === "none" ? /Stopped/ : /NOTE_CHANGED_IN_XERO/);
      const cancelIt = () => cancel.cancelAdminCreditDeductionCorrection({ memberId: MEMBER, correctionId: correctionId!, adminId: APPROVER });
      if (kind === "part" && change !== "none") {
        // The run that corrected A wrote to Xero, so the officer is told to retry once, and that then works.
        await expect(cancelIt()).rejects.toThrow(/Retry it once\. If it fails again because a credit note changed in Xero, the unfinished part can then be cancelled/);
        await expect(runWorker(correctionId!)).rejects.toThrow(/NOTE_CHANGED_IN_XERO/);
      }
      const result = await cancelIt();
      const entry = await db.auditLog.findFirstOrThrow({ where: { entityId: request.id, action: { in: ["member.credit.deduction.xero_correction.cancel", "member.credit.deduction.xero_correction.partial_cancel"] } } });
      expect(result.outcome).toBe(kind);
      expect(await credit.getMemberCreditBalance(MEMBER)).toBe(5_000);
      expect(await freeOnNote(noteB)).toBe(5_000);
      return { noteB, warning: result.warning, entry };
    }

    /** One more deduction through the queue: whether it completed, or the refusal; a refused one is cancelled. */
    async function deductAgain(cents: number) {
      const { correctionId } = await approvedDeduction(cents);
      const outcome = await runWorker(correctionId!).then(() => "completed", (error: Error) => error.message);
      if (outcome !== "completed") {
        await expect(runWorker(correctionId!)).rejects.toThrow(outcome);
        await cancel.cancelAdminCreditDeductionCorrection({ memberId: MEMBER, correctionId: correctionId!, adminId: APPROVER });
      }
      return outcome;
    }

    it.each([["part", 3_000], ["whole", 3_000]] as const)("a %s cancel of %i cents of a voided note names all 50.00 left on it; deducting only what came back never works, deducting all of it does", async (kind, taken) => {
      const { noteB, warning, entry } = await cancelAfter(kind, "void", taken);
      expect(warning).toContain(`was voided, so $50.00 ${NOTHING_BEHIND}`);
      expect(warning).toContain("request a deduction of all $50.00 still left on that note");
      expect(entry).toMatchObject({ details: expect.stringContaining("$50.00 of the member's credit had nothing behind it there."), metadata: expect.objectContaining({ unbackedCents: 5_000 }) });
      expect(xeroNote(noteB).remainingCreditCents).toBe(0);

      expect(await deductAgain(taken)).toMatch(/NOTE_CHANGED_IN_XERO/);
      expect(await deductAgain(5_000)).toBe("completed");
      expect(await credit.getMemberCreditBalance(MEMBER)).toBe(0);
      expect(fake.snapshot().allocations).toHaveLength(0);
    });

    it.each([["part", 5_000], ["part", 3_000], ["whole", 5_000], ["whole", 3_000]] as const)("a %s cancel of %i cents of a note edited from 50.00 to 10.00 names 40.00; no deduction takes it until the note is put back", async (kind, taken) => {
      const { noteB, warning, entry } = await cancelAfter(kind, "edit", taken);
      expect(warning).toContain(`was for only $10.00, so $40.00 ${NOTHING_BEHIND}`);
      expect(warning).toContain("put back to $50.00 in Xero. If the member should not keep the $40.00, then request a deduction of it.");
      expect(entry).toMatchObject({ metadata: expect.objectContaining({ unbackedCents: 4_000 }) });
      const settled = { creditNoteId: noteB, status: "AUTHORISED", totalCents: 1_000, remainingCents: 1_000, allocations: [], payments: [], updatedAt: new Date("2026-06-01T00:00:00Z") };
      await expect(mirror.mirrorCreditNoteOutsideSpend(settled)).resolves.toMatchObject({ acted: false, reason: "nothing-to-do" });

      for (const cents of [4_000, 5_000]) expect(await deductAgain(cents)).toMatch(/NOTE_CHANGED_IN_XERO/);
      fake.editCreditNoteTotal(noteB, 5_000);
      expect(await deductAgain(4_000)).toBe("completed");
      expect(await freeOnNote(noteB)).toBe(1_000);
      expect(xeroNote(noteB).remainingCreditCents).toBe(1_000);
    });

    it.each([["part", 5_000], ["whole", 3_000]] as const)("a %s cancel says nothing of a note merely used in Xero, and the app takes that credit back itself", async (kind, taken) => {
      const { noteB, warning, entry } = await cancelAfter(kind, "use", taken);
      expect(warning).toBeNull();
      expect(entry).toMatchObject({ metadata: expect.objectContaining({ unbackedCents: 0 }) });
      const body = (await session.xero.accountingApi.getCreditNote(session.tenantId, noteB)).body.creditNotes![0]!;
      const evidence = { ...mirror.creditNoteMirrorEvidenceFrom(body)!, updatedAt: new Date("2026-06-01T00:00:00Z") };
      await expect(mirror.mirrorCreditNoteOutsideSpend(evidence)).resolves.toMatchObject({ acted: true, action: "written-down", cents: 5_000 });
      expect(await credit.getMemberCreditBalance(MEMBER)).toBe(0);
    });

    it("reaches a voided note only once the credit ahead of it is taken too", async () => {
      const { noteB: voided } = await cancelAfter("whole", "void", 3_000);
      // Credit without a note: a deduction takes it first, whatever its age.
      await db.memberCredit.create({ data: { memberId: MEMBER, amountCents: 500, type: "ADMIN_ADJUSTMENT", description: "No note" } });
      expect(await deductAgain(5_000)).toMatch(/NOTE_CHANGED_IN_XERO/);
      expect(await freeOnNote(voided)).toBe(5_000);
      expect(await deductAgain(5_500)).toBe("completed");
      expect(await credit.getMemberCreditBalance(MEMBER)).toBe(0);
    });

    it.each(["part", "whole"] as const)("a %s cancel says nothing of an untouched note", async (kind) => {
      const { noteB, warning } = await cancelAfter(kind, "none", 3_000);
      expect(warning).toBeNull();
      expect(xeroNote(noteB).remainingCreditCents).toBe(5_000);
    });
  });

  describe("against a member merge (ALP-1206)", () => {
    const COMPLETE = "member.credit.deduction.xero_correction.complete";

    // The worker and cancel open their transactions with no options; see RACE_TRANSACTION_BUDGET.
    let restoreBudget: () => void;
    beforeEach(() => { restoreBudget = raiseRaceTransactionBudget(db); });
    afterEach(() => {
      restoreBudget();
      clearPauses();
    });

    /** The officer's preview of merging MEMBER into SURVIVOR; the returned call runs that merge, which deletes MEMBER. */
    const previewedMerge = () => previewMerge(SURVIVOR, MEMBER, APPROVER);
    const mergeIntoSurvivor = async () => { await (await previewedMerge())(); };

    type Holder = Awaited<ReturnType<typeof holdInAnotherSession>>;
    /** Another writer of the surviving member's credit. It holds their key and nothing else. */
    const holdSurvivorKey = () => holdInAnotherSession(db, (tx) => credit.lockMemberCreditLedger(SURVIVOR, tx));

    /** A 25.01 deduction from a 100.00 note, approved and waiting for its worker. */
    async function reservedDeduction() {
      const { noteId } = await seedNotedGrant();
      const { request } = await approvedDeduction(2_501);
      return { noteId, requestId: request.id, correctionId: (await correctionOf(request.id)).id };
    }

    /** Completed once, on the surviving member, with Xero and the app agreeing to the cent. */
    async function expectCompletedOnSurvivor({ noteId, requestId }: { noteId: string; requestId: string }) {
      expect(await db.member.findUnique({ where: { id: MEMBER } })).toBeNull();
      expect(await correctionOf(requestId)).toMatchObject({ status: "COMPLETED", memberId: SURVIVOR });
      expect(fake.snapshot().invoices).toHaveLength(1);
      expect(xeroNote(noteId).remainingCreditCents).toBe(7_499);
      expect(await freeOnNote(noteId, SURVIVOR)).toBe(7_499);
      expect(await credit.getMemberCreditBalance(SURVIVOR)).toBe(7_499);
    }
    async function expectNoticeOnSurvivor(requestId: string) {
      const { buildAuditMemberScopeWhere } = await import("@/lib/audit-query");
      expect(await db.auditLog.count({ where: { action: COMPLETE, entityId: requestId } })).toBe(1);
      expect(await db.auditLog.count({ where: { AND: [{ action: COMPLETE, entityId: requestId }, buildAuditMemberScopeWhere(SURVIVOR, "subject")] } })).toBe(1);
    }

    /** The merge commits, then another writer takes the survivor's key: the worker's next transaction must wait for it. */
    async function expectWorkerWaitsForSurvivorKey(
      seeded: Awaited<ReturnType<typeof reservedDeduction>>,
      mergeAt: (work: () => Promise<void>) => void,
      expectStepUnwritten: () => Promise<void>,
    ) {
      let holder: Holder | undefined;
      const survivorKeyHeld = gate();
      mergeAt(async () => {
        await mergeIntoSurvivor();
        holder = await holdSurvivorKey();
        survivorKeyHeld.open();
      });
      const run = runWorker(seeded.correctionId);
      try {
        await Promise.race([survivorKeyHeld.opened, run]);
        expect(await settledOrBlockedBy(db, run, holder!.pid, "the worker"), "the worker waits on the surviving member's key").toBe("waiting");
        await expectStepUnwritten();
      } finally {
        await holder?.release();
        await run.catch(() => undefined);
      }
      await run;
      await expectCompletedOnSurvivor(seeded);
      await expectNoticeOnSurvivor(seeded.requestId);
    }

    it("a merge before the fence: the worker waits for the surviving member's key before it marks the write", async () => {
      const seeded = await reservedDeduction();
      await expectWorkerWaitsForSurvivorKey(seeded, (work) => beforeXeroCall("getCreditNote", work), async () => {
        expect(await correctionOf(seeded.requestId)).toMatchObject({ status: "RESERVED", memberId: SURVIVOR, providerMutationStartedAt: null });
        expect(fake.snapshot().invoices).toHaveLength(0);
      });
    });

    it("a merge before the line's result: the worker waits for the surviving member's key before it records the line", async () => {
      const seeded = await reservedDeduction();
      await expectWorkerWaitsForSurvivorKey(seeded, (work) => beforeXeroCall("createCreditNoteAllocation", work), async () => {
        const waiting = await correctionOf(seeded.requestId);
        expect(waiting).toMatchObject({ status: "RESERVED", memberId: SURVIVOR, lines: [{ completedAt: null, xeroInvoiceId: null }] });
        expect(waiting.providerMutationStartedAt).not.toBeNull();
      });
    });

    it("a merge before completion: the worker waits for the surviving member's key before it completes", async () => {
      const seeded = await reservedDeduction();
      await runWorker(seeded.correctionId);
      // Rewound to where a run that stopped after its last line, before completing, leaves it.
      await db.adminCreditDeductionCorrection.update({ where: { id: seeded.correctionId }, data: { status: "RESERVED", completedAt: null } });
      await db.auditLog.deleteMany({ where: { action: COMPLETE, entityId: seeded.requestId } });
      await db.xeroSyncOperation.updateMany({ where: { localModel: "AdminCreditDeductionCorrection", localId: seeded.correctionId }, data: { status: "FAILED" } });

      await expectWorkerWaitsForSurvivorKey(seeded, (work) => { seam.onClubFormat = work; }, async () => {
        const waiting = await correctionOf(seeded.requestId);
        expect(waiting).toMatchObject({ status: "RESERVED", memberId: SURVIVOR });
        expect(waiting.lines.every((line) => line.completedAt !== null)).toBe(true);
      });
    });

    it("a merge still running when the worker takes the old key: the worker waits for it, then follows the credit it moved", async () => {
      const seeded = await reservedDeduction();
      const { held: merged, arrived: worked } = await arrivingWhilePaused(db, seam.MERGE_HOLDS_KEYS, await previewedMerge(), () => runWorker(seeded.correctionId));
      expectFulfilled(merged);
      expectFulfilled(worked);
      await expectCompletedOnSurvivor(seeded);
      await expectNoticeOnSurvivor(seeded.requestId);
    });

    it("a correction that holds the member's key first makes the merge wait, then both finish", async () => {
      const seeded = await reservedDeduction();
      const runMerge = await previewedMerge();
      // The line's own row, which a merge never touches: holding the correction's row would stop the merge by itself.
      const line = await holdInAnotherSession(db, (tx) =>
        tx.$executeRaw`SELECT 1 FROM "AdminCreditDeductionCorrectionLine" WHERE "correctionId" = ${seeded.correctionId} FOR UPDATE`);
      const run = runWorker(seeded.correctionId);
      let merged = false;
      let merging: Promise<void> | undefined;
      try {
        expect(await settledOrBlockedBy(db, run, line.pid, "the worker"), "the worker is inside its line transaction").toBe("waiting");
        merging = runMerge().then(() => { merged = true; });
        merging.catch(() => undefined);
        await vi.waitFor(() => expect(merged || seam.mergeFoundKeyBusy > 0).toBe(true), { timeout: 20_000, interval: 20 });
        expect(merged, "the merge does not commit while the worker holds the key").toBe(false);
        expect(await db.member.count({ where: { id: MEMBER } })).toBe(1);
      } finally {
        await line.release();
        await Promise.allSettled([run, merging]);
      }
      await run;
      await merging;
      await expectCompletedOnSurvivor(seeded);
    });

    it("a merge between the two notes of one correction: the worker finishes the second on the surviving member (ALP-1236)", async () => {
      const { noteId } = await seedNotedGrant();
      const second = await session.xero.accountingApi.createCreditNotes(session.tenantId, { creditNotes: [{
        type: CreditNote.TypeEnum.ACCRECCREDIT, status: CreditNote.StatusEnum.AUTHORISED,
        contact: { contactID: contactId }, lineAmountTypes: LineAmountTypes.Inclusive,
        lineItems: [{ description: "Second grant", quantity: 1, unitAmount: 50, accountCode: "400", taxType: "OUTPUT2" }],
      }] });
      const secondNoteId = second.body.creditNotes![0]!.creditNoteID!;
      await db.memberCredit.create({ data: { memberId: MEMBER, amountCents: 5_000, type: "ADMIN_ADJUSTMENT", description: "Second grant", xeroCreditNoteId: secondNoteId } });
      const { request } = await approvedDeduction(12_000);
      const { id: correctionId } = await correctionOf(request.id);
      const doneLines = async () => (await correctionOf(request.id)).lines.filter((line) => line.completedAt !== null).length;
      let doneAtMerge = 0;
      beforeXeroCall({ when: async () => (await doneLines()) === 1 }, async () => {
        await mergeIntoSurvivor();
        doneAtMerge = await doneLines();
      });

      await runWorker(correctionId);
      expect(doneAtMerge, "the merge ran between the two notes").toBe(1);
      const finished = await correctionOf(request.id);
      expect(finished).toMatchObject({ status: "COMPLETED", memberId: SURVIVOR });
      expect(finished.lines.every((line) => line.completedAt !== null)).toBe(true);
      expect(fake.snapshot().invoices).toHaveLength(1);
      expect(await credit.getMemberCreditBalance(SURVIVOR)).toBe(3_000);
      expect(await freeOnNote(noteId, SURVIVOR) + await freeOnNote(secondNoteId, SURVIVOR)).toBe(3_000);
      await expectNoticeOnSurvivor(request.id);
    });

    it("the approving officer's duplicate is merged away while the worker calls Xero: the entry names the record that stays (ALP-1236)", async () => {
      await seedNotedGrant();
      const { request } = await approvedDeduction(2_501, SECOND_APPROVER);
      const { id: correctionId } = await correctionOf(request.id);
      beforeXeroCall("createCreditNoteAllocation", async () => { await (await previewMerge(APPROVER, SECOND_APPROVER, REQUESTER))(); });
      // The officer who merges is a third administrator who can sign in.
      await db.member.update({ where: { id: REQUESTER }, data: { canLogin: true, accessRoles: { create: { role: "ADMIN" } } } });

      await runWorker(correctionId);
      expect(await db.member.findUnique({ where: { id: SECOND_APPROVER } })).toBeNull();
      expect(await db.auditLog.findMany({ where: { action: COMPLETE, entityId: request.id }, select: { memberId: true } })).toEqual([{ memberId: APPROVER }]);
    });

    it("a cancel on the survivor of a deduction that took credit with a note and credit without one restores both (ALP-1236)", async () => {
      const { noteId } = await seedNotedGrant();
      await db.memberCredit.create({ data: { memberId: MEMBER, amountCents: 5_000, type: "ADMIN_ADJUSTMENT", description: "No note" } });
      const { request } = await approvedDeduction(12_000);
      const { id: correctionId, lines } = await correctionOf(request.id);
      const notedCents = lines.reduce((sum, line) => sum + line.amountCents, 0);
      expect(notedCents).toBeGreaterThan(0);
      expect(notedCents, "some of it came from the credit with no note").toBeLessThan(12_000);
      await mergeIntoSurvivor();
      expect(await credit.getMemberCreditBalance(SURVIVOR)).toBe(3_000);

      await cancelFor(SURVIVOR, correctionId);
      expect((await correctionOf(request.id)).status).toBe("CANCELLED");
      expect(await credit.getMemberCreditBalance(SURVIVOR)).toBe(15_000);
      expect(await freeOnNote(noteId, SURVIVOR)).toBe(10_000);
    });

    /** A correction whose first run Xero refused before any write, so it can be cancelled. */
    async function cancellableDeduction() {
      const seeded = await reservedDeduction();
      session.failNext({ statusCode: 400, body: { Message: "note read refused" } });
      await expect(runWorker(seeded.correctionId)).rejects.toThrow();
      return seeded;
    }
    const cancelFor = (memberId: string, correctionId: string) =>
      cancel.cancelAdminCreditDeductionCorrection({ memberId, correctionId, adminId: APPROVER });

    it("a merge while cancel reads Xero: cancel says where to go and changes nothing, and a cancel on the survivor restores the cents once", async () => {
      const { noteId, requestId, correctionId } = await cancellableDeduction();
      beforeXeroCall("getInvoices", mergeIntoSurvivor);

      await expect(cancelFor(MEMBER, correctionId)).rejects.toMatchObject({
        name: "MemberCreditValidationError", message: expect.stringContaining("merged into another member"),
      });
      expect(await correctionOf(requestId)).toMatchObject({ status: "RESERVED", memberId: SURVIVOR });
      expect((await db.xeroSyncOperation.findFirstOrThrow({ where: { localModel: "AdminCreditDeductionCorrection", localId: correctionId } })).status).toBe("FAILED");
      expect(await credit.getMemberCreditBalance(SURVIVOR)).toBe(7_499);

      await cancelFor(SURVIVOR, correctionId);
      await expect(cancelFor(SURVIVOR, correctionId)).rejects.toThrow(/already ended/);
      expect((await correctionOf(requestId)).status).toBe("CANCELLED");
      expect(await credit.getMemberCreditBalance(SURVIVOR)).toBe(10_000);
      expect(await freeOnNote(noteId, SURVIVOR)).toBe(10_000);
      expect(xeroNote(noteId).remainingCreditCents).toBe(10_000);
    });

    it("a cancel that holds the member's key first keeps the merge out, and the restored credit moves with the merge run after it", async () => {
      const { noteId, requestId, correctionId } = await cancellableDeduction();
      const runMerge = await previewedMerge();
      const operation = await holdInAnotherSession(db, (tx) =>
        tx.$executeRaw`SELECT 1 FROM "XeroSyncOperation" WHERE "localModel" = 'AdminCreditDeductionCorrection' AND "localId" = ${correctionId} FOR UPDATE`);
      const cancelling = cancelFor(MEMBER, correctionId);
      let merged = false;
      let merging: Promise<void> | undefined;
      try {
        expect(await settledOrBlockedBy(db, cancelling, operation.pid, "the cancel"), "the cancel is inside its transaction").toBe("waiting");
        merging = runMerge().then(() => { merged = true; });
        merging.catch(() => undefined);
        await vi.waitFor(() => expect(merged || seam.mergeFoundKeyBusy > 0).toBe(true), { timeout: 20_000, interval: 20 });
        expect(merged, "the merge does not commit while the cancel holds the key").toBe(false);
      } finally {
        await operation.release();
        await Promise.allSettled([cancelling, merging]);
      }
      await cancelling;
      // The restored credit is a row this merge had not counted when it started, so it refuses whole (#4855) and is run again.
      await expect(merging).rejects.toMatchObject({ name: "MemberMergeError", code: "merge_drift_in_transaction" });
      expect(await correctionOf(requestId)).toMatchObject({ status: "CANCELLED", memberId: MEMBER });
      expect(await credit.getMemberCreditBalance(MEMBER)).toBe(10_000);
      await mergeIntoSurvivor();
      expect(await correctionOf(requestId)).toMatchObject({ status: "CANCELLED", memberId: SURVIVOR });
      expect(await credit.getMemberCreditBalance(SURVIVOR)).toBe(10_000);
      expect(await freeOnNote(noteId, SURVIVOR)).toBe(10_000);
    });
  });
});
