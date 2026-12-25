/**
 * The figures a refund task's card showed, sent with its close so the server can
 * refuse one that has moved since: a group organiser's total, which another share
 * grows (#4042), and the late cash noted on a part-payment review (ALP-1117,
 * `INV-PAY-108`). Nothing on any other task.
 */
export function figuresShownOnCard(
  resolution: "completed" | "dismissed",
  task: {
    amountCents: number | null;
    groupOrganiserHandBack?: boolean;
    partPaymentReview?: boolean;
    partPaymentReviewXeroPaid?: { reportedAt: string; cashCents: number } | null;
  },
) {
  if (resolution === "completed") return task.groupOrganiserHandBack === true ? { confirmedAmountCents: task.amountCents } : {};
  return task.partPaymentReview === true ? { shownLateCash: task.partPaymentReviewXeroPaid ?? null } : {};
}
