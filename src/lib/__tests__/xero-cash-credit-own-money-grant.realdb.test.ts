/**
 * #5204 (`INV-PAY-173`, the named acceptance item of 22 Nov 2026, delta review
 * A): a "Member's own money" grant and a conversion of a Xero overpayment for
 * the same money never both become the member's credit, in either order,
 * against real PostgreSQL and the stateful Xero fake.
 *
 * - grant, then convert: the conversion is held back, and the queue flags it;
 * - convert, then grant: the grant is refused, at request and at approval;
 * - grant still pending at the conversion: the conversion is held back;
 * - the two approvals forced to queue on the member's credit-ledger key, with
 *   the grant asked for before the document's date so only the key orders
 *   them: exactly one of them succeeds;
 * - convert, then a member merge or a contact re-link: the grant is refused,
 *   because the member holds the converted lot (second delta review, item 1);
 * - the converting member's contact re-linked to another member: that member's
 *   grant is refused, worded as another member's credit (PR #5641 review D);
 * - a document dated after today, converted: the grant is still refused
 *   (second delta review, item 3).
 *
 * Ordinary Vitest runs skip the whole file. It needs the guarded, disposable
 * loopback PostgreSQL the race harness uses, and owns its `race-5204-grant-`
 * fixtures.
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
let role: SuiteEnvironmentRoleDeclaration | undefined;

(RUN ? describe : describe.skip)("an own-money grant and a conversion of the same money - real PostgreSQL (#5204)", { timeout: 60_000 }, () => {
  let fake: XeroFake;

  async function clean() {
    const owners = [MEMBER_ID, LOSER_ID];
    const ids = (await db.memberCredit.findMany({ where: { memberId: { in: owners } }, select: { id: true } })).map((row) => row.id);
    await db.xeroSyncOperation.deleteMany({ where: { localModel: "MemberCredit", localId: { in: ids } } });
    await db.memberCredit.deleteMany({ where: { memberId: { in: owners } } });
    await db.adminCreditAdjustmentRequest.deleteMany({ where: { memberId: { in: owners } } });
    const people = [...owners, REQUESTER_ID, APPROVER_ID];
    await db.auditLog.deleteMany({ where: { OR: [{ targetId: { in: owners } }, { memberId: { in: people } }, { actorMemberId: { in: people } }] } });
    await db.xeroCashCredit.deleteMany({ where: { id: CASH_ROW_ID } });
  }

  /** A 300.00 transfer Xero holds as an open overpayment (dated 1 Jun unless given), on the holder's linked contact. */
  async function seedOverpayment(holderId = MEMBER_ID, date = "2026-06-01") {
    const session = xeroTransport(fake);
    override.setXeroClientForTests({ tenantId: session.tenantId, xero: session.xero as XeroClient });
    const contactId = fake.createContact(`${P}-contact`, holderId).contactID;
    await db.member.update({ where: { id: holderId }, data: { xeroContactId: contactId } });
    const overpaymentId = fake.createCashCredit(`${P}-overpayment`, "OVERPAYMENT", contactId, CENTS, date).cashCreditID;
    await db.xeroCashCredit.create({
      data: {
        id: CASH_ROW_ID, kind: "OVERPAYMENT", xeroDocumentId: overpaymentId, xeroContactId: contactId, currencyCode: "NZD",
        documentDate: new Date(`${date}T00:00:00.000Z`), totalCents: CENTS, remainingCents: CENTS, syncedAt: new Date("2026-07-01T00:00:00.000Z"),
      },
    });
  }

  const pending = (
    id: string,
    source: { grantAccount: "MEMBER_OWN_MONEY" } | { xeroCashCreditId: string },
    extra: { memberId?: string; createdAt?: Date } = {},
  ) =>
    db.adminCreditAdjustmentRequest.create({
      data: { id, memberId: MEMBER_ID, amountCents: CENTS, description: "The 300.00 transfer of 1 June", idempotencyKey: `${id}-key`, requestedById: REQUESTER_ID, ...source, ...extra },
    });
  /** Ask for the same 300.00 as a "Member's own money" grant to the member. */
  const askGrant = (key: string) =>
    credit.createAdminAdjustmentRequest(MEMBER_ID, CENTS, "The 300.00 transfer of 1 June", REQUESTER_ID, `${P}-${key}`, "MEMBER_OWN_MONEY");
  const approve = (requestId: string) => credit.reviewAdminAdjustmentRequest(MEMBER_ID, requestId, "APPROVE", APPROVER_ID);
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
    await clean();
    await db.member.deleteMany({ where: { id: { in: [MEMBER_ID, LOSER_ID, REQUESTER_ID, APPROVER_ID] } } });
    for (const id of [MEMBER_ID, REQUESTER_ID, APPROVER_ID]) {
      await db.member.create({ data: { id, email: `${id}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Grant", lastName: "Race", ageTier: "ADULT" } });
    }
    // The approver also merges members, which needs a Full Admin (`actorIsFullAdmin`, #3603).
    await db.member.update({ where: { id: APPROVER_ID }, data: { role: "ADMIN", canLogin: true, active: true } });
    await db.memberAccessRole.create({ data: { memberId: APPROVER_ID, role: "ADMIN" } });
  });

  beforeEach(async () => {
    await clean();
    await db.member.update({ where: { id: MEMBER_ID }, data: { xeroContactId: null } });
    await db.member.deleteMany({ where: { id: LOSER_ID } });
    fake = new XeroFake(`${P}-`);
  });

  afterAll(async () => {
    try {
      if (!db) return;
      await clean();
      await db.member.deleteMany({ where: { id: { in: [MEMBER_ID, LOSER_ID, REQUESTER_ID, APPROVER_ID] } } });
    } finally {
      override?.resetXeroClientForTests();
      role?.restore();
    }
  });

  it("grant, then convert: the conversion is held back and the queue flags the overpayment", async () => {
    await seedOverpayment();
    await pending(GRANT_ID, { grantAccount: "MEMBER_OWN_MONEY" });
    await approve(GRANT_ID);
    await pending(CONVERSION_ID, { xeroCashCreditId: CASH_ROW_ID });

    await expect(approve(CONVERSION_ID)).rejects.toThrow(/None of this overpayment can be converted/);

    expect(await balance()).toBe(CENTS);
    expect(await flags()).toMatchObject({ convertibleCents: 0, convertLimitedBy: "EARLIER_OWN_MONEY_GRANT", mismatches: [expect.objectContaining({ kind: "EARLIER_OWN_MONEY_GRANT", cents: CENTS })] });
  });

  it("convert, then grant: the grant is refused when asked for and when approved", async () => {
    await seedOverpayment();
    await pending(CONVERSION_ID, { xeroCashCreditId: CASH_ROW_ID });
    await approve(CONVERSION_ID);
    // Asked for: refused before it is stored.
    await expect(askGrant("asked")).rejects.toThrow(/holds credit converted from Xero overpayment .* cannot be asked for or approved/);
    // One asked for before the conversion (written here as it would stand): refused at approval.
    await pending(GRANT_ID, { grantAccount: "MEMBER_OWN_MONEY" });
    await expect(approve(GRANT_ID)).rejects.toThrow(/may give them the same money twice/);

    expect(await balance()).toBe(CENTS);
    expect(await db.adminCreditAdjustmentRequest.findUniqueOrThrow({ where: { id: GRANT_ID } })).toMatchObject({ status: "PENDING" });
  });

  it("convert, then a grant that got through anyway: the queue flags the converted overpayment", async () => {
    await seedOverpayment();
    await pending(CONVERSION_ID, { xeroCashCreditId: CASH_ROW_ID });
    await approve(CONVERSION_ID);
    // As a grant approved before this guard existed stands: the balance in Xero equals the app's credit.
    await db.adminCreditAdjustmentRequest.create({
      data: { id: GRANT_ID, memberId: MEMBER_ID, amountCents: CENTS, description: "Legacy grant", idempotencyKey: `${GRANT_ID}-key`, requestedById: REQUESTER_ID, grantAccount: "MEMBER_OWN_MONEY", status: "APPROVED", reviewedById: APPROVER_ID, reviewedAt: new Date("2026-06-20T00:00:00.000Z") },
    });

    expect((await flags()).mismatches).toEqual([expect.objectContaining({ kind: "EARLIER_OWN_MONEY_GRANT", cents: CENTS })]);
  });

  it("a grant still pending at the conversion holds the conversion back", async () => {
    await seedOverpayment();
    await pending(GRANT_ID, { grantAccount: "MEMBER_OWN_MONEY" });
    await pending(CONVERSION_ID, { xeroCashCreditId: CASH_ROW_ID });

    await expect(approve(CONVERSION_ID)).rejects.toThrow(/None of this overpayment can be converted/);
    expect(await balance()).toBe(0);
  });

  it("two approvals queued on the member's credit-ledger key: exactly one succeeds", async () => {
    await seedOverpayment();
    // Asked for on 20 May, before the 1 Jun document: while pending it holds nothing back, so the conversion
    // is refused only if it reads the grant approved, and the grant only if it reads the conversion's lot.
    // Both orders turn on the member's key; without it both would read the other unwritten and succeed.
    await pending(GRANT_ID, { grantAccount: "MEMBER_OWN_MONEY" }, { createdAt: new Date("2026-05-20T00:00:00.000Z") });
    await pending(CONVERSION_ID, { xeroCashCreditId: CASH_ROW_ID });
    // Hold the member's key, and both requests' rows, so the two approvals start together. With the key they
    // queue on it before reading, so the second reads what the first wrote. Without it they would both read,
    // then queue on the rows at their PENDING -> APPROVED claims and both succeed: the mutation this test catches.
    let releaseHolder!: () => void;
    const holderReleased = new Promise<void>((resolve) => { releaseHolder = resolve; });
    let held!: () => void;
    const holding = new Promise<void>((resolve) => { held = resolve; });
    const holder = db.$transaction(async (tx) => {
      await credit.lockMemberCreditLedger(MEMBER_ID, tx);
      await tx.$queryRaw`SELECT id FROM "AdminCreditAdjustmentRequest" WHERE id IN (${GRANT_ID}, ${CONVERSION_ID}) FOR UPDATE`;
      held();
      await holderReleased;
    }, { timeout: 30_000 });
    await holding;
    const runs = [approve(GRANT_ID), approve(CONVERSION_ID)];
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    releaseHolder();
    await holder;

    const results = await Promise.allSettled(runs);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(await balance()).toBe(CENTS);
    const approved = await db.adminCreditAdjustmentRequest.count({ where: { id: { in: [GRANT_ID, CONVERSION_ID] }, status: "APPROVED" } });
    expect(approved).toBe(1);
  });

  it("convert, then a member merge moves the lot to a member on another contact: the grant to that member is refused", async () => {
    await db.member.create({ data: { id: LOSER_ID, email: `${LOSER_ID}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Grant", lastName: "Loser", ageTier: "ADULT" } });
    await seedOverpayment(LOSER_ID);
    await pending(CONVERSION_ID, { xeroCashCreditId: CASH_ROW_ID }, { memberId: LOSER_ID });
    await credit.reviewAdminAdjustmentRequest(LOSER_ID, CONVERSION_ID, "APPROVE", APPROVER_ID);
    // The surviving member is on a contact of their own; the merge moves the lot and clears the loser's contact.
    await db.member.update({ where: { id: MEMBER_ID }, data: { xeroContactId: fake.createContact(`${P}-other-contact`, MEMBER_ID).contactID } });
    const preview = await merge.buildMemberMergePreview({ masterId: MEMBER_ID, loserId: LOSER_ID, actorMemberId: APPROVER_ID, db });
    expect(preview.blockers).toEqual([]);
    await merge.executeMemberMerge({ masterId: MEMBER_ID, loserId: LOSER_ID, actorMemberId: APPROVER_ID, previewToken: preview.previewToken, confirmationText: preview.confirmationPhrase, db });
    expect(await balance()).toBe(CENTS);

    await expect(askGrant("after-merge")).rejects.toThrow(/may give them the same money twice/);
    // And with no contact at all.
    await db.member.update({ where: { id: MEMBER_ID }, data: { xeroContactId: null } });
    await expect(askGrant("no-contact")).rejects.toThrow(/may give them the same money twice/);
    expect(await balance()).toBe(CENTS);
  });

  it("convert, then the member's contact is re-linked: the grant is still refused", async () => {
    await seedOverpayment();
    await pending(CONVERSION_ID, { xeroCashCreditId: CASH_ROW_ID });
    await approve(CONVERSION_ID);
    await pending(GRANT_ID, { grantAccount: "MEMBER_OWN_MONEY" });
    await db.member.update({ where: { id: MEMBER_ID }, data: { xeroContactId: fake.createContact(`${P}-relinked`, MEMBER_ID).contactID } });

    await expect(askGrant("relinked")).rejects.toThrow(/may give them the same money twice/);
    await expect(approve(GRANT_ID)).rejects.toThrow(/may give them the same money twice/);
    expect(await balance()).toBe(CENTS);
  });

  it("convert, then the contact is re-linked to another member: that member's grant is refused as another member's credit", async () => {
    await db.member.create({ data: { id: LOSER_ID, email: `${LOSER_ID}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Grant", lastName: "Holder", ageTier: "ADULT" } });
    await seedOverpayment(LOSER_ID);
    await pending(CONVERSION_ID, { xeroCashCreditId: CASH_ROW_ID }, { memberId: LOSER_ID });
    await credit.reviewAdminAdjustmentRequest(LOSER_ID, CONVERSION_ID, "APPROVE", APPROVER_ID);
    // The contact moves from the holder to the member, who holds nothing converted.
    const { xeroContactId } = await db.xeroCashCredit.findUniqueOrThrow({ where: { id: CASH_ROW_ID }, select: { xeroContactId: true } });
    await db.member.update({ where: { id: LOSER_ID }, data: { xeroContactId: null } });
    await db.member.update({ where: { id: MEMBER_ID }, data: { xeroContactId } });

    await expect(askGrant("contact-moved")).rejects.toThrow(/^Another member holds credit converted from Xero overpayment .*, which is on this member's Xero contact/);
    expect(await balance()).toBe(0);
  });

  it("a prepayment dated after today, once converted, still refuses the grant", async () => {
    // Dated 10 Jul, converted on the frozen 1 Jul: the member has the money whatever the document's date.
    await seedOverpayment(MEMBER_ID, "2026-07-10");
    await pending(CONVERSION_ID, { xeroCashCreditId: CASH_ROW_ID });
    await approve(CONVERSION_ID);

    await expect(askGrant("future")).rejects.toThrow(/may give them the same money twice/);
    expect(await balance()).toBe(CENTS);
  });
});
