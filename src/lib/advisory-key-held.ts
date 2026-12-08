import { Prisma } from "@prisma/client";
import { z } from "zod";

import { decodeRawRows } from "@/lib/raw-sql-rows";

/**
 * An advisory key, as the SQL that derives it. Each key's module owns its
 * derivation (`INV-LOCK-002`) and hands the same expression its acquire uses.
 * - `bigint`: one 64-bit key, `pg_advisory_xact_lock(bigint)`.
 * - `pair`: two 32-bit keys, `pg_advisory_xact_lock(int, int)`.
 */
export type AdvisoryKey =
  | { bigint: Prisma.Sql }
  | { pair: readonly [Prisma.Sql, Prisma.Sql] };

const HELD_ROW = z.object({ held: z.boolean() });

/**
 * Where PostgreSQL lists the key in `pg_locks`: a one-bigint key as its
 * unsigned high and low halves with `objsubid = 1`; a two-int key as the
 * first and second int read as unsigned oids with `objsubid = 2`.
 */
function lockTag(key: AdvisoryKey): Prisma.Sql {
  if ("bigint" in key) {
    return Prisma.sql`(
      SELECT ((k >> 32) & 4294967295)::oid, (k & 4294967295)::oid, 1::smallint
      FROM (SELECT (${key.bigint})::bigint AS k) AS key
    )`;
  }
  const [first, second] = key.pair;
  return Prisma.sql`(SELECT (${first})::integer::oid, (${second})::integer::oid, 2::smallint)`;
}

/**
 * Whether THIS session holds `key` exclusively, granted, in this database
 * (`INV-LOCK-003`). It takes no lock. The one home of the `pg_locks` filter the
 * caller-held lock checks share (`INV-SSOT-001`): another backend's grant, a
 * shared hold, a waiting request or another database's key never counts.
 */
export async function isAdvisoryKeyHeldBySession(
  db: Pick<Prisma.TransactionClient, "$queryRaw">,
  key: AdvisoryKey,
  label: string,
): Promise<boolean> {
  const returned = await db.$queryRaw`
    SELECT EXISTS (
      SELECT 1 FROM pg_catalog.pg_locks
      WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted
        AND mode = 'ExclusiveLock'
        AND database = (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database())
        AND (classid, objid, objsubid) = ${lockTag(key)}
    ) AS "held"
  `;
  const rows = decodeRawRows(returned, HELD_ROW, label);
  return rows[0]?.held === true;
}
