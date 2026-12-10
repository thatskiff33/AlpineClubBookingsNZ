import type { Prisma, PrismaClient } from "@prisma/client";

/**
 * TEARDOWN ONLY, for real-PostgreSQL suites (#4514, Ledger M2; D1 on #4482).
 *
 * Before M2 a suite could delete its fixture bookings and let the database tidy
 * up behind it: a booking's ledger lines went with it (`ON DELETE CASCADE`), a
 * credit row's booking links were blanked (`SET NULL`), and an organiser's group
 * took its settlement with it. Every one of those keys is RESTRICT now
 * (`INV-MONEY-043`), so the delete is refused instead — which is the point for
 * the application, and a broken teardown for a test.
 *
 * A suite connects as the test database's owner and removes only rows it made.
 * This does, for the given bookings, exactly what those referential actions used
 * to do, so a teardown keeps its old meaning: call it immediately before the
 * suite deletes the bookings (or their modifications). One definition, so no
 * suite re-derives the list (`INV-SSOT`). Never import it outside a test: the
 * application deletes no ledger line, and `booking-ledger-append-only-census`
 * holds that for `src/`.
 *
 * From M3a (#4626) a suite can also post member-money journal batches naming its
 * bookings. Those rows are immutable for every role: triggers refuse UPDATE,
 * DELETE and TRUNCATE (`INV-MONEY-041`). So the journal part runs in one
 * transaction under `SET LOCAL session_replication_role = replica`, which only a
 * superuser may set (CI's race database runs as `postgres`). It removes exactly
 * the batches naming the bookings, by a leg or by a bridge to one of their legacy
 * lines, and every batch linked to those (a reversal, or a leg or application
 * naming one of their obligations or legs), then puts the role back.
 */
type TeardownDb = Pick<PrismaClient, "$executeRaw" | "$queryRaw" | "$transaction">;

export async function releaseBookingFinancialHistoryForTeardown(
  db: TeardownDb,
  bookingIds: readonly string[],
): Promise<void> {
  const ids = [...new Set(bookingIds)];
  if (ids.length === 0) return;
  await db.$transaction((tx) => releaseMemberMoneyJournalForTeardown(tx, ids));
  await db.$executeRaw`DELETE FROM "BookingLedgerLine" WHERE "bookingId" = ANY(${ids}::text[])`;
  await db.$executeRaw`UPDATE "MemberCredit" SET "sourceBookingId" = NULL WHERE "sourceBookingId" = ANY(${ids}::text[])`;
  await db.$executeRaw`UPDATE "MemberCredit" SET "appliedToBookingId" = NULL WHERE "appliedToBookingId" = ANY(${ids}::text[])`;
  await db.$executeRaw`UPDATE "MemberCredit" SET "sourceBookingModificationId" = NULL
    WHERE "sourceBookingModificationId" IN (SELECT "id" FROM "BookingModification" WHERE "bookingId" = ANY(${ids}::text[]))`;
  await db.$executeRaw`DELETE FROM "GroupBookingSettlement"
    WHERE "groupBookingId" IN (SELECT "id" FROM "GroupBooking" WHERE "organiserBookingId" = ANY(${ids}::text[]))`;
}

/**
 * The journal part alone (#4627, Ledger M3b): from M3b the real booking doors
 * post journal batches bridged to the legacy lines they write, so a suite that
 * deletes ledger lines itself (a history made to look pre-ledger, or its own
 * teardown order) releases the journal rows naming those bookings first. The
 * booking is then, for the journal too, one confirmed before M3b.
 */
export async function releaseBookingJournalForTeardown(
  db: Pick<PrismaClient, "$transaction">,
  bookingIds: readonly string[],
): Promise<void> {
  const ids = [...new Set(bookingIds)];
  if (ids.length === 0) return;
  await db.$transaction((tx) => releaseMemberMoneyJournalForTeardown(tx, ids));
}

async function releaseMemberMoneyJournalForTeardown(tx: Prisma.TransactionClient, ids: string[]): Promise<void> {
  // #4525 (M13): a booking's export manifests name the booking and no batch.
  const manifests = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "MemberMoneyExportManifest" WHERE "bookingId" = ANY(${ids}::text[])`;
  if (manifests.length > 0) {
    const manifestIds = manifests.map((row) => row.id);
    await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
    await tx.$executeRaw`DELETE FROM "MemberMoneyExportCoverageRelease" WHERE "manifestId" = ANY(${manifestIds}::text[])`;
    await tx.$executeRaw`DELETE FROM "MemberMoneyExportCoverage" WHERE "manifestId" = ANY(${manifestIds}::text[])`;
    await tx.$executeRaw`DELETE FROM "MemberMoneyExportManifest" WHERE id = ANY(${manifestIds}::text[])`;
    await tx.$executeRaw`SET LOCAL session_replication_role = origin`;
  }
  const batches = await tx.$queryRaw<{ journalId: string; eventId: string }[]>`
    WITH RECURSIVE named(id) AS (
      SELECT "journalId" FROM "MemberMoneyLine" WHERE "bookingId" = ANY(${ids}::text[])
      UNION
      SELECT s."journalId" FROM "MemberMoneySourceLink" s
        JOIN "BookingLedgerLine" b ON b.id = s."bookingLedgerLineId"
        WHERE b."bookingId" = ANY(${ids}::text[])
      UNION
      -- #4628: an event sourced to the booking itself, a ZERO R01 among them, carries no line naming it.
      SELECT j.id FROM "MemberMoneyJournal" j JOIN "MemberMoneyEvent" e ON e.id = j."eventId"
        WHERE e."sourceKind" = 'BOOKING' AND e."sourceIdentity" = ANY(${ids}::text[])
      UNION
      SELECT linked.id FROM named n CROSS JOIN LATERAL (
        SELECT j.id FROM "MemberMoneyJournal" j WHERE j."reversesJournalId" = n.id
        UNION SELECT l."journalId" FROM "MemberMoneyLine" l
          JOIN "MemberMoneyObligation" o ON o.id = l."obligationId" WHERE o."journalId" = n.id
        UNION SELECT a."journalId" FROM "MemberMoneyApplication" a
          JOIN "MemberMoneyObligation" o ON o.id = a."obligationId" WHERE o."journalId" = n.id
        UNION SELECT a."journalId" FROM "MemberMoneyApplication" a
          JOIN "MemberMoneyLine" l ON l.id = a."sourceLineId" WHERE l."journalId" = n.id
      ) linked
    )
    SELECT j.id AS "journalId", j."eventId" FROM "MemberMoneyJournal" j WHERE j.id IN (SELECT id FROM named)`;
  if (batches.length === 0) return;
  await deleteMemberMoneyBatches(tx, batches.map((batch) => batch.journalId), batches.map((batch) => batch.eventId));
}

/**
 * #4520 (M8 PR 2): batches that name no booking (a Stripe fee or payout, a synthetic capture), released by their
 * event keys: every event whose key contains `fragment` (a suite's own id prefix), with its journal. Same rules as
 * above: teardown only, as the database owner.
 */
export async function releaseMemberMoneyEventsForTeardown(db: Pick<PrismaClient, "$transaction">, fragment: string): Promise<void> {
  if (fragment.length < 8) throw new Error("A teardown fragment must name the suite's own ids");
  await db.$transaction(async (tx) => {
    const batches = await tx.$queryRaw<{ journalId: string; eventId: string }[]>`
      SELECT j.id AS "journalId", e.id AS "eventId" FROM "MemberMoneyEvent" e JOIN "MemberMoneyJournal" j ON j."eventId" = e.id
      WHERE strpos(e."eventKey", ${fragment}::text) > 0`;
    if (batches.length > 0) await deleteMemberMoneyBatches(tx, batches.map((batch) => batch.journalId), batches.map((batch) => batch.eventId));
  });
}

/**
 * Credit batches that may name no booking (a grant, an opening balance, a merge transfer), released by the
 * members their lines name, with every batch holding an application that collects one of their obligations
 * (as the per-suite copies this replaced deleted those applications). Same rules as above: teardown only,
 * as the database owner, for the suite's own members.
 */
export async function releaseMemberJournalsForTeardown(db: Pick<PrismaClient, "$transaction">, memberIds: readonly string[]): Promise<void> {
  const ids = [...new Set(memberIds)];
  if (ids.length === 0) return;
  await db.$transaction(async (tx) => {
    const batches = await tx.$queryRaw<{ journalId: string; eventId: string }[]>`
      WITH named AS (SELECT DISTINCT "journalId" AS id FROM "MemberMoneyLine" WHERE "memberId" = ANY(${ids}::text[]))
      SELECT j.id AS "journalId", j."eventId" FROM "MemberMoneyJournal" j
      WHERE j.id IN (SELECT id FROM named)
        OR j.id IN (SELECT a."journalId" FROM "MemberMoneyApplication" a
          JOIN "MemberMoneyObligation" o ON o.id = a."obligationId" WHERE o."journalId" IN (SELECT id FROM named))`;
    if (batches.length > 0) await deleteMemberMoneyBatches(tx, batches.map((batch) => batch.journalId), batches.map((batch) => batch.eventId));
  });
}

async function deleteMemberMoneyBatches(tx: Prisma.TransactionClient, journals: string[], events: string[]): Promise<void> {
  await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
  // #4516 (M4c): a reservation names its obligation and its funding batch, and a release its reservation.
  const reservations = tx.$queryRaw<{ id: string }[]>`SELECT r.id FROM "MemberMoneyRefundReservation" r
    WHERE r."fundingJournalId" = ANY(${journals}::text[])
      OR r."obligationId" IN (SELECT o.id FROM "MemberMoneyObligation" o WHERE o."journalId" = ANY(${journals}::text[]))`;
  const reservationIds = (await reservations).map((row) => row.id);
  await tx.$executeRaw`DELETE FROM "MemberMoneyRefundReservationRelease" WHERE "reservationId" = ANY(${reservationIds}::text[])`;
  await tx.$executeRaw`DELETE FROM "MemberMoneyRefundReservation" WHERE id = ANY(${reservationIds}::text[])`;
  await tx.$executeRaw`DELETE FROM "MemberMoneyApplication" WHERE "journalId" = ANY(${journals}::text[])`;
  await tx.$executeRaw`DELETE FROM "MemberMoneySourcePosting" WHERE "journalId" = ANY(${journals}::text[])`;
  await tx.$executeRaw`DELETE FROM "MemberMoneyLine" WHERE "journalId" = ANY(${journals}::text[])`;
  await tx.$executeRaw`DELETE FROM "MemberMoneyObligation" WHERE "journalId" = ANY(${journals}::text[])`;
  await tx.$executeRaw`DELETE FROM "MemberMoneySourceLink" WHERE "journalId" = ANY(${journals}::text[])`;
  await tx.$executeRaw`DELETE FROM "MemberMoneyJournal" WHERE id = ANY(${journals}::text[])`;
  await tx.$executeRaw`DELETE FROM "MemberMoneyEvent" WHERE id = ANY(${events}::text[])`;
  await tx.$executeRaw`SET LOCAL session_replication_role = origin`;
}
