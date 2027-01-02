/**
 * The club's GST number (#5291, `INV-CONFIG-007`): the one reader and the one
 * writer of `ClubGstNumberSettings`. One club-wide value, printed on the "Tax
 * invoice" the app makes while the Xero module is off. It changes no figure, so
 * it is saved with finance edit, while the dated GST periods stay Full Admin.
 *
 * The reader is strict: a failed read throws, and is never read as "not set".
 *
 * Lock-free (`INV-LOCK-001`): one serializable read-then-write of this row and
 * its audit row, no journal write, no advisory key.
 */
import type { Prisma, PrismaClient } from "@prisma/client";
import { buildStructuredAuditLogCreateArgs, getAuditRequestContext } from "@/lib/audit";
import { prisma } from "@/lib/prisma";

const CLUB_GST_NUMBER_SETTINGS_ID = "default";

/** The club's GST number, or null when none is set. */
export async function readClubGstNumber(
  db: Pick<Prisma.TransactionClient, "clubGstNumberSettings"> = prisma,
): Promise<string | null> {
  const row = await db.clubGstNumberSettings.findUnique({
    where: { id: CLUB_GST_NUMBER_SETTINGS_ID },
    select: { gstNumber: true },
  });
  return row?.gstNumber?.trim() || null;
}

export const CLUB_GST_NUMBER_UNCHANGED_MESSAGE = "That is already the club's GST number, so there is nothing to save.";

/** Save or clear (null) the number, already through `parseClubGstNumber`. False when it was already that. */
export async function saveClubGstNumber(
  db: PrismaClient,
  input: { gstNumber: string | null; actingMemberId: string; request: Request },
): Promise<{ changed: boolean }> {
  return db.$transaction((tx) => writeClubGstNumber(tx, input), { isolationLevel: "Serializable" });
}

async function writeClubGstNumber(
  tx: Prisma.TransactionClient,
  input: { gstNumber: string | null; actingMemberId: string; request: Request },
): Promise<{ changed: boolean }> {
  const before = await readClubGstNumber(tx);
  if (before === input.gstNumber) return { changed: false };
  const data = { gstNumber: input.gstNumber, updatedByMemberId: input.actingMemberId };
  await tx.clubGstNumberSettings.upsert({
    where: { id: CLUB_GST_NUMBER_SETTINGS_ID },
    create: { id: CLUB_GST_NUMBER_SETTINGS_ID, ...data },
    update: data,
  });
  await tx.auditLog.create(
    buildStructuredAuditLogCreateArgs({
      action: "CLUB_GST_NUMBER_SAVED",
      actor: { memberId: input.actingMemberId },
      entity: { type: "ClubGstNumberSettings", id: CLUB_GST_NUMBER_SETTINGS_ID },
      category: "admin",
      severity: "important",
      outcome: "success",
      summary: input.gstNumber === null ? "Club GST number cleared" : "Club GST number saved",
      metadata: { before, after: input.gstNumber },
      request: getAuditRequestContext(input.request),
    }),
  );
  return { changed: true };
}
