import type { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assertSafeRaceDbUrl } from "./support/race-db-url";

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

type Tx = Prisma.TransactionClient;

/**
 * The three caller-held lock checks against real `pg_locks` (INV-LOCK-003,
 * INV-SSOT-001). Each one must accept its key held by this transaction, and
 * refuse it held by ANOTHER connection, held shared, or released at commit.
 *
 * The other-connection case carries its own control: an independent
 * `pg_locks` read, the same key with no `pid` filter, sees the other backend's
 * exclusive grant. So the refusal is the `pid = pg_backend_pid()` clause doing
 * its job, not a key the check could never match. Mutation, run by hand when
 * the shared check was introduced: dropping that clause from
 * `src/lib/advisory-key-held.ts` makes every "another connection" case below
 * resolve instead of refusing. Dropping the member-id half of the pair tag
 * (`objid`) makes member A's hold satisfy the check for member B. Dropping
 * lock 1's identity (`classid` and `objid`, leaving `objsubid = 1`) makes a
 * lodge key satisfy the global check.
 */
interface Subject {
  name: string;
  take(tx: Tx): Promise<void>;
  takeShared(tx: Tx): Promise<void>;
  check(tx: Tx): Promise<void>;
  /** Grants of this key, exclusive, to any backend but this one. */
  heldElsewhere(tx: Tx): Promise<number>;
  refusal: string;
}

function count(rows: unknown): number {
  return Number((rows as { n: bigint | number }[])[0]?.n ?? 0);
}

const LODGE = "advisory-key-held-lodge";
const MEMBER = "advisory-key-held-member";

async function subjects(): Promise<Subject[]> {
  const [{ assertGlobalLockHeld }, { acquireLodgeCapacityLock, assertLodgeCapacityLockHeld }, { assertMemberCreditLedgerLockHeld, lockMemberCreditLedger }] =
    await Promise.all([import("@/lib/global-lock-held"), import("@/lib/lodge-capacity-lock"), import("@/lib/member-credit-ledger-lock")]);
  return [
    {
      name: "global key 1",
      take: async (tx) => { await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`; },
      takeShared: async (tx) => { await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(1)`; },
      check: (tx) => assertGlobalLockHeld(tx, "proof"),
      heldElsewhere: async (tx) => count(await tx.$queryRaw`
        SELECT count(*)::int AS n FROM pg_catalog.pg_locks
        WHERE locktype = 'advisory' AND pid <> pg_backend_pid() AND granted AND mode = 'ExclusiveLock'
          AND classid = 0 AND objid = 1 AND objsubid = 1`),
      refusal: "GlobalLockNotHeldError",
    },
    {
      name: "per-lodge capacity key",
      take: (tx) => acquireLodgeCapacityLock(tx, LODGE),
      takeShared: async (tx) => { await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${LODGE}, 0))`; },
      check: (tx) => assertLodgeCapacityLockHeld(tx, LODGE, "proof"),
      heldElsewhere: async (tx) => count(await tx.$queryRaw`
        SELECT count(*)::int AS n FROM pg_catalog.pg_locks, (SELECT hashtextextended(${LODGE}, 0) AS k) AS key
        WHERE locktype = 'advisory' AND pid <> pg_backend_pid() AND granted AND mode = 'ExclusiveLock'
          AND classid = ((key.k >> 32) & 4294967295)::oid AND objid = (key.k & 4294967295)::oid AND objsubid = 1`),
      refusal: "LodgeCapacityLockNotHeldError",
    },
    {
      name: "member credit-ledger key",
      take: (tx) => lockMemberCreditLedger(MEMBER, tx),
      takeShared: async (tx) => { await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('member-credit-ledger'), hashtext(${MEMBER}))`; },
      check: (tx) => assertMemberCreditLedgerLockHeld(tx, MEMBER, "proof"),
      heldElsewhere: async (tx) => count(await tx.$queryRaw`
        SELECT count(*)::int AS n FROM pg_catalog.pg_locks
        WHERE locktype = 'advisory' AND pid <> pg_backend_pid() AND granted AND mode = 'ExclusiveLock'
          AND classid = hashtext('member-credit-ledger')::oid AND objid = hashtext(${MEMBER})::oid AND objsubid = 2`),
      refusal: "MemberCreditLedgerLockNotHeldError",
    },
  ];
}

describe.skipIf(!RUN)("caller-held advisory key checks in PostgreSQL", () => {
  let db: PrismaClient;
  let all: Subject[];
  beforeAll(async () => {
    assertSafeRaceDbUrl(URL, "Advisory key held checks");
    const [{ PrismaClient }, { createPrismaPgAdapter }] = await Promise.all([
      import("@prisma/client"), import("@/lib/prisma-adapter"),
    ]);
    db = new PrismaClient<Prisma.PrismaClientOptions>({ adapter: createPrismaPgAdapter(URL) });
    all = await subjects();
  });
  afterAll(async () => { await db?.$disconnect(); });

  it.each(["global key 1", "per-lodge capacity key", "member credit-ledger key"])("%s: accepted when this transaction holds it, refused once released", async (name) => {
    const subject = all.find((s) => s.name === name)!;
    await db.$transaction(async (tx) => {
      await expect(subject.check(tx)).rejects.toMatchObject({ name: subject.refusal });
      await subject.take(tx);
      await expect(subject.check(tx)).resolves.toBeUndefined();
    });
    await db.$transaction(async (tx) => {
      await expect(subject.check(tx)).rejects.toMatchObject({ name: subject.refusal });
    });
  });

  it.each(["global key 1", "per-lodge capacity key", "member credit-ledger key"])("%s: refused when only another connection holds it", async (name) => {
    const subject = all.find((s) => s.name === name)!;
    await db.$transaction(async (holder) => {
      await subject.take(holder);
      await expect(subject.check(holder)).resolves.toBeUndefined();
      await db.$transaction(async (other) => {
        // Control: the key is granted, exclusive, to the holder's backend.
        expect(await subject.heldElsewhere(other)).toBe(1);
        await expect(subject.check(other)).rejects.toMatchObject({ name: subject.refusal });
      });
    }, { timeout: 15_000 });
  });

  // #5535: the failed-later card refund writer asks for key 1 under the Payment row, so it must never wait for it.
  it("the global try-lock is refused at once while another connection holds key 1, and holds it to the end of the transaction otherwise", async () => {
    const { assertGlobalLockHeld, tryAcquireGlobalLock } = await import("@/lib/global-lock-held");
    await db.$transaction(async (holder) => {
      expect(await tryAcquireGlobalLock(holder)).toBe(true);
      expect(await tryAcquireGlobalLock(holder)).toBe(true);
      await expect(assertGlobalLockHeld(holder, "proof")).resolves.toBeUndefined();
      await db.$transaction(async (other) => { expect(await tryAcquireGlobalLock(other)).toBe(false); });
    }, { timeout: 15_000 });
    await db.$transaction(async (tx) => { await expect(assertGlobalLockHeld(tx, "proof")).rejects.toMatchObject({ name: "GlobalLockNotHeldError" }); });
  });

  // Losing one half of a two-int key, or the identity of lock 1, must still refuse.
  it("refuses member B when this transaction holds only member A's credit-ledger key", async () => {
    const { assertMemberCreditLedgerLockHeld, lockMemberCreditLedger } = await import("@/lib/member-credit-ledger-lock");
    const memberA = `${MEMBER}-a`;
    const memberB = `${MEMBER}-b`;
    await db.$transaction(async (tx) => {
      await lockMemberCreditLedger(memberA, tx);
      await expect(assertMemberCreditLedgerLockHeld(tx, memberA, "proof")).resolves.toBeUndefined();
      await expect(assertMemberCreditLedgerLockHeld(tx, memberB, "proof")).rejects.toMatchObject({
        name: "MemberCreditLedgerLockNotHeldError",
      });
    });
  });

  it("refuses the global lock when this transaction holds only a lodge capacity key", async () => {
    const { assertGlobalLockHeld } = await import("@/lib/global-lock-held");
    const { acquireLodgeCapacityLock, assertLodgeCapacityLockHeld } = await import("@/lib/lodge-capacity-lock");
    await db.$transaction(async (tx) => {
      await acquireLodgeCapacityLock(tx, LODGE);
      await expect(assertLodgeCapacityLockHeld(tx, LODGE, "proof")).resolves.toBeUndefined();
      await expect(assertGlobalLockHeld(tx, "proof")).rejects.toMatchObject({ name: "GlobalLockNotHeldError" });
    });
  });

  // The global check accepted a shared hold until its filter was shared (drift: nothing takes key 1 shared).
  it.each(["global key 1", "per-lodge capacity key", "member credit-ledger key"])("%s: a shared hold is not writer exclusion", async (name) => {
    const subject = all.find((s) => s.name === name)!;
    await db.$transaction(async (tx) => {
      await subject.takeShared(tx);
      await expect(subject.check(tx)).rejects.toMatchObject({ name: subject.refusal });
    });
  });

  // hashtext is a signed int. About half of member ids are negative, and pg_locks
  // stores that bit pattern as an unsigned oid. A cast that rejects the sign, or
  // compares the signed value, would refuse a lock this transaction holds.
  it("accepts a member credit key whose hashtext is negative", async () => {
    const { assertMemberCreditLedgerLockHeld, lockMemberCreditLedger } = await import("@/lib/member-credit-ledger-lock");
    const candidates = ["b", "id-1", "zz", "neg-credit", "m-neg", "lock-neg-a", "lock-neg-b", "lock-neg-c"];
    await db.$transaction(async (tx) => {
      let memberId: string | undefined;
      for (const id of candidates) {
        const [row] = await tx.$queryRaw<{ h: number }[]>`SELECT hashtext(${id}) AS h`;
        if (Number(row?.h) < 0) {
          memberId = id;
          break;
        }
      }
      expect(memberId, "a candidate member id must hash negative, or the unsigned oid cast is untested").toEqual(expect.any(String));
      await lockMemberCreditLedger(memberId!, tx);
      await expect(assertMemberCreditLedgerLockHeld(tx, memberId!, "proof")).resolves.toBeUndefined();
    });
  });
});
