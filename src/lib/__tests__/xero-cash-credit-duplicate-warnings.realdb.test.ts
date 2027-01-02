/**
 * #5682 (owner decision, 26 Dec 2026; `INV-PAY-173`): the finance queue's "deduct"
 * advice against real PostgreSQL and the stateful Xero fake, to the cent.
 *
 * - Case 1: a duplicate taken off the grant's own credit in the app clears by itself, and
 *   frees exactly that much of the overpayment to convert, once its Xero correction is done.
 * - Case 2: an overlap finance settled in Xero is marked as sorted by two officers
 *   (`INV-PAY-187`), which ends the advice, adds no credit and frees nothing.
 * - Case 3 and the member's other credit: a deduction that names the grant and the document
 *   takes only that document's credit and answers that grant (ALP-1205, `INV-PAY-187`), where
 *   an ordinary one takes the oldest credit and leaves the advice standing.
 *
 * Ordinary Vitest runs skip the whole file. It needs the guarded, disposable loopback
 * PostgreSQL the race harness uses, and owns its `race-5682-` fixtures. Document dates
 * precede the frozen 1 July 2026 clock.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { CreditNote, LineAmountTypes, type XeroClient } from "xero-node";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import type { SuiteEnvironmentRoleDeclaration } from "./helpers/environment-role";
import { XeroFake } from "@/test/providers/xero-fake";
import { xeroTransport } from "@/test/providers/xero-transport";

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

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const P = "race-5682";
const KIM = `${P}-kim`;
const REQUESTER = `${P}-requester`;
const APPROVER = `${P}-approver`;
const PAT = `${P}-pat`;
const HOLDERS = [KIM, PAT];
const PEOPLE = [...HOLDERS, REQUESTER, APPROVER];
const GRANT = `${P}-grant`;
const DOCUMENT = `${P}-document`;
const OLDER = `${P}-older-document`;
const RECEIPT = `${P}-receipt`;

let db: (typeof import("@/lib/prisma"))["prisma"];
let override: typeof import("@/lib/xero-test-client-override");
let credit: typeof import("@/lib/member-credit");
let queue: typeof import("@/lib/xero-cash-credits");
let worker: typeof import("@/lib/xero-admin-credit-deduction-correction");
let conversions: typeof import("@/lib/xero-cash-credit-conversion");
let marks: typeof import("@/lib/xero-cash-credit-overlap-mark");
let cancel: typeof import("@/lib/admin-credit-deduction-cancel");
let claim: typeof import("@/lib/xero-operation-claim");
let mirror: typeof import("@/lib/xero-credit-note-mirror");
let role: SuiteEnvironmentRoleDeclaration | undefined;

(RUN ? describe : describe.skip)("the finance queue's deduct advice - real PostgreSQL (#5682)", { timeout: 60_000 }, () => {
  let fake: XeroFake;
  let session: ReturnType<typeof xeroTransport>;
  let contactId: string;
  let sequence = 0;

  async function clean() {
    const corrections = (await db.adminCreditDeductionCorrection.findMany({ where: { memberId: { in: HOLDERS } }, select: { id: true } })).map((row) => row.id);
    await db.adminCreditDeductionCorrectionLine.deleteMany({ where: { correctionId: { in: corrections } } });
    const lots = (await db.memberCredit.findMany({ where: { memberId: { in: HOLDERS } }, select: { id: true } })).map((row) => row.id);
    const local = { OR: [{ localModel: "AdminCreditDeductionCorrection", localId: { in: corrections } }, { localModel: "MemberCredit", localId: { in: lots } }] };
    await db.xeroObjectLink.deleteMany({ where: local });
    await db.xeroSyncOperation.deleteMany({ where: local });
    await db.adminCreditDeductionCorrection.deleteMany({ where: { memberId: { in: HOLDERS } } });
    await db.memberCreditNoteAllocation.deleteMany({ where: { memberCreditId: { in: lots } } });
    await db.memberCreditCashAllocation.deleteMany({ where: { memberCreditId: { in: lots } } });
    // A receipt's document names its lot (#5527): unlink the lots, then drop the documents, then the lots.
    await db.memberCredit.updateMany({ where: { id: { in: lots } }, data: { xeroCashCreditId: null } });
    await db.xeroCashCredit.deleteMany({ where: { id: RECEIPT } });
    await db.memberCredit.deleteMany({ where: { memberId: { in: HOLDERS } } });
    await db.adminCreditAdjustmentRequest.deleteMany({ where: { memberId: { in: HOLDERS }, overlapGrantRequestId: { not: null } } });
    await db.adminCreditAdjustmentRequest.deleteMany({ where: { memberId: { in: HOLDERS } } });
    await db.xeroCashCredit.deleteMany({ where: { id: { in: [DOCUMENT, OLDER, RECEIPT] } } });
    // A refresh writes nothing once a later one has: each test starts with none.
    await db.xeroSyncCursor.deleteMany({ where: { resourceType: "XERO_CASH_CREDITS" } });
    await db.auditLog.deleteMany({ where: { OR: [{ targetId: { in: HOLDERS } }, { memberId: { in: PEOPLE } }, { actorMemberId: { in: PEOPLE } }] } });
  }

  /** An overpayment on Kim's Xero contact, in Xero and in the app's snapshot. */
  async function seedOverpayment(cents: number, { id = DOCUMENT, date = "2026-06-01", key = "first" } = {}) {
    const xeroDocumentId = fake.createCashCredit(`${id}-${key}`, "OVERPAYMENT", contactId, cents, date).cashCreditID;
    await db.xeroCashCredit.create({
      data: {
        id, kind: "OVERPAYMENT", xeroDocumentId, xeroContactId: contactId, currencyCode: "NZD",
        documentDate: new Date(`${date}T00:00:00.000Z`), totalCents: cents, remainingCents: cents, syncedAt: new Date("2026-07-01T00:00:00.000Z"),
      },
    });
    return xeroDocumentId;
  }

  /** Two officers convert part of an overpayment to Kim's credit. */
  async function convert(cents: number, xeroCashCreditId = DOCUMENT) {
    const { request } = await credit.createAdminAdjustmentRequest(KIM, cents, "Overpaid", REQUESTER, `${P}-key-${++sequence}`, { xeroCashCreditId });
    await credit.reviewAdminAdjustmentRequest(KIM, request.id, "APPROVE", APPROVER);
  }

  /** An own-money grant approved before #5527, as it stands: its credit, on a Xero note or with none. */
  async function legacyGrant(cents: number, { noted = true, id = GRANT, on = "2026-06-20", memberId = KIM } = {}) {
    let xeroCreditNoteId: string | null = null;
    if (noted) {
      const response = await session.xero.accountingApi.createCreditNotes(session.tenantId, { creditNotes: [{
        type: CreditNote.TypeEnum.ACCRECCREDIT, status: CreditNote.StatusEnum.AUTHORISED,
        contact: { contactID: contactId }, lineAmountTypes: LineAmountTypes.Inclusive,
        lineItems: [{ description: "Grant", quantity: 1, unitAmount: cents / 100, accountCode: "400", taxType: "OUTPUT2" }],
      }] });
      xeroCreditNoteId = response.body.creditNotes![0]!.creditNoteID!;
    }
    await db.adminCreditAdjustmentRequest.create({ data: {
      id, memberId, amountCents: cents, description: "The transfer of 1 June", idempotencyKey: `${id}-key`, requestedById: REQUESTER,
      grantAccount: "MEMBER_OWN_MONEY", status: "APPROVED", reviewedById: APPROVER, reviewedAt: new Date(`${on}T00:00:00.000Z`),
    } });
    return db.memberCredit.create({ data: { memberId, amountCents: cents, type: "ADMIN_ADJUSTMENT", description: "The transfer of 1 June", approvalRequestId: id, xeroCreditNoteId } });
  }

  /** Kim's 100.00 recorded as the app's own receipt (#5527): its grant, its credit and its overpayment in Xero. */
  async function ownReceipt(id: string, approvedOn: string) {
    const receipt = fake.createCashCredit(`${P}-receipt-key`, "OVERPAYMENT", contactId, 10_000, approvedOn).cashCreditID;
    await db.adminCreditAdjustmentRequest.create({ data: {
      id, memberId: KIM, amountCents: 10_000, description: "The transfer of 1 June", idempotencyKey: `${id}-key`, requestedById: REQUESTER,
      ownMoneyReceiptAccount: "MEMBER_RECEIPTS_BANK", status: "APPROVED", reviewedById: APPROVER, reviewedAt: new Date(`${approvedOn}T00:00:00.000Z`),
    } });
    const lot = await db.memberCredit.create({ data: { memberId: KIM, amountCents: 10_000, type: "ADMIN_ADJUSTMENT", description: "The transfer of 1 June", approvalRequestId: id } });
    await db.xeroCashCredit.create({ data: {
      id: RECEIPT, kind: "OVERPAYMENT", xeroDocumentId: receipt, xeroContactId: contactId, currencyCode: "NZD", documentDate: new Date(`${approvedOn}T00:00:00.000Z`),
      totalCents: 10_000, remainingCents: 10_000, syncedAt: new Date("2026-07-01T00:00:00.000Z"), appReceiptMemberCreditId: lot.id, xeroBankTransactionId: `${P}-bank`,
    } });
    await db.memberCredit.update({ where: { id: lot.id }, data: { xeroCashCreditId: RECEIPT } });
    return receipt;
  }

  /** Two officers deduct credit; its Xero correction, if any, is left queued. */
  async function deduct(cents: number) {
    const { request } = await credit.createAdminAdjustmentRequest(KIM, -cents, "Credited twice", REQUESTER, `${P}-key-${++sequence}`, null);
    return credit.reviewAdminAdjustmentRequest(KIM, request.id, "APPROVE", APPROVER);
  }

  /** One outbox pass over a correction's operation, as the queue runs it. */
  async function correctInXero(correctionId: string) {
    const operation = await db.xeroSyncOperation.findFirstOrThrow({ where: { localModel: "AdminCreditDeductionCorrection", localId: correctionId } });
    const claimed = await claim.claimXeroSyncOperationToRunning(operation.id, { direction: "OUTBOUND" });
    if (!claimed) throw new Error("operation not claimable");
    await worker.completeAdminCreditDeductionCorrection({ syncOperation: claimed, payload: { queueType: "ADMIN_CREDIT_DEDUCTION_CORRECTION", correctionId } });
  }

  /** Finance uses part of the overpayment by hand in Xero, and the queue is refreshed. */
  async function resolveInXero(xeroDocumentId: string, cents: number, id = DOCUMENT) {
    const invoice = fake.createInvoice(`${id}-invoice-${++sequence}`, contactId, cents);
    const { allocationID } = fake.allocateCashCredit(`${id}-by-hand-${sequence}`, xeroDocumentId, invoice.invoiceID, cents);
    await db.xeroCashCredit.update({ where: { id }, data: { remainingCents: { decrement: cents } } });
    return allocationID;
  }

  /** Case 2 up to the false advice: $300 overpaid, a $100 grant, $200 converted, and the $100 hold-back used in Xero. */
  async function overlapSettledInXero({ granted = false, key = "first" } = {}) {
    const xeroDocumentId = await seedOverpayment(30_000, { key });
    if (!granted) await legacyGrant(10_000);
    await convert(20_000);
    return { xeroDocumentId, allocationID: await resolveInXero(xeroDocumentId, 10_000) };
  }

  /** One officer asks for a grant's overlap with a document to be marked as sorted in Xero. */
  async function askMark(cents: number, { grantRequestId = GRANT, xeroCashCreditId = DOCUMENT, memberId = KIM } = {}) {
    const { request } = await credit.createAdminAdjustmentRequest(memberId, cents, "Refunded in Xero", REQUESTER, `${P}-key-${++sequence}`, { sortedInXero: { grantRequestId, xeroCashCreditId } });
    return request.id;
  }
  const approve = (requestId: string, memberId = KIM) => credit.reviewAdminAdjustmentRequest(memberId, requestId, "APPROVE", APPROVER);
  async function mark(cents: number, names: { grantRequestId?: string; xeroCashCreditId?: string } = {}) {
    const requestId = await askMark(cents, names);
    await approve(requestId);
    return requestId;
  }
  /** One officer asks to deduct a grant's duplicate from the credit converted from a document, and only from that. */
  async function askNamed(cents: number, { grantRequestId = GRANT, xeroCashCreditId = DOCUMENT, memberId = KIM } = {}) {
    const { request } = await credit.createAdminAdjustmentRequest(memberId, -cents, "Credited twice", REQUESTER, `${P}-key-${++sequence}`, { duplicateDeduction: { grantRequestId, xeroCashCreditId } });
    return request.id;
  }
  async function deductNamed(cents: number, names: { grantRequestId?: string; xeroCashCreditId?: string } = {}) {
    const requestId = await askNamed(cents, names);
    await approve(requestId);
    return requestId;
  }
  const withdraw = (requestId: string) => marks.withdrawOverlapMark({ memberId: KIM, requestId, adminId: REQUESTER, reason: "Marked the wrong grant" });

  /** Until this many transactions wait for one advisory key. */
  async function waitersOn(tx: Prisma.TransactionClient, family: "member-credit-ledger" | "xero-cash-credit-document", key: string, count: number) {
    await vi.waitFor(async () => {
      const [waiting] = await tx.$queryRaw<{ count: number }[]>`
        SELECT COUNT(*)::int AS count FROM pg_locks
        WHERE locktype = 'advisory' AND NOT granted
          AND classid = hashtext(${family})::oid
          AND objid = hashtext(${key})::oid`;
      expect(waiting?.count).toBe(count);
    }, { timeout: 5_000 });
  }

  /** Start each writer in turn while Kim's credit ledger is held, so they take its key in this order, then let them run. */
  async function inKeyOrder(writers: readonly (() => Promise<unknown>)[]) {
    const runs: Promise<PromiseSettledResult<unknown>>[] = [];
    let barrierError: unknown;
    try {
      await db.$transaction(async (tx) => {
        await credit.lockMemberCreditLedger(KIM, tx);
        for (const [index, writer] of writers.entries()) {
          runs.push(Promise.allSettled([writer()]).then(([result]) => result!));
          await waitersOn(tx, "member-credit-ledger", KIM, index + 1);
        }
      }, { timeout: 20_000 });
    } catch (error) {
      barrierError = error;
    }
    const results = await Promise.all(runs);
    if (barrierError) throw barrierError;
    return results;
  }
  const refusedWith = (message: RegExp) => ({ status: "rejected", reason: expect.objectContaining({ message: expect.stringMatching(message) }) });

  const balance = () => credit.getMemberCreditBalance(KIM, db as never);
  const row = async (id = DOCUMENT) => (await queue.listXeroCashCreditQueue(db)).rows.find((entry) => entry.id === id)!;
  /** What the queue lists for a document: each kind, its cents, and its parts' cents. */
  const listed = async (id = DOCUMENT) => (await row(id)).mismatches.map((flag) => [flag.kind, flag.cents, ...(flag.parts ?? []).map((part) => part.cents)]);

  /** What the officer reads for a document's possible duplicate: what each part asks for, and its cents. */
  const asks = async (id = DOCUMENT) => (await row(id)).mismatches.flatMap((flag) => flag.parts ?? []).map(({ cents, message }) => [
    /^Already deducted in the app/.test(message) ? "resolve in Xero" : /^Held back from conversion to cover/.test(message) ? "held back" : /^More than the hold-back covers, from an approved/.test(message) ? "deduct" : message,
    cents,
  ]);
  /** The converted credit members still have from a document, spent or not: conversions less deductions of it. */
  const convertedFrom = async (id = DOCUMENT) => (await db.memberCredit.aggregate({ where: { memberId: { in: HOLDERS }, xeroCashCreditId: id }, _sum: { amountCents: true } }))._sum.amountCents ?? 0;

  beforeAll(async () => {
    assertSafeRaceDbUrl(DB_URL, "Xero cash-credit duplicate warnings");
    process.env.DATABASE_URL = DB_URL;
    const { declareEnvironmentRoleForSuite } = await import("./helpers/environment-role");
    role = declareEnvironmentRoleForSuite("non-production");
    ({ prisma: db } = await import("@/lib/prisma"));
    override = await import("@/lib/xero-test-client-override");
    credit = await import("@/lib/member-credit");
    queue = await import("@/lib/xero-cash-credits");
    worker = await import("@/lib/xero-admin-credit-deduction-correction");
    conversions = await import("@/lib/xero-cash-credit-conversion");
    marks = await import("@/lib/xero-cash-credit-overlap-mark");
    cancel = await import("@/lib/admin-credit-deduction-cancel");
    claim = await import("@/lib/xero-operation-claim");
    mirror = await import("@/lib/xero-credit-note-mirror");
    await clean();
    await db.member.deleteMany({ where: { id: { in: PEOPLE } } });
    for (const id of PEOPLE) {
      await db.member.create({ data: { id, email: `${id}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Warning", lastName: "Race", ageTier: "ADULT" } });
    }
  }, 60_000);

  beforeEach(async () => {
    await clean();
    fake = new XeroFake(`${P}-`);
    session = xeroTransport(fake);
    override.setXeroClientForTests({ tenantId: session.tenantId, xero: session.xero as XeroClient });
    contactId = fake.createContact(`${P}-contact`, KIM).contactID;
    await db.member.update({ where: { id: PAT }, data: { xeroContactId: null } });
    await db.member.update({ where: { id: KIM }, data: { xeroContactId: contactId } });
  }, 60_000);

  afterAll(async () => {
    try {
      if (!db) return;
      await clean();
      await db.member.deleteMany({ where: { id: { in: PEOPLE } } });
    } finally {
      override?.resetXeroClientForTests();
      role?.restore();
    }
  }, 60_000);

  it.each([true, false])("case 1 (grant on a Xero note: %s): the duplicate deducted from the grant's own credit clears the advice", async (noted) => {
    await seedOverpayment(30_000);
    await convert(30_000);
    await legacyGrant(10_000, { noted });
    expect(await balance()).toBe(40_000);
    expect(await listed()).toEqual([["EARLIER_OWN_MONEY_GRANT", 10_000, 10_000]]);

    const { correctionId } = await deduct(10_000);
    expect(await balance()).toBe(30_000);
    // Cleared as soon as the credit is reserved: advice to deduct again would take money Kim paid.
    expect(await listed()).toEqual([]);
    if (noted) await correctInXero(correctionId!);
    expect(await listed()).toEqual([]);
    expect(await row()).toMatchObject({ convertibleCents: 0, convertLimitedBy: "ALREADY_CREDIT" });
  });

  it("a deduction of the grant's own credit frees exactly those cents to convert, once Xero's correction is done", async () => {
    await seedOverpayment(30_000);
    await legacyGrant(10_000);
    await convert(20_000);
    expect(await row()).toMatchObject({ convertibleCents: 0, convertLimitedBy: "EARLIER_OWN_MONEY_GRANT" });

    const { correctionId } = await deduct(4_000);
    // A reserved deduction can still be cancelled, which would give the cents back beside the conversion.
    expect(await row()).toMatchObject({ convertibleCents: 0 });
    await correctInXero(correctionId!);
    expect(await row()).toMatchObject({ convertibleCents: 4_000 });
    await expect(convert(4_001)).rejects.toThrow();
    await convert(4_000);
    expect(await balance()).toBe(30_000);
    expect(await row()).toMatchObject({ convertibleCents: 0 });
  });

  it("a cancelled deduction of the grant's own credit brings the advice back and frees nothing", async () => {
    await seedOverpayment(30_000);
    await convert(30_000);
    await legacyGrant(10_000);
    const { correctionId } = await deduct(10_000);
    expect(await listed()).toEqual([]);
    await cancel.cancelAdminCreditDeductionCorrection({ memberId: KIM, correctionId: correctionId!, adminId: APPROVER });
    expect(await balance()).toBe(40_000);
    expect(await listed()).toEqual([["EARLIER_OWN_MONEY_GRANT", 10_000, 10_000]]);
    expect(await row()).toMatchObject({ convertibleCents: 0 });
  });

  it("a completed deduction undone in Xero counts for nothing again: Kim has those cents back, so none are freed to convert", async () => {
    await seedOverpayment(30_000);
    await legacyGrant(10_000);
    await convert(20_000);
    const { correctionId } = await deduct(4_000);
    await correctInXero(correctionId!);
    expect(await row()).toMatchObject({ convertibleCents: 4_000 });

    // Finance takes the correction's invoice off the note in Xero, and the app reads the note again.
    const { xeroCreditNoteId } = await db.memberCredit.findUniqueOrThrow({ where: { approvalRequestId: GRANT } });
    await expect(mirror.mirrorCreditNoteOutsideSpend({
      creditNoteId: xeroCreditNoteId!, status: "AUTHORISED", totalCents: 10_000, remainingCents: 10_000, allocations: [], payments: [], updatedAt: new Date("2026-06-25T00:00:00.000Z"),
    })).resolves.toMatchObject({ acted: true, cents: 4_000 });
    expect(await balance()).toBe(30_000);
    expect(await row()).toMatchObject({ convertibleCents: 0, convertLimitedBy: "EARLIER_OWN_MONEY_GRANT" });
    await expect(convert(4_000)).rejects.toThrow(/None of this overpayment can be converted/);
  });

  /** The app reads the grant's $100.00 note again, with this much of it left in Xero. */
  async function readNote(remainingCents: number) {
    const { xeroCreditNoteId } = await db.memberCredit.findUniqueOrThrow({ where: { approvalRequestId: GRANT } });
    const read = await mirror.mirrorCreditNoteOutsideSpend({
      creditNoteId: xeroCreditNoteId!, status: "AUTHORISED", totalCents: 10_000, remainingCents, allocations: [],
      payments: remainingCents === 10_000 ? [] : [{ paymentId: `${P}-refund`, cents: 10_000 - remainingCents }], updatedAt: new Date("2026-06-25T00:00:00.000Z"),
    });
    expect(read).toMatchObject({ acted: true });
  }
  async function deductInXero(cents: number) {
    const { correctionId } = await deduct(cents);
    await correctInXero(correctionId!);
  }

  // $300.00 overpaid, a $100.00 grant on a note and $200.00 converted: only what still stands deducted may be converted.
  // Each step is Kim's balance after it and what the overpayment then offers.
  it.each([
    ["outside spending cannot stand in for a deduction undone in Xero", [["outside", 6_000], ["deduct", 4_000], ["undone", 4_000]], 24_000, 0],
    ["the same, with the outside spending after the undo", [["deduct", 4_000], ["undone", 4_000], ["outside", 6_000]], 24_000, 0],
    ["a deduction made after outside spending was undone still counts", [["outside", 6_000], ["undone", 6_000], ["deduct", 4_000]], 26_000, 4_000],
    ["a deduction beside outside spending still counts", [["outside", 6_000], ["deduct", 4_000]], 20_000, 4_000],
    // Xero does not say which of the two came back, so the app takes the deduction to have (a stated limit).
    ["outside spending undone beside a deduction counts against it", [["outside", 6_000], ["deduct", 4_000], ["undone", 6_000]], 26_000, 0],
  ] as const)("on the grant's note, %s", async (_name, steps, balanceCents, convertibleCents) => {
    await seedOverpayment(30_000);
    await legacyGrant(10_000);
    await convert(20_000);
    let leftOnNote = 10_000;
    for (const [step, cents] of steps) {
      leftOnNote += step === "undone" ? cents : -cents;
      if (step === "deduct") await deductInXero(cents);
      else await readNote(leftOnNote);
    }
    expect(await balance()).toBe(balanceCents);
    expect(await row()).toMatchObject({ convertibleCents });
    if (convertibleCents === 0) await expect(convert(1)).rejects.toThrow(/None of this overpayment can be converted/);
  });

  it("case 2: the hold-back resolved in Xero turns into deduct advice, though Kim holds the right money", async () => {
    const xeroDocumentId = await seedOverpayment(30_000);
    await legacyGrant(10_000);
    await convert(20_000);
    expect(await listed()).toEqual([["EARLIER_OWN_MONEY_GRANT", 10_000, 10_000]]);
    expect((await row()).mismatches[0]!.parts![0]!.message).toMatch(/^Held back from conversion/);
    await resolveInXero(xeroDocumentId, 10_000);
    expect(await balance()).toBe(30_000);
    expect((await row()).mismatches[0]!.parts![0]!.message).toMatch(/^More than the hold-back covers/);
  });

  it("case 2: two officers mark it as sorted in Xero, which clears the advice, adds no credit and frees nothing", async () => {
    await overlapSettledInXero();
    const requestId = await askMark(10_000);
    // Waiting for a second officer: it is shown, and changes nothing.
    expect(await listed()).toEqual([["EARLIER_OWN_MONEY_GRANT", 10_000, 10_000]]);
    expect((await row()).overlapMarks).toEqual([{ requestId, grantRequestId: GRANT, memberId: KIM, amountCents: 10_000, pending: true, grantedOn: "2026-06-20", grantAmountCents: 10_000,
      document: { kind: "OVERPAYMENT", documentDate: "2026-06-01", totalCents: 30_000, remainingCents: 20_000 } }]);
    await expect(credit.reviewAdminAdjustmentRequest(KIM, requestId, "APPROVE", REQUESTER)).rejects.toThrow(/different admin/);

    const before = { credits: await db.memberCredit.count({ where: { memberId: KIM } }), operations: await db.xeroSyncOperation.count() };
    expect(await approve(requestId)).toMatchObject({ decision: "APPROVE", credit: null, correctionId: null });
    expect({ credits: await db.memberCredit.count({ where: { memberId: KIM } }), operations: await db.xeroSyncOperation.count() }).toEqual(before);
    expect(await balance()).toBe(30_000);
    expect(await listed()).toEqual([]);
    expect(await row()).toMatchObject({ convertibleCents: 0, overlapMarks: [expect.objectContaining({ requestId, pending: false })] });

    const audits = await db.auditLog.findMany({ where: { entityId: requestId }, orderBy: { createdAt: "asc" }, select: { action: true, details: true, metadata: true } });
    expect(audits.map((audit) => audit.action).sort()).toEqual(["member.credit.overlap_mark.approve", "member.credit.overlap_mark.request"]);
    for (const audit of audits) {
      expect(audit.details).toContain("100.00");
      expect(audit.details).toContain(GRANT);
      expect(audit.details).not.toContain("+");
      expect(JSON.stringify(audit.metadata ?? {})).not.toContain("member-facing");
    }
    await expect(approve(requestId)).rejects.toThrow(/already been reviewed/);
  });

  it("shows the second officer what Xero held on the overpayment, and what left it that no approved mark covers", async () => {
    const readAt = new Date("2026-07-01T00:00:00.000Z");
    // $300.00 paid and all converted, then a grant: the advice is there, but nothing has left Xero.
    const seeded = await seedOverpayment(30_000);
    await convert(30_000);
    await legacyGrant(10_000);
    const early = await askMark(10_000);
    const shown = async (requestId: string) => {
      const [onCard, inQueue] = await Promise.all([credit.getPendingAdminAdjustmentRequests(KIM), credit.getAdminAdjustmentRequests()]);
      const figures = [onCard.find((entry) => entry.id === requestId)!.overlapXeroFigures, inQueue.find((entry) => entry.id === requestId)!.overlapXeroFigures];
      expect(figures[0]).toEqual(figures[1]);
      return figures[0];
    };
    expect(await shown(early)).toEqual({ remainingCents: 30_000, readAt, leftOutsideAppCents: 0, xeroShortOfCreditCents: 0, unnamedDeductionsSinceGrantCents: null });
    await credit.reviewAdminAdjustmentRequest(KIM, early, "REJECT", APPROVER);
    // $100.00 then leaves it in Xero by hand. All $300.00 was converted, so that was converted credit and none of the grant's: a mark settles nothing.
    await resolveInXero(seeded, 10_000);
    const mistaken = await askMark(10_000);
    expect(await shown(mistaken)).toEqual({ remainingCents: 20_000, readAt, leftOutsideAppCents: 0, xeroShortOfCreditCents: 10_000, unnamedDeductionsSinceGrantCents: null });
    await credit.reviewAdminAdjustmentRequest(KIM, mistaken, "REJECT", APPROVER);

    await clean();
    await overlapSettledInXero({ key: "second" });
    const [first, second] = [await askMark(4_000), await askMark(6_000)];
    expect(await shown(first)).toEqual({ remainingCents: 20_000, readAt, leftOutsideAppCents: 10_000, xeroShortOfCreditCents: 0, unnamedDeductionsSinceGrantCents: null });
    await approve(first);
    expect(await shown(second)).toEqual({ remainingCents: 20_000, readAt, leftOutsideAppCents: 6_000, xeroShortOfCreditCents: 0, unnamedDeductionsSinceGrantCents: null });
    // A decided mark carries no figure: it was judged on Xero as it was then.
    expect((await credit.getAdminAdjustmentRequests("ALL")).find((entry) => entry.id === first)!.overlapXeroFigures).toBeNull();
    // Credit on its way back to the overpayment since that reading: the balance still shows, the difference is not judged.
    const lot = await db.memberCredit.findFirstOrThrow({ where: { memberId: KIM, xeroCashCreditId: DOCUMENT } });
    await db.memberCreditCashAllocation.create({ data: { memberCreditId: lot.id, xeroCashCreditId: DOCUMENT, appliedToBookingId: `${P}-booking`, heldCents: 0, returningCents: 100 } });
    expect(await shown(second)).toEqual({ remainingCents: 20_000, readAt, leftOutsideAppCents: null, xeroShortOfCreditCents: null, unnamedDeductionsSinceGrantCents: null });
  });

  it("a mark a second officer refuses changes nothing, and can be asked for again", async () => {
    await overlapSettledInXero();
    const requestId = await askMark(10_000);
    await credit.reviewAdminAdjustmentRequest(KIM, requestId, "REJECT", APPROVER);
    expect(await listed()).toEqual([["EARLIER_OWN_MONEY_GRANT", 10_000, 10_000]]);
    expect((await row()).overlapMarks).toEqual([]);
    await expect(withdraw(requestId)).rejects.toThrow(/not in force/);
    await mark(10_000);
    expect(await listed()).toEqual([]);
  });

  it("a withdrawn mark brings the advice back, once, and is recorded with its reason", async () => {
    await overlapSettledInXero();
    const requestId = await mark(10_000);
    await withdraw(requestId);
    expect(await listed()).toEqual([["EARLIER_OWN_MONEY_GRANT", 10_000, 10_000]]);
    expect((await row()).overlapMarks).toEqual([]);
    expect(await db.adminCreditAdjustmentRequest.findUniqueOrThrow({ where: { id: requestId } })).toMatchObject({
      status: "APPROVED", overlapWithdrawnById: REQUESTER, overlapWithdrawnReason: "Marked the wrong grant", overlapWithdrawnAt: expect.any(Date),
    });
    await expect(withdraw(requestId)).rejects.toThrow(/not in force/);
    expect(await db.auditLog.count({ where: { entityId: requestId, action: "member.credit.overlap_mark.withdraw" } })).toBe(1);
    expect(await balance()).toBe(30_000);
  });

  it("the same request sent twice is one mark, and its key takes no other names", async () => {
    await overlapSettledInXero();
    const ask = (source: Parameters<typeof credit.createAdminAdjustmentRequest>[5]) =>
      credit.createAdminAdjustmentRequest(KIM, 10_000, "Refunded in Xero", REQUESTER, `${P}-replayed`, source);
    const names = { grantRequestId: GRANT, xeroCashCreditId: DOCUMENT };
    const first = await ask({ sortedInXero: names });
    expect(await ask({ sortedInXero: names })).toMatchObject({ replayed: true, request: { id: first.request.id } });
    await expect(ask({ sortedInXero: { ...names, xeroCashCreditId: OLDER } })).rejects.toThrow(/already used/);
    await expect(ask({ sortedInXero: { ...names, grantRequestId: `${P}-other` } })).rejects.toThrow(/already used/);
    await expect(ask("GOODWILL")).rejects.toThrow(/already used/);
  });

  it("marks no more than the possible duplicate, to the cent, and nothing before it is settled in Xero", async () => {
    const xeroDocumentId = await seedOverpayment(30_000);
    await legacyGrant(10_000);
    await convert(20_000);
    await expect(askMark(1)).rejects.toThrow(/nothing to mark/);
    await resolveInXero(xeroDocumentId, 4_000);
    await expect(askMark(4_001)).rejects.toThrow(/at most \$40\.00/);
    await mark(4_000);
    // The rest of the hold-back is still open in Xero, so it is still listed.
    expect(await listed()).toEqual([["EARLIER_OWN_MONEY_GRANT", 6_000, 6_000]]);
    expect((await row()).mismatches[0]!.parts![0]!.message).toMatch(/^Held back from conversion/);
    await resolveInXero(xeroDocumentId, 6_000);
    await expect(askMark(6_001)).rejects.toThrow(/at most \$60\.00/);
    await mark(6_000);
    expect(await listed()).toEqual([]);
  });

  it("one mark covers a grant larger than the converted credit, when finance settled all of it in Xero", async () => {
    const xeroDocumentId = await seedOverpayment(15_000);
    await legacyGrant(10_000);
    await convert(5_000);
    await resolveInXero(xeroDocumentId, 10_000);
    // The advice to deduct stops at the $50 converted; the mark may name the whole $100 settled.
    expect(await listed()).toEqual([["EARLIER_OWN_MONEY_GRANT", 5_000, 5_000]]);
    expect((await row()).mismatches[0]!.parts![0]!.grants).toEqual([expect.objectContaining({ requestId: GRANT, markableCents: 10_000 })]);
    await expect(askMark(10_001)).rejects.toThrow(/at most \$100\.00/);
    await mark(10_000);
    expect(await listed()).toEqual([]);
    expect(await balance()).toBe(15_000);
  });

  it("a mark cannot hide the part of a grant that really is credited twice", async () => {
    const xeroDocumentId = await seedOverpayment(10_000);
    await convert(5_000);
    await legacyGrant(10_000);
    await resolveInXero(xeroDocumentId, 5_000);
    await expect(askMark(5_001)).rejects.toThrow(/at most \$50\.00/);
    await mark(5_000);
    expect(await balance()).toBe(15_000);
    expect(await listed()).toEqual([["EARLIER_OWN_MONEY_GRANT", 5_000, 5_000]]);
    // Those $50 were settled once: a second mark could only repeat the first, so the advice is what is left.
    await deduct(5_000);
    expect(await listed()).toEqual([]);
  });

  it("names only an approved grant of this member's that the document's advice lists", async () => {
    await overlapSettledInXero();
    await expect(askMark(10_000, { grantRequestId: `${P}-other` })).rejects.toThrow(/nothing to mark/);
    await expect(askMark(10_000, { xeroCashCreditId: OLDER })).rejects.toThrow(/was not found/);
    await expect(credit.createAdminAdjustmentRequest(REQUESTER, 10_000, "Not theirs", APPROVER, `${P}-key-${++sequence}`, { sortedInXero: { grantRequestId: GRANT, xeroCashCreditId: DOCUMENT } })).rejects.toThrow(/nothing to mark/);
  });

  it("approval reads Xero again: a balance back on the document, a changed contact or a failed read refuses the mark", async () => {
    const { xeroDocumentId, allocationID } = await overlapSettledInXero();
    const requestId = await askMark(10_000);
    // Finance removes the hand allocation in Xero after the last refresh, so the money is on the overpayment again.
    fake.deleteCashAllocation(xeroDocumentId, allocationID);
    await expect(approve(requestId)).rejects.toThrow(/nothing to mark/);
    await resolveInXero(xeroDocumentId, 10_000);
    await db.xeroCashCredit.update({ where: { id: DOCUMENT }, data: { remainingCents: 20_000 } });

    await db.xeroCashCredit.update({ where: { id: DOCUMENT }, data: { xeroContactId: `${P}-moved` } });
    await expect(approve(requestId)).rejects.toThrow(/Refresh the list from Xero/);
    await db.xeroCashCredit.update({ where: { id: DOCUMENT }, data: { xeroContactId: contactId } });

    override.setXeroClientForTests({ tenantId: session.tenantId, xero: { accountingApi: {} } as XeroClient });
    await expect(approve(requestId)).rejects.toThrow(/Xero could not be read/);
    override.setXeroClientForTests({ tenantId: session.tenantId, xero: session.xero as XeroClient });
    expect(await db.adminCreditAdjustmentRequest.findUniqueOrThrow({ where: { id: requestId } })).toMatchObject({ status: "PENDING", reviewedById: null });
    await approve(requestId);
  });

  it("waits for a deduction already asked for, which may be the same duplicate", async () => {
    await overlapSettledInXero();
    const requestId = await askMark(10_000);
    const { request: deduction } = await credit.createAdminAdjustmentRequest(KIM, -10_000, "Credited twice", REQUESTER, `${P}-key-${++sequence}`, null);
    await expect(approve(requestId)).rejects.toThrow(/deduction/);
    await expect(askMark(10_000)).rejects.toThrow(/deduction/);
    await credit.reviewAdminAdjustmentRequest(KIM, deduction.id, "REJECT", APPROVER);
    await approve(requestId);
    expect(await listed()).toEqual([]);
  });

  it("a mark whose grant is later deducted does nothing more, and one on a document Xero refills leaves the hold-back", async () => {
    const { xeroDocumentId, allocationID } = await overlapSettledInXero();
    await mark(10_000);
    await db.xeroCashCredit.update({ where: { id: DOCUMENT }, data: { remainingCents: 30_000 } });
    expect(await listed()).toEqual([["EARLIER_OWN_MONEY_GRANT", 10_000, 10_000]]);
    expect(await row()).toMatchObject({ convertibleCents: 0, convertLimitedBy: "EARLIER_OWN_MONEY_GRANT" });
    await db.xeroCashCredit.update({ where: { id: DOCUMENT }, data: { remainingCents: 20_000 } });

    const { correctionId } = await deduct(10_000);
    await correctInXero(correctionId!);
    expect(await listed()).toEqual([]);
    expect(await row()).toMatchObject({ convertibleCents: 0 });
    // The mark frees nothing: only the deduction's own cents can be converted if Xero's balance comes back.
    fake.deleteCashAllocation(xeroDocumentId, allocationID);
    await db.xeroCashCredit.update({ where: { id: DOCUMENT }, data: { remainingCents: 30_000 } });
    expect(await row()).toMatchObject({ convertibleCents: 10_000 });
  });

  it("one mark ends the advice for its grant on every overpayment, and is shown on each", async () => {
    await seedOverpayment(10_000, { id: OLDER, date: "2026-05-01" });
    await seedOverpayment(10_000);
    await convert(10_000, OLDER);
    await convert(10_000);
    await legacyGrant(10_000);
    expect([await listed(OLDER), await listed()]).toEqual([[["EARLIER_OWN_MONEY_GRANT", 10_000, 10_000]], [["EARLIER_OWN_MONEY_GRANT", 10_000, 10_000]]]);
    const requestId = await mark(10_000);
    expect([await listed(OLDER), await listed()]).toEqual([[], []]);
    expect((await row(OLDER)).overlapMarks.map((entry) => entry.requestId)).toEqual([requestId]);
    // One grant is one payment's money: it cannot be marked again on the other.
    await expect(askMark(1, { xeroCashCreditId: OLDER })).rejects.toThrow(/nothing to mark/);
  });

  it("race: two officers approving one mark, the second finds it reviewed", async () => {
    await overlapSettledInXero();
    const requestId = await askMark(10_000);
    const results = await inKeyOrder([() => approve(requestId), () => approve(requestId)]);
    expect(results[0]).toMatchObject({ status: "fulfilled" });
    expect(results[1]).toMatchObject(refusedWith(/already been reviewed/));
    expect(await db.auditLog.count({ where: { entityId: requestId, action: "member.credit.overlap_mark.approve" } })).toBe(1);
  });

  it("race: two marks of one grant, the second finds the first's cents gone", async () => {
    await overlapSettledInXero();
    const [first, second] = [await askMark(10_000), await askMark(10_000)];
    const results = await inKeyOrder([() => approve(first), () => approve(second)]);
    expect(results[0]).toMatchObject({ status: "fulfilled" });
    expect(results[1]).toMatchObject(refusedWith(/nothing to mark/));
    expect(await db.adminCreditAdjustmentRequest.findUniqueOrThrow({ where: { id: second } })).toMatchObject({ status: "PENDING" });
  });

  it("race: a withdrawal sent twice is recorded once", async () => {
    await overlapSettledInXero();
    const requestId = await mark(10_000);
    const results = await inKeyOrder([() => withdraw(requestId), () => withdraw(requestId)]);
    expect(results[0]).toMatchObject({ status: "fulfilled" });
    expect(results[1]).toMatchObject(refusedWith(/not in force/));
    expect(await db.auditLog.count({ where: { entityId: requestId, action: "member.credit.overlap_mark.withdraw" } })).toBe(1);
  });

  it.each([
    ["withdrawn first: there is no mark in force to withdraw, and the approval stands", "withdraw", "approve"],
    ["approved first: the mark is made, then withdrawn", "approve", "withdraw"],
  ] as const)("race: one mark approved and withdrawn at once, %s", async (_name, first, second) => {
    await overlapSettledInXero();
    const requestId = await askMark(10_000);
    const writers = { approve: () => approve(requestId), withdraw: () => withdraw(requestId) };
    const results = await inKeyOrder([writers[first], writers[second]]);
    const outcome = { [first]: results[0], [second]: results[1] };
    expect(outcome.approve).toMatchObject({ status: "fulfilled" });
    expect(outcome.withdraw).toMatchObject(first === "withdraw" ? refusedWith(/not in force/) : { status: "fulfilled" });
    // Whichever order, the row says what happened: approved, and withdrawn only if the withdrawal found it approved.
    const stored = await db.adminCreditAdjustmentRequest.findUniqueOrThrow({ where: { id: requestId } });
    expect([stored.status, stored.overlapWithdrawnAt !== null]).toEqual(["APPROVED", first === "approve"]);
    expect(await db.auditLog.count({ where: { entityId: requestId, action: "member.credit.overlap_mark.withdraw" } })).toBe(first === "approve" ? 1 : 0);
    expect(await listed()).toEqual(first === "approve" ? [["EARLIER_OWN_MONEY_GRANT", 10_000, 10_000]] : []);
  });

  it("race: a deduction approved just before the mark, which then has nothing to mark", async () => {
    await overlapSettledInXero();
    const requestId = await askMark(10_000);
    const { request: deduction } = await credit.createAdminAdjustmentRequest(KIM, -10_000, "Credited twice", REQUESTER, `${P}-key-${++sequence}`, null);
    const results = await inKeyOrder([
      () => credit.reviewAdminAdjustmentRequest(KIM, deduction.id, "APPROVE", APPROVER),
      () => approve(requestId),
    ]);
    expect(results[0]).toMatchObject({ status: "fulfilled" });
    expect(results[1]).toMatchObject(refusedWith(/nothing to mark/));
    expect(await balance()).toBe(20_000);
  });

  it.each(["deduction", "conversion"] as const)("race: %s first, a deduction of the grant's own credit and a conversion never leave more than was paid", async (first) => {
    await seedOverpayment(30_000);
    await legacyGrant(10_000, { noted: false });
    await convert(20_000);
    const { request: deduction } = await credit.createAdminAdjustmentRequest(KIM, -10_000, "Credited twice", REQUESTER, `${P}-key-${++sequence}`, null);
    // Asked for before there is room: approval is what decides.
    const conversion = await db.adminCreditAdjustmentRequest.create({ data: {
      memberId: KIM, amountCents: 10_000, description: "The rest", idempotencyKey: `${P}-key-${++sequence}`, requestedById: REQUESTER, xeroCashCreditId: DOCUMENT,
    } });
    const deductIt = () => approve(deduction.id);
    const convertIt = () => approve(conversion.id);
    const results = await inKeyOrder(first === "deduction" ? [deductIt, convertIt] : [convertIt, deductIt]);
    if (first === "deduction") {
      expect(results).toMatchObject([{ status: "fulfilled" }, { status: "fulfilled" }]);
      expect(await balance()).toBe(30_000);
    } else {
      expect(results).toMatchObject([refusedWith(/None of this overpayment can be converted/), { status: "fulfilled" }]);
      expect(await balance()).toBe(20_000);
    }
  });

  it.each(["cancel", "mark"] as const)("race: a queued correction cancelled as a mark is approved, %s first: the mark needs the advice the cancel brings back", async (first) => {
    await overlapSettledInXero();
    const requestId = await askMark(10_000);
    // The deduction is made with its Xero correction still queued, so there is nothing to mark until it is cancelled.
    const { correctionId } = await deduct(10_000);
    const writers = {
      cancel: () => cancel.cancelAdminCreditDeductionCorrection({ memberId: KIM, correctionId: correctionId!, adminId: APPROVER }),
      mark: () => approve(requestId),
    };
    const results = await inKeyOrder(first === "cancel" ? [writers.cancel, writers.mark] : [writers.mark, writers.cancel]);
    expect(results).toMatchObject(first === "cancel" ? [{ status: "fulfilled" }, { status: "fulfilled" }] : [refusedWith(/nothing to mark/), { status: "fulfilled" }]);
    expect(await balance()).toBe(30_000);
    expect(await listed()).toEqual(first === "cancel" ? [] : [["EARLIER_OWN_MONEY_GRANT", 10_000, 10_000]]);
    expect(await row()).toMatchObject({ convertibleCents: 0 });
  });

  it.each(["correction", "mark"] as const)("race: a correction completing as a mark is approved, %s first: the mark is for what the deduction left", async (first) => {
    await overlapSettledInXero();
    const { correctionId } = await deduct(4_000);
    const [tooMuch, requestId] = [await askMark(6_000), await askMark(6_000)];
    const writers = { correction: () => correctInXero(correctionId!), mark: () => approve(requestId) };
    const results = await inKeyOrder(first === "correction" ? [writers.correction, writers.mark] : [writers.mark, writers.correction]);
    expect(results).toMatchObject([{ status: "fulfilled" }, { status: "fulfilled" }]);
    expect(await db.adminCreditDeductionCorrection.findUniqueOrThrow({ where: { id: correctionId! } })).toMatchObject({ status: "COMPLETED" });
    // $40.00 deducted and $60.00 marked is the whole grant, once each, and neither frees anything Xero no longer holds.
    expect(await listed()).toEqual([]);
    expect(await row()).toMatchObject({ convertibleCents: 0 });
    await expect(approve(tooMuch)).rejects.toThrow(/nothing to mark/);
  });

  it.each(["conversion", "mark"] as const)("race: a conversion of the held-back part as a mark is approved, %s first: the mark is made and the conversion refused in either order", async (first) => {
    // Finance settled only $60.00 of the $100.00 held back, so $40.00 Kim already has as the grant is still in Xero.
    const xeroDocumentId = await seedOverpayment(30_000);
    await legacyGrant(10_000);
    await convert(20_000);
    await resolveInXero(xeroDocumentId, 6_000);
    const requestId = await askMark(6_000);
    // Asked for with no room, which the page refuses: approval is what decides.
    const conversion = await db.adminCreditAdjustmentRequest.create({ data: {
      memberId: KIM, amountCents: 4_000, description: "The rest", idempotencyKey: `${P}-key-${++sequence}`, requestedById: REQUESTER, xeroCashCreditId: DOCUMENT,
    } });
    const writers = { conversion: () => approve(conversion.id), mark: () => approve(requestId) };
    const results = await inKeyOrder(first === "conversion" ? [writers.conversion, writers.mark] : [writers.mark, writers.conversion]);
    const refused = refusedWith(/None of this overpayment can be converted/);
    expect(results).toMatchObject(first === "conversion" ? [refused, { status: "fulfilled" }] : [{ status: "fulfilled" }, refused]);
    expect(await balance()).toBe(30_000);
    expect(await listed()).toEqual([["EARLIER_OWN_MONEY_GRANT", 4_000, 4_000]]);
  });

  it("race: a refresh saved while a mark waits on its key: it takes no member key, and the mark is judged on its own Xero reading", async () => {
    const { xeroDocumentId, allocationID } = await overlapSettledInXero();
    const requestId = await askMark(10_000);
    let run: Promise<unknown> = Promise.resolve();
    await db.$transaction(async (tx) => {
      await credit.lockMemberCreditLedger(KIM, tx);
      run = approve(requestId);
      await waitersOn(tx, "member-credit-ledger", KIM, 1);
      // The money goes back on the overpayment in Xero, and a refresh saves that while Kim's key is held.
      fake.deleteCashAllocation(xeroDocumentId, allocationID);
      await expect(queue.applyXeroCashCreditSnapshot([{
        kind: "OVERPAYMENT", xeroDocumentId, xeroContactId: contactId, currencyCode: "NZD",
        documentDate: new Date("2026-06-01T00:00:00.000Z"), totalCents: 30_000, remainingCents: 30_000,
      }], new Date("2026-07-01T00:00:01.000Z"))).resolves.toMatchObject({ current: true, written: 1 });
    }, { timeout: 20_000 });
    await run;
    // The mark stands on what the approver's reading showed, and hides nothing: the money back in Xero is held back again.
    expect(await listed()).toEqual([["EARLIER_OWN_MONEY_GRANT", 10_000, 10_000]]);
    expect(await row()).toMatchObject({ convertibleCents: 0, convertLimitedBy: "EARLIER_OWN_MONEY_GRANT" });
  });

  it("race: a mark waits for a conversion of the same overpayment to let go of the document", async () => {
    await overlapSettledInXero();
    const requestId = await askMark(10_000);
    let run: Promise<unknown> = Promise.resolve();
    await db.$transaction(async (tx) => {
      await conversions.lockXeroCashCreditDocument(tx, DOCUMENT);
      run = approve(requestId);
      await waitersOn(tx, "xero-cash-credit-document", DOCUMENT, 1);
    }, { timeout: 20_000 });
    await run;
    expect(await listed()).toEqual([]);
  });

  // Since #5527 an approver confirms a receipt grant is different money, so no new legacy overlap arises. These still do.
  describe("overlaps that still arise after #5527", () => {
    /** Kim converted all 300.00, then Kim's Xero contact was linked to Pat, who holds an older 100.00 grant. */
    async function relinkedToPat() {
      await seedOverpayment(30_000);
      await convert(30_000);
      await legacyGrant(10_000, { memberId: PAT });
      await db.member.update({ where: { id: KIM }, data: { xeroContactId: null } });
      await db.member.update({ where: { id: PAT }, data: { xeroContactId: contactId } });
    }
    const askPat = () => askMark(10_000, { memberId: PAT });
    const askDeduction = async (memberId: string) =>
      (await credit.createAdminAdjustmentRequest(memberId, -10_000, "Credited twice", REQUESTER, `${P}-key-${++sequence}`, null)).request.id;

    it("a contact re-linked to a member with an older grant: the mark is on that member's grant, and clears the advice", async () => {
      await relinkedToPat();
      expect((await row()).mismatches.find((flag) => flag.kind === "EARLIER_OWN_MONEY_GRANT")!.parts![0]!.grants).toEqual([
        { requestId: GRANT, memberId: PAT, grantedOn: "2026-06-20", amountCents: 10_000, duplicateCents: 10_000, markableCents: 10_000, markLimitReason: null, deductible: { memberId: KIM, cents: 10_000 }, deductionLimitReason: null, waitingDeductionCents: 0 },
      ]);
      // The mark is asked for under the grant's own member, not under whoever holds the converted credit.
      await expect(askMark(10_000)).rejects.toThrow(/nothing to mark/);
      await approve(await askPat(), PAT);
      expect((await listed()).map(([kind]) => kind)).toEqual(["CREDIT_ON_OTHER_CONTACT"]);
      expect([await balance(), await credit.getMemberCreditBalance(PAT, db as never)]).toEqual([30_000, 10_000]);
    });

    it("an approved mark still counts as settled on the overpayment once its member is linked to another contact", async () => {
      await overlapSettledInXero();
      await mark(4_000);
      await legacyGrant(10_000, { id: `${P}-pat-grant`, memberId: PAT });
      await db.member.update({ where: { id: KIM }, data: { xeroContactId: null } });
      await db.member.update({ where: { id: PAT }, data: { xeroContactId: contactId } });
      const requestId = await askMark(6_000, { memberId: PAT, grantRequestId: `${P}-pat-grant` });
      const waiting = (await credit.getAdminAdjustmentRequests()).find((entry) => entry.id === requestId)!;
      // $100.00 left Xero, and Kim's mark covers $40.00 of it.
      expect(waiting.overlapXeroFigures).toMatchObject({ leftOutsideAppCents: 6_000 });
      // Kim's was a mistake: it is still listed on the overpayment to withdraw, and then all $100.00 is Pat's to mark.
      const listed = (await row()).overlapMarks;
      expect(listed.map((entry) => [entry.memberId, entry.amountCents, entry.pending]).sort()).toEqual([[KIM, 4_000, false], [PAT, 6_000, true]].sort());
      await withdraw(listed.find((entry) => entry.memberId === KIM)!.requestId);
      expect((await row()).overlapMarks.map((entry) => entry.memberId)).toEqual([PAT]);
      const after = (await credit.getAdminAdjustmentRequests()).find((entry) => entry.id === requestId)!;
      expect(after.overlapXeroFigures).toMatchObject({ leftOutsideAppCents: 10_000 });
    });

    // Kim holds the converted credit and Pat only the grant: a deduction of either ends the same duplicate.
    it.each([["the converted credit, asked for under its other holder", KIM], ["the grant's own credit, whose member holds none of the converted credit", PAT]])("waits for a deduction of %s", async (_of, memberId) => {
      await relinkedToPat();
      const requestId = await askPat();
      const deduction = await askDeduction(memberId);
      await expect(approve(requestId, PAT)).rejects.toThrow(/deduction/);
      await approve(deduction, memberId);
      // Whichever it was taken off, nothing is credited twice any more, so there is nothing to mark.
      await expect(approve(requestId, PAT)).rejects.toThrow(/nothing to mark/);
    });

    // Proves both writers queue on the document's key (`INV-LOCK-002`), not which goes first: a Xero contact belongs to
    // one member, so only the member it is now linked to can convert, and Kim is refused in either order.
    it("race: two members on one overpayment, the later waits on its key", async () => {
      await relinkedToPat();
      const requestId = await askPat();
      // Kim asks for more of it while Pat's mark is approved: different ledger keys, one document key.
      const conversion = await db.adminCreditAdjustmentRequest.create({ data: {
        memberId: KIM, amountCents: 10_000, description: "More of it", idempotencyKey: `${P}-key-${++sequence}`, requestedById: REQUESTER, xeroCashCreditId: DOCUMENT,
      } });
      let runs: Promise<PromiseSettledResult<unknown>[]> = Promise.resolve([]);
      await db.$transaction(async (tx) => {
        await conversions.lockXeroCashCreditDocument(tx, DOCUMENT);
        runs = Promise.allSettled([approve(requestId, PAT), approve(conversion.id)]);
        await waitersOn(tx, "xero-cash-credit-document", DOCUMENT, 2);
      }, { timeout: 20_000 });
      expect(await runs).toMatchObject([{ status: "fulfilled" }, refusedWith(/not linked to this member/)]);
      expect(await balance()).toBe(30_000);
    });

    it("a receipt grant whose approver never saw the overpayment, because it was not in the snapshot yet", async () => {
      // Kim's 100.00 recorded as the app's own receipt; the 300.00 overpayment of 1 June is only refreshed afterwards.
      await ownReceipt(GRANT, "2026-06-20");

      await overlapSettledInXero({ granted: true });
      expect(await listed()).toEqual([["EARLIER_OWN_MONEY_GRANT", 10_000, 10_000]]);
      await mark(10_000);
      expect([await listed(), await listed(RECEIPT)]).toEqual([[], []]);
      expect(await balance()).toBe(30_000);
    });

    it("a request from before #5527 that is still pending cannot be marked or approved, only rejected", async () => {
      const xeroDocumentId = await seedOverpayment(30_000);
      await db.adminCreditAdjustmentRequest.create({ data: {
        id: GRANT, memberId: KIM, amountCents: 10_000, description: "The transfer of 1 June", idempotencyKey: `${GRANT}-key`, requestedById: REQUESTER, grantAccount: "MEMBER_OWN_MONEY",
      } });
      await convert(20_000);
      await resolveInXero(xeroDocumentId, 10_000);
      const [part] = (await row()).mismatches[0]!.parts!;
      expect(part).toMatchObject({ cents: 10_000, message: expect.stringMatching(/reject it/) });
      expect(part!.grants).toBeUndefined();
      await expect(askMark(10_000)).rejects.toThrow(/nothing to mark/);
      await expect(approve(GRANT)).rejects.toThrow(/reject it and ask for a new one/);
      await credit.reviewAdminAdjustmentRequest(KIM, GRANT, "REJECT", APPROVER);
      expect(await listed()).toEqual([]);
      expect(await balance()).toBe(20_000);
    });
  });

  it("the held part settled in Xero first takes the room the page offered, which the page warns of; converting first does not", async () => {
    // $400.00 overpaid, a $100.00 grant and $200.00 converted: $100.00 can be converted and $100.00 is held back.
    const xeroDocumentId = await seedOverpayment(40_000);
    await legacyGrant(10_000);
    await convert(20_000);
    expect(await row()).toMatchObject({ convertibleCents: 10_000 });
    expect((await row()).mismatches[0]!.parts![0]!.message).toMatch(/^Held back from conversion to cover an approved grant\. First convert anything the page still offers for this overpayment/);
    expect(await balance()).toBe(30_000);

    // The limit: settled first, the $100.00 left is held back for the same grant, and there is nothing to mark.
    const allocationID = await resolveInXero(xeroDocumentId, 10_000);
    expect(await row()).toMatchObject({ convertibleCents: 0, convertLimitedBy: "EARLIER_OWN_MONEY_GRANT" });
    await expect(askMark(10_000)).rejects.toThrow(/nothing to mark/);
    fake.deleteCashAllocation(xeroDocumentId, allocationID);
    await db.xeroCashCredit.update({ where: { id: DOCUMENT }, data: { remainingCents: 40_000 } });
    // Undone in Xero, the room is offered again: that, and never a mark, is what brings it back.
    expect(await row()).toMatchObject({ convertibleCents: 10_000 });

    // In the order the page asks for, Kim ends with the $400.00 paid, and the mark clears the entry.
    await convert(10_000);
    await resolveInXero(xeroDocumentId, 10_000);
    await mark(10_000);
    expect(await balance()).toBe(40_000);
    expect(await listed()).toEqual([]);
  });

  it("a grant with no note, deducted with other credit, cancelled and deducted again: the balance is right and the entry stays listed", async () => {
    await seedOverpayment(30_000);
    await convert(30_000);
    await legacyGrant(10_000, { noted: false });
    const goodwill = await legacyGrant(5_000, { id: `${P}-goodwill`, on: "2026-06-21" });
    await db.adminCreditAdjustmentRequest.update({ where: { id: `${P}-goodwill` }, data: { grantAccount: "GOODWILL" } });
    // $150.00 takes the grant's $100.00, which needs no Xero correction, and $50.00 of the goodwill note, which does.
    const { correctionId } = await deduct(15_000);
    expect(await db.adminCreditDeductionCorrectionLine.findMany({ where: { correctionId: correctionId! }, select: { sourceMemberCreditId: true, amountCents: true } }))
      .toEqual([{ sourceMemberCreditId: goodwill.id, amountCents: 5_000 }]);
    expect(await listed()).toEqual([]);
    await cancel.cancelAdminCreditDeductionCorrection({ memberId: KIM, correctionId: correctionId!, adminId: APPROVER });
    expect(await listed()).toEqual([["EARLIER_OWN_MONEY_GRANT", 10_000, 10_000]]);

    // Done again for the duplicate alone. The credit the cancel gave back is a credit of its own, not the grant's, so
    // the app cannot tell the second deduction came off the grant. It asks again rather than let those cents be converted.
    await deduct(10_000);
    expect(await balance()).toBe(35_000);
    expect(await listed()).toEqual([["EARLIER_OWN_MONEY_GRANT", 10_000, 10_000]]);
    expect(await row()).toMatchObject({ convertibleCents: 0 });
  });

  // The two CHECK constraints, on PostgreSQL itself: no code path writes any of these.
  it("the database refuses a mark that names one side, names a source of credit, or is withdrawn before it is approved", async () => {
    await seedOverpayment(30_000);
    await legacyGrant(10_000);
    const names = { overlapGrantRequestId: GRANT, overlapXeroCashCreditId: DOCUMENT };
    const withdrawal = { overlapWithdrawnAt: new Date("2026-07-01T00:00:00.000Z"), overlapWithdrawnById: APPROVER, overlapWithdrawnReason: "Wrong grant" };
    const store = (data: Partial<Prisma.AdminCreditAdjustmentRequestUncheckedCreateInput>) => db.adminCreditAdjustmentRequest.create({
      data: { memberId: KIM, amountCents: 10_000, description: "Refunded in Xero", idempotencyKey: `${P}-key-${++sequence}`, requestedById: REQUESTER, ...data },
    });
    for (const data of [
      { overlapGrantRequestId: GRANT },
      { overlapXeroCashCreditId: DOCUMENT },
      { ...names, grantAccount: "MEMBER_OWN_MONEY" as const },
      { ...names, xeroCashCreditId: DOCUMENT },
      { ...names, ownMoneyReceiptAccount: "MEMBER_RECEIPTS_BANK" as const },
    ]) await expect(store(data), JSON.stringify(data)).rejects.toThrow(/admin_credit_request_overlap_names/);
    for (const data of [
      { ...names, ...withdrawal },
      { ...names, ...withdrawal, status: "REJECTED" as const },
      { ...withdrawal, status: "APPROVED" as const },
      { ...names, ...withdrawal, status: "APPROVED" as const, overlapWithdrawnReason: null },
      { ...names, status: "APPROVED" as const, overlapWithdrawnById: APPROVER },
    ]) await expect(store(data), JSON.stringify(data)).rejects.toThrow(/admin_credit_request_overlap_withdrawal/);
    // What the app does store, so the refusals above are the constraints and not the fixture.
    await expect(store(names)).resolves.toMatchObject(names);
    await expect(store({ ...names, ...withdrawal, status: "APPROVED" })).resolves.toMatchObject(names);
  });

  // ALP-1205 (`INV-PAY-187`). Every figure is what the member holds, what Xero holds and what the page asks for, to the cent.
  describe("a deduction that names the grant and the document it is the duplicate on", () => {
    /** The grant has been spent on a booking, so a deduction can only reach other credit. */
    async function spendGrant(lot: { id: string; xeroCreditNoteId: string | null }, cents = 10_000) {
      await db.memberCreditNoteAllocation.create({ data: { memberCreditId: lot.id, xeroCreditNoteId: lot.xeroCreditNoteId!, appliedToBookingId: `${P}-booking`, amountCents: cents } });
      await db.memberCredit.create({ data: { memberId: KIM, amountCents: -cents, type: "BOOKING_APPLIED", description: "Spent" } });
    }
    /** Case 3: $500.00 converted from an older overpayment and $300.00 from a newer one, which the spent grant duplicates. */
    async function caseThree() {
      const olderXeroId = await seedOverpayment(50_000, { id: OLDER, date: "2026-05-01" });
      const xeroDocumentId = await seedOverpayment(30_000);
      await convert(50_000, OLDER);
      await convert(30_000);
      await spendGrant(await legacyGrant(10_000));
      expect(await balance()).toBe(80_000);
      return { olderXeroId, xeroDocumentId };
    }
    /** $300.00 overpaid and all converted, then the $100.00 grant. */
    async function convertedTwice() {
      const xeroDocumentId = await seedOverpayment(30_000);
      await convert(30_000);
      await legacyGrant(10_000);
      expect(await asks()).toEqual([["deduct", 10_000]]);
      return xeroDocumentId;
    }
    /** A booking uses converted credit; the app has not recorded that use in Xero yet. */
    async function useOnBooking(cents: number) {
      const lot = await db.memberCredit.findFirstOrThrow({ where: { memberId: KIM, xeroCashCreditId: DOCUMENT, amountCents: { gt: 0 } } });
      await db.memberCredit.create({ data: { memberId: KIM, amountCents: -cents, type: "BOOKING_APPLIED", description: "Spent" } });
      return db.memberCreditCashAllocation.create({ data: { memberCreditId: lot.id, xeroCashCreditId: DOCUMENT, appliedToBookingId: `${P}-booking`, heldCents: cents, updatedAt: new Date("2026-06-30T00:00:00.000Z") } });
    }
    /** Goodwill credit, which is nobody's overpayment. */
    async function goodwillCredit(id = `${P}-goodwill`, cents = 10_000) {
      const lot = await legacyGrant(cents, { id, on: "2026-06-10" });
      await db.adminCreditAdjustmentRequest.update({ where: { id }, data: { grantAccount: "GOODWILL" } });
      return lot;
    }
    /** $400.00 overpaid, $300.00 converted, $100.00 goodwill, a $300.00 grant for the same money, and an ordinary $100.00 deduction, which takes the goodwill. */
    async function goodwillTakenForDuplicate() {
      const xeroDocumentId = await seedOverpayment(40_000);
      await convert(30_000);
      const goodwill = await goodwillCredit();
      await legacyGrant(30_000);
      expect([await balance(), await asks()]).toEqual([70_000, [["held back", 10_000], ["deduct", 20_000]]]);
      const { correctionId } = await deduct(10_000);
      expect(await db.adminCreditDeductionCorrectionLine.findMany({ where: { correctionId: correctionId! }, select: { sourceMemberCreditId: true, amountCents: true } }))
        .toEqual([{ sourceMemberCreditId: goodwill.id, amountCents: 10_000 }]);
      return xeroDocumentId;
    }
    const grantShown = async (id = DOCUMENT) => (await row(id)).mismatches.flatMap((flag) => flag.parts ?? []).flatMap((part) => part.grants ?? [])[0];
    const stored = (requestId: string) => db.adminCreditAdjustmentRequest.findUniqueOrThrow({ where: { id: requestId } });
    const nothingLeft = { convertibleCents: 0, mismatches: [] };

    it("case 3: an ordinary deduction takes the older overpayment's credit, so the newer one still asks for it", async () => {
      const { olderXeroId } = await caseThree();
      await deduct(10_000);
      expect(await balance()).toBe(70_000);
      expect([await convertedFrom(OLDER), await convertedFrom()]).toEqual([40_000, 30_000]);
      expect(await asks()).toEqual([["deduct", 10_000]]);
      expect((await row()).mismatches[0]!.parts![0]!.message).toMatch(/First check the member's credit history/);
      expect(await row(OLDER)).toMatchObject({ convertibleCents: 0, convertLimitedBy: "EARLIER_OWN_MONEY_GRANT" });

      // Marked for that reason: the older one still holds the $100.00, which finance settles without the member having it again.
      await mark(10_000);
      expect(await row()).toMatchObject(nothingLeft);
      expect(await asks(OLDER)).toEqual([["held back", 10_000]]);
      expect((await row(OLDER)).mismatches[0]!.parts![0]!.message).toMatch(/If an ordinary deduction of a duplicate left this part here, resolve it in Xero without paying it to the member or using it for something they owe\./);
      await resolveInXero(olderXeroId, 10_000, OLDER);
      expect([await row(OLDER), await row()]).toMatchObject([nothingLeft, nothingLeft]);
      expect(await balance()).toBe(70_000);
    });

    it("case 3: the named one leaves $500.00 and $200.00, lists only the newer overpayment to resolve, and then nothing", async () => {
      const { xeroDocumentId } = await caseThree();
      expect([await asks(OLDER), await asks()]).toEqual([[["deduct", 10_000]], [["deduct", 10_000]]]);
      expect((await row()).mismatches[0]!.parts![0]!.grants).toEqual([expect.objectContaining({ requestId: GRANT, deductible: { memberId: KIM, cents: 10_000 }, waitingDeductionCents: 0 })]);

      await deductNamed(10_000);
      expect(await balance()).toBe(70_000);
      expect([await convertedFrom(OLDER), await convertedFrom()]).toEqual([50_000, 20_000]);
      expect(await row(OLDER)).toMatchObject(nothingLeft);
      expect(await asks()).toEqual([["resolve in Xero", 10_000]]);
      expect(await row()).toMatchObject({ convertibleCents: 0 });
      // The same money is never asked for twice, on either overpayment.
      await expect(askNamed(1)).rejects.toThrow(/nothing to deduct/);
      await expect(askNamed(1, { xeroCashCreditId: OLDER })).rejects.toThrow(/nothing to deduct/);

      await resolveInXero(xeroDocumentId, 10_000);
      expect([await row(OLDER), await row()]).toMatchObject([nothingLeft, nothingLeft]);
      expect(await balance()).toBe(70_000);
    });

    it("goodwill: the named one leaves an older goodwill credit, and the grant's own on its own note, alone", async () => {
      const xeroDocumentId = await seedOverpayment(30_000);
      await convert(30_000);
      const goodwill = await goodwillCredit();
      const grant = await legacyGrant(10_000);
      expect(goodwill.xeroCreditNoteId).not.toBe(grant.xeroCreditNoteId);
      expect(await balance()).toBe(50_000);

      await deductNamed(10_000);
      // $300.00 paid and $100.00 goodwill. Neither note is corrected, so nothing is sent to Xero.
      expect(await balance()).toBe(40_000);
      expect(await convertedFrom()).toBe(20_000);
      expect(await db.adminCreditDeductionCorrection.count({ where: { memberId: KIM } })).toBe(0);
      expect(await asks()).toEqual([["resolve in Xero", 10_000]]);
      await resolveInXero(xeroDocumentId, 10_000);
      expect(await row()).toMatchObject(nothingLeft);
    });

    it("goodwill: an ordinary deduction takes the goodwill and leaves the entry listed, which the page tells the officer to check for", async () => {
      await seedOverpayment(30_000);
      await convert(30_000);
      const goodwill = await goodwillCredit();
      await legacyGrant(10_000);
      const { correctionId } = await deduct(10_000);
      expect(await db.adminCreditDeductionCorrectionLine.findMany({ where: { correctionId: correctionId! }, select: { sourceMemberCreditId: true, amountCents: true } }))
        .toEqual([{ sourceMemberCreditId: goodwill.id, amountCents: 10_000 }]);
      expect(await balance()).toBe(40_000);
      expect(await asks()).toEqual([["deduct", 10_000]]);
      expect((await row()).mismatches[0]!.parts![0]!.message).toMatch(/If an ordinary deduction already took it off the member's other credit, do not deduct it again either: mark it as sorted in Xero, giving that deduction as the reason/);
      // Marked for that reason, as the page says: $300.00 paid and $100.00 goodwill, and nothing more is asked or offered.
      await correctInXero(correctionId!);
      await mark(10_000);
      expect(await balance()).toBe(40_000);
      expect(await row()).toMatchObject(nothingLeft);
    });

    // The two orders of one mistake: a mark for money that never left Xero, and a deduction by name, on one overpayment.
    it("a mark for an ordinary deduction, then one by name: refused until the mark is withdrawn, then the goodwill is put back and it ends with what is right", async () => {
      const xeroDocumentId = await goodwillTakenForDuplicate();
      const marked = await mark(10_000);
      expect(await asks()).toEqual([["held back", 10_000], ["deduct", 10_000]]);
      // Beside the mark this $100.00 would be asked for again once finance resolved it, so none is taken.
      expect(await grantShown()).toMatchObject({ deductible: null, deductionLimitReason: expect.stringMatching(/^A mark says part of this overpayment was sorted in Xero, but Xero still holds that money\./) });
      await expect(askNamed(10_000)).rejects.toThrow(/^A mark says .* withdraw it, then use "Deduct the duplicate" for anything the page still asks for\. Once that is approved, work out what to put back, using the steps under "When one document needs both" in the Xero guide\. Put back = every deduction for this duplicate, less the duplicate, less anything already put back\./);
      await expect(askNamed(1)).rejects.toThrow(/^A mark says/);
      expect(await balance()).toBe(60_000);

      await withdraw(marked);
      expect(await asks()).toEqual([["held back", 10_000], ["deduct", 20_000]]);
      await deductNamed(20_000);
      expect(await balance()).toBe(40_000);
      // $300.00 deducted for a $200.00 duplicate, so $100.00 goes back. The entry that is left says so too.
      expect((await row()).mismatches[0]!.parts![0]!.message).toMatch(/If an ordinary deduction was made for this duplicate too, use "Deduct the duplicate" for anything the page still asks for\. Once that is approved, work out what to put back, using the steps under "When one document needs both" in the Xero guide\. Put back = every deduction for this duplicate, less the duplicate, less anything already put back\./);
      await goodwillCredit(`${P}-goodwill-again`);
      // $400.00 paid and $100.00 goodwill.
      expect([await balance(), await asks()]).toEqual([50_000, [["resolve in Xero", 20_000], ["held back", 10_000]]]);
      await resolveInXero(xeroDocumentId, 30_000);
      await mark(10_000);
      expect(await balance()).toBe(50_000);
      expect(await row()).toMatchObject(nothingLeft);
    });

    it("one by name, then a mark for the ordinary deduction: a mark is refused beyond what leaves Xero after it, and the rest ends the same way", async () => {
      const xeroDocumentId = await goodwillTakenForDuplicate();
      await deductNamed(10_000);
      expect([await balance(), await asks()]).toEqual([50_000, [["resolve in Xero", 10_000], ["held back", 10_000], ["deduct", 10_000]]]);
      expect(await grantShown()).toMatchObject({ duplicateCents: 10_000, markableCents: 0, markLimitReason: expect.stringMatching(/^A deduction of a duplicate already names this overpayment/) });
      const refused = /^A deduction of a duplicate already names this overpayment, .* do not mark it: use "Deduct the duplicate" for anything the page still asks for/;
      await expect(askMark(10_000)).rejects.toThrow(refused);
      // Asking for more than the page shows gets the same way out.
      await expect(askMark(10_001)).rejects.toThrow(refused);
      // The deducted money leaves Xero first, and that is not the mark's.
      await resolveInXero(xeroDocumentId, 10_000);
      await expect(askMark(1)).rejects.toThrow(refused);
      // Then the held-back money does, and exactly that can be marked.
      await resolveInXero(xeroDocumentId, 10_000);
      await expect(askMark(10_001)).rejects.toThrow(/^This mark can be for at most \$100\.00\. A deduction of a duplicate already names/);
      await mark(10_000);
      expect(await asks()).toEqual([["deduct", 10_000]]);
      await expect(askMark(1)).rejects.toThrow(refused);

      await deductNamed(10_000);
      await goodwillCredit(`${P}-goodwill-again`);
      expect([await balance(), await asks()]).toEqual([50_000, [["resolve in Xero", 10_000]]]);
      await resolveInXero(xeroDocumentId, 10_000);
      expect(await balance()).toBe(50_000);
      expect(await row()).toMatchObject(nothingLeft);
    });

    it("approval holds to both orders: whichever was asked for first is judged again beside what stands by then", async () => {
      await goodwillTakenForDuplicate();
      // Neither can be asked for while the other waits, so each is put back to waiting after the other is approved.
      const named = await askNamed(10_000);
      await db.adminCreditAdjustmentRequest.update({ where: { id: named }, data: { status: "REJECTED" } });
      const marked = await mark(10_000);
      await db.adminCreditAdjustmentRequest.update({ where: { id: named }, data: { status: "PENDING" } });
      await expect(approve(named)).rejects.toThrow(/^A mark says part of this overpayment was sorted in Xero/);
      expect([(await stored(named)).status, await balance()]).toEqual(["PENDING", 60_000]);

      await db.adminCreditAdjustmentRequest.update({ where: { id: marked }, data: { status: "REJECTED" } });
      await approve(named);
      await db.adminCreditAdjustmentRequest.update({ where: { id: marked }, data: { status: "PENDING", reviewedById: null, reviewedAt: null } });
      await expect(approve(marked)).rejects.toThrow(/^A deduction of a duplicate already names this overpayment/);
      expect([(await stored(marked)).status, await balance()]).toEqual(["PENDING", 50_000]);
    });

    it("one by name, then an ordinary deduction off an older overpayment: the rest is deducted by name and converted again there", async () => {
      // $200.00 of the $300.00 overpayment was granted too. $100.00 goes by name, and the other $100.00 comes off the older one.
      await seedOverpayment(50_000, { id: OLDER, date: "2026-05-01" });
      const xeroDocumentId = await seedOverpayment(30_000);
      await convert(50_000, OLDER);
      await convert(30_000);
      await spendGrant(await legacyGrant(20_000), 20_000);
      await deductNamed(10_000);
      await deduct(10_000);
      expect([await balance(), await convertedFrom(OLDER), await convertedFrom()]).toEqual([60_000, 40_000, 20_000]);
      await expect(askMark(10_000)).rejects.toThrow(/Put it back as Goodwill credit, unless the guide says to convert it again\.$/);

      // The grant holds that room back until the duplicate is answered.
      expect(await row(OLDER)).toMatchObject({ convertibleCents: 0, convertLimitedBy: "EARLIER_OWN_MONEY_GRANT" });
      await deductNamed(10_000);
      expect(await row(OLDER)).toMatchObject({ convertibleCents: 10_000 });
      await convert(10_000, OLDER);
      await resolveInXero(xeroDocumentId, 20_000);
      // $800.00 paid, $200.00 of it spent.
      expect([await balance(), await convertedFrom(OLDER), await convertedFrom()]).toEqual([60_000, 50_000, 10_000]);
      expect([await row(OLDER), await row()]).toMatchObject([nothingLeft, nothingLeft]);
    });

    it.each(["deducted by name", "marked"] as const)("some of the converted credit spent after the ordinary deduction, the rest %s first: what goes back is every deduction less the duplicate", async (first) => {
      // $300.00 overpaid and converted, $100.00 goodwill, and $200.00 of it granted and spent: the duplicate is $200.00.
      const xeroDocumentId = await seedOverpayment(30_000);
      await convert(30_000);
      await goodwillCredit();
      await spendGrant(await legacyGrant(20_000), 20_000);
      await deduct(10_000);
      const marked = first === "marked" ? await mark(10_000) : null;
      if (!marked) await deductNamed(10_000);
      const slice = await useOnBooking(15_000);
      await resolveInXero(xeroDocumentId, 15_000);
      await db.memberCreditCashAllocation.update({ where: { id: slice.id }, data: { xeroAllocationId: `${P}-applied`, updatedAt: slice.updatedAt } });
      if (marked) await withdraw(marked);
      const askedCents = marked ? 15_000 : 5_000;
      expect(await grantShown()).toMatchObject({ deductible: { cents: askedCents } });
      await deductNamed(askedCents);
      // $250.00 deducted in all, either way.
      expect(await balance()).toBe(0);
      await goodwillCredit(`${P}-goodwill-again`, 5_000);
      // $300.00 paid and $100.00 goodwill, $350.00 of it spent.
      expect([await balance(), await asks()]).toEqual([5_000, [["resolve in Xero", 15_000]]]);
      await resolveInXero(xeroDocumentId, 15_000);
      expect(await row()).toBeUndefined();
    });

    it("the held-back part paid back to the member after an ordinary deduction: it counts towards the duplicate, and is not put back", async () => {
      // $300.00 overpaid, $200.00 converted, $100.00 goodwill and a spent $200.00 grant: the duplicate is $100.00.
      const xeroDocumentId = await seedOverpayment(30_000);
      await convert(20_000);
      await goodwillCredit();
      await spendGrant(await legacyGrant(20_000), 20_000);
      await deduct(5_000);
      await deductNamed(5_000);
      expect(await balance()).toBe(20_000);
      // Finance resolves the $50.00, then pays the held-back $100.00 to the member, who has it twice.
      await resolveInXero(xeroDocumentId, 15_000);
      expect(await grantShown()).toMatchObject({ deductible: { cents: 15_000 } });
      await deductNamed(15_000);
      // $200.00 granted, $200.00 converted and $100.00 paid back, less $300.00, is a $200.00 duplicate, and $250.00 was
      // deducted. It would be the same if the $100.00 had been used by hand in Xero for something they owe.
      await goodwillCredit(`${P}-goodwill-again`, 5_000);
      // $300.00 paid and $100.00 goodwill, $200.00 of it spent and $100.00 paid back.
      expect([await balance(), await asks()]).toEqual([10_000, [["resolve in Xero", 5_000], ["held back", 10_000]]]);
      await resolveInXero(xeroDocumentId, 15_000);
      expect([await balance(), await row()]).toEqual([10_000, undefined]);
    });

    it("money no grant covered paid back to the member too: only the covered part of it was a duplicate", async () => {
      // $500.00 overpaid, $300.00 converted, $100.00 goodwill and a spent $100.00 grant: nothing is credited twice yet.
      const xeroDocumentId = await seedOverpayment(50_000);
      await convert(30_000);
      await goodwillCredit();
      await spendGrant(await legacyGrant(10_000), 10_000);
      // Finance pays the other $200.00 to the member, who has $100.00 of it as the grant.
      await resolveInXero(xeroDocumentId, 20_000);
      await deduct(10_000);
      await deductNamed(10_000);
      expect(await balance()).toBe(20_000);
      // $100.00 granted, $300.00 converted and $200.00 paid back, less $500.00, is $100.00, and $200.00 was deducted.
      await goodwillCredit(`${P}-goodwill-again`);
      // $500.00 paid and $100.00 goodwill, $100.00 of it spent and $200.00 paid back.
      expect(await balance()).toBe(30_000);
    });

    it("an ordinary deduction off a receipt and an older overpayment: only what it took from there is converted again there", async () => {
      await ownReceipt(`${P}-receipt-grant`, "2026-04-01");
      await seedOverpayment(10_000, { id: OLDER, date: "2026-05-01" });
      await convert(5_000, OLDER);
      await seedOverpayment(30_000);
      await convert(30_000);
      await spendGrant(await legacyGrant(20_000), 20_000);
      await deduct(15_000);
      expect([await convertedFrom(RECEIPT), await convertedFrom(OLDER), await convertedFrom()]).toEqual([0, 0, 30_000]);
      await deductNamed(20_000);
      // $350.00 deducted for a $200.00 duplicate. The older one offers $100.00, but only $50.00 was taken from there.
      expect(await row(OLDER)).toMatchObject({ convertibleCents: 10_000 });
      await convert(5_000, OLDER);
      await goodwillCredit(`${P}-goodwill-again`);
      // The $50.00 never credited is still offered. With it, $500.00 paid and $200.00 of it spent.
      expect(await balance()).toBe(25_000);
      expect(await row(OLDER)).toMatchObject({ convertibleCents: 5_000 });
      await convert(5_000, OLDER);
      expect(await balance()).toBe(30_000);
      expect(await row(OLDER)).toMatchObject(nothingLeft);
    });

    it("a second deduction by name after some was put back: only what is newly over goes back, not the same money twice", async () => {
      const xeroDocumentId = await seedOverpayment(30_000);
      await convert(30_000);
      await goodwillCredit();
      await spendGrant(await legacyGrant(20_000), 20_000);
      await deduct(10_000);
      await deductNamed(10_000);
      const slice = await useOnBooking(5_000);
      await deductNamed(5_000);
      // $250.00 deducted for a $200.00 duplicate.
      await goodwillCredit(`${P}-goodwill-again`, 5_000);
      await resolveInXero(xeroDocumentId, 5_000);
      await db.memberCreditCashAllocation.update({ where: { id: slice.id }, data: { xeroAllocationId: `${P}-applied`, updatedAt: slice.updatedAt } });
      await deductNamed(5_000);
      // $300.00 deducted, less the $200.00 duplicate and the $50.00 already put back.
      await goodwillCredit(`${P}-goodwill-last`, 5_000);
      // $300.00 paid and $100.00 goodwill, $200.00 of the grant and $50.00 on the booking spent.
      expect(await balance()).toBe(15_000);
    });

    it("credit deducted by mistake and converted again before the grant: the history shows it twice, and the sum counts it once", async () => {
      // $300.00 overpaid and converted. $50.00 is deducted by mistake and converted again, so $350.00 shows as converted.
      await seedOverpayment(30_000);
      await convert(30_000);
      await deduct(5_000);
      await convert(5_000);
      const { _sum } = await db.memberCredit.aggregate({ where: { memberId: KIM, xeroCashCreditId: DOCUMENT, amountCents: { gt: 0 } }, _sum: { amountCents: true } });
      expect([_sum.amountCents, await balance()]).toEqual([35_000, 30_000]);
      await goodwillCredit();
      await spendGrant(await legacyGrant(10_000));
      await deduct(10_000);
      expect(await asks()).toEqual([["deduct", 10_000]]);
      await deductNamed(10_000);
      expect([await balance(), await convertedFrom()]).toEqual([20_000, 20_000]);
      // $200.00 deducted, less a duplicate of $100.00 granted and $300.00 converted less $300.00.
      await goodwillCredit(`${P}-goodwill-again`);
      // $300.00 paid and $100.00 goodwill, $100.00 of it spent.
      expect(await balance()).toBe(30_000);
    });

    it("credit deducted for a fee, which finance then settled in Xero, is counted once too: it was converted, and only then used", async () => {
      const xeroDocumentId = await seedOverpayment(30_000);
      await convert(30_000);
      await deduct(5_000);
      await resolveInXero(xeroDocumentId, 5_000);
      await goodwillCredit();
      await spendGrant(await legacyGrant(10_000));
      await deduct(10_000);
      expect(await asks()).toEqual([["deduct", 10_000]]);
      await deductNamed(10_000);
      // $200.00 deducted for the $100.00 duplicate: the $50.00 is in the $300.00 converted already.
      await goodwillCredit(`${P}-goodwill-again`);
      // $300.00 paid and $100.00 goodwill, less the $50.00 fee and $100.00 spent.
      expect(await balance()).toBe(25_000);
    });

    it("a fee's credit converted again by mistake, then settled in Xero: once as converted, and once as used", async () => {
      const xeroDocumentId = await seedOverpayment(30_000);
      await convert(30_000);
      await deduct(5_000);
      await convert(5_000);
      await resolveInXero(xeroDocumentId, 5_000);
      await goodwillCredit();
      await spendGrant(await legacyGrant(10_000));
      await deduct(10_000);
      await deductNamed(10_000);
      // $200.00 deducted, less a duplicate of $100.00 granted, $300.00 converted and $50.00 used, less $300.00.
      await goodwillCredit(`${P}-goodwill-again`, 5_000);
      // $300.00 paid and $100.00 goodwill, less the $50.00 fee and $100.00 spent.
      expect(await balance()).toBe(25_000);
    });

    it("one grant for money on two overpayments: one sum for both, whichever each deduction was on", async () => {
      // $500.00 and $300.00 overpaid and converted, $100.00 goodwill, and one spent $400.00 grant for $200.00 of each.
      await seedOverpayment(50_000, { id: OLDER, date: "2026-05-01" });
      await seedOverpayment(30_000);
      await convert(50_000, OLDER);
      await convert(30_000);
      await goodwillCredit();
      await spendGrant(await legacyGrant(40_000), 40_000);
      await deductNamed(20_000, { xeroCashCreditId: OLDER });
      await deduct(10_000);
      expect(await asks()).toEqual([["deduct", 20_000]]);
      await deductNamed(20_000);
      expect([await balance(), await convertedFrom(OLDER), await convertedFrom()]).toEqual([40_000, 30_000, 10_000]);
      expect([await asks(OLDER), await asks()]).toEqual([[["resolve in Xero", 20_000]], [["resolve in Xero", 20_000]]]);
      // $500.00 deducted, less a duplicate of $400.00 granted and $800.00 converted less $800.00.
      await goodwillCredit(`${P}-goodwill-again`);
      // $800.00 paid and $100.00 goodwill, $400.00 of it spent.
      expect(await balance()).toBe(50_000);
    });

    it("one grant for money on two overpayments, one of them not all converted: what the page then offers there is converted before the sum", async () => {
      // $500.00 overpaid with $300.00 converted, and $300.00 overpaid and converted; one spent $200.00 grant for $100.00 of each.
      await seedOverpayment(50_000, { id: OLDER, date: "2026-05-01" });
      await seedOverpayment(30_000);
      await convert(30_000, OLDER);
      await convert(30_000);
      await goodwillCredit();
      await spendGrant(await legacyGrant(20_000), 20_000);
      await deduct(10_000);
      expect([await asks(OLDER), await asks(), (await row(OLDER)).convertibleCents]).toEqual([[["held back", 20_000]], [["deduct", 20_000]], 0]);
      await deductNamed(20_000);
      expect(await row(OLDER)).toMatchObject({ convertibleCents: 20_000 });
      await convert(20_000, OLDER);
      // $300.00 deducted, less a duplicate of $200.00 granted and $800.00 converted less $800.00.
      await goodwillCredit(`${P}-goodwill-again`);
      // $800.00 paid and $100.00 goodwill, $200.00 of it spent.
      expect(await balance()).toBe(70_000);
    });

    it("below zero, because the converted credit ran out first: the rest of the duplicate comes off with an ordinary deduction", async () => {
      // $300.00 overpaid and converted, $200.00 goodwill, and $200.00 of it granted and spent. $250.00 more goes on a booking.
      const xeroDocumentId = await seedOverpayment(30_000);
      await convert(30_000);
      await goodwillCredit(`${P}-goodwill`, 20_000);
      await spendGrant(await legacyGrant(20_000), 20_000);
      const slice = await useOnBooking(25_000);
      await resolveInXero(xeroDocumentId, 25_000);
      await db.memberCreditCashAllocation.update({ where: { id: slice.id }, data: { xeroAllocationId: `${P}-applied`, updatedAt: slice.updatedAt } });
      await deduct(5_000);
      expect(await grantShown()).toMatchObject({ deductible: { cents: 5_000 } });
      await deductNamed(5_000);
      expect([await balance(), await asks()]).toEqual([15_000, [["resolve in Xero", 5_000]]]);
      // $100.00 deducted, less the $200.00 duplicate, is $100.00 below zero.
      await deduct(10_000);
      // $300.00 paid and $200.00 goodwill, $450.00 of it spent.
      expect([await balance(), await asks()]).toEqual([5_000, [["resolve in Xero", 5_000]]]);
    });

    it("an ordinary deduction off this same overpayment is no reason to mark: what the page still asks for is still held twice", async () => {
      // $300.00 overpaid and converted, and $200.00 of it granted and spent: $100.00 is right.
      await seedOverpayment(30_000);
      await convert(30_000);
      await spendGrant(await legacyGrant(20_000), 20_000);
      await deduct(10_000);
      expect([await balance(), await convertedFrom(), await asks()]).toEqual([20_000, 20_000, [["held back", 10_000], ["deduct", 10_000]]]);
      expect((await row()).mismatches[0]!.parts![1]!.message).toMatch(/If an ordinary deduction already took it off the member's other credit, do not deduct it again either: mark/);
      await deductNamed(10_000);
      // $200.00 deducted for a $200.00 duplicate: nothing goes back.
      expect([await balance(), await asks()]).toEqual([10_000, [["resolve in Xero", 10_000], ["held back", 10_000]]]);
    });

    it("an ordinary deduction off an older overpayment the grant holds back too: what cannot be converted again there is put back as goodwill", async () => {
      // $100.00 and $400.00 overpaid, $300.00 of the second converted, and $300.00 of it granted and spent. $200.00 is right.
      const olderXeroId = await seedOverpayment(10_000, { id: OLDER, date: "2026-05-01" });
      const xeroDocumentId = await seedOverpayment(40_000);
      await convert(10_000, OLDER);
      await convert(30_000);
      await spendGrant(await legacyGrant(30_000), 30_000);
      await deduct(10_000);
      await deductNamed(10_000);
      await deductNamed(10_000);
      expect([await balance(), await convertedFrom(OLDER), await convertedFrom()]).toEqual([10_000, 0, 10_000]);
      // The grant still holds $100.00 back, and it may be the older one's money: so nothing converts again there.
      expect(await row(OLDER)).toMatchObject({ convertibleCents: 0, convertLimitedBy: "EARLIER_OWN_MONEY_GRANT" });
      await goodwillCredit(`${P}-goodwill-again`);
      expect(await balance()).toBe(20_000);

      // The page still says the rest there is finance's to settle, and not the member's.
      expect((await row(OLDER)).mismatches.flatMap((flag) => flag.parts ?? [])).toEqual([expect.objectContaining({ cents: 10_000, message: expect.stringMatching(/resolve it in Xero without paying it to the member/) })]);
      await resolveInXero(olderXeroId, 10_000, OLDER);
      await resolveInXero(xeroDocumentId, 30_000);
      await mark(10_000);
      expect(await balance()).toBe(20_000);
      // The older one is empty in Xero, so the page no longer lists it.
      expect([await row(OLDER), await row()]).toEqual([undefined, expect.objectContaining(nothingLeft)]);
    });

    it("an ordinary deduction off the app's own receipt, which never converts: put back as goodwill, and finance settles the receipt", async () => {
      const receipt = await ownReceipt(`${P}-receipt-grant`, "2026-05-01");
      const xeroDocumentId = await seedOverpayment(40_000);
      await convert(30_000);
      await spendGrant(await legacyGrant(30_000), 30_000);
      await deduct(10_000);
      expect([await balance(), await convertedFrom(RECEIPT)]).toEqual([30_000, 0]);
      await deductNamed(20_000);
      expect(await row(RECEIPT)).toMatchObject({ convertibleCents: 0 });
      await goodwillCredit(`${P}-goodwill-again`);
      // $500.00 paid, $300.00 of it spent.
      expect(await balance()).toBe(20_000);
      // Whoever settles the receipt reads only its own entry, so that must say not to pay it out either.
      expect((await row(RECEIPT)).mismatches).toEqual([expect.objectContaining({ cents: 10_000, message: expect.stringMatching(/its credit was put back since, finance resolves it in Xero without paying it to them/) })]);
      await resolveInXero(receipt, 10_000, RECEIPT);
      await resolveInXero(xeroDocumentId, 30_000);
      await mark(10_000);
      expect(await balance()).toBe(20_000);
      expect([await row(RECEIPT), await row()]).toEqual([undefined, expect.objectContaining(nothingLeft)]);
    });

    it("a mark for money that did leave Xero is never blamed for a booking's use: the officer waits for that, and then deducts", async () => {
      // $400.00 overpaid, $300.00 converted and granted. Finance settled the held-back $100.00 in Xero and marked it.
      const xeroDocumentId = await seedOverpayment(40_000);
      await convert(30_000);
      await spendGrant(await legacyGrant(30_000), 30_000);
      await resolveInXero(xeroDocumentId, 10_000);
      await mark(10_000);
      expect(await grantShown()).toMatchObject({ deductible: { cents: 20_000 } });
      const slice = await useOnBooking(5_000);
      expect(await grantShown()).toMatchObject({ deductible: null, deductionLimitReason: expect.stringMatching(/^Part of the credit converted from this overpayment is on a booking/) });
      await expect(askNamed(20_000)).rejects.toThrow(/^Part of the credit converted from this overpayment is on a booking, .* deduct what the page asks for/);
      await resolveInXero(xeroDocumentId, 5_000);
      await db.memberCreditCashAllocation.update({ where: { id: slice.id }, data: { xeroAllocationId: `${P}-applied`, updatedAt: slice.updatedAt } });
      await deductNamed(20_000);
      // $400.00 paid, $350.00 of it spent.
      expect(await balance()).toBe(5_000);
    });

    it("counts none of a booking's use that Xero has and the app has not recorded: nothing is taken until it is, and then nothing is asked", async () => {
      // $300.00 overpaid, $100.00 granted, $200.00 converted and $50.00 of it on a booking. Nothing is credited twice.
      const xeroDocumentId = await seedOverpayment(30_000);
      await legacyGrant(10_000);
      await convert(20_000);
      const slice = await useOnBooking(5_000);
      expect([await balance(), await asks()]).toEqual([25_000, [["held back", 10_000]]]);
      // Xero gives the $50.00 to the booking's invoice, and the queue is refreshed before the app has written that down.
      await resolveInXero(xeroDocumentId, 5_000);
      expect(await asks()).toEqual([["held back", 5_000], ["deduct", 5_000]]);
      expect(await grantShown()).toMatchObject({ deductible: null, deductionLimitReason: expect.stringMatching(/^Part of the credit converted from this overpayment is on a booking, and the app has not recorded that use in Xero yet/) });
      await expect(askNamed(5_000)).rejects.toThrow(/on a booking, and the app has not recorded that use in Xero yet, so it cannot tell how much of the duplicate is left\. Wait for it to be recorded, refresh the list from Xero/);
      expect(await balance()).toBe(25_000);

      await db.memberCreditCashAllocation.update({ where: { id: slice.id }, data: { xeroAllocationId: `${P}-applied`, updatedAt: slice.updatedAt } });
      expect([await balance(), await asks()]).toEqual([25_000, [["held back", 10_000]]]);
    });

    it("named on two overpayments, then half of the grant's own credit deducted too: each cent left is held on one of them only", async () => {
      const xeroDocumentId = await seedOverpayment(30_000);
      await seedOverpayment(20_000, { id: OLDER, date: "2026-05-01" });
      await convert(30_000);
      await convert(20_000, OLDER);
      await legacyGrant(10_000);
      await deductNamed(6_000);
      await deductNamed(4_000, { xeroCashCreditId: OLDER });
      expect([await balance(), await asks(), await asks(OLDER)]).toEqual([50_000, [["resolve in Xero", 6_000]], [["resolve in Xero", 4_000]]]);
      // $50.00 comes off the grant's own note as well. $50.00 of it is left to answer for: the first deduction's, not both's.
      await deductInXero(5_000);
      expect([await balance(), await asks(), await asks(OLDER)]).toEqual([45_000, [["resolve in Xero", 5_000]], []]);
      expect([await row(), await row(OLDER)]).toMatchObject([{ convertibleCents: 1_000 }, { convertibleCents: 4_000 }]);
      await convert(1_000);
      await convert(4_000, OLDER);
      await resolveInXero(xeroDocumentId, 5_000);
      // $500.00 paid: $450.00 converted and $50.00 left of the grant.
      expect(await balance()).toBe(50_000);
      expect([await row(), await row(OLDER)]).toMatchObject([nothingLeft, nothingLeft]);
    });

    it("part refunded before the rest was converted: once finance settles the rest, the member has what they paid, so the entry is marked and not deducted", async () => {
      // $400.00 overpaid: $100.00 granted, $200.00 converted and $100.00 refunded in Xero, before the last $100.00 was converted.
      const xeroDocumentId = await seedOverpayment(40_000);
      await legacyGrant(10_000);
      await convert(20_000);
      await resolveInXero(xeroDocumentId, 10_000);
      expect([await balance(), await asks()]).toEqual([30_000, [["held back", 10_000]]]);
      expect(await row()).toMatchObject({ convertibleCents: 0 });
      // Finance applies the last $100.00 elsewhere in Xero, and the entry turns to advice to deduct.
      await resolveInXero(xeroDocumentId, 10_000);
      expect(await asks()).toEqual([["deduct", 10_000]]);
      await mark(10_000);
      expect(await balance()).toBe(30_000);
      expect(await row()).toMatchObject(nothingLeft);
    });

    it("two duplicate grants on one overpayment: naming one still asks for the other", async () => {
      const xeroDocumentId = await seedOverpayment(30_000);
      await convert(30_000);
      await legacyGrant(10_000);
      await legacyGrant(10_000, { id: `${P}-second`, on: "2026-06-21" });
      expect(await asks()).toEqual([["deduct", 20_000]]);
      await deductNamed(10_000);
      expect(await asks()).toEqual([["resolve in Xero", 10_000], ["deduct", 10_000]]);
      await expect(askNamed(1)).rejects.toThrow(/nothing to deduct/);
      await deductNamed(10_000, { grantRequestId: `${P}-second` });
      expect(await balance()).toBe(30_000);
      expect(await asks()).toEqual([["resolve in Xero", 20_000]]);
      await resolveInXero(xeroDocumentId, 20_000);
      expect(await row()).toMatchObject(nothingLeft);
    });

    it("part held back: the named part, then the held part marked, end with what was paid", async () => {
      const xeroDocumentId = await seedOverpayment(40_000);
      await convert(30_000);
      await legacyGrant(20_000);
      expect(await asks()).toEqual([["held back", 10_000], ["deduct", 10_000]]);
      await expect(askNamed(10_001)).rejects.toThrow(/at most \$100\.00/);
      await deductNamed(10_000);
      expect(await balance()).toBe(40_000);
      expect(await asks()).toEqual([["resolve in Xero", 10_000], ["held back", 10_000]]);
      await resolveInXero(xeroDocumentId, 20_000);
      expect(await asks()).toEqual([["deduct", 10_000]]);
      await mark(10_000);
      expect(await row()).toMatchObject(nothingLeft);
      expect(await balance()).toBe(40_000);
    });

    it("a second overpayment is free to convert once the grant is answered on the first", async () => {
      const xeroDocumentId = await seedOverpayment(30_000);
      await seedOverpayment(20_000, { id: OLDER, date: "2026-05-01" });
      await convert(30_000);
      await legacyGrant(10_000);
      expect(await row(OLDER)).toMatchObject({ convertibleCents: 10_000 });
      await deductNamed(10_000);
      expect(await balance()).toBe(30_000);
      expect([await row(), await row(OLDER)]).toMatchObject([{ convertibleCents: 0 }, { convertibleCents: 20_000 }]);
      await convert(20_000, OLDER);
      await resolveInXero(xeroDocumentId, 10_000);
      expect([await row(), await row(OLDER)]).toMatchObject([nothingLeft, nothingLeft]);
      expect(await balance()).toBe(50_000);
    });

    it("a grant larger than the whole overpayment: the converted $50.00 is all it can take, and nothing is asked after", async () => {
      const xeroDocumentId = await seedOverpayment(5_000);
      await convert(5_000);
      await legacyGrant(10_000);
      expect(await asks()).toEqual([["deduct", 5_000]]);
      await expect(askNamed(5_001)).rejects.toThrow(/at most|\$50\.00/);
      await deductNamed(5_000);
      expect(await asks()).toEqual([["resolve in Xero", 5_000]]);
      await resolveInXero(xeroDocumentId, 5_000);
      // Used up in Xero and with nothing to say, it is not on the page at all.
      expect(await row()).toBeUndefined();
      expect(await balance()).toBe(10_000);
    });

    it("part spent: it takes at most what is left of the document's credit, waits while credit is coming back, then takes that", async () => {
      const xeroDocumentId = await seedOverpayment(30_000);
      await convert(30_000);
      const settled = new Date("2026-06-30T00:00:00.000Z");
      const lot = await db.memberCredit.findFirstOrThrow({ where: { memberId: KIM, xeroCashCreditId: DOCUMENT } });
      const slice = await db.memberCreditCashAllocation.create({ data: { memberCreditId: lot.id, xeroCashCreditId: DOCUMENT, appliedToBookingId: `${P}-booking`, heldCents: 24_000, xeroAllocationId: `${P}-applied`, updatedAt: settled } });
      await db.memberCredit.create({ data: { memberId: KIM, amountCents: -24_000, type: "BOOKING_APPLIED", description: "Spent" } });
      const applied = await resolveInXero(xeroDocumentId, 24_000);
      await legacyGrant(10_000);
      expect(await balance()).toBe(16_000);
      expect(await asks()).toEqual([["deduct", 6_000]]);

      // $160.00 of credit in all, but only $60.00 of it is from this overpayment.
      await expect(askNamed(10_000)).rejects.toThrow(/Only \$60\.00 of the credit converted from this overpayment is left/);
      await deductNamed(6_000);
      expect(await asks()).toEqual([["resolve in Xero", 6_000]]);
      await resolveInXero(xeroDocumentId, 6_000);
      expect(await row()).toBeUndefined();
      expect(await balance()).toBe(10_000);

      // The booking gives $40.00 back. While Xero has not returned it, nothing is judged; then it is the rest of the duplicate.
      await db.memberCreditCashAllocation.update({ where: { id: slice.id }, data: { heldCents: 20_000, returningCents: 4_000, updatedAt: settled } });
      await db.memberCredit.create({ data: { memberId: KIM, amountCents: 4_000, type: "CANCELLATION_REFUND", description: "Given back" } });
      await expect(askNamed(4_000)).rejects.toThrow(/still being returned/);
      fake.deleteCashAllocation(xeroDocumentId, applied);
      await db.memberCreditCashAllocation.update({ where: { id: slice.id }, data: { returningCents: 0, updatedAt: settled } });
      await db.xeroCashCredit.update({ where: { id: DOCUMENT }, data: { remainingCents: 24_000 } });
      await resolveInXero(xeroDocumentId, 20_000);
      expect(await balance()).toBe(14_000);
      expect(await asks()).toEqual([["deduct", 4_000]]);
      await expect(askNamed(4_001)).rejects.toThrow(/\$40\.00/);
      await deductNamed(4_000);
      await resolveInXero(xeroDocumentId, 4_000);
      expect(await row()).toBeUndefined();
      expect(await balance()).toBe(10_000);
    });

    it("needs a second officer, shows them the grant and the document, and writes one credit row and one journal entry", async () => {
      await convertedTwice();
      const requestId = await askNamed(10_000);
      // Asked for: shown on the page as waiting, and nothing has changed yet.
      expect((await row()).mismatches[0]!.parts![0]!.grants).toEqual([expect.objectContaining({ waitingDeductionCents: 10_000 })]);
      expect(await balance()).toBe(40_000);
      await expect(credit.reviewAdminAdjustmentRequest(KIM, requestId, "APPROVE", REQUESTER)).rejects.toThrow(/different admin/);
      const [onCard, inQueue] = [(await credit.getPendingAdminAdjustmentRequests(KIM)).find((entry) => entry.id === requestId)!, (await credit.getAdminAdjustmentRequests()).find((entry) => entry.id === requestId)!];
      for (const shown of [onCard, inQueue]) {
        expect(shown).toMatchObject({
          amountCents: -10_000, overlapGrantRequest: { amountCents: 10_000, reviewedAt: new Date("2026-06-20T00:00:00.000Z") }, overlapXeroCashCredit: { kind: "OVERPAYMENT", documentDate: new Date("2026-06-01T00:00:00.000Z") },
          overlapXeroFigures: { remainingCents: 30_000, leftOutsideAppCents: 0, xeroShortOfCreditCents: 0, unnamedDeductionsSinceGrantCents: 0 },
        });
      }

      const events = await db.memberMoneyEvent.count();
      const operations = await db.xeroSyncOperation.count();
      expect(await approve(requestId)).toMatchObject({ decision: "APPROVE", correctionId: null, credit: { amountCents: -10_000, xeroCashCreditId: DOCUMENT, approvalRequestId: requestId } });
      expect([await db.memberMoneyEvent.count() - events, await db.xeroSyncOperation.count() - operations]).toEqual([1, 0]);
      const audits = await db.auditLog.findMany({ where: { entityId: requestId }, select: { details: true } });
      expect(audits).toHaveLength(2);
      for (const audit of audits) {
        expect(audit.details).toContain(GRANT);
        expect(audit.details).toContain(DOCUMENT);
      }
      await expect(approve(requestId)).rejects.toThrow(/already been reviewed/);
      expect(await balance()).toBe(30_000);
      // It is a deduction made, not a mark, so there is none to withdraw.
      await expect(withdraw(requestId)).rejects.toThrow(/mark was not found/);
    });

    it("shows the approver what an ordinary deduction since the grant already took, whichever holder of the converted credit it came off", async () => {
      await caseThree();
      // Pat holds some of the converted credit too, as after a re-link, and is neither the grant's member nor this request's.
      await db.memberCredit.create({ data: { memberId: PAT, amountCents: 5_000, type: "ADMIN_ADJUSTMENT", description: "Converted", xeroCashCreditId: DOCUMENT } });
      const { request: pats } = await credit.createAdminAdjustmentRequest(PAT, -2_000, "Credited twice", REQUESTER, `${P}-key-${++sequence}`, null);
      await approve(pats.id, PAT);
      await deduct(10_000);
      const requestId = await askNamed(10_000);
      expect((await credit.getAdminAdjustmentRequests()).find((entry) => entry.id === requestId)!.overlapXeroFigures).toMatchObject({ unnamedDeductionsSinceGrantCents: 12_000 });
      await credit.reviewAdminAdjustmentRequest(KIM, requestId, "REJECT", APPROVER);
      expect(await balance()).toBe(70_000);
    });

    it("leaves out of that figure the cents a cancel gave back from a part-corrected deduction (#5551)", async () => {
      await caseThree();
      await goodwillCredit();
      await goodwillCredit(`${P}-goodwill-again`);
      const { correctionId } = await deduct(15_000);
      const [corrected, other] = await db.adminCreditDeductionCorrectionLine.findMany({ where: { correctionId: correctionId! }, orderBy: { id: "asc" } });
      await db.adminCreditDeductionCorrectionLine.update({ where: { id: corrected!.id }, data: { completedAt: new Date("2026-06-30T00:00:00.000Z") } });
      await expect(cancel.cancelAdminCreditDeductionCorrection({ memberId: KIM, correctionId: correctionId!, adminId: APPROVER })).resolves.toMatchObject({ outcome: "part" });
      const requestId = await askNamed(10_000);
      expect((await credit.getAdminAdjustmentRequests()).find((entry) => entry.id === requestId)!.overlapXeroFigures).toMatchObject({ unnamedDeductionsSinceGrantCents: 15_000 - other!.amountCents });
    });

    it("refused, it changes nothing and can be asked for again; sent twice, it is one request whose key takes no other names", async () => {
      await convertedTwice();
      const refused = await askNamed(10_000);
      await credit.reviewAdminAdjustmentRequest(KIM, refused, "REJECT", APPROVER);
      expect([await balance(), await asks()]).toEqual([40_000, [["deduct", 10_000]]]);

      const ask = (source: Parameters<typeof credit.createAdminAdjustmentRequest>[5], cents = -10_000) =>
        credit.createAdminAdjustmentRequest(KIM, cents, "Credited twice", REQUESTER, `${P}-replayed`, source);
      const names = { grantRequestId: GRANT, xeroCashCreditId: DOCUMENT };
      const first = await ask({ duplicateDeduction: names });
      expect(await ask({ duplicateDeduction: names })).toMatchObject({ replayed: true, request: { id: first.request.id } });
      await expect(ask({ duplicateDeduction: { ...names, xeroCashCreditId: OLDER } })).rejects.toThrow(/already used/);
      await expect(ask(null)).rejects.toThrow(/already used/);
      await expect(ask({ sortedInXero: names }, 10_000)).rejects.toThrow(/already used/);
      await approve(first.request.id);
      // Sent again after it was approved: still that one request, and no second deduction.
      expect(await ask({ duplicateDeduction: names })).toMatchObject({ replayed: true });
      expect(await balance()).toBe(30_000);
    });

    it("approval reads Xero again and checks the credit left: anything short of the request refuses it and changes nothing", async () => {
      const xeroDocumentId = await convertedTwice();
      const requestId = await askNamed(10_000);
      const unchanged = async () => expect([(await stored(requestId)).status, await balance(), await convertedFrom()]).toEqual(["PENDING", 40_000, 30_000]);

      await db.xeroCashCredit.update({ where: { id: DOCUMENT }, data: { xeroContactId: `${P}-moved` } });
      await expect(approve(requestId)).rejects.toThrow(/Refresh the list from Xero/);
      await db.xeroCashCredit.update({ where: { id: DOCUMENT }, data: { xeroContactId: contactId } });
      await unchanged();

      override.setXeroClientForTests({ tenantId: session.tenantId, xero: { accountingApi: {} } as XeroClient });
      await expect(approve(requestId)).rejects.toThrow(/Xero could not be read/);
      override.setXeroClientForTests({ tenantId: session.tenantId, xero: session.xero as XeroClient });
      await unchanged();

      // Nobody is linked to the overpayment's contact, as after a merge: the grant is not beside it until that is put right.
      await db.member.update({ where: { id: KIM }, data: { xeroContactId: null } });
      await expect(approve(requestId)).rejects.toThrow(/nothing to deduct/);
      await db.member.update({ where: { id: KIM }, data: { xeroContactId: contactId } });
      await unchanged();

      // A booking takes $240.00 of the converted credit first: $60.00 is left, and no other credit makes up the rest.
      const lot = await db.memberCredit.findFirstOrThrow({ where: { memberId: KIM, xeroCashCreditId: DOCUMENT } });
      await db.memberCreditCashAllocation.create({ data: { memberCreditId: lot.id, xeroCashCreditId: DOCUMENT, appliedToBookingId: `${P}-booking`, heldCents: 24_000, xeroAllocationId: `${P}-applied`, updatedAt: new Date("2026-06-30T00:00:00.000Z") } });
      const applied = await resolveInXero(xeroDocumentId, 24_000);
      await expect(approve(requestId)).rejects.toThrow(/Only \$60\.00/);
      await unchanged();
      await db.memberCreditCashAllocation.deleteMany({ where: { memberCreditId: lot.id } });
      fake.deleteCashAllocation(xeroDocumentId, applied);
      await db.xeroCashCredit.update({ where: { id: DOCUMENT }, data: { remainingCents: 30_000 } });

      // Finance settles the duplicate in Xero before the second officer decides: the deduction then leaves nothing to do.
      await resolveInXero(xeroDocumentId, 10_000);
      await approve(requestId);
      expect(await balance()).toBe(30_000);
      expect(await row()).toMatchObject(nothingLeft);
    });

    it("waits for a mark or another deduction that may be for the same duplicate, and never holds up an ordinary deduction", async () => {
      await overlapSettledInXero();
      const waitingMark = await askMark(10_000);
      await expect(askNamed(10_000)).rejects.toThrow(/mark that this grant was sorted in Xero is waiting/);
      await credit.reviewAdminAdjustmentRequest(KIM, waitingMark, "REJECT", APPROVER);

      const requestId = await askNamed(10_000);
      await expect(askNamed(1)).rejects.toThrow(/Another deduction is waiting/);
      await expect(askMark(10_000)).rejects.toThrow(/deduction/);
      const { request: ordinary } = await credit.createAdminAdjustmentRequest(KIM, -10_000, "Credited twice", REQUESTER, `${P}-key-${++sequence}`, null);
      await expect(approve(requestId)).rejects.toThrow(/Another deduction is waiting/);
      await approve(ordinary.id);
      // It took the grant's own credit, so the duplicate is answered and the named one has nothing left to take.
      await expect(approve(requestId)).rejects.toThrow(/nothing to deduct/);
      expect(await balance()).toBe(20_000);
    });

    /** Kim holds the $300.00 converted; the contact is now Pat's, who holds the $100.00 grant. */
    async function relinked() {
      const xeroDocumentId = await seedOverpayment(30_000);
      await convert(30_000);
      await legacyGrant(10_000, { memberId: PAT });
      await db.member.update({ where: { id: KIM }, data: { xeroContactId: null } });
      await db.member.update({ where: { id: PAT }, data: { xeroContactId: contactId } });
      return xeroDocumentId;
    }

    it("after a re-link it is asked for on the member who holds the converted credit, for the other member's grant", async () => {
      await relinked();
      await expect(askNamed(10_000, { memberId: PAT })).rejects.toThrow(/holds no unspent credit converted from this overpayment/);
      const requestId = await askNamed(10_000);
      const { request: pats } = await credit.createAdminAdjustmentRequest(PAT, -10_000, "Credited twice", REQUESTER, `${P}-key-${++sequence}`, null);
      await expect(approve(requestId)).rejects.toThrow(/Another deduction is waiting/);
      await credit.reviewAdminAdjustmentRequest(PAT, pats.id, "REJECT", APPROVER);
      await approve(requestId);
      expect([await balance(), await credit.getMemberCreditBalance(PAT, db as never)]).toEqual([20_000, 10_000]);
      expect(await asks()).toEqual([["resolve in Xero", 10_000]]);

      // Linked away from the grant's member again, the named cents stay held on their document and are never offered.
      await db.member.update({ where: { id: PAT }, data: { xeroContactId: null } });
      await db.member.update({ where: { id: KIM }, data: { xeroContactId: contactId } });
      expect(await row()).toMatchObject({ convertibleCents: 0 });
      await expect(convert(1)).rejects.toThrow(/None of this overpayment can be converted/);
    });

    it("a member merge before approval moves the request to the member who remains, where it is checked again and approved", async () => {
      const merge = await import("@/lib/member-merge");
      await db.member.update({ where: { id: APPROVER }, data: { canLogin: true, accessRoles: { create: { role: "ADMIN" } } } });
      const xeroDocumentId = await convertedTwice();
      const requestId = await askNamed(10_000);
      const preview = await merge.buildMemberMergePreview({ masterId: PAT, loserId: KIM, actorMemberId: APPROVER });
      expect(preview.blockers).toEqual([]);
      try {
        await merge.executeMemberMerge({ masterId: PAT, loserId: KIM, actorMemberId: APPROVER, previewToken: preview.previewToken, confirmationText: preview.confirmationPhrase });
        expect(await stored(requestId)).toMatchObject({ memberId: PAT, status: "PENDING", overlapGrantRequestId: GRANT });
        await expect(approve(requestId)).rejects.toThrow(/not found/);
        // The merge leaves the overpayment's contact linked to nobody until finance puts that right.
        await expect(approve(requestId, PAT)).rejects.toThrow(/nothing to deduct/);
        await db.member.update({ where: { id: PAT }, data: { xeroContactId: contactId } });
        await approve(requestId, PAT);
        expect(await credit.getMemberCreditBalance(PAT, db as never)).toBe(30_000);
        expect(await asks()).toEqual([["resolve in Xero", 10_000]]);
        await resolveInXero(xeroDocumentId, 10_000);
        expect(await row()).toMatchObject(nothingLeft);
      } finally {
        await db.member.update({ where: { id: APPROVER }, data: { canLogin: false, accessRoles: { deleteMany: {} } } });
        await db.member.upsert({ where: { id: KIM }, update: {}, create: { id: KIM, email: `${KIM}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Warning", lastName: "Race", ageTier: "ADULT" } });
      }
    });

    it("race: two officers approving one, the second finds it reviewed and nothing is taken twice", async () => {
      await convertedTwice();
      const requestId = await askNamed(10_000);
      const results = await inKeyOrder([() => approve(requestId), () => approve(requestId)]);
      expect(results).toMatchObject([{ status: "fulfilled" }, refusedWith(/already been reviewed/)]);
      expect([await balance(), await convertedFrom()]).toEqual([30_000, 20_000]);
    });

    it("race: the same request sent twice at once is one request, and the second copy is its replay", async () => {
      await convertedTwice();
      const names = { grantRequestId: GRANT, xeroCashCreditId: DOCUMENT };
      const send = (cents = -10_000) => credit.createAdminAdjustmentRequest(KIM, cents, "Credited twice", REQUESTER, `${P}-same-key`, { duplicateDeduction: names });
      const [first, second, other] = await inKeyOrder([() => send(), () => send(), () => send(-9_999)]);
      expect(first).toMatchObject({ status: "fulfilled", value: { replayed: false } });
      const { request } = (first as PromiseFulfilledResult<Awaited<ReturnType<typeof send>>>).value;
      expect(second).toMatchObject({ status: "fulfilled", value: { replayed: true, request: { id: request.id } } });
      expect(other).toMatchObject(refusedWith(/already used/));
      expect(await db.adminCreditAdjustmentRequest.count({ where: { overlapGrantRequestId: GRANT } })).toBe(1);
    });

    it("race: two asked for at once, and one asked for as another is approved: the grant is answered once", async () => {
      await convertedTwice();
      expect(await inKeyOrder([() => askNamed(10_000), () => askNamed(10_000)])).toMatchObject([{ status: "fulfilled" }, refusedWith(/Another deduction is waiting/)]);
      const { id } = await db.adminCreditAdjustmentRequest.findFirstOrThrow({ where: { overlapGrantRequestId: GRANT, status: "PENDING" } });
      expect(await inKeyOrder([() => approve(id), () => askNamed(1)])).toMatchObject([{ status: "fulfilled" }, refusedWith(/nothing to deduct/)]);
      expect(await balance()).toBe(30_000);
    });

    it.each([
      ["asked for at once, the deduction first", "deduction", "mark", /deduction of this credit is waiting/],
      ["asked for at once, the mark first", "mark", "deduction", /mark that this grant was sorted in Xero is waiting/],
      ["the deduction approved as the mark is asked for", "approval", "mark", /nothing to mark/],
      ["the mark asked for as the deduction is approved", "mark", "approval", /deduction of this credit is waiting/],
    ] as const)("race with a mark of the same grant, %s: only one answers it", async (_name, first, second, refusal) => {
      await overlapSettledInXero();
      const waiting = first === "approval" || second === "approval" ? await askNamed(10_000) : null;
      const writers = { deduction: () => askNamed(10_000), mark: () => askMark(10_000), approval: () => approve(waiting!) };
      const results = await inKeyOrder([writers[first], writers[second]]);
      const refused = refusedWith(refusal);
      // A waiting deduction refuses the mark whichever runs first; the approval itself always stands.
      expect(results).toMatchObject(first === "mark" && second === "approval" ? [refused, { status: "fulfilled" }] : [{ status: "fulfilled" }, refused]);
      expect(await balance()).toBe(waiting ? 20_000 : 30_000);
      // $100.00 left Xero before the deduction, so what the deduction put back on the overpayment is held for the grant.
      expect(await asks()).toEqual([[waiting ? "held back" : "deduct", 10_000]]);
      expect(await row()).toMatchObject({ convertibleCents: 0 });
    });

    // Two grants, so no waiting request is for the same one: what decides is that a mark and a named deduction never both
    // answer for money still in Xero on one overpayment.
    it.each([
      ["both approved, the deduction first", "deduction", "mark", /^A deduction of a duplicate already names this overpayment/],
      ["both approved, the mark first", "mark", "deduction", /deduction of this credit is waiting/],
      ["the deduction asked for as the mark is approved", "mark", "ask", /^A mark says part of this overpayment was sorted in Xero/],
    ] as const)("race of a mark of one grant and a named deduction of another, %s: only the first to stand answers", async (_name, first, second, refusal) => {
      await seedOverpayment(30_000);
      await convert(30_000);
      await legacyGrant(10_000);
      const other = `${P}-second`;
      await legacyGrant(10_000, { id: other, on: "2026-06-21" });
      const marked = await askMark(10_000);
      const named = second === "ask" ? null : await askNamed(10_000, { grantRequestId: other });
      const writers = { mark: () => approve(marked), deduction: () => approve(named!), ask: () => askNamed(10_000, { grantRequestId: other }) };
      const results = await inKeyOrder([writers[first], writers[second]]);
      const markStands = second === "ask";
      expect(results).toMatchObject(first === "mark" && !markStands ? [refusedWith(refusal), { status: "fulfilled" }] : [{ status: "fulfilled" }, refusedWith(refusal)]);
      expect((await stored(marked)).status).toBe(markStands ? "APPROVED" : "PENDING");
      expect([await balance(), await convertedFrom()]).toEqual(markStands ? [50_000, 30_000] : [40_000, 20_000]);
      // The other grant is still asked for, once.
      expect(await asks()).toEqual(markStands ? [["deduct", 10_000]] : [["resolve in Xero", 10_000], ["deduct", 10_000]]);
    });

    it.each(["conversion", "deduction"] as const)("race with a conversion, %s first: the cents it deducts are never converted again", async (first) => {
      await convertedTwice();
      const requestId = await askNamed(10_000);
      // An overpayment that asks for a deduction never has room to convert, so the page refuses this one: approval is what decides.
      const conversion = await db.adminCreditAdjustmentRequest.create({ data: {
        memberId: KIM, amountCents: 10_000, description: "Again", idempotencyKey: `${P}-key-${++sequence}`, requestedById: REQUESTER, xeroCashCreditId: DOCUMENT,
      } });
      const writers = { conversion: () => approve(conversion.id), deduction: () => approve(requestId) };
      const results = await inKeyOrder(first === "conversion" ? [writers.conversion, writers.deduction] : [writers.deduction, writers.conversion]);
      expect(results).toMatchObject(first === "conversion"
        ? [refusedWith(/Nothing of this overpayment is left to convert/), { status: "fulfilled" }]
        : [{ status: "fulfilled" }, refusedWith(/None of this overpayment can be converted/)]);
      expect([await balance(), await convertedFrom()]).toEqual([30_000, 20_000]);
    });

    it.each(["ordinary", "named"] as const)("race with an ordinary deduction, %s first: the duplicate is taken once in either order", async (first) => {
      await convertedTwice();
      const requestId = await askNamed(10_000);
      const { request: ordinary } = await credit.createAdminAdjustmentRequest(KIM, -10_000, "Credited twice", REQUESTER, `${P}-key-${++sequence}`, null);
      const writers = { ordinary: () => approve(ordinary.id), named: () => approve(requestId) };
      const results = await inKeyOrder(first === "ordinary" ? [writers.ordinary, writers.named] : [writers.named, writers.ordinary]);
      expect(results).toMatchObject(first === "ordinary" ? [{ status: "fulfilled" }, refusedWith(/nothing to deduct/)] : [refusedWith(/Another deduction is waiting/), { status: "fulfilled" }]);
      expect([await balance(), await convertedFrom(), await asks()]).toEqual([30_000, 30_000, []]);
    });

    it("race: it waits for the document's key, and judges what the transaction that held it committed", async () => {
      await convertedTwice();
      const requestId = await askNamed(10_000);
      let run: Promise<unknown> = Promise.resolve();
      await db.$transaction(async (tx) => {
        await conversions.lockXeroCashCreditDocument(tx, DOCUMENT);
        run = Promise.allSettled([approve(requestId)]);
        await waitersOn(tx, "xero-cash-credit-document", DOCUMENT, 1);
        // What the holder commits is what the approval judges: $240.00 of the credit goes onto a booking, not yet recorded in Xero.
        const lot = await tx.memberCredit.findFirstOrThrow({ where: { memberId: KIM, xeroCashCreditId: DOCUMENT } });
        await tx.memberCreditCashAllocation.create({ data: { memberCreditId: lot.id, xeroCashCreditId: DOCUMENT, appliedToBookingId: `${P}-booking`, heldCents: 24_000, updatedAt: new Date("2026-06-30T00:00:00.000Z") } });
      }, { timeout: 20_000 });
      expect(await run).toMatchObject([refusedWith(/on a booking, and the app has not recorded that use in Xero yet/)]);
      expect([(await stored(requestId)).status, await balance()]).toEqual(["PENDING", 40_000]);
    });

    it("race: it takes the grant's member's key too, so a mark on that grant waits behind it", async () => {
      await overlapSettledInXero();
      await db.adminCreditAdjustmentRequest.update({ where: { id: GRANT }, data: { memberId: PAT } });
      await db.memberCredit.updateMany({ where: { approvalRequestId: GRANT }, data: { memberId: PAT } });
      await db.member.update({ where: { id: KIM }, data: { xeroContactId: null } });
      await db.member.update({ where: { id: PAT }, data: { xeroContactId: contactId } });
      const requestId = await askNamed(10_000);
      let run: Promise<PromiseSettledResult<unknown>[]> = Promise.resolve([]);
      await db.$transaction(async (tx) => {
        await credit.lockMemberCreditLedger(PAT, tx);
        const approval = approve(requestId);
        await waitersOn(tx, "member-credit-ledger", PAT, 1);
        const second = askMark(10_000, { memberId: PAT });
        run = Promise.allSettled([approval, second]);
        await waitersOn(tx, "member-credit-ledger", PAT, 2);
      }, { timeout: 20_000 });
      expect(await run).toMatchObject([{ status: "fulfilled" }, refusedWith(/nothing to mark/)]);
      expect(await balance()).toBe(10_000);
    });

    it("race: the two members' keys are taken in one order whoever holds which: the first is waited for with the second untaken", async () => {
      // Pat holds the converted credit and Kim the grant: Kim's key sorts first, so it is taken first though the request is Pat's.
      await convertedTwice();
      await db.memberCredit.updateMany({ where: { memberId: KIM, xeroCashCreditId: DOCUMENT }, data: { memberId: PAT } });
      const requestId = await askNamed(10_000, { memberId: PAT });
      let run: Promise<unknown> = Promise.resolve();
      await db.$transaction(async (tx) => {
        await credit.lockMemberCreditLedger(KIM, tx);
        run = approve(requestId, PAT);
        await waitersOn(tx, "member-credit-ledger", KIM, 1);
        const [pats] = await tx.$queryRaw<{ count: number }[]>`
          SELECT COUNT(*)::int AS count FROM pg_locks
          WHERE locktype = 'advisory' AND classid = hashtext('member-credit-ledger')::oid AND objid = hashtext(${PAT})::oid`;
        expect(pats?.count).toBe(0);
      }, { timeout: 20_000 });
      await run;
      expect(await convertedFrom()).toBe(20_000);
    });

    it("race: a grant that moves to another member while the approval waits is refused, and changes nothing", async () => {
      await convertedTwice();
      const requestId = await askNamed(10_000);
      let run: Promise<PromiseSettledResult<unknown>[]> = Promise.resolve([]);
      await db.$transaction(async (tx) => {
        await credit.lockMemberCreditLedger(KIM, tx);
        run = Promise.allSettled([approve(requestId)]);
        await waitersOn(tx, "member-credit-ledger", KIM, 1);
        await tx.adminCreditAdjustmentRequest.update({ where: { id: GRANT }, data: { memberId: PAT } });
      }, { timeout: 20_000 });
      expect(await run).toMatchObject([refusedWith(/moved to another member/)]);
      expect([(await stored(requestId)).status, await balance()]).toEqual(["PENDING", 40_000]);
    });
  });
});
