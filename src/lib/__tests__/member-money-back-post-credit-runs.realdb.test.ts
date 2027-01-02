/**
 * Real-PostgreSQL proof of whole trial runs over old account credit (#4521, Ledger M9 part 3): random histories held to a
 * sum this file works out for itself in SQL, live writers racing the run, every row the credit census has waiting
 * explained by it, nothing left in any table, and the time one member with sixty bookings takes. Each kind of credit row
 * on its own is in `member-money-back-post-credit.realdb.test.ts`.
 *
 * Skipped unless `RUN_CONCURRENCY_RACE_TESTS=1`; it reuses the guarded, disposable loopback PostgreSQL the shard provisions
 * (#1881), and cleans its own fixtures.
 */
import type { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { realElapsedMs } from "@/lib/__tests__/helpers/clock";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { CreditHistory } from "@/lib/__tests__/support/member-money-credit-history";
import { assertSafeRaceDbUrl } from "@/lib/__tests__/support/race-db-url";
import { tableContentHashes } from "@/lib/__tests__/support/table-content-hashes";
import { isCreditOutcome, type TrialCreditOutcome } from "@/lib/member-money-back-post-credit-report";
import { isGroupOutcome } from "@/lib/member-money-back-post-group-report";
import type { TrialOutcome } from "@/lib/member-money-back-post-report";

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

vi.mock("@/lib/xero-credit-note-correction", async (importOriginal) => ({ ...((await importOriginal()) as typeof import("@/lib/xero-credit-note-correction")), assertXeroCreditNoteCorrectionUntouched: async ({ noteId }: { noteId: string }) => ({ noteId, number: null, voided: false, totalCents: null }) }));

let prisma: PrismaClient;
let t: CreditHistory;
let trial: typeof import("@/lib/member-money-back-post");

const run = (args: { memberIds?: string[]; bookingIds?: string[] } = {}) => trial.runMemberMoneyTrial({ client: prisma, pauseMs: 0, ...args });
const creditOf = (outcomes: readonly TrialOutcome[], memberId: string): TrialCreditOutcome => outcomes.find((each): each is TrialCreditOutcome => isCreditOutcome(each) && each.memberId === memberId)!;
const isProved = (outcome: TrialOutcome) => outcome.kind === "READY" || outcome.kind === "CREDIT_READY" || outcome.kind === "NOT_A_SALE";

/** What the app and the trial's journal each say of a member's credit, and of every booking of theirs in the journal, added up here in SQL and by nothing the run uses. */
async function bySql(tx: Prisma.TransactionClient, memberId: string) {
  const [credit] = await tx.$queryRaw<Array<{ app: number; ledger: number; waiting: number }>>`
    SELECT (SELECT coalesce(sum("amountCents"), 0)::int FROM "MemberCredit" WHERE "memberId" = ${memberId}) AS app,
      (SELECT coalesce(sum(CASE WHEN side = 'CREDIT' THEN "amountCents" ELSE -"amountCents" END), 0)::int FROM "MemberMoneyLine" WHERE account = 'MEMBER_CREDIT' AND "memberId" = ${memberId}) AS ledger,
      (SELECT coalesce(sum(c."amountCents"), 0)::int FROM "MemberCredit" c WHERE c."memberId" = ${memberId}
        AND NOT EXISTS (SELECT 1 FROM "MemberMoneySourceLink" s WHERE s."sourceKind" = 'CREDIT' AND s."sourceId" = c.id AND s."sourceVersion" <> 'restore')
        AND c."openingCreditBatchId" IS NULL) AS waiting`;
  const overdrawn = await tx.$queryRaw<unknown[]>`
    SELECT "creditLotId" FROM "MemberMoneyLine" WHERE account = 'MEMBER_CREDIT' AND "memberId" = ${memberId} GROUP BY 1
    HAVING sum(CASE WHEN side = 'CREDIT' THEN "amountCents" ELSE -"amountCents" END) < 0`;
  // Charge less cash kept less credit kept, from the app's own tables, against the journal's receivable and what it still owes back.
  const bookings = await tx.$queryRaw<Array<{ id: string; app: number; ledger: number }>>`
    SELECT b.id,
      (SELECT coalesce(sum(CASE WHEN l.side = 'CREDIT' THEN 1 ELSE -1 END * coalesce(l."grossCents", l."amountCents")), 0)::int FROM "MemberMoneyLine" l WHERE l."bookingId" = b.id AND l.account IN ('BOOKING_REVENUE', 'FEE_REVENUE'))
        - (SELECT coalesce(sum(pt."amountCents"), 0)::int FROM "PaymentTransaction" pt JOIN "Payment" p ON p.id = pt."paymentId" WHERE p."bookingId" = b.id AND pt.status IN ('SUCCEEDED', 'PARTIALLY_REFUNDED', 'REFUNDED'))
        + (SELECT coalesce(sum(c."amountCents"), 0)::int FROM "MemberCredit" c WHERE (c.type = 'BOOKING_APPLIED' AND c."appliedToBookingId" = b.id) OR (c.type <> 'BOOKING_APPLIED' AND c."sourceBookingId" = b.id)) AS app,
      (SELECT coalesce(sum(CASE WHEN side = 'DEBIT' THEN "amountCents" ELSE -"amountCents" END), 0)::int FROM "MemberMoneyLine" WHERE "bookingId" = b.id AND account IN ('MEMBER_RECEIVABLE', 'REFUND_PAYABLE')) AS ledger
    FROM "Booking" b WHERE b."memberId" = ${memberId} AND EXISTS (SELECT 1 FROM "MemberMoneyEvent" e WHERE e."eventKey" = 'booking-charge:' || b.id)`;
  return { ...credit!, overdrawn, wrong: bookings.filter((booking) => booking.app !== booking.ledger), bookings: bookings.length };
}

/** A small seeded generator, so a history that fails is the same one next time. */
function dice(seed: number) {
  let state = seed;
  const next = () => {
    state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296;
    return state / 4_294_967_296;
  };
  return { upTo: (max: number) => Math.floor(next() * max), cents: (max: number) => 100 * (1 + Math.floor(next() * Math.max(1, Math.floor(max / 100)))) };
}

(RUN ? describe : describe.skip)("whole trial runs over old account credit, against PostgreSQL (#4521)", () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "Member-money credit trial runs");
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = await import("@/lib/prisma"));
    trial = await import("@/lib/member-money-back-post");
    t = new CreditHistory(prisma, "race-4521r-");
    await t.clean();
    await t.seed();
  }, 120_000);
  afterAll(async () => { await t?.clean(); }, 120_000);

  /** Grants, spends, cancellations, reductions, give-backs, deductions and their cancelling, outside spends, bookings never sold; then a merge. */
  async function randomHistory(seed: number, steps: number): Promise<{ memberId: string; bookingIds: string[]; did: string[] }> {
    const roll = dice(seed);
    const people = [await t.member(`r${seed}-a`), await t.member(`r${seed}-b`)];
    const did: string[] = [];
    const bookingIds: string[] = [];
    const standing = new Map(people.map((id) => [id, [] as Array<{ id: string; credit: number; cut: boolean }>]));
    const deductions = new Map(people.map((id) => [id, [] as string[]]));
    const { getMemberCreditBalance } = await import("@/lib/member-credit");
    for (const id of people) await t.grant(id, roll.cents(8_000) + 2_000);
    for (let step = 0; step < steps; step += 1) {
      const who = people[roll.upTo(2)]!;
      const balance = await getMemberCreditBalance(who);
      const mine = standing.get(who)!;
      const booking = mine[roll.upTo(Math.max(1, mine.length))];
      const does = roll.upTo(10);
      if (does === 0 || balance < 300) { await t.grant(who, roll.cents(6_000), `Grant ${step}`); did.push("grant"); }
      else if (does === 1) { await t.opening(who, roll.cents(3_000)); did.push("opening"); }
      else if (does <= 4) {
        const credit = Math.min(roll.cents(balance), 19_000);
        const id = await t.book(who, `r${seed}-${step}`, credit);
        bookingIds.push(id);
        mine.push({ id, credit, cut: false });
        did.push("spend");
      } else if (does === 5) {
        const id = await t.book(who, `r${seed}-${step}`, roll.cents(Math.min(balance, 19_000)), { settle: false });
        bookingIds.push(id);
        await t.cancel(id);
        did.push("never sold");
      } else if (does === 6 && booking) { await t.cancel(booking.id); mine.splice(mine.indexOf(booking), 1); did.push("cancel"); }
      else if (does === 7 && booking && !booking.cut) { await t.removeGuest(booking.id); booking.cut = true; did.push("reduce"); }
      else if (does === 8 && booking && booking.credit >= 200) { const cents = roll.cents(booking.credit - 100); await t.giveBack(who, booking.id, cents); booking.credit -= cents; did.push("give back"); }
      else {
        const open = deductions.get(who)!;
        if (open.length > 0 && roll.upTo(2) === 0) { await t.cancelDeduction(who, open.pop()!); did.push("deduction cancelled"); }
        else { open.push((await t.deduct(who, roll.cents(balance - 100), `Put right ${step}`)).requestId); did.push("deduct"); }
      }
    }
    await t.strip(people, bookingIds);
    await t.merge(people[0]!, people[1]!);
    did.push("merge");
    return { memberId: people[0]!, bookingIds, did };
  }

  it.each([1, 2, 3, 4, 5, 6])("random history %i: every balance is the one SQL adds up, or the member is listed with the whole gap", async (seed) => {
    const { memberId, did } = await randomHistory(seed, 14);
    let sql: Awaited<ReturnType<typeof bySql>> | undefined;
    const { outcomes } = await t.look({ memberId }, async (tx) => { sql = await bySql(tx, memberId); });
    const credit = creditOf(outcomes, memberId);
    if (credit.kind === "CREDIT_NOT_TRIED") throw new Error(credit.detail);
    const told = `${did.join(", ")}\n${JSON.stringify(outcomes, null, 1)}`;
    expect(sql!.wrong, told).toEqual([]);
    expect(sql!.overdrawn, told).toEqual([]);
    expect([credit.ledgerCents, credit.appCents], told).toEqual([sql!.ledger, sql!.app]);
    // Whatever the journal still lacks is named, to the cent.
    const listed = credit.kind === "CREDIT_LEFT_OUT" ? credit.rows.reduce((sum, row) => sum + row.cents, 0) : 0;
    expect(credit.appCents - credit.ledgerCents, told).toBe(listed);
    expect(credit.kind, told).toBe("CREDIT_READY");
  }, 60_000);

  it("every row the credit census has waiting is explained, two runs give one report, and every table is as it was", async () => {
    const proved = await t.member("whole");
    await t.grant(proved, 5_000);
    const booking = await t.book(proved, "whole", 2_000);
    const undated = await t.member("whole-undated");
    await t.grant(undated, 5_000);
    const lost = await t.book(undated, "whole-undated", 3_000);
    await t.cancel(lost);
    const onlyGrant = await t.member("whole-grant");
    await t.grant(onlyGrant, 700);
    await t.strip([proved, undated, onlyGrant], [booking, lost]);
    await prisma.bookingEvent.deleteMany({ where: { bookingId: lost, type: "CANCELLED" } });
    const { listUnjournaledCreditRows } = await import("@/lib/member-money");
    const waiting = await prisma.$transaction((tx) => listUnjournaledCreditRows(tx));
    const before = await tableContentHashes(prisma);
    const [first, second] = [await run(), await run()];
    expect({ ...second, locks: [] }).toEqual({ ...first, locks: [] });
    expect(await tableContentHashes(prisma)).toEqual(before);

    const names = first.outcomes.map((each) => (isCreditOutcome(each) ? each.memberId : isGroupOutcome(each) ? each.settlementId : each.bookingId));
    expect(new Set(names).size, "each booking and member once").toBe(names.length);
    for (const row of waiting) {
      const member = creditOf(first.outcomes, row.memberId);
      if (member.kind === "CREDIT_NOT_TRIED") throw new Error(`${row.creditId} (${row.reason}) was not tried`);
      // Posted, or listed with its reason: what is listed is all there is between the two balances.
      const listed = member.kind === "CREDIT_LEFT_OUT" ? member.rows.reduce((sum, each) => sum + each.cents, 0) : 0;
      expect(member.appCents - member.ledgerCents, `${row.creditId} (${row.reason}) is explained by ${JSON.stringify(member)}`).toBe(listed);
    }
    expect(creditOf(first.outcomes, proved)).toMatchObject({ kind: "CREDIT_READY", ledgerCents: 3_000 });
    expect(creditOf(first.outcomes, onlyGrant)).toMatchObject({ kind: "CREDIT_READY", ledgerCents: 700 });
    expect(creditOf(first.outcomes, undated)).toMatchObject({ kind: "CREDIT_LEFT_OUT", ledgerCents: 5_000 });
    const { trialNeedsAttention } = await import("@/lib/member-money-back-post-report");
    expect(trialNeedsAttention(first)).toBe(true);
    // One booking, or one member, is asked for with all that goes with it.
    expect((await run({ bookingIds: [booking] })).outcomes.map((each) => each.kind)).toEqual(["READY", "CREDIT_READY"]);
    expect((await run({ memberIds: [proved] })).outcomes.map((each) => each.kind)).toEqual(["READY", "CREDIT_READY"]);
    await expect(run({ memberIds: ["nobody"] })).rejects.toThrow("No account credit for member nobody in this database.");
  }, 180_000);

  describe("beside a live writer on the same credit", () => {
    const journalled = (memberId: string) => prisma.memberMoneyLine.count({ where: { memberId } });

    it.each([1, 2])("a live spend (run %i) goes through once, and the trial sees the credit before it or after it", async (attempt) => {
      const m = await t.member(`race-spend-${attempt}`);
      await t.grant(m, 9_000);
      const booking = await t.book(m, `race-spend-${attempt}`, 2_000, { settle: false });
      await t.strip([m], [booking]);
      const [{ outcomes }] = await Promise.all([run({ memberIds: [m] }), t.spend(m, booking, 1_000)]);
      expect(outcomes.every(isProved), JSON.stringify(outcomes)).toBe(true);
      expect([7_000, 6_000]).toContain((creditOf(outcomes, m) as { appCents: number }).appCents);
      expect(await prisma.memberCredit.count({ where: { memberId: m, amountCents: -1_000 } })).toBe(1);
      expect(creditOf((await run({ memberIds: [m] })).outcomes, m)).toMatchObject({ kind: "CREDIT_READY", appCents: 6_000, notes: [{ kind: "ON_A_BOOKING_NOT_PAID", cents: 3_000 }] });
    }, 60_000);

    it.each([1, 2])("a live cancel (run %i) goes through, and the trial sees the booking before it or after it", async (attempt) => {
      const m = await t.member(`race-cancel-${attempt}`);
      await t.grant(m, 8_000);
      const booking = await t.book(m, `race-cancel-${attempt}`, 8_000);
      await t.strip([m], [booking]);
      const [{ outcomes }] = await Promise.all([run({ bookingIds: [booking] }), t.cancel(booking)]);
      expect(outcomes.every(isProved), JSON.stringify(outcomes)).toBe(true);
      expect([0, 10_000]).toContain((creditOf(outcomes, m) as { appCents: number }).appCents);
      expect(await journalled(m)).toBe(0);
      expect(creditOf((await run({ bookingIds: [booking] })).outcomes, m)).toMatchObject({ kind: "CREDIT_READY", ledgerCents: 10_000, appCents: 10_000 });
    }, 60_000);

    it.each([1, 2])("a live merge (run %i) goes through, and the trial lists nobody wrongly", async (attempt) => {
      const [keeper, loser] = [await t.member(`race-keeper-${attempt}`), await t.member(`race-loser-${attempt}`)];
      await t.grant(keeper, 1_000);
      await t.grant(loser, 4_000);
      const booking = await t.book(loser, `race-merge-${attempt}`, 1_500);
      await t.strip([keeper, loser], [booking]);
      const [{ outcomes }] = await Promise.all([run({ bookingIds: [booking] }), t.merge(keeper, loser)]);
      expect(outcomes.every(isProved), JSON.stringify(outcomes)).toBe(true);
      expect(await prisma.member.count({ where: { id: loser } })).toBe(0);
      expect(creditOf((await run({ bookingIds: [booking] })).outcomes, keeper)).toMatchObject({ kind: "CREDIT_READY", ledgerCents: 3_500, appCents: 3_500 });
    }, 60_000);

    it("credit spent on another booking while the run waits for the member's key is found under it, and tried with the rest", async () => {
      const m = await t.member("moved");
      await t.grant(m, 5_000);
      const first = await t.book(m, "moved-1", 1_000);
      const second = await t.book(m, "moved-2", 0);
      await t.strip([m], [first, second]);
      const { applyCreditToBooking, lockMemberCreditLedger } = await import("@/lib/member-credit");
      let taken: () => void = () => undefined;
      const locked = new Promise<void>((resolve) => (taken = resolve));
      const writer = prisma.$transaction(async (tx) => {
        await lockMemberCreditLedger(m, tx);
        taken();
        for (let waited = 0; waited < 100; waited += 1) {
          const [row] = await tx.$queryRaw<Array<{ waiting: number }>>`SELECT count(*)::int AS waiting FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND classid = hashtext('member-credit-ledger')::oid AND objid = hashtext(${m})::oid`;
          if (row!.waiting > 0) break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        // No global key, as the Xero repair holds none: only the member's keeps the run out.
        await applyCreditToBooking(m, 500, second, tx, CLUB_FORMAT_TEST);
        await tx.payment.update({ where: { bookingId: second }, data: { creditAppliedCents: 500 } });
      }, { timeout: 20_000 });
      await locked;
      const [{ outcomes, locks }] = await Promise.all([run({ memberIds: [m] }), writer]);
      expect(locks.length, "the transaction was started again").toBeGreaterThan(1);
      expect(outcomes.map((each) => ("bookingId" in each ? each.bookingId : "memberId" in each ? each.memberId : ""))).toEqual([first, second, m]);
      expect(creditOf(outcomes, m)).toMatchObject({ appCents: 3_500 });
    }, 60_000);

    it("a member another writer holds past the wait limit is listed with their bookings to run again", async () => {
      const m = await t.member("race-held");
      await t.grant(m, 2_000);
      const booking = await t.book(m, "race-held", 1_000);
      const { lockMemberCreditLedger } = await import("@/lib/member-credit");
      let release: () => void = () => undefined;
      const hold = new Promise<void>((resolve) => (release = resolve));
      let taken: () => void = () => undefined;
      const locked = new Promise<void>((resolve) => (taken = resolve));
      const holder = prisma.$transaction(async (tx) => { await lockMemberCreditLedger(m, tx); taken(); await hold; }, { timeout: 60_000 });
      await locked;
      expect((await run({ memberIds: [m] })).outcomes).toMatchObject([{ kind: "LEFT_OUT", bookingId: booking, reason: "LOCK_TIMEOUT", figures: null }, { kind: "CREDIT_NOT_TRIED", memberId: m, reason: "LOCK_TIMEOUT" }]);
      release();
      await holder;
      expect((await run({ memberIds: [m] })).outcomes.map((each) => each.kind)).toEqual(["ALREADY_POSTED", "CREDIT_ALREADY_POSTED"]);
    }, 60_000);
  });

  // Sixty took 23 to 26 s of the 30 s limit on a small test computer (2 January 2027), so a slower one could not prove that many.
  it("one member with twenty bookings on credit is one transaction, and is timed", async () => {
    const m = await t.member("twenty");
    await t.grant(m, 90_000);
    const bookings: string[] = [];
    for (let index = 0; index < 20; index += 1) bookings.push(await t.book(m, `twenty-${String(index).padStart(2, "0")}`, 1_000));
    await t.strip([m], bookings);
    const started = process.hrtime.bigint();
    const { outcomes, locks } = await run({ memberIds: [m] });
    process.stderr.write(`Twenty bookings on one member's credit: ${Math.round(realElapsedMs(started))} ms, the club-wide lock held ${locks[0]!.heldMs} ms\n`);
    expect(locks).toHaveLength(1);
    expect(outcomes.filter((each) => each.kind === "READY")).toHaveLength(20);
    expect(creditOf(outcomes, m)).toMatchObject({ kind: "CREDIT_READY", ledgerCents: 70_000 });
  }, 180_000);
});
