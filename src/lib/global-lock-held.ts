import { Prisma } from "@prisma/client";

import { isAdvisoryKeyHeldBySession } from "@/lib/advisory-key-held";

/**
 * Whether the current transaction holds the global booking/money key
 * (`pg_advisory_xact_lock(1)`, Tier 2, `INV-LOCK-001`). It takes no lock: a
 * writer whose correctness depends on the key being held by its caller asks
 * here and refuses to proceed without it, so the precondition is enforced
 * rather than documented. A shared hold of key `1` does not count.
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
