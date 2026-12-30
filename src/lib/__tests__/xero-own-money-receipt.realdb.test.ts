/**
 * Real-PostgreSQL proof for #5527 (owner decisions F1 and F2): a credit of a
 * member's own money is recorded in Xero as ONE receive overpayment the app
 * creates, against the stateful Xero fake, whatever happens to the reply.
 *
 * - approve, run the worker twice: one receipt, one stamped lot, one completed
 *   operation, and the overpayment can never be converted;
 * - the reply lost after Xero applied the write, then Xero's idempotency key
 *   expired: the retry finds the receipt by its reference and adopts it;
 * - two receipts with the reference in Xero: left for finance, nothing linked
 *   or created, Xero allocation still waiting;
 * - the member already holds credit converted from another overpayment: a
 *   genuinely new receipt is still granted (#5641's blanket refusal lifted);
 * - two approvals of one request at once: one lot and one operation;
 * - the refresh finding the receipt before the stamp: the overpayment cannot be
 *   converted in the gap, and the stamp then adopts that row;
 * - the reconciliation read of a receipt spent in full (PAID in Xero), and its
 *   stop once Xero says the bank transaction is deleted.
 *
 * FROZEN-CLOCK LIMITS (today is 1 July 2026, and the app dates each receipt
 * today): the "not matched 30 days after its date" flag and the 90-day stop on
 * reconciliation reads cannot be reached here, since no day passes. Both are
 * pinned by unit tests with a given today and read time
 * (`xero-cash-credit-mismatches.test.ts`, `xero-cash-credits-read.test.ts`).
 * The snapshot's zeroing of a PAID receipt row is not asserted either: the
 * stamp and the refresh carry the same frozen instant.
 *
 *   RUN_CONCURRENCY_RACE_TESTS=1 \
 *   CONCURRENCY_RACE_DATABASE_URL=postgresql://user:pass@127.0.0.1:55442/concurrency_race_1881 \
 *   pnpm exec vitest run src/lib/__tests__/xero-own-money-receipt.realdb.test.ts
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { XeroClient } from "xero-node";
import { XeroFake } from "@/test/providers/xero-fake";
import { xeroTransport } from "@/test/providers/xero-transport";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { releaseMemberJournalsForTeardown } from "./support/booking-financial-history-teardown";
import { backendPid, untilBlockedBy } from "./support/race-lock-waits";
import type { SuiteEnvironmentRoleDeclaration } from "./helpers/environment-role";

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
const P = "race-5527";
const MEMBER = `${P}-member`;
const REQUESTER = `${P}-requester`;
const APPROVER = `${P}-approver`;
const SECOND_APPROVER = `${P}-approver-2`;
const PEOPLE = [MEMBER, REQUESTER, APPROVER, SECOND_APPROVER];
const BANK_CODE = "091";
const CENTS = 12_500;
const LODGE = `${P}-lodge`;

let db: (typeof import("@/lib/prisma"))["prisma"];
let credit: typeof import("@/lib/member-credit");
let worker: typeof import("@/lib/xero-own-money-overpayment");
let payloads: typeof import("@/lib/own-money-overpayment-payload");
let claim: typeof import("@/lib/xero-operation-claim");
let cashCredits: typeof import("@/lib/xero-cash-credits");
let override: typeof import("@/lib/xero-test-client-override");
let resetRateLimits: () => void;
let role: SuiteEnvironmentRoleDeclaration | undefined;

(RUN ? describe : describe.skip)("#5527: a member's own money recorded as one Xero receipt - real PostgreSQL", { timeout: 60_000 }, () => {
  let fake: XeroFake;
  let session: ReturnType<typeof xeroTransport>;
  let contactId: string;
  let sequence = 0;

  async function clean() {
    await releaseMemberJournalsForTeardown(db, PEOPLE);
    const lots = (await db.memberCredit.findMany({ where: { memberId: { in: PEOPLE } }, select: { id: true } })).map((row) => row.id);
    await db.xeroObjectLink.deleteMany({ where: { localModel: "MemberCredit", localId: { in: lots } } });
    await db.xeroSyncOperation.deleteMany({ where: { localModel: "MemberCredit", localId: { in: lots } } });
    await db.memberCredit.updateMany({ where: { memberId: { in: PEOPLE } }, data: { xeroCashCreditId: null } });
    await db.adminCreditAdjustmentRequest.deleteMany({ where: { memberId: { in: PEOPLE } } });
    await db.xeroCashCredit.deleteMany({ where: { OR: [{ appReceiptMemberCreditId: { in: lots } }, { xeroDocumentId: { startsWith: P } }] } });
    await db.memberCredit.deleteMany({ where: { memberId: { in: PEOPLE } } });
    await db.booking.deleteMany({ where: { memberId: { in: PEOPLE } } });
    await db.lodge.deleteMany({ where: { id: LODGE } });
    await db.auditLog.deleteMany({ where: { OR: [{ memberId: { in: PEOPLE } }, { targetId: MEMBER }, { actorMemberId: { in: PEOPLE } }] } });
    await db.member.deleteMany({ where: { id: { in: PEOPLE } } });
    await db.xeroAccountMapping.deleteMany({ where: { key: "memberOwnMoneyReceiptAccount" } });
    await db.xeroSyncCursor.deleteMany({ where: { resourceType: "XERO_CASH_CREDITS" } });
  }

  async function seed() {
    await clean();
    await db.member.createMany({
      data: PEOPLE.map((id) => ({ id, email: `${id}@example.invalid`, passwordHash: "x", firstName: id, lastName: "Receipt", role: id === MEMBER ? "USER" : "ADMIN", ageTier: "ADULT" })),
    });
    contactId = fake.createContact(`${P}-contact-${++sequence}`, MEMBER).contactID;
    await db.member.update({ where: { id: MEMBER }, data: { xeroContactId: contactId } });
    await db.xeroAccountMapping.create({ data: { key: "memberOwnMoneyReceiptAccount", code: BANK_CODE } });
  }

  const ask = (approverKey = `${P}-key-${++sequence}`, cents = CENTS) =>
    credit.createAdminAdjustmentRequest(MEMBER, cents, "Paid the June invoice twice", REQUESTER, approverKey, { ownMoneyReceiptAccount: "MEMBER_RECEIPTS_BANK" });
  const approve = (requestId: string, approver = APPROVER) => credit.reviewAdminAdjustmentRequest(MEMBER, requestId, "APPROVE", approver);
  const receiptOperation = () => db.xeroSyncOperation.findFirstOrThrow({ where: { queueType: "OWN_MONEY_OVERPAYMENT", localModel: "MemberCredit" } });

  /** One outbox pass over the receipt, as the queue (or an officer's Retry of a failed one) runs it. */
  async function runWorker() {
    const operation = await receiptOperation();
    if (operation.status === "FAILED" || operation.status === "PARTIAL") await db.xeroSyncOperation.update({ where: { id: operation.id }, data: { status: "PENDING" } });
    const claimed = await claim.claimXeroSyncOperationToRunning(operation.id, { direction: "OUTBOUND" });
    if (!claimed) return;
    const payload = payloads.readOwnMoneyOverpaymentPayload(operation.requestPayload);
    if (!payload) throw new Error("the stored receipt request is unreadable");
    await worker.createOwnMoneyOverpayment({ syncOperation: claimed, payload }).catch(() => undefined);
  }

  /** Refresh the overpayment snapshot from the fake, as the nightly refresh does. */
  const refresh = () => cashCredits.refreshXeroCashCredits();

  beforeAll(async () => {
    assertSafeRaceDbUrl(DB_URL, "Own-money receipt");
    process.env.DATABASE_URL = DB_URL;
    ({ prisma: db } = await import("@/lib/prisma"));
    const { declareEnvironmentRoleForSuite } = await import("./helpers/environment-role");
    role = declareEnvironmentRoleForSuite("non-production");
    credit = await import("@/lib/member-credit");
    worker = await import("@/lib/xero-own-money-overpayment");
    payloads = await import("@/lib/own-money-overpayment-payload");
    claim = await import("@/lib/xero-operation-claim");
    cashCredits = await import("@/lib/xero-cash-credits");
    override = await import("@/lib/xero-test-client-override");
    ({ resetXeroRateLimitStateForTests: resetRateLimits } = await import("@/lib/xero-api-client"));
  }, 60_000);

  beforeEach(async () => {
    fake = new XeroFake(`${P}-`);
    session = xeroTransport(fake);
    override.setXeroClientForTests({ tenantId: session.tenantId, xero: session.xero as XeroClient });
    await seed();
  }, 60_000);

  afterEach(() => {
    override.resetXeroClientForTests();
    resetRateLimits();
  });

  afterAll(async () => {
    try {
      if (typeof db !== "undefined") await clean();
    } finally {
      role?.restore();
    }
  }, 60_000);

  it("approves into one lot, creates one receipt however often the worker runs, and never converts it", async () => {
    const { request } = await ask();
    const { credit: lot } = await approve(request.id);
    // Until the receipt is in Xero the lot is unstamped and its operation waits.
    expect((await db.memberCredit.findUniqueOrThrow({ where: { id: lot!.id } })).xeroCashCreditId).toBeNull();

    await runWorker();
    await runWorker();

    const xero = fake.snapshot();
    expect(xero.bankTransactions).toHaveLength(1);
    expect(xero.bankTransactions[0]).toMatchObject({
      contactID: contactId, bankAccountCode: BANK_CODE, totalCents: CENTS, reference: `App credit ${lot!.id}`, date: "2026-07-01",
    });
    const stamped = await db.memberCredit.findUniqueOrThrow({ where: { id: lot!.id }, include: { xeroCashCredit: true } });
    expect(stamped.xeroCashCredit).toMatchObject({
      kind: "OVERPAYMENT", xeroDocumentId: xero.bankTransactions[0]!.overpaymentID, xeroBankTransactionId: xero.bankTransactions[0]!.bankTransactionID,
      appReceiptMemberCreditId: lot!.id, totalCents: CENTS, xeroContactId: contactId,
    });
    expect((await receiptOperation()).status).toBe("SUCCEEDED");
    expect(await db.xeroCashCredit.count({ where: { appReceiptMemberCreditId: lot!.id } })).toBe(1);

    // A refresh keeps the receipt's identity, and the queue offers none of it to convert.
    await refresh();
    const row = (await cashCredits.listXeroCashCreditQueue(db)).rows.find((r) => r.id === stamped.xeroCashCreditId)!;
    expect(row).toMatchObject({ convertibleCents: 0, convertLimitedBy: "APP_RECEIPT" });
    expect((await db.xeroCashCredit.findUniqueOrThrow({ where: { id: stamped.xeroCashCreditId! } })).appReceiptMemberCreditId).toBe(lot!.id);
    // The refresh read the bank transaction: not reconciled yet; once the treasurer matches the bank line, it says so.
    expect((await db.xeroCashCredit.findUniqueOrThrow({ where: { id: stamped.xeroCashCreditId! } })).bankReconciled).toBe(false);
    fake.reconcileBankTransaction(xero.bankTransactions[0]!.bankTransactionID);
    await refresh();
    expect((await db.xeroCashCredit.findUniqueOrThrow({ where: { id: stamped.xeroCashCreditId! } })).bankReconciled).toBe(true);
  });

  it("keeps reading a receipt spent in full, which Xero lists PAID, until it is reconciled", async () => {
    const { request } = await ask();
    const { credit: lot } = await approve(request.id);
    await runWorker();
    const [transaction] = fake.snapshot().bankTransactions;
    // The member spends it all before any refresh: Xero's overpayment is PAID and leaves the open list.
    const invoice = fake.createInvoice(`${P}-invoice-${++sequence}`, contactId, CENTS);
    fake.allocateCashCredit(`${P}-allocation-${++sequence}`, transaction!.overpaymentID, invoice.invoiceID, CENTS);
    expect(fake.snapshot().cashCredits.find((row) => row.cashCreditID === transaction!.overpaymentID)?.status).toBe("PAID");
    const receiptRow = () => db.xeroCashCredit.findFirstOrThrow({ where: { appReceiptMemberCreditId: lot!.id } });

    await refresh();
    // Not matched to a bank line: the answer the unmatched-receipt flag needs. (The
    // snapshot's own zeroing of the row is not asserted: under the frozen clock the
    // stamp and the refresh carry the same instant, so the refresh leaves the row.)
    expect((await receiptRow()).bankReconciled).toBe(false);
    fake.reconcileBankTransaction(transaction!.bankTransactionID);
    await refresh();
    expect((await receiptRow()).bankReconciled).toBe(true);
  });

  it("stops reading a receipt once Xero says its bank transaction is deleted", async () => {
    const { request } = await ask();
    const { credit: lot } = await approve(request.id);
    await runWorker();
    const [transaction] = fake.snapshot().bankTransactions;
    fake.deleteBankTransaction(transaction!.bankTransactionID);
    await refresh();
    const row = await db.xeroCashCredit.findFirstOrThrow({ where: { appReceiptMemberCreditId: lot!.id } });
    expect(row.bankReconciled).toBeNull();
    expect(row.bankTransactionDeletedAt).not.toBeNull();
  });

  it("after a lost reply and an expired idempotency key, adopts the receipt Xero already has", async () => {
    const { request } = await ask();
    const { credit: lot } = await approve(request.id);
    session.failAfterApply("createBankTransactions", { statusCode: 400, body: { Message: "reply lost" } });
    await runWorker();
    expect((await receiptOperation()).status).toBe("FAILED");
    expect(fake.snapshot().bankTransactions).toHaveLength(1);

    fake.expireIdempotencyKeys();
    await runWorker();
    expect(fake.snapshot().bankTransactions).toHaveLength(1);
    expect((await receiptOperation()).status).toBe("SUCCEEDED");
    const stamped = await db.memberCredit.findUniqueOrThrow({ where: { id: lot!.id }, include: { xeroCashCredit: true } });
    expect(stamped.xeroCashCredit?.xeroBankTransactionId).toBe(fake.snapshot().bankTransactions[0]!.bankTransactionID);
  });

  it("leaves two receipts with its reference for finance, linking and creating nothing", async () => {
    const { request } = await ask();
    const { credit: lot } = await approve(request.id);
    const reference = `App credit ${lot!.id}`;
    fake.createReceiveOverpayment(`${P}-hand-1`, contactId, BANK_CODE, CENTS, "2026-07-01", reference);
    fake.createReceiveOverpayment(`${P}-hand-2`, contactId, BANK_CODE, CENTS, "2026-07-02", reference);

    await runWorker();
    const operation = await receiptOperation();
    expect(operation.status).toBe("PARTIAL");
    expect(operation.lastErrorMessage).toContain("cannot tell which");
    expect(fake.snapshot().bankTransactions).toHaveLength(2);
    expect((await db.memberCredit.findUniqueOrThrow({ where: { id: lot!.id } })).xeroCashCreditId).toBeNull();
    const { request: deduction } = await credit.createAdminAdjustmentRequest(MEMBER, -CENTS, "Remove", REQUESTER, `${P}-deduct`, null);
    await expect(approve(deduction.id)).rejects.toThrow("Xero receipt is still being recorded");
  });

  it("grants a new receipt to a member who already holds credit converted from another overpayment", async () => {
    // A converted lot from an earlier 40.00 overpayment, months before.
    const earlier = fake.createCashCredit(`${P}-earlier`, "OVERPAYMENT", contactId, 4_000, "2026-03-01");
    const document = await db.xeroCashCredit.create({ data: {
      kind: "OVERPAYMENT", xeroDocumentId: earlier.cashCreditID, xeroContactId: contactId, currencyCode: "NZD",
      documentDate: new Date("2026-03-01T00:00:00.000Z"), totalCents: 4_000, remainingCents: 4_000, syncedAt: new Date("2026-07-01T00:00:00.000Z"),
    } });
    await db.memberCredit.create({ data: { memberId: MEMBER, amountCents: 4_000, type: "ADMIN_ADJUSTMENT", description: "Converted", xeroCashCreditId: document.id } });

    const { request } = await ask();
    const { ownMoneyGrantDocumentNotice } = await import("@/lib/own-money-receipt");
    const { snapshot } = await ownMoneyGrantDocumentNotice(MEMBER);
    const { credit: lot } = await credit.reviewAdminAdjustmentRequest(MEMBER, request.id, "APPROVE", APPROVER, undefined, { confirmed: true, snapshot });
    await runWorker();
    expect((await db.memberCredit.findUniqueOrThrow({ where: { id: lot!.id }, include: { xeroCashCredit: true } })).xeroCashCredit?.appReceiptMemberCreditId).toBe(lot!.id);
    expect(await credit.getMemberCreditBalance(MEMBER, db as never)).toBe(4_000 + CENTS);
  });

  it("adopts the one receipt left once finance removes the extra one in Xero", async () => {
    const { request } = await ask();
    const { credit: lot } = await approve(request.id);
    const reference = `App credit ${lot!.id}`;
    const kept = fake.createReceiveOverpayment(`${P}-hand-a`, contactId, BANK_CODE, CENTS, "2026-07-01", reference);
    const extra = fake.createReceiveOverpayment(`${P}-hand-b`, contactId, BANK_CODE, CENTS, "2026-07-02", reference);
    await runWorker();
    expect((await receiptOperation()).lastErrorMessage).toContain("cannot tell which");

    fake.deleteBankTransaction(extra.bankTransactionID);
    await runWorker();
    expect((await receiptOperation()).status).toBe("SUCCEEDED");
    expect((await db.memberCredit.findUniqueOrThrow({ where: { id: lot!.id }, include: { xeroCashCredit: true } })).xeroCashCredit?.xeroBankTransactionId).toBe(kept.bankTransactionID);
  });

  it("stops for finance, creating nothing, while the only receipt with its reference has been removed", async () => {
    const { request } = await ask();
    const { credit: lot } = await approve(request.id);
    const removed = fake.createReceiveOverpayment(`${P}-hand-c`, contactId, BANK_CODE, CENTS, "2026-07-01", `App credit ${lot!.id}`);
    fake.deleteBankTransaction(removed.bankTransactionID);
    await runWorker();
    const operation = await receiptOperation();
    expect(operation.status).toBe("PARTIAL");
    expect(operation.lastErrorMessage).toContain("was removed in Xero");
    expect(fake.snapshot().bankTransactions).toHaveLength(1);
  });

  it.each(["record-again", "withdraw"] as const)("recovers a removed receipt once and audits %s", async (action) => {
    const { request } = await ask();
    const { credit: lot } = await approve(request.id);
    const receipt = fake.createReceiveOverpayment(`${P}-removed`, contactId, BANK_CODE, CENTS, "2026-07-01", payloads.ownMoneyOverpaymentReference(lot!.id));
    fake.deleteBankTransaction(receipt.bankTransactionID);
    await runWorker();
    const operation = await receiptOperation();
    const { recoverOwnMoneyReceipt } = await import("@/lib/own-money-receipt-recovery");
    const recover = () => recoverOwnMoneyReceipt({ operationId: operation.id, adminId: APPROVER, action, reason: "Checked bank statement" });
    await recover();
    await expect(recover()).rejects.toThrow(/Only failed or partial/);
    const finished = await receiptOperation();
    if (action === "withdraw") {
      expect(finished).toMatchObject({ status: "CANCELLED", replayable: false });
      const entries = await db.memberMoneyLine.findMany({ where: { account: "MEMBER_CREDIT", memberId: MEMBER, creditLotId: lot!.id },
        select: { side: true, amountCents: true, journal: { select: { reversesJournalId: true, id: true } } } });
      const grant = entries.find(entry => entry.side === "CREDIT");
      expect(grant?.amountCents).toBe(CENTS);
      expect(entries).toHaveLength(2);
      expect(entries.find(entry => entry.side === "DEBIT")).toMatchObject({ amountCents: CENTS, journal: { reversesJournalId: grant!.journal.id } });
      expect(await credit.getMemberCreditBalance(MEMBER, db)).toBe(0);
      expect(fake.snapshot().bankTransactions).toHaveLength(1);
    } else {
      expect(finished.status).toBe("SUCCEEDED");
      expect(finished.idempotencyKey).not.toBe(operation.idempotencyKey);
      expect(fake.snapshot().bankTransactions.map(item => item.reference)).toEqual([`App credit ${lot!.id}`, `App credit ${lot!.id} v2`]);
      expect(await credit.getMemberCreditBalance(MEMBER, db)).toBe(CENTS);
    }
    // #4517: the withdrawal's row is journaled by the grant's reversal, so the credit report has nothing waiting or differing.
    const { listUnjournaledCreditRows, readCreditBalanceCensus } = await import("@/lib/member-money");
    const census = await db.$transaction(async (tx) => readCreditBalanceCensus(tx, await listUnjournaledCreditRows(tx)));
    expect([...census.waiting, ...census.differences].filter((entry) => entry.memberId === MEMBER)).toEqual([]);
    expect(await db.auditLog.count({ where: { entityId: lot!.id, action: action === "withdraw" ? "member.credit.receipt.withdraw" : "member.credit.receipt.record_again" } })).toBe(1);
  });

  /** A $300 receipt grant whose receipt finance removed in Xero: the operation stops PARTIAL. */
  async function removedReceiptGrant() {
    const { request } = await ask(undefined, 30_000);
    const { credit: lot } = await approve(request.id);
    const receipt = fake.createReceiveOverpayment(`${P}-removed`, contactId, BANK_CODE, 30_000, "2026-07-01", payloads.ownMoneyOverpaymentReference(lot!.id));
    fake.deleteBankTransaction(receipt.bankTransactionID);
    await runWorker();
    return lot!;
  }

  /** A booking that spent `cents` of the member's credit, not yet allocated in Xero. */
  async function spendOnBooking(cents: number, status: "PAYMENT_PENDING" | "CANCELLED" = "PAYMENT_PENDING") {
    await db.lodge.upsert({ where: { id: LODGE }, create: { id: LODGE, name: "Race 5527 Lodge", slug: LODGE }, update: {} });
    const booking = await db.booking.create({ data: {
      memberId: MEMBER, lodgeId: LODGE, checkIn: new Date("2026-08-01T00:00:00.000Z"), checkOut: new Date("2026-08-02T00:00:00.000Z"),
      status, totalPriceCents: cents, finalPriceCents: cents,
    } });
    await db.memberCredit.create({ data: { memberId: MEMBER, amountCents: -cents, type: "BOOKING_APPLIED", appliedToBookingId: booking.id, description: "Booking spend pending Xero allocation" } });
    return booking;
  }

  it("refuses withdrawal after a booking spent part of the unallocated receipt, leaving the row as finance last saw it", async () => {
    await removedReceiptGrant();
    await spendOnBooking(12_000);
    const before = await receiptOperation();
    const { recoverOwnMoneyReceipt } = await import("@/lib/own-money-receipt-recovery");
    await expect(recoverOwnMoneyReceipt({ operationId: before.id, adminId: APPROVER, action: "withdraw", reason: "No money received" })).rejects.toThrow(/cancel or correct the booking/);
    expect(await credit.getMemberCreditBalance(MEMBER, db)).toBe(18_000);
    // Nothing was written, so the row keeps the status and message finance needs; no failure is recorded.
    const after = await receiptOperation();
    expect(after).toMatchObject({ status: before.status, lastErrorMessage: before.lastErrorMessage, lastErrorCode: before.lastErrorCode, startedAt: before.startedAt });
    expect(before.status).toBe("PARTIAL");
  });

  it("withdraws after a booking paid from the lot was cancelled and its credit restored, and never shows the officer's reason to the member", async () => {
    const lot = await removedReceiptGrant();
    // $120 spent from the $300 lot, then the booking cancelled with nothing captured: the credit came back.
    const booking = await spendOnBooking(12_000, "CANCELLED");
    await db.memberCredit.create({ data: { memberId: MEMBER, amountCents: 12_000, type: "CANCELLATION_REFUND", restoredFromBookingId: booking.id, description: "Booking cancelled" } });
    const { recoverOwnMoneyReceipt } = await import("@/lib/own-money-receipt-recovery");
    await recoverOwnMoneyReceipt({ operationId: (await receiptOperation()).id, adminId: APPROVER, action: "withdraw", reason: "Private note: bank says the payer reversed it" });
    expect(await credit.getMemberCreditBalance(MEMBER, db)).toBe(0);
    expect((await receiptOperation()).status).toBe("CANCELLED");
    const history = JSON.stringify(await credit.getMemberCreditHistory(MEMBER));
    expect(history).not.toContain("Private note");
    expect(history).toContain("Own-money credit withdrawn: the money did not arrive.");
    expect((await db.auditLog.findFirstOrThrow({ where: { entityId: lot.id, action: "member.credit.receipt.withdraw" } })).details).toContain("Private note");
    // The approvals list reads the request as withdrawn, and a decided request shows no live document notice.
    const listed = (await credit.getAdminAdjustmentRequests("ALL")).find((row) => row.memberId === MEMBER)!;
    expect(listed).toMatchObject({ status: "APPROVED", approvedCredit: null, receiptWithdrawn: true, ownMoneyDocumentNotice: null });
    // A later merge moves the request to the surviving member but never rewrites the audit row: still withdrawn.
    await db.adminCreditAdjustmentRequest.update({ where: { id: listed.id }, data: { memberId: SECOND_APPROVER } });
    const merged = (await credit.getAdminAdjustmentRequests("ALL")).find((row) => row.id === listed.id)!;
    expect(merged.receiptWithdrawn).toBe(true);
  });

  it("writes nothing when a merge moves the lot between the withdrawal's read and its claim", async () => {
    const lot = await removedReceiptGrant();
    const recovery = await import("@/lib/own-money-receipt-recovery");
    const xeroCheck = await import("@/lib/xero-own-money-overpayment");
    // A direct row update stands in for a merge landing while Xero is being checked, after the owner was read.
    // A real merge now takes both members' credit-ledger keys before it moves a row (#4517, M5c), so it cannot
    // land after the re-read under the key; the re-read refuses here, and the lot's guarded claim stays a second fence.
    const spy = vi.spyOn(xeroCheck, "assertNoLiveOwnMoneyReceipts").mockImplementationOnce(async () => {
      await db.memberCredit.update({ where: { id: lot.id }, data: { memberId: SECOND_APPROVER } });
    });
    try {
      await expect(recovery.recoverOwnMoneyReceipt({ operationId: (await receiptOperation()).id, adminId: APPROVER, action: "withdraw", reason: "No money received" })).rejects.toThrow(/changed while Xero was checked/);
    } finally {
      spy.mockRestore();
    }
    expect(await db.memberCredit.count({ where: { memberId: { in: PEOPLE }, amountCents: { lt: 0 } } })).toBe(0);
    expect((await db.memberCredit.findUniqueOrThrow({ where: { id: lot.id } })).outsideSpendConvergedAt).toBeNull();
    expect((await receiptOperation()).status).toBe("PARTIAL");
  });

  it("records the receipt on the new holder's contact when a merge moves the credit before anything is posted", async () => {
    const { request } = await ask();
    const { credit: lot } = await approve(request.id);
    const otherContact = fake.createContact(`${P}-merged-${++sequence}`, SECOND_APPROVER).contactID;
    await db.member.update({ where: { id: SECOND_APPROVER }, data: { xeroContactId: otherContact } });
    await db.memberCredit.update({ where: { id: lot!.id }, data: { memberId: SECOND_APPROVER } });

    await runWorker();
    expect((await receiptOperation()).status).toBe("SUCCEEDED");
    expect(fake.snapshot().bankTransactions).toEqual([expect.objectContaining({ contactID: otherContact })]);
  });

  it("refuses the same receipt asked for twice while the first waits", async () => {
    await ask();
    await expect(ask()).rejects.toThrow("already waiting for approval");
  });

  it("two approvals of one request at once write one lot and one operation", async () => {
    const { request } = await ask();
    const outcomes = await Promise.allSettled([approve(request.id, APPROVER), approve(request.id, SECOND_APPROVER)]);
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    expect(await db.memberCredit.count({ where: { memberId: MEMBER } })).toBe(1);
    expect(await db.xeroSyncOperation.count({ where: { queueType: "OWN_MONEY_OVERPAYMENT" } })).toBe(1);
  });

  it("a refresh that finds the receipt before the stamp cannot open it to conversion, and the stamp adopts that row", async () => {
    const { request } = await ask();
    const { credit: lot } = await approve(request.id);
    session.failAfterApply("createBankTransactions", { statusCode: 400, body: { Message: "reply lost" } });
    await runWorker();
    await refresh();
    const found = await db.xeroCashCredit.findUniqueOrThrow({ where: { xeroDocumentId: fake.snapshot().bankTransactions[0]!.overpaymentID } });
    expect(found.appReceiptMemberCreditId).toBeNull();
    const row = (await cashCredits.listXeroCashCreditQueue(db)).rows.find((r) => r.id === found.id)!;
    expect(row).toMatchObject({ convertibleCents: 0, convertLimitedBy: "RECEIPT_PENDING" });
    await expect(
      credit.createAdminAdjustmentRequest(MEMBER, CENTS, "Convert it", REQUESTER, `${P}-convert`, { xeroCashCreditId: found.id }),
    ).rejects.toThrow("still being recorded in Xero");

    await runWorker();
    const stamped = await db.memberCredit.findUniqueOrThrow({ where: { id: lot!.id } });
    expect(stamped.xeroCashCreditId).toBe(found.id);
    expect((await db.xeroCashCredit.findUniqueOrThrow({ where: { id: found.id } })).appReceiptMemberCreditId).toBe(lot!.id);
    expect(fake.snapshot().bankTransactions).toHaveLength(1);
  });

  /** A receipt Xero applied but whose reply was lost, found by the refresh, and a conversion of it asked for as if before. */
  async function receiptFoundBeforeStamp() {
    const { request } = await ask();
    const { credit: lot } = await approve(request.id);
    session.failAfterApply("createBankTransactions", { statusCode: 400, body: { Message: "reply lost" } });
    await runWorker();
    await refresh();
    const found = await db.xeroCashCredit.findUniqueOrThrow({ where: { xeroDocumentId: fake.snapshot().bankTransactions[0]!.overpaymentID } });
    const conversion = await db.adminCreditAdjustmentRequest.create({
      data: { memberId: MEMBER, amountCents: CENTS, description: "Convert it", idempotencyKey: `${P}-convert-${++sequence}`, requestedById: REQUESTER, xeroCashCreditId: found.id },
    });
    return { lotId: lot!.id, documentId: found.id, conversionId: conversion.id };
  }
  const backedLots = (documentId: string) => db.memberCredit.count({ where: { xeroCashCreditId: documentId, amountCents: { gt: 0 } } });

  it.each([0, 5_000])("holds a receipt grant against an older transfer with %i extra cents, not against its own receipt", async (extra) => {
    const older = fake.createCashCredit(`${P}-older`, "OVERPAYMENT", contactId, CENTS + extra, "2026-03-01");
    const { request } = await ask();
    const { credit: lot } = await approve(request.id);
    await runWorker();
    await refresh();
    const { rows } = await cashCredits.listXeroCashCreditQueue(db);
    const document = await db.xeroCashCredit.findUniqueOrThrow({ where: { xeroDocumentId: older.cashCreditID } });
    expect(rows.find((row) => row.id === document.id)).toMatchObject({ convertibleCents: extra, convertLimitedBy: "EARLIER_OWN_MONEY_GRANT" });
    await expect(credit.createAdminAdjustmentRequest(MEMBER, CENTS + extra, "Convert full transfer", REQUESTER, `${P}-older-convert`, { xeroCashCreditId: document.id })).rejects.toThrow();
    const stamped = await db.memberCredit.findUniqueOrThrow({ where: { id: lot!.id } });
    const receipt = rows.find((row) => row.id === stamped.xeroCashCreditId)!;
    expect(receipt.convertLimitedBy).toBe("APP_RECEIPT");
    expect(receipt.mismatches.map((finding) => finding.kind)).not.toContain("EARLIER_OWN_MONEY_GRANT");
  });

  it.each(["member", "document"])("the stamp waits behind the held %s key", async (key) => {
    const { documentId, lotId } = await receiptFoundBeforeStamp();
    const { lockXeroCashCreditDocument } = await import("@/lib/xero-cash-credit-conversion");
    let stamping: Promise<void> | undefined;
    try {
      await db.$transaction(async (tx) => {
        if (key === "member") await credit.lockMemberCreditLedger(MEMBER, tx);
        else await lockXeroCashCreditDocument(tx, documentId);
        stamping = runWorker();
        await untilBlockedBy(db, [await backendPid(tx)]);
        expect((await tx.memberCredit.findUniqueOrThrow({ where: { id: lotId } })).xeroCashCreditId).toBeNull();
      }, { timeout: 15_000 });
    } finally {
      await stamping;
    }
    expect((await receiptOperation()).status).toBe("SUCCEEDED");
  });

  it("refuses to stamp a document already backing another positive lot", async () => {
    const { documentId, lotId } = await receiptFoundBeforeStamp();
    await db.memberCredit.create({ data: { memberId: MEMBER, type: "ADMIN_ADJUSTMENT", amountCents: 1, description: "Previously converted", xeroCashCreditId: documentId } });
    await runWorker();
    expect(await receiptOperation()).toMatchObject({ status: "PARTIAL", lastErrorMessage: expect.stringContaining("already converted") });
    expect((await db.memberCredit.findUniqueOrThrow({ where: { id: lotId } })).xeroCashCreditId).toBeNull();
  });

  it("conversion first, then the stamp: the conversion is refused and the stamp lands", async () => {
    const { lotId, documentId, conversionId } = await receiptFoundBeforeStamp();
    await expect(approve(conversionId)).rejects.toThrow("still being recorded in Xero");
    await runWorker();
    expect(await backedLots(documentId)).toBe(1);
    expect((await db.memberCredit.findUniqueOrThrow({ where: { id: lotId } })).xeroCashCreditId).toBe(documentId);
  });

  it("the stamp first, then the conversion: the conversion is refused as the app's own receipt", async () => {
    const { documentId, conversionId } = await receiptFoundBeforeStamp();
    await runWorker();
    await expect(approve(conversionId)).rejects.toThrow("is the receipt the app recorded");
    expect(await backedLots(documentId)).toBe(1);
  });

  it("the stamp and the conversion queued together on the member's key: one backed lot and no deadlock", async () => {
    const { documentId, conversionId } = await receiptFoundBeforeStamp();
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let held!: () => void;
    const holding = new Promise<void>((resolve) => { held = resolve; });
    const holder = db.$transaction(async (tx) => {
      await credit.lockMemberCreditLedger(MEMBER, tx);
      held();
      await released;
    }, { timeout: 30_000 });
    await holding;
    const runs = [runWorker(), approve(conversionId)];
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    release();
    await holder;
    const [stamp, conversion] = await Promise.allSettled(runs);
    expect(stamp!.status).toBe("fulfilled");
    expect(conversion!.status).toBe("rejected");
    expect(await backedLots(documentId)).toBe(1);
    expect((await receiptOperation()).status).toBe("SUCCEEDED");
  });

  it("a lot moved to a member on another contact before the stamp stops for finance and never moves the receipt", async () => {
    const { request } = await ask();
    const { credit: lot } = await approve(request.id);
    session.failAfterApply("createBankTransactions", { statusCode: 400, body: { Message: "reply lost" } });
    await runWorker();
    // As a merge leaves it: the lot now belongs to another member, on a contact of their own.
    await db.member.update({ where: { id: SECOND_APPROVER }, data: { xeroContactId: fake.createContact(`${P}-merged-${++sequence}`, SECOND_APPROVER).contactID } });
    await db.memberCredit.update({ where: { id: lot!.id }, data: { memberId: SECOND_APPROVER } });

    await runWorker();
    const operation = await receiptOperation();
    expect(operation.status).toBe("PARTIAL");
    expect(operation.lastErrorMessage).toContain("another Xero contact");
    expect(fake.snapshot().bankTransactions).toHaveLength(1);
    expect((await db.memberCredit.findUniqueOrThrow({ where: { id: lot!.id } })).xeroCashCreditId).toBeNull();
  });
  it("links recorded without the overpayment's row are checked in Xero again, so a merge since never moves the receipt", async () => {
    const { request } = await ask();
    const { credit: lot } = await approve(request.id);
    await runWorker();
    // As a run that recorded the links and then failed before the row leaves it.
    await db.memberCredit.update({ where: { id: lot!.id }, data: { xeroCashCreditId: null } });
    await db.xeroCashCredit.deleteMany({ where: { appReceiptMemberCreditId: lot!.id } });
    await db.xeroSyncOperation.update({ where: { id: (await receiptOperation()).id }, data: { status: "FAILED" } });
    const otherContact = fake.createContact(`${P}-merged-${++sequence}`, SECOND_APPROVER).contactID;
    await db.member.update({ where: { id: SECOND_APPROVER }, data: { xeroContactId: otherContact } });
    await db.memberCredit.update({ where: { id: lot!.id }, data: { memberId: SECOND_APPROVER } });

    await runWorker();
    const operation = await receiptOperation();
    expect(operation.status).toBe("PARTIAL");
    expect(operation.lastErrorMessage).toContain("another Xero contact");
    expect(await db.xeroCashCredit.count({ where: { xeroContactId: otherContact } })).toBe(0);
    expect((await db.memberCredit.findUniqueOrThrow({ where: { id: lot!.id } })).xeroCashCreditId).toBeNull();
  });
  it("links recorded for a receipt Xero cannot find by its reference stop for finance and never create a second one", async () => {
    const { request } = await ask();
    const { credit: lot } = await approve(request.id);
    // As a run that recorded the links and then failed before the row, with Xero not finding the receipt now.
    for (const [role, xeroObjectType, xeroObjectId] of [
      [payloads.OWN_MONEY_RECEIPT_BANK_TRANSACTION_ROLE, "BANK_TRANSACTION", `${P}-lost-bank-transaction`],
      [payloads.OWN_MONEY_RECEIPT_OVERPAYMENT_ROLE, "OVERPAYMENT", `${P}-lost-overpayment`],
    ] as const) {
      await db.xeroObjectLink.create({ data: { localModel: "MemberCredit", localId: lot!.id, xeroObjectType, xeroObjectId, role, active: true } });
    }

    await runWorker();
    const operation = await receiptOperation();
    expect(operation.status).toBe("PARTIAL");
    expect(operation.lastErrorMessage).toContain("Xero cannot find the recorded receipt");
    await runWorker();
    expect((await receiptOperation()).status).toBe("PARTIAL");
    expect(fake.snapshot().bankTransactions).toHaveLength(0);
    expect((await db.memberCredit.findUniqueOrThrow({ where: { id: lot!.id } })).xeroCashCreditId).toBeNull();
  });
});
