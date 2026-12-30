/** One approval message. */
export interface ReviewApprovedMessage {
  approvalNote: string;
  /** Null when the message has no button, so it goes out without a booking link. */
  buttonLabel: string | null;
  /** Leave the club's saved wording out: it may say something untrue here. */
  builtInWording?: boolean;
}

/** The approval sentence, then what the approval took off the stay (`waitlistApprovedStayNote`, `INV-CAP-044`). */
export function withStayNote(approvalNote: string, stayNote: string | null): string {
  return stayNote ? `${approvalNote} ${stayNote}` : approvalNote;
}

/**
 * The approval sentence and button for each case, after "Hi {{firstName}}, ".
 * Shared by the HTML email and the `{{approvalNote}}` token.
 */
const approved = "an admin has approved your booking.";

export const reviewApprovedCopy = {
  view: { approvalNote: approved, buttonLabel: "View Booking" },
  save: {
    approvalNote: `${approved} Open it to save a payment method. Your card will be charged when your booking is confirmed closer to check-in.`,
    buttonLabel: "Save Payment Method",
  },
  pay: {
    approvalNote: `${approved} You can now complete payment to confirm it.`,
    buttonLabel: "Complete Payment",
  },
  payConfirmed: {
    approvalNote: `${approved} It still needs to be paid for.`,
    buttonLabel: "Complete Payment",
  },
  invoiced: {
    approvalNote: `${approved} It still needs to be paid for by internet banking. Please pay it using the club's invoice, and contact the club if you do not have one.`,
    buttonLabel: "View Booking",
  },
  // ALP-1283: a draft reviewed while the lodge had no room for it.
  draft: (removedAfter: string) => ({
    approvalNote: `${approved} It is still a draft and no beds are held for it. Open it to complete the booking, which needs room in the lodge. It is removed after ${removedAfter} if it has not been completed by then.`,
    buttonLabel: "View Booking",
  }),
  // A club's saved wording can ask for payment, which would be refused here.
  noBeds: {
    approvalNote: "an admin has approved your booking, but the lodge does not have beds for it at the moment. Please do not pay yet. The club will contact you about what happens next.",
    buttonLabel: null,
    builtInWording: true,
  },
  signIn: (supportEmail: string) => ({
    approvalNote: `${approved} It still needs to be paid for. Sign in to the website and open the booking to see what to do next, or contact the club at ${supportEmail} if you cannot sign in.`,
    buttonLabel: null,
  }),
  contact: (supportEmail: string) => ({
    approvalNote: `an admin has approved your booking, but it still needs to be paid for. Contact the club at ${supportEmail} and we will help you pay.`,
    buttonLabel: null,
  }),
  link: (held: boolean) => held
    ? "the club has approved your booking and is holding your beds. Please pay using the secure link below."
    : "the club has approved your booking. Your beds are not held until you pay, so please pay using the secure link below to confirm your stay.",
};
