import { Prisma } from "@prisma/client";
import { z } from "zod";

import { isAdvisoryKeyHeldBySession } from "@/lib/advisory-key-held";
import { decodeRawRows } from "@/lib/raw-sql-rows";

/**
 * Whether the current transaction holds the global booking/money key
 * (`pg_advisory_xact_lock(1)`, Tier 2, `INV-LOCK-001`). This check takes no
 * lock (`tryAcquireGlobalLock` below does, without waiting): a writer whose
 * correctness depends on the key being held by its caller asks here and refuses
 * to proceed without it, so the precondition is enforced rather than
 * documented. A shared hold of key `1` does not count.
 */

export class GlobalLockNotHeldError extends Error {
  constructor(readonly context: string) {
    super(`${context} requires the caller's transaction to hold the global advisory key 1 (INV-LOCK-001).`);
    this.name = "GlobalLockNotHeldError";
  }
}

export async function assertGlobalLockHeld(tx: Pick<Prisma.TransactionClient, "$queryRaw">, context: string): Promise<void> {
  const held = await isAdvisoryKeyHeldBySession(tx, { bigint: Prisma.sql`1` }, "global lock held");
  if (!held) throw new GlobalLockNotHeldError(context);
}

const GLOBAL_TRY_LOCK_ROW = z.object({ acquired: z.boolean() });

/**
 * The same global key, without waiting, for a writer that already holds a row
 * the global tier comes before (#5535: the failed-later card refund writer,
 * under the Payment row), so a blocking acquire would invert the order
 * (`INV-LOCK-002`). False means another transaction holds it: the caller takes
 * its safe answer and never waits. True holds it to the end of the
 * transaction, and is re-entrant where this transaction already did. Not
 * waiting here is only half of what keeps it safe: from then on this
 * transaction holds the key, so whatever it still waits for must come after
 * `lock(1)` in the order. Then nobody who holds one of those waits for this key.
 */
export async function tryAcquireGlobalLock(tx: Pick<Prisma.TransactionClient, "$queryRaw">): Promise<boolean> {
  const returned = await tx.$queryRaw`SELECT pg_try_advisory_xact_lock(1) AS "acquired"`;
  const [result] = decodeRawRows(returned, GLOBAL_TRY_LOCK_ROW, "global try-lock");
  return result?.acquired === true;
}
