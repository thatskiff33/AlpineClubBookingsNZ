import { Prisma } from "@prisma/client";

import { isAdvisoryKeyHeldBySession } from "@/lib/advisory-key-held";
import { compareOrdinal } from "@/lib/ordinal-order";

/**
 * THE per-member credit-ledger key (`INV-LOCK-001`, docs/CONCURRENCY_AND_LOCKING.md,
 * "Per-member credit ledger"): `pg_advisory_xact_lock(hashtext(<namespace>), hashtext(<memberId>))`.
 * `memberCreditLedgerKey` is that expression, so the acquire and the held check cannot drift.
 * A leaf module: the member-money store asserts the key without loading `member-credit.ts`.
 */
const MEMBER_CREDIT_LOCK_NAMESPACE = "member-credit-ledger";

function memberCreditLedgerKey(memberId: string): { pair: readonly [Prisma.Sql, Prisma.Sql] } {
  return {
    pair: [
      Prisma.sql`hashtext(${MEMBER_CREDIT_LOCK_NAMESPACE})`,
      Prisma.sql`hashtext(${memberId})`,
    ],
  };
}

export class MemberCreditLedgerLockNotHeldError extends Error {
  constructor(readonly memberId: string, readonly context: string) {
    super(`${context} requires the caller's transaction to hold the member's credit-ledger key (INV-LOCK-001).`);
    this.name = "MemberCreditLedgerLockNotHeldError";
  }
}

/**
 * Serialize all writers of one member's credit ledger. Take this advisory lock
 * (transaction-scoped) at the top of any transaction that reads-then-writes a
 * member's MemberCredit rows so balance validations and restores cannot
 * interleave. Exported for the orphaned-applied-credit backfill (#1547), which
 * re-checks its heal predicate under this lock to stay idempotent.
 */
export async function lockMemberCreditLedger(
  memberId: string,
  tx: Pick<Prisma.TransactionClient, "$executeRaw">,
) {
  const key = memberCreditLedgerKey(memberId);
  await tx.$executeRaw`
    SELECT pg_advisory_xact_lock(${key.pair[0]}, ${key.pair[1]})
  `;
}

/** {@link lockMemberCreditLedger} for several members, de-duplicated and in the one sorted order (`INV-LOCK-002`), waiting for each. */
export async function lockMemberCreditLedgers(memberIds: readonly string[], tx: Pick<Prisma.TransactionClient, "$executeRaw">): Promise<void> {
  for (const memberId of [...new Set(memberIds)].sort(compareOrdinal)) await lockMemberCreditLedger(memberId, tx);
}

/**
 * Some member's credit-ledger key was held by another transaction when a caller that must never wait on it
 * tried it (#4517, M5c: member merge). The caller rolls its attempt back and tries again later.
 */
export class MemberCreditLedgerBusyError extends Error {
  constructor(readonly memberId: string) {
    super("A member's credit-ledger key is held by another transaction.");
    this.name = "MemberCreditLedgerBusyError";
  }
}

/**
 * Try each member's credit-ledger key once, de-duplicated and in one sorted order (`INV-LOCK-002`), never
 * waiting (#4517, M5c). Throws `MemberCreditLedgerBusyError` naming the first key another transaction holds;
 * keys taken before it stay held until the caller's savepoint or transaction ends (a savepoint rolled back
 * releases them). Member merge calls it first in each participant attempt, before it re-points any row or
 * locks a `Member` row, so it never waits on a credit writer, and a writer that waits on merge's key while
 * holding a `Member` key share is freed when that attempt rolls back.
 */
export async function tryLockMemberCreditLedgers(
  memberIds: readonly string[],
  tx: Pick<Prisma.TransactionClient, "$executeRaw">,
): Promise<void> {
  for (const memberId of [...new Set(memberIds)].sort(compareOrdinal)) {
    const key = memberCreditLedgerKey(memberId);
    // A lock selects a constant and is counted, never read (`INV-OPS-001`): one row means the key is ours.
    const locked = await tx.$executeRaw`
      SELECT 1 WHERE pg_try_advisory_xact_lock(${key.pair[0]}, ${key.pair[1]})
    `;
    if (locked !== 1) throw new MemberCreditLedgerBusyError(memberId);
  }
}

/**
 * A booking owner's key, taken by an edit door before any `Payment` write (`INV-LOCK-002`: member key,
 * then the Payment row), so its credit writers only re-enter it. A school's booking has no member owner.
 */
export async function lockBookingOwnerCreditLedger(
  ownerMemberId: string | null,
  tx: Pick<Prisma.TransactionClient, "$executeRaw">,
): Promise<void> {
  if (ownerMemberId) await lockMemberCreditLedger(ownerMemberId, tx);
}

/** Inspect the member's two-int key without acquiring it. */
export async function assertMemberCreditLedgerLockHeld(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  memberId: string,
  context: string,
): Promise<void> {
  const held = await isAdvisoryKeyHeldBySession(tx, memberCreditLedgerKey(memberId), "member credit ledger lock held");
  if (!held) throw new MemberCreditLedgerLockNotHeldError(memberId, context);
}
