import type { Prisma } from "@prisma/client";
import { outstandingAdditionalAskCents } from "@/lib/additional-payment-ask";
import { readBookingAmountOwed, readBookingOwnDueCents } from "@/lib/booking-amount-owed";
import { HOLD_PAID_NOW_WHERE, isHoldPaidNow, isOwnAmountDueNow, type BookingPaymentFlowState } from "@/lib/booking-payment-flow";
import { openReviewBlocksNewPayment } from "@/lib/booking-review";
import { PAYMENT_OWED_BOOKING_STATUSES } from "@/lib/booking-status";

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
  hasNonMembers: boolean;
  organiserSettled: boolean;
  payment: (DashboardPaymentAsk & { changeFeeCents: number | null }) | null;
}

export const DASHBOARD_PAYMENT_ROW_SELECT = {
  id: true,
  status: true,
  finalPriceCents: true,
  requiresAdminReview: true,
  adminReviewStatus: true,
  hasNonMembers: true,
  organiserSettled: true,
  payment: {
    select: {
      status: true,
      additionalAmountCents: true,
      additionalPaymentStatus: true,
      changeFeeCents: true,
    },
  },
} satisfies Prisma.BookingSelect;

/** Any one of these can owe something, so the dashboard reads the booking (its `OR`). */
export const DASHBOARD_PAYMENT_ASK_WHERE: Prisma.BookingWhereInput[] = [
  { status: { in: [...PAYMENT_OWED_BOOKING_STATUSES] } },
  HOLD_PAID_NOW_WHERE,
  { payment: { is: { additionalAmountCents: { gt: 0 } } } },
];

export interface DashboardPaymentSnapshot extends BookingPaymentFlowState {
  id: string;
  /**
   * What the booking itself still asks the member to pay: `readBookingOwnDueCents`,
   * the one read's floored `dueCents` (price plus recorded change fee, less
   * ledger credit), so the card quotes the booking page's Amount due. Zero when
   * the booking is not payment-owed, its payment has succeeded, or an open
   * review keeps it from being paid (`INV-MOD-013`). A hold paid now
   * (`isHoldPaidNow`, `INV-HOST-058`) asks for its price here too.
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
      hasNonMembers: row.hasNonMembers,
      organiserSettled: row.organiserSettled,
      // A bank-transfer booking counts: its member still owes the transfer.
      amountDueCents: openReviewBlocksNewPayment(row) ? 0 : await readDueNowCents(row),
      payment: row.payment,
    })),
  );
}

/** A hold paid now is not in a payment-owed status, so its figure is read directly. */
async function readDueNowCents(row: DashboardPaymentRow): Promise<number> {
  return isHoldPaidNow(row) ? (await readBookingAmountOwed(row)).dueCents : readBookingOwnDueCents(row);
}

export function getDashboardPaymentOwedCents(booking: DashboardPaymentSnapshot) {
  let owedCents = 0;

  if (isOwnAmountDueNow(booking, booking.amountDueCents)) {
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
