/**
 * #5204 (`INV-PAY-173`, `INV-LOCK-001`): two officers approve two conversions
 * of one Xero overpayment at the same moment, against real PostgreSQL and the
 * stateful Xero fake. Each approval reads the overpayment's balance from Xero
 * before its transaction; under the document's advisory key the second sees
 * the first's credit, so the two never add up to more than Xero holds, and
 * neither raises a credit note.
 *
 * Ordinary Vitest runs skip the whole file. It needs the guarded, disposable
 * loopback PostgreSQL the race harness uses, and owns its `race-5204-convert-`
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
const P = "race-5204-convert";
const MEMBER_ID = `${P}-member`;
const REQUESTER_ID = `${P}-requester`;
const APPROVERS = [`${P}-approver-a`, `${P}-approver-b`] as const;
const REQUESTS = [`${P}-request-a`, `${P}-request-b`] as const;
const CASH_ROW_ID = `${P}-document`;
const BALANCE_CENTS = 10_000;

let db: (typeof import("@/lib/prisma"))["prisma"];
let override: typeof import("@/lib/xero-test-client-override");
let credit: typeof import("@/lib/member-credit");
let conversion: typeof import("@/lib/xero-cash-credit-conversion");
let role: SuiteEnvironmentRoleDeclaration | undefined;

(RUN ? describe : describe.skip)("two conversions of one Xero overpayment - real PostgreSQL (#5204)", { timeout: 60_000 }, () => {
  let fake: XeroFake;

  async function clean() {
    const ids = (await db.memberCredit.findMany({ where: { memberId: MEMBER_ID }, select: { id: true } })).map((row) => row.id);
    await db.xeroSyncOperation.deleteMany({ where: { localModel: "MemberCredit", localId: { in: ids } } });
    await db.memberCredit.deleteMany({ where: { memberId: MEMBER_ID } });
    await db.adminCreditAdjustmentRequest.deleteMany({ where: { memberId: MEMBER_ID } });
    const people = [MEMBER_ID, REQUESTER_ID, ...APPROVERS];
    await db.auditLog.deleteMany({ where: { OR: [{ targetId: MEMBER_ID }, { memberId: { in: people } }, { actorMemberId: { in: people } }] } });
    await db.xeroCashCredit.deleteMany({ where: { id: CASH_ROW_ID } });
  }

  /** The overpayment in Xero and its snapshot row, and one pending conversion per amount. */
  async function seed(amounts: readonly [number, number]) {
    const session = xeroTransport(fake);
    override.setXeroClientForTests({ tenantId: session.tenantId, xero: session.xero as XeroClient });
    const contactId = fake.createContact(`${P}-contact`, MEMBER_ID).contactID;
    await db.member.update({ where: { id: MEMBER_ID }, data: { xeroContactId: contactId } });
    const overpayment = fake.createCashCredit(`${P}-overpayment`, "OVERPAYMENT", contactId, BALANCE_CENTS, "2026-06-01");
    await db.xeroCashCredit.create({
      data: { id: CASH_ROW_ID, kind: "OVERPAYMENT", xeroDocumentId: overpayment.cashCreditID, xeroContactId: contactId, currencyCode: "NZD", documentDate: new Date(`${overpayment.date}T00:00:00Z`), totalCents: BALANCE_CENTS, remainingCents: BALANCE_CENTS, syncedAt: new Date("2026-07-01T00:00:00.000Z") },
    });
    for (const [index, requestId] of REQUESTS.entries()) {
      await db.adminCreditAdjustmentRequest.create({
        data: { id: requestId, memberId: MEMBER_ID, amountCents: amounts[index]!, description: "Overpaid subscription", idempotencyKey: `${P}-key-${index}`, requestedById: REQUESTER_ID, xeroCashCreditId: CASH_ROW_ID },
      });
    }
  }

  /** Both approvals released together, as two officers pressing Approve at once would be. */
  async function race() {
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    const runs = REQUESTS.map(async (requestId, index) => {
      await barrier;
      return credit.reviewAdminAdjustmentRequest(MEMBER_ID, requestId, "APPROVE", APPROVERS[index]!);
    });
    release();
    return Promise.allSettled(runs);
  }

  const converted = async () => (await db.memberCredit.findMany({ where: { memberId: MEMBER_ID, xeroCashCreditId: CASH_ROW_ID } }))
    .reduce((sum, row) => sum + row.amountCents, 0);
  /** Any Xero operation queued for the member's credit rows: a grant's note would be one. */
  async function notesQueued() {
    const ids = (await db.memberCredit.findMany({ where: { memberId: MEMBER_ID }, select: { id: true } })).map((row) => row.id);
    return db.xeroSyncOperation.count({ where: { localModel: "MemberCredit", localId: { in: ids } } });
  }

  beforeAll(async () => {
    assertSafeRaceDbUrl(DB_URL, "Xero cash-credit conversion race");
    process.env.DATABASE_URL = DB_URL;
    const { declareEnvironmentRoleForSuite } = await import("./helpers/environment-role");
    role = declareEnvironmentRoleForSuite("non-production");
    ({ prisma: db } = await import("@/lib/prisma"));
    override = await import("@/lib/xero-test-client-override");
    credit = await import("@/lib/member-credit");
    conversion = await import("@/lib/xero-cash-credit-conversion");
    await clean();
    await db.member.deleteMany({ where: { id: { in: [MEMBER_ID, REQUESTER_ID, ...APPROVERS] } } });
    for (const id of [MEMBER_ID, REQUESTER_ID, ...APPROVERS]) {
      await db.member.create({ data: { id, email: `${id}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Convert", lastName: "Race", ageTier: "ADULT" } });
    }
  });

  beforeEach(async () => {
    await clean();
    await db.member.update({ where: { id: MEMBER_ID }, data: { xeroContactId: null } });
    fake = new XeroFake(`${P}-`);
  });

  afterAll(async () => {
    try {
      if (!db) return;
      await clean();
      await db.member.deleteMany({ where: { id: { in: [MEMBER_ID, REQUESTER_ID, ...APPROVERS] } } });
    } finally {
      override?.resetXeroClientForTests();
      role?.restore();
    }
  });

  it("approves both when Xero's balance covers both, raising no credit note", async () => {
    await seed([6_000, 4_000]);

    const results = await race();

    expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(await converted()).toBe(BALANCE_CENTS);
    expect(await notesQueued()).toBe(0);
  });

  it("never converts more than Xero holds: the second approval finds the first's credit and is refused", async () => {
    await seed([6_000, 6_000]);

    const results = await race();

    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    const refused = results.find((result) => result.status === "rejected") as PromiseRejectedResult;
    expect(String(refused.reason)).toMatch(/Only \$40\.00 of this overpayment is left to convert/);
    expect(await converted()).toBe(6_000);
    expect(await db.adminCreditAdjustmentRequest.count({ where: { id: { in: [...REQUESTS] }, status: "PENDING" } })).toBe(1);
    expect(await notesQueued()).toBe(0);
  });

  it("waits on the document's key: an approval cannot pass a transaction holding it", async () => {
    await seed([6_000, 1_000]);
    let releaseHolder!: () => void;
    const holderReleased = new Promise<void>((resolve) => { releaseHolder = resolve; });
    let held!: () => void;
    const holding = new Promise<void>((resolve) => { held = resolve; });
    const holder = db.$transaction(async (tx) => {
      await conversion.lockXeroCashCreditDocument(tx, CASH_ROW_ID);
      held();
      await holderReleased;
    }, { timeout: 30_000 });
    await holding;

    let settled = false;
    const approval = credit.reviewAdminAdjustmentRequest(MEMBER_ID, REQUESTS[0], "APPROVE", APPROVERS[0]).finally(() => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(settled).toBe(false);
    expect(await converted()).toBe(0);

    releaseHolder();
    await holder;
    await approval;
    expect(await converted()).toBe(6_000);
  });
});
