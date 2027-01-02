/**
 * THE OWNER'S LIST OF OLD SUBSCRIPTION BILLS AND JOINING FEES FROM THE MEMBER-MONEY
 * TRIAL RUN (#4521, Ledger M9 part 4): what each comes to in the journal, and each
 * one left out with its reason and what to do about it. Pure:
 * `member-money-back-post-subscriptions.ts` runs the trial; this says what it found.
 *
 * A family's bills for one season are one line, named by its bill ids, never by a
 * person's name. How long each held the club-wide lock differs run to run, so it
 * is kept apart (`locks`): without it, two runs over the same records are equal.
 */
import type { SubscriptionCensusNote } from "@/lib/member-money";
import { TRIAL_ADVICE, type TrialLock, type TrialRefusal } from "@/lib/member-money-back-post-report";

/** The reasons this part adds to the trial's own. */
export const MEMBERSHIP_REFUSALS = [
  /** Its invoice is in Xero and was not read, so what was paid on it is not held here. */
  "AMOUNT_NOT_HELD",
  /** Xero shows a credit note, overpayment or prepayment on its invoice that this app has no record of giving. */
  "CREDITED_IN_XERO",
  /** Xero gives no day for a payment on its invoice. */
  "PAYMENT_DAY_UNKNOWN",
  /** The joining fee's own records do not say what was charged. */
  "NO_STORED_AMOUNT",
  /** The invoice in Xero is for another amount than the bill, or the fee, on record here. */
  "INVOICE_AMOUNT_DIFFERS",
  /** Part of it was let off, or it was closed, and no record says on which day or for whom. */
  "LET_OFF_DAY_UNKNOWN",
  /** A family part marked paid by hand, and no record says on which day the rest settled, while money or a let-off came after the last mark. */
  "SETTLED_DAY_UNKNOWN",
  /** One invoice is linked to more than one member as their joining fee, and it was one member's. */
  "INVOICE_LINKED_TWICE",
  /** The joining fee's link to its invoice was turned off, and no fee on record names that invoice. */
  "LINK_TURNED_OFF",
  /** The invoice is linked to a member whose joining fee on record does not name it. */
  "NO_FEE_NAMES_IT",
  /** Billed only in Xero, or marked paid by hand with no bill: part 4b (ALP-1495) reads these. */
  "WAITS_FOR_4B",
  /** Its bills changed while the run waited for them. */
  "CHANGED_DURING_THE_RUN",
] as const;
type OwnRefusal = (typeof MEMBERSHIP_REFUSALS)[number];
/** The trial's own reasons a bill or a fee can meet. */
type SharedRefusal = Extract<TrialRefusal, "JOURNAL_REFUSED" | "JOURNAL_WOULD_NOT_PASS" | "LOCK_TIMEOUT" | "TOOK_TOO_LONG" | "UNEXPECTED_ERROR">;
export type MembershipRefusal = OwnRefusal | SharedRefusal;

const READ_ON_LIVE = "On the LIVE site, run pnpm run member-money:read-old-invoices, carry its file to the copy, and run this again with --read-xero <file>";

const OWN_ADVICE: Record<OwnRefusal, { advice: string; runAgain?: true }> = {
  AMOUNT_NOT_HELD: { advice: READ_ON_LIVE },
  CREDITED_IN_XERO: { advice: "It stays on this list. Give the list to the club's owner: an officer has to say what the credit in Xero was for" },
  PAYMENT_DAY_UNKNOWN: { advice: "Give it to a developer: the payment in Xero has no date" },
  NO_STORED_AMOUNT: { advice: "It stays on this list, because no fee is priced again. Give the list to the club's owner" },
  INVOICE_AMOUNT_DIFFERS: { advice: "It stays on this list with both amounts. Give the list to the club's owner" },
  LET_OFF_DAY_UNKNOWN: { advice: "It stays on this list, because nothing is dated by guess. Give the list to the club's owner" },
  SETTLED_DAY_UNKNOWN: { advice: "It stays on this list, because how much cash the mark stood for cannot be told. Give the list to the club's owner" },
  INVOICE_LINKED_TWICE: { advice: "It stays on this list for each member named. Give the list to the club's owner: an officer has to say whose fee it was" },
  LINK_TURNED_OFF: { advice: "It stays on this list. Give the list to the club's owner: an officer has to look at the invoice in Xero and say whose fee it was" },
  NO_FEE_NAMES_IT: { advice: "It stays on this list. Give the list to the club's owner: an officer has to look at the invoice in Xero and say whether it is the fee on record or an older one" },
  WAITS_FOR_4B: { advice: "Nothing to do yet: a later part reads these from Xero" },
  CHANGED_DURING_THE_RUN: { advice: "Run it again: something else was changing these bills", runAgain: true },
};
const isOwn = (reason: MembershipRefusal): reason is OwnRefusal => (MEMBERSHIP_REFUSALS as readonly string[]).includes(reason);
export const membershipAdvice = (reason: MembershipRefusal): { advice: string; runAgain?: true } => (isOwn(reason) ? OWN_ADVICE[reason] : TRIAL_ADVICE[reason]);

/** What bills or a fee come to in the journal. */
export type MembershipMoney = {
  billedCents: number;
  receivedCents: number;
  /** Let off, closed as already paid, replaced by a newer bill, or covered by another invoice. */
  takenOffCents: number;
  /** What is still owed: billed, less taken off, less what the money received paid. */
  owingCents: number;
  /** Received and paying nothing: more than was owed, or kept when a bill was closed as already paid. */
  heldCents: number;
};

/**
 * Something true of ready bills that a person may want to look at: the subscription
 * census's own notes; `NO_INVOICE_ON_RECORD`, a bill meant for Xero that names no
 * invoice, so what may have been paid on one is not known here; and `VOID_NOT_RECORDED`,
 * a bill or fee whose invoice Xero shows voided, which this database does not say.
 */
type MembershipNoteKind = SubscriptionCensusNote | LookInXero;
/** The notes that ask a person to look in Xero, because money on that invoice may not be counted, or what is owed may never be asked for. */
type LookInXero = "NO_INVOICE_ON_RECORD" | "VOID_NOT_RECORDED";
const LOOK_IN_XERO: readonly MembershipNoteKind[] = ["NO_INVOICE_ON_RECORD", "VOID_NOT_RECORDED"] satisfies LookInXero[];
export type MembershipNote = { kind: MembershipNoteKind; cents: number };

type Posted = { money: MembershipMoney; notes: MembershipNote[] };

export type SeasonOutcome =
  /** Posts and passes every check. */
  | ({ kind: "SEASON_READY"; seasonYear: number; chargeIds: string[] } & Posted)
  /** The journal already holds all of it. */
  | ({ kind: "SEASON_ALREADY_POSTED"; seasonYear: number; chargeIds: string[] } & Posted)
  /** `billedCents`: what its bills not yet in the journal were for, by their own rows. */
  | { kind: "SEASON_LEFT_OUT"; seasonYear: number | null; chargeIds: string[]; reason: MembershipRefusal; detail: string; billedCents: number }
  /** One member's season on Xero invoices, now or once, no bill in the app names, all of them in `xeroInvoiceIds`, or marked paid by hand with no bill. Counted, and left for part 4b. */
  | { kind: "SEASON_ROW_WAITS"; seasonYear: number | null; subscriptionId: string; why: "BILLED_ONLY_IN_XERO" | "MARKED_PAID_BY_HAND"; xeroInvoiceIds: string[] };

export type JoiningFeeOutcome =
  | ({ kind: "FEE_READY"; memberId: string; invoiceId: string } & Posted)
  /** `feeCents`: null where no record says what the fee was. */
  | { kind: "FEE_LEFT_OUT"; memberId: string; invoiceId: string; reason: MembershipRefusal; detail: string; feeCents: number | null };

export type MembershipOutcome = SeasonOutcome | JoiningFeeOutcome;

export type MembershipTrial = {
  outcomes: MembershipOutcome[];
  /** When the invoices in the `--read-xero` file were read, the oldest and the newest; null with no file, or one that holds none. */
  invoicesReadAt: { oldest: string; newest: string } | null;
  /** The one part that differs between two runs over the same records. */
  locks: TrialLock[];
};

const isLeftOut = (outcome: MembershipOutcome): outcome is Extract<MembershipOutcome, { kind: "SEASON_LEFT_OUT" | "FEE_LEFT_OUT" }> => outcome.kind === "SEASON_LEFT_OUT" || outcome.kind === "FEE_LEFT_OUT";

const toLookAt = (outcome: MembershipOutcome): boolean => "notes" in outcome && outcome.notes.some((note) => LOOK_IN_XERO.includes(note.kind));

/** Whether the command must end with status 2: anything left out, waiting for part 4b, or posted with something to look at in Xero. */
export const membershipNeedsAttention = (trial: MembershipTrial): boolean => trial.outcomes.some((outcome) => isLeftOut(outcome) || outcome.kind === "SEASON_ROW_WAITS" || toLookAt(outcome));

const sumMoney = (outcomes: readonly Posted[]): MembershipMoney => {
  const sum = (centsOf: (money: MembershipMoney) => number) => outcomes.reduce((total, outcome) => total + centsOf(outcome.money), 0);
  return { billedCents: sum((money) => money.billedCents), receivedCents: sum((money) => money.receivedCents), takenOffCents: sum((money) => money.takenOffCents),
    owingCents: sum((money) => money.owingCents), heldCents: sum((money) => money.heldCents) };
};

export function membershipTotals(outcomes: readonly MembershipOutcome[]) {
  const of = <Kind extends MembershipOutcome["kind"]>(kind: Kind) => outcomes.filter((outcome): outcome is Extract<MembershipOutcome, { kind: Kind }> => outcome.kind === kind);
  const [ready, alreadyPosted, leftOut, waits] = [of("SEASON_READY"), of("SEASON_ALREADY_POSTED"), of("SEASON_LEFT_OUT"), of("SEASON_ROW_WAITS")];
  const [feesReady, feesLeftOut] = [of("FEE_READY"), of("FEE_LEFT_OUT")];
  const reasons: Partial<Record<MembershipRefusal, number>> = {};
  // An invoice linked to two members is listed for both, and was billed once.
  const feesLeftOutByInvoice = new Map<string, number | null>();
  for (const { invoiceId, feeCents } of feesLeftOut) feesLeftOutByInvoice.set(invoiceId, feesLeftOutByInvoice.get(invoiceId) ?? feeCents);
  const leftOutFees = [...feesLeftOutByInvoice.values()];
  for (const outcome of [...leftOut, ...feesLeftOut]) reasons[outcome.reason] = (reasons[outcome.reason] ?? 0) + 1;
  return {
    seasons: { ready: ready.length, alreadyPosted: alreadyPosted.length, leftOut: leftOut.length, readyMoney: sumMoney(ready), alreadyPostedMoney: sumMoney(alreadyPosted),
      /** As their own rows say. */
      leftOutBilledCents: leftOut.reduce((sum, outcome) => sum + outcome.billedCents, 0) },
    waiting: { billedOnlyInXero: waits.filter((row) => row.why === "BILLED_ONLY_IN_XERO").length, markedPaidByHand: waits.filter((row) => row.why === "MARKED_PAID_BY_HAND").length },
    fees: { ready: feesReady.length, leftOut: feesLeftOut.length, readyMoney: sumMoney(feesReady), leftOutCents: leftOutFees.reduce<number>((sum, cents) => sum + (cents ?? 0), 0),
      /** Left out with no amount on record, so missing from `leftOutCents`. */
      leftOutUnknown: leftOutFees.filter((cents) => cents === null).length },
    /** Posted, with a note that asks for a look in Xero. */
    toLookAt: outcomes.filter(toLookAt).length,
    reasons,
  };
}

type Money = (cents: number) => string;

const NOTE_WORDS: Record<MembershipNoteKind, (amount: string) => string> = {
  CASH_HELD: (amount) => `The club holds ${amount} received on it that pays nothing`,
  PART_MARKED_FAMILY: (amount) => `${amount} is still owed by a family only some of whom are marked paid by hand`,
  NOBODY_LEFT_TO_PAY: (amount) => `${amount} is owed on a bill made in the app only, and everyone it covers has left`,
  VOIDED_DEBT_STANDS: (amount) => `${amount} is still owed on a bill voided in Xero that nobody has billed again and no other invoice is known to cover`,
  JOINING_FEE_WITHOUT_ROW: (amount) => `A joining fee of ${amount} is in the journal with no row of its own yet`,
  JOINING_FEE_INVOICE_UNNAMED: (amount) => `The member has an invoice linked that the joining fee of ${amount} does not name, so a payment on it may not be counted`,
  NO_INVOICE_ON_RECORD: (amount) => `A bill of ${amount} names no Xero invoice and was not made in the app only. If Xero holds one for it, what was paid on it is not counted`,
  VOID_NOT_RECORDED: (amount) => `Xero shows its invoice for ${amount} as voided, and this database has no record of that`,
  TWO_JOINING_FEES: (amount) => `A merge left the member with more than one joining fee; this one is ${amount}`,
};

const moneyWords = (sums: MembershipMoney, money: Money) =>
  `billed ${money(sums.billedCents)}, received ${money(sums.receivedCents)}, taken off ${money(sums.takenOffCents)}, left owing ${money(sums.owingCents)}${sums.heldCents === 0 ? "" : `, held ${money(sums.heldCents)}`}`;
const noteLines = (notes: readonly MembershipNote[], money: Money) => notes.map((note) => `    note: ${NOTE_WORDS[note.kind](money(note.cents))}`);
const billsOf = (chargeIds: readonly string[]) => (chargeIds.length === 1 ? `bill ${chargeIds[0]}` : `bills ${chargeIds.join(", ")}`);

const WAITS_WORDS = { BILLED_ONLY_IN_XERO: "on a Xero invoice that no bill in the app names", MARKED_PAID_BY_HAND: "marked paid by hand, with no bill and no Xero invoice" } as const;

/** One family's season, one waiting row or one joining fee, as the list says it. */
export function formatMembershipOutcome(outcome: MembershipOutcome, money: Money): string[] {
  switch (outcome.kind) {
    case "SEASON_READY":
    case "SEASON_ALREADY_POSTED":
      return [`SUBSCRIPTION ${outcome.kind === "SEASON_READY" ? "READY" : "ALREADY POSTED"}  ${outcome.seasonYear}  ${billsOf(outcome.chargeIds)}  ${moneyWords(outcome.money, money)}`, ...noteLines(outcome.notes, money)];
    case "SEASON_LEFT_OUT":
      return [
        `SUBSCRIPTION LEFT OUT  ${outcome.seasonYear ?? "season not read"}  ${billsOf(outcome.chargeIds)}  ${outcome.reason}: ${outcome.detail}`,
        `    its bills not yet in the journal are for ${money(outcome.billedCents)}`,
        `    what to do: ${membershipAdvice(outcome.reason).advice}`,
      ];
    case "SEASON_ROW_WAITS":
      return [`SUBSCRIPTION WAITS  ${outcome.seasonYear ?? "season not recorded"}  season row ${outcome.subscriptionId}  WAITS_FOR_4B: ${WAITS_WORDS[outcome.why]}${outcome.xeroInvoiceIds.length === 0 ? "" : `: ${outcome.xeroInvoiceIds.join(", ")}`}`];
    case "FEE_READY":
      return [`JOINING FEE READY  member ${outcome.memberId}  ${moneyWords(outcome.money, money)}`, ...noteLines(outcome.notes, money)];
    case "FEE_LEFT_OUT":
      return [
        `JOINING FEE LEFT OUT  member ${outcome.memberId}  ${outcome.reason}: ${outcome.detail}`,
        `    ${outcome.feeCents === null ? "no record says what the fee was" : `its own records say a fee of ${money(outcome.feeCents)}`}`,
        `    what to do: ${membershipAdvice(outcome.reason).advice}`,
      ];
  }
}

export function formatMembershipSummary(trial: MembershipTrial, money: Money): string {
  const totals = membershipTotals(trial.outcomes);
  const reasons = Object.entries(totals.reasons).sort(([left], [right]) => (left < right ? -1 : 1));
  const { seasons, fees, waiting } = totals;
  return [
    "Old subscription bills and joining fees (#4521, part 4). NOTHING WAS SAVED: each was posted, checked and rolled back.",
    trial.invoicesReadAt === null
      ? "No Xero invoices were given with --read-xero: a bill or fee with a Xero invoice is left out as paid in Xero, amount not held."
      : `Xero invoices are as the --read-xero file has them, read from ${trial.invoicesReadAt.oldest} to ${trial.invoicesReadAt.newest}. A payment made since is not in it.`,
    `Subscription bills, a family's for one season together: ready ${seasons.ready}   already posted ${seasons.alreadyPosted}   left out ${seasons.leftOut}`,
    `Ready subscription bills come to: ${moneyWords(seasons.readyMoney, money)}`,
    ...(seasons.alreadyPosted === 0 ? [] : [`Already posted subscription bills come to: ${moneyWords(seasons.alreadyPostedMoney, money)}`]),
    "A family's season counts all of its bills, even where the journal already holds one of them, so do not add these figures to the journal's own.",
    `Joining fees from before the ledger: ready ${fees.ready}   left out ${fees.leftOut}`,
    `Ready joining fees come to: ${moneyWords(fees.readyMoney, money)}`,
    `What is left out is in no figure above. Their own records say ${money(seasons.leftOutBilledCents)} of subscription bills and ${money(fees.leftOutCents)} of joining fees.${fees.leftOutUnknown === 0 ? "" : ` ${fees.leftOutUnknown} joining fee(s) left out have no amount on record, so they are missing from that.`}`,
    `Waiting for part 4b (WAITS_FOR_4B), and in no figure above: ${waiting.billedOnlyInXero} season row(s) on a Xero invoice no bill in the app names, ${waiting.markedPaidByHand} marked paid by hand with no bill.`,
    ...(totals.toLookAt === 0 ? [] : [`  for a person: ${totals.toLookAt} line(s) above have a note to look in Xero`]),
    ...reasons.map(([reason, count]) => `  left out, ${membershipAdvice(reason as MembershipRefusal).runAgain ? "run again" : "for a person"}: ${reason} ${count}`),
  ].join("\n");
}
