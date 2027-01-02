/**
 * WHAT THE OWNER'S LIST SAYS OF A MEMBER'S ACCOUNT CREDIT (#4521, Ledger M9 part 3): one outcome a member, in dollars, and
 * every credit row that cannot be proved with its reason. Pure: `member-money-back-post-credit.ts` runs the trial, and
 * `-report.ts` prints this after the bookings the credit was spent on. Members are named by id, never by name.
 */
import type { CreditSkipReason } from "@/lib/member-money/doors";
import type { TrialRefusal } from "@/lib/member-money-back-post-report";

/** Why a row is left out: the credit doors' own reasons (`CREDIT_SKIP_REASONS`), and two only the trial has. */
export type TrialCreditReason =
  | CreditSkipReason
  /** Its booking is left out, for that booking's own reason or for another credit row on it. */
  | "booking left out"
  /** The journal's own rules refused the posting. */
  | "journal refused";

export type TrialCreditRow = {
  creditId: string;
  /** As the app holds it: above 0 credit added, below 0 credit used. */
  cents: number;
  /** The booking it was spent on or came from, if any. */
  bookingId: string | null;
  reason: TrialCreditReason;
  detail: string;
  /** The booking or group to put right first, where that is what it waits for. */
  waitsFor: string | null;
};

/** What the member's credit came to. `given` and `cameBack`, less `spent` and `takenOff`, is what the ledger holds. */
export type TrialCreditMoney = { givenCents: number; spentCents: number; cameBackCents: number; takenOffCents: number };

export const TRIAL_CREDIT_NOTES = [
  /** Granted before officers chose an account, so shown as goodwill: the owner's rule for its Xero note. */
  "GOODWILL_ASSUMED",
  /** Spent on a booking that is not paid yet, so it joins the journal when that booking does. */
  "ON_A_BOOKING_NOT_PAID",
  /** Spent on a booking with no sale in the journal (cancelled unpaid, or still to be paid for), and all of it came back. */
  "NEVER_SOLD",
] as const;
export type TrialCreditNote = { kind: (typeof TRIAL_CREDIT_NOTES)[number]; cents: number };

type Member = {
  memberId: string;
  /** What the journal would hold for them, and the app's own balance. */
  ledgerCents: number;
  appCents: number;
  notes: TrialCreditNote[];
};

export type TrialCreditLeftOut = { kind: "CREDIT_LEFT_OUT"; rows: TrialCreditRow[]; problems: string[] } & Member;

export type TrialCreditOutcome =
  /** Every row posts, and the journal's credit is the app's own balance to the cent, apart from credit on a booking not paid yet, which a note gives. */
  | { kind: "CREDIT_READY"; money: TrialCreditMoney } & Member
  /** The journal already holds all of it, apart from credit on a booking not paid yet. */
  | { kind: "CREDIT_ALREADY_POSTED"; money: TrialCreditMoney } & Member
  | TrialCreditLeftOut
  /** The transaction itself failed, so nothing was read: the member is still on the list. */
  | { kind: "CREDIT_NOT_TRIED"; memberId: string; reason: TrialRefusal; detail: string };

export const isCreditOutcome = <Other extends { kind: string }>(outcome: Other | TrialCreditOutcome): outcome is TrialCreditOutcome =>
  outcome.kind === "CREDIT_READY" || outcome.kind === "CREDIT_ALREADY_POSTED" || outcome.kind === "CREDIT_LEFT_OUT" || outcome.kind === "CREDIT_NOT_TRIED";

type Money = (cents: number) => string;

const FOR_THE_OWNER = "It stays on this list. Give the list to the club's owner";
const FOR_A_DEVELOPER = "Give it to a developer";

const ROW_ADVICE: Record<TrialCreditReason, string> = {
  "booking left out": "It clears when the credit that line names does",
  "no charge obligation": `${FOR_A_DEVELOPER}: the booking has no charge for this credit to belong to`,
  "older unposted lot": "It clears when the older credit it needs does",
  "over remaining": FOR_THE_OWNER,
  "over give-back": FOR_A_DEVELOPER,
  "unrestorable link": FOR_A_DEVELOPER,
  "unposted grant": "It clears when the credit it takes back does",
  "unjournaled give-back": "It clears when the credit that came back before it does",
  "over the live charge": FOR_THE_OWNER,
  "merged member": FOR_A_DEVELOPER,
  "unposted write-down": FOR_THE_OWNER,
  "partial un-spend": FOR_THE_OWNER,
  "incomplete approval": FOR_THE_OWNER,
  "journal refused": FOR_A_DEVELOPER,
};

/** What to do about a member's rows: what to put right first, then each other thing once, in the rows' own order. */
function advice(rows: readonly TrialCreditRow[]): string[] {
  const first = [...new Set(rows.flatMap((row) => row.waitsFor ?? []))];
  const rest = rows.flatMap((row) => (row.reason === "booking left out" && row.waitsFor !== null ? [] : [ROW_ADVICE[row.reason]]));
  return [...(first.length > 0 ? [`Settle ${first.join(" and ")} first, then run this again`] : []), ...new Set(rest)];
}

const NOTE_WORDS: Record<TrialCreditNote["kind"], (amount: string) => string> = {
  GOODWILL_ASSUMED: (amount) => `${amount} was given before officers chose an account; it is shown as goodwill, the club's rule for old grants`,
  ON_A_BOOKING_NOT_PAID: (amount) => `${amount} is on a booking that is not paid yet, so the ledger still holds it as the member's; it joins the journal with that booking`,
  NEVER_SOLD: (amount) => `${amount} was spent on a booking with no sale to post, and all of it came back, so there is nothing to post`,
};

/** One member's lines. */
export function formatTrialCredit(outcome: TrialCreditOutcome, money: Money, adviceFor: (reason: TrialRefusal) => string): string[] {
  const notes = "notes" in outcome ? outcome.notes.map((note) => `    note: ${NOTE_WORDS[note.kind](money(note.cents))}`) : [];
  switch (outcome.kind) {
    case "CREDIT_NOT_TRIED":
      return [`CREDIT LEFT OUT  ${outcome.memberId}  ${outcome.reason}: ${outcome.detail}`, `    what to do: ${adviceFor(outcome.reason)}`];
    case "CREDIT_LEFT_OUT":
      return [
        `CREDIT LEFT OUT  ${outcome.memberId}  the trial holds ${money(outcome.ledgerCents)} of credit, and the app says ${money(outcome.appCents)}: ${money(Math.abs(outcome.ledgerCents - outcome.appCents))} apart`,
        ...outcome.rows.map((row) => `    ${row.cents > 0 ? "+" : ""}${money(row.cents)}  ${row.creditId}${row.bookingId === null ? "" : `  booking ${row.bookingId}`}  ${row.reason}: ${row.detail}`),
        ...outcome.problems.map((problem) => `    ${problem}`),
        ...notes,
        ...[...advice(outcome.rows), ...(outcome.problems.length > 0 ? [FOR_A_DEVELOPER] : [])].map((each) => `    what to do: ${each}`),
      ];
    default: {
      const { givenCents, spentCents, cameBackCents, takenOffCents } = outcome.money;
      return [
        `${outcome.kind === "CREDIT_READY" ? "CREDIT READY" : "CREDIT ALREADY POSTED"}  ${outcome.memberId}  given ${money(givenCents)}, spent on bookings ${money(spentCents)}, came back from bookings ${money(cameBackCents)}, taken off ${money(takenOffCents)}; credit left ${money(outcome.ledgerCents)}, and the app says ${money(outcome.appCents)}`,
        ...notes,
      ];
    }
  }
}

export function trialCreditTotals(outcomes: readonly TrialCreditOutcome[]) {
  const proved = outcomes.flatMap((outcome) => (outcome.kind === "CREDIT_READY" || outcome.kind === "CREDIT_ALREADY_POSTED" ? [outcome] : []));
  const leftOut = outcomes.flatMap((outcome) => (outcome.kind === "CREDIT_LEFT_OUT" ? [outcome] : []));
  const notTried = outcomes.filter((outcome) => outcome.kind === "CREDIT_NOT_TRIED").length;
  const sum = (of: (money: TrialCreditMoney) => number) => proved.reduce((total, { money }) => total + of(money), 0);
  const reasons: Partial<Record<TrialCreditReason, number>> = {};
  for (const row of leftOut.flatMap((outcome) => outcome.rows)) reasons[row.reason] = (reasons[row.reason] ?? 0) + 1;
  return {
    members: outcomes.length,
    ready: proved.filter((outcome) => outcome.kind === "CREDIT_READY").length,
    alreadyPosted: proved.filter((outcome) => outcome.kind === "CREDIT_ALREADY_POSTED").length,
    leftOut: leftOut.length + notTried,
    notTried,
    /** The ready and already posted members' alone. */
    givenCents: sum((money) => money.givenCents),
    spentCents: sum((money) => money.spentCents),
    cameBackCents: sum((money) => money.cameBackCents),
    takenOffCents: sum((money) => money.takenOffCents),
    creditLeftCents: proved.reduce((total, outcome) => total + outcome.ledgerCents, 0),
    /** What the app says the members left out hold, apart from the ones not tried. */
    leftOutAppCents: leftOut.reduce((total, outcome) => total + outcome.appCents, 0),
    reasons,
  };
}

/** The summary's lines on account credit; none where no member has any. */
export function formatTrialCreditSummary(outcomes: readonly TrialCreditOutcome[], money: Money): string[] {
  if (outcomes.length === 0) return [];
  const totals = trialCreditTotals(outcomes);
  return [
    `Members with account credit: ${totals.members}   ready: ${totals.ready}   already posted: ${totals.alreadyPosted}   left out: ${totals.leftOut}`,
    `Ready and already posted credit comes to: given ${money(totals.givenCents)}, spent on bookings ${money(totals.spentCents)}, came back from bookings ${money(totals.cameBackCents)}, taken off ${money(totals.takenOffCents)}; credit left ${money(totals.creditLeftCents)}`,
    ...(totals.leftOut === 0 ? [] : [`The app says the members left out hold ${money(totals.leftOutAppCents)} of credit, in no figure above${totals.notTried === 0 ? "" : ` (${totals.notTried} not read: their own run failed)`}`]),
    ...Object.entries(totals.reasons).sort(([left], [right]) => (left < right ? -1 : 1)).map(([reason, count]) => `  credit rows left out: ${reason} ${count}`),
  ];
}
