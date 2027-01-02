"use client";

import { keptRest, warnedRefunds } from "@/components/admin/dead-card-refund-rest-words";
import { answerOutcomeWords, answerTitle, type AnswerWords } from "@/components/admin/dashboard-refund-answer-copy";
import { useAnswerWords } from "@/components/admin/dashboard-refund-answer-dialog";
import { useClubFormat } from "@/components/club-format-provider";
import type { DashboardRefundPanelChoice } from "@/components/admin/dead-card-refund-row-actions";
import type { DeadCardRefundPanelRow } from "@/components/admin/dead-card-refunds-panel";
import { formatCents } from "@/lib/utils";

/** The warning a refund whose last failure may have reached Stripe carries, on its row and in its dialog. */
export const STRIPE_MAY_HAVE_REFUNDED_WARNING =
  "Stripe may have refunded: check the Stripe dashboard first.";

/**
 * ALP-1242 (`INV-PAY-186`): one hand-made Stripe refund the row waits for an officer to explain: which it is, how much, when, and what the
 * app sends on each answer about this card refund. Answers that name another debt are in the dialog.
 */
function RefundToExplain({ row, refund, words }: { row: DeadCardRefundPanelRow; refund: DashboardRefundPanelChoice; words: AnswerWords }) {
  const debts = row.answerDebts ?? [];
  const about = { rowId: row.operationId, debts };
  const answers = (refund.options ?? []).filter(({ debt, refusal }) => refusal === null && (debt === null || debt.operationId === row.operationId));
  return (
    <>
      <p>
        On hold: waiting for an officer to say what Stripe refund {refund.stripeRefundId} was for. It is {words.money(refund.amountCents)}
        {refund.madeAt ? `, made on ${words.date(refund.madeAt)}` : null}. Someone made it by hand in Stripe, and the app can&apos;t tell what it was for.
        The member may still be owed the {words.money(row.owedCents)} of this card refund.
      </p>
      {answers.length > 0 ? (
        <ul className="list-disc pl-5">
          {answers.map((option) => (
            <li key={option.debt === null ? "none" : "this"}>
              {answerTitle(option, about, words)}: {answerOutcomeWords(option.rows, { ...about, option }, words)}
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}

/**
 * What a card refund's last failure warns of, on its row and in its dialog: that Stripe may have refunded after all, and
 * (#5535) which Stripe refunds the app stopped it on, with those an officer has to explain first (ALP-1242). Without those an officer can take another refund for the one
 * meant, and pay by bank a member who already has the money. And (`INV-PAY-190`) how much of it another card refund's
 * Stripe refund may have paid already, where nothing in the app can settle that.
 */
export function LastFailureWarnings({ row, className }: { row: DeadCardRefundPanelRow | null; className: string }) {
  const format = useClubFormat();
  const words = useAnswerWords();
  // Once a refund is answered, or Stripe fails it, nobody is asked about it any more.
  const toExplain = (row?.dashboardRefunds ?? []).filter(({ state, stripeRefundId }) => state === "ask" && row?.refundsToExplain?.includes(stripeRefundId));
  // While one is still asked about, those answered already are not ones to check before paying: that is another hold's advice.
  const toCheck = (row?.refundsToCheck ?? []).filter((id) => toExplain.length === 0 || !row?.refundsToExplain?.includes(id));
  const mayBePaidCents = row?.refundsMayHavePaidCents ?? 0;
  const warnedCount = row?.refundsMayHavePaidCount ?? 1;
  const they = warnedCount > 1 ? "they" : "it";
  const warning = `${className} font-medium break-words text-warning-11`;
  return (
    <>
      {row?.stripeMayHaveRefunded ? <p className={warning}>{STRIPE_MAY_HAVE_REFUNDED_WARNING}</p> : null}
      {row ? toExplain.map((refund) => (
        <div key={refund.stripeRefundId} className={warning}>
          <RefundToExplain row={row} refund={refund} words={words} />
        </div>
      )) : null}
      {toCheck.length > 0 ? (
        <p className={warning}>
          The app sent nothing. Check {toCheck.length === 1 ? "this Stripe refund" : "these Stripe refunds"} before
          paying the member: {toCheck.join(", ")}
        </p>
      ) : null}
      {row && mayBePaidCents > 0 ? (
        <p className={warning}>
          {warnedCount > 1 ? "Stripe refunds matched to other card refunds came to more than those needed" : "A Stripe refund matched to another card refund came to more than that one"}, and may already have paid{" "}
          {formatCents(mayBePaidCents, format)} of this.{" "}
          {row.tryCardAgainRefusal === null && toCheck.length === 0 && toExplain.length === 0 ? `Use Try the card again if you can: the app checks ${warnedCount > 1 ? "those refunds" : "that refund"} first. ` : null}
          {mayBePaidCents < row.owedCents && !row.wholeAmountOnly
            ? `If ${they} did, pay the member only the other ${formatCents(row.owedCents - mayBePaidCents, format)}, and choose that the club keeps the rest. The app then records ${formatCents(keptRest(mayBePaidCents, { mayBePaidCents, beyondPaymentCents: row.owedBeyondPaymentCents ?? 0 }).byRefundCents, format)} as paid by ${warnedRefunds(warnedCount)}.`
            : `If ${they} did, do not pay the member again: tell whoever looks after the site.`}
        </p>
      ) : null}
    </>
  );
}
