/**
 * The reason stored with a review (`Booking.memberReviewJustification`) is the
 * member's own words, or words the site wrote because nobody could be asked. Every
 * automatic reason is made here and every screen and email labels one here, so none
 * can be shown as something the member said (`INV-SSOT`). A leaf: the browser uses it.
 */
const AUTOMATIC = "Automatic: ";

/** A reason the site writes itself. `text` starts in lower case and ends in a full stop. */
export function automaticReviewReason(text: string): string {
  return `${AUTOMATIC}${text}`;
}

/** The heading for a stored reason: `written` when a person wrote it. */
export function reviewReasonLabel(reason: string, written: string): string {
  return reason.startsWith(AUTOMATIC) ? "Reason recorded" : written;
}
