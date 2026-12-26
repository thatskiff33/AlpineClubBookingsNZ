/**
 * Real-PostgreSQL proof of ALP-1160 (`INV-INT-054`, `INV-PAY-151`): a failed
 * card refund's reversal invoice voided in Xero and made again. In dollars,
 * through the real "Paid another way" close, resolve route, inbound invoice
 * read, enqueue and outbox, over a fake Xero.
 *
 * ONE PAYMENT: $50 and $30 refunded by card, each with its credit note. The $30
 * fails at Stripe and the treasurer pays it by bank, which makes a bank note and
 * queues a $30 reversal invoice. $80 has been paid back. Every case ends with
 * the cents in Xero and the cents the app counts, which must be the same, and
 * the same as what was paid back:
 *
 * - Xero: every refund note standing there less every live reversal invoice
 *   there, whether or not the app has it on record;
 * - the app: the payment's refund-note cover, which decides whether the next
 *   refund gets a note.
 *
 * Ordinary Vitest runs skip the whole file. It reuses the guarded, disposable
 * loopback PostgreSQL `concurrency-lock-races.realdb.test.ts` provisions, which
 * imports this file so CI reaches it; it owns and cleans its own `race-1160-`
 * fixtures. No Stripe or Xero call is made.
 */
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { cardRefundVoidRaceFixture, type CardRefundVoidRaceFixture } from "./support/card-refund-void-race-fixture";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { backendPid, untilBlockedBy } from "./support/race-lock-waits";
import { raceSession } from "./support/race-session-double";

// The harness's one `@/lib/auth` double: the resolve route reads the officer's session from it.
vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());

const FROZEN_AT = new Date("2026-07-01T00:00:00.000Z");
const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const P = "race-1160";
const OFFICER_ID = `${P}-officer`;
const REASON = "Made again with the right coding";
const FIRST = `${P}-rev-1`;
const SECOND = `${P}-rev-2`;
const THIRD = `${P}-rev-3`;
const ROLE = "CARD_REFUND_REVERSAL_INVOICE";

type Said = { reversalInvoiceNumber: string } | { noReversalInvoiceMade: true } | Record<string, never>;

let f: CardRefundVoidRaceFixture;
/** Every sales invoice in Xero that reverses a refund, recorded here or not, and every note made before the outbox ran. */
let invoicesInXero: Map<string, { cents: number; live: boolean }>;
let notesInXero: Map<string, { cents: number; live: boolean }>;

(RUN ? describe : describe.skip)("a failed card refund's reversal invoice voided and made again - real PostgreSQL (ALP-1160)", { timeout: 30_000 }, () => {
  beforeAll(async () => {
    f = await cardRefundVoidRaceFixture(P, "Replaced reversal");
    await removeOfficer();
    await f.create();
    await f.prisma.member.create({
      data: { id: OFFICER_ID, email: `${OFFICER_ID}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Replace", lastName: "Reversal", role: "ADMIN", ageTier: "ADULT", canLogin: true },
    });
    await f.prisma.memberAccessRole.create({ data: { memberId: OFFICER_ID, role: "ADMIN" } });
  });

  beforeEach(async () => {
    // The race harness runs many suites in one file, and one before this leaves the clock half a second on.
    vi.setSystemTime(FROZEN_AT);
    await f.clear();
    await f.prisma.auditLog.deleteMany({ where: { memberId: OFFICER_ID } });
    invoicesInXero = new Map();
    notesInXero = new Map();
    raceSession.current = { user: { id: OFFICER_ID, role: "ADMIN", accessRoles: [{ role: "ADMIN" }], canLogin: true } };
  });

  afterEach(() => {
    raceSession.current = null;
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    if (!f) return;
    await f.remove();
    await removeOfficer();
  });

  async function removeOfficer() {
    await f.prisma.auditLog.deleteMany({ where: { memberId: OFFICER_ID } });
    await f.prisma.memberAccessRole.deleteMany({ where: { memberId: OFFICER_ID } });
    await f.prisma.member.deleteMany({ where: { id: OFFICER_ID } });
  }

  // --- The payment, its refunds and its notes ---

  async function notedRefund(id: string, cents: number) {
    await f.cardRefund(cents);
    await f.note({ id: `${P}-${id}`, cents });
    notesInXero.set(`${P}-${id}`, { cents, live: true });
  }

  /** The payment's `nth` refund fails and is paid by bank; Xero refuses its reversal. Returns the reversal's row id. */
  async function failedAndPaidByBank(nth: number): Promise<string> {
    const { reversal } = await f.failAndCloseRefund(nth);
    await f.prisma.xeroSyncOperation.update({ where: { id: reversal!.id }, data: { status: "FAILED", lastErrorMessage: "Xero refused the invoice", completedAt: new Date() } });
    await f.runQueuedNotes();
    return reversal!.id;
  }

  /** The example: $50 and $30 refunded, the $30 failed and paid by bank, its reversal refused by Xero. */
  async function failedThirty(): Promise<string> {
    await f.cardPayment();
    await notedRefund("n50", 5_000);
    await notedRefund("n30", 3_000);
    const rowId = await failedAndPaidByBank(2);
    expect(f.made().map(({ cents }) => cents)).toEqual([3_000]);
    return rowId;
  }

  /** The next $30 card refund, and the note the app then raises by itself, if it thinks one is owed. */
  async function refundThirtyMore() {
    await f.cardRefund(3_000);
    await raiseWhatIsMissing();
  }

  async function raiseWhatIsMissing() {
    const { refundedAmountCents } = await f.prisma.payment.findUniqueOrThrow({ where: { id: f.paymentId } });
    await f.enqueue(refundedAmountCents);
    await f.runQueuedNotes();
  }

  // --- The invoices in Xero, and what the app hears of them ---

  /** An officer makes a reversal invoice in Xero. Returns its number. */
  function madeInXero(id: string, cents = 3_000): Said & { reversalInvoiceNumber: string } {
    invoicesInXero.set(id, { cents, live: true });
    return { reversalInvoiceNumber: f.invoiceMadeInXero({ id, cents }) };
  }

  function voidInXero(id: string) {
    const { cents } = invoicesInXero.get(id)!;
    invoicesInXero.set(id, { cents, live: false });
    f.invoiceMadeInXero({ id, cents, status: "VOIDED" });
  }

  /** The app reads the invoice from Xero, as Xero's own notice has it do. */
  async function appHearsOf(id: string) {
    const { reconcileXeroInvoice } = await import("@/lib/xero-inbound/invoice");
    await f.withFakeXero(() => reconcileXeroInvoice(id, CLUB_FORMAT_TEST, { yearEndMonth: 3 }));
  }

  async function voided(id: string) {
    voidInXero(id);
    await appHearsOf(id);
  }

  const liveCents = (documents: Map<string, { cents: number; live: boolean }>) => [...documents.values()].reduce((sum, { cents, live }) => sum + (live ? cents : 0), 0);

  /** Both figures, in dollars. */
  async function standsAt(): Promise<{ xero: number; app: number }> {
    const { readResolvedRefundCreditNoteCoverage, sumRefundCreditNoteCoverageCents } = await import("@/lib/xero-resolved-in-xero-fences");
    const app = await sumRefundCreditNoteCoverageCents(f.paymentId, await readResolvedRefundCreditNoteCoverage(f.paymentId));
    const xero = liveCents(notesInXero) + f.made().reduce((sum, { cents }) => sum + cents, 0) - liveCents(invoicesInXero);
    return { xero: xero / 100, app: app / 100 };
  }

  // --- The officer ---

  /** "Resolve by hand" or "Record its replacement", through the real route, of the row as it stands. */
  async function answer(rowId: string, said: Said): Promise<{ status: number; text: string }> {
    const { POST } = await import("@/app/api/admin/xero/operations/[id]/resolve/route");
    const operationUpdatedAt = (await rowOf(rowId)).updatedAt.toISOString();
    const request = new NextRequest(`http://localhost/api/admin/xero/operations/${rowId}/resolve`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reason: REASON, operationUpdatedAt, ...said }),
    });
    const response = await f.withFakeXero(() => POST(request, { params: Promise.resolve({ id: rowId }) }));
    const body = (await response.json()) as { message?: string; error?: string };
    return { status: response.status, text: body.message ?? body.error ?? "" };
  }

  const TAKEN = { status: 200, text: expect.stringContaining("is recorded as this reversal") };
  const rowOf = (rowId: string) => f.prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: rowId } });
  const links = () => f.prisma.xeroObjectLink.findMany({ where: { localId: f.paymentId, role: ROLE }, orderBy: { xeroObjectId: "asc" } });
  const onRecord = async () => (await links()).map(({ xeroObjectId, active, metadata }) => ({ xeroObjectId, active, status: (metadata as { status?: string }).status ?? null }));
  const promptOf = async (rowId: string) => {
    const { readResolveReversalPrompts } = await import("@/lib/xero-resolve-reversal-invoice");
    return (await readResolveReversalPrompts([await rowOf(rowId)]))(rowId);
  };
  /** What the officers' answers to the row left in the audit log. */
  const audits = (rowId: string) => f.prisma.auditLog.findMany({ where: { targetId: rowId, memberId: OFFICER_ID }, select: { outcome: true, metadata: true } });

  describe("the replacement's number is taken, and the app and Xero agree", () => {
    it("MUTATION: voided before the first number was given and read: $80 in each once the replacement is recorded", async () => {
      const rowId = await failedThirty();
      const said = madeInXero(FIRST);
      // Voided between the officer's check of it and its record, so the read just after finds it so.
      const inbound = await import("@/lib/xero-inbound/invoice");
      const reread = inbound.reconcileXeroInvoice;
      vi.spyOn(inbound, "reconcileXeroInvoice").mockImplementationOnce(async (...args) => {
        voidInXero(FIRST);
        return reread(...args);
      });
      expect(await answer(rowId, said)).toMatchObject({ status: 200 });
      expect(await onRecord()).toEqual([{ xeroObjectId: FIRST, active: false, status: "VOIDED" }]);

      expect(await answer(rowId, madeInXero(SECOND))).toMatchObject(TAKEN);
      expect(await standsAt()).toEqual({ xero: 80, app: 80 });
      await raiseWhatIsMissing();
      expect(await standsAt()).toEqual({ xero: 80, app: 80 });
    });

    it("MUTATION: voided after: $80 in each, the first mark and reason kept, and the next $30 card refund gets its note", async () => {
      const rowId = await failedThirty();
      expect(await answer(rowId, madeInXero(FIRST))).toMatchObject(TAKEN);
      expect(await standsAt()).toEqual({ xero: 80, app: 80 });
      const first = await rowOf(rowId);
      expect(await promptOf(rowId)).toMatchObject({ resolveReversalInvoiceAmountCents: null, replaceReversalInvoiceAmountCents: null });

      await voided(FIRST);
      expect(await standsAt()).toEqual({ xero: 110, app: 110 });
      expect(await promptOf(rowId)).toMatchObject({ resolveReversalInvoiceAmountCents: null, replaceReversalInvoiceAmountCents: 3_000 });

      expect(await answer(rowId, madeInXero(SECOND))).toMatchObject(TAKEN);
      expect(await standsAt()).toEqual({ xero: 80, app: 80 });
      const { status, manuallyResolvedAt, manuallyResolvedReason, manuallyResolvedById } = first;
      expect(await rowOf(rowId)).toMatchObject({ status, manuallyResolvedAt, manuallyResolvedReason, manuallyResolvedById, xeroObjectId: SECOND, xeroObjectNumber: `INV-${SECOND}` });
      expect(await promptOf(rowId)).toMatchObject({ replaceReversalInvoiceAmountCents: null });
      expect(await audits(rowId)).toContainEqual({ outcome: "success", metadata: expect.objectContaining({ reversalInvoiceId: SECOND, replacesVoidedInvoice: true }) });

      await refundThirtyMore();
      expect(await standsAt()).toEqual({ xero: 110, app: 110 });
      expect(f.made().map(({ cents }) => cents)).toEqual([3_000, 3_000]);
    });

    it("MUTATION: a $30 card refund made while the reversal is voided: covered then, and its note raised once the replacement is recorded: $110 in each", async () => {
      const rowId = await failedThirty();
      await answer(rowId, madeInXero(FIRST));
      await voided(FIRST);
      await refundThirtyMore();
      expect(f.made()).toHaveLength(1);
      expect(await standsAt()).toEqual({ xero: 110, app: 110 });

      expect(await answer(rowId, madeInXero(SECOND))).toMatchObject(TAKEN);
      expect(await standsAt()).toEqual({ xero: 80, app: 80 });
      await raiseWhatIsMissing();
      expect(await standsAt()).toEqual({ xero: 110, app: 110 });
      expect(await f.missingNoteRow()).toBeNull();
    });

    it("MUTATION: two failed $30 refunds, the first one's reversal voided and made again: $110 in each, and one invoice cannot serve both", async () => {
      await f.cardPayment();
      await notedRefund("n50", 5_000);
      await notedRefund("n30", 3_000);
      await notedRefund("n31", 3_000);
      const [b, c] = [await failedAndPaidByBank(2), await failedAndPaidByBank(3)];
      await answer(b, madeInXero(FIRST));
      await answer(c, madeInXero(THIRD));
      expect(await standsAt()).toEqual({ xero: 110, app: 110 });

      await voided(FIRST);
      // The other close's live reversal does not stand for this one, nor this one's void for the other.
      expect(await promptOf(c)).toMatchObject({ replaceReversalInvoiceAmountCents: null });
      expect(await answer(b, { reversalInvoiceNumber: `INV-${THIRD}` })).toMatchObject({ status: 409, text: expect.stringContaining("already on record for another failed refund") });
      expect(await answer(b, madeInXero(SECOND))).toMatchObject(TAKEN);
      expect(await standsAt()).toEqual({ xero: 110, app: 110 });
      await raiseWhatIsMissing();
      expect(await standsAt()).toEqual({ xero: 110, app: 110 });
    });

    it("MUTATION: the replacement is voided too, and a third is taken: $80 in each", async () => {
      const rowId = await failedThirty();
      await answer(rowId, madeInXero(FIRST));
      await voided(FIRST);
      await answer(rowId, madeInXero(SECOND));
      await voided(SECOND);
      expect(await standsAt()).toEqual({ xero: 110, app: 110 });
      expect(await answer(rowId, madeInXero(THIRD))).toMatchObject(TAKEN);
      expect(await standsAt()).toEqual({ xero: 80, app: 80 });
      expect(await onRecord()).toEqual([
        { xeroObjectId: FIRST, active: false, status: "VOIDED" },
        { xeroObjectId: SECOND, active: false, status: "VOIDED" },
        { xeroObjectId: THIRD, active: true, status: null },
      ]);
    });

    it("MUTATION: a voided $50 note beside it: the replacement asks once for the $30 it reopens, and it ends at $80 in each", async () => {
      const rowId = await failedThirty();
      await answer(rowId, madeInXero(FIRST));
      await voided(FIRST);
      await f.inboundVoid(`${P}-n50`);
      notesInXero.set(`${P}-n50`, { cents: 5_000, live: false });
      // The failed $30's note counts again, so it covers $30 of the $50.
      expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: 2_000 })]);
      await f.answer(`${P}-n50`, { answer: "fresh-note" });
      await f.runQueuedNotes();
      expect(await f.asked()).toEqual([]);

      expect(await answer(rowId, madeInXero(SECOND))).toMatchObject({ status: 200, text: expect.stringContaining("now needs an answer") });
      expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: 3_000 })]);
      await raiseWhatIsMissing();
      expect(await standsAt()).toEqual({ xero: 50, app: 50 });

      await f.answer(`${P}-n50`, { answer: "fresh-note" });
      await f.runQueuedNotes();
      expect(await f.asked()).toEqual([]);
      expect(await standsAt()).toEqual({ xero: 80, app: 80 });
      expect(f.made().map(({ cents }) => cents)).toEqual([3_000, 2_000, 3_000]);
    });
  });

  describe("a reversal the app made and finished itself", () => {
    const receipts = vi.fn(async (_receipt: { invoiceId: string }) => `${P}-receipt`);
    beforeEach(() => void receipts.mockReset().mockResolvedValue(`${P}-receipt`));

    /** The REAL worker on the row, under a claim, over the fake Xero. `makes` is the invoice Xero answers with. */
    async function run(claim: { id: string; startedAt: Date | null }, makes = FIRST) {
      const { createXeroCardRefundReversalInvoice } = await import("@/lib/xero-card-refund-reversal-invoice");
      const createInvoices = vi.fn(async () => {
        const { reversalInvoiceNumber } = madeInXero(makes);
        return { body: { invoices: [{ invoiceID: makes, invoiceNumber: reversalInvoiceNumber }] } };
      });
      const invoiceId = await f.withFakeXero(() =>
        createXeroCardRefundReversalInvoice({ syncOperation: claim }, {
          getAuthenticatedXeroClient: async () => ({ xero: { accountingApi: { createInvoices } }, tenantId: `tenant-${P}` }),
          callXeroApi: (call: () => unknown) => call(),
          findOrCreateXeroContactForInvoicedParty: async () => `contact-${P}`,
          createXeroPaymentForInvoice: receipts,
          getResolvedAccountMapping: async () => ({ itemCode: null, code: "210", codeExplicitlyConfigured: true }),
          getXeroLockDates: async () => ({ periodLockDate: null, endOfYearLockDate: null }),
          retryXeroWriteWithContactRepair: (options: { run: (input: { contactId: string }) => unknown }) => options.run({ contactId: `contact-${P}` }),
        } as never),
      );
      return { invoiceId, createInvoices };
    }

    /** The app makes the $30 reversal and its receipt: the row is done. */
    async function madeByTheApp(): Promise<{ rowId: string; claim: { id: string; startedAt: Date } }> {
      const rowId = await failedThirty();
      const claim = { id: rowId, startedAt: FROZEN_AT };
      await f.prisma.xeroSyncOperation.update({ where: { id: rowId }, data: { status: "RUNNING", startedAt: claim.startedAt, completedAt: null, lastErrorMessage: null } });
      expect((await run(claim)).invoiceId).toBe(FIRST);
      expect(await rowOf(rowId)).toMatchObject({ status: "SUCCEEDED", xeroObjectId: FIRST, manuallyResolvedAt: null });
      expect(receipts).toHaveBeenCalledTimes(1);
      expect(await standsAt()).toEqual({ xero: 80, app: 80 });
      return { rowId, claim };
    }

    it("MUTATION: voided and made again by an officer: $80 in each, and the finished row keeps its status, its invoice and no resolved mark", async () => {
      const { rowId } = await madeByTheApp();
      await voided(FIRST);
      expect(await promptOf(rowId)).toMatchObject({ resolveReversalInvoiceAmountCents: null, replaceReversalInvoiceAmountCents: 3_000 });
      const before = await rowOf(rowId);
      vi.setSystemTime(new Date(FROZEN_AT.getTime() + 5_000));
      expect(await answer(rowId, madeInXero(SECOND))).toMatchObject(TAKEN);
      // The guarded claim still writes the row: a page opened before it is stale.
      expect((await rowOf(rowId)).updatedAt.getTime()).toBeGreaterThan(before.updatedAt.getTime());
      expect(await standsAt()).toEqual({ xero: 80, app: 80 });
      const { status, xeroObjectId, xeroObjectNumber, manuallyResolvedAt, manuallyResolvedReason } = before;
      expect(await rowOf(rowId)).toMatchObject({ status: "SUCCEEDED", xeroObjectId: FIRST });
      expect(await promptOf(rowId)).toMatchObject({ replaceReversalInvoiceAmountCents: null, reversalReplacedByInvoiceNumber: `INV-${SECOND}` });
      expect(await rowOf(rowId)).toMatchObject({ status, xeroObjectId, xeroObjectNumber, manuallyResolvedAt, manuallyResolvedReason });
      expect(await audits(rowId)).toContainEqual({ outcome: "success", metadata: expect.objectContaining({ previousStatus: "SUCCEEDED", replacesVoidedInvoice: true }) });
    });

    it("MUTATION: another writer changes the finished row, its status and mark as they were, between the claim's read and its write: nothing is recorded", async () => {
      const { rowId } = await madeByTheApp();
      await voided(FIRST);
      const second = madeInXero(SECOND);
      let pressed!: ReturnType<typeof answer>;
      await f.prisma.$transaction(async (tx) => {
        await tx.xeroSyncOperation.update({ where: { id: rowId }, data: { correlationKey: `${P}-other-writer`, updatedAt: new Date(FROZEN_AT.getTime() + 5_000) } });
        pressed = answer(rowId, second);
        await untilBlockedBy(f.prisma, [await backendPid(tx)]);
      }, { timeout: 20_000 });
      expect(await pressed).toMatchObject({ status: 409, text: expect.stringContaining("changed while it was being resolved") });
      expect(await onRecord()).toEqual([{ xeroObjectId: FIRST, active: false, status: "VOIDED" }]);
      expect(await rowOf(rowId)).toMatchObject({ status: "SUCCEEDED", correlationKey: `${P}-other-writer`, manuallyResolvedAt: null });
      expect(await audits(rowId)).not.toContainEqual(expect.objectContaining({ outcome: "success" }));
    });

    it("MUTATION: a live one takes no number, a voided one no \"none was made\", and the ordinary resolve still refuses a finished row", async () => {
      const { rowId } = await madeByTheApp();
      expect(await answer(rowId, madeInXero(SECOND))).toMatchObject({ status: 409, text: expect.stringContaining(`already on record as INV-${FIRST}`) });
      await voided(FIRST);
      expect(await answer(rowId, { noReversalInvoiceMade: true })).toMatchObject({ status: 409, text: expect.stringContaining("voided in Xero") });
      expect(await answer(rowId, {})).toMatchObject({ status: 409, text: expect.stringContaining("Only failed or partially-completed") });
      expect(await links()).toHaveLength(1);
      expect(await rowOf(rowId)).toMatchObject({ manuallyResolvedAt: null });
    });

    it("MUTATION: with no invoice on record, a finished row takes neither answer", async () => {
      const { rowId } = await madeByTheApp();
      await f.prisma.xeroObjectLink.deleteMany({ where: { localId: f.paymentId, role: ROLE } });
      expect(await promptOf(rowId)).toMatchObject({ resolveReversalInvoiceAmountCents: null, replaceReversalInvoiceAmountCents: null });
      for (const said of [madeInXero(SECOND), { noReversalInvoiceMade: true as const }]) {
        expect(await answer(rowId, said)).toMatchObject({ status: 409, text: expect.stringContaining("does not ask for a reversal invoice") });
      }
      expect(await links()).toEqual([]);
    });

    it("MUTATION: once its replacement is recorded, no Retry, requeue or queue pass runs the finished row again", async () => {
      const { rowId } = await madeByTheApp();
      await voided(FIRST);
      await answer(rowId, madeInXero(SECOND));
      const replaced = await rowOf(rowId);
      receipts.mockClear();

      const { retryXeroSyncOperation } = await import("@/lib/xero-operation-retry");
      const { enqueueXeroSyncOperationRetry } = await import("@/lib/xero-operation-queue");
      await expect(retryXeroSyncOperation(rowId, CLUB_FORMAT_TEST)).rejects.toThrow();
      await expect(enqueueXeroSyncOperationRetry(rowId)).rejects.toThrow();
      const { claimXeroSyncOperationToRunning } = await import("@/lib/xero-operation-claim");
      expect(await claimXeroSyncOperationToRunning(rowId, {})).toBeNull();
      await f.runQueuedNotes();
      expect(await rowOf(rowId)).toEqual(replaced);
      expect(receipts).not.toHaveBeenCalled();
    });

    it.each(["finished", "failed"] as const)("MUTATION: a run still alive on a %s row reads the officer's replacement: it takes no second Stripe receipt, and the row stays as the officer left it", async (state) => {
      const { rowId, claim } = await madeByTheApp();
      await f.prisma.xeroObjectLink.deleteMany({ where: { localId: f.paymentId, role: "CARD_REFUND_REVERSAL_PAYMENT" } });
      if (state === "failed") await f.prisma.xeroSyncOperation.update({ where: { id: rowId }, data: { status: "FAILED" } });
      await voided(FIRST);
      await answer(rowId, madeInXero(SECOND));
      const replaced = await rowOf(rowId);
      receipts.mockClear();

      const { invoiceId, createInvoices } = await run(claim, THIRD);
      expect(invoiceId).toBe("stood-down");
      expect(createInvoices).not.toHaveBeenCalled();
      expect(receipts).not.toHaveBeenCalled();
      expect(await rowOf(rowId)).toEqual(replaced);
      expect(await standsAt()).toEqual({ xero: 80, app: 80 });
    });

    it.each([
      { when: "after it read the first as voided, before it wrote its skip", paying: false },
      { when: "after its last look, before Xero refused its receipt", paying: true },
    ])("MUTATION: an officer's replacement that commits in the run's last gap keeps the row, $when", async ({ paying }) => {
      const { rowId, claim } = await madeByTheApp();
      await f.prisma.xeroObjectLink.deleteMany({ where: { localId: f.paymentId, role: "CARD_REFUND_REVERSAL_PAYMENT" } });
      await f.prisma.xeroSyncOperation.update({ where: { id: rowId }, data: { status: "FAILED" } });
      if (!paying) await voided(FIRST);
      let replaced: unknown;
      const officerAnswers = async () => {
        if (paying) await voided(FIRST);
        expect(await answer(rowId, madeInXero(SECOND))).toMatchObject(TAKEN);
        replaced = await rowOf(rowId);
      };
      const reread = await import("@/lib/xero-reversal-invoice-reread");
      const look = reread.reversalVoidedBeforeReceipt;
      vi.spyOn(reread, "reversalVoidedBeforeReceipt").mockImplementationOnce(async (...args) => {
        const isVoided = await look(...args);
        await officerAnswers();
        return isVoided;
      });
      const lateTrace = vi.spyOn(await import("@/lib/xero-late-partial-trace"), "afterLostClaimPartial");
      receipts.mockReset().mockRejectedValue(new Error("Xero: the invoice is voided"));

      expect((await run(claim, THIRD)).invoiceId).toBe("stood-down");
      expect(receipts).toHaveBeenCalledTimes(paying ? 1 : 0);
      expect(replaced).toMatchObject({ status: "FAILED", xeroObjectId: SECOND, manuallyResolvedReason: REASON });
      expect(await rowOf(rowId)).toEqual(replaced);
      // Nobody is told to finish the first invoice's receipt.
      expect(lateTrace).not.toHaveBeenCalled();
      expect(await standsAt()).toEqual({ xero: 80, app: 80 });
    });

    it("MUTATION: a run that stalls once its receipt landed keeps the row as the officer's replacement left it, and alerts nobody", async () => {
      const { rowId, claim } = await madeByTheApp();
      await f.prisma.xeroObjectLink.deleteMany({ where: { localId: f.paymentId, role: "CARD_REFUND_REVERSAL_PAYMENT" } });
      await f.prisma.xeroSyncOperation.update({ where: { id: rowId }, data: { status: "FAILED" } });
      let replaced: unknown;
      receipts.mockReset().mockImplementation(async () => {
        await voided(FIRST);
        expect(await answer(rowId, madeInXero(SECOND))).toMatchObject(TAKEN);
        replaced = await rowOf(rowId);
        return `${P}-receipt`;
      });
      const alerts = vi.spyOn(await import("@/lib/admin-alert-once-replayable"), "sendReplayableAdminAlertOnceEver");

      expect((await run(claim, THIRD)).invoiceId).toBe("stood-down");
      expect(replaced).toMatchObject({ status: "FAILED", xeroObjectId: SECOND, manuallyResolvedReason: REASON });
      expect(await rowOf(rowId)).toEqual(replaced);
      expect(alerts).not.toHaveBeenCalled();
      expect(await standsAt()).toEqual({ xero: 80, app: 80 });
    });

    it("MUTATION: a run writing its outcome holds the row while it looks for a replacement: the officer's answer then loses, and the next one stands", async () => {
      const { rowId, claim } = await madeByTheApp();
      await f.prisma.xeroObjectLink.deleteMany({ where: { localId: f.paymentId, role: "CARD_REFUND_REVERSAL_PAYMENT" } });
      await f.prisma.xeroSyncOperation.update({ where: { id: rowId }, data: { status: "FAILED" } });
      let pressed!: ReturnType<typeof answer>;
      receipts.mockReset().mockImplementation(async () => {
        await voided(FIRST);
        // From here the run's one look left is the one its own write makes.
        const outbox = await import("@/lib/xero-card-refund-reversal-outbox");
        const look = outbox.reversalRecordedByHand;
        vi.spyOn(outbox, "reversalRecordedByHand").mockImplementationOnce(async (tx, close) => {
          const replaced = await look(tx, close);
          pressed = answer(rowId, madeInXero(SECOND));
          // Held out by the row's lock, or, without it, already recorded.
          await Promise.race([pressed, untilBlockedBy(f.prisma, [await backendPid(tx as never)])]);
          return replaced;
        });
        return `${P}-receipt`;
      });

      expect((await run(claim, THIRD)).invoiceId).toBe(FIRST);
      expect(await pressed).toMatchObject({ status: 409, text: expect.stringContaining("changed while it was being resolved") });
      expect(await onRecord()).toEqual([{ xeroObjectId: FIRST, active: false, status: "VOIDED" }]);
      expect(await answer(rowId, { reversalInvoiceNumber: f.invoiceMadeInXero({ id: SECOND, cents: 3_000 }) })).toMatchObject(TAKEN);
      expect(await rowOf(rowId)).toMatchObject({ status: "SUCCEEDED", xeroObjectId: FIRST, manuallyResolvedAt: null });
      expect(await standsAt()).toEqual({ xero: 80, app: 80 });
    });

    it("MUTATION: a stalled run that read the first invoice as voided leaves a finished row its status and its invoice", async () => {
      const { rowId } = await madeByTheApp();
      await voided(FIRST);
      const finished = await rowOf(rowId);
      // An earlier attempt of the same row, reset before the one that finished it.
      expect((await run({ id: rowId, startedAt: new Date(FROZEN_AT.getTime() - 60_000) }, THIRD)).invoiceId).toBe("stood-down");
      expect(await rowOf(rowId)).toEqual(finished);
      expect(await promptOf(rowId)).toMatchObject({ replaceReversalInvoiceAmountCents: 3_000 });
      // Nothing reverses the $30 note until its replacement is recorded.
      expect(await standsAt()).toEqual({ xero: 110, app: 110 });
    });

    it("MUTATION: an officer who resolves the row with no number, its invoice live, is told when the run's receipt then fails", async () => {
      const { rowId, claim } = await madeByTheApp();
      await f.prisma.xeroObjectLink.deleteMany({ where: { localId: f.paymentId, role: "CARD_REFUND_REVERSAL_PAYMENT" } });
      await f.prisma.xeroSyncOperation.update({ where: { id: rowId }, data: { status: "FAILED" } });
      let resolved: unknown;
      receipts.mockReset().mockImplementation(async () => {
        expect(await answer(rowId, {})).toMatchObject({ status: 200 });
        resolved = await rowOf(rowId);
        throw new Error("Xero timed out");
      });
      const lateTrace = vi.spyOn(await import("@/lib/xero-late-partial-trace"), "afterLostClaimPartial").mockResolvedValue();

      expect((await run(claim, THIRD)).invoiceId).toBe("stood-down");
      expect(await rowOf(rowId)).toEqual(resolved);
      expect(lateTrace).toHaveBeenCalledWith(claim, expect.objectContaining({ status: "PARTIAL", xeroObjectId: FIRST }), false, false);
      expect(await standsAt()).toEqual({ xero: 80, app: 80 });
    });
  });

  describe("a part-finished reversal: made, and its Stripe receipt refused", () => {
    async function partFinished(): Promise<string> {
      const rowId = await failedThirty();
      const { closeTaskId } = (await rowOf(rowId)).requestPayload as { closeTaskId: string };
      const { cardRefundReversalInvoiceLink } = await import("@/lib/xero-card-refund-reversal-outbox");
      const { upsertXeroObjectLink } = await import("@/lib/xero-sync");
      const { reversalInvoiceNumber } = madeInXero(FIRST);
      await upsertXeroObjectLink(cardRefundReversalInvoiceLink({ paymentId: f.paymentId, closeTaskId, amountCents: 3_000, bookingId: f.bookingId }, { invoiceId: FIRST, invoiceNumber: reversalInvoiceNumber, documentDate: "2026-07-01" }));
      await f.prisma.xeroSyncOperation.update({ where: { id: rowId }, data: { status: "PARTIAL", xeroObjectType: "INVOICE", xeroObjectId: FIRST, xeroObjectNumber: reversalInvoiceNumber } });
      await voided(FIRST);
      return rowId;
    }

    it("MUTATION: its replacement resolves the row, so Retry cannot put a receipt on it: $80 in each", async () => {
      const rowId = await partFinished();
      expect(await answer(rowId, madeInXero(SECOND))).toMatchObject(TAKEN);
      expect(await standsAt()).toEqual({ xero: 80, app: 80 });
      expect(await rowOf(rowId)).toMatchObject({ status: "PARTIAL", xeroObjectId: FIRST, manuallyResolvedReason: REASON, manuallyResolvedById: OFFICER_ID });
      const { retryXeroSyncOperation } = await import("@/lib/xero-operation-retry");
      await expect(retryXeroSyncOperation(rowId, CLUB_FORMAT_TEST)).rejects.toThrow();
    });

    it("the plain resolve still closes it with nothing in its place, and the replacement can be recorded later", async () => {
      const email = await import("@/lib/email");
      vi.spyOn(email, "sendAdminXeroSyncErrorAlert").mockResolvedValue({ deliveryAllowed: true, recipients: 1, sent: 1, queuedForRetry: 0, notDelivered: 0 } as never);
      const rowId = await partFinished();
      expect(await answer(rowId, {})).toMatchObject({ status: 200 });
      expect(await rowOf(rowId)).toMatchObject({ manuallyResolvedAt: expect.any(Date) });
      expect(await standsAt()).toEqual({ xero: 110, app: 110 });
      expect(await answer(rowId, madeInXero(SECOND))).toMatchObject(TAKEN);
      expect(await standsAt()).toEqual({ xero: 80, app: 80 });
    });
  });

  describe("what it never does", () => {
    it("MUTATION: two officers record two different replacements at once: one is taken, one is refused, and one counts", async () => {
      const rowId = await failedThirty();
      await answer(rowId, madeInXero(FIRST));
      await voided(FIRST);
      const said = [madeInXero(SECOND), madeInXero(THIRD)];
      const results = await f.withFakeXero(() => Promise.all(said.map((one) => answer(rowId, one))));
      expect(results.map(({ status }) => status).sort()).toEqual([200, 409]);
      const live = (await onRecord()).filter(({ status }) => status === null);
      expect(live).toHaveLength(1);
      expect((await standsAt()).app).toBe(80);
      // The officer whose number was refused voids theirs, as they are told it was not recorded.
      voidInXero(live[0]!.xeroObjectId === SECOND ? THIRD : SECOND);
      expect(await standsAt()).toEqual({ xero: 80, app: 80 });
    });

    it("MUTATION: a live reversal linked after the route's read, with the row unchanged, is seen again under the locks", async () => {
      const rowId = await failedThirty();
      await answer(rowId, madeInXero(FIRST));
      await voided(FIRST);
      const { claimResolveSayingReversal, readReversalToResolve } = await import("@/lib/xero-resolve-reversal-invoice");
      const operation = await rowOf(rowId);
      const reversal = readReversalToResolve(operation)!;
      await f.prisma.xeroObjectLink.create({
        data: { localModel: "Payment", localId: f.paymentId, xeroObjectType: "INVOICE", xeroObjectId: THIRD, role: ROLE, active: true, metadata: { closeTaskId: reversal.closeTaskId, amountCents: 3_000 } },
      });
      const claim = (invoice: { invoiceId: string; invoiceNumber: string; amountCents: number; documentDate: string } | null) =>
        claimResolveSayingReversal({ operation, reversal, invoice, named: null, readAt: new Date(), reason: REASON, resolvedById: OFFICER_ID });
      const second = { invoiceId: SECOND, invoiceNumber: `INV-${SECOND}`, amountCents: 3_000, documentDate: "2026-07-01" };
      await expect(claim(second)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("already on record") });
      // Voided as well, a number would be taken but "none was made" still is not.
      await f.prisma.xeroObjectLink.updateMany({ where: { localId: f.paymentId, xeroObjectId: THIRD }, data: { metadata: { closeTaskId: reversal.closeTaskId, amountCents: 3_000, status: "DELETED" } } });
      const { REPLACE_REVERSAL_NONE_REFUSED_MESSAGE } = await import("@/lib/xero-resolve-reversal-copy");
      await expect(claim(null)).rejects.toMatchObject({ status: 409, message: REPLACE_REVERSAL_NONE_REFUSED_MESSAGE });
      expect(await rowOf(rowId)).toEqual(operation);
    });

    it("MUTATION: before the app has heard of the void, a replacement is refused; a link turned off with no status on it is not a void", async () => {
      const rowId = await failedThirty();
      await answer(rowId, madeInXero(FIRST));
      voidInXero(FIRST);
      const second = madeInXero(SECOND);
      expect(await answer(rowId, second)).toMatchObject({ status: 409, text: expect.stringContaining("Inbound Events") });
      await f.prisma.xeroObjectLink.updateMany({ where: { localId: f.paymentId, role: ROLE }, data: { active: false } });
      expect(await promptOf(rowId)).toMatchObject({ replaceReversalInvoiceAmountCents: null });
      expect(await answer(rowId, second)).toMatchObject({ status: 409 });
      await f.prisma.xeroObjectLink.updateMany({ where: { localId: f.paymentId, role: ROLE }, data: { active: true } });
      await appHearsOf(FIRST);
      expect(await answer(rowId, second)).toMatchObject(TAKEN);
      expect(await standsAt()).toEqual({ xero: 80, app: 80 });
    });

    it("MUTATION: a read of the first invoice that lands after the replacement never takes the reversal off twice: $80 in each", async () => {
      const rowId = await failedThirty();
      await answer(rowId, madeInXero(FIRST));
      // Begun while the first invoice was live, this read of it writes last, and turns its link back on.
      const { upsertXeroObjectLink } = await import("@/lib/xero-sync");
      const lateRead = { localModel: "Payment", localId: f.paymentId, xeroObjectType: "INVOICE", xeroObjectId: FIRST, xeroObjectNumber: `INV-${FIRST}`, role: ROLE, active: true, metadata: {}, mergeMetadata: true as const };
      await voided(FIRST);
      await upsertXeroObjectLink(lateRead);
      expect(await onRecord()).toEqual([{ xeroObjectId: FIRST, active: true, status: "VOIDED" }]);
      expect(await promptOf(rowId)).toMatchObject({ replaceReversalInvoiceAmountCents: 3_000 });

      expect(await answer(rowId, madeInXero(SECOND))).toMatchObject(TAKEN);
      await upsertXeroObjectLink(lateRead);
      await appHearsOf(FIRST);
      expect(await standsAt()).toEqual({ xero: 80, app: 80 });
      await upsertXeroObjectLink(lateRead);
      expect(await standsAt()).toEqual({ xero: 80, app: 80 });
      expect(await promptOf(rowId)).toMatchObject({ replaceReversalInvoiceAmountCents: null });
    });
  });
});
