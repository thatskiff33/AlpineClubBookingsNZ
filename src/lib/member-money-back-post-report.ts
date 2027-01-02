/**
 * THE OWNER'S LIST FROM THE MEMBER-MONEY TRIAL RUN (#4521, Ledger M9 part 2):
 * what every old booking and paid group comes to, and each one left out with its reason, its
 * dollars and what to do about it. Pure: `member-money-back-post.ts` runs the
 * trial; this says what it found.
 *
 * Bookings are named by id, never by a person's name. A group's lines are
 * `-group-report.ts`'s, and a member's account credit `-credit-report.ts`'s. How long each held the
 * club-wide lock differs run to run, so it is kept apart (`locks`): without it,
 * two runs over the same records are equal.
 */
import { acknowledgementName, type BackPostDisagreement, type BackPostRefusal } from "@/lib/booking-ledger-back-post-report";
import type { BookingLedgerAcknowledgement } from "@/lib/booking-ledger-projection-census-report";
import { formatTrialCredit, formatTrialCreditSummary, isCreditOutcome, type TrialCreditOutcome } from "@/lib/member-money-back-post-credit-report";
import { formatTrialGroup, isGroupOutcome, type TrialGroupOutcome } from "@/lib/member-money-back-post-group-report";

/** The reasons the trial adds to the booking-ledger back-post's own. */
export const TRIAL_REFUSALS = [
  /** A voided Xero refund note suggests money went back by bank, and only an officer can say whether it did (owner decision D2). */
  "HAND_BACK_QUESTION",
  /** The journal's own rules, in the app or in the database, refused a posting. */
  "JOURNAL_REFUSED",
  /** Everything posted, and the journal does not agree with the old ledger or breaks one of its checks. */
  "JOURNAL_WOULD_NOT_PASS",
  /** Its records say it was sold, and none says what the club charged or kept: refunded in full before it was cancelled, say. */
  "SALE_WITHOUT_CHARGE",
  /** The booking ran past the transaction's time limit; re-run to retry it. */
  "TOOK_TOO_LONG",
  /** One joiner cannot be proved, so the whole group is left out: half of one payment is never posted. */
  "GROUP_JOINER_LEFT_OUT",
  /** The group was paid, given back and paid again, and the journal has no receipt of the first payment. */
  "GROUP_PAID_AGAIN",
  /** Money went back to the organiser, and no record says for which joiner or which debt. */
  "GROUP_REFUND_NOT_RECORDED",
  /** The organiser paid for this joiner after the run had tried the group, so neither holds the payment; re-run to try both together. */
  "PAID_DURING_THE_RUN",
  /** Some of the account credit spent on it, or given back, cannot be proved. A booking is never shown without its credit. */
  "CREDIT_LEFT_OUT",
  /** Account credit tied this booking or member to one the run had already tried; re-run to try them together. */
  "CREDIT_DURING_THE_RUN",
] as const;
export type TrialRefusal = BackPostRefusal | (typeof TRIAL_REFUSALS)[number];

/** What a booking's money comes to. Every figure is agreed between the old ledger and the journal, or the booking is left out. */
export type TrialMoney = {
  chargeCents: number;
  receiptCents: number;
  cardRefundCents: number;
  handBackCents: number;
  /** What the member still owes, account credit counted: below 0, what the club holds beyond the charge and any refund owed. */
  leftOwingCents: number;
  /** Account credit spent on it, and given back or issued for it; absent where it has none. */
  credit?: { spentCents: number; givenBackCents: number };
};

export const TRIAL_NOTES = [
  "UNAPPLIED_REFUND",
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
export type TrialBookingFigures = { priceCents: number; payment: { cents: number; status: string } | null; receivedCents: number; refundedCents: number; creditSpentCents: number; creditGivenBackCents: number };

/** Two figures that should agree: `columnCents` is what the records say, or with `holder` the ledger holds, and `ledgerCents` what the trial found. */
export type TrialGap = BackPostDisagreement & { holder?: "ledger" };

export type TrialLeftOut = {
  kind: "LEFT_OUT";
  bookingId: string;
  reason: TrialRefusal;
  detail: string;
  /** Each amount that does not agree, with both figures. */
  gaps: TrialGap[];
  figures: TrialBookingFigures | null;
};

export type TrialBookingOutcome =
  /** Posts and passes every check. */
  | { kind: "READY"; bookingId: string; money: TrialMoney; notes: TrialNote[]; acknowledgementsGone: BookingLedgerAcknowledgement[] }
  /** The journal already holds all of it. */
  | { kind: "ALREADY_POSTED"; bookingId: string; money: TrialMoney; notes: TrialNote[]; acknowledgementsGone: BookingLedgerAcknowledgement[] }
  /**
   * Never confirmed, and nothing on record says it was sold (`-sale.ts`), so history has no charge of it to post. Any
   * money that moved on it all the same is said, a card payment taken after it was cancelled for one, and so is what a
   * bank transfer still to come was asked for: that one joins the journal when it is paid.
   */
  | { kind: "NOT_A_SALE"; bookingId: string; receivedCents: number; givenBackCents: number; awaitingCents: number; acknowledgementsGone: BookingLedgerAcknowledgement[] }
  | TrialLeftOut;

/** One line of the list: a booking, a paid group with every joiner it paid for, or a member's account credit. */
export type TrialOutcome = TrialBookingOutcome | TrialGroupOutcome | TrialCreditOutcome;

/** How long one transaction held the club-wide lock; `of` is the booking's id, the group settlement's or the member's. */
export type TrialLock = { of: string; heldMs: number };

export type MemberMoneyTrial = {
  outcomes: TrialOutcome[];
  /** Acknowledgements naming a booking a whole run did not find; empty on a `--booking` or `--limit` run. */
  acknowledgementsNotFound: BookingLedgerAcknowledgement[];
  /** The one part that differs between two runs over the same records. */
  locks: TrialLock[];
};

const FETCH_ON_LIVE = "On the LIVE site, fetch Stripe's records (pnpm run member-money:stripe-evidence --since), then take a new backup and run this on it";

/** What to do about each reason, and whether it is a person's to look at or only to run again. */
export const TRIAL_ADVICE: Record<TrialRefusal, { advice: string; runAgain?: true }> = {
  UNPRICED_NIGHT: { advice: "Correct the booking: a night on it has no price" },
  CONFIRMATION_DOES_NOT_RECONCILE: { advice: "Correct the booking" },
  PRICE_LINES_DISAGREE: { advice: "Correct the booking" },
  REBASE_MOVEMENT_UNREADABLE: { advice: "Correct the booking" },
  LIVE_LINE_NOT_ONE_NIGHT: { advice: "Correct the booking" },
  EDIT_NOT_DERIVABLE: { advice: "Correct the booking" },
  GROUP_SHARES_DO_NOT_RECONCILE: { advice: "Correct the group" },
  LEGACY_CAPTURE_UNPROVEN: { advice: `${FETCH_ON_LIVE}. Or compare the payment with Stripe` },
  LEGACY_REFUND_UNPROVEN: { advice: FETCH_ON_LIVE },
  LEGACY_REFUND_STARTS_WORK: { advice: "Waits on the open question on #3879" },
  ONE_CHARGE_NAMED_TWICE: { advice: "Compare the payment with Stripe" },
  CHARGE_ON_ANOTHER_PAYMENT: { advice: "Find which booking the charge paid for" },
  ACKNOWLEDGEMENT_STALE: { advice: "Look again, and sign off the new figure" },
  DATE_UNKNOWN: { advice: "It stays on this list, because nothing is dated by guess. Give the list to the club's owner, who will be asked for the day in a later part" },
  CENSUS_WOULD_NOT_PASS: { advice: "Correct it, or sign off the difference" },
  HAND_BACK_QUESTION: { advice: "Unless the line says to wait, an officer answers it on the LIVE site, under Stuck States or in Money to settle: was the transfer made? (owner decision D2). The live site asks about a refund request's note always, and about a payment's own note only with XERO_ENABLE_BANK_REFUND_VOID_WRITES=true (run the count first). Then take a new backup and run this on it" },
  JOURNAL_REFUSED: { advice: "Give it to a developer" },
  JOURNAL_WOULD_NOT_PASS: { advice: "Give it to a developer" },
  SALE_WITHOUT_CHARGE: { advice: "Give it to a developer: what it was sold for has to be settled before it can be posted" },
  LOCK_TIMEOUT: { advice: "Run it again: something else was changing the booking", runAgain: true },
  GROUP_JOINER_LEFT_OUT: { advice: "Put the joiner right, then run it again: half a group is never posted" },
  GROUP_PAID_AGAIN: { advice: "It stays on this list with both payments. Give the list to the club's owner" },
  GROUP_REFUND_NOT_RECORDED: { advice: "It stays on this list. Give the list to the club's owner" },
  PAID_DURING_THE_RUN: { advice: "Run it again: the organiser paid while this was running", runAgain: true },
  CREDIT_LEFT_OUT: { advice: "See the member's credit, listed below the bookings it was spent on. It clears when that credit does" },
  CREDIT_DURING_THE_RUN: { advice: "Run it again: account credit changed while this was running", runAgain: true },
  TOOK_TOO_LONG: { advice: "Run it again", runAgain: true },
  UNEXPECTED_ERROR: { advice: "Run it again; if it repeats, give it to a developer", runAgain: true },
};

/** One booking's agreed money: an ordinary booking's, or a group joiner's. */
type Posted = { money: TrialMoney; notes: readonly TrialNote[] };

/** What these bookings come to together. What members owe and what the club holds stay apart, so one member's debt is never hidden by another's overpayment. */
function postedTotals(outcomes: readonly Posted[]) {
  const sum = (centsOf: (outcome: Posted) => number) => outcomes.reduce((total, outcome) => total + centsOf(outcome), 0);
  const noted = (kind: TrialNote["kind"]) => sum(({ notes }) => notes.reduce((total, note) => total + (note.kind === kind ? note.cents : 0), 0));
  return {
    chargeCents: sum(({ money }) => money.chargeCents),
    receiptCents: sum(({ money }) => money.receiptCents),
    cardRefundCents: sum(({ money }) => money.cardRefundCents),
    handBackCents: sum(({ money }) => money.handBackCents),
    membersOweCents: sum(({ money }) => Math.max(0, money.leftOwingCents)),
    clubHoldsCents: sum(({ money }) => Math.max(0, -money.leftOwingCents)),
    refundsStillOwedCents: noted("REFUND_STILL_OWED"),
    creditSpentCents: sum(({ money }) => money.credit?.spentCents ?? 0),
    creditGivenBackCents: sum(({ money }) => money.credit?.givenBackCents ?? 0),
  };
}

export function trialTotals(outcomes: readonly TrialOutcome[]) {
  const of = <Kind extends TrialOutcome["kind"]>(kind: Kind) => outcomes.filter((outcome): outcome is Extract<TrialOutcome, { kind: Kind }> => outcome.kind === kind);
  const [ready, alreadyPosted, leftOut, notASale] = [of("READY"), of("ALREADY_POSTED"), of("LEFT_OUT"), of("NOT_A_SALE")];
  const [groupsReady, groupsAlreadyPosted, groupsLeftOut, groupsNothing] = [of("GROUP_READY"), of("GROUP_ALREADY_POSTED"), of("GROUP_LEFT_OUT"), of("GROUP_NOTHING_PAID_FOR")];
  const joinersOf = (groups: typeof groupsReady | typeof groupsAlreadyPosted) => groups.flatMap((group) => group.joiners);
  const figures = [...leftOut.map((each) => each.figures), ...groupsLeftOut.flatMap((each) => (each.figures?.length ? each.figures : [null]))];
  const ofLeftOut = (figure: "receivedCents" | "refundedCents" | "creditSpentCents" | "creditGivenBackCents") => figures.reduce((sum, each) => sum + (each?.[figure] ?? 0), 0);
  const reasons: Partial<Record<TrialRefusal, number>> = {};
  for (const outcome of [...leftOut, ...groupsLeftOut]) reasons[outcome.reason] = (reasons[outcome.reason] ?? 0) + 1;
  return {
    bookings: ready.length + alreadyPosted.length + leftOut.length + notASale.length,
    ready: ready.length,
    /** A ready group's joiners are in it, each as a booking. */
    readyMoney: postedTotals([...ready, ...joinersOf(groupsReady)]),
    alreadyPosted: alreadyPosted.length,
    alreadyPostedMoney: postedTotals([...alreadyPosted, ...joinersOf(groupsAlreadyPosted)]),
    notASale: notASale.length,
    notASaleMoney: { receivedCents: notASale.reduce((sum, each) => sum + each.receivedCents, 0), givenBackCents: notASale.reduce((sum, each) => sum + each.givenBackCents, 0),
      unbalanced: notASale.filter(keepsMoney).length },
    leftOut: leftOut.length,
    /** As their own records say; one whose transaction failed, or a group with no joiner left, has none read. */
    leftOutMoney: { receivedCents: ofLeftOut("receivedCents"), refundedCents: ofLeftOut("refundedCents"), creditSpentCents: ofLeftOut("creditSpentCents"), creditGivenBackCents: ofLeftOut("creditGivenBackCents"),
      unread: figures.filter((each) => each === null).length },
    reasons,
    groups: { ready: groupsReady.length, alreadyPosted: groupsAlreadyPosted.length, leftOut: groupsLeftOut.length, nothingPaidFor: groupsNothing.length,
      joinersLeftOut: groupsLeftOut.reduce((sum, group) => sum + (group.figures?.length ?? 0), 0),
      joiners: joinersOf(groupsReady).length + joinersOf(groupsAlreadyPosted).length },
  };
}

/** A booking that is no sale, and whose money in is not its money out: a person has to say whose the difference is. */
const keepsMoney = (outcome: TrialOutcome) => outcome.kind === "NOT_A_SALE" && outcome.receivedCents !== outcome.givenBackCents;

const gone = (outcome: TrialOutcome) => ("acknowledgementsGone" in outcome ? outcome.acknowledgementsGone : []);

/** Whether the command must end with status 2: anything left out, money in and out of a booking that is no sale that does not match, or a sign-off that matches nothing any more. */
export function trialNeedsAttention(trial: MemberMoneyTrial): boolean {
  return trial.acknowledgementsNotFound.length > 0
    || trial.outcomes.some((outcome) => outcome.kind === "LEFT_OUT" || outcome.kind === "GROUP_LEFT_OUT" || outcome.kind === "CREDIT_LEFT_OUT" || outcome.kind === "CREDIT_NOT_TRIED" || keepsMoney(outcome) || gone(outcome).length > 0);
}

type Money = (cents: number) => string;

const NOTE_WORDS: Record<TrialNote["kind"], (amount: string) => string> = {
  UNAPPLIED_REFUND: (amount) => `${amount} refund recorded, not matched to a debt`,
  STILL_OWED: (amount) => `The member still owes ${amount}`,
  REFUND_STILL_OWED: (amount) => `The club still owes a refund of ${amount}`,
  PAID_MORE: (amount) => `The club holds ${amount} more than the booking costs`,
  DAY_NOT_PROVED: (amount) => `${amount} received is dated when the app recorded it: nothing stored says which day it arrived`,
  BANK_ASSUMED: (amount) => `${amount} handed back is shown as paid from the bank: the app did not keep whether it was cash`,
};

const signOff = (entry: BookingLedgerAcknowledgement, money: Money) =>
  `    SIGN-OFF MATCHES NOTHING: ${acknowledgementName(entry)} ${money(entry.cents)}; remove it from the file`;

/** The account credit on a left-out booking, said only where there is any. */
const creditWords = ({ creditSpentCents, creditGivenBackCents }: Pick<TrialBookingFigures, "creditSpentCents" | "creditGivenBackCents">, money: Money) =>
  (creditSpentCents === 0 && creditGivenBackCents === 0 ? "" : `, ${money(creditSpentCents)} of account credit spent and ${money(creditGivenBackCents)} given back as credit`);

function moneyWords(sums: Omit<TrialMoney, "leftOwingCents">, money: Money): string {
  return [
    `charge ${money(sums.chargeCents)}`,
    `received ${money(sums.receiptCents)}`,
    `refunded to card ${money(sums.cardRefundCents)}`,
    `handed back ${money(sums.handBackCents)}`,
  ].join(", ");
}

/** The old back-post names its two figures "column" and "ledger"; here they are the first and the second. */
const plainIdentity = (identity: string) => identity.replace(/([(,] ?)(column|ledger) is /g, (_all, before: string, which: string) => `${before}the ${which === "column" ? "first" : "second"} figure is `);

const gapWords = (gap: TrialGap, money: Money) =>
  `${plainIdentity(gap.identity)}: ${gap.holder === "ledger" ? "the ledger holds" : "the records say"} ${money(gap.columnCents)}, the trial found ${money(gap.ledgerCents)}, ${money(Math.abs(gap.deltaCents))} apart`;
const heldWords = (sums: TrialMoney, money: Money) => `${moneyWords(sums, money)}, left owing ${money(sums.leftOwingCents)}`;
const creditLine = ({ credit }: TrialMoney, money: Money) => (credit ? [`account credit: ${money(credit.spentCents)} spent, ${money(credit.givenBackCents)} given back`] : []);
const noteWords = (note: TrialNote, money: Money) => NOTE_WORDS[note.kind](money(note.cents));

/** One booking's, group's or member's lines. A booking that is no sale and moved no money has nothing to say. */
export function formatTrialOutcome(outcome: TrialOutcome, money: Money): string[] {
  if (isGroupOutcome(outcome)) {
    return formatTrialGroup(outcome, { money, moneyIn: (sums) => [heldWords(sums, money), ...creditLine(sums, money)].join("; "), note: (note) => noteWords(note, money), gap: (gap) => gapWords(gap, money),
      advice: (reason) => TRIAL_ADVICE[reason].advice, signOff: (entry) => signOff(entry, money) });
  }
  if (isCreditOutcome(outcome)) return formatTrialCredit(outcome, money, (reason) => TRIAL_ADVICE[reason].advice);
  const goneLines = gone(outcome).map((entry) => signOff(entry, money));
  switch (outcome.kind) {
    case "NOT_A_SALE":
      return [
        ...(outcome.receivedCents === 0 && outcome.givenBackCents === 0 ? [] : [`NOT A SALE  ${outcome.bookingId}  ${money(outcome.receivedCents)} received and ${money(outcome.givenBackCents)} given back on a booking that was never confirmed, so there is no charge to post it against`,
          ...(keepsMoney(outcome) ? [`    what to do: Find whose the ${money(Math.abs(outcome.receivedCents - outcome.givenBackCents))} difference is, and settle it on the LIVE site`] : [])]),
        ...(outcome.awaitingCents === 0 ? [] : [`NOT PAID YET  ${outcome.bookingId}  ${money(outcome.awaitingCents)} asked for by bank transfer; it joins the journal when it is paid`]),
        ...(goneLines.length === 0 ? [] : [`NOT A SALE  ${outcome.bookingId}`, ...goneLines]),
      ];
    case "LEFT_OUT": {
      const { figures } = outcome;
      return [
        `LEFT OUT  ${outcome.bookingId}  ${outcome.reason}: ${outcome.detail}`,
        ...(figures ? [`    booking: price ${money(figures.priceCents)}, ${figures.payment ? `payment ${money(figures.payment.cents)} (${figures.payment.status})` : "no payment"}, refunded ${money(figures.refundedCents)}${creditWords(figures, money)}`] : []),
        ...outcome.gaps.map((gap) => `    ${gapWords(gap, money)}`),
        `    what to do: ${TRIAL_ADVICE[outcome.reason].advice}`,
      ];
    }
    default:
      return [
        `${outcome.kind === "READY" ? "READY" : "ALREADY POSTED"}  ${outcome.bookingId}  ${heldWords(outcome.money, money)}`,
        ...creditLine(outcome.money, money).map((line) => `    ${line}`),
        ...outcome.notes.map((note) => `    note: ${noteWords(note, money)}`),
        ...goneLines,
      ];
  }
}

function postedWords(sums: ReturnType<typeof postedTotals>, money: Money): string {
  return `${moneyWords(sums, money)}; members still owe ${money(sums.membersOweCents)}, the club still owes refunds of ${money(sums.refundsStillOwedCents)}, and holds ${money(sums.clubHoldsCents)} beyond what its bookings cost`
    + `; account credit: ${money(sums.creditSpentCents)} spent, ${money(sums.creditGivenBackCents)} given back`;
}

export function formatTrialSummary(trial: MemberMoneyTrial, money: Money): string {
  const totals = trialTotals(trial.outcomes);
  const reasons = Object.entries(totals.reasons).sort(([left], [right]) => (left < right ? -1 : 1));
  return [
    "Member-money trial run (#4521). NOTHING WAS SAVED: every booking, group and member's credit was posted, checked and rolled back.",
    `Bookings: ${totals.bookings}   ready: ${totals.ready}   already posted: ${totals.alreadyPosted}   not a sale: ${totals.notASale}   left out: ${totals.leftOut}`,
    `Paid groups: ${totals.groups.ready + totals.groups.alreadyPosted + totals.groups.leftOut + totals.groups.nothingPaidFor}   ready: ${totals.groups.ready}   already posted: ${totals.groups.alreadyPosted}   left out: ${totals.groups.leftOut}   paid for nobody: ${totals.groups.nothingPaidFor}   (not counted above: ${totals.groups.joiners} joiners judged with them, ${totals.groups.joinersLeftOut} left out with them)`,
    `Ready bookings and groups come to: ${postedWords(totals.readyMoney, money)}`,
    ...(totals.alreadyPosted + totals.groups.alreadyPosted === 0 ? [] : [`Already posted bookings and groups come to: ${postedWords(totals.alreadyPostedMoney, money)}`]),
    `Not a sale: bookings never confirmed, such as requests, waitlist places and ones cancelled unpaid. Only one with money on it is listed above. They received ${money(totals.notASaleMoney.receivedCents)} and gave back ${money(totals.notASaleMoney.givenBackCents)}; for a person, where the two differ: ${totals.notASaleMoney.unbalanced}`,
    ...formatTrialCreditSummary(trial.outcomes.filter((outcome) => isCreditOutcome(outcome)), money),
    `What is left out is in no figure above. Their own records say ${money(totals.leftOutMoney.receivedCents)} received and ${money(totals.leftOutMoney.refundedCents)} refunded${creditWords(totals.leftOutMoney, money)}${totals.leftOutMoney.unread === 0 ? "" : ` (${totals.leftOutMoney.unread} not read: its own run failed, or its group has no joiner left)`}`,
    ...reasons.map(([reason, count]) => `  left out, ${TRIAL_ADVICE[reason as TrialRefusal].runAgain ? "run again" : "for a person"}: ${reason} ${count}`),
    ...trial.acknowledgementsNotFound.map((entry) => `${signOff(entry, money).trim()} (no booking ${entry.bookingId})`),
  ].join("\n");
}

/** How long the club-wide lock was held, said apart from the list because it is the one part that changes run to run. */
export function formatTrialLocks(locks: readonly TrialLock[]): string {
  if (locks.length === 0) return "Club-wide lock: not taken.";
  const held = locks.map((lock) => lock.heldMs).sort((left, right) => left - right);
  const seconds = (ms: number) => `${(ms / 1000).toFixed(2)} s`;
  const longest = locks.reduce((most, lock) => (lock.heldMs > most.heldMs ? lock : most));
  return `Club-wide lock: held ${locks.length} time(s), ${seconds(held.reduce((sum, ms) => sum + ms, 0))} in all, ${seconds(held[Math.floor(held.length / 2)]!)} in the middle, ${seconds(longest.heldMs)} at most (${longest.of}).`;
}
