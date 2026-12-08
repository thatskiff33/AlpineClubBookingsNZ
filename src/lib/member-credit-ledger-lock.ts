import type { Prisma } from "@prisma/client";
import { z } from "zod";

import { decodeRawRows } from "@/lib/raw-sql-rows";

/**
 * THE per-member credit-ledger key (`INV-LOCK-001`, docs/CONCURRENCY_AND_LOCKING.md,
 * "Per-member credit ledger"): `pg_advisory_xact_lock(hashtext(<namespace>), hashtext(<memberId>))`.
 * Derived only here, so the acquire and the held check below cannot drift apart.
 * A leaf module: the member-money store asserts the key without loading `member-credit.ts`.
 */
const MEMBER_CREDIT_LOCK_NAMESPACE = "member-credit-ledger";

const MEMBER_CREDIT_HELD_ROW = z.object({ held: z.boolean() });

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
  await tx.$executeRaw`
    SELECT pg_advisory_xact_lock(
      hashtext(${MEMBER_CREDIT_LOCK_NAMESPACE}),
      hashtext(${memberId})
    )
  `;
}

/**
 * Inspect the two-int key without acquiring it. PostgreSQL lists a two-int
 * advisory key with `objsubid = 2`, the first int as `classid` and the second
 * as `objid`, each read as an unsigned oid (so a negative hash casts as-is).
 */
export async function assertMemberCreditLedgerLockHeld(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  memberId: string,
  context: string,
): Promise<void> {
  const returned = await tx.$queryRaw`
    SELECT EXISTS (
      SELECT 1 FROM pg_catalog.pg_locks
      WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted
        AND mode = 'ExclusiveLock'
        AND database = (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database())
        AND classid = hashtext(${MEMBER_CREDIT_LOCK_NAMESPACE})::oid
        AND objid = hashtext(${memberId})::oid AND objsubid = 2
    ) AS "held"
  `;
  const rows = decodeRawRows(returned, MEMBER_CREDIT_HELD_ROW, "member credit ledger lock held");
  if (rows[0]?.held !== true) throw new MemberCreditLedgerLockNotHeldError(memberId, context);
}
