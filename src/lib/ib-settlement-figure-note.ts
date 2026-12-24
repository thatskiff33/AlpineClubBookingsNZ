/**
 * #3979 (`INV-PAY-125`) - the words of the bank-transfer settlement alert,
 * shared by its hand-built HTML (`email-templates/admin-bank-transfer-settlement.ts`),
 * the `{{settlementFigureNote}}` token and the settle's own reasons. A sibling
 * of `email-message-notes.ts`, split by size, and like it imports nothing.
 */
/**
 * #3979 (`INV-PAY-125`): why the inbound settle kept a bank transfer's stored
 * figure instead of the cash its invoice collected. The settle's own refusals
 * (`CashSettlementRefusal`) are these plus the second instrument, which #3638's
 * alert reports instead.
 */
export type IbSettlementKeptReason =
  | "cash-incomplete"
  | "cash-zero"
  | "several-payments"
  | "refund-note-applied"
  | "folded-refund"
  | "several-primary-rows";

const IB_SETTLEMENT_KEPT_REASON_WORDING: Record<IbSettlementKeptReason, string> = {
  "cash-incomplete": "the amount paid could not be read exactly from Xero",
  "cash-zero": "Xero reported the invoice paid in cash but the amount paid came to nothing",
  "several-payments": "the invoice matched more than one payment in the app",
  "refund-note-applied":
    "a credit note worded as a refund is applied to the invoice, and the app counts it as refunded money",
  "folded-refund":
    "the payment already records money refunded before it was paid (an older credit note on the invoice)",
  "several-primary-rows": "the payment carries more than one unpaid bank-transfer record",
};

const noScreenToCorrectABankPayment = (when: string) =>
  `The app has no screen to correct a recorded bank payment. If ${when}, ask whoever looks after the club's booking system (the owner or a developer) to correct the payment's recorded and refunded amounts together`;

/**
 * #3979 — the paragraph of the bank-transfer settlement alert that says what
 * needs a person, shared by the hand-built HTML and the
 * `{{settlementFigureNote}}` token (#2268): the flat editable body has no
 * conditional syntax. Who corrects a recorded figure is named, because the app
 * has no screen for it (`INV-OPS`: a database correction).
 */
export function ibSettlementFigureParagraph(input: {
  keptReason: IbSettlementKeptReason | null;
  owed: "overpaid" | "underpaid" | null;
  hasSupplementaryInvoice: boolean;
  /** #5561: the money, already formatted, a credit note that stopped counting left above the booking. */
  uncountedExcess?: string | null;
  /** #5561: the most this and an alert already emailed can be about together, already formatted, where they may share money. */
  uncountedWithEarlierAlerts?: string | null;
  /** #5561: all the paid cancel kept above the price, already formatted, on an ask it wrote: that can include what a policy kept on an earlier edit. */
  uncountedKeptAbove?: string | null;
}): string {
  const parts: string[] = [];
  if (input.uncountedExcess) {
    parts.push(
      `A Xero credit note that was taking money off this bank transfer has stopped counting, or counts for less than it did, usually because it was cancelled in Xero, taken off the invoice, or had its amount on the invoice cut. After the refunds that still count and any refund already promised to the member, that leaves ${input.uncountedExcess} of the amount recorded above what the booking accounts for.`,
      "Those refunds are already taken off, so do not work the figure out again from the amounts below.",
      input.uncountedKeptAbove
        ? `The app worked it out when the booking was cancelled. In all, ${input.uncountedKeptAbove} was kept above the booking's price and any change fee, and that can include money the club's own policy kept on an earlier change, which is not owed back. Before refunding anything, take off that ${input.uncountedKeptAbove} what a policy kept, and any money given back for an earlier alert that was not recorded on the payment before the booking was cancelled: what is left, up to ${input.uncountedExcess}, is the most this email can be about. To find what a policy kept, look in the booking's history for any earlier change that lowered the price, and compare that drop, less any change fee, with what was given back for it: the difference may be money the policy kept. The history does not show what was given back, so look at the member's account credit, or at the credit notes in Xero. Leave out any change made before the invoice was paid, including the one this credit note was for. Its credit note in Xero says "Invoice correction". It only lowered the invoice, so that drop is not money a policy kept.`
        : "It covers only this change: money an earlier change left above the booking is not in it.",
      "An extra payment still being asked for, or billed on a supplementary invoice, is not part of this bank transfer.",
    );
    if (input.hasSupplementaryInvoice) {
      parts.push(
        "This booking has a supplementary invoice the app counts as still owed or paid. If that supplementary invoice was cancelled in Xero, the figure may be too high, because the app may not have read that yet, and never learns it for an invoice made by hand.",
      );
    }
    if (input.uncountedWithEarlierAlerts) {
      parts.push(
        // Beside the total above, whose sum already takes that money off, so it is not taken off twice.
        input.uncountedKeptAbove
          ? `An earlier alert about this bank transfer may be about some of the same money. Together they are about no more than ${input.uncountedWithEarlierAlerts}, less what a policy kept. The sum above already takes off any money given back for the earlier alert, so do not take it off a second time.`
          : `An earlier alert about this bank transfer may be about some of the same money. Together they are about no more than ${input.uncountedWithEarlierAlerts}. If money was given back for the earlier alert, and that was not recorded on the payment before the booking was cancelled, take it off that ${input.uncountedWithEarlierAlerts}: what is left is the most this alert can still be about, and never more than ${input.uncountedExcess}.`,
      );
    }
    parts.push(
      `The app does not know whether the member paid that ${input.uncountedExcess}, or whether it has already gone back. Check the invoice in Xero, and check first whether the money has already gone back to the member, by a cancellation, a bank transfer or a credit: this credit note may have recorded a refund, and an earlier alert may have been about the same credit note. If this same money was already given back, recorded in the app or not, do not give it back again. Refund or credit it only if the member paid it and has not had it back.`,
      `${noScreenToCorrectABankPayment("you give the money back outside the app, or the recorded amount is wrong")}. If the booking is not cancelled yet, have that done before it is: a later cancellation may otherwise give back some or all of the same money.`,
      "If that credit note is back on the invoice in full, the app counts it again and nothing is needed for this alert.",
    );
  }
  if (input.keptReason) {
    parts.push(
      `Xero shows this booking's bank-transfer invoice paid, but the app kept the amount it had recorded instead of the cash, because ${IB_SETTLEMENT_KEPT_REASON_WORDING[input.keptReason]}.`,
    );
  }
  if (input.owed === "overpaid") {
    parts.push("The member paid more than the booking owes: refund or credit the difference.");
  } else if (input.owed === "underpaid") {
    parts.push(
      input.hasSupplementaryInvoice
        ? "The member paid less than the booking owes, by more than its supplementary invoice bills: collect the rest."
        : "The member paid less than the booking owes: collect the rest.",
    );
  }
  if (input.keptReason) {
    parts.push(
      `${noScreenToCorrectABankPayment("the recorded amount is wrong")}; the settled-cash audit (pnpm run payments:audit-ib-settled-cash) lists every booking affected.`,
    );
  }
  return parts.join(" ");
}
