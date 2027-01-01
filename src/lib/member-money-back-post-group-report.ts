/**
 * WHAT THE OWNER'S LIST SAYS OF A PAID GROUP (#4521, Ledger M9 part 2b): one outcome for the organiser's payment and every
 * joiner it paid for, in dollars. Pure: `member-money-back-post-group.ts` runs the trial, and `-report.ts` prints this among
 * the bookings. Nobody is named: a joiner is their booking's id.
 */
import type { BookingLedgerAcknowledgement } from "@/lib/booking-ledger-projection-census-report";
import type { TrialBookingFigures, TrialGap, TrialMoney, TrialNote, TrialRefusal } from "@/lib/member-money-back-post-report";

/** One payment the organiser made for the group. */
export type TrialGroupPayment = {
  cents: number;
  by: "card" | "bank transfer";
  /** Asked for and not paid yet, paid once and given back whole before the next, made too late for any joiner and given back, or the one the group is on now. */
  which: "earlier" | "current" | "not paid yet" | "paid for nobody";
};

export type TrialGroupJoiner = { bookingId: string; money: TrialMoney; notes: TrialNote[] };

type Group = { settlementId: string; organiserBookingId: string; payments: TrialGroupPayment[] };

export type TrialGroupLeftOut = Group & {
  kind: "GROUP_LEFT_OUT";
  reason: TrialRefusal;
  detail: string;
  /** The joiner it was left out for, with that booking's own reason; null where it is the whole group's. */
  joiner: { bookingId: string; reason: TrialRefusal } | null;
  gaps: TrialGap[];
  /** Each joiner's own columns, so a group left out is counted with its dollars. Null where the transaction itself failed. */
  figures: Array<TrialBookingFigures & { bookingId: string }> | null;
};

/** Every joiner's agreed money, and what is true of the group's own payment. */
export type TrialGroupJudged = { joiners: TrialGroupJoiner[]; notes: TrialNote[]; acknowledgementsGone: BookingLedgerAcknowledgement[] };

export type TrialGroupOutcome =
  /** Every joiner posts and passes, and so does the group. */
  | Group & TrialGroupJudged & { kind: "GROUP_READY" }
  /** The journal already holds all of it. */
  | Group & TrialGroupJudged & { kind: "GROUP_ALREADY_POSTED" }
  /** Its one card payment came too late to pay for anyone and was given back, so history has nothing of it to post. */
  | Group & { kind: "GROUP_NOTHING_PAID_FOR" }
  | TrialGroupLeftOut;

/** The joiners an outcome speaks for; null where the transaction failed before they were read. */
export const joinerIdsOf = (outcome: TrialGroupOutcome): readonly string[] | null =>
  outcome.kind === "GROUP_NOTHING_PAID_FOR" ? [] : (outcome.kind === "GROUP_LEFT_OUT" ? outcome.figures : outcome.joiners)?.map((joiner) => joiner.bookingId) ?? null;

export const isGroupOutcome = <Other extends { kind: string }>(outcome: Other | TrialGroupOutcome): outcome is TrialGroupOutcome =>
  outcome.kind === "GROUP_READY" || outcome.kind === "GROUP_ALREADY_POSTED" || outcome.kind === "GROUP_NOTHING_PAID_FOR" || outcome.kind === "GROUP_LEFT_OUT";

/** The report's own way of saying each thing, so a group's lines read as a booking's do. */
export interface TrialWords {
  money: (cents: number) => string;
  moneyIn: (money: TrialMoney) => string;
  note: (note: TrialNote) => string;
  gap: (gap: TrialGap) => string;
  advice: (reason: TrialRefusal) => string;
  signOff: (entry: BookingLedgerAcknowledgement) => string;
}

const PAID: Record<TrialGroupPayment["which"], (amount: string, by: string) => string> = {
  earlier: (amount, by) => `${amount} by ${by} first, given back`,
  current: (amount, by) => `${amount} by ${by}`,
  "not paid yet": (amount, by) => `${amount} by ${by} asked for, not paid yet`,
  "paid for nobody": (amount, by) => `${amount} by ${by} that paid for nobody, given back`,
};

/** "$90.00 by card first, given back, then $45.00 by bank transfer". */
export const paymentWords = (payments: readonly TrialGroupPayment[], money: (cents: number) => string): string =>
  (payments.length === 0 ? "no payment read" : payments.map(({ cents, by, which }) => PAID[which](money(cents), by)).join(", then "));

export function formatTrialGroup(outcome: TrialGroupOutcome, say: TrialWords): string[] {
  const name = `group ${outcome.settlementId}, organiser's booking ${outcome.organiserBookingId}: ${paymentWords(outcome.payments, say.money)}`;
  if (outcome.kind === "GROUP_LEFT_OUT") {
    return [
      `LEFT OUT  ${name}  ${outcome.reason}: ${outcome.detail}`,
      ...outcome.gaps.map((gap) => `    ${say.gap(gap)}`),
      ...(outcome.joiner ? [`    what to do for the joiner (${outcome.joiner.reason}): ${say.advice(outcome.joiner.reason)}`] : []),
      `    what to do: ${say.advice(outcome.reason)}`,
    ];
  }
  if (outcome.kind === "GROUP_NOTHING_PAID_FOR") return [`NOT A SALE  ${name}. There is nothing to post`];
  return [
    `${outcome.kind === "GROUP_READY" ? "READY" : "ALREADY POSTED"}  ${name}, ${outcome.joiners.length} joiner(s)`,
    ...outcome.notes.map((note) => `    note: ${say.note(note)}`),
    ...outcome.joiners.flatMap((joiner) => [`    joiner ${joiner.bookingId}  ${say.moneyIn(joiner.money)}`, ...joiner.notes.map((note) => `        note: ${say.note(note)}`)]),
    ...outcome.acknowledgementsGone.map(say.signOff),
  ];
}
