/**
 * `INV-SSOT` (`INV-PAY-186`, ALP-1242): what a card refund is held on by its payment's debts taken together, for the runner that holds it and for an
 * officer's answer that leaves it held. One home, so the officers' email, the row and the dialog say the same of the same facts. Pure.
 */
import type { RefundsBeyondDebts } from "@/lib/card-refund-debt-still-paid";

export interface HeldOn {
  on: readonly string[];
  /** Those nobody can explain: an officer says what each was for. */
  unexplained: readonly string[];
  /** Whether others nobody has answered for hold it too, for coming to more than their debts: an answer about the unexplained ones alone does not settle it. */
  beyondDebts: boolean;
  /** What the app would send had the unexplained ones repaid none of it. */
  owedCents: number;
  /** It re-sends a refund Stripe failed, so the app cannot record that a hand-made refund repaid it (`resends-failure`). */
  resendsFailure: boolean;
}

type Answer = { stripeRefundId: string; answered: boolean; source: string; paymentRecoveryOperationId: string | null };

/** The refunds that fall on a row by an officer's word that they repaid a debt, with the cents of each. */
export const repaidByAnswer = ({ cents }: Pick<RefundsBeyondDebts, "cents">, answers: readonly Answer[]): [string, number][] =>
  [...cents].filter(([id]) => answers.some((answer) => answer.stripeRefundId === id && answer.answered && answer.source === "officer" && answer.paymentRecoveryOperationId !== null));

/** `sendsCents`: what the app would send for the row as it stands. */
export function heldOnBy(falls: RefundsBeyondDebts, answers: readonly Answer[], { sendsCents, resendsFailure }: { sendsCents: number; resendsFailure: boolean }): HeldOn {
  const repaid = new Map(repaidByAnswer(falls, answers));
  return {
    on: [...falls.cents.keys()],
    unexplained: [...falls.unexplained],
    beyondDebts: falls.unexplained.size === 0 || [...falls.cents.keys()].some((id) => !falls.unexplained.has(id) && !repaid.has(id)),
    owedCents: Math.max(0, sendsCents - [...repaid.values()].reduce((sum, cents) => sum + cents, 0)),
    resendsFailure,
  };
}
