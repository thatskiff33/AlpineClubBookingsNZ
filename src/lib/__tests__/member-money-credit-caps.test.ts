/**
 * The store's member-credit checks (#4517, M5a; `INV-MONEY-054`, `INV-MONEY-055`) against a fake transaction that
 * answers what the journal already holds. Each case is one refusal a credit door must never get past; what
 * PostgreSQL itself accepts, and the race on one lot, is `member-money-credit.realdb.test.ts`.
 */
import { Prisma } from "@prisma/client";
import type { Client } from "pg";
import { describe, expect, it, vi } from "vitest";
import { assertMemberCreditLedgerLockHeld, lockMemberCreditLedger, MemberCreditLedgerLockNotHeldError } from "@/lib/member-credit-ledger-lock";
import { memberMoneyEventKeys, MemberMoneyPlanError, type MemberMoneyPlan } from "@/lib/member-money";
import { checkMemberCreditBatch, creditBatchShapeProblems, memberCreditFindings, type CreditBatchShape } from "@/lib/member-money/internal/credit-caps";
import {
  CREDIT_RESTORE_LINK_VERSION,
  planCreditApplication,
  planCreditGiveBack,
  planCreditGrant,
  planCreditMergeTransfer,
  planCreditOutsideSpend,
  planCreditRestore,
} from "@/lib/member-money/internal/credit-plan";
import { buildMemberMoneyBatch } from "@/lib/member-money/internal/plan";
import { memberMoneyTestContext } from "./support/member-money-fixtures";

const context = memberMoneyTestContext();
const booking = { bookingId: "b1", lodgeId: "l1" };
const common = { memberId: "m1", origin: "APP" as const, reason: "test" };
const built = (plan: MemberMoneyPlan) => buildMemberMoneyBatch(context, plan);

interface Journal {
  held?: boolean;
  /** Credits less debits already posted, by lot id or booking id. */
  posted?: Record<string, number>;
  /** Lot ids any member has already posted. */
  existingLots?: string[];
  /** The lot each posted receivable line names. */
  lineLots?: Record<string, string | null>;
  /** Posted application ids that are themselves reversals. */
  reversals?: string[];
  /** Applied credit row ids already restored. */
  restored?: string[];
  /** Applied credit row ids posted as forward applications on the restore's booking. */
  applied?: string[];
  /** Applied credit row ids posted as give-backs on the restore's booking. */
  giveBacks?: string[];
}

/** A transaction that answers the store's reads from `journal`, and refuses any write. */
function fakeDb(journal: Journal = {}) {
  const groupBy = vi.fn(async ({ where }: { where: { creditLotId?: string; bookingId?: string } }) => {
    const cents = journal.posted?.[where.creditLotId ?? where.bookingId ?? ""] ?? 0;
    return [{ side: cents >= 0 ? "CREDIT" : "DEBIT", _sum: { amountCents: Math.abs(cents) } }];
  });
  const db = {
    $queryRaw: vi.fn(async () => [{ held: journal.held ?? true }]),
    memberMoneyLine: {
      groupBy,
      findMany: vi.fn(async ({ where }: { where: { creditLotId?: { in: string[] }; id?: { in: string[] } } }) => {
        if (where.creditLotId) return (journal.existingLots ?? []).filter((lot) => where.creditLotId!.in.includes(lot)).map((creditLotId) => ({ creditLotId }));
        return (where.id?.in ?? []).map((id) => ({ id, creditLotId: journal.lineLots?.[id] ?? null }));
      }),
    },
    memberMoneyApplication: {
      findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
        (journal.reversals ?? []).filter((id) => where.id.in.includes(id)).map((id) => ({ id }))),
    },
    memberMoneySourceLink: {
      findMany: vi.fn(async ({ where }: { where: { sourceId: { in: string[] } } }) =>
        (journal.restored ?? []).filter((id) => where.sourceId.in.includes(id)).map((sourceId) => ({ sourceId }))),
    },
    memberMoneyEvent: {
      findMany: vi.fn(async () => [
        ...(journal.applied ?? []).map((id) => ({ eventKey: memberMoneyEventKeys.credit(id), kind: "CREDIT_APPLICATION",
          journal: { applications: [], lines: [{ id: `${id}-line` }] } })),
        ...(journal.giveBacks ?? []).map((id) => ({ eventKey: memberMoneyEventKeys.credit(id), kind: "CREDIT_APPLICATION",
          journal: { applications: [{ id: `${id}-reversal` }], lines: [{ id: `${id}-line` }] } })),
      ]),
    },
  };
  return { db: db as unknown as Prisma.TransactionClient, groupBy };
}

async function problems(plan: MemberMoneyPlan, journal: Journal = {}): Promise<readonly string[]> {
  try {
    await checkMemberCreditBatch(fakeDb(journal).db, built(plan));
  } catch (error) {
    if (error instanceof MemberMoneyPlanError) return error.problems;
    throw error;
  }
  return [];
}

const UNBOOKED = "every member-credit line of a credit application, a restore or a batch reversing an application names its booking";
const RAISING = "only a credit grant, a credit application's give-back, a restore, a reversal or a member merge's transfer puts credit on a lot";

const goodwill = (lot: string, cents = 500) => planCreditGrant({ ...common, origin: "OFFICER", rule: "R11", memberCreditId: lot, cents,
  approval: { requestId: "r", requesterId: "officer", approverId: "treasurer", reason: "goodwill" }, funding: { kind: "GOODWILL" } });
const apply = (cents: number) => planCreditApplication({ ...common, memberCreditId: "a1", booking, obligationKey: "o", slices: [{ creditLotId: "lot-a", cents }] });
const release = { applicationId: "app-1", sourceLineId: "line-1", obligationKey: "o", creditLotId: "lot-a", applicationCents: 300 };
const giveBack = (keepCents = 0, creditLotId = "lot-a") =>
  planCreditGiveBack({ ...common, memberCreditId: "g1", booking, releases: [{ ...release, creditLotId, keepCents }] });
const restore = (appliedCreditIds: string[], cents = 200) => planCreditRestore({ ...common, restoreRowId: "r1", booking, cents,
  restores: { bookingId: "b1", appliedCreditIds }, to: { account: "MEMBER_RECEIVABLE" } });

describe("checkMemberCreditBatch", () => {
  it("reads nothing for a batch that moves no member credit", async () => {
    const untouchable = new Proxy({}, { get(_t, property) { throw new Error(`read ${String(property)}`); } }) as Prisma.TransactionClient;
    const charge: MemberMoneyPlan = { kind: "ADJUSTMENT", eventKey: memberMoneyEventKeys.credit("x"), origin: "APP", reason: "r",
      source: { kind: "OFFICER_FACT", id: "x", version: "1" }, legs: [
        { type: "amount", account: "GOODWILL", side: "DEBIT", amountCents: 1, evidence: {} },
        { type: "amount", account: "EXTERNAL_CONTROL", side: "CREDIT", amountCents: 1, evidence: {} }] };
    await expect(checkMemberCreditBatch(untouchable, built(charge))).resolves.toBeUndefined();
  });

  it("refuses unless the caller holds the credited member's key", async () => {
    await expect(checkMemberCreditBatch(fakeDb({ held: false }).db, built(goodwill("lot-new")))).rejects.toBeInstanceOf(MemberCreditLedgerLockNotHeldError);
  });

  it("C5: refuses a spend its lot cannot hold, and reads only lots the batch takes from", async () => {
    expect(await problems(apply(500), { posted: { "lot-a": 499 } })).toEqual(["C5_credit_lot_cap: lot lot-a of member m1"]);
    expect(await problems(apply(500), { posted: { "lot-a": 500 } })).toEqual([]);
    const grant = fakeDb();
    await checkMemberCreditBatch(grant.db, built(goodwill("lot-new")));
    expect(grant.groupBy).not.toHaveBeenCalled();
  });

  it("C5: refuses a give-back that returns more of a booking's credit than was applied", async () => {
    const lots = { lineLots: { "line-1": "lot-a" } };
    expect(await problems(giveBack(), { ...lots, posted: { b1: -299 } }))
      .toEqual(["C5_credit_lot_cap: booking b1 would return more of member m1's credit than was applied"]);
    expect(await problems(giveBack(), { ...lots, posted: { b1: -300 } })).toEqual([]);
  });

  it("refuses a grant or restore onto a lot id already posted", async () => {
    expect(await problems(goodwill("lot-old"), { existingLots: ["lot-old"] }))
      .toEqual(["lot lot-old already has posted credit; a grant or restore creates a new lot"]);
  });

  it("holds a give-back to the lot that paid, and to forward applications", async () => {
    const applied = { posted: { b1: -300, "lot-b": 0 } };
    expect(await problems(giveBack(100), { ...applied, lineLots: { "line-1": "lot-a" } })).toEqual([]);
    expect(await problems(giveBack(0, "lot-b"), { ...applied, lineLots: { "line-1": "lot-a" } }))
      .toEqual(["a credit give-back returns credit only to the lot that paid each application it releases"]);
    expect(await problems(giveBack(), { ...applied, lineLots: { "line-1": "lot-a" }, reversals: ["app-1"] })).toEqual([
      "a credit give-back releases a forward application, never a reversal",
      "a credit give-back returns credit only to the lot that paid each application it releases",
    ]);
  });

  it("refuses an application whose receivable leg names another lot than the one it debits", async () => {
    const plan = apply(200);
    if (plan.kind === "ZERO") throw new Error("unexpected");
    const mislabelled = { ...plan, legs: plan.legs.map((leg) => (leg.account === "MEMBER_RECEIVABLE" ? { ...leg, creditLotId: "lot-z" } : leg)) };
    expect(await problems(mislabelled, { posted: { "lot-a": 200 } }))
      .toEqual(["a credit application's lot debits must equal what each lot's collections apply"]);
  });

  it("accepts a restore of posted forward applications, and refuses one already restored or never applied", async () => {
    expect(await problems(restore(["a1"]), { applied: ["a1"], posted: { b1: -300 } })).toEqual([]);
    expect(await problems(restore(["a1", "a2"]), { applied: ["a2"], restored: ["a2"], posted: { b1: -300 } })).toEqual([
      "applied credit a2 is already restored",
      "applied credit a1 is not a posted application on booking b1",
    ]);
    expect(await problems(restore(["g1"]), { giveBacks: ["g1"], posted: { b1: -300 } }))
      .toEqual(["applied credit g1 is not a posted application on booking b1"]);
  });

  it("refuses a restore with no link or no single booking, and a restore link on any other batch", async () => {
    const plan = restore(["a1"]);
    if (plan.kind === "ZERO") throw new Error("unexpected");
    expect(await problems({ ...plan, additionalSources: [] }, { posted: { b1: -300 } }))
      .toEqual(["a credit restore links the applied credit rows it restores"]);
    const unbooked = { ...plan, legs: plan.legs.map((leg) => ({ ...leg, booking: undefined })) };
    expect(await problems(unbooked)).toEqual([UNBOOKED, "a credit restore returns one member's credit on one booking"]);
    const spend = planCreditOutsideSpend({ ...common, memberCreditId: "s1", slices: [{ creditLotId: "lot-a", cents: 1 }] });
    expect(await problems({ ...spend, additionalSources: [{ kind: "CREDIT", id: "a1", version: CREDIT_RESTORE_LINK_VERSION }] }, { posted: { "lot-a": 1 } }))
      .toEqual(["only a credit restore links applied credit as restored"]);
  });
});

describe("checkMemberCreditBatch: every credit leg that a booking's cap counts names its booking (INV-MONEY-055)", () => {
  const unbookCredit = (plan: MemberMoneyPlan): MemberMoneyPlan => {
    if (plan.kind === "ZERO") throw new Error("unexpected");
    return { ...plan, legs: plan.legs.map((leg) => (leg.type === "amount" && leg.account === "MEMBER_CREDIT" ? { ...leg, booking: undefined } : leg)) };
  };
  const lots = { lineLots: { "line-1": "lot-a" } };

  it("refuses a give-back whose credit leg names no booking, so it cannot return the credit and leave the booking's sum behind", async () => {
    expect(await problems(unbookCredit(giveBack()), { ...lots, posted: { b1: -300 } })).toEqual([UNBOOKED]);
    expect(await problems(giveBack(), { ...lots, posted: { b1: -300 } })).toEqual([]);
  });

  it("refuses an application whose credit leg names no booking", async () => {
    expect(await problems(unbookCredit(apply(200)), { posted: { "lot-a": 200 } })).toEqual([UNBOOKED]);
  });

  it("refuses any other kind that reverses an application while a credit leg names no booking", async () => {
    const plan = unbookCredit(giveBack());
    if (plan.kind === "ZERO") throw new Error("unexpected");
    expect(await problems({ ...plan, kind: "ADJUSTMENT" }, { ...lots, posted: { b1: -300 } })).toContain(UNBOOKED);
  });
});

describe("checkMemberCreditBatch: kind rules for every batch that moves credit", () => {
  const lots = { lineLots: { "line-1": "lot-a" } };

  it("takes a merge transfer that moves exactly what the merged-away member's lot holds, and refuses one that moves more", async () => {
    const transfer = planCreditMergeTransfer({ fromMemberId: "m1", toMemberId: "m2", actorMemberId: "officer", lots: [{ creditLotId: "lot-a", cents: 400 }] });
    if (!transfer) throw new Error("expected a transfer");
    expect(await problems(transfer, { posted: { "lot-a": 400 } })).toEqual([]);
    expect(await problems(transfer, { posted: { "lot-a": 399 } })).toEqual(["C5_credit_lot_cap: lot lot-a of member m1"]);
  });

  it("refuses any TRANSFER that adds credit to a lot instead of moving it between members", async () => {
    const transfer = planCreditMergeTransfer({ fromMemberId: "m1", toMemberId: "m2", actorMemberId: "officer", lots: [{ creditLotId: "lot-a", cents: 400 }] });
    if (!transfer || transfer.kind === "ZERO") throw new Error("expected a transfer");
    const minted: MemberMoneyPlan = { ...transfer, legs: transfer.legs.map((leg) => (leg.side === "DEBIT" && leg.type === "amount"
      ? { ...leg, account: "EXTERNAL_CONTROL", debtor: undefined, creditLotId: undefined } : leg)) };
    expect(await problems(minted)).toEqual(["a member merge's credit transfer moves each lot's credit between members and adds none to it"]);
  });

  it("refuses an ADJUSTMENT that tops up an existing lot from goodwill", async () => {
    const plan = goodwill("lot-a");
    if (plan.kind === "ZERO") throw new Error("unexpected");
    expect(await problems({ ...plan, kind: "ADJUSTMENT" }, { existingLots: ["lot-a"] })).toEqual([RAISING]);
  });

  it("refuses an ADJUSTMENT carrying a give-back's reversal back to another lot, on both the kind and the lot rule", async () => {
    const plan = giveBack(0, "lot-b");
    if (plan.kind === "ZERO") throw new Error("unexpected");
    expect(await problems({ ...plan, kind: "ADJUSTMENT" }, { ...lots, posted: { b1: -300 } })).toEqual([
      RAISING,
      "a credit give-back returns credit only to the lot that paid each application it releases",
    ]);
  });

  it("refuses a CREDIT_APPLICATION, grant or restore with no member-credit leg", async () => {
    const plan = apply(200);
    if (plan.kind === "ZERO") throw new Error("unexpected");
    const bare: MemberMoneyPlan = { ...plan, legs: plan.legs.map((leg) => (leg.type === "amount" && leg.account === "MEMBER_CREDIT"
      ? { ...leg, account: "GOODWILL", debtor: undefined, creditLotId: undefined, booking: undefined } : leg)) };
    expect(await problems(bare)).toEqual(["a credit grant, application or restore moves member credit"]);
  });

  it("runs the lot agreement for any kind that has credit legs and applications", async () => {
    const plan = apply(200);
    if (plan.kind === "ZERO") throw new Error("unexpected");
    const mislabelled = { ...plan, kind: "ADJUSTMENT" as const,
      legs: plan.legs.map((leg) => (leg.type === "amount" && leg.account === "MEMBER_RECEIVABLE" ? { ...leg, creditLotId: "lot-z" } : leg)) };
    expect(await problems(mislabelled, { posted: { "lot-a": 200 } }))
      .toEqual(["a credit application's lot debits must equal what each lot's collections apply"]);
  });
});

describe("creditBatchShapeProblems", () => {
  const shape: CreditBatchShape = { kind: "REVERSAL", creditLines: 1, unbookedCreditLines: 1, raisingCreditLines: 1, creditMembers: 1,
    creditBookings: 0, applicationReversals: 0, restoreLinks: 0, unbalancedLots: 0 };

  it("lets a REVERSAL put credit back on a lot (an undone outside spend), but not while it reverses an application unbooked", () => {
    expect(creditBatchShapeProblems(shape)).toEqual([]);
    expect(creditBatchShapeProblems({ ...shape, applicationReversals: 1 }).map((p) => p.message)).toEqual([UNBOOKED]);
  });

  it("lets a member merge's TRANSFER put the merged-away member's lot on the survivor, and no other unlisted kind (#4517, M5c)", () => {
    expect(creditBatchShapeProblems({ ...shape, kind: "TRANSFER", creditLines: 2, creditMembers: 2 })).toEqual([]);
    expect(creditBatchShapeProblems({ ...shape, kind: "FEE" }).map((p) => p.message)).toEqual([RAISING]);
  });

  it("tags each problem with the finding the verifier reports", () => {
    expect(creditBatchShapeProblems({ ...shape, kind: "CREDIT_RESTORE", creditBookings: 1, unbookedCreditLines: 0 }))
      .toEqual([{ finding: "restore_without_application", message: "a credit restore links the applied credit rows it restores" }]);
    expect(creditBatchShapeProblems({ ...shape, kind: "ADJUSTMENT" })).toEqual([{ finding: "credit_batch_shape", message: RAISING }]);
  });
});

describe("memberCreditFindings", () => {
  it("decides the verifier's findings with the store's rules from the facts SQL reads", async () => {
    const query = vi.fn<(sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>>(async (sql) => {
      if (sql.includes("'lot' AS per")) {
        return { rows: [
          { per: "lot", memberId: "m1", key: "lot-a", side: "CREDIT", cents: "100" }, { per: "lot", memberId: "m1", key: "lot-a", side: "DEBIT", cents: "150" },
          { per: "lot", memberId: "m1", key: "lot-b", side: "CREDIT", cents: "100" },
          { per: "booking", memberId: "m1", key: "b1", side: "DEBIT", cents: "100" }, { per: "booking", memberId: "m1", key: "b1", side: "CREDIT", cents: "200" },
        ] };
      }
      if (sql.includes('AS "creditLines"')) {
        return { rows: [{ journalId: "j-adj", kind: "ADJUSTMENT", creditLines: 1, unbookedCreditLines: 1, raisingCreditLines: 1, creditMembers: 1,
          creditBookings: 0, applicationReversals: 1, restoreLinks: 0, unbalancedLots: 0 }] };
      }
      if (sql.includes('AS "onRestoreBooking"')) {
        return { rows: [
          { journalId: "j-r", appliedId: "a1", kind: "CREDIT_APPLICATION", giveBack: false, onRestoreBooking: true },
          { journalId: "j-r", appliedId: "g1", kind: "CREDIT_APPLICATION", giveBack: true, onRestoreBooking: true },
          { journalId: "j-r", appliedId: "x1", kind: "CREDIT_APPLICATION", giveBack: false, onRestoreBooking: false },
          { journalId: "j-r", appliedId: "n1", kind: null, giveBack: false, onRestoreBooking: false },
        ] };
      }
      return { rows: [] };
    });
    expect(await memberCreditFindings({ query } as unknown as Client)).toEqual([
      { identity: "m1:lot-a", problem: "credit_lot_overdrawn" },
      { identity: "m1:b1", problem: "restore_without_application" },
      { identity: "j-adj", problem: "credit_batch_shape" },
      { identity: "j-r:g1", problem: "restore_without_application" },
      { identity: "j-r:x1", problem: "restore_without_application" },
      { identity: "j-r:n1", problem: "restore_without_application" },
    ]);
    expect(query.mock.calls.map(([, params]) => params)).toEqual([undefined,
      [CREDIT_RESTORE_LINK_VERSION, ["CREDIT_GRANT", "CREDIT_APPLICATION", "CREDIT_RESTORE"]], [CREDIT_RESTORE_LINK_VERSION, "credit:"]]);
  });
});

describe("the member credit-ledger key", () => {
  it("is taken in the one namespace and inspected without being taken", async () => {
    const executeRaw = vi.fn<(...args: unknown[]) => Promise<number>>(async () => 1);
    await lockMemberCreditLedger("m1", { $executeRaw: executeRaw } as unknown as Prisma.TransactionClient);
    const [lockSql, ...lockValues] = executeRaw.mock.calls[0] ?? [];
    expect(Prisma.sql(lockSql as TemplateStringsArray, ...(lockValues as Prisma.Sql[])).values).toEqual(["member-credit-ledger", "m1"]);
    const queryRaw = vi.fn<(query: TemplateStringsArray, ...values: Prisma.Sql[]) => Promise<Array<{ held: boolean }>>>(
      async () => [{ held: true }],
    );
    await expect(assertMemberCreditLedgerLockHeld({ $queryRaw: queryRaw } as unknown as Prisma.TransactionClient, "m1", "test")).resolves.toBeUndefined();
    // The inspection must bind the same namespace and member id the acquire locks, or a held key reads as absent.
    const [query, ...values] = queryRaw.mock.calls[0]!;
    const inspected = Prisma.sql(query, ...values);
    expect(inspected.values).toEqual(["member-credit-ledger", "m1"]);
    expect(inspected.sql).toContain("hashtext(?)");
    const refused = { $queryRaw: vi.fn(async () => [{ held: false }]) } as unknown as Prisma.TransactionClient;
    await expect(assertMemberCreditLedgerLockHeld(refused, "m1", "test")).rejects.toMatchObject({ memberId: "m1", context: "test" });
  });
});
