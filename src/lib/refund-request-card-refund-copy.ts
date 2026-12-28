/**
 * #4117 (`INV-PAY-128`): what is said about an approved appeal's card refund
 * that was not made in full - on the screen, in the approval's toast and in the
 * officers' alert. One home, so the three say the same thing. Never on the
 * request's admin notes, which the member reads. Plain module: the client page
 * imports it.
 *
 * The part not made splits in two, because a bank transfer for the second
 * could pay the member twice:
 *
 * - refused: Stripe answered `failed` or `canceled`, so it certainly did not
 *   go back;
 * - unanswered: Stripe gave no answer (a timeout, or the app failed to record
 *   what Stripe did), so it may have been made.
 */

/** Where an approved appeal's card refund stands (`readApprovedAppealOutcomes`). */
export type AppealCardRefundState = "made" | "retrying" | "dead" | "not_queued"

/** What an approved appeal has still to give back, as the screen reads it (`readApprovedAppealOutcomes`). */
export interface ApprovedAppealOutcome {
  /** ALP-1200: approved, but no record against this appeal shows it refunded, owed or closed. */
  unverifiedAmountCents: number
  cardRefundState: AppealCardRefundState
  /** Not yet given back by card. When not queued, what is neither refused nor unanswered failed later and has a row of its own. */
  cardRefundOwedCents: number
  /** When retrying: of that, on a row whose retries have stopped, beside one still retrying. */
  cardRefundStoppedCents: number
  /** When not queued: of that, refused by Stripe (certainly not made) and unanswered (it may have been made). */
  cardRefundRefusedCents: number
  cardRefundUnansweredCents: number
  /** Promised back by bank transfer, its task still open. */
  handBackOwedCents: number
  /** Promised back by bank transfer, its task dismissed: it never went back. */
  handBackDismissedCents: number
  /** #5740: of that, what the member declined, whose approval was cancelled. */
  handBackDeclinedCents: number
  /** #4120: its card refund closed as paid another way in part - the part not paid back. */
  cardRefundClosedUnpaidCents: number
}

/** The part of an approved appeal's card refund not made, split by what is known. */
export interface UnmadeCardRefund {
  refusedCents: number
  unansweredCents: number
}

/** One instruction per part: refund the refused part another way; check Stripe before refunding the other. */
export function unmadeCardRefundInstructions(unmade: UnmadeCardRefund, formatAmount: (cents: number) => string): string {
  const parts: string[] = []
  if (unmade.refusedCents > 0) {
    parts.push(`${formatAmount(unmade.refusedCents)} was refused by Stripe, so it certainly did not go back: refund it another way.`)
  }
  if (unmade.unansweredCents > 0) {
    parts.push(
      `${formatAmount(unmade.unansweredCents)} got no answer from Stripe and may have been made: check the payment in Stripe before refunding it another way.`,
    )
  }
  return parts.join(" ")
}

/** The officers' alert, and the screen's line, when no retry could be queued. */
function cardRefundNotQueuedMessage(unmade: UnmadeCardRefund, formatAmount: (cents: number) => string): string {
  return `This card refund could not be queued for retry. ${unmadeCardRefundInstructions(unmade, formatAmount)}`
}

/** The toast after an approval: "processed" only when the card refund was made in full. */
export function refundAppealApprovedNotice(
  answer: { cardRefundOwedCents: number; cardRefundQueued: boolean } & UnmadeCardRefund,
  formatAmount: (cents: number) => string,
): string {
  if (answer.cardRefundOwedCents <= 0) return "Refund approved and processed"
  if (answer.cardRefundQueued) return `Refund approved; ${formatAmount(answer.cardRefundOwedCents)} is queued for retry`
  return `Refund approved, but its card refund could not be queued for retry. ${unmadeCardRefundInstructions(answer, formatAmount)}`
}

/**
 * What an approved appeal has refunded so far: the approved amount less every
 * part of its outcome (`readApprovedAppealOutcomes`) that has not gone back -
 * by card (queued, dead, not queued, or closed as paid another way for less),
 * by bank transfer while this request's own task is open or once it is
 * dismissed, and with no refund recorded (ALP-1200). The one sum, read by the
 * screen's "Refunded", the member's (`memberAppealOutcome`) and the
 * booking-ledger census's `REFUND_APPEAL_PAID` (#4120).
 */
export function approvedAppealRefundedCents(approvedAmountCents: number, outcome: Partial<ApprovedAppealOutcome>): number {
  const stillOwedCents =
    (outcome.cardRefundOwedCents ?? 0) + (outcome.handBackOwedCents ?? 0) + (outcome.handBackDismissedCents ?? 0) +
    (outcome.cardRefundClosedUnpaidCents ?? 0) + (outcome.unverifiedAmountCents ?? 0)
  return Math.max(0, approvedAmountCents - Math.max(0, stillOwedCents))
}

/**
 * Said where only the approval's audit records a card refund (`not_queued`): nothing marks it paid another way, so it
 * reads as not made until a card refund is recorded. The officers' line and the member's both say it.
 */
const REFUND_ANOTHER_WAY_NOT_SHOWN = "A refund made another way does not show here"
/** ALP-1200: it says only what the records lack, as a refund made another way, or not linked to its appeal, may exist. */
const UNVERIFIED_REFUND = `of the approved amount has no refund recorded against this appeal. ${REFUND_ANOTHER_WAY_NOT_SHOWN}.`

/** An approved appeal's outstanding parts, as the screen lists them under "Refunded" (`readApprovedAppealOutcomes`). */
export function refundAppealOutstandingLines(
  outcome: Partial<ApprovedAppealOutcome>,
  formatAmount: (cents: number) => string,
): string[] {
  const lines: string[] = []
  if (outcome.unverifiedAmountCents) lines.push(`${formatAmount(outcome.unverifiedAmountCents)} ${UNVERIFIED_REFUND} Check Stripe, Xero and the bank records before paying it.`)
  const owed = outcome.cardRefundOwedCents ?? 0
  const stopped = outcome.cardRefundState === "dead" ? owed : (outcome.cardRefundStoppedCents ?? 0)
  if (owed > 0 && outcome.cardRefundState === "retrying") lines.push(`${formatAmount(owed - stopped)} of the card refund is queued for retry.`)
  if (stopped > 0) lines.push(`${formatAmount(stopped)} of the card refund is still owed, and is not being retried.`)
  if (owed > 0 && outcome.cardRefundState === "not_queued") {
    const unmade = { refusedCents: outcome.cardRefundRefusedCents ?? 0, unansweredCents: outcome.cardRefundUnansweredCents ?? 0 }
    lines.push(`${cardRefundNotQueuedMessage(unmade, formatAmount)} ${REFUND_ANOTHER_WAY_NOT_SHOWN}: check and record it.`)
    const failedLaterCents = owed - unmade.refusedCents - unmade.unansweredCents
    if (failedLaterCents > 0) lines.push(`${formatAmount(failedLaterCents)} of the card refund failed after Stripe accepted it, and counts in Refunds owed.`)
  }
  if ((outcome.handBackOwedCents ?? 0) > 0) lines.push(`${formatAmount(outcome.handBackOwedCents ?? 0)} is still to be refunded by bank transfer.`)
  if ((outcome.cardRefundClosedUnpaidCents ?? 0) > 0) {
    lines.push(`${formatAmount(outcome.cardRefundClosedUnpaidCents ?? 0)} of the card refund was closed without being paid back.`)
  }
  const declined = outcome.handBackDeclinedCents ?? 0
  if (declined > 0) lines.push(`${formatAmount(declined)} was declined by the person it was owed to, so its bank transfer was not sent.`)
  const otherwiseDismissed = (outcome.handBackDismissedCents ?? 0) - declined
  if (otherwiseDismissed > 0) lines.push(`${formatAmount(otherwiseDismissed)} was not refunded: its bank-transfer task was dismissed.`)
  return lines
}

/**
 * ALP-1192 (`INV-PAY-118`): what has become of an approved appeal, as its member's screens and an AI app connection
 * carry it. Projected from the officers' own reading, never worked out again; each approved cent is in one field.
 * It leaves out what only an officer acts on: whether a card refund is being retried, was refused or got no answer.
 */
export interface MemberAppealOutcome {
  refundedAmountCents: number
  /** No refund recorded against this appeal: neither refunded nor being refunded, as far as the records show. */
  unverifiedAmountCents: number
  /** By card, not confirmed as made: retrying, or stopped. */
  cardPendingAmountCents: number
  /** The same, on an old appeal whose retry row was never written (`not_queued`): paid another way, it stays here. */
  cardUntrackedAmountCents: number
  /** By bank transfer or in cash, not yet paid. The open refund task does not say which. */
  bankOrCashOwedAmountCents: number
  /**
   * Closed by the club without being paid: raised in error, dismissed with no reason kept, or a card refund part closed.
   * Raised in error can be a refund already recorded elsewhere, so never say the member will not have the money.
   */
  closedUnpaidAmountCents: number
  /** #5740: declined by the person it was owed to. */
  declinedAmountCents: number
}

export function memberAppealOutcome(approvedAmountCents: number | null, outcome: Partial<ApprovedAppealOutcome>): MemberAppealOutcome {
  const declinedAmountCents = outcome.handBackDeclinedCents ?? 0
  const cardOwedCents = outcome.cardRefundOwedCents ?? 0
  const untrackedCents = (outcome.cardRefundRefusedCents ?? 0) + (outcome.cardRefundUnansweredCents ?? 0)
  return {
    refundedAmountCents: approvedAppealRefundedCents(approvedAmountCents ?? 0, outcome),
    unverifiedAmountCents: outcome.unverifiedAmountCents ?? 0,
    cardPendingAmountCents: cardOwedCents - untrackedCents,
    cardUntrackedAmountCents: untrackedCents,
    bankOrCashOwedAmountCents: outcome.handBackOwedCents ?? 0,
    closedUnpaidAmountCents: (outcome.handBackDismissedCents ?? 0) - declinedAmountCents + (outcome.cardRefundClosedUnpaidCents ?? 0),
    declinedAmountCents,
  }
}

/**
 * The lines under an approved appeal. Never "you": a linked guest, a group organiser or an officer may be the reader.
 * `stillToPay` is apart because it is the owner's money still being handed back, or with no refund recorded, which the
 * booking page keeps from a linked guest (#3991).
 */
export function memberAppealLines(
  outcome: Partial<MemberAppealOutcome>,
  formatAmount: (cents: number) => string,
): { stillToPay: string[]; notRefunded: string[] } {
  const line = (cents: number | undefined, words: string) => (cents ? [`${formatAmount(cents)} ${words}`] : [])
  const cardNotConfirmed = "of the card refund has not been confirmed as made yet."
  return {
    stillToPay: [
      ...line(outcome.unverifiedAmountCents, UNVERIFIED_REFUND),
      ...line(outcome.cardPendingAmountCents, cardNotConfirmed),
      ...line(outcome.cardUntrackedAmountCents, `${cardNotConfirmed} ${REFUND_ANOTHER_WAY_NOT_SHOWN}.`),
      ...line(outcome.bankOrCashOwedAmountCents, "is still to be refunded by bank transfer or in cash."),
    ],
    notRefunded: [
      ...line(outcome.closedUnpaidAmountCents, "is not being paid under this appeal: the club checked this refund and closed it."),
      ...line(outcome.declinedAmountCents, "was not refunded because the person it was owed to declined it."),
    ],
  }
}

/**
 * #4124 (`INV-PAY-118`): why an appeal's ceiling is lower than the payment's
 * refundable cash - a card refund on the payment not yet made (being retried
 * after a refusal or a later failure, or stopped and listed on Stuck states for
 * "Paid another way"), which the ceiling nets so the money is not promised
 * twice (`refundAppealCeilingParts`). To the officer under "Max refundable",
 * and to the booking's owner in the appeal form. The owner is not told "to your
 * card": a stopped one may be paid back another way.
 */
export function appealCardRefundOwedOfficerNote(amount: string): string {
  return `Less ${amount} of card refund not yet made for this payment (retrying, or stopped and listed on Stuck states).`
}

/**
 * The owner's line about the card refund the ceiling nets (`owedCents`): beside the form's maximum, or in the form's
 * place when that refund is everything still refundable. ALP-1201: `listed` is what the appeals above it show
 * (`memberAppealLines`), so that one refund is never read as two. The amounts there are added only to pick a sentence:
 *
 * - no card refund listed: its figure, as "card refund", because the list can show a bank refund beside it;
 * - part of it listed: the figure as a total that says it counts them;
 * - all of it listed, or more (the ceiling caps the figure, not the lines): no figure;
 * - an old one no row tracks listed: no figure, and never "above", because the ceiling does not net that one. While
 *   the list gives less than is owed, the rest is "another", so it is not read as one of those listed.
 */
export function appealCardRefundOwedMemberNote(
  owedCents: number,
  listed: readonly Partial<MemberAppealOutcome>[],
  ceilingIsZero: boolean,
  formatAmount: (cents: number) => string,
): string {
  const pending = listed.flatMap((appeal) => appeal.cardPendingAmountCents || [])
  const listedCents = pending.reduce((sum, cents) => sum + cents, 0)
  if (listed.some((appeal) => (appeal.cardUntrackedAmountCents ?? 0) > 0)) {
    const allListed = listedCents >= owedCents
    return ceilingIsZero
      ? `There is nothing more to appeal for while ${allListed ? "a" : "another"} card refund on this booking is still owed back to you.`
      : `${allListed ? "A" : "Another"} card refund on this booking is still owed back to you, so it is not part of this maximum.`
  }
  if (listedCents >= owedCents) {
    const above = pending.length > 1 ? "card refunds above are" : "card refund above is"
    return ceilingIsZero
      ? `There is nothing more to appeal for while the ${above} outstanding.`
      : `The ${above} not part of this maximum.`
  }
  const owed = `${formatAmount(owedCents)} of card refund is still owed back to you`
  const figure = listedCents > 0 ? `In all, ${owed}, including any card refund shown above` : owed
  return ceilingIsZero
    ? `${figure}, so there is nothing more to appeal for while that refund is outstanding.`
    : `${figure}, so it is not part of this maximum.`
}
