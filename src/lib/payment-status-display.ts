import {
  isCancellationCreditRestoreRow,
  type CreditRestoreEvidence,
} from "@/lib/member-credit-booking-rows";

/**
 * A credit row minted from the booking (`creditsFromCancellation`). `type` and
 * `restoredFromBookingId` are required because the restore test
 * (`isCancellationCreditRestoreRow`) reads them: a restore written before the
 * marker existed is told apart by its type and description.
 */
export interface CancellationCreditEntry extends CreditRestoreEvidence {
  amountCents: number;
}

export interface PaymentDisplayStatusInput {
  bookingStatus?: string;
  paymentStatus: string;
  refundedAmountCents: number;
  credits?: CancellationCreditEntry[];
  /**
   * #3991: the viewer cannot see the booking owner's account credit (the
   * booking page's `canSeeOwnerCredit` is false — a linked guest). A settlement
   * that issued credit then reads neutrally rather than "Credit Issued".
   */
  ownerCreditHidden?: boolean;
  /**
   * ALP-941: `bookingPaymentTaken`'s answer for this booking, as a yes or no.
   * REQUIRED, with no default: every surface that shows the badge asks the one
   * rule, so none can say a payment was kept, or refunded, beside a headline
   * saying none was taken. A cancelled booking settled wholly by account
   * credit holds a $0 SUCCEEDED payment; a never-paid Internet Banking payment
   * can be folded to PARTIALLY_REFUNDED by a Xero credit note (#3924).
   */
  paymentTaken: boolean;
}

export interface PaymentDisplayStatus {
  label: string;
  toneStatus: string;
  detail: string | null;
}

const CANCELLATION_CREDIT_PREFIX = "Cancellation refund for booking";

/**
 * What a cancelled booking's outcome says when no payment was taken: the
 * badge's detail here, and the Cancellation Outcome card's line for a booking
 * with no payment row at all (`INV-SSOT`).
 */
export const NO_ORIGINAL_PAYMENT_CAPTURED_SENTENCE =
  "No original payment was captured for this booking, so nothing needed to be returned.";

/** A payment that has not taken money yet; cancelled in one of these, the booking was "Cancelled Before Payment". */
const NOT_YET_PAID_STATUSES: ReadonlySet<string> = new Set(["PENDING", "FAILED", "PROCESSING"]);

function humanizeStatus(status: string): string {
  return status
    .toLowerCase()
    .split("_")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

export function getCancellationSettlementBreakdown(
  refundedAmountCents: number,
  credits: CancellationCreditEntry[] = []
) {
  let accountCreditCents = 0;
  let restoredAppliedCreditCents = 0;

  for (const credit of credits) {
    if (isCancellationCreditRestoreRow(credit)) {
      restoredAppliedCreditCents += credit.amountCents;
      continue;
    }
    if ((credit.description ?? "").startsWith(CANCELLATION_CREDIT_PREFIX)) {
      accountCreditCents += credit.amountCents;
    }
  }

  return {
    accountCreditCents,
    restoredAppliedCreditCents,
    refundToOriginalMethodCents: Math.max(
      refundedAmountCents - accountCreditCents,
      0
    ),
  };
}

/** A row of the finance payments list, as much of it as its status badge reads. */
export interface PaymentListRowForDisplay {
  status: string;
  refundedAmountCents: number;
  /** `bookingPaymentTaken`'s answer for the row's booking, worked out by the payments service. */
  paymentTaken: boolean;
  booking: { status: string; creditsFromCancellation: CancellationCreditEntry[] };
}

/**
 * The finance payments list's status badge for one of its rows (ALP-941). The
 * screen and the test that holds it to diagnostics both build the badge here,
 * so neither can leave out the row's `paymentTaken`.
 */
export function getPaymentListRowDisplayStatus(row: PaymentListRowForDisplay): PaymentDisplayStatus {
  return getPaymentDisplayStatus({
    bookingStatus: row.booking.status,
    paymentStatus: row.status,
    refundedAmountCents: row.refundedAmountCents,
    credits: row.booking.creditsFromCancellation,
    paymentTaken: row.paymentTaken,
  });
}

export function getPaymentDisplayStatus({
  bookingStatus,
  paymentStatus,
  refundedAmountCents,
  credits = [],
  ownerCreditHidden = false,
  paymentTaken,
}: PaymentDisplayStatusInput): PaymentDisplayStatus {
  const cancelled = bookingStatus === "CANCELLED";
  if (cancelled && NOT_YET_PAID_STATUSES.has(paymentStatus)) {
    return {
      label: "Cancelled Before Payment",
      toneStatus: paymentStatus,
      detail: "No successful original payment was captured for this booking.",
    };
  }

  // ALP-941: asked before any refund or "retained" wording, whatever the
  // payment's status. Those claim a payment was taken and returned or kept;
  // told that none was, say that instead, in the words the outcome uses with
  // no payment row.
  if (cancelled && !paymentTaken) {
    return {
      label: "Cancelled - No Payment Taken",
      toneStatus: paymentStatus,
      detail: NO_ORIGINAL_PAYMENT_CAPTURED_SENTENCE,
    };
  }

  const { accountCreditCents, refundToOriginalMethodCents } =
    getCancellationSettlementBreakdown(refundedAmountCents, credits);

  if (paymentStatus === "REFUNDED" || paymentStatus === "PARTIALLY_REFUNDED") {
    if (accountCreditCents > 0 && ownerCreditHidden) {
      return {
        label: paymentStatus === "REFUNDED" ? "Settled on Cancellation" : "Partly Settled on Cancellation",
        toneStatus: paymentStatus,
        detail: "Settled under the cancellation policy in effect at the time.",
      };
    }

    if (accountCreditCents > 0 && refundToOriginalMethodCents > 0) {
      return {
        label:
          paymentStatus === "REFUNDED"
            ? "Credit Issued + Card Refund"
            : "Partial Credit + Card Refund",
        toneStatus: paymentStatus,
        detail:
          "Returned partly as member credit and partly to the original payment method.",
      };
    }

    if (accountCreditCents > 0) {
      return {
        label:
          paymentStatus === "REFUNDED"
            ? "Credit Issued"
            : "Partial Credit Issued",
        toneStatus: paymentStatus,
        detail: "Held as member credit for a future booking.",
      };
    }

    return {
      label:
        paymentStatus === "REFUNDED"
          ? "Refunded to Card"
          : "Partially Refunded to Card",
      toneStatus: paymentStatus,
      detail: "Returned to the original payment method.",
    };
  }

  if (cancelled && paymentStatus === "SUCCEEDED" && refundedAmountCents === 0) {
    return {
      label: "Cancelled - No Refund",
      toneStatus: "SUCCEEDED",
      detail: "Original payment was retained under the cancellation policy.",
    };
  }

  if (paymentStatus === "PROCESSING") {
    return {
      label: "Awaiting Payment Confirmation",
      toneStatus: "PROCESSING",
      detail:
        "Charge attempt created and waiting on Stripe confirmation or cardholder authentication.",
    };
  }

  const labels: Record<string, string> = {
    PENDING: "Pending",
    SUCCEEDED: "Paid",
    FAILED: "Payment Failed",
  };

  return {
    label: labels[paymentStatus] ?? humanizeStatus(paymentStatus),
    toneStatus: paymentStatus,
    detail: null,
  };
}
