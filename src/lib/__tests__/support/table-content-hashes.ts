import type { PrismaClient } from "@prisma/client";

/**
 * A content hash of every table in the schema, by table: a count alone misses
 * an update in place (a `payment.updateMany` keeps every count). Covers the
 * money tables (Payment, BookingLedgerLine, MemberCredit, the journal) and the
 * rest alike. A real-PostgreSQL suite takes it before and after a run that must
 * write nothing (#4910, #5069).
 */
export async function tableContentHashes(prisma: Pick<PrismaClient, "$queryRaw" | "$queryRawUnsafe">): Promise<Record<string, string>> {
  const tables = await prisma.$queryRaw<Array<{ name: string }>>`
    SELECT table_name AS name FROM information_schema.tables
    WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'
    ORDER BY table_name`;
  const hashes: Record<string, string> = {};
  for (const { name } of tables) {
    const quoted = `"${name.replaceAll('"', '""')}"`;
    const [row] = await prisma.$queryRawUnsafe<Array<{ h: string | null }>>(
      `SELECT md5(coalesce(string_agg(t::text, E'\\n' ORDER BY t::text), '')) AS h FROM ${quoted} AS t`,
    );
    hashes[name] = row?.h ?? "";
  }
  return hashes;
}
