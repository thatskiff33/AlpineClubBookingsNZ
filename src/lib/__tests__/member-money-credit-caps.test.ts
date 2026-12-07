/**
 * The store's member-credit checks (#4517, M5a; `INV-MONEY-054`, `INV-MONEY-055`) against a fake transaction that
 * answers what the journal already holds. Each case is one refusal a credit door must never get past; what
 * PostgreSQL itself accepts, and the race on one lot, is `member-money-credit.realdb.test.ts`.
 */
import type { Prisma } from "@prisma/client";
import type { Client } from "pg";
import { describe, expect, it, vi } from "vitest";
import { assertMemberCreditLedgerLockHeld, lockMemberCreditLedger, MemberCreditLedgerLockNotHeldError } from "@/lib/member-credit-ledger-lock";
import { memberMoneyEventKeys, MemberMoneyPlanError, type MemberMoneyPlan } from "@/lib/member-money";
import { checkMemberCreditBatch, memberCreditFindings } from "@/lib/member-money/internal/credit-caps";
import {
  CREDIT_RESTORE_LINK_VERSION,
  planCreditApplication,
  planCreditGiveBack,
  planCreditGrant,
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
      findMany: vi.fn(async () => (journal.applied ?? []).map((id) => ({ eventKey: memberMoneyEventKeys.credit(id) }))),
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
  });

  it("refuses a restore with no link or no single booking, and a restore link on any other batch", async () => {
    const plan = restore(["a1"]);
    if (plan.kind === "ZERO") throw new Error("unexpected");
    expect(await problems({ ...plan, additionalSources: [] }, { posted: { b1: -300 } }))
      .toEqual(["a credit restore links the applied credit rows it restores"]);
    const unbooked = { ...plan, legs: plan.legs.map((leg) => ({ ...leg, booking: undefined })) };
    expect(await problems(unbooked)).toEqual(["a credit restore returns one member's credit on one booking"]);
    const spend = planCreditOutsideSpend({ ...common, memberCreditId: "s1", slices: [{ creditLotId: "lot-a", cents: 1 }] });
    expect(await problems({ ...spend, additionalSources: [{ kind: "CREDIT", id: "a1", version: CREDIT_RESTORE_LINK_VERSION }] }, { posted: { "lot-a": 1 } }))
      .toEqual(["only a credit restore links applied credit as restored"]);
  });
});

describe("memberCreditFindings", () => {
  it("returns the verifier's credit findings as rows, asking with the restore link's version and the credit key prefix", async () => {
    const query = vi.fn<(sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>>(async () => ({ rows: [{ identity: "m1:lot-a", problem: "credit_lot_overdrawn" }] }));
    expect(await memberCreditFindings({ query } as unknown as Client)).toEqual([{ identity: "m1:lot-a", problem: "credit_lot_overdrawn" }]);
    expect(query.mock.calls[0]?.[1]).toEqual([CREDIT_RESTORE_LINK_VERSION, "credit:"]);
  });
});

describe("the member credit-ledger key", () => {
  it("is taken in the one namespace and inspected without being taken", async () => {
    const executeRaw = vi.fn<(...args: unknown[]) => Promise<number>>(async () => 1);
    await lockMemberCreditLedger("m1", { $executeRaw: executeRaw } as unknown as Prisma.TransactionClient);
    expect(executeRaw.mock.calls[0]?.slice(1)).toEqual(["member-credit-ledger", "m1"]);
    const held = (answer: boolean) => ({ $queryRaw: vi.fn(async () => [{ held: answer }]) }) as unknown as Prisma.TransactionClient;
    await expect(assertMemberCreditLedgerLockHeld(held(true), "m1", "test")).resolves.toBeUndefined();
    await expect(assertMemberCreditLedgerLockHeld(held(false), "m1", "test")).rejects.toMatchObject({ memberId: "m1", context: "test" });
  });
});
