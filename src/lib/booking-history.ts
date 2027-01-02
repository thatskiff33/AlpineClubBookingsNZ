import { HELD_REFUND_CLOSED_DETAIL, HELD_REFUND_CLOSED_TITLE, HELD_REFUND_TITLE, heldRefundApproved, isHeldRefundRequestId } from "@/lib/held-refund-request";
import { timelineCapturedDetail, timelineFailedDetail, timelinePaidDetail, timelinePendingDetail, type AdditionalAskCause } from "@/lib/additional-ask-cause";
import { additionalPaymentEpisodeStartedAt } from "@/lib/additional-payment-chase";
import {
  MODIFICATION_LABELS,
  describeModification,
  describeModificationLines,
  memberFacingNoteOf,
  moneyBuildUpNoteOf,
  type BookingHistoryModification,
} from "@/lib/booking-history-modification-narrative";
import type { RateMembershipLabelResolver } from "@/lib/rate-membership-label";
import type { SettlementMarkerTimelineEntry } from "@/lib/manual-settlement-reversal-event";
import { primaryPaymentFallbackItems } from "@/lib/booking-history-payment-fallback";
import { latestRefundAppealSummary } from "@/lib/refund-appeal-summary";
import { formatCents, formatSignedCents } from "@/lib/utils";
import type { ClubFormat } from "@/lib/club-format";

export type BookingHistoryTone = "default" | "success" | "warning" | "danger";

interface BookingHistoryAuditLog {
  id: string;
  action: string;
  details: string | null;
  createdAt: Date;
}

interface BookingHistoryPayment {
  status: string;
  amountCents: number;
  refundedAmountCents: number;
  additionalAmountCents: number;
  additionalPaymentStatus: string | null;
  /**
   * When the CURRENT additional-payment obligation was raised — the latest
   * ADDITIONAL PaymentTransaction's creation (#2350). The timeline dates the
   * "still awaiting payment" entry from this rather than from the payment row's
   * `updatedAt`, which moves every time anything touches the row (a reminder
   * stamp, a Xero link, a refund) and would slide the entry back to the top of
   * the timeline each time. Optional: callers that do not load the transactions
   * fall back to the payment's own creation, which is stable.
   */
  latestAdditionalTransactionCreatedAt?: Date | null;
  /** Why the current request exists (#4253); absent reads as a booking change. */
  askCause?: AdditionalAskCause;
  /*
    ALP-941: the row's last edit (`updatedAt`) is deliberately not here. It is
    when the row was last touched, never when anything happened to the money,
    and four rows below used to be dated by it.
  */
  createdAt: Date;
  /** ALP-941: when an officer recorded this payment by hand, if one did - the one stored time for a payment's money. */
  manuallyMarkedPaidAt?: Date | null;
}

interface BookingHistoryRefundRequest {
  id: string;
  status: "PENDING" | "APPROVED" | "REJECTED";
  /** The owner's words; null where the reader may not have them (`linkedGuestRefundRequests`). */
  reason: string | null;
  requestedAmountCents: number | null;
  approvedAmountCents: number | null;
  /** The officer's words; null where none were written or the reader may not have them. */
  adminNotes: string | null;
  createdAt: Date;
  reviewedAt: Date | null;
}

/**
 * ALP-1239: a linked guest's copy of the appeals, with neither person's words.
 * Its amounts are the Cancellation Outcome card's (`latestRefundAppealSummary`),
 * so an older appeal, which the card does not show, carries none.
 */
function linkedGuestRefundRequests(refundRequests: BookingHistoryRefundRequest[]): BookingHistoryRefundRequest[] {
  const shown = latestRefundAppealSummary(refundRequests);
  return refundRequests.map((request) => {
    const amounts = request.id === shown?.id ? shown : null;
    return {
      ...request,
      reason: null,
      adminNotes: null,
      requestedAmountCents: amounts?.requestedAmountCents ?? null,
      approvedAmountCents: amounts?.approvedAmountCents ?? null,
    };
  });
}

export interface BookingHistoryItem {
  id: string;
  occurredAt: Date;
  category: "Booking" | "Payment" | "Refund" | "Modification";
  title: string;
  detail: string | null;
  amountDisplay: string | null;
  tone: BookingHistoryTone;
  /**
   * ALP-941: nothing stored says when this happened. `occurredAt` is then only
   * the row's place in the list (the earliest the event can have been), never a
   * time to show: a renderer prints "Date unknown" instead.
   */
  dateUnknown?: true;
}

/**
 * A #1992 duplicate-capture auto-refund, surfaced on the booking history
 * timeline (#2008). The page passes these ONLY for admin viewers, so this entry
 * stays admin-only while every member-facing history item is unchanged.
 */
interface BookingHistoryDuplicateCaptureRefund {
  /** Stable id for the timeline item key (the BookingEvent id). */
  id: string;
  occurredAt: Date;
  amountCents: number;
  /** The refunded duplicate capture's PaymentIntent id, when known. */
  duplicatePaymentIntentId: string | null;
}

/**
 * WHO is reading this timeline (#3232 fix round).
 *
 * REQUIRED, WITH NO DEFAULT, and that is the whole value of it. One row this
 * builder renders replays an audit row's `details` verbatim, and `details` on a
 * hosting-coverage incident can be an OFFICER'S PRIVATE OVERRIDE REASON, which the
 * booking's own member must never read. Before this parameter the only thing
 * standing between a member and that text was a conditional array a hundred and
 * seventy lines away in the page that happens to call this function — a policed
 * rule rather than an unrepresentable one, on an exported pure function anybody
 * can call. A required argument makes the compiler enumerate every caller
 * (`INV-SSOT-001`, `INV-PRIV`).
 *
 * `"staff"` means the viewer holds `bookings:edit` (the page's `canSeeAdminTools`),
 * which is the readership the owner chose for that reason on 4 September 2026.
 * `"linked_guest"` (#3991) is a viewer who cannot see the booking owner's
 * account credit (`canSeeOwnerCredit` false on the booking page — a guest on
 * someone else's booking): everything a member reads, except that the
 * "Saved account credit was not applied" entry and any "Credit Choice Updated"
 * modification row are dropped and the
 * "Booking cancelled" entry reads only "This booking was cancelled.", because
 * its stored text can name the credit the cancellation issued. ALP-1239: nor do
 * they read a refund appeal's reason or the officer's note, only that it was
 * made, its result and the amounts the Cancellation Outcome card shows them.
 */
export type BookingHistoryAudience = "member" | "linked_guest" | "staff";

interface BuildBookingHistoryOptions {
  createdAt: Date;
  audience: BookingHistoryAudience;
  payment: BookingHistoryPayment | null;
  /**
   * ALP-941: whether a payment was taken for this booking -
   * `bookingPaymentTaken`'s answer, asked by the caller - and when: the time
   * an event records it (`paymentEventTime`), or null when none does. REQUIRED,
   * with no default, so this builder never reads the payment's status to work
   * it out for itself (`booking-payment-taken-census.test.ts`).
   */
  paymentTaken: { amountCents: number; paidAt: Date | null } | null;
  modifications: BookingHistoryModification[];
  refundRequests: BookingHistoryRefundRequest[];
  auditLogs: BookingHistoryAuditLog[];
  /**
   * #1992 duplicate-capture auto-refunds (#2008). Admin-only: the page supplies
   * these only when the viewer can see admin tools, so members see nothing new.
   * Defaults to none.
   */
  duplicateCaptureRefunds?: BookingHistoryDuplicateCaptureRefund[];
  /**
   * #3638: the admin-only settlement markers — a manual payment reversed, a Xero
   * payment on a cash-settled booking (#2262), a booking that may have been paid
   * twice by card and bank. Rendered ONLY for the `"staff"` audience, whatever
   * the caller passes: the page withholds them at the data feed as well, and
   * this makes a member view that is handed them render nothing. Defaults to
   * none.
   */
  settlementMarkers?: SettlementMarkerTimelineEntry[];
  /**
   * #3530: the club's built-in NON_MEMBER type, so an edit's itemised lines say
   * "Member" / "Non-member" by the rate each guest was priced at - the same
   * words as the invoice line (#2543). Absent, the lines fall back to the
   * guest's `isMember` flag, which is what a page that loaded no resolver gets.
   */
  rateLabels?: RateMembershipLabelResolver | null;
}

function parseAuditDetails(details: string | null): Record<string, unknown> | null {
  if (!details) {
    return null;
  }

  try {
    const parsed = JSON.parse(details) as Record<string, unknown>;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

const BOOKING_CREATED_ID = "booking-created";

/** When the current additional request was raised (#2350): its ledger row's creation, else the payment's. */
function additionalRequestRaisedAt(payment: BookingHistoryPayment): Date {
  return additionalPaymentEpisodeStartedAt({
    paymentCreatedAt: payment.createdAt,
    latestAdditionalTransactionCreatedAt: payment.latestAdditionalTransactionCreatedAt ?? null,
  });
}

/**
 * Newest first. The creation row is where the list ends: a row that shares its
 * instant (ALP-941: an undated payment row placed at a payment created with
 * the booking) happened after it, so it sits above it.
 */
function newestFirst(left: BookingHistoryItem, right: BookingHistoryItem): number {
  return (
    right.occurredAt.getTime() - left.occurredAt.getTime() ||
    Number(left.id === BOOKING_CREATED_ID) - Number(right.id === BOOKING_CREATED_ID)
  );
}

export function buildBookingHistoryItems({
  createdAt,
  audience,
  payment,
  paymentTaken,
  modifications,
  refundRequests,
  auditLogs,
  duplicateCaptureRefunds = [],
  settlementMarkers = [],
  rateLabels = null,
}: BuildBookingHistoryOptions,
  format: ClubFormat,
): BookingHistoryItem[] {
  const items: BookingHistoryItem[] = [
    {
      id: BOOKING_CREATED_ID,
      occurredAt: createdAt,
      category: "Booking",
      title: "Booking created",
      detail: "This booking was created.",
      amountDisplay: null,
      tone: "default",
    },
  ];

  let hasPrimaryPaymentSuccess = false;
  let hasPrimaryPaymentFailure = false;
  let hasAdditionalPaymentSuccess = false;
  let hasAdditionalPaymentFailure = false;

  for (const auditLog of auditLogs) {
    const parsedDetails = parseAuditDetails(auditLog.details);

    switch (auditLog.action) {
      case "booking.payment.confirmed": {
        hasPrimaryPaymentSuccess = true;
        const amountCents =
          typeof parsedDetails?.amountCents === "number"
            ? parsedDetails.amountCents
            : null;

        items.push({
          id: `audit-${auditLog.id}`,
          occurredAt: auditLog.createdAt,
          category: "Payment",
          title: "Payment successful",
          detail: "Original booking payment was captured successfully.",
          amountDisplay: amountCents != null ? formatCents(amountCents, format) : null,
          tone: "success",
        });
        break;
      }
      case "booking.payment.failed": {
        hasPrimaryPaymentFailure = true;
        const amountCents =
          typeof parsedDetails?.amountCents === "number"
            ? parsedDetails.amountCents
            : null;
        const errorMessage =
          typeof parsedDetails?.errorMessage === "string"
            ? parsedDetails.errorMessage
            : auditLog.details;

        items.push({
          id: `audit-${auditLog.id}`,
          occurredAt: auditLog.createdAt,
          category: "Payment",
          title: "Payment failed",
          detail: errorMessage ?? "The payment attempt did not complete successfully.",
          amountDisplay: amountCents != null ? formatCents(amountCents, format) : null,
          tone: "danger",
        });
        break;
      }
      case "booking.modification.payment.confirmed": {
        hasAdditionalPaymentSuccess = true;
        const amountCents =
          typeof parsedDetails?.additionalAmountCents === "number"
            ? parsedDetails.additionalAmountCents
            : null;

        items.push({
          id: `audit-${auditLog.id}`,
          occurredAt: auditLog.createdAt,
          category: "Payment",
          title: "Additional payment successful",
          detail: timelineCapturedDetail(payment?.askCause ?? "edit"),
          amountDisplay: amountCents != null ? formatCents(amountCents, format) : null,
          tone: "success",
        });
        break;
      }
      // #2397. An admin recorded a cash / off-Xero payment on a booking that
      // still carried an uncollected price increase, and confirmed the money
      // covered that increase too. It is the SAME fact as the card case above —
      // the extra was collected — so it sets the same flag and suppresses the
      // generic fallback below; only the wording differs, because how the money
      // arrived is what the reader needs to know.
      case "booking-payment.manual-payment.additional-settled": {
        hasAdditionalPaymentSuccess = true;
        const amountCents =
          typeof parsedDetails?.additionalAmountCents === "number"
            ? parsedDetails.additionalAmountCents
            : null;

        items.push({
          id: `audit-${auditLog.id}`,
          occurredAt: auditLog.createdAt,
          category: "Payment",
          title: "Additional payment recorded manually",
          detail:
            "An admin recorded that the payment received for this booking also covered the extra owing from a later change.",
          amountDisplay: amountCents != null ? formatCents(amountCents, format) : null,
          tone: "success",
        });
        break;
      }
      case "booking.modification.payment.failed": {
        hasAdditionalPaymentFailure = true;
        const amountCents =
          typeof parsedDetails?.additionalAmountCents === "number"
            ? parsedDetails.additionalAmountCents
            : typeof parsedDetails?.amountCents === "number"
              ? parsedDetails.amountCents
              : null;
        const errorMessage =
          typeof parsedDetails?.errorMessage === "string"
            ? parsedDetails.errorMessage
            : auditLog.details;

        items.push({
          id: `audit-${auditLog.id}`,
          occurredAt: auditLog.createdAt,
          category: "Payment",
          title: "Additional payment failed",
          detail:
            errorMessage ?? timelineFailedDetail(payment?.askCause ?? "edit"),
          amountDisplay: amountCents != null ? formatCents(amountCents, format) : null,
          tone: "danger",
        });
        break;
      }
      // #2265 (#2319 door 2; #2262 door 3). The member asked to put account
      // credit towards this booking and the settlement could not honour it —
      // most plainly, an Internet Banking invoice that was raised and paid at
      // the full price, or a cash / off-Xero payment an admin recorded for the
      // full amount owing.
      // Their balance was never touched, so the honest note is "we did not use
      // it, and you still have it": a silent cleared column would leave them
      // believing credit had been spent that is in fact still theirs. Rendered
      // for members and admins alike, because both need the same answer to
      // "what happened to my credit?". Not a linked guest's (#3991, below).
      case "booking.credit_election.unapplied": {
        // #3991: the owner's credit and balance — withheld from a linked guest,
        // as the page's credit-election notice and amount narrative are.
        if (audience === "linked_guest") break;
        const electionCents =
          typeof parsedDetails?.creditElectionCents === "number"
            ? parsedDetails.creditElectionCents
            : null;
        // #2262 delta MED-2. The elected figure is a record of a PAST choice —
        // possibly months and several bookings ago — and quoting it as what is
        // "still available" overstated the balance for anyone who had spent
        // some of it since. The reporter records the live balance at the moment
        // of the clear alongside the election; when it is present, that is the
        // figure the member is given, because it is the one they can spend.
        // Older rows (and rows whose balance read failed) carry no balance, so
        // they fall back to saying only what is certainly true: the credit was
        // not used here and the balance was not debited.
        const availableCreditCents =
          typeof parsedDetails?.availableCreditCents === "number"
            ? parsedDetails.availableCreditCents
            : null;

        const electedSentence =
          electionCents != null
            ? `You had chosen to put ${formatCents(electionCents, format)} of account credit towards this booking, but it was paid in full before the credit could be applied.`
            : "The account credit saved against this booking was not applied, because the booking was paid in full first.";
        // #3864: credit that was spent and then returned because the card paid
        // it all is "returned", not "not reduced".
        const returned =
          typeof parsedDetails?.creditReturnedCents === "number" &&
          parsedDetails.creditReturnedCents > 0;
        const usedClause = returned
          ? "The credit applied to this booking was returned to your balance"
          : "Your credit was not used for this booking and your balance was not reduced";
        const balanceSentence =
          availableCreditCents != null
            ? ` ${usedClause} — you had ${formatCents(availableCreditCents, format)} of account credit available at the time.`
            : ` ${usedClause}.`;

        items.push({
          id: `audit-${auditLog.id}`,
          occurredAt: auditLog.createdAt,
          category: "Payment",
          title: "Saved account credit was not applied",
          detail: `${electedSentence}${balanceSentence}`,
          // The amount of the EVENT — how much credit went unapplied — not a
          // claim about what is available; the detail above owns that, and owns
          // it with the live figure.
          amountDisplay: electionCents != null ? formatCents(electionCents, format) : null,
          tone: "warning",
        });
        break;
      }
      // #3232 D3: WHY THIS BOOKING IS FLAGGED, in words, on the booking itself.
      // STAFF ONLY, decided here from the audience rather than trusted to the
      // caller's query, because `details` can be an officer's private override
      // reason and this same page is read by the booking's own member. The page's
      // feed is still gated too — two locks on one door, and the one that cannot be
      // lost by editing a query lives here. Replayed verbatim, as the cancel row
      // below is: it is the one derived explanation the incident writer recorded.
      case "booking.hostingCoverage.incidentOpened":
      case "booking.hostingCoverage.incidentUpdated":
        if (audience !== "staff") break;
        items.push({
          id: `audit-${auditLog.id}`,
          occurredAt: auditLog.createdAt,
          category: "Booking",
          title: auditLog.action.endsWith("incidentOpened")
            ? "Adult member cover flagged"
            : "Adult member cover flag updated",
          detail: auditLog.details ?? "This booking needs adult member cover.",
          amountDisplay: null,
          tone: "warning",
        });
        break;
      case "booking.cancel":
        items.push({
          id: `audit-${auditLog.id}`,
          occurredAt: auditLog.createdAt,
          category: "Booking",
          title: "Booking cancelled",
          // #3991: the stored text can name the owner's account credit ("Credit
          // 50% = $X as account credit"), so a linked guest reads only the fact.
          detail:
            audience === "linked_guest"
              ? "This booking was cancelled."
              : auditLog.details ?? "This booking was cancelled.",
          amountDisplay: null,
          tone: "warning",
        });
        break;
      default:
        break;
    }
  }

  for (const modification of modifications) {
    // #3991: a credit-choice edit is about the owner's credit ("$X of account
    // credit will be applied"); dropped for a linked guest, like the timeline's
    // "Saved account credit was not applied" entry.
    if (audience === "linked_guest" && modification.modificationType === "CREDIT_ELECTION") continue;
    const detailParts = [describeModification(modification, format)];
    // #3530: the itemised lines behind the figure, when the edit stored them.
    const linesNote = describeModificationLines(modification, rateLabels, format);
    if (linesNote) {
      detailParts.push(linesNote);
    }
    const moneyBuildUpNote = moneyBuildUpNoteOf(modification, format);
    if (moneyBuildUpNote) {
      detailParts.push(moneyBuildUpNote);
    }
    if (modification.changeFeeCents > 0) {
      detailParts.push(`Change fee applied: ${formatCents(modification.changeFeeCents, format)}.`);
    }
    // #2390: when a promotion's usage cap stopped it reaching somebody this
    // edit added, the reprice recorded the exact sentence the member was shown
    // at the time. Replayed verbatim so the booking's own summary, the edit
    // preview and the modification email all tell the one story.
    const promoCoverageNote = memberFacingNoteOf(
      modification,
      "promoCoverageNote"
    );
    if (promoCoverageNote) {
      detailParts.push(promoCoverageNote);
    }

    // #3179: and the promo-code change this edit could not carry, replayed the
    // same way and for the same reason — the member read this sentence at the
    // edit, so the booking's own record has to say it in those words too. A
    // modification written before #3179 simply has no such key.
    const promoChangeNotAppliedNote = memberFacingNoteOf(
      modification,
      "promoChangeNotAppliedNote"
    );
    if (promoChangeNotAppliedNote) {
      detailParts.push(promoChangeNotAppliedNote);
    }

    items.push({
      id: `modification-${modification.id}`,
      occurredAt: modification.createdAt,
      category: "Modification",
      title:
        MODIFICATION_LABELS[modification.modificationType] ??
        modification.modificationType,
      detail: detailParts.filter(Boolean).join(" "),
      amountDisplay:
        modification.priceDiffCents !== 0
          ? formatSignedCents(modification.priceDiffCents, format)
          : null,
      tone:
        modification.priceDiffCents > 0
          ? "warning"
          : modification.priceDiffCents < 0
            ? "success"
            : "default",
    });
  }

  for (const refundRequest of audience === "linked_guest" ? linkedGuestRefundRequests(refundRequests) : refundRequests) {
    // ALP-1230 (`INV-PAY-196`): the app held it; the member appealed nothing.
    const held = isHeldRefundRequestId(refundRequest.id);
    items.push({
      id: `refund-request-created-${refundRequest.id}`,
      occurredAt: refundRequest.createdAt,
      category: "Refund",
      title: held ? HELD_REFUND_TITLE : "Refund appeal submitted",
      detail: refundRequest.reason,
      amountDisplay:
        refundRequest.requestedAmountCents != null
          ? formatCents(refundRequest.requestedAmountCents, format)
          : null,
      tone: refundRequest.status === "PENDING" ? "warning" : "default",
    });

    if (refundRequest.reviewedAt) {
      items.push({
        id: `refund-request-reviewed-${refundRequest.id}`,
        occurredAt: refundRequest.reviewedAt,
        category: "Refund",
        title:
          refundRequest.status === "APPROVED"
            ? held ? heldRefundApproved(refundRequest.approvedAmountCents).title : "Refund appeal approved"
            : held ? HELD_REFUND_CLOSED_TITLE : "Refund appeal rejected",
        detail:
          refundRequest.adminNotes ??
          (refundRequest.status === "APPROVED"
            ? held ? heldRefundApproved(refundRequest.approvedAmountCents).detail : "An admin approved this refund appeal."
            : held ? HELD_REFUND_CLOSED_DETAIL : "An admin rejected this refund appeal."),
        amountDisplay:
          refundRequest.status === "APPROVED" &&
          refundRequest.approvedAmountCents != null
            ? formatCents(refundRequest.approvedAmountCents, format)
            : null,
        tone: refundRequest.status === "APPROVED" ? "success" : held ? "default" : "danger",
      });
    }
  }

  // ALP-941: the fallback rows from here on are dated by evidence or say their
  // date is unknown; `primaryPaymentFallbackItems` records why.
  items.push(
    ...primaryPaymentFallbackItems(
      { payment, paymentTaken, hasPrimaryPaymentSuccess, hasPrimaryPaymentFailure },
      format,
    ),
  );

  if (
    payment &&
    payment.additionalAmountCents > 0 &&
    payment.additionalPaymentStatus === "SUCCEEDED" &&
    !hasAdditionalPaymentSuccess
  ) {
    items.push({
      id: "payment-fallback-additional-success",
      occurredAt: additionalRequestRaisedAt(payment),
      dateUnknown: true,
      category: "Payment",
      title: "Additional payment recorded (date unknown)",
      detail: timelinePaidDetail(payment.askCause ?? "edit"),
      amountDisplay: formatCents(payment.additionalAmountCents, format),
      tone: "success",
    });
  }

  // #2350: the timeline had a fallback for a SUCCEEDED and a FAILED additional
  // payment but none for one that is simply still awaiting the member, which is
  // the state an outstanding delta spends nearly all of its life in. Without
  // this entry the moment the price went up left no mark on the timeline at all.
  //
  // Dated from the obligation itself, not `payment.updatedAt`: the reminder cron
  // writes its stamps to this row every time it chases the member, and dating
  // the entry from the row's last touch would march it up the timeline on every
  // nudge, claiming the price changed when nothing about the booking did.
  //
  // The status test matches the owed predicate's uncollected half rather than
  // the literal string "PENDING": a legacy row written before the column was
  // populated carries a null status, and the owed test — every admin queue, the
  // finance panel, the reports figure and the chase cron — counts it. Testing
  // for "PENDING" alone left exactly those bookings with no timeline entry for
  // the moment their price went up. FAILED is excluded only because it has its
  // own, more specific entry immediately below. Note this is deliberately NOT
  // gated on the booking's lifecycle: the timeline is a record of what happened,
  // and the price DID go up even if the booking was later cancelled.
  if (
    payment &&
    payment.additionalAmountCents > 0 &&
    payment.additionalPaymentStatus !== "SUCCEEDED" &&
    payment.additionalPaymentStatus !== "FAILED"
  ) {
    items.push({
      id: "payment-additional-pending",
      occurredAt: additionalRequestRaisedAt(payment),
      category: "Payment",
      title: "Additional payment requested",
      detail: timelinePendingDetail(payment.askCause ?? "edit"),
      amountDisplay: formatCents(payment.additionalAmountCents, format),
      tone: "warning",
    });
  }

  if (
    payment &&
    payment.additionalAmountCents > 0 &&
    payment.additionalPaymentStatus === "FAILED" &&
    !hasAdditionalPaymentFailure
  ) {
    items.push({
      id: "payment-fallback-additional-failure",
      occurredAt: additionalRequestRaisedAt(payment),
      dateUnknown: true,
      category: "Payment",
      title: "Additional payment failed (date unknown)",
      detail: timelineFailedDetail(payment.askCause ?? "edit", true),
      amountDisplay: formatCents(payment.additionalAmountCents, format),
      tone: "danger",
    });
  }

  for (const refund of duplicateCaptureRefunds) {
    const intentClause = refund.duplicatePaymentIntentId
      ? ` Duplicate intent ${refund.duplicatePaymentIntentId}.`
      : "";
    items.push({
      id: `duplicate-capture-refund-${refund.id}`,
      occurredAt: refund.occurredAt,
      category: "Payment",
      title: "Duplicate capture auto-refunded",
      detail:
        "A second card capture on this already-paid booking was automatically refunded — the booking's settlement is unaffected." +
        intentClause,
      amountDisplay: formatCents(refund.amountCents, format),
      tone: "warning",
    });
  }

  if (audience === "staff") {
    for (const marker of settlementMarkers) {
      items.push({
        id: `settlement-marker-${marker.id}`,
        occurredAt: marker.occurredAt,
        category: "Payment",
        title: marker.title,
        detail: marker.detail,
        amountDisplay:
          marker.amountCents === null ? null : formatCents(marker.amountCents, format),
        tone: marker.tone,
      });
    }
  }

  return items.sort(newestFirst);
}
