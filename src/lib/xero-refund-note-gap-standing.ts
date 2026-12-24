import type { PaymentSource, Prisma } from "@prisma/client";

/**
 * Which payments are asked about their Xero refund credit notes, and where one
 * stands once the gap `readRefundCreditNoteGap` (`xero-refund-credit-note-gap.ts`) has
 * measured it. The one reading of both: the booking page and the missing-notes
 * list ask the same payments and read the same answer here, so one payment
 * never reads two ways.
 */

/**
 * THE payments asked (#818): card-paid, something handed back, and invoiced in
 * Xero, so a note could be owed. The refunded-amount mirror counts account
 * credit as well as card refunds (`INV-PAY-050`), so this only decides whether
 * to ask; the gap gives the answer. Whether the payment already names a refund
 * note is no part of it: one payment can have several per-refund notes (#1162),
 * so the named one says nothing about a later refund.
 */
export const REFUND_NOTE_GAP_PAYMENT_WHERE = {
  source: "STRIPE",
  refundedAmountCents: { gt: 0 },
  xeroInvoiceId: { not: null },
} as const satisfies Prisma.PaymentWhereInput;

/** The same payments, asked of a row already read. */
export function isRefundNoteGapPayment(payment: {
  source: PaymentSource;
  refundedAmountCents: number;
  xeroInvoiceId: string | null;
}): boolean {
  return (
    payment.source === REFUND_NOTE_GAP_PAYMENT_WHERE.source &&
    payment.refundedAmountCents > REFUND_NOTE_GAP_PAYMENT_WHERE.refundedAmountCents.gt &&
    payment.xeroInvoiceId !== REFUND_NOTE_GAP_PAYMENT_WHERE.xeroInvoiceId.not
  );
}

/**
 * Where a card payment stands on its Xero refund credit notes.
 *
 * - `note-pending`: refunded card cash no note covers, and that no voided note
 *   holds back. Only this owes a note the app will raise.
 *   A note an officer raised by hand and resolved covers its own recorded
 *   amount and no more (#3635, `INV-INT-025`), so a later refund beyond it is
 *   still pending however much was resolved by hand.
 * - `awaiting-officer` (#6010): all that is uncovered had a note that was
 *   voided or retired. The app raises nothing until an officer answers.
 * - `none-needed` (#6010): the same, and an officer said no note is needed.
 *   Closed: nobody is asked again.
 * - `resolved-by-hand`: nothing is uncovered, and a hand-resolved note is part
 *   of why (`INV-INT-025`: done is not absent, so it is still reported).
 * - `resolved-by-hand-none-owed`: an officer resolved a refund note operation
 *   on a payment with no note-eligible cash - its refunded money all went to
 *   account credit, or was card money the booking's Xero invoice never
 *   received (`INV-PAY-050`, `INV-PAY-110`). Still reported, because done is
 *   not absent, but no note is owed, so nobody is told to raise one.
 * - `nothing-outstanding`: nothing is uncovered and nothing was resolved by
 *   hand. That is every cancellation paid wholly to account credit: the
 *   refunded-amount mirror counts the credit, the cash evidence does not
 *   (#2902, `INV-PAY-050`), so the gap is all zeros and no note is owed. "No
 *   hand-resolved note" is not "a note is missing".
 */
export type RefundNoteGapStanding =
  | "note-pending"
  | "awaiting-officer"
  | "none-needed"
  | "resolved-by-hand"
  | "resolved-by-hand-none-owed"
  | "nothing-outstanding";

export function refundNoteGapStanding(gap: {
  cashRefundCents: number;
  uncoveredCents: number;
  awaitingOfficerCents: number;
  noneNeededCents: number;
  resolvedInXeroCents: number;
}): RefundNoteGapStanding {
  if (gap.uncoveredCents - gap.awaitingOfficerCents - gap.noneNeededCents > 0) return "note-pending";
  if (gap.awaitingOfficerCents > 0) return "awaiting-officer";
  if (gap.noneNeededCents > 0) return "none-needed";
  if (gap.resolvedInXeroCents <= 0) return "nothing-outstanding";
  return gap.cashRefundCents > 0 ? "resolved-by-hand" : "resolved-by-hand-none-owed";
}
