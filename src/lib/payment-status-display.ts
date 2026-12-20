import type { PaymentSource } from "@prisma/client";

import { CARD_PAYMENT_SOURCE } from "@/lib/payment-source";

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
   * ALP-1001: read for every booking status. That credit note lands on a live
   * booking edited down as readily as on a cancelled one.
   */
  paymentTaken: boolean;
  /**
   * ALP-1001: the account credit applied to the booking, net, in cents (the
   * ledger's `deriveBookingAppliedCreditCents`, or `bookingNetAppliedCreditCents`
   * over loaded rows). REQUIRED: a cancelled booking that took no payment says
   * whether that credit came back, and "nothing needed to be returned" is true
   * only when none was applied.
   */
  appliedCreditCents: number;
  /**
   * ALP-1009: where the payment came from, or null with no payment row.
   * REQUIRED, with no default: only a card payment's refund may be worded as
   * "to Card" (`refundWentToCard`). Every surface showing the badge has the
   * payment row to hand.
   */
  paymentSource: PaymentSource | null;
}

export interface PaymentDisplayStatus {
  label: string;
  toneStatus: string;
  detail: string | null;
}

const CANCELLATION_CREDIT_PREFIX = "Cancellation refund for booking";

/**
 * ALP-1001: what a cancelled booking that took no payment reads, by what
 * became of the account credit applied to it. One definition of each; every
 * surface reaches them through `noPaymentCancellationWording`. No amounts:
 * the restored figure is on its own line beside each one, through the shared
 * cents formatter.
 */
const NO_PAYMENT_CANCELLATION_WORDING = {
  nothingApplied: {
    label: "Cancelled - No Payment Taken",
    detail: "No original payment was captured for this booking, so nothing needed to be returned.",
  },
  allReturned: {
    label: "Cancelled - Credit Returned",
    detail: "No original payment was captured for this booking. The account credit used for it was returned to the member's account.",
  },
  partReturned: {
    label: "Cancelled - Credit Partly Returned",
    detail: "No original payment was captured for this booking. Part of the account credit used for it was returned to the member's account; the rest was not.",
  },
  /**
   * States the fact, not the policy as its reason: a booking cancelled before
   * #1547 with applied credit and no restore row lost it to a defect until
   * `orphaned-applied-credit-backfill.ts` runs, and reads this too.
   */
  noneReturned: {
    label: "Cancelled - Credit Not Returned",
    detail: "No original payment was captured for this booking. The account credit used for it was not returned to the member's account.",
  },
  /** #3991: a viewer kept from the owner's credit. It does not say whether credit was applied or returned. */
  ownerCreditHidden: {
    label: "Cancelled - No Payment Taken",
    detail: "No original payment was captured for this booking.",
  },
} as const satisfies Record<string, { label: string; detail: string }>;

/** A payment that has not taken money yet; cancelled in one of these, the booking was "Cancelled Before Payment". */
const NOT_YET_PAID_STATUSES: ReadonlySet<string> = new Set(["PENDING", "FAILED", "PROCESSING"]);

/** A payment whose status says money went back. Whether any was taken is `paymentTaken`'s to say, not the status's. */
const REFUND_STATUSES: ReadonlySet<string> = new Set(["REFUNDED", "PARTIALLY_REFUNDED"]);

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

/** Which of the no-payment cancellation wordings applies. */
type NoPaymentCancellationKind = keyof typeof NO_PAYMENT_CANCELLATION_WORDING;

interface NoPaymentCancellationWording {
  /** Which case it is, for a caller with its own wording for the two that name no credit (`nothingApplied`, `ownerCreditHidden`). */
  kind: NoPaymentCancellationKind;
  label: string;
  detail: string;
}

/** What `noPaymentCancellationWording` reads: the credit applied and the credit its cancellation restored. */
interface NoPaymentCancellationCredit {
  /** The account credit applied to the booking, net, in cents (`PaymentDisplayStatusInput.appliedCreditCents`). */
  appliedCreditCents: number;
  /** What the cancellation's restore rows gave back, in cents (`getCancellationSettlementBreakdown`). */
  restoredCreditCents: number;
  ownerCreditHidden: boolean;
}

/**
 * THE ONE CHOICE of what a cancelled booking that took no payment says
 * (ALP-1001, `INV-SSOT`): the badge here, the Cancellation Outcome card's line
 * for a booking with no payment row, and the booking narrative's headline all
 * ask it.
 *
 * No payment does not mean nothing came back, or that nothing was lost. Credit
 * applied to the booking is restored by its cancellation, in whole or in part
 * as the policy's tier allows (#1164, `restoreCreditFromBooking`), or not at all. So
 * "nothing needed to be returned" is said only when no credit was applied and
 * none restored. A restore at or above what was applied reads as all returned.
 *
 * #3991: restored credit is the owner's money. A viewer kept from it reads one
 * sentence whatever the credit did, so neither the badge nor its sentence
 * gives it away.
 */
export function noPaymentCancellationWording({
  appliedCreditCents,
  restoredCreditCents,
  ownerCreditHidden,
}: NoPaymentCancellationCredit): NoPaymentCancellationWording {
  const pick = (kind: NoPaymentCancellationKind): NoPaymentCancellationWording => ({
    kind,
    ...NO_PAYMENT_CANCELLATION_WORDING[kind],
  });
  if (ownerCreditHidden) return pick("ownerCreditHidden");
  if (restoredCreditCents > 0 && restoredCreditCents >= appliedCreditCents) return pick("allReturned");
  if (appliedCreditCents <= 0) return pick("nothingApplied");
  if (restoredCreditCents > 0) return pick("partReturned");
  return pick("noneReturned");
}

/**
 * ALP-1001: the refunded total a payment's row may show as money RETURNED.
 * None when no payment was taken: a Xero credit note that folds a never-paid
 * Internet Banking payment to PARTIALLY_REFUNDED (#3924) lowered what was
 * owed, and nothing went back to anyone. The payments list's settlement kind,
 * its settlement lines, its "paid, refunded" line, its Settlement sort, its
 * Refunded / Credited tile and the row's `refundedReturnedCents` (which the
 * AI-app payment shape passes through), and diagnostics' settlement kind and
 * returned figure, all read this.
 */
export function refundedCentsReturned(payment: { refundedAmountCents: number; paymentTaken: boolean }): number {
  return payment.paymentTaken ? payment.refundedAmountCents : 0;
}

/**
 * ALP-1009: THE ONE TEST of whether a payment's refund went back to a card
 * (`INV-SSOT`). Only a Stripe payment is refunded to a card. A paid Internet
 * Banking payment reaches REFUNDED or PARTIALLY_REFUNDED by a bank or cash
 * hand-back, account credit (a member's own cancellation, an edit's reduction)
 * or a Xero credit note, so it is never "to Card". Null means no payment row,
 * and so no card refund. The badge, the payments list's chip, line and filter
 * label, the settlement kind, and (ALP-1016) the Cancellation Outcome card's
 * and Refund Requests' refund lines all ask it.
 *
 * The card source is `CARD_PAYMENT_SOURCE` from the client-safe leaf
 * `payment-source.ts`, not `PaymentSource.STRIPE`: the payments page is a
 * client component, and a runtime `@prisma/client` import would pull the
 * client into the browser bundle.
 */
export function refundWentToCard(source: PaymentSource | null): boolean {
  return source === CARD_PAYMENT_SOURCE;
}

/**
 * How a refunded amount is named, by whether it went to a card: the payments
 * list's Settlement chip, its line and its filter option, and (ALP-1016) the
 * Cancellation Outcome card's and Refund Requests' labels for the refunded
 * remainder, each without its colon.
 */
export interface RefundMethodWording {
  chip: string;
  line: string;
  filter: string;
  cancellationLine: string;
  requestLine: string;
}

/** The words for a card payment's refund (settlement kind `cardRefund`). */
export const CARD_REFUND_WORDING: RefundMethodWording = {
  chip: "Card refund",
  line: "Card refund",
  filter: "Card refund",
  cancellationLine: "Returned to original payment method",
  requestLine: "To card",
};

/**
 * Any other payment's refund. It may have been handed back by bank transfer or
 * in cash, or be an edit's account credit or a Xero credit note with no money
 * moving, and the app records none of which, so every line says "Refund or
 * credit", the page's "Refunded / Credited" vocabulary.
 */
const REFUND_OR_CREDIT = "Refund or credit";

/** The words for any other payment's refund (settlement kind `otherRefund`). */
export const OTHER_REFUND_WORDING: RefundMethodWording = {
  chip: REFUND_OR_CREDIT,
  line: REFUND_OR_CREDIT,
  filter: `${REFUND_OR_CREDIT} (not to card)`,
  cancellationLine: REFUND_OR_CREDIT,
  requestLine: REFUND_OR_CREDIT,
};

/** ALP-1009: how a refund of a payment from `source` is named, by `refundWentToCard`. */
export function refundMethodWording(source: PaymentSource | null): RefundMethodWording {
  return refundWentToCard(source) ? CARD_REFUND_WORDING : OTHER_REFUND_WORDING;
}

/**
 * ALP-1009: the badge's refund wording. A card refund names the card. Any
 * other refund says only "Refunded", and its sentence lists what the club may
 * have done, because the code cannot tell a bank transfer from cash (ALP-991),
 * and a credit note can lower what is owed without money moving, so it never
 * says the money was "returned".
 */
const REFUND_WORDING = {
  card: {
    refundOnly: { full: "Refunded to Card", partial: "Partially Refunded to Card", detail: "Returned to the original payment method." },
    withCredit: {
      full: "Credit Issued + Card Refund",
      partial: "Partial Credit + Card Refund",
      detail: "Returned partly as member credit and partly to the original payment method.",
    },
  },
  other: {
    refundOnly: {
      full: "Refunded",
      partial: "Partially Refunded",
      detail:
        "Not refunded to a card. The club handed it back by bank transfer or in cash, gave account credit, or recorded a Xero credit note.",
    },
    withCredit: {
      full: "Credit Issued + Refund",
      partial: "Partial Credit + Refund",
      detail:
        "Partly held as member credit. The rest was not refunded to a card: the club handed it back by bank transfer or in cash, gave account credit, or recorded a Xero credit note.",
    },
  },
} as const satisfies Record<
  "card" | "other",
  Record<"refundOnly" | "withCredit", { full: string; partial: string; detail: string }>
>;

/** A row of the finance payments list, as much of it as its status badge reads. */
export interface PaymentListRowForDisplay {
  status: string;
  refundedAmountCents: number;
  /** `bookingPaymentTaken`'s answer for the row's booking, worked out by the payments service. */
  paymentTaken: boolean;
  /** ALP-1001: the credit applied to the row's booking, net (`bookingNetAppliedCreditCents`), worked out by the payments service. */
  appliedCreditCents: number;
  /** ALP-1009: the payment's source, which decides whether a refund is worded as to a card. */
  source: PaymentSource | null;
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
    appliedCreditCents: row.appliedCreditCents,
    paymentSource: row.source,
  });
}

export function getPaymentDisplayStatus({
  bookingStatus,
  paymentStatus,
  refundedAmountCents,
  credits = [],
  ownerCreditHidden = false,
  paymentTaken,
  appliedCreditCents,
  paymentSource,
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
  // told that none was, say that instead. ALP-1001: and whatever the
  // booking's status, so a live booking is never badged as refunded to a card
  // it was never paid from.
  if (!paymentTaken) {
    if (cancelled) {
      const { restoredAppliedCreditCents } = getCancellationSettlementBreakdown(0, credits);
      const { label, detail } = noPaymentCancellationWording({
        appliedCreditCents,
        restoredCreditCents: restoredAppliedCreditCents,
        ownerCreditHidden,
      });
      return { label, toneStatus: paymentStatus, detail };
    }
    if (REFUND_STATUSES.has(paymentStatus)) {
      return {
        label: "No Payment Taken",
        toneStatus: paymentStatus,
        detail: "No payment has been taken for this booking.",
      };
    }
    // A live booking's other statuses claim no refund: "Paid" on a $0 payment
    // account credit covered, "Pending", "Payment Failed".
  }

  const { accountCreditCents, refundToOriginalMethodCents } =
    getCancellationSettlementBreakdown(refundedAmountCents, credits);

  if (REFUND_STATUSES.has(paymentStatus)) {
    if (accountCreditCents > 0 && ownerCreditHidden) {
      return {
        label: paymentStatus === "REFUNDED" ? "Settled on Cancellation" : "Partly Settled on Cancellation",
        toneStatus: paymentStatus,
        detail: "Settled under the cancellation policy in effect at the time.",
      };
    }

    const refundWording = REFUND_WORDING[refundWentToCard(paymentSource) ? "card" : "other"];
    const full = paymentStatus === "REFUNDED";

    if (accountCreditCents > 0 && refundToOriginalMethodCents > 0) {
      const { withCredit } = refundWording;
      return {
        label: full ? withCredit.full : withCredit.partial,
        toneStatus: paymentStatus,
        detail: withCredit.detail,
      };
    }

    if (accountCreditCents > 0) {
      return {
        label: full ? "Credit Issued" : "Partial Credit Issued",
        toneStatus: paymentStatus,
        detail: "Held as member credit for a future booking.",
      };
    }

    const { refundOnly } = refundWording;
    return {
      label: full ? refundOnly.full : refundOnly.partial,
      toneStatus: paymentStatus,
      detail: refundOnly.detail,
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
