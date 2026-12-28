"use client";

import { useId, useState } from "react";
import { toast } from "sonner";
import { FocusedActionError } from "@/components/focused-action-error";
import { answerOutcomeWords, debtName, leftOwedAdvice, PAID_NONE_OPTION, type AnswerWords } from "@/components/admin/dashboard-refund-answer-copy";
import { useConfirmedAction, type DashboardRefundPanelChoice, type DialogProps } from "@/components/admin/dead-card-refund-row-actions";
import { useClubFormat } from "@/components/club-format-provider";
import { useClubTime } from "@/components/club-time-provider";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { OptionCard, OptionCardGroup } from "@/components/ui/option-card";
import type { AnswerOption, AnswerOutcome } from "@/lib/card-refund-answer-options";
import { DASHBOARD_REFUND_MATCHES_TITLE } from "@/lib/dashboard-refund-match-note";
import { formatCents } from "@/lib/utils";

const STATE_NOTE: Record<Exclude<DashboardRefundPanelChoice["state"], "ask">, string> = {
  answered: "recorded as paying this debt",
  "pays-none": "recorded as paying none of these debts",
  "paid-another": "recorded as paying another card refund on this booking",
};

const debtIdOf = (option: AnswerOption) => option.debt?.operationId ?? null;

export function useAnswerWords(): AnswerWords {
  const format = useClubFormat();
  const clubTime = useClubTime();
  return {
    money: (cents) => formatCents(cents, format),
    date: (iso) => clubTime.instantDate(new Date(iso)),
    dateTime: (iso) => clubTime.instantDateTime(new Date(iso)),
    time: (iso) => clubTime.instantTime(new Date(iso)),
  };
}

/**
 * What a hand-made Stripe refund was for (`INV-PAY-176`), and what the app then does (`INV-PAY-190`): the officer picks the card refund it
 * repaid, or none, and reads what will be sent and when before confirming. The figure shown goes with the answer, and the server refuses
 * one that has moved. A refund answered already can be undone, or its answer given again where that settles a card refund still held on it.
 */
export function DashboardRefundAnswerDialog({ row, onClose, onDone, focusNotice }: DialogProps) {
  const words = useAnswerWords();
  const errorId = useId();
  const action = useConfirmedAction("Could not record the Stripe refund.");
  const [picked, setPicked] = useState<{ stripeRefundId: string; debtId: string | null } | null>(null);
  const [openFor, setOpenFor] = useState<string | null>(null);
  // Closed, or open for another row: nothing is chosen, so opening it again starts afresh, without an earlier row's refusal.
  if (openFor !== (row?.operationId ?? null)) {
    setOpenFor(row?.operationId ?? null);
    setPicked(null);
    if (row !== null) action.reset();
  }
  const debts = row?.answerDebts ?? [];
  const choices = row?.dashboardRefunds ?? [];
  // Read from the row as it now stands, so a refreshed list changes the words with the figure sent.
  const chosen = choices.find((choice) => choice.state === "ask" && choice.stripeRefundId === picked?.stripeRefundId);
  const option = chosen?.options?.find((each) => debtIdOf(each) === picked?.debtId && each.refusal === null);
  const outcome = (answer: AnswerOption, rows: readonly AnswerOutcome[]) => answerOutcomeWords(rows, { rowId: row?.operationId ?? "", debts, option: answer }, words);

  async function post(body: object, done: (rows: AnswerOutcome[]) => string) {
    if (!row) return;
    const result = await action.post(`/api/admin/payments/card-refunds/${row.operationId}/dashboard-answer`, { expectedOwedCents: row.owedCents, ...body });
    if (!result) return;
    const notice = done(Array.isArray(result.rows) ? (result.rows as AnswerOutcome[]) : []);
    toast.success(notice);
    onDone(notice);
    onClose();
  }

  const answer = (choice: DashboardRefundPanelChoice, given: AnswerOption) =>
    post(
      {
        stripeRefundId: choice.stripeRefundId,
        expectedSendCents: given.rows.reduce((sum, each) => sum + each.sendCents, 0),
        ...(given.debt === null ? { answer: "pays-none" } : { answer: "this-debt", debtOperationId: given.debt.operationId }),
      },
      (rows) => `The answer about Stripe refund ${choice.stripeRefundId} on booking ${row?.bookingReference} is recorded. ${outcome(given, rows)}`,
    );

  const undo = (choice: DashboardRefundPanelChoice) =>
    post({ stripeRefundId: choice.stripeRefundId, answer: "undo", answerId: choice.answerId }, () => `The Stripe refund link on booking ${row?.bookingReference} was undone.`);

  return (
    <Dialog open={row !== null} onOpenChange={(next) => !action.busy && !next && onClose()}>
      <DialogContent
        className="max-h-[90vh] overflow-y-auto"
        onCloseAutoFocus={(event) => {
          if (!action.done) return;
          event.preventDefault();
          focusNotice();
        }}
      >
        <DialogHeader>
          <DialogTitle>What was this Stripe refund for?</DialogTitle>
          <DialogDescription>
            It was made in the Stripe dashboard, not by the app. Say which card refund it repaid. The app then sends only
            what is still owed, and shows it here before you record the answer. If part was for something else, choose the
            card refund it repaid. A record shown here can usually be undone until this card refund is closed. If it
            can&apos;t, the app says why. After that, a record an officer made can&apos;t be undone. A match the app made
            by itself may still be, under {DASHBOARD_REFUND_MATCHES_TITLE}.
          </DialogDescription>
        </DialogHeader>
        <ul className="space-y-3">
          {choices.map((choice) => (
            <li key={choice.stripeRefundId} className="space-y-2 rounded-md border p-3">
              {choice.state === "ask" ? (
                <OptionCardGroup label={`What was Stripe refund ${choice.stripeRefundId} (${words.money(choice.amountCents)}) for?`} className="break-words">
                  {(choice.options ?? []).map((each) => (
                    <OptionCard
                      key={debtIdOf(each) ?? "none"}
                      selected={each === option}
                      disabled={action.busy || each.refusal !== null}
                      className={each.refusal === null ? undefined : "cursor-not-allowed border-dashed hover:border-border"}
                      onSelect={() => setPicked({ stripeRefundId: choice.stripeRefundId, debtId: debtIdOf(each) })}
                      title={each.debt === null ? PAID_NONE_OPTION : `It repaid ${each.debt.operationId === row?.operationId ? "this" : "the"} ${debtName(each.debt, debts, words)}`}
                    >
                      {each.refusal ?? (each.debt?.closed ? "Closed already." : null)}
                    </OptionCard>
                  ))}
                </OptionCardGroup>
              ) : (
                <>
                  <p className="text-sm break-words">
                    {choice.stripeRefundId} ({words.money(choice.amountCents)}), {STATE_NOTE[choice.state]}
                  </p>
                  {(choice.options ?? []).map((again) => (
                    <div key="again" className="space-y-2">
                      <p className="text-sm">This card refund is still on hold for it. {outcome(again, again.rows)}</p>
                      <Button size="sm" disabled={action.busy} onClick={() => void answer(choice, again)}>
                        Settle it by that answer
                      </Button>
                    </div>
                  ))}
                  {choice.state === "paid-another" ? null : (
                    <Button size="sm" variant="outline" disabled={action.busy} onClick={() => void undo(choice)}>
                      Undo
                    </Button>
                  )}
                </>
              )}
            </li>
          ))}
        </ul>
        {/* Always mounted, so a screen reader hears what each choice would do. */}
        <p role="status" className="text-sm font-medium break-words empty:hidden">
          {option ? `${outcome(option, option.rows)}${leftOwedAdvice(option)}` : ""}
        </p>
        <FocusedActionError id={errorId} error={action.error} attentionKey={action.attention} />
        <DialogFooter className="flex-col gap-2 sm:flex-row sm:items-center sm:gap-2">
          <Button variant="outline" disabled={action.busy} onClick={onClose}>
            Cancel
          </Button>
          {choices.some((choice) => choice.state === "ask") ? (
            <Button disabled={action.busy || !chosen || !option} onClick={() => chosen && option && void answer(chosen, option)}>
              {action.busy ? "Recording..." : "Record the answer"}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
