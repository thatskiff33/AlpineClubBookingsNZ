import { compareOrdinal } from "@/lib/ordinal-order";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { MemberMoneyPlanError, repairBookingRefundFamilies, type RefundFamilyClose } from "@/lib/member-money";
import type { BookingJournalContext } from "@/lib/member-money/doors";
import { prisma } from "@/lib/prisma";

/** What one repair run did: each booking's closes, and each booking whose families the journal refused to close. */
export interface RefundFamilyRepairRun {
  posted: number;
  closed: { bookingId: string; closes: RefundFamilyClose[] }[];
  refused: { bookingId: string; problems: string[] }[];
}

/**
 * The #5438 repair over the bookings the read-only census lists with a repairable `REFUND_PAYABLE_UNBALANCED` family
 * (`pnpm run member-money:refund-reservations --repair-refund-families`, owner-run). Each booking is its own
 * transaction (`repairBookingRefundFamilies`, which takes `lock(1)`, so INV-LOCK-006's budget), in a stable order.
 * A booking the journal refuses (a `MemberMoneyPlanError`: its family changed since the census read it, or a close
 * would not net every member to 0) rolls back alone and is recorded with its problems; the run carries on, so one bad
 * booking never stops the rest. Any other error is a fault and stops the run. The context is resolved before any
 * transaction (`INV-LOCK-004`). No provider call.
 */
export async function repairRefundFamilies(context: BookingJournalContext, bookingIds: Iterable<string>): Promise<RefundFamilyRepairRun> {
  const run: RefundFamilyRepairRun = { posted: 0, closed: [], refused: [] };
  for (const bookingId of [...new Set(bookingIds)].sort(compareOrdinal)) {
    try {
      const closes = await prisma.$transaction((tx) => repairBookingRefundFamilies(tx, context, bookingId), LOCK1_HOLDER_TRANSACTION_BUDGET);
      if (closes.length > 0) run.closed.push({ bookingId, closes });
      run.posted += closes.length;
    } catch (error) {
      if (!(error instanceof MemberMoneyPlanError)) throw error;
      run.refused.push({ bookingId, problems: [...error.problems] });
    }
  }
  return run;
}
