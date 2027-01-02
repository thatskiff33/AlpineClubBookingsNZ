/**
 * WHAT THE BOOKING-LEDGER BACK-POST REPORTS (#3583 PR 2): the outcome of each
 * booking, the run, the operator's report lines and the wrong-database fence.
 * Pure: `booking-ledger-back-post.ts` runs the back-post; this says what it found.
 */

import type { BookingLedgerAcknowledgement } from "@/lib/booking-ledger-projection-census-report";

/** Why a booking was not posted. Each is listed with its detail; none is ever guessed past. */
export const BACK_POST_REFUSALS = [
  /** A strand has a night with no stored price (an open review): nothing is evidence of its amount (`INV-MOD-028`). */
  "UNPRICED_NIGHT",
  /** The night rows and promotion do not come to the booking's final price, so the confirmation cannot be stated. */
  "CONFIRMATION_DOES_NOT_RECONCILE",
  /** An old edit's stored lines do not come to its own price difference. */
  "PRICE_LINES_DISAGREE",
  /** A closure's re-price row whose recorded movement cannot be read. */
  "REBASE_MOVEMENT_UNREADABLE",
  /** A live night line at a grain an edit cannot reverse, so no edit can be re-derived. */
  "LIVE_LINE_NOT_ONE_NIGHT",
  /** The edit planner refused (its reason follows): sum or nothing, as live. */
  "EDIT_NOT_DERIVABLE",
  /** A group settlement's paid children's payments do not add up to what it collected (#3854): no share is guessed. */
  "GROUP_SHARES_DO_NOT_RECONCILE",
  /** Stripe's stored records contradict the missing rows' charges, or do not show them where the rows would clear the warning about a collected extra (#4521). */
  "LEGACY_CAPTURE_UNPROVEN",
  /** A card refund has no refund row, and Stripe's stored records do not prove it to the cent (#4521). */
  "LEGACY_REFUND_UNPROVEN",
  /** Stripe's records prove it, but recording it would have the app ask for a new Xero refund note or a late-capture record, or the refunded total read as short (#4521). */
  "LEGACY_REFUND_STARTS_WORK",
  /** The payment names one Stripe charge as both its first charge and its extra, so its missing rows cannot be written (#4521). */
  "ONE_CHARGE_NAMED_TWICE",
  /** A Stripe charge the payment names is already recorded on another payment (#4521). */
  "CHARGE_ON_ANOTHER_PAYMENT",
  /** A figure the owner's acknowledgement file signed off has since moved (#4521). */
  "ACKNOWLEDGEMENT_STALE",
  /** Member-money trial only (#4521, M9): nothing stored says when part of the booking's money happened, so it is never dated by guess. */
  "DATE_UNKNOWN",
  /** What was posted would leave the census disagreeing, gapped or finding a line wrong. */
  "CENSUS_WOULD_NOT_PASS",
  /** Another writer held one of the booking's locks past `lock_timeout`; re-run to retry it. */
  "LOCK_TIMEOUT",
  /** Anything else that went wrong for this booking alone (its message follows); the run goes on. */
  "UNEXPECTED_ERROR",
] as const;
export type BackPostRefusal = (typeof BACK_POST_REFUSALS)[number];

/** One identity the census would still disagree on, with both figures. */
export type BackPostDisagreement = {
  identity: string;
  columnCents: number;
  ledgerCents: number;
  deltaCents: number;
};

/** A transaction row the live seeding writer made for a pre-ledger payment (#4521). */
export type BackPostSeededRow = { kind: string; amountCents: number; refundedAmountCents: number };

/** A card refund recorded from Stripe's own stored record of it (#4521). */
export type BackPostLegacyRefund = { stripeRefundId: string; amountCents: number };

/** An acknowledgement whose figure moved, with what the census now finds. */
export type BackPostStaleAcknowledgement = BookingLedgerAcknowledgement & { foundCents: number[] };

/** What a booking's transaction did beside its lines (#4521). A dry run rolls the rows back with the lines. */
export type BackPostExtras = {
  seededRows: BackPostSeededRow[];
  recordedRefunds: BackPostLegacyRefund[];
  /** Acknowledgements a finding of this booking matched to the cent. */
  acknowledged: BookingLedgerAcknowledgement[];
  /** Acknowledgements naming this booking that match no finding of it: the run fails until the owner removes each. */
  acknowledgementsGone: BookingLedgerAcknowledgement[];
};

export const NO_BACK_POST_EXTRAS: BackPostExtras = { seededRows: [], recordedRefunds: [], acknowledged: [], acknowledgementsGone: [] };

/** Why a booking was rolled back, with what the census would still say of it. */
type BackPostRefused = {
  bookingId: string;
  reason: BackPostRefusal;
  detail: string;
  disagreements: BackPostDisagreement[];
  coverage: string[];
  integrity: string[];
  staleAcknowledgements: BackPostStaleAcknowledgement[];
};

export type BookingBackPostOutcome =
  | (BackPostExtras & { bookingId: string; kind: "NOTHING_TO_POST"; classes: string[] })
  /** #4521: no line to fill, but a payment's missing rows seeded (an unpaid one's have no line to post). */
  | (BackPostExtras & { bookingId: string; kind: "PAYMENT_ROWS_ONLY"; classes: string[] })
  | (BackPostExtras & {
      bookingId: string;
      kind: "POSTED";
      lines: number;
      /** The ids of the lines this booking's transaction inserted (empty on a dry run, which commits none). */
      lineIds: string[];
      /** #4627: member-money journal batches it posted beside them (R01, R26, R04). */
      journalBatches: number;
      steps: string[];
      classes: string[];
    })
  /**
   * #4627: no legacy line to fill, but journal batches posted: a journal-era
   * booking's missing R01, or lines no batch had picked up. A dry run reports
   * it exactly as --apply commits it.
   */
  | (BackPostExtras & { bookingId: string; kind: "JOURNAL_ONLY"; journalBatches: number; steps: string[]; classes: string[] })
  | (BackPostRefused & { kind: "CANNOT_POST" });

export type BookingLedgerBackPostTotals = {
  bookings: number;
  posted: number;
  lines: number;
  /** #4627 */
  journalOnly: number;
  /** #4627: journal batches across POSTED and JOURNAL_ONLY. */
  journalBatches: number;
  /** #4521 */
  paymentRowsOnly: number;
  seededRows: number;
  recordedRefunds: number;
  acknowledged: number;
  nothingToPost: number;
  cannotPost: number;
};

/** The run's totals, from its outcomes. */
export function backPostTotals(outcomes: readonly BookingBackPostOutcome[]): BookingLedgerBackPostTotals {
  const count = (kind: BookingBackPostOutcome["kind"]) => outcomes.filter((outcome) => outcome.kind === kind).length;
  const extras = (key: keyof BackPostExtras) => outcomes.reduce((sum, outcome) => sum + (outcome.kind === "CANNOT_POST" ? 0 : outcome[key].length), 0);
  return {
    bookings: outcomes.length,
    posted: count("POSTED"),
    lines: outcomes.reduce((sum, outcome) => sum + (outcome.kind === "POSTED" ? outcome.lines : 0), 0),
    journalOnly: count("JOURNAL_ONLY"),
    journalBatches: outcomes.reduce((sum, outcome) => sum + ("journalBatches" in outcome ? outcome.journalBatches : 0), 0),
    paymentRowsOnly: count("PAYMENT_ROWS_ONLY"),
    seededRows: extras("seededRows"),
    recordedRefunds: extras("recordedRefunds"),
    acknowledged: extras("acknowledged"),
    nothingToPost: count("NOTHING_TO_POST"),
    cannotPost: count("CANNOT_POST"),
  };
}

export type BookingLedgerBackPostRun = {
  mode: "dry-run" | "apply";
  /** One id per run, and its window, so the lines a run posted can be found again (`lineIds` per booking). */
  runId: string;
  startedAt: string;
  finishedAt: string;
  outcomes: BookingBackPostOutcome[];
  /** #4521: acknowledgements naming a booking a whole-history run did not find; empty on a `--booking` or `--limit` run. */
  acknowledgementsNotFound: BookingLedgerAcknowledgement[];
  totals: BookingLedgerBackPostTotals;
};

/** Whether the run must end with status 2: a booking not posted, or an acknowledgement that matches nothing any more. */
export function backPostNeedsAttention(run: BookingLedgerBackPostRun): boolean {
  return (
    run.totals.cannotPost > 0 ||
    run.acknowledgementsNotFound.length > 0 ||
    run.outcomes.some((outcome) => outcome.kind !== "CANNOT_POST" && outcome.acknowledgementsGone.length > 0)
  );
}

/** What an acknowledgement signs off: its identity or its class (`INV-SSOT`). */
export const acknowledgementName = (entry: BookingLedgerAcknowledgement) => entry.identity ?? entry.class ?? "";

function extrasLines(outcome: BackPostExtras, money: (cents: number) => string): string[] {
  return [
    ...outcome.seededRows.map((row) => `    payment row seeded: ${row.kind} ${money(row.amountCents)}, refunded ${money(row.refundedAmountCents)}`),
    ...outcome.recordedRefunds.map((refund) => `    card refund recorded from Stripe's record: ${refund.stripeRefundId} ${money(refund.amountCents)}`),
    ...outcome.acknowledged.map((entry) => `    acknowledged: ${acknowledgementName(entry)} ${money(entry.cents)}  ${entry.reference}`),
    ...outcome.acknowledgementsGone.map((entry) => `    ACKNOWLEDGEMENT MATCHES NOTHING: ${acknowledgementName(entry)} ${money(entry.cents)}; remove it from the file`),
  ];
}

/** One booking's report line(s); nothing for a booking with nothing to post or say. */
export function formatBookingLedgerBackPostOutcome(
  outcome: BookingBackPostOutcome,
  mode: BookingLedgerBackPostRun["mode"],
  money: (cents: number) => string,
): string[] {
  const verb = mode === "apply" ? "POSTED" : "WOULD POST";
  const classes = (names: string[]) => (names.length > 0 ? `  [census classes: ${names.join(", ")}]` : "");
  const journal = (batches: number) => (batches > 0 ? `, ${batches} journal batch(es)` : "");
  if (outcome.kind === "POSTED") {
    return [
      `${verb}  ${outcome.bookingId}  ${outcome.lines} line(s)${journal(outcome.journalBatches)}: ${outcome.steps.join("; ") || "settlement and credit lines"}${classes(outcome.classes)}`,
      ...extrasLines(outcome, money),
    ];
  }
  if (outcome.kind === "JOURNAL_ONLY") {
    return [`${verb}  ${outcome.bookingId}  journal only, ${outcome.journalBatches} batch(es): no legacy line to fill${classes(outcome.classes)}`, ...extrasLines(outcome, money)];
  }
  if (outcome.kind === "PAYMENT_ROWS_ONLY") {
    return [`${verb}  ${outcome.bookingId}  payment row(s) only: no line to fill${classes(outcome.classes)}`, ...extrasLines(outcome, money)];
  }
  if (outcome.kind === "CANNOT_POST") {
    return [
      `CANNOT POST  ${outcome.bookingId}  ${outcome.reason}: ${outcome.detail}`,
      ...outcome.disagreements.map((row) => `    ${row.identity}: column ${money(row.columnCents)}, ledger ${money(row.ledgerCents)}, delta ${money(row.deltaCents)}`),
      ...outcome.coverage.map((kind) => `    coverage: ${kind}`),
      ...outcome.integrity.map((finding) => `    integrity: ${finding}`),
      ...outcome.staleAcknowledgements.map(
        (entry) => `    stale acknowledgement: ${acknowledgementName(entry)} signed off at ${money(entry.cents)}, now ${entry.foundCents.map(money).join(" / ")}`,
      ),
    ];
  }
  const said = extrasLines(outcome, money);
  return said.length > 0 ? [`NOTHING TO POST  ${outcome.bookingId}`, ...said] : [];
}

/** The run's summary, with each acknowledgement naming a booking it did not find. */
export function formatBookingLedgerBackPostSummary(run: BookingLedgerBackPostRun, money: (cents: number) => string): string {
  const verb = run.mode === "apply" ? "posted" : "would post";
  return [
    `Booking ledger back-post (#3583) — ${run.mode === "apply" ? "APPLIED" : "DRY RUN, nothing was committed"}. Run ${run.runId}, ${run.startedAt} to ${run.finishedAt}.`,
    `Bookings: ${run.totals.bookings}   ${verb}: ${run.totals.posted} (${run.totals.lines} line(s))   journal only: ${run.totals.journalOnly}   journal batches: ${run.totals.journalBatches}   nothing to post: ${run.totals.nothingToPost}   cannot post: ${run.totals.cannotPost}`,
    `Payment rows seeded: ${run.totals.seededRows}   on bookings with nothing else to post: ${run.totals.paymentRowsOnly}   card refunds recorded: ${run.totals.recordedRefunds}   acknowledgements used: ${run.totals.acknowledged}`,
    ...run.acknowledgementsNotFound.map(
      (entry) => `ACKNOWLEDGEMENT MATCHES NOTHING: no booking ${entry.bookingId} (${acknowledgementName(entry)} ${money(entry.cents)}); remove it from the file`,
    ),
  ].join("\n");
}

/** The whole report: every booking posted and every one that could not be, then the summary. */
export function formatBookingLedgerBackPostReport(run: BookingLedgerBackPostRun, money: (cents: number) => string): string {
  return [...run.outcomes.flatMap((outcome) => formatBookingLedgerBackPostOutcome(outcome, run.mode, money)), "", formatBookingLedgerBackPostSummary(run, money)].join("\n");
}

/** Where a database URL connects, as the driver reads it: a `host` or `port` in its query wins. Never its user or password. */
function databaseTargetOf(databaseUrl: string): { host: string; port: string; database: string } {
  let parsed: URL;
  try {
    parsed = new URL(databaseUrl.trim());
  } catch {
    throw new Error("DATABASE_URL is not a database URL.");
  }
  const fromQuery = (name: string) => parsed.searchParams.getAll(name).at(-1);
  return { host: (fromQuery("host") || parsed.hostname).toLowerCase(), port: fromQuery("port") || parsed.port, database: decodeURIComponent(parsed.pathname.replace(/^\//, "")) };
}

/** `<host>:<port>/<database>`: what two URLs have in common when they are one database, whoever signs in. */
export function databaseAddressOf(databaseUrl: string): string {
  const { host, port, database } = databaseTargetOf(databaseUrl);
  return `${host}:${port || "5432"}/${database}`;
}

/**
 * The wrong-database fence for `--apply` (#3583's review, L2): the operator
 * names the database they mean, and the run refuses unless `DATABASE_URL`
 * names the same one. Returns what to print, or throws.
 */
export function describeBackPostTarget(databaseUrl: string, options: { apply: boolean; confirmDatabase: string | null }): string {
  const { host, port, database } = databaseTargetOf(databaseUrl);
  const target = `Target: host ${host}${port ? `:${port}` : ""}, database ${database}`;
  if (options.apply && options.confirmDatabase !== database) {
    throw new Error(
      options.confirmDatabase === null
        ? `${target}. --apply needs --confirm-database ${database} to say this is the database you mean.`
        : `${target}. --confirm-database ${options.confirmDatabase} does not name it; nothing was posted.`,
    );
  }
  return target;
}
