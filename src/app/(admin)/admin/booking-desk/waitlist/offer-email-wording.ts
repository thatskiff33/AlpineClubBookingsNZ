import { EARLIER_COPY_MAY_HAVE_ARRIVED, INTERRUPTED_EMAIL_WORDING } from "@/lib/email/interrupted-email-wording";
import { EMAIL_RETRY_MAX_ATTEMPTS } from "@/lib/email/retry-selection";
import type { WaitlistOfferEmailDelivery } from "@/lib/waitlist-offer-email-visibility";

/**
 * What the Waitlist page says about an offer's email: its badge, the line under
 * it and the next step.
 */

export function getOfferEmailSummary(delivery: WaitlistOfferEmailDelivery) {
  switch (delivery.retryState) {
    case "delivered":
      return "Offer email sent";
    case "queued":
      return "Offer email queued";
    case "retrying":
      return `Offer email retrying (${delivery.attempts ?? "?"}/${EMAIL_RETRY_MAX_ATTEMPTS})`;
    case "exhausted":
      return "Offer email retry exhausted";
    case "undeliverable":
      return "Offer email undeliverable";
    case "suppressed":
      return "Offer email withheld (No emails)";
    case "suppressed_live_offer":
      return "Offer live but emails are off — member not told";
    case "withheld_non_production":
      return "Offer email held back (not the live site)";
    case "unconfirmed":
      return "Offer email may already have arrived";
    case "missing":
      return "Offer email log missing";
  }
}

/** ALP-1141: why the second copy of an email that may have arrived was not sent; null when none was stopped. */
function secondCopyStopped({ status }: WaitlistOfferEmailDelivery) {
  if (status === "SKIPPED_NO_EMAILS") return 'A second copy was not sent because "No emails" was on for this booking.';
  if (status === "BOUNCED") return "A second copy was not sent because the member's address was blocked.";
  return null;
}

/**
 * Whether "No emails" is what kept the email back: nothing failed to deliver
 * (#2258), so the officer goes to the booking, not to email recovery.
 */
export function heldBackByNoEmails(delivery: WaitlistOfferEmailDelivery) {
  return delivery.retryState === "suppressed_live_offer" || delivery.status === "SKIPPED_NO_EMAILS";
}

/** #5433: a withheld email is never sent later; no row yet can still go. */
export function withheldOfferNextStep(delivery: WaitlistOfferEmailDelivery) {
  return delivery.status === "MISSING"
    ? "Open the booking — turning emails back on lets a still-owed offer email go; otherwise contact the member directly or retract the offer"
    : "Open the booking — turning emails back on will not send the withheld offer email; contact the member directly or retract the offer";
}

export function getOfferEmailBadgeClass(delivery: WaitlistOfferEmailDelivery) {
  // ALP-1124: an officer must check, but it is not known to have failed.
  if (delivery.retryState === "unconfirmed") {
    return "bg-warning-muted text-warning";
  }

  if (delivery.needsOperatorAction) {
    return "bg-danger-muted text-danger";
  }

  if (delivery.retryState === "retrying" || delivery.retryState === "queued") {
    return "bg-warning-muted text-warning";
  }

  // #2258: deliberate silence is neither a success nor a problem — render it
  // neutral so it never reads as "the member was told".
  if (delivery.retryState === "suppressed" || delivery.retryState === "withheld_non_production") {
    return "bg-muted text-muted-foreground";
  }

  return "bg-success-muted text-success";
}

/** The line under the badge; `lastAttempt` is the email's last attempt, in the club's time. */
export function formatOfferEmailDetail(delivery: WaitlistOfferEmailDelivery, lastAttempt: string | null) {
  if (delivery.retryState === "delivered" && lastAttempt) {
    return `Last delivery ${lastAttempt}`;
  }

  if (delivery.retryState === "queued" && lastAttempt) {
    return `Queued ${lastAttempt}`;
  }

  // ALP-1124: the alert's own advice, not the row's error, which after a failed
  // Try again is that attempt's.
  if (delivery.retryState === "unconfirmed") {
    const stopped = secondCopyStopped(delivery);
    return stopped ? `${stopped} ${EARLIER_COPY_MAY_HAVE_ARRIVED}` : INTERRUPTED_EMAIL_WORDING.unconfirmed.whatToDo;
  }

  if (delivery.errorMessage) {
    return delivery.errorMessage;
  }

  if (lastAttempt) {
    return `Last attempt ${lastAttempt}`;
  }

  return null;
}
