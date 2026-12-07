/**
 * The member-credit engine against real PostgreSQL (#4517, Ledger M5a), as the INSERT/SELECT-only application role:
 * the store's lot caps (C5, `INV-MONEY-054`), its member credit-ledger key assert (`INV-LOCK-001`), restores linked
 * to their applications (`INV-MONEY-055`) and the verifier's credit findings. No door posts credit yet, so the
 * plans are posted directly, under the key a door will hold. Ordinary Vitest runs skip the file; CI's
 * real-PostgreSQL jobs run it in a scratch database of its own.
 */
import type { Prisma, PrismaClient } from "@prisma/client";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { lockMemberCreditLedger, MemberCreditLedgerLockNotHeldError } from "@/lib/member-credit-ledger-lock";
import { memberMoneyEventKeys as keys, postMemberMoneyEvent, verifyMemberMoneyJournal, type MemberMoneyPlan } from "@/lib/member-money";
import {
  CREDIT_RESTORE_LINK_VERSION,
  planCreditApplication,
  planCreditGiveBack,
  planCreditGrant,
  planCreditRestore,
  type CreditLotSlice,
} from "@/lib/member-money/internal/credit-plan";
import {
  bookingChargePlan,
  createMemberMoneyScratchDatabase,
  MEMBER_MONEY_SCRATCH_HOOK_TIMEOUT_MS,
  memberMoneyTestContext,
  type MemberMoneyScratchDatabase,
} from "./support/member-money-fixtures";
import { runEveryTeardownStep } from "./support/teardown-steps";

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const context = memberMoneyTestContext();
const MEMBER = "m4517";
const OTHER = "m4517-other";
const LODGE = "l4517";
const common = { memberId: MEMBER, origin: "APP" as const, reason: "test" };
let scratch: MemberMoneyScratchDatabase;
let prisma: PrismaClient;
let app: Client;

const bookingOf = (bookingId: string) => ({ bookingId, lodgeId: LODGE });
const chargeKey = (bookingId: string) => `${keys.bookingCharge(bookingId)}:obligation`;

/** As a credit door will post: holding the member's credit-ledger key (or `lockAs`'s) first. */
const post = (plan: MemberMoneyPlan, { lockAs = MEMBER as string | null, ctx = context } = {}) =>
  prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    if (lockAs !== null) await lockMemberCreditLedger(lockAs, tx);
    return postMemberMoneyEvent(tx, ctx, plan);
  });

async function chargedBooking(bookingId: string, grossCents: number) {
  await scratch.owner.query(`INSERT INTO "Booking" VALUES ($1, $2)`, [bookingId, LODGE]);
  await scratch.owner.query(`INSERT INTO "Payment" VALUES ($1, $2)`, [`payment-${bookingId}`, bookingId]);
  await post(bookingChargePlan({ eventKey: keys.bookingCharge(bookingId), debtor: { kind: "MEMBER", memberId: MEMBER }, grossCents,
    booking: bookingOf(bookingId) }), { lockAs: null });
}

const goodwill = (lot: string, cents: number) => planCreditGrant({ ...common, origin: "OFFICER", rule: "R11", memberCreditId: lot, cents,
  approval: { requestId: `req-${lot}`, requesterId: "officer", approverId: "treasurer", reason: "goodwill" }, funding: { kind: "GOODWILL" } });
const apply = (row: string, bookingId: string, slices: CreditLotSlice[]) =>
  planCreditApplication({ ...common, memberCreditId: row, booking: bookingOf(bookingId), obligationKey: chargeKey(bookingId), slices });
const restore = (row: string, bookingId: string, appliedCreditIds: string[], cents: number) => planCreditRestore({
  ...common, restoreRowId: row, booking: bookingOf(bookingId), cents, restores: { bookingId, appliedCreditIds }, to: { account: "MEMBER_RECEIVABLE" } });

/** Credits less debits on one lot, as the journal holds it. */
async function lotCents(creditLotId: string) {
  const lines = await prisma.memberMoneyLine.findMany({ where: { account: "MEMBER_CREDIT", creditLotId }, select: { side: true, amountCents: true } });
  return lines.reduce((sum, line) => sum + (line.side === "CREDIT" ? line.amountCents : -line.amountCents), 0);
}

async function creditFindings() {
  await app.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    const { findings } = await verifyMemberMoneyJournal(app, scratch.roles.app);
    return findings.filter((f) => f.problem === "credit_lot_overdrawn" || f.problem === "restore_without_application");
  } finally { await app.query("ROLLBACK"); }
}

(RUN ? describe : describe.skip)("member-credit engine against real PostgreSQL (#4517, M5a)", () => {
  beforeAll(async () => {
    scratch = await createMemberMoneyScratchDatabase(process.env.CONCURRENCY_RACE_DATABASE_URL ?? "", "member money M5a");
    await scratch.owner.query(`INSERT INTO "Lodge" VALUES ($1)`, [LODGE]);
    const { PrismaClient: Prisma } = await import("@prisma/client");
    const { createPrismaPgAdapter } = await import("@/lib/prisma-adapter");
    prisma = new Prisma({ adapter: createPrismaPgAdapter(scratch.appUrl) });
    app = new Client({ connectionString: scratch.appUrl });
    await app.connect();
  }, MEMBER_MONEY_SCRATCH_HOOK_TIMEOUT_MS);

  afterAll(() => runEveryTeardownStep("member-money-credit.realdb", [
    { what: "disconnect the application Prisma client", run: () => prisma?.$disconnect() },
    { what: "end the application connection", run: () => app?.end() },
    { what: "drop the scratch database", run: () => scratch?.drop() },
  ]), MEMBER_MONEY_SCRATCH_HOOK_TIMEOUT_MS);

  it("refuses a credit batch without the member's key, and another member's key does not pass", async () => {
    await expect(post(goodwill("lot-unlocked", 100), { lockAs: null })).rejects.toBeInstanceOf(MemberCreditLedgerLockNotHeldError);
    await expect(post(goodwill("lot-unlocked", 100), { lockAs: OTHER })).rejects.toBeInstanceOf(MemberCreditLedgerLockNotHeldError);
    expect(await prisma.memberMoneyEvent.count({ where: { eventKey: keys.credit("lot-unlocked") } })).toBe(0);
    await post(goodwill("lot-unlocked", 100));
    expect(await lotCents("lot-unlocked")).toBe(100);
  });

  it("refuses an application that would take a lot below zero (C5)", async () => {
    await chargedBooking("b-over", 1000);
    await post(goodwill("lot-over", 600));
    await expect(post(apply("apply-over", "b-over", [{ creditLotId: "lot-over", cents: 601 }]))).rejects.toThrow(/C5_credit_lot_cap: lot lot-over/);
    await post(apply("apply-fits", "b-over", [{ creditLotId: "lot-over", cents: 600 }]));
    expect(await lotCents("lot-over")).toBe(0);
  });

  it("two concurrent applications of one lot: the member key serialises them and the cap holds", async () => {
    await chargedBooking("b-race", 1000);
    await post(goodwill("lot-race", 600));
    const results = await Promise.allSettled([
      post(apply("apply-race-1", "b-race", [{ creditLotId: "lot-race", cents: 400 }])),
      post(apply("apply-race-2", "b-race", [{ creditLotId: "lot-race", cents: 400 }])),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(String((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason)).toMatch(/C5_credit_lot_cap/);
    expect(await lotCents("lot-race")).toBe(200);
  });

  it("an R01 charge wholly paid by an R10 application leaves the booking at zero with no RECEIPT (#4362 section 9)", async () => {
    await chargedBooking("b-4362", 500);
    await post(goodwill("lot-4362-a", 300));
    await post(goodwill("lot-4362-b", 300));
    await post(apply("apply-4362", "b-4362", [{ creditLotId: "lot-4362-b", cents: 300 }, { creditLotId: "lot-4362-a", cents: 200 }]));
    const receivable = await prisma.memberMoneyLine.findMany({ where: { bookingId: "b-4362", account: "MEMBER_RECEIVABLE" }, select: { side: true, amountCents: true } });
    expect(receivable.reduce((sum, l) => sum + (l.side === "DEBIT" ? l.amountCents : -l.amountCents), 0)).toBe(0);
    expect(await prisma.memberMoneyEvent.count({ where: { kind: "RECEIPT", journal: { lines: { some: { bookingId: "b-4362" } } } } })).toBe(0);
    expect(await prisma.memberMoneyApplication.aggregate({ where: { obligation: { obligationKey: chargeKey("b-4362") } }, _sum: { amountCents: true } }))
      .toEqual({ _sum: { amountCents: 500 } });
    expect([await lotCents("lot-4362-a"), await lotCents("lot-4362-b")]).toEqual([100, 0]);
  });

  it("a give-back reverses the named application exactly, to the lot that paid it, and cannot return more than was applied", async () => {
    await chargedBooking("b-give", 400);
    await post(goodwill("lot-give", 400));
    const applied = await post(apply("apply-give", "b-give", [{ creditLotId: "lot-give", cents: 400 }]));
    const application = await prisma.memberMoneyApplication.findFirstOrThrow({ where: { journalId: applied.journalId },
      select: { id: true, sourceLineId: true } });
    const release = { applicationId: application.id, sourceLineId: application.sourceLineId, obligationKey: chargeKey("b-give"), creditLotId: "lot-give", applicationCents: 400 };
    await post(goodwill("lot-give-other", 400));
    await expect(post(planCreditGiveBack({ ...common, memberCreditId: "give-wrong-lot", booking: bookingOf("b-give"),
      releases: [{ ...release, creditLotId: "lot-give-other", keepCents: 0 }] }))).rejects.toThrow(/returns credit only to the lot that paid/);
    await post(planCreditGiveBack({ ...common, memberCreditId: "give-1", booking: bookingOf("b-give"), releases: [{ ...release, keepCents: 150 }] }));
    expect(await lotCents("lot-give")).toBe(250);
    // Only 150 is still applied to the booking, so giving back the whole 400 again is refused before the
    // application's own check (that it is already reversed) is reached.
    await expect(post(planCreditGiveBack({ ...common, memberCreditId: "give-2", booking: bookingOf("b-give"), releases: [{ ...release, keepCents: 0 }] })))
      .rejects.toThrow(/C5_credit_lot_cap: booking b-give/);
  });

  describe("restores", () => {
    const BOOKING = "b-restore";
    beforeAll(async () => {
      await chargedBooking(BOOKING, 900);
      await post(goodwill("lot-restore", 900));
      for (const row of ["applied-1", "applied-2", "applied-3"]) await post(apply(row, BOOKING, [{ creditLotId: "lot-restore", cents: 300 }]));
    });

    it("restores before, on and after 8 Jul are each a CREDIT_RESTORE on a new lot, linked to the rows they restore (#3879)", async () => {
      const dated = [["restore-7", "applied-1", "2026-07-07T00:00:00.000Z"], ["restore-8", "applied-2", "2026-07-08T00:00:00.000Z"],
        ["restore-9", "applied-3", "2026-07-09T00:00:00.000Z"]] as const;
      for (const [row, appliedId, at] of dated) {
        await post(restore(row, BOOKING, [appliedId], row === "restore-8" ? 150 : 300), { ctx: memberMoneyTestContext({ effectiveAt: at }) });
        const event = await prisma.memberMoneyEvent.findUniqueOrThrow({ where: { eventKey: keys.creditRestore(row) },
          select: { kind: true, effectiveDate: true, journal: { select: { sources: { where: { sourceVersion: CREDIT_RESTORE_LINK_VERSION }, select: { sourceKind: true, sourceId: true } } } } } });
        expect(event.kind).toBe("CREDIT_RESTORE");
        expect(event.effectiveDate.toISOString().slice(0, 10)).toBe(at.slice(0, 10));
        expect(event.journal?.sources).toEqual([{ sourceKind: "CREDIT", sourceId: appliedId }]);
      }
      expect([await lotCents("restore-7"), await lotCents("restore-8"), await lotCents("restore-9")]).toEqual([300, 150, 300]);
    });

    it("a partial restore is not a full reversal: the application stays posted and unreversed", async () => {
      const applied = await prisma.memberMoneyEvent.findUniqueOrThrow({ where: { eventKey: keys.credit("applied-2") },
        select: { journal: { select: { reversedBy: true, applications: { select: { id: true } } } } } });
      expect(applied.journal?.reversedBy).toBeNull();
      expect(await prisma.memberMoneyApplication.count({ where: { reversesApplicationId: applied.journal!.applications[0]!.id } })).toBe(0);
      expect(await lotCents("lot-restore")).toBe(0);
    });

    it("refuses a second restore of one applied row, an unposted, give-back or other booking's application, a reused lot (any member's), and more than was applied", async () => {
      await expect(post(restore("restore-again", BOOKING, ["applied-2"], 100))).rejects.toThrow(/applied credit applied-2 is already restored/);
      await expect(post(restore("restore-ghost", BOOKING, ["never-applied"], 100))).rejects.toThrow(/is not a posted application on booking b-restore/);
      await expect(post(restore("restore-elsewhere", BOOKING, ["apply-fits"], 100))).rejects.toThrow(/is not a posted application on booking b-restore/);
      await expect(post(restore("restore-give-back", "b-give", ["give-1"], 100))).rejects.toThrow(/applied credit give-1 is not a posted application on booking b-give/);
      await expect(post(restore("lot-restore", BOOKING, ["applied-1"], 100))).rejects.toThrow(/lot lot-restore already has posted credit/);
      await expect(post(planCreditGrant({ ...common, memberId: OTHER, origin: "OFFICER", rule: "R11", memberCreditId: "restore-7", cents: 100,
        approval: { requestId: "req-other", requesterId: "officer", approverId: "treasurer", reason: "goodwill" }, funding: { kind: "GOODWILL" } }),
      { lockAs: OTHER })).rejects.toThrow(/lot restore-7 already has posted credit/);
      await chargedBooking("b-small", 100);
      await post(goodwill("lot-small", 100));
      await post(apply("applied-small", "b-small", [{ creditLotId: "lot-small", cents: 100 }]));
      await expect(post(restore("restore-big", "b-small", ["applied-small"], 101))).rejects.toThrow(/C5_credit_lot_cap: booking b-small/);
    });
  });

  it("the verifier finds nothing in what the engine posted, and flags a seeded overdrawn lot and an unlinked restore", async () => {
    expect(await creditFindings()).toEqual([]);
    const { rows: [{ effectiveAt, effectiveDate }] } = await scratch.owner.query(`SELECT "effectiveAt", "effectiveDate" FROM "MemberMoneyEvent" LIMIT 1`);
    // Seeded past the store as raw rows: the database's own batch checks accept both, so only the verifier sees them.
    const seed = async (id: string, kind: string, legs: [string, string, string | null][]) => {
      await app.query("BEGIN");
      try {
        await app.query(`INSERT INTO "MemberMoneyEvent" (id,"eventKey",kind,origin,"sourceKind","sourceIdentity","sourceVersion","payloadHash",reason,"effectiveAt","effectiveDate")
          VALUES ($1,$1,$2,'APP','CREDIT',$1,'1',repeat('c',64),'seeded',$3,$4)`, [id, kind, effectiveAt, effectiveDate]);
        await app.query(`INSERT INTO "MemberMoneyJournal" (id,"eventId",currency,"policyVersion","codingVersion","expectedLineCount","expectedObligationCount","expectedApplicationCount")
          VALUES ($1,$1,'NZD','p','c',$2,0,0)`, [id, legs.length]);
        await app.query(`INSERT INTO "MemberMoneySourceLink" (id,"journalId","sourceKind","sourceId","sourceVersion") VALUES ($1,$1,'CREDIT',$1,'1')`, [id]);
        for (const [index, [account, side, lot]] of legs.entries()) {
          await app.query(`INSERT INTO "MemberMoneyLine" (id,"journalId","sourceLinkId",account,side,"amountCents","debtorKind","memberId","creditLotId",evidence)
            VALUES ($1,$2,$2,$3,$4,50,$5,$6,$7,'{}')`, [`${id}-${index}`, id, account, side, lot ? "MEMBER" : null, lot ? MEMBER : null, lot]);
        }
        await app.query("COMMIT");
      } catch (error) { await app.query("ROLLBACK"); throw error; }
    };
    await seed("seed-overdraw", "ADJUSTMENT", [["MEMBER_CREDIT", "DEBIT", "lot-seeded"], ["EXTERNAL_CONTROL", "CREDIT", null]]);
    await seed("seed-restore", "CREDIT_RESTORE", [["EXTERNAL_CONTROL", "DEBIT", null], ["MEMBER_CREDIT", "CREDIT", "lot-seeded-restore"]]);
    expect(await creditFindings()).toEqual([
      { identity: `${MEMBER}:lot-seeded`, problem: "credit_lot_overdrawn" },
      { identity: "seed-restore", problem: "restore_without_application" },
    ]);
  });
});
