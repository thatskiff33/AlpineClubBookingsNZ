import { createAuditLog } from "@/lib/audit";
import { compareOrdinal } from "@/lib/ordinal-order";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { MemberMoneyPlanError, repairBookingRefundFamilies, type RefundFamilyClose } from "@/lib/member-money";
import type { BookingJournalContext } from "@/lib/member-money/doors";
import { prisma } from "@/lib/prisma";

/**
 * What one repair run did: each booking's closes, each booking whose families the journal refused to close, and the
 * booking a fault stopped the run at (anything but a refusal: a timeout, a lost connection), with every booking before
 * it already committed.
 */
export interface RefundFamilyRepairRun {
  posted: number;
  closed: { bookingId: string; closes: RefundFamilyClose[] }[];
  refused: { bookingId: string; problems: string[] }[];
  failed: { bookingId: string; error: string } | null;
}

/**
 * The #5438 repair over the bookings the read-only census lists with a repairable `REFUND_PAYABLE_UNBALANCED` family
 * (`pnpm run member-money:refund-reservations --repair-refund-families`, owner-run). Each booking is its own
 * transaction (`repairBookingRefundFamilies`, which takes `lock(1)`, so INV-LOCK-006's budget), in a stable order, and
 * a booking it closes writes its audit row in that same transaction, as the owner's OPERATOR release does.
 *
 * A booking the journal refuses (a `MemberMoneyPlanError`: its family changed since the census read it, or no close
 * would net every member to 0) rolls back alone and is recorded with its problems; the run carries on, so one bad
 * booking never stops the rest. Any other error is a fault: it rolls back that booking, is recorded in `failed`, and
 * stops the run, returning what the bookings before it committed so the owner can record it. The context is resolved
 * before any transaction (`INV-LOCK-004`). No provider call.
 */
export async function repairRefundFamilies(context: BookingJournalContext, bookingIds: Iterable<string>): Promise<RefundFamilyRepairRun> {
  const run: RefundFamilyRepairRun = { posted: 0, closed: [], refused: [], failed: null };
  for (const bookingId of [...new Set(bookingIds)].sort(compareOrdinal)) {
    try {
      const closes = await prisma.$transaction(async (tx) => {
        const posted = await repairBookingRefundFamilies(tx, context, bookingId);
        if (posted.length > 0) {
          await createAuditLog({ category: "payment", action: "booking-payment.refund-family.closed-by-operator", targetId: bookingId,
            entityType: "Booking", entityId: bookingId, severity: "critical", outcome: "success",
            summary: "An owner's repair closed a refund debt a whole withdrawal left unbalanced after a member merge; journal only, nobody was paid or charged.",
            metadata: { closes: posted.map((close) => ({ rootKey: close.rootKey, eventKey: close.eventKey,
              amountCents: close.legs.filter((leg) => leg.side === "CREDIT").reduce((n, leg) => n + leg.cents, 0) })) } }, tx);
        }
        return posted;
      }, LOCK1_HOLDER_TRANSACTION_BUDGET);
      if (closes.length > 0) run.closed.push({ bookingId, closes });
      run.posted += closes.length;
    } catch (error) {
      if (error instanceof MemberMoneyPlanError) {
        run.refused.push({ bookingId, problems: [...error.problems] });
        continue;
      }
      run.failed = { bookingId, error: error instanceof Error ? error.message : String(error) };
      break;
    }
  }
  return run;
}
