/**
 * #5682 (owner decision, 26 Dec 2026; `INV-PAY-173`): the finance queue's "deduct"
 * advice against real PostgreSQL and the stateful Xero fake, to the cent.
 *
 * - Case 1: a duplicate taken off the grant's own credit in the app clears by itself, and
 *   frees exactly that much of the overpayment to convert, once its Xero correction is done.
 * - Case 3: a deduction that lands on an older overpayment's credit does not clear the newer
 *   one, whose advice still says to check the member's history first (the lasting fix is a
 *   later release's).
 *
 * Ordinary Vitest runs skip the whole file. It needs the guarded, disposable loopback
 * PostgreSQL the race harness uses, and owns its `race-5682-` fixtures. Document dates
 * precede the frozen 1 July 2026 clock.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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
const PEOPLE = [KIM, REQUESTER, APPROVER];
const GRANT = `${P}-grant`;
const DOCUMENT = `${P}-document`;
const OLDER = `${P}-older-document`;

let db: (typeof import("@/lib/prisma"))["prisma"];
let override: typeof import("@/lib/xero-test-client-override");
let credit: typeof import("@/lib/member-credit");
let queue: typeof import("@/lib/xero-cash-credits");
let worker: typeof import("@/lib/xero-admin-credit-deduction-correction");
let cancel: typeof import("@/lib/admin-credit-deduction-cancel");
let claim: typeof import("@/lib/xero-operation-claim");
let role: SuiteEnvironmentRoleDeclaration | undefined;

(RUN ? describe : describe.skip)("the finance queue's deduct advice - real PostgreSQL (#5682)", { timeout: 60_000 }, () => {
  let fake: XeroFake;
  let session: ReturnType<typeof xeroTransport>;
  let contactId: string;
  let sequence = 0;

  async function clean() {
    const corrections = (await db.adminCreditDeductionCorrection.findMany({ where: { memberId: KIM }, select: { id: true } })).map((row) => row.id);
    await db.adminCreditDeductionCorrectionLine.deleteMany({ where: { correctionId: { in: corrections } } });
    const lots = (await db.memberCredit.findMany({ where: { memberId: KIM }, select: { id: true } })).map((row) => row.id);
    const local = { OR: [{ localModel: "AdminCreditDeductionCorrection", localId: { in: corrections } }, { localModel: "MemberCredit", localId: { in: lots } }] };
    await db.xeroObjectLink.deleteMany({ where: local });
    await db.xeroSyncOperation.deleteMany({ where: local });
    await db.adminCreditDeductionCorrection.deleteMany({ where: { memberId: KIM } });
    await db.memberCreditNoteAllocation.deleteMany({ where: { memberCreditId: { in: lots } } });
    await db.memberCredit.deleteMany({ where: { memberId: KIM } });
    await db.adminCreditAdjustmentRequest.deleteMany({ where: { memberId: KIM } });
    await db.xeroCashCredit.deleteMany({ where: { id: { in: [DOCUMENT, OLDER] } } });
    await db.auditLog.deleteMany({ where: { OR: [{ targetId: KIM }, { memberId: { in: PEOPLE } }, { actorMemberId: { in: PEOPLE } }] } });
  }

  /** An overpayment on Kim's Xero contact, in Xero and in the app's snapshot. */
  async function seedOverpayment(cents: number, { id = DOCUMENT, date = "2026-06-01" } = {}) {
    const xeroDocumentId = fake.createCashCredit(`${id}-key`, "OVERPAYMENT", contactId, cents, date).cashCreditID;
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
  async function legacyGrant(cents: number, { noted = true, id = GRANT, on = "2026-06-20" } = {}) {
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
      id, memberId: KIM, amountCents: cents, description: "The transfer of 1 June", idempotencyKey: `${id}-key`, requestedById: REQUESTER,
      grantAccount: "MEMBER_OWN_MONEY", status: "APPROVED", reviewedById: APPROVER, reviewedAt: new Date(`${on}T00:00:00.000Z`),
    } });
    return db.memberCredit.create({ data: { memberId: KIM, amountCents: cents, type: "ADMIN_ADJUSTMENT", description: "The transfer of 1 June", approvalRequestId: id, xeroCreditNoteId } });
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
    fake.allocateCashCredit(`${id}-by-hand-${sequence}`, xeroDocumentId, invoice.invoiceID, cents);
    await db.xeroCashCredit.update({ where: { id }, data: { remainingCents: { decrement: cents } } });
  }

  const balance = () => credit.getMemberCreditBalance(KIM, db as never);
  const row = async (id = DOCUMENT) => (await queue.listXeroCashCreditQueue(db)).rows.find((entry) => entry.id === id)!;
  /** What the queue lists for a document: each kind, its cents, and its parts' cents. */
  const listed = async (id = DOCUMENT) => (await row(id)).mismatches.map((flag) => [flag.kind, flag.cents, ...(flag.parts ?? []).map((part) => part.cents)]);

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
    cancel = await import("@/lib/admin-credit-deduction-cancel");
    claim = await import("@/lib/xero-operation-claim");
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

  it("case 3: a deduction that lands on an older overpayment leaves the newer one's advice, which says to check first", async () => {
    await seedOverpayment(50_000, { id: OLDER, date: "2026-05-01" });
    await seedOverpayment(30_000);
    await convert(50_000, OLDER);
    await convert(30_000);
    // The grant (100.00, for the newer payment) has been spent, so a deduction can only reach the converted credit.
    const lot = await legacyGrant(10_000);
    await db.memberCreditNoteAllocation.create({ data: { memberCreditId: lot.id, xeroCreditNoteId: lot.xeroCreditNoteId!, appliedToBookingId: `${P}-booking`, amountCents: 10_000 } });
    await db.memberCredit.create({ data: { memberId: KIM, amountCents: -10_000, type: "BOOKING_APPLIED", description: "Spent" } });
    expect(await balance()).toBe(80_000);

    await deduct(10_000);
    expect(await balance()).toBe(70_000);
    expect(await listed()).toEqual([["EARLIER_OWN_MONEY_GRANT", 10_000, 10_000]]);
    expect((await row()).mismatches[0]!.parts![0]!.message).toMatch(/First check the member's credit history/);
    // The older overpayment holds 100.00 the app no longer counts: the grant holds it back from being converted again.
    expect(await row(OLDER)).toMatchObject({ convertibleCents: 0, convertLimitedBy: "EARLIER_OWN_MONEY_GRANT" });
  });
});
