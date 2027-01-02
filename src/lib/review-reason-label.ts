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

/**
 * ALP-1442 (`INV-MOD-065`): why a review was opened on a booking that owes nothing, in a
 * full lodge, which was neither booked nor cancelled: it had been invoiced, switched to bank
 * transfer or paid before, or it hosts a group somebody has joined. The one review that is
 * not about a child's nights: `isNoRoomReview` tells it apart by this sentence, and an edit
 * with room clears it. The detail beside it says which of the two, and what each choice does.
 */
export const NO_ROOM_REVIEW_REASON =
  "This booking has nothing left to pay, but the lodge has no room for everyone on it, so it should be reviewed by an admin.";
export const NO_ROOM_REVIEW_DETAIL = automaticReviewReason(
  "it has an invoice, a bank transfer or an earlier payment, so it could not be cancelled without an officer. Declining it cancels it. To book it instead, free a bed, approve it, then save a change to it in Edit Booking.",
);

export const NO_ROOM_GROUP_REVIEW_DETAIL = automaticReviewReason(
  "it hosts a group that other people have joined, so it could not be cancelled without an officer. Declining it cancels it, closes the group, and cancels any joiner's booking that the organiser pays for or that is still on hold. To book it instead, free a bed, then approve it. If it is still not confirmed, save a change to it in Edit Booking.",
);

export function isNoRoomReview({ adminReviewReason }: { adminReviewReason?: string | null }): boolean {
  return adminReviewReason === NO_ROOM_REVIEW_REASON;
}

/** The stored reason when a person wrote it; null for the site's own words, or none. */
export function writtenReviewReason(reason: string | null): string | null {
  return reason?.startsWith(AUTOMATIC) ? null : reason;
}

/** The heading for a stored reason: `written` when a person wrote it. */
export function reviewReasonLabel(reason: string, written: string): string {
  return writtenReviewReason(reason) === null ? "Reason recorded" : written;
}
