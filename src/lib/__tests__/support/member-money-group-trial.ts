/**
 * A group's history posted by the member-money trial run, looked at from inside and then rolled back (#4521, Ledger M9 part
 * 2b): what the run says of it, and what its journal holds, so a stripped group can be held to the live one. Shared by
 * `member-money-back-post-group.realdb.test.ts` and the groups paid twice in `member-money-group-refunds.realdb.test.ts`.
 */
import type { Prisma, PrismaClient } from "@prisma/client";

import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import type { TrialGroupOutcome } from "@/lib/member-money-back-post-group-report";
import { formatCents } from "@/lib/utils";

const ROLLED_BACK = "rolled back by the test";

/** Each joiner's balance by account and open refund debt, the group's own cash, and the day of each receipt of the settlement. */
export async function groupProjection(db: Prisma.TransactionClient, settlementId: string) {
  const { groupBooking } = await db.groupBookingSettlement.findUniqueOrThrow({ where: { id: settlementId }, select: { groupBooking: { select: { organiserBookingId: true } } } });
  const joiners = await db.booking.findMany({ where: { parentBookingId: groupBooking.organiserBookingId }, select: { id: true } });
  const receipt = { journal: { event: { eventKey: { startsWith: `group-receipt:${settlementId}` } } } };
  const lines = await db.memberMoneyLine.findMany({ where: { OR: [{ bookingId: { in: joiners.map(({ id }) => id) } }, receipt] },
    include: { obligation: { select: { obligationKey: true } }, journal: { select: { event: { select: { eventKey: true, effectiveAt: true } } } } } });
  const balances: Record<string, number> = {};
  const debts: Record<string, number> = {};
  for (const line of lines) {
    const cents = line.side === "DEBIT" ? line.amountCents : -line.amountCents;
    const key = `${line.bookingId ?? "group"} ${line.account}`;
    balances[key] = (balances[key] ?? 0) + cents;
    if (line.account === "REFUND_PAYABLE") debts[line.obligation!.obligationKey] = (debts[line.obligation!.obligationKey] ?? 0) + cents;
  }
  const days = Object.fromEntries(lines.map(({ journal: { event } }) => [event.eventKey, event.effectiveAt.toISOString().slice(0, 10)]));
  return {
    balances: Object.fromEntries(Object.entries(balances).filter(([, cents]) => cents !== 0).sort(([left], [right]) => (left < right ? -1 : 1))),
    debts: Object.fromEntries(Object.entries(debts).sort(([left], [right]) => (left < right ? -1 : 1))),
    days,
  };
}

/** Post one group's history as the trial does, look inside before it is rolled back, and leave nothing. */
export async function lookAtGroup(prisma: PrismaClient, settlementId: string) {
  const { resolveBookingMoneyPostingContext } = await import("@/lib/member-money/doors");
  const { postGroupHistory } = await import("@/lib/member-money-back-post-group");
  const context = { journal: await resolveBookingMoneyPostingContext(), currency: "NZD", acknowledgements: [], wholeHistory: true as const, money: (cents: number) => formatCents(cents, CLUB_FORMAT_TEST) };
  const seen: { outcome?: TrialGroupOutcome; journal?: Awaited<ReturnType<typeof groupProjection>> } = {};
  await prisma.$transaction(async (tx) => {
    seen.outcome = await postGroupHistory(tx, settlementId, context);
    seen.journal = await groupProjection(tx, settlementId);
    throw new Error(ROLLED_BACK);
  }, { timeout: 60_000 }).catch((error: Error) => { if (error.message !== ROLLED_BACK) throw error; });
  return { outcome: seen.outcome!, journal: seen.journal! };
}
