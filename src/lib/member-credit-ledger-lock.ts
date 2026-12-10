import { Prisma } from "@prisma/client";

import { isAdvisoryKeyHeldBySession } from "@/lib/advisory-key-held";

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
