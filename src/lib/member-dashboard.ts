import type { Prisma } from "@prisma/client";
import { outstandingAdditionalAskCents } from "@/lib/additional-payment-ask";
import { readBookingOwnDueCents } from "@/lib/booking-amount-owed";
import { openReviewBlocksNewPayment } from "@/lib/booking-review";
import { isBookingOwnAmountOwed } from "@/lib/booking-status";

interface DashboardPaymentAsk {
  status: string;
  additionalAmountCents: number;
  additionalPaymentStatus: string | null;
}

/** A payment-owed booking row as the dashboard reads it from the database. */
export interface DashboardPaymentRow {
  id: string;
  status: string;
  finalPriceCents: number;
  requiresAdminReview: boolean;
  adminReviewStatus: string | null;
  payment: (DashboardPaymentAsk & { changeFeeCents: number | null }) | null;
}

export const DASHBOARD_PAYMENT_ROW_SELECT = {
  id: true,
  status: true,
  finalPriceCents: true,
  requiresAdminReview: true,
  adminReviewStatus: true,
  payment: {
    select: {
      status: true,
      additionalAmountCents: true,
      additionalPaymentStatus: true,
      changeFeeCents: true,
    },
  },
} satisfies Prisma.BookingSelect;

export interface DashboardPaymentSnapshot {
  id: string;
  status: string;
  /**
   * What the booking itself still asks the member to pay: `readBookingOwnDueCents`,
   * the one read's floored `dueCents` (price plus recorded change fee, less
   * ledger credit), so the card quotes the booking page's Amount due. Zero when
   * the booking is not payment-owed, its payment has succeeded, or an open
   * review keeps it from being paid (`INV-MOD-013`).
   */
  amountDueCents: number;
  payment: DashboardPaymentAsk | null;
}

export interface DashboardPaymentSummary {
  /** The bookings that owe something, so the card's count and link agree. */
  bookingIds: string[];
  totalCents: number;
}

/**
 * #4944 (`INV-PAY-119`): reads what each payment-owed booking still owes
 * through `readBookingOwnDueCents`, over the one read the booking page and the
 * card intent share, so the dashboard's Payment Owed card cannot quote a different
 * figure. The floored `dueCents`, never `owedCents`: credit beyond one
 * booking's worth must not lower the total for the member's others.
 */
export async function loadDashboardPaymentSnapshots(
  rows: readonly DashboardPaymentRow[],
): Promise<DashboardPaymentSnapshot[]> {
  return Promise.all(
    rows.map(async (row) => ({
      id: row.id,
      status: row.status,
      // A bank-transfer booking counts: its member still owes the transfer.
      amountDueCents: openReviewBlocksNewPayment(row) ? 0 : await readBookingOwnDueCents(row),
      payment: row.payment,
    })),
  );
}

export function getDashboardPaymentOwedCents(booking: DashboardPaymentSnapshot) {
  let owedCents = 0;

  if (isBookingOwnAmountOwed(booking)) {
    owedCents += booking.amountDueCents;
  }

  // #3340 (`INV-SSOT-001`): the unpaid balance of an extra is read through the
  // one function that knows what "still owed" means, not restated here. This was
  // a hand-written copy of the same two conditions, and a copy is how the
  // member's dashboard total comes to disagree with the chase and with the ask.
  owedCents += outstandingAdditionalAskCents(booking.payment);

  return owedCents;
}

export function summarizeMemberPaymentOwed(
  bookings: DashboardPaymentSnapshot[],
): DashboardPaymentSummary {
  return bookings.reduce<DashboardPaymentSummary>(
    (summary, booking) => {
      const owedCents = getDashboardPaymentOwedCents(booking);

      if (owedCents > 0) {
        summary.bookingIds.push(booking.id);
        summary.totalCents += owedCents;
      }

      return summary;
    },
    { bookingIds: [], totalCents: 0 },
  );
}
