"use client";

import { useId, type ComponentProps } from "react";

import {
  bankRefundVoidAnswerCopy,
  BANK_REFUND_VOID_ANSWERS,
  EXAMPLE_CREDIT_NOTE_NUMBER,
  HAND_MADE_CREDIT_NOTE_NUMBER_MAX,
  type BankRefundVoidAnswer,
} from "@/lib/bank-refund-void-follow-up-copy";

/**
 * The answers to a refund whose Xero credit note was voided or retired, for the
 * two dialogs that ask: a bank refund back on the refund list (#4162,
 * `INV-ADDPAY-042`, where "not yet" is leaving the dialog and "the club keeps
 * it" is the row's Dismiss) and a card refund on Stuck States (#6010,
 * `INV-ADDPAY-069`). No answer is pre-chosen: the confirm stays disarmed until
 * one is, and "recorded-in-xero" until a number is typed.
 */
export function BankRefundVoidAnswerChoice<Answer extends string>({
  name,
  answers,
  copy,
  answer,
  creditNoteNumber,
  disabled,
  onAnswer,
  onCreditNoteNumber,
}: {
  /** The radio group's name, and the start of each radio's id. */
  name: string;
  answers: readonly Answer[];
  copy: Record<Answer, { label: string; help: string }>;
  answer: Answer | null;
  creditNoteNumber: string;
  disabled: boolean;
  onAnswer: (answer: Answer) => void;
  onCreditNoteNumber: (value: string) => void;
}) {
  const numberId = useId();
  return (
    <fieldset className="space-y-2">
      <legend className="text-sm font-medium">Your answer</legend>
      {answers.map((value) => {
        const id = `${name}-${value}`;
        return (
          <label key={value} htmlFor={id} className="flex gap-2 rounded-md border border-border p-2 text-sm">
            <input
              type="radio"
              id={id}
              name={name}
              className="mt-1"
              checked={answer === value}
              disabled={disabled}
              onChange={() => onAnswer(value)}
            />
            <span>
              <span className="block font-medium">{copy[value].label}</span>
              <span className="block text-xs text-muted-foreground">{copy[value].help}</span>
            </span>
          </label>
        );
      })}
      {answer === "recorded-in-xero" ? (
        <div className="space-y-1">
          <label htmlFor={numberId} className="text-sm font-medium">
            Credit note number in Xero
          </label>
          <input
            id={numberId}
            type="text"
            className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
            value={creditNoteNumber}
            maxLength={HAND_MADE_CREDIT_NOTE_NUMBER_MAX}
            disabled={disabled}
            placeholder={`e.g. ${EXAMPLE_CREDIT_NOTE_NUMBER}`}
            onChange={(event) => onCreditNoteNumber(event.target.value)}
          />
        </div>
      ) : null}
    </fieldset>
  );
}

/** The same question about a bank refund back on the refund list, with its own answers (#4162). */
export function BankRefundFollowUpAnswerChoice({
  ofRefundRequest,
  ...props
}: Omit<ComponentProps<typeof BankRefundVoidAnswerChoice<BankRefundVoidAnswer>>, "name" | "answers" | "copy"> & {
  /** #4391: the voided note was a refund request's own, whose fresh one keeps its date. */
  ofRefundRequest: boolean;
}) {
  return (
    <BankRefundVoidAnswerChoice
      name="bank-refund-void-answer"
      answers={BANK_REFUND_VOID_ANSWERS}
      copy={bankRefundVoidAnswerCopy(ofRefundRequest)}
      {...props}
    />
  );
}
