/**
 * ALP-1212 (`INV-PAY-173`, `INV-LOCK-001`): a member merge that commits while
 * the credit converted from one Xero overpayment is being read, against real
 * PostgreSQL and the stateful Xero fake. The loader reads who holds that credit
 * and then those members' lots, so a merge between the two moves a lot to a
 * member the first read did not name. The document's advisory key does not keep
 * a merge out: a merge takes only its two members' credit keys. So the holders
 * are read again after the lots, and the same money is never converted twice.
 *
 * Ordinary Vitest runs skip the whole file. It needs the guarded, disposable
 * loopback PostgreSQL the race harness uses, and owns its `race-1212-holder-`
 * fixtures.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { XeroClient } from "xero-node";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import type { SuiteEnvironmentRoleDeclaration } from "./helpers/environment-role";
import { clearPauses, createRaceMember, expectFulfilled, firstStandWhilePaused, previewMerge } from "./support/member-merge-race";
import { XeroFake } from "@/test/providers/xero-fake";
import { xeroTransport } from "@/test/providers/xero-transport";

vi.mock("@/lib/xero-api-usage", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-api-usage")),
  recordXeroApiUsage: async () => undefined,
}));
/** A merge kept out by a credit key retries for longer than Prisma's default budget lets the paused approval stand. */
vi.mock("@/lib/prisma", async (importOriginal) => {
  const real = (await importOriginal()) as typeof import("@/lib/prisma");
  return { ...real, prisma: (await import("./support/race-lock-waits")).withRaceTransactionBudget(real.prisma) };
});

const { BETWEEN_READS } = vi.hoisted(() => ({ BETWEEN_READS: "holders-read-lots-not-read" }));
/** The pause between the loader's two reads: the holders are known, their lots are not read yet. */
vi.mock("@/lib/xero-applied-credit-lots", async (importOriginal) => {
  const real = (await importOriginal()) as typeof import("@/lib/xero-applied-credit-lots");
  return {
    ...real,
    loadFreeCreditLots: async (...args: Parameters<typeof real.loadFreeCreditLots>) => {
      await (await import("./support/member-merge-race")).pauseIn(BETWEEN_READS, args[0]);
      return real.loadFreeCreditLots(...args);
    },
  };
});

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const P = "race-1212-holder";
/** Holds the credit already converted, and is merged away. */
const LEE = `${P}-lee`;
/** The member Lee is merged into. */
const MAX = `${P}-max`;
/** Not in the merge: the overpayment's contact is linked to them after Lee's conversion. */
const NIA = `${P}-nia`;
const REQUESTER = `${P}-requester`;
const OFFICER = `${P}-officer`;
const PEOPLE = [LEE, MAX, NIA, REQUESTER, OFFICER];
const DOCUMENT = `${P}-document`;
const TOTAL_CENTS = 30_000;
const CONVERTED_CENTS = 15_000;
const ONLY_HALF_LEFT = /Only \$150\.00 of this overpayment is left to convert/;

let db: (typeof import("@/lib/prisma"))["prisma"];
let override: typeof import("@/lib/xero-test-client-override");
let credit: typeof import("@/lib/member-credit");
let queue: typeof import("@/lib/xero-cash-credits");
let role: SuiteEnvironmentRoleDeclaration | undefined;

(RUN ? describe : describe.skip)("a member merge while an overpayment's holders are read - real PostgreSQL (ALP-1212)", { timeout: 60_000 }, () => {
  let contactId: string;

  async function clean() {
    const lots = (await db.memberCredit.findMany({ where: { memberId: { in: PEOPLE } }, select: { id: true } })).map((row) => row.id);
    await db.xeroSyncOperation.deleteMany({ where: { localModel: "MemberCredit", localId: { in: lots } } });
    await db.memberCredit.deleteMany({ where: { memberId: { in: PEOPLE } } });
    await db.adminCreditAdjustmentRequest.deleteMany({ where: { memberId: { in: PEOPLE } } });
    await db.xeroCashCredit.deleteMany({ where: { id: DOCUMENT } });
    await db.auditLog.deleteMany({ where: { OR: [{ targetId: { in: PEOPLE } }, { memberId: { in: PEOPLE } }, { actorMemberId: { in: PEOPLE } }] } });
    await db.member.deleteMany({ where: { id: { in: PEOPLE } } });
  }

  /** The overpayment's Xero contact is linked to this member alone. */
  async function linkContactTo(memberId: string) {
    await db.member.updateMany({ where: { id: { in: PEOPLE } }, data: { xeroContactId: null } });
    await db.member.update({ where: { id: memberId }, data: { xeroContactId: contactId } });
  }

  const request = (memberId: string, cents: number) =>
    credit.createAdminAdjustmentRequest(memberId, cents, "Overpaid subscription", REQUESTER, `${P}-request-${memberId}`, { xeroCashCreditId: DOCUMENT });
  const approve = (memberId: string, requestId: string) => credit.reviewAdminAdjustmentRequest(memberId, requestId, "APPROVE", OFFICER);
  /** A conversion of the whole overpayment left waiting, as one made before Lee's credit existed would be. */
  const waitingForAll = async (memberId: string) =>
    (await db.adminCreditAdjustmentRequest.create({
      data: { memberId, amountCents: TOTAL_CENTS, description: "Overpaid subscription", idempotencyKey: `${P}-waiting-${memberId}`, requestedById: REQUESTER, xeroCashCreditId: DOCUMENT },
    })).id;

  const convertedCents = async () =>
    (await db.memberCredit.aggregate({ where: { xeroCashCreditId: DOCUMENT }, _sum: { amountCents: true } }))._sum.amountCents ?? 0;
  /** `reading` stopped between its two reads while Lee is merged into Max. */
  const readWhileLeeIsMerged = async <T,>(reading: () => Promise<T>) => {
    const merge = await previewMerge(MAX, LEE, OFFICER);
    const { first, held, arrived } = await firstStandWhilePaused(db, BETWEEN_READS, reading, merge, { label: "the merge" });
    expect(first).toBe("settled");
    return { read: held as PromiseSettledResult<T>, merged: arrived };
  };
  const refusal = (settled: PromiseSettledResult<unknown>) => settled.status === "rejected" ? String(settled.reason) : "accepted";

  beforeAll(async () => {
    assertSafeRaceDbUrl(DB_URL, "Xero cash-credit holder merge race");
    process.env.DATABASE_URL = DB_URL;
    const { declareEnvironmentRoleForSuite } = await import("./helpers/environment-role");
    role = declareEnvironmentRoleForSuite("non-production");
    ({ prisma: db } = await import("@/lib/prisma"));
    override = await import("@/lib/xero-test-client-override");
    credit = await import("@/lib/member-credit");
    queue = await import("@/lib/xero-cash-credits");
  }, 60_000);

  // $300 overpaid, and $150 of it already Lee's credit through the app's own request and approval.
  beforeEach(async () => {
    await clean();
    for (const id of PEOPLE) await createRaceMember(db, id);
    await db.member.update({ where: { id: OFFICER }, data: { canLogin: true, accessRoles: { create: { role: "ADMIN" } } } });
    const fake = new XeroFake(`${P}-`);
    const session = xeroTransport(fake);
    override.setXeroClientForTests({ tenantId: session.tenantId, xero: session.xero as XeroClient });
    contactId = fake.createContact(`${P}-contact`, LEE).contactID;
    const xeroDocumentId = fake.createCashCredit(`${P}-overpayment`, "OVERPAYMENT", contactId, TOTAL_CENTS, "2026-06-01").cashCreditID;
    await db.xeroCashCredit.create({
      data: { id: DOCUMENT, kind: "OVERPAYMENT", xeroDocumentId, xeroContactId: contactId, currencyCode: "NZD", documentDate: new Date("2026-06-01T00:00:00.000Z"), totalCents: TOTAL_CENTS, remainingCents: TOTAL_CENTS, syncedAt: new Date("2026-07-01T00:00:00.000Z") },
    });
    await linkContactTo(LEE);
    await approve(LEE, (await request(LEE, CONVERTED_CENTS)).request.id);
    expect(await convertedCents()).toBe(CONVERTED_CENTS);
  }, 60_000);

  afterEach(() => clearPauses());

  afterAll(async () => {
    try {
      if (db) await clean();
    } finally {
      override?.resetXeroClientForTests();
      role?.restore();
    }
  }, 60_000);

  it("refuses more than the $150 left when no merge is running", async () => {
    await linkContactTo(NIA);
    await expect(approve(NIA, await waitingForAll(NIA))).rejects.toThrow(ONLY_HALF_LEFT);
    expect(await convertedCents()).toBe(CONVERTED_CENTS);
  });

  it("an approval for a member outside the merge still counts the credit the merge moved", async () => {
    await linkContactTo(NIA);
    const requestId = await waitingForAll(NIA);

    const { read, merged } = await readWhileLeeIsMerged(() => approve(NIA, requestId));

    expectFulfilled(merged);
    expect(await convertedCents()).toBe(CONVERTED_CENTS);
    expect(refusal(read)).toMatch(ONLY_HALF_LEFT);
    expect((await db.adminCreditAdjustmentRequest.findUniqueOrThrow({ where: { id: requestId } })).status).toBe("PENDING");
  });

  it("a request for a member outside the merge still counts it", async () => {
    await linkContactTo(NIA);

    const { read, merged } = await readWhileLeeIsMerged(() => request(NIA, TOTAL_CENTS));

    expectFulfilled(merged);
    expect(refusal(read)).toMatch(ONLY_HALF_LEFT);
    expect(await db.adminCreditAdjustmentRequest.count({ where: { memberId: NIA } })).toBe(0);
  });

  it("the finance page still counts it", async () => {
    const { read, merged } = await readWhileLeeIsMerged(() => queue.listXeroCashCreditQueue(db));

    expectFulfilled(merged);
    expectFulfilled(read);
    const page = (read as PromiseFulfilledResult<Awaited<ReturnType<typeof queue.listXeroCashCreditQueue>>>).value;
    expect(page.rows.find((row) => row.id === DOCUMENT)?.convertibleCents).toBe(TOTAL_CENTS - CONVERTED_CENTS);
  });

  it.each([["merged away", LEE], ["merged into", MAX]])("an approval for the member being %s keeps the merge out by their credit key", async (_role, memberId) => {
    await linkContactTo(memberId);
    const requestId = await waitingForAll(memberId);

    const { read, merged } = await readWhileLeeIsMerged(() => approve(memberId, requestId));

    expect(merged).toMatchObject({ status: "rejected", reason: { code: "merge_credit_ledger_busy" } });
    expect(refusal(read)).toMatch(ONLY_HALF_LEFT);
    expect(await convertedCents()).toBe(CONVERTED_CENTS);
  });
});
