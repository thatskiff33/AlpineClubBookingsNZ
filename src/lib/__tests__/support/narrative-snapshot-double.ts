/**
 * #4069 stage 2: the booking narrative's two loaders (the booking page's
 * `booking-detail-history.ts`, the pay link's `payment-link-context.ts`) read
 * their money facts inside `withReadOnlySnapshot`, through the snapshot's
 * client only. Their unit suites stub the database with a flat object; these
 * two helpers let such a double serve that snapshot and the cash-cover answer.
 *
 * Real PostgreSQL, the real reader and the real writers are
 * `booking-narrative-cash-cover.realdb.test.ts`.
 */
import type { Prisma } from "@prisma/client";
import { deriveBookingCashCover, type BookingCashCover, type BookingCashSnapshot } from "@/lib/booking-cash-evidence";
import { deriveBookingAppliedCreditCents } from "@/lib/member-credit";

/** The double, serving `withReadOnlySnapshot`: its transaction client is itself. */
export function servesItsOwnSnapshot<T extends object>(double: T): T {
  return Object.assign(double, {
    $transaction: async (run: (tx: T) => unknown) => run(double),
    $executeRaw: async () => 0,
  });
}

/**
 * `readBookingCashCover` over the fixture the double's `booking.findUnique`
 * returns: the REAL pure answer (`deriveBookingCashCover`) with the ledger's
 * applied credit read through `tx`, for a booking with no dispute, no
 * superseded capture and no organiser group. A suite whose case needs another
 * answer says so with its own mock value.
 */
export async function fixtureCashCover(tx: Prisma.TransactionClient, bookingId: string): Promise<BookingCashCover | null> {
  // The fixture is the suite's whole booking row; what it leaves out reads as a plain booking would.
  const booking = (await tx.booking.findUnique({ where: { id: bookingId } })) as Record<string, unknown> | null;
  if (!booking) return null;
  const payment = booking.payment as Record<string, unknown> | null;
  return deriveBookingCashCover({
    booking: { deletedAt: null, manualRefundTasks: [], creditsFromCancellation: [], organiserSettled: false, parentBookingId: null, ...booking } as unknown as BookingCashSnapshot["booking"],
    payment: payment ? ({ transactions: [], dashboardRefundAnswers: [], recoveryOperations: [], refunds: [], ...payment } as unknown as BookingCashSnapshot["payment"]) : null,
    appliedCreditCents: await deriveBookingAppliedCreditCents(bookingId, tx),
    disputedCaptureCents: 0,
    supersededOwnership: { owning: [], owedAgainByIntent: new Map() },
    group: null,
  });
}
