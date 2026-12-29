import type { Prisma } from "@prisma/client";
import { lockNamedMember } from "@/lib/family-group-membership";
import {
  auditEmailInheritanceSourceChange,
  EMAIL_INHERITANCE_SUBJECT_SELECT,
  type EmailInheritanceReconcileOrigin,
  type EmailInheritanceSubject,
  readChosenEmailSources,
  reconcileEmailInheritanceAfterSourceChange,
  settledEmailColumns,
} from "@/lib/member-email-inheritance";

/** The member's own columns that decide whose email they get, as a write that changes some of them. */
export type EmailInheritanceChanges = Partial<Omit<EmailInheritanceSubject, "id">>;
type SettledEmail = Partial<Pick<EmailInheritanceSubject, "inheritEmailFromId" | "inheritEmailChoiceId">>;

/**
 * `reconcileEmailInheritanceForMemberChange` for one member whose own row
 * the caller is about to write, with their settled email in that SAME write
 * (ALP-1306). `write` sends the one UPDATE: `data`, then the columns it is given.
 * It must send the SAME `data` object: the email is settled for a row holding it.
 *
 * Settling it in a second UPDATE makes PostgreSQL check every foreign key on the
 * row again. That needs the billing family's row and the first parent's, which a
 * removal of that parent can hold while it waits for this row: a deadlock.
 *
 * So the row is held BEFORE the read that decides, and whoever the write would
 * newly name as chosen or as source is held before that (`lockNamedMember` says
 * why). Call it after every family row the transaction takes.
 */
export async function writeMemberWithSettledEmail<Written>(
  tx: Prisma.TransactionClient,
  member: { id: string; data: EmailInheritanceChanges },
  origin: EmailInheritanceReconcileOrigin,
  write: (settled: SettledEmail) => Promise<Written>,
): Promise<Written> {
  const { id, data } = member;
  const settle = async () => {
    const stored = await tx.member.findUniqueOrThrow({ where: { id }, select: EMAIL_INHERITANCE_SUBJECT_SELECT });
    const saving = { ...stored, ...data };
    return { stored, saving, settled: settledEmailColumns(saving, await readChosenEmailSources(tx, [saving])) };
  };

  // Only somebody newly named: a hold on anybody else can refuse their removal for nothing.
  const { stored, settled: expected } = await settle();
  const newlyNamed = (["inheritEmailFromId", "inheritEmailChoiceId"] as const)
    .map((column) => (expected[column] === stored[column] ? null : expected[column]))
    .find(Boolean);
  if (newlyNamed) await lockNamedMember(tx, newlyNamed);
  await tx.$executeRaw`SELECT 1 FROM "Member" WHERE "id" = ${id} FOR NO KEY UPDATE`;

  const { saving, settled } = await settle();
  const pointerMoves = settled.inheritEmailFromId !== saving.inheritEmailFromId;
  const written = await write({
    ...(pointerMoves ? { inheritEmailFromId: settled.inheritEmailFromId } : {}),
    ...(settled.inheritEmailChoiceId !== saving.inheritEmailChoiceId
      ? { inheritEmailChoiceId: settled.inheritEmailChoiceId }
      : {}),
  });
  if (pointerMoves) {
    await auditEmailInheritanceSourceChange(tx, origin, {
      subjectMemberId: id,
      previousSourceMemberId: saving.inheritEmailFromId,
      newSourceMemberId: settled.inheritEmailFromId,
    });
  }
  await reconcileEmailInheritanceAfterSourceChange(tx, [id], origin);
  return written;
}
