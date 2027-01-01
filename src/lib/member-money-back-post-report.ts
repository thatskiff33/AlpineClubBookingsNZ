/**
 * THE OWNER'S LIST FROM THE MEMBER-MONEY TRIAL RUN (#4521, Ledger M9 part 2a):
 * what every old booking comes to, and each one left out with its reason, its
 * dollars and what to do about it. Pure: `member-money-back-post.ts` runs the
 * trial; this says what it found.
 *
 * Bookings are named by id, never by a person's name. How long each held the
 * club-wide lock differs run to run, so it is kept apart (`locks`): without it,
 * two runs over the same records are equal.
 */
import { acknowledgementName, type BackPostDisagreement, type BackPostRefusal } from "@/lib/booking-ledger-back-post-report";
import type { BookingLedgerAcknowledgement } from "@/lib/booking-ledger-projection-census-report";

/** The reasons the trial adds to the booking-ledger back-post's own. */
export const TRIAL_REFUSALS = [
  /** A voided Xero refund note suggests money went back by bank, and only an officer can say whether it did (owner decision D2). */
  "HAND_BACK_QUESTION",
  /** The journal's own rules, in the app or in the database, refused a posting. */
  "JOURNAL_REFUSED",
  /** Everything posted, and the journal does not agree with the old ledger or breaks one of its checks. */
  "JOURNAL_WOULD_NOT_PASS",
  /** The booking ran past the transaction's time limit; re-run to retry it. */
  "TOOK_TOO_LONG",
] as const;
export type TrialRefusal = BackPostRefusal | (typeof TRIAL_REFUSALS)[number];

/** What a booking's money comes to. Every figure is agreed between the old ledger and the journal, or the booking is left out. */
export type TrialMoney = {
  chargeCents: number;
  receiptCents: number;
  cardRefundCents: number;
  handBackCents: number;
  /** What the member still owes once account credit is in: below 0, what the club holds beyond the charge and any refund owed. */
  leftOwingCents: number;
};

export const TRIAL_NOTES = [
  "UNAPPLIED_REFUND",
  "CREDIT_TO_COME",
  "CREDIT_BACK_TO_COME",
  "STILL_OWED",
  "REFUND_STILL_OWED",
  "PAID_MORE",
  /** No record says which day the money arrived, so it takes the day the app recorded it. */
  "DAY_NOT_PROVED",
  /** Handed back by hand, and the app did not keep whether by bank or in cash. */
  "BANK_ASSUMED",
] as const;
/** Something true of a ready booking that a person may want to look at. */
export type TrialNote = { kind: (typeof TRIAL_NOTES)[number]; cents: number };

/** What the booking's own columns say, so one left out is listed with its dollars. None are read where the transaction itself failed. */
export type TrialBookingFigures = { priceCents: number; payment: { cents: number; status: string } | null; refundedCents: number };

export type TrialLeftOut = {
  kind: "LEFT_OUT";
  bookingId: string;
  reason: TrialRefusal;
  detail: string;
  /** Each amount that does not agree, with both figures: `columnCents` is what is expected, `ledgerCents` what was found. */
  gaps: BackPostDisagreement[];
  figures: TrialBookingFigures | null;
};

export type TrialOutcome =
  /** Posts and passes every check. */
  | { kind: "READY"; bookingId: string; money: TrialMoney; notes: TrialNote[]; acknowledgementsGone: BookingLedgerAcknowledgement[] }
  /** The journal already holds all of it. */
  | { kind: "ALREADY_POSTED"; bookingId: string; money: TrialMoney; notes: TrialNote[]; acknowledgementsGone: BookingLedgerAcknowledgement[] }
  /**
   * Never confirmed, so history has no charge of it to post. Any money that moved on it all the same is said, and so is
   * what a bank transfer still to come was asked for: that one joins the journal when it is paid.
   */
  | { kind: "NOT_A_SALE"; bookingId: string; receivedCents: number; givenBackCents: number; awaitingCents: number; acknowledgementsGone: BookingLedgerAcknowledgement[] }
  | TrialLeftOut
  /** One payment for a whole group: listed once, its places not run (ALP-1441 judges them together). */
  | { kind: "GROUP_WAITS"; settlementId: string; organiserBookingId: string; paidCents: number; places: number };

/** How long one booking held the club-wide lock. */
export type TrialLock = { bookingId: string; heldMs: number };

export type MemberMoneyTrial = {
  outcomes: TrialOutcome[];
  /** Acknowledgements naming a booking a whole run did not find; empty on a `--booking` or `--limit` run. */
  acknowledgementsNotFound: BookingLedgerAcknowledgement[];
  /** The one part that differs between two runs over the same records. */
  locks: TrialLock[];
};

/** What to do about each reason, and whether it is a person's to look at or only to run again. */
export const TRIAL_ADVICE: Record<TrialRefusal, { advice: string; runAgain?: true }> = {
  UNPRICED_NIGHT: { advice: "Correct the booking: a night on it has no price" },
  CONFIRMATION_DOES_NOT_RECONCILE: { advice: "Correct the booking" },
  PRICE_LINES_DISAGREE: { advice: "Correct the booking" },
  REBASE_MOVEMENT_UNREADABLE: { advice: "Correct the booking" },
  LIVE_LINE_NOT_ONE_NIGHT: { advice: "Correct the booking" },
  EDIT_NOT_DERIVABLE: { advice: "Correct the booking" },
  GROUP_SHARES_DO_NOT_RECONCILE: { advice: "Correct the group" },
  LEGACY_CAPTURE_UNPROVEN: { advice: "Fetch Stripe's records, or compare the payment with Stripe" },
  LEGACY_REFUND_UNPROVEN: { advice: "Fetch Stripe's records, then run again" },
  LEGACY_REFUND_STARTS_WORK: { advice: "Waits on the open question on #3879" },
  ONE_CHARGE_NAMED_TWICE: { advice: "Compare the payment with Stripe" },
  CHARGE_ON_ANOTHER_PAYMENT: { advice: "Find which booking the charge paid for" },
  ACKNOWLEDGEMENT_STALE: { advice: "Look again, and sign off the new figure" },
  DATE_UNKNOWN: { advice: "Find when it happened: nothing is dated by guess" },
  CENSUS_WOULD_NOT_PASS: { advice: "Correct it, or sign off the difference" },
  HAND_BACK_QUESTION: { advice: "An officer answers once whether the transfer was made (owner decision D2), unless the line says to wait" },
  JOURNAL_REFUSED: { advice: "Give it to a developer" },
  JOURNAL_WOULD_NOT_PASS: { advice: "Give it to a developer" },
  LOCK_TIMEOUT: { advice: "Run it again: something else was changing the booking", runAgain: true },
  TOOK_TOO_LONG: { advice: "Run it again", runAgain: true },
  UNEXPECTED_ERROR: { advice: "Run it again; if it repeats, give it to a developer", runAgain: true },
};

export function trialTotals(outcomes: readonly TrialOutcome[]) {
  const of = <Kind extends TrialOutcome["kind"]>(kind: Kind) => outcomes.filter((outcome): outcome is Extract<TrialOutcome, { kind: Kind }> => outcome.kind === kind);
  const ready = of("READY");
  const leftOut = of("LEFT_OUT");
  const groups = of("GROUP_WAITS");
  const money = { chargeCents: 0, receiptCents: 0, cardRefundCents: 0, handBackCents: 0 };
  for (const outcome of ready) for (const key of Object.keys(money) as (keyof typeof money)[]) money[key] += outcome.money[key];
  const leftOwing = ready.map((outcome) => outcome.money.leftOwingCents);
  const reasons: Partial<Record<TrialRefusal, number>> = {};
  for (const outcome of leftOut) reasons[outcome.reason] = (reasons[outcome.reason] ?? 0) + 1;
  return {
    bookings: outcomes.length - groups.length,
    ready: ready.length,
    money,
    // Apart, so one member's debt is never hidden by another's overpayment.
    membersOweCents: leftOwing.reduce((sum, cents) => sum + Math.max(0, cents), 0),
    clubHoldsCents: leftOwing.reduce((sum, cents) => sum + Math.max(0, -cents), 0),
    alreadyPosted: of("ALREADY_POSTED").length,
    notASale: of("NOT_A_SALE").length,
    leftOut: leftOut.length,
    reasons,
    groupsWaiting: groups.length,
    groupsWaitingCents: groups.reduce((sum, group) => sum + group.paidCents, 0),
  };
}

const gone = (outcome: TrialOutcome) => ("acknowledgementsGone" in outcome ? outcome.acknowledgementsGone : []);

/** Whether the command must end with status 2: anything left out or waiting, or a sign-off that matches nothing any more. */
export function trialNeedsAttention(trial: MemberMoneyTrial): boolean {
  return trial.acknowledgementsNotFound.length > 0
    || trial.outcomes.some((outcome) => outcome.kind === "LEFT_OUT" || outcome.kind === "GROUP_WAITS" || gone(outcome).length > 0);
}

type Money = (cents: number) => string;

const NOTE_WORDS: Record<TrialNote["kind"], (amount: string) => string> = {
  UNAPPLIED_REFUND: (amount) => `${amount} refund recorded, not matched to a debt`,
  CREDIT_TO_COME: (amount) => `${amount} of account credit still to come (part 3)`,
  CREDIT_BACK_TO_COME: (amount) => `${amount} given back as account credit still to come (part 3)`,
  STILL_OWED: (amount) => `The member still owes ${amount}`,
  REFUND_STILL_OWED: (amount) => `The club still owes a refund of ${amount}`,
  PAID_MORE: (amount) => `The club holds ${amount} more than the booking costs`,
  DAY_NOT_PROVED: (amount) => `${amount} received is dated when the app recorded it: nothing stored says which day it arrived`,
  BANK_ASSUMED: (amount) => `${amount} handed back is shown as paid from the bank: the app did not keep whether it was cash`,
};

const signOff = (entry: BookingLedgerAcknowledgement, money: Money) =>
  `    SIGN-OFF MATCHES NOTHING: ${acknowledgementName(entry)} ${money(entry.cents)}; remove it from the file`;

function moneyWords(sums: Omit<TrialMoney, "leftOwingCents">, money: Money): string {
  return [
    `charge ${money(sums.chargeCents)}`,
    `received ${money(sums.receiptCents)}`,
    `refunded to card ${money(sums.cardRefundCents)}`,
    `handed back ${money(sums.handBackCents)}`,
  ].join(", ");
}

/** One booking's or group's lines. A booking that is no sale and moved no money has nothing to say. */
export function formatTrialOutcome(outcome: TrialOutcome, money: Money): string[] {
  const goneLines = gone(outcome).map((entry) => signOff(entry, money));
  switch (outcome.kind) {
    case "GROUP_WAITS":
      return [`GROUP WAITS  settlement ${outcome.settlementId}, organiser's booking ${outcome.organiserBookingId}: ${money(outcome.paidCents)} paid for ${outcome.places} place(s). Groups are the next part.`];
    case "NOT_A_SALE":
      return [
        ...(outcome.receivedCents === 0 && outcome.givenBackCents === 0 ? [] : [`NOT A SALE  ${outcome.bookingId}  ${money(outcome.receivedCents)} received and ${money(outcome.givenBackCents)} given back on a booking that was never confirmed, so there is no charge to post it against`]),
        ...(outcome.awaitingCents === 0 ? [] : [`NOT PAID YET  ${outcome.bookingId}  ${money(outcome.awaitingCents)} asked for by bank transfer; it joins the journal when it is paid`]),
        ...(goneLines.length === 0 ? [] : [`NOT A SALE  ${outcome.bookingId}`, ...goneLines]),
      ];
    case "LEFT_OUT": {
      const { figures } = outcome;
      return [
        `LEFT OUT  ${outcome.bookingId}  ${outcome.reason}: ${outcome.detail}`,
        ...(figures ? [`    booking: price ${money(figures.priceCents)}, ${figures.payment ? `payment ${money(figures.payment.cents)} (${figures.payment.status})` : "no payment"}, refunded ${money(figures.refundedCents)}`] : []),
        ...outcome.gaps.map((gap) => `    ${gap.identity}: ${money(gap.columnCents)} expected, ${money(gap.ledgerCents)} found, ${money(Math.abs(gap.deltaCents))} gap`),
        `    what to do: ${TRIAL_ADVICE[outcome.reason].advice}`,
      ];
    }
    default:
      return [
        `${outcome.kind === "READY" ? "READY" : "ALREADY POSTED"}  ${outcome.bookingId}  ${moneyWords(outcome.money, money)}, left owing ${money(outcome.money.leftOwingCents)}`,
        ...outcome.notes.map((note) => `    note: ${NOTE_WORDS[note.kind](money(note.cents))}`),
        ...goneLines,
      ];
  }
}

export function formatTrialSummary(trial: MemberMoneyTrial, money: Money): string {
  const totals = trialTotals(trial.outcomes);
  const reasons = Object.entries(totals.reasons).sort(([left], [right]) => (left < right ? -1 : 1));
  return [
    "Member-money trial run (#4521). NOTHING WAS SAVED: every booking was posted, checked and rolled back.",
    `Bookings: ${totals.bookings}   ready: ${totals.ready}   already posted: ${totals.alreadyPosted}   not a sale: ${totals.notASale}   left out: ${totals.leftOut}`,
    `Ready bookings come to: ${moneyWords(totals.money, money)}; members still owe ${money(totals.membersOweCents)}, and the club holds ${money(totals.clubHoldsCents)} beyond what its bookings cost`,
    ...reasons.map(([reason, count]) => `  left out, ${TRIAL_ADVICE[reason as TrialRefusal].runAgain ? "run again" : "for a person"}: ${reason} ${count}`),
    `Paid groups waiting for the next part: ${totals.groupsWaiting} (${money(totals.groupsWaitingCents)})`,
    ...trial.acknowledgementsNotFound.map((entry) => `${signOff(entry, money).trim()} (no booking ${entry.bookingId})`),
  ].join("\n");
}

/** How long the club-wide lock was held, said apart from the list because it is the one part that changes run to run. */
export function formatTrialLocks(locks: readonly TrialLock[]): string {
  if (locks.length === 0) return "Club-wide lock: not taken.";
  const held = locks.map((lock) => lock.heldMs).sort((left, right) => left - right);
  const seconds = (ms: number) => `${(ms / 1000).toFixed(2)} s`;
  const longest = locks.reduce((most, lock) => (lock.heldMs > most.heldMs ? lock : most));
  return `Club-wide lock: held ${locks.length} time(s), ${seconds(held.reduce((sum, ms) => sum + ms, 0))} in all, ${seconds(held[Math.floor(held.length / 2)]!)} in the middle, ${seconds(longest.heldMs)} at most (${longest.bookingId}).`;
}
