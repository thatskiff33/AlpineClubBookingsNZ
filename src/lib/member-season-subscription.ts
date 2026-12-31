import { Prisma, type SubscriptionStatus } from "@prisma/client";

/**
 * A season row billing must not charge: already PAID, or already on a Xero
 * invoice whatever its status (#1944, #2147). {@link isPaidOrInvoicedSeasonRow}
 * is the same test over a row already read.
 */
const PAID_OR_INVOICED_SEASON_ROW = {
  OR: [{ status: "PAID" }, { xeroInvoiceId: { not: null } }] as [{ status: "PAID" }, { xeroInvoiceId: { not: null } }],
} satisfies Prisma.MemberSubscriptionWhereInput;

/** What a season row holds once the invoice it named no longer counts: voided in Xero, or excluded by an officer. */
export const UNINVOICED_SEASON_ROW = {
  status: "NOT_INVOICED", xeroInvoiceId: null, xeroInvoiceNumber: null, xeroOnlineInvoiceUrl: null, paidAt: null,
} satisfies Prisma.MemberSubscriptionUpdateManyMutationInput;

/** The season's rows billing skips: those above, and any with another live invoice recorded (`INV-MONEY-059`). */
export function findPaidOrInvoicedSeasonRows(
  db: Pick<Prisma.TransactionClient, "memberSubscription">,
  { seasonYear, memberIds }: { seasonYear: number; memberIds?: string[] },
  otherInvoices: ReadonlyMap<string, unknown>,
) {
  return db.memberSubscription.findMany({
    where: {
      seasonYear,
      OR: [...PAID_OR_INVOICED_SEASON_ROW.OR, ...(otherInvoices.size ? [{ id: { in: [...otherInvoices.keys()] } }] : [])],
      ...(memberIds?.length ? { memberId: { in: memberIds } } : {}),
    },
    select: {
      id: true, memberId: true, status: true, xeroInvoiceId: true, xeroInvoiceNumber: true,
      member: { select: { firstName: true, lastName: true } },
    },
  });
}

/** {@link PAID_OR_INVOICED_SEASON_ROW} over a row already read. */
export function isPaidOrInvoicedSeasonRow(row: { status: SubscriptionStatus; xeroInvoiceId: string | null }): boolean {
  const [paid, invoiced] = PAID_OR_INVOICED_SEASON_ROW.OR;
  return row.status === paid.status || row.xeroInvoiceId !== invoiced.xeroInvoiceId.not;
}

/**
 * Find a member's subscription row for a season, adding it with `status` if
 * there is none (ALP-1263). A row already there is returned as it stands and
 * never changed, so the caller judges what it finds.
 *
 * One `INSERT ... ON CONFLICT DO NOTHING`, then a read; never an `upsert` with
 * an empty `update`. Prisma sends that as a read and then an insert, so a
 * writer adding the row between them (a Xero check takes no season key) failed
 * the caller on the unique key (P2002) and rolled its whole transaction back.
 * The one statement waits for a writer that has not committed yet, and the read
 * after it sees the row that writer saved.
 */
export async function ensureMemberSeasonSubscription(
  db: Pick<Prisma.TransactionClient, "memberSubscription">,
  { memberId, seasonYear, status }: { memberId: string; seasonYear: number; status: "NOT_INVOICED" | "NOT_REQUIRED" },
) {
  await db.memberSubscription.createMany({ data: [{ memberId, seasonYear, status }], skipDuplicates: true });
  return db.memberSubscription.findUniqueOrThrow({
    where: { memberId_seasonYear: { memberId, seasonYear } },
    select: { id: true, memberId: true, status: true, xeroInvoiceId: true, voidGeneration: true },
  });
}

export type BilledSeasonRow = { id: string; memberId: string; status: SubscriptionStatus };

/**
 * #4519: the last write of a confirm says again, in its `WHERE`, that every row it
 * billed is as it read it and still neither paid nor on an invoice. A payment
 * marked while the confirm ran saw no charge to pay, so the bill would stay owed
 * by a member who reads as paid: false refuses the whole confirm. A mark that
 * comes after waits here for the commit, finds the new charge and asks for a retry.
 *
 * Billed in the app only, a row that read NOT_REQUIRED becomes NOT_INVOICED. The
 * invoice worker would make it UNPAID; with no invoice nothing else ever would,
 * and a row that is not required can be neither marked paid nor let off.
 *
 * Every member billed must also still be with the club. An approval whose second
 * look at the bill came before this charge lets nothing off, so the bill would stay
 * owed by someone who has left. `FOR SHARE` waits for that approval's write of
 * `cancelledAt` and asks again of what it saved; a charge's own foreign key check
 * does not wait for it, nor does a plain read. An approval that comes later waits
 * here for the commit and then finds the charge. Taken after the season rows, as a
 * mark takes them (`INV-LOCK-002`).
 */
export async function claimBilledSeasonRows(tx: Pick<Prisma.TransactionClient, "$executeRaw" | "memberSubscription">, billed: readonly BilledSeasonRow[], { appOnly }: { appOnly: boolean }): Promise<boolean> {
  if (billed.length === 0) return true;
  let claimed = 0;
  for (const status of [...new Set(billed.map((row) => row.status))].sort()) {
    const { count } = await tx.memberSubscription.updateMany({
      where: { id: { in: billed.filter((row) => row.status === status).map((row) => row.id) }, status, xeroInvoiceId: null },
      data: { status: appOnly && status === "NOT_REQUIRED" ? "NOT_INVOICED" : status },
    });
    claimed += count;
  }
  if (claimed !== billed.length) return false;
  const stillHere = await tx.$executeRaw`SELECT 1 FROM "Member" WHERE "id" IN (${Prisma.join(billed.map((row) => row.memberId))}) AND "cancelledAt" IS NULL ORDER BY "id" FOR SHARE`;
  return stillHere === billed.length;
}
