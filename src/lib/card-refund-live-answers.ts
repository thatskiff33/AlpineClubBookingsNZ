/**
 * #5535 (`INV-PAY-176`): WHAT AN OFFICER HAS SAID ABOUT A DASHBOARD REFUND, AS THE OWED FIGURE READS IT.
 *
 * The attribution (`attributeRecordedRefunds`) places a refund no slice is marked with by its charge, amount and time.
 * An officer who undid such a refund's match, or recorded that it paid none of the debts, has said it did not pay the
 * slice it fits, so placing it there again would hide the money owed. Plain module: the owed figure runs in the browser
 * too.
 */

/** A live dashboard-refund answer (`CardRefundDashboardAnswer`, `undoneAt` null) of the payment. */
export interface CardRefundLiveAnswerRow {
  stripeRefundId: string;
  /** False on an open question. */
  answered: boolean;
  source: "automatic" | "officer" | "undo";
  /** The debt it paid; null on a question, and on an answer that it paid none. */
  paymentRecoveryOperationId: string | null;
  /** The slice of it marked with the refund; null with a debt while nothing is marked (`debtsNamedByAnswers`). */
  sliceIndex: number | null;
}

/** The relation arguments that load them. `where` is the rule: a row with `undoneAt` set is history. */
export const LIVE_DASHBOARD_ANSWERS_READ = {
  where: { undoneAt: null },
  select: { stripeRefundId: true, answered: true, source: true, paymentRecoveryOperationId: true, sliceIndex: true },
} as const;

/** An officer's answer that the refund paid none of the debts. */
export const answeredPaidNone = (answer: CardRefundLiveAnswerRow) => answer.answered && answer.paymentRecoveryOperationId === null;

/**
 * ALP-1203 (`INV-PAY-190`): the debt each refund answered "it repaid this" names, by refund. Until every refund its card
 * refund is held on is answered it is marked on no slice, and nothing else may read it as paying a debt it was not named for.
 */
export const debtsNamedByAnswers = (answers: readonly CardRefundLiveAnswerRow[]): ReadonlyMap<string, string> =>
  new Map(answers.flatMap((answer) => (answer.answered && answer.paymentRecoveryOperationId !== null ? [[answer.stripeRefundId, answer.paymentRecoveryOperationId] as const] : [])));

/**
 * The refunds that fill no exact slice by amount and time: answered "paid none of these", answered with a debt but marked on
 * none of its slices (`debtsNamedByAnswers`), or an open question an officer's Undo left. A mark still places one
 * (`madeRefundId`). A question the app raised itself is not here: nobody has said that refund paid no debt, so it stays
 * placed as any unmarked refund is.
 */
export function refundsPlacedByMarkOnly(answers: readonly CardRefundLiveAnswerRow[]): ReadonlySet<string> {
  return new Set(
    answers
      .filter((answer) => (answer.answered ? answeredPaidNone(answer) || answer.sliceIndex === null : answer.source === "undo"))
      .map((answer) => answer.stripeRefundId),
  );
}

/**
 * Whether a refund a bank payment's close counted on this row (`countedAtClose`) is still taken to have paid there: no officer has since
 * said it paid another debt, or none of them.
 */
export function stillPaysWhereCounted(answers: readonly CardRefundLiveAnswerRow[], stripeRefundId: string, operationId: string): boolean {
  const debtId = debtsNamedByAnswers(answers).get(stripeRefundId);
  return debtId === undefined ? !refundsPlacedByMarkOnly(answers).has(stripeRefundId) : debtId === operationId;
}
