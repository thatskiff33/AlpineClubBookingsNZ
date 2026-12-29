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
  noBeds: {
    approvalNote: "an admin has approved your booking, but the lodge does not have beds for it at the moment. Please do not pay yet. The club will contact you about what happens next.",
    buttonLabel: null,
  },
  contact: (supportEmail: string) => ({
    approvalNote: `an admin has approved your booking, but it still needs to be paid for. Contact the club at ${supportEmail} and we will help you pay.`,
    buttonLabel: null,
  }),
  link: (held: boolean) => held
    ? "the club has approved your booking and is holding your beds. Pay using the secure link below to confirm your stay."
    : "the club has approved your booking. Your beds are not held until you pay, so please pay using the secure link below to confirm your stay.",
};
