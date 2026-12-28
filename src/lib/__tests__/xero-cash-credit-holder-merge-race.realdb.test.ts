/**
 * ALP-1212 (`INV-PAY-173`, `INV-LOCK-001`): a member merge that commits while
 * the credit converted from one Xero overpayment is being read, against real
 * PostgreSQL and the stateful Xero fake. The loader reads who holds that credit
 * and then those members' lots, so a merge between the two moves a lot to a
 * member the first read did not name. The document's advisory key does not keep
 * a merge out: a merge takes only its two members' credit keys. So the holders
 * are read again after the lots, and the same money is never converted twice.
 * The own-money grants that hold a document's money back, and what was deducted
 * from each one's own credit, are two more reads by member id with the same
 * remedy: their cases follow the holders' ones.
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

const { BETWEEN_READS, BEFORE_COUNT, GRANTS_READ, OWN_LOTS_READ, beforeEveryRead } = vi.hoisted(() => ({
  BETWEEN_READS: "holders-read-lots-not-read",
  BEFORE_COUNT: "grants-read-credit-not-counted",
  GRANTS_READ: "grants-counted-deductions-not-read",
  OWN_LOTS_READ: "grant-members-lots-read-deductions-not-read",
  /** What a case runs at every pass through a slot, where `pauseIn` stops at the first alone. */
  beforeEveryRead: new Map<string, () => Promise<unknown>>(),
}));
/** The pause between the loader's two reads: the holders are known, their lots are not read yet. */
vi.mock("@/lib/xero-applied-credit-lots", async (importOriginal) => {
  const real = (await importOriginal()) as typeof import("@/lib/xero-applied-credit-lots");
  return {
    ...real,
    loadFreeCreditLots: async (...args: Parameters<typeof real.loadFreeCreditLots>) => {
      await beforeEveryRead.get(BETWEEN_READS)?.();
      await (await import("./support/member-merge-race")).pauseIn(BETWEEN_READS, args[0]);
      return real.loadFreeCreditLots(...args);
    },
  };
});
/**
 * Two pauses in the earlier grants' read. At `GRANTS_READ` the grants are known and their members' credit rows counted,
 * and none of those rows is read. At `OWN_LOTS_READ` those members' lots are read, as the first of their credit, and the deductions from it are not.
 */
vi.mock("@/lib/xero-cash-credit-grant-deductions", async (importOriginal) => {
  const real = (await importOriginal()) as typeof import("@/lib/xero-cash-credit-grant-deductions");
  return {
    ...real,
    grantOwnDeductions: async (...[tx, grants]: Parameters<typeof real.grantOwnDeductions>) => {
      const { gate, pauseIn } = await import("./support/member-merge-race");
      await beforeEveryRead.get(GRANTS_READ)?.();
      await pauseIn(GRANTS_READ, tx);
      const { findMany, groupBy } = tx.memberCredit;
      const lotsRead = gate();
      const afterLots = <A extends unknown[], R>(read: (...args: A) => R) => async (...args: A) => { await lotsRead.opened; return read(...args); };
      const memberCredit = {
        // The lots are the one read of positive rows; every grant here is on neither a note nor a receipt.
        findMany: async (args: NonNullable<Parameters<typeof findMany>[0]>) => {
          if (typeof args.where?.amountCents !== "object" || !("gt" in args.where.amountCents)) return afterLots(findMany)(args);
          const lots = await findMany(args);
          await pauseIn(OWN_LOTS_READ, tx);
          lotsRead.open();
          return lots;
        },
        groupBy: afterLots(groupBy as (...args: unknown[]) => unknown),
      };
      const paused = new Proxy(tx, { get: (target, key) => key === "memberCredit" ? memberCredit : Reflect.get(target, key) });
      return real.grantOwnDeductions(paused, grants);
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
/** Two more to merge into, for the cases with a merge at every read. */
const KIM = `${P}-kim`;
const OLA = `${P}-ola`;
const PEOPLE = [LEE, MAX, NIA, KIM, OLA, REQUESTER, OFFICER];
const DOCUMENT = `${P}-document`;
const LEE_GRANT = `${P}-lee-grant`;
const NIA_GRANT = `${P}-nia-grant`;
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
    await db.adminCreditAdjustmentRequest.deleteMany({ where: { memberId: { in: PEOPLE }, overlapGrantRequestId: { not: null } } });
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
  /** A conversion of this much of the overpayment left waiting, as one made before Lee's credit existed would be. */
  const waitingFor = async (memberId: string, amountCents: number) =>
    (await db.adminCreditAdjustmentRequest.create({
      data: { memberId, amountCents, description: "Overpaid subscription", idempotencyKey: `${P}-waiting-${memberId}`, requestedById: REQUESTER, xeroCashCreditId: DOCUMENT },
    })).id;
  const waitingForAll = (memberId: string) => waitingFor(memberId, TOTAL_CENTS);

  const convertedCents = async () =>
    (await db.memberCredit.aggregate({ where: { xeroCashCreditId: DOCUMENT }, _sum: { amountCents: true } }))._sum.amountCents ?? 0;
  const balance = async (memberId: string) =>
    (await db.memberCredit.aggregate({ where: { memberId }, _sum: { amountCents: true } }))._sum.amountCents ?? 0;
  const statusOf = async (requestId: string) => (await db.adminCreditAdjustmentRequest.findUniqueOrThrow({ where: { id: requestId } })).status;

  /** An approved request and the credit it wrote, as an earlier release or an earlier day left them. */
  async function decided(id: string, memberId: string, amountCents: number, on: string, names: { overlapGrantRequestId?: string } = {}) {
    const at = new Date(`${on}T00:00:00.000Z`);
    const named = names.overlapGrantRequestId ? { ...names, overlapXeroCashCreditId: DOCUMENT } : {};
    await db.adminCreditAdjustmentRequest.create({
      data: { id, memberId, amountCents, description: "The transfer of 1 June", idempotencyKey: id, requestedById: REQUESTER, status: "APPROVED", reviewedById: OFFICER, reviewedAt: at, createdAt: at, ...(amountCents > 0 ? { grantAccount: "MEMBER_OWN_MONEY" as const } : {}), ...named },
    });
    await db.memberCredit.create({
      data: { memberId, amountCents, type: "ADMIN_ADJUSTMENT", description: "The transfer of 1 June", approvalRequestId: id, createdAt: at, ...(names.overlapGrantRequestId ? { xeroCashCreditId: DOCUMENT } : {}) },
    });
  }
  /** Lee's older $100 own-money grant for the same money, answered by a $100 deduction of Lee's credit from the overpayment. */
  async function leesGrantAnsweredByNamedDeduction() {
    await decided(LEE_GRANT, LEE, 10_000, "2026-06-10");
    await decided(`${P}-lee-named`, LEE, -10_000, "2026-06-11", { overlapGrantRequestId: LEE_GRANT });
  }
  /** An officer deducts from the member's own credit, naming no duplicate. */
  async function deductOwn(memberId: string, cents: number) {
    const { request: asked } = await credit.createAdminAdjustmentRequest(memberId, -cents, "Credited twice", REQUESTER, `${P}-own-${memberId}`, null);
    await approve(memberId, asked.id);
  }

  /** `reading` stopped at `slot` while `loser` is merged into `master`. */
  const readWhileMerged = async <T,>(reading: () => Promise<T>, slot: string, master: string, loser: string) => {
    const merge = await previewMerge(master, loser, OFFICER);
    const { first, held, arrived } = await firstStandWhilePaused(db, slot, reading, merge, { label: "the merge" });
    expect(first).toBe("settled");
    return { read: held as PromiseSettledResult<T>, merged: arrived };
  };
  const readWhileLeeIsMerged = <T,>(reading: () => Promise<T>) => readWhileMerged(reading, BETWEEN_READS, MAX, LEE);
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

  afterEach(() => {
    clearPauses();
    beforeEveryRead.clear();
  });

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

  /**
   * Nia, whose overpayment it is now, has a $200 own-money grant and $50 converted, and an officer asked to deduct that
   * $50 as her grant's duplicate. Then Lee's grant was deducted from Lee's own credit too, so nothing reads as credited
   * twice any more and the waiting deduction is to be refused.
   */
  async function niasDeductionWaits() {
    await leesGrantAnsweredByNamedDeduction();
    await linkContactTo(NIA);
    await approve(NIA, (await request(NIA, 5_000)).request.id);
    await decided(NIA_GRANT, NIA, 20_000, "2026-06-20");
    const { request: asked } = await credit.createAdminAdjustmentRequest(NIA, -5_000, "Credited twice", REQUESTER, `${P}-nia-named`, { duplicateDeduction: { grantRequestId: NIA_GRANT, xeroCashCreditId: DOCUMENT } });
    await deductOwn(LEE, 10_000);
    expect(await balance(NIA)).toBe(25_000);
    return asked.id;
  }

  it("refuses a deduction of Nia's credit when Lee's own deduction already answered the duplicate, with no merge running", async () => {
    const requestId = await niasDeductionWaits();
    await expect(approve(NIA, requestId)).rejects.toThrow(/There is nothing to deduct/);
    expect(await balance(NIA)).toBe(25_000);
  });

  it.each([["the grants are read and counted", GRANTS_READ], ["Lee's lots are read", OWN_LOTS_READ]])("still refuses it when Lee, whose key it does not hold, is merged away once %s", async (_when, slot) => {
    const requestId = await niasDeductionWaits();

    const { read, merged } = await readWhileMerged(() => approve(NIA, requestId), slot, MAX, LEE);

    expectFulfilled(merged);
    expect(refusal(read)).toMatch(/There is nothing to deduct/);
    expect(await statusOf(requestId)).toBe("PENDING");
    expect(await balance(NIA)).toBe(25_000);
  });

  it("a conversion never takes the merged-away member's deduction for one from the survivor's grant", async () => {
    // Max's own older $100, all deducted again: it answers nothing of Lee's grant, before the merge or after it.
    await decided(`${P}-max-credit`, MAX, 10_000, "2026-05-01");
    await leesGrantAnsweredByNamedDeduction();
    await deductOwn(MAX, 10_000);
    await linkContactTo(NIA);
    const requestId = await waitingFor(NIA, 25_000);

    const { read, merged } = await readWhileMerged(() => approve(NIA, requestId), OWN_LOTS_READ, LEE, MAX);

    expectFulfilled(merged);
    // $300 less Lee's $150 and the $100 the named deduction holds back until finance resolves it.
    expect(refusal(read)).toMatch(/Only \$150\.00 of this overpayment can be converted/);
    expect(await convertedCents()).toBe(CONVERTED_CENTS - 10_000);
  });

  it("the finance page counts the grant a merge brings to the contact's member before their credit is counted", async () => {
    // Max's later $100 grant was deducted again. Once it is Lee's, that deduction answers Lee's older grant and Max's still holds back $100.
    await decided(LEE_GRANT, LEE, 10_000, "2026-06-10");
    await decided(`${P}-max-grant`, MAX, 10_000, "2026-06-20");
    await deductOwn(MAX, 10_000);
    const { pauseIn } = await import("./support/member-merge-race");
    // The count is the one grouped read of credit rows that asks for `_count`.
    const groupBy = async (args: { _count?: unknown }) => {
      if (args._count) await pauseIn(BEFORE_COUNT, db);
      return (db.memberCredit.groupBy as (args: unknown) => unknown)(args);
    };
    const memberCredit = new Proxy(db.memberCredit, { get: (target, key) => key === "groupBy" ? groupBy : Reflect.get(target, key) });
    const paused = new Proxy(db, { get: (target, key) => key === "memberCredit" ? memberCredit : Reflect.get(target, key) });
    const room = async (reader: typeof db) => (await queue.listXeroCashCreditQueue(reader)).rows.find((row) => row.id === DOCUMENT)?.convertibleCents;
    expect(await room(db)).toBe(5_000);

    const { read, merged } = await readWhileMerged(() => room(paused), BEFORE_COUNT, LEE, MAX);

    expectFulfilled(merged);
    expect(read).toEqual({ status: "fulfilled", value: 5_000 });
    expect(await room(db)).toBe(5_000);
  });

  it.each([["the holders", BETWEEN_READS], ["the earlier grants", GRANTS_READ]])("a merge at every read of %s refuses the approval to try again, and changes nothing", async (_what, slot) => {
    await leesGrantAnsweredByNamedDeduction();
    await linkContactTo(NIA);
    const requestId = await waitingForAll(NIA);
    const state = async () => ({
      request: await db.adminCreditAdjustmentRequest.findUniqueOrThrow({ where: { id: requestId } }),
      credits: await db.memberCredit.count({ where: { memberId: { in: PEOPLE } } }),
      converted: await convertedCents(),
      audited: await db.auditLog.count({ where: { OR: [{ targetId: NIA }, { memberId: NIA }] } }),
    });
    const before = await state();
    expect(before.request.status).toBe("PENDING");
    const chain = [LEE, MAX, KIM, OLA];
    let merges = 0;
    beforeEveryRead.set(slot, async () => {
      const [loser, master] = chain.slice(merges, merges + 2);
      merges += 1;
      await (await previewMerge(master!, loser!, OFFICER))();
    });

    await expect(approve(NIA, requestId)).rejects.toThrow("Credit from this Xero overpayment or prepayment kept changing while it was read. Try again shortly.");

    expect(merges).toBe(3);
    expect(await state()).toEqual(before);
    // Once the merges stop, the same request is judged on what the document has left.
    beforeEveryRead.clear();
    await expect(approve(NIA, requestId)).rejects.toThrow(/Only \$150\.00 of this overpayment can be converted/);
  });
});
