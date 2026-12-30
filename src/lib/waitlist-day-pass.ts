import type { Prisma } from "@prisma/client";

/**
 * Claim a lodge's one waitlist offer pass for a club day (`INV-CAP-045`).
 *
 * Call it inside the offer pass's own transaction, once `lock(1)` and the lodge
 * keys are held, so the claim commits or rolls back with the offer. True for the
 * one caller that may go on; false when the day is already claimed.
 *
 * Also false, with nothing written, when the lodge is closed. The caller chose
 * the lodge before it held a lock, and closing a lodge takes the same lodge key,
 * so only this read settles it. The claim is then still there if the lodge
 * reopens that day.
 */
export async function claimWaitlistDayPass(
  tx: Prisma.TransactionClient,
  lodgeId: string,
  today: Date,
): Promise<boolean> {
  const lodge = await tx.lodge.findUnique({ where: { id: lodgeId }, select: { active: true } });
  if (!lodge?.active) return false;

  const moved = await tx.waitlistDayPass.updateMany({
    where: { lodgeId, clubDay: { lt: today } },
    data: { clubDay: today },
  });
  if (moved.count === 1) return true;
  // No row yet, or one already at this day: only the first inserts.
  const first = await tx.waitlistDayPass.createMany({
    data: [{ lodgeId, clubDay: today }],
    skipDuplicates: true,
  });
  return first.count === 1;
}
