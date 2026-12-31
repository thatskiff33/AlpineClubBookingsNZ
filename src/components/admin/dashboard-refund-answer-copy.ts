/**
 * ALP-1203 (`INV-PAY-190`): what an officer's answer about a hand-made Stripe refund does, in words. The dialog says it before the answer,
 * from the app's reading, and again after it, from what the answer did: one set of sentences, so the two cannot disagree (`INV-SSOT`).
 */
import type { AnswerDebt, AnswerOption, AnswerOutcome } from "@/lib/card-refund-answer-options";

export const PAID_NONE_OPTION = "It paid none of them (goodwill)";

export interface AnswerWords {
  money: (cents: number) => string;
  /** The club's date, its date with the time, and its time of day, of an ISO instant. */
  date: (iso: string) => string;
  dateTime: (iso: string) => string;
  time: (iso: string) => string;
}

/** Which card refund, told apart by the time where two of one amount began on one day. */
export function debtName(debt: AnswerDebt, debts: readonly AnswerDebt[], words: AnswerWords): string {
  const on = words.date(debt.raisedAt);
  const alike = debts.some((other) => other.operationId !== debt.operationId && other.amountCents === debt.amountCents && words.date(other.raisedAt) === on);
  return `card refund of ${words.money(debt.amountCents)} raised on ${alike ? words.dateTime(debt.raisedAt) : on}`;
}

/** `INV-SSOT`: one answer the officer can give, as the dialog offers it and the held row lists it. */
export const answerTitle = ({ debt }: AnswerOption, { rowId, debts }: { rowId: string; debts: readonly AnswerDebt[] }, words: AnswerWords): string =>
  debt === null ? PAID_NONE_OPTION : `It repaid ${debt.operationId === rowId ? "this" : "the"} ${debtName(debt, debts, words)}`;

const stripeRefunds = (ids: readonly string[]) => `Stripe ${ids.length === 1 ? "refund" : "refunds"} ${ids.join(", ")}`;

/** `INV-SSOT`: what an answer sends, and when. No time given: `atOnce` says when. */
export const willSendWords = (sendCents: number, sendAt: string | null, atOnce: string, words: AnswerWords): string =>
  `The app will send ${words.money(sendCents)} to the card ${sendAt === null ? atOnce : `at ${words.time(sendAt)}`}`;

function outcomeSentence(outcome: AnswerOutcome, which: string, words: AnswerWords): string {
  const subject = which === "" ? "This card refund" : `The ${which}`;
  const forIt = which === "" ? "" : ` for the ${which}`;
  if (outcome.reason !== null) return `${subject} is not sent, and stays on hold: ${outcome.reason}`;
  switch (outcome.kind) {
    case "release":
    case "part":
      return `${willSendWords(outcome.sendCents, outcome.sendAt, "now", words)}${forIt}.`;
    case "close":
      return `${subject} is fully repaid, so it closes and nothing is sent.`;
    case "marked":
      return `${subject} is recorded as repaid by this Stripe refund, up to its amount. This answer sends nothing.`;
    case "waits":
      return `Nothing will be sent yet${forIt}: what ${stripeRefunds(outcome.on)} was for also has to be settled first.`;
    case "held":
      return `Nothing will be sent${forIt}. It stays on hold, because ${stripeRefunds(outcome.on)} may have paid it.`;
    case "late":
      return `Nothing is sent${forIt}: Stripe shows the app's own refund of it, ${outcome.on.join(", ")}, was made after all. Check it in Stripe.`;
  }
}

/** What the answer does to every card refund it settles, the row it is given from first. */
export function answerOutcomeWords(rows: readonly AnswerOutcome[], { rowId, debts, option }: { rowId: string; debts: readonly AnswerDebt[]; option: AnswerOption }, words: AnswerWords): string {
  if (rows.length === 0) {
    return option.debt === null
      ? "This answer sends nothing. What is still owed stays owed."
      : "That card refund is closed already, and nothing else is on hold for this refund, so this answer sends nothing.";
  }
  const ordered = [...rows].sort((left, right) => Number(right.operationId === rowId) - Number(left.operationId === rowId));
  return ordered
    .map((outcome) => {
      const debt = debts.find((each) => each.operationId === outcome.operationId);
      return outcomeSentence(outcome, outcome.operationId === rowId || !debt ? "" : debtName(debt, debts, words), words);
    })
    .join(" ");
}

/** What to do where the answer leaves a card refund owed and sends nothing for it. */
export function leftOwedAdvice(option: AnswerOption): string {
  return option.debt === null && option.rows.length === 0 ? " Settle it with Try the card again or Paid another way, if its row offers them." : "";
}
