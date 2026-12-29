/**
 * #5204 (`INV-PAY-173`, the named acceptance item of 22 Nov 2026) and #5527
 * (owner decision F1): a "Member's own money" grant and a conversion of a Xero
 * overpayment for the same money never both become the member's credit,
 * against real PostgreSQL and the stateful Xero fake.
 *
 * Grants approved before #5527 (credit notes) stay protected:
 * - legacy grant, then convert: the conversion is held back, and the queue flags it;
 * - a legacy request still pending: the conversion is held back, and the
 *   request itself can no longer be approved, only rejected and asked again;
 * - the overpayment moved to another contact in Xero since the last refresh
 *   (ALP-1278): the conversion is refused until the list is refreshed, and the
 *   grant holds it back then.
 *
 * Since #5527 an own-money credit is a receipt the app creates in Xero.
 * Open or converted documents require the approver's recorded confirmation
 * that the grant is different money. A conversion changing that snapshot
 * after page load refuses approval, re-reading under the member key.
 * - convert, then a confirmed receipt for new money: granted, for the converting member,
 *   after a merge moves the lot (whose document is then listed though it is on
 *   another contact), and for a member the contact is re-linked to; a confirmed
 *   grant is never flagged on that document as a duplicate to deduct;
 * - a receipt approved, then a conversion on the contact: refused until the
 *   receipt is recorded, so the two cannot be the same document in the app.
 *
 * Ordinary Vitest runs skip the whole file. It needs the guarded, disposable
 * loopback PostgreSQL the race harness uses, and owns its `race-5204-grant-`
 * fixtures. Document dates precede the frozen 1 July 2026 clock; the November
 * and December dates in the review example are future dates under that clock.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { XeroClient } from "xero-node";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import type { SuiteEnvironmentRoleDeclaration } from "./helpers/environment-role";
import { XeroFake } from "@/test/providers/xero-fake";
import { xeroTransport } from "@/test/providers/xero-transport";

vi.mock("@/lib/xero-api-usage", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-api-usage")),
  recordXeroApiUsage: async () => undefined,
}));

// #5527: an approved receipt credit kicks the outbox after commit, which would record its receipt in the
// background and race this suite's clean-up. These cases test approval only; the worker is
// `xero-own-money-receipt.realdb.test.ts`'s.
vi.mock("@/lib/xero-operation-outbox", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-operation-outbox")),
  kickQueuedXeroOutboxOperationsIfConnected: async () => undefined,
}));

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const P = "race-5204-grant";
const MEMBER_ID = `${P}-member`;
const LOSER_ID = `${P}-loser`;
const REQUESTER_ID = `${P}-requester`;
const APPROVER_ID = `${P}-approver`;
const CONVERSION_ID = `${P}-conversion`;
const GRANT_ID = `${P}-grant`;
const CASH_ROW_ID = `${P}-document`;
const CENTS = 30_000;

let db: (typeof import("@/lib/prisma"))["prisma"];
let override: typeof import("@/lib/xero-test-client-override");
let credit: typeof import("@/lib/member-credit");
let queue: typeof import("@/lib/xero-cash-credits");
let merge: typeof import("@/lib/member-merge");
let receipts: typeof import("@/lib/own-money-receipt");
let role: SuiteEnvironmentRoleDeclaration | undefined;

(RUN ? describe : describe.skip)("an own-money grant and a conversion of the same money - real PostgreSQL (#5204)", { timeout: 60_000 }, () => {
  let fake: XeroFake;

  async function clean() {
    const owners = [MEMBER_ID, LOSER_ID];
    const ids = (await db.memberCredit.findMany({ where: { memberId: { in: owners } }, select: { id: true } })).map((row) => row.id);
    await db.xeroSyncOperation.deleteMany({ where: { localModel: "MemberCredit", localId: { in: ids } } });
    await db.xeroObjectLink.deleteMany({ where: { localModel: "MemberCredit", localId: { in: ids } } });
    // A receipt row names its lot (#5527): unlink the lots, then drop the rows, then the lots.
    await db.memberCredit.updateMany({ where: { memberId: { in: owners } }, data: { xeroCashCreditId: null } });
    await db.xeroCashCredit.deleteMany({ where: { appReceiptMemberCreditId: { in: ids } } });
    await db.memberCredit.deleteMany({ where: { memberId: { in: owners } } });
    await db.adminCreditAdjustmentRequest.deleteMany({ where: { memberId: { in: owners } } });
    const people = [...owners, REQUESTER_ID, APPROVER_ID];
    await db.auditLog.deleteMany({ where: { OR: [{ targetId: { in: owners } }, { memberId: { in: people } }, { actorMemberId: { in: people } }] } });
    await db.xeroCashCredit.deleteMany({ where: { id: CASH_ROW_ID } });
    // A refresh writes nothing once a later one has: each test starts with none.
    await db.xeroSyncCursor.deleteMany({ where: { resourceType: "XERO_CASH_CREDITS" } });
    await db.xeroAccountMapping.deleteMany({ where: { key: "memberOwnMoneyReceiptAccount" } });
    await db.xeroAccountMapping.create({ data: { key: "memberOwnMoneyReceiptAccount", code: "091" } });
  }

  /** A 300.00 transfer Xero holds as an open overpayment (dated 1 Jun unless given), on the holder's linked contact. */
  async function seedOverpayment(holderId = MEMBER_ID, date = "2026-06-01", amountCents = CENTS) {
    const session = xeroTransport(fake);
    override.setXeroClientForTests({ tenantId: session.tenantId, xero: session.xero as XeroClient });
    const contactId = fake.createContact(`${P}-contact`, holderId).contactID;
    await db.member.update({ where: { id: holderId }, data: { xeroContactId: contactId } });
    const overpaymentId = fake.createCashCredit(`${P}-overpayment`, "OVERPAYMENT", contactId, amountCents, date).cashCreditID;
    await db.xeroCashCredit.create({
      data: {
        id: CASH_ROW_ID, kind: "OVERPAYMENT", xeroDocumentId: overpaymentId, xeroContactId: contactId, currencyCode: "NZD",
        documentDate: new Date(`${date}T00:00:00.000Z`), totalCents: amountCents, remainingCents: amountCents, syncedAt: new Date("2026-07-01T00:00:00.000Z"),
      },
    });
    return overpaymentId;
  }

  const pending = (
    id: string,
    source: { grantAccount: "MEMBER_OWN_MONEY" } | { xeroCashCreditId: string },
    extra: { memberId?: string; createdAt?: Date } = {},
  ) =>
    db.adminCreditAdjustmentRequest.create({
      data: { id, memberId: MEMBER_ID, amountCents: CENTS, description: "The 300.00 transfer of 1 June", idempotencyKey: `${id}-key`, requestedById: REQUESTER_ID, ...source, ...extra },
    });
  /** Ask for 300.00 of the member's own money, received at the bank, as a receipt credit (#5527). */
  const askReceipt = (key: string, memberId = MEMBER_ID) =>
    credit.createAdminAdjustmentRequest(memberId, CENTS, "A second 300.00 transfer", REQUESTER_ID, `${P}-${key}`, { ownMoneyReceiptAccount: "MEMBER_RECEIPTS_BANK" });
  const approve = async (requestId: string) => {
    const notice = await receipts.ownMoneyGrantDocumentNotice(MEMBER_ID, db);
    return credit.reviewAdminAdjustmentRequest(MEMBER_ID, requestId, "APPROVE", APPROVER_ID, undefined, { confirmed: true, snapshot: notice.snapshot });
  };
  const balance = () => credit.getMemberCreditBalance(MEMBER_ID, db as never);
  const flags = async () => (await queue.listXeroCashCreditQueue(db)).rows.find((row) => row.id === CASH_ROW_ID)!;

  beforeAll(async () => {
    assertSafeRaceDbUrl(DB_URL, "Xero cash-credit own-money grant");
    process.env.DATABASE_URL = DB_URL;
    const { declareEnvironmentRoleForSuite } = await import("./helpers/environment-role");
    role = declareEnvironmentRoleForSuite("non-production");
    ({ prisma: db } = await import("@/lib/prisma"));
    override = await import("@/lib/xero-test-client-override");
    credit = await import("@/lib/member-credit");
    queue = await import("@/lib/xero-cash-credits");
    merge = await import("@/lib/member-merge");
    receipts = await import("@/lib/own-money-receipt");
    await clean();
    await db.member.deleteMany({ where: { id: { in: [MEMBER_ID, LOSER_ID, REQUESTER_ID, APPROVER_ID] } } });
    for (const id of [MEMBER_ID, REQUESTER_ID, APPROVER_ID]) {
      await db.member.create({ data: { id, email: `${id}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Grant", lastName: "Race", ageTier: "ADULT" } });
    }
    // The approver also merges members, which needs a Full Admin (`actorIsFullAdmin`, #3603).
    await db.member.update({ where: { id: APPROVER_ID }, data: { role: "ADMIN", canLogin: true, active: true } });
    await db.memberAccessRole.create({ data: { memberId: APPROVER_ID, role: "ADMIN" } });
  }, 60_000);

  beforeEach(async () => {
    await clean();
    await db.member.update({ where: { id: MEMBER_ID }, data: { xeroContactId: null } });
    await db.member.deleteMany({ where: { id: LOSER_ID } });
    fake = new XeroFake(`${P}-`);
  }, 60_000);

  afterAll(async () => {
    try {
      if (!db) return;
      await clean();
      await db.member.deleteMany({ where: { id: { in: [MEMBER_ID, LOSER_ID, REQUESTER_ID, APPROVER_ID] } } });
    } finally {
      override?.resetXeroClientForTests();
      role?.restore();
    }
  }, 60_000);

  /** A "Member's own money" grant approved before #5527, as it stands: a credit-note grant. */
  const legacyApprovedGrant = () =>
    db.adminCreditAdjustmentRequest.create({
      data: { id: GRANT_ID, memberId: MEMBER_ID, amountCents: CENTS, description: "Legacy grant", idempotencyKey: `${GRANT_ID}-key`, requestedById: REQUESTER_ID, grantAccount: "MEMBER_OWN_MONEY", status: "APPROVED", reviewedById: APPROVER_ID, reviewedAt: new Date("2026-06-20T00:00:00.000Z") },
    });

  it("legacy grant, then convert: the conversion is held back and the queue flags the overpayment", async () => {
    await seedOverpayment();
    await legacyApprovedGrant();
    await pending(CONVERSION_ID, { xeroCashCreditId: CASH_ROW_ID });

    await expect(approve(CONVERSION_ID)).rejects.toThrow(/None of this overpayment can be converted/);

    expect(await flags()).toMatchObject({ convertibleCents: 0, convertLimitedBy: "EARLIER_OWN_MONEY_GRANT", mismatches: [expect.objectContaining({ kind: "EARLIER_OWN_MONEY_GRANT", cents: CENTS })] });
  });

  it("convert, then a legacy grant that got through anyway: the queue flags the converted overpayment", async () => {
    await seedOverpayment();
    await pending(CONVERSION_ID, { xeroCashCreditId: CASH_ROW_ID });
    await approve(CONVERSION_ID);
    await legacyApprovedGrant();

    expect((await flags()).mismatches).toEqual([expect.objectContaining({ kind: "EARLIER_OWN_MONEY_GRANT", cents: CENTS })]);
  });

  /**
   * ALP-1278: the member's conversion waits while their contact is merged into another in Xero, which takes the
   * overpayment with it, and they are re-linked to that contact. No refresh has run, so the saved row names the old one.
   */
  async function contactMergedInXero(date?: string) {
    const overpaymentId = await seedOverpayment(MEMBER_ID, date);
    await pending(CONVERSION_ID, { xeroCashCreditId: CASH_ROW_ID });
    const mergedInto = fake.createContact(`${P}-merged-into`, MEMBER_ID).contactID;
    fake.moveCashCredit(overpaymentId, mergedInto);
    await db.member.update({ where: { id: MEMBER_ID }, data: { xeroContactId: mergedInto } });
    return mergedInto;
  }
  const refresh = () => queue.refreshXeroCashCredits({ now: () => new Date("2026-07-01T01:00:00.000Z") });
  const written = async () => ({
    request: await db.adminCreditAdjustmentRequest.findUniqueOrThrow({ where: { id: CONVERSION_ID } }),
    document: await db.xeroCashCredit.findUniqueOrThrow({ where: { id: CASH_ROW_ID } }),
    credits: await db.memberCredit.count({ where: { memberId: MEMBER_ID } }),
    audited: await db.auditLog.count({ where: { OR: [{ targetId: MEMBER_ID }, { memberId: MEMBER_ID }] } }),
  });

  it("legacy grant, then the overpayment moves to another contact in Xero: refused until a refresh, then refused for the grant", async () => {
    await legacyApprovedGrant();
    const mergedInto = await contactMergedInXero();
    const before = await written();
    expect(before.request.status).toBe("PENDING");

    await expect(approve(CONVERSION_ID)).rejects.toThrow("This overpayment now belongs to another contact in Xero. Refresh the list from Xero, then check it again.");
    expect(await written()).toEqual(before);

    expect(await refresh()).toMatchObject({ current: true, written: 1 });
    expect((await written()).document.xeroContactId).toBe(mergedInto);
    await expect(approve(CONVERSION_ID)).rejects.toThrow(/None of this overpayment can be converted/);
    expect((await written()).request).toEqual(before.request);
    expect(await balance()).toBe(0);
    expect(await flags()).toMatchObject({ convertibleCents: 0, convertLimitedBy: "EARLIER_OWN_MONEY_GRANT" });
  });

  it("the overpayment moves to another contact in Xero and there is no grant: approved once the list is refreshed", async () => {
    await contactMergedInXero();
    await expect(approve(CONVERSION_ID)).rejects.toThrow(/Refresh the list from Xero, then check it again/);
    expect(await balance()).toBe(0);

    await refresh();
    await approve(CONVERSION_ID);
    expect(await balance()).toBe(CENTS);
  });

  it("a corrected date brings the legacy grant into scope: refresh first, then refuse for the grant", async () => {
    await seedOverpayment();
    await legacyApprovedGrant();
    await db.xeroCashCredit.update({ where: { id: CASH_ROW_ID }, data: { documentDate: new Date("2026-07-01T00:00:00Z") } });
    await pending(CONVERSION_ID, { xeroCashCreditId: CASH_ROW_ID });
    const before = await written();
    expect((await flags()).convertibleCents).toBe(CENTS);
    await expect(approve(CONVERSION_ID)).rejects.toThrow(/Refresh the list from Xero/);
    expect(await written()).toEqual(before);
    await refresh();
    const refreshed = await written();
    expect(refreshed.document.documentDate).toEqual(new Date("2026-06-01T00:00:00Z"));
    await expect(approve(CONVERSION_ID)).rejects.toThrow(/None of this overpayment can be converted/);
    expect(await written()).toEqual(refreshed);
    await credit.reviewAdminAdjustmentRequest(MEMBER_ID, CONVERSION_ID, "REJECT", APPROVER_ID);
    expect((await written()).request.status).toBe("REJECTED");
  });

  it("a missing saved date allows a request, which can be rejected without a refresh but approved only after one", async () => {
    await seedOverpayment();
    await db.xeroCashCredit.update({ where: { id: CASH_ROW_ID }, data: { documentDate: null } });
    const requested = async (key: string) =>
      (await credit.createAdminAdjustmentRequest(MEMBER_ID, CENTS, "Overpayment", REQUESTER_ID, `${P}-missing-date-${key}`, { xeroCashCreditId: CASH_ROW_ID })).request;
    const rejected = await requested("rejected");
    await expect(approve(rejected.id)).rejects.toThrow(/Refresh the list from Xero/);
    await credit.reviewAdminAdjustmentRequest(MEMBER_ID, rejected.id, "REJECT", APPROVER_ID);
    expect((await db.adminCreditAdjustmentRequest.findUniqueOrThrow({ where: { id: rejected.id } })).status).toBe("REJECTED");
    const request = await requested("approved");
    await expect(approve(request.id)).rejects.toThrow(/Refresh the list from Xero/);
    await refresh();
    await approve(request.id);
    expect(await balance()).toBe(CENTS);
  });

  async function usedReceipt() {
    const lot = await db.memberCredit.create({ data: { memberId: MEMBER_ID, amountCents: CENTS, type: "ADMIN_ADJUSTMENT", description: "Receipt" } });
    await db.xeroCashCredit.create({
      data: {
        kind: "OVERPAYMENT", xeroDocumentId: `${P}-receipt`, xeroContactId: `${P}-old-contact`, currencyCode: "NZD", documentDate: new Date("2026-07-01T00:00:00.000Z"),
        totalCents: CENTS, remainingCents: 0, syncedAt: new Date("2026-07-01T00:00:00.000Z"), appReceiptMemberCreditId: lot.id, xeroBankTransactionId: `${P}-bank`, bankReconciled: true,
      },
    });
    return lot;
  }

  it("a corrected total matches a receipt: refresh first, then hold back the duplicate", async () => {
    await seedOverpayment(MEMBER_ID, "2026-07-01");
    await usedReceipt();
    await db.xeroCashCredit.update({ where: { id: CASH_ROW_ID }, data: { totalCents: CENTS + 100 } });
    await pending(CONVERSION_ID, { xeroCashCreditId: CASH_ROW_ID });
    const before = await written();
    expect((await flags()).convertibleCents).toBe(CENTS);
    await expect(approve(CONVERSION_ID)).rejects.toThrow(/Refresh the list from Xero/);
    expect(await written()).toEqual(before);
    await refresh();
    const refreshed = await written();
    expect(refreshed.document.totalCents).toBe(CENTS);
    expect((await flags()).convertLimitedBy).toBe("POSSIBLE_RECEIPT_DUPLICATE");
    await expect(approve(CONVERSION_ID)).rejects.toThrow(/Nothing of this overpayment is left to convert/);
    expect(await written()).toEqual(refreshed);
  });

  it("a used-up receipt keeps its old contact: a second record of the same money, moved to another contact in Xero, stays held back after the refresh", async () => {
    // The member's 300.00 was recorded as the app's receipt and spent. The treasurer then recorded the bank line again, two days later.
    const moved = await contactMergedInXero("2026-07-03");
    const lot = await usedReceipt();
    await refresh();
    expect((await written()).document.xeroContactId).toBe(moved);
    expect((await db.xeroCashCredit.findFirstOrThrow({ where: { appReceiptMemberCreditId: lot.id } })).xeroContactId).toBe(`${P}-old-contact`);

    await expect(approve(CONVERSION_ID)).rejects.toThrow(/Nothing of this overpayment is left to convert/);
    expect(await db.memberCredit.count({ where: { memberId: MEMBER_ID } })).toBe(1);
    expect(await flags()).toMatchObject({ convertibleCents: 0, convertLimitedBy: "POSSIBLE_RECEIPT_DUPLICATE" });
  });

  it("the overpayment moved to another contact in Xero: the request can be rejected without a refresh", async () => {
    await legacyApprovedGrant();
    await contactMergedInXero();
    await credit.reviewAdminAdjustmentRequest(MEMBER_ID, CONVERSION_ID, "REJECT", APPROVER_ID);
    expect((await written()).request.status).toBe("REJECTED");
    expect(await balance()).toBe(0);
  });

  it("a legacy request still pending holds the conversion back, and can no longer be approved", async () => {
    await seedOverpayment();
    await pending(GRANT_ID, { grantAccount: "MEMBER_OWN_MONEY" });
    await pending(CONVERSION_ID, { xeroCashCreditId: CASH_ROW_ID });

    await expect(approve(CONVERSION_ID)).rejects.toThrow(/None of this overpayment can be converted/);
    await expect(approve(GRANT_ID)).rejects.toThrow(/reject it and ask for a new one/);
    expect(await balance()).toBe(0);
    expect(await db.adminCreditAdjustmentRequest.findUniqueOrThrow({ where: { id: GRANT_ID } })).toMatchObject({ status: "PENDING" });
  });

  it("convert, then a receipt for new money: granted at request and at approval", async () => {
    await seedOverpayment();
    await pending(CONVERSION_ID, { xeroCashCreditId: CASH_ROW_ID });
    await approve(CONVERSION_ID);

    const { request } = await askReceipt("after-convert");
    await approve(request.id);
    expect(await balance()).toBe(2 * CENTS);
    // The new lot waits for its receipt: one operation, and the converted document's flags are untouched.
    expect(await db.xeroSyncOperation.count({ where: { queueType: "OWN_MONEY_OVERPAYMENT" } })).toBe(1);
    // The approver confirmed on the record this grant is not the converted overpayment's money, so the
    // queue never advises deducting it as a possible duplicate.
    expect((await flags()).mismatches.filter((flag) => flag.kind === "EARLIER_OWN_MONEY_GRANT")).toEqual([]);
  });

  it("needs no confirmation with no open or converted Xero document", async () => {
    const { request } = await askReceipt("no-document");
    await credit.reviewAdminAdjustmentRequest(MEMBER_ID, request.id, "APPROVE", APPROVER_ID);
    expect(await balance()).toBe(CENTS);
    expect((await db.adminCreditAdjustmentRequest.findUniqueOrThrow({ where: { id: request.id } })).ownMoneyGrantConfirmation).toBeNull();
  });

  it("refuses without confirmation, then records the approver and displayed documents on approval and audit", async () => {
    await seedOverpayment();
    await pending(CONVERSION_ID, { xeroCashCreditId: CASH_ROW_ID });
    await approve(CONVERSION_ID);
    const { request } = await askReceipt("confirm-converted");
    await expect(credit.reviewAdminAdjustmentRequest(MEMBER_ID, request.id, "APPROVE", APPROVER_ID)).rejects.toThrow(/confirm this grant is for different money/);
    expect(await balance()).toBe(CENTS);
    expect(await db.xeroSyncOperation.count({ where: { queueType: "OWN_MONEY_OVERPAYMENT" } })).toBe(0);
    await approve(request.id);
    const reviewed = await db.adminCreditAdjustmentRequest.findUniqueOrThrow({ where: { id: request.id } });
    expect(reviewed.ownMoneyGrantConfirmation).toMatchObject({
      confirmedById: APPROVER_ID, confirmedAt: reviewed.reviewedAt!.toISOString(),
      documents: [{ id: CASH_ROW_ID, convertedCents: CENTS }],
    });
    const audit = await db.auditLog.findFirstOrThrow({ where: { entityId: request.id, action: "member.credit.adjustment.approve" } });
    const recorded = audit.details!.split(" Different-money confirmation: ")[1]!.slice(0, -1);
    expect(JSON.parse(recorded)).toEqual(reviewed.ownMoneyGrantConfirmation);
  });

  it.each(["grant", "conversion"] as const)("serialises %s first against the other approval behind the held member key", async (first) => {
    await seedOverpayment(MEMBER_ID, "2026-06-01", 2 * CENTS);
    await pending(CONVERSION_ID, { xeroCashCreditId: CASH_ROW_ID });
    const { request } = await askReceipt(`race-${first}`);
    const notice = await receipts.ownMoneyGrantDocumentNotice(MEMBER_ID, db);
    const grant = () => credit.reviewAdminAdjustmentRequest(MEMBER_ID, request.id, "APPROVE", APPROVER_ID, undefined, { confirmed: true, snapshot: notice.snapshot });
    const conversion = () => credit.reviewAdminAdjustmentRequest(MEMBER_ID, CONVERSION_ID, "APPROVE", APPROVER_ID);
    const writers = first === "grant" ? [grant, conversion] : [conversion, grant];
    const runs: Promise<PromiseSettledResult<unknown>>[] = [];
    let barrierError: unknown;
    try {
      await db.$transaction(async (tx) => {
        await credit.lockMemberCreditLedger(MEMBER_ID, tx);
        for (const [index, writer] of writers.entries()) {
          runs.push(writer().then(
            (value): PromiseFulfilledResult<unknown> => ({ status: "fulfilled", value }),
            (reason): PromiseRejectedResult => ({ status: "rejected", reason }),
          ));
          await vi.waitFor(async () => {
            const [row] = await tx.$queryRaw<{ count: number }[]>`
              SELECT COUNT(*)::int AS count FROM pg_locks
              WHERE locktype = 'advisory' AND NOT granted
                AND classid = hashtext('member-credit-ledger')::oid
                AND objid = hashtext(${MEMBER_ID})::oid`;
            expect(row?.count).toBe(index + 1);
          }, { timeout: 5_000 });
        }
        expect(await tx.memberCredit.count({ where: { memberId: MEMBER_ID } })).toBe(0);
      }, { timeout: 20_000 });
    } catch (error) {
      barrierError = error;
    }
    const results = await Promise.all(runs);
    if (barrierError) throw barrierError;
    expect(results[0]?.status).toBe("fulfilled");
    expect(results[1]).toMatchObject({ status: "rejected", reason: expect.objectContaining({
      message: expect.stringMatching(first === "grant" ? /still being recorded in Xero/ : /Reload, check the documents and confirm again/),
    }) });
    expect(await balance()).toBe(CENTS);
    expect(await db.adminCreditAdjustmentRequest.findUniqueOrThrow({ where: { id: first === "grant" ? CONVERSION_ID : request.id } })).toMatchObject({ status: "PENDING" });
    expect(await db.xeroSyncOperation.count({ where: { queueType: "OWN_MONEY_OVERPAYMENT" } })).toBe(first === "grant" ? 1 : 0);
  });

  it("a receipt approved, then a conversion on the contact: refused until the receipt is recorded", async () => {
    await seedOverpayment();
    const { request } = await askReceipt("first");
    await approve(request.id);
    await pending(CONVERSION_ID, { xeroCashCreditId: CASH_ROW_ID });

    await expect(approve(CONVERSION_ID)).rejects.toThrow(/still being recorded in Xero/);
    expect(await flags()).toMatchObject({ convertibleCents: 0, convertLimitedBy: "RECEIPT_PENDING" });
    expect(await balance()).toBe(CENTS);
  });

  it("convert, then a member merge moves the lot to a member on another contact: that member's receipt is granted", async () => {
    await db.member.create({ data: { id: LOSER_ID, email: `${LOSER_ID}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Grant", lastName: "Loser", ageTier: "ADULT" } });
    await seedOverpayment(LOSER_ID);
    await pending(CONVERSION_ID, { xeroCashCreditId: CASH_ROW_ID }, { memberId: LOSER_ID });
    await credit.reviewAdminAdjustmentRequest(LOSER_ID, CONVERSION_ID, "APPROVE", APPROVER_ID);
    await db.member.update({ where: { id: MEMBER_ID }, data: { xeroContactId: fake.createContact(`${P}-other-contact`, MEMBER_ID).contactID } });
    const preview = await merge.buildMemberMergePreview({ masterId: MEMBER_ID, loserId: LOSER_ID, actorMemberId: APPROVER_ID, db });
    expect(preview.blockers).toEqual([]);
    await merge.executeMemberMerge({ masterId: MEMBER_ID, loserId: LOSER_ID, actorMemberId: APPROVER_ID, previewToken: preview.previewToken, confirmationText: preview.confirmationPhrase, db });
    expect(await balance()).toBe(CENTS);

    const { request } = await askReceipt("after-merge");
    // The credit the merge brought from the other contact's overpayment is listed for the approver to check.
    expect((await receipts.ownMoneyGrantDocumentNotice(MEMBER_ID, db)).documents.map((document) => document.id)).toEqual([CASH_ROW_ID]);
    await expect(credit.reviewAdminAdjustmentRequest(MEMBER_ID, request.id, "APPROVE", APPROVER_ID)).rejects.toThrow(/confirm this grant is for different money/);
    await approve(request.id);
    expect(await balance()).toBe(2 * CENTS);
  });

  it("convert, then the contact is re-linked to another member: that member's receipt is granted", async () => {
    await db.member.create({ data: { id: LOSER_ID, email: `${LOSER_ID}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Grant", lastName: "Holder", ageTier: "ADULT" } });
    await seedOverpayment(LOSER_ID);
    await pending(CONVERSION_ID, { xeroCashCreditId: CASH_ROW_ID }, { memberId: LOSER_ID });
    await credit.reviewAdminAdjustmentRequest(LOSER_ID, CONVERSION_ID, "APPROVE", APPROVER_ID);
    const { xeroContactId } = await db.xeroCashCredit.findUniqueOrThrow({ where: { id: CASH_ROW_ID }, select: { xeroContactId: true } });
    await db.member.update({ where: { id: LOSER_ID }, data: { xeroContactId: null } });
    await db.member.update({ where: { id: MEMBER_ID }, data: { xeroContactId } });

    const { request } = await askReceipt("contact-moved");
    await approve(request.id);
    expect(await balance()).toBe(CENTS);
  });
});
