import "server-only";

/**
 * WHAT THE BACK-POST DOES ABOUT ROWS HISTORY NEVER WROTE, AND WHAT THE OWNER HAS
 * SIGNED OFF (#4521 PR 1, the gaps #3584 left; `INV-MONEY-037`).
 *
 * - `seedLegacyPaymentRows`: a pre-ledger payment's missing transaction rows,
 *   through the live seeding writer (owner decision Q1 on #3584, 26 Oct 2026).
 *   Seeding splits the payment's total between its charges, and that split can
 *   be wrong: a stored Stripe capture at another figure refuses the booking.
 *   Where seeding would clear the Net Collected warning about a collected extra
 *   (`summarizeAdditionalLedgerGap`), the captures must be there and match.
 * - `settleLegacyCardRefunds`: a card refund that is
 *   in the payment's refunded total and has no `PaymentRefund` row.
 * - `judgeBackPost`: post or refuse, with the census's own acknowledgement rule.
 *
 * A MISSING REFUND'S AMOUNT COMES FROM STRIPE'S STORED RECORDS, NEVER FROM THE
 * TOTAL. The total says only how much is unexplained (`legacySeedCents`); it
 * cannot say whether that was one refund or three. Each refund is recorded from
 * its own balance-transaction evidence (`StripeBalanceTransactionEvidence`),
 * under its own Stripe id, and only when together they come to the unexplained
 * total to the cent. Anything less refuses the booking, and so does a record
 * that would have the app ask for something new (`legacyRefundFollowOn`).
 *
 * Runs inside the back-post's per-booking transaction, under its locks, so a dry
 * run rolls all of it back.
 */
import type { Prisma } from "@prisma/client";

import { summarizeAdditionalLedgerGap } from "@/lib/additional-ledger-gap";
import type { BackPostDisagreement, BackPostLegacyRefund, BackPostRefusal, BackPostSeededRow, BackPostStaleAcknowledgement } from "@/lib/booking-ledger-back-post-report";
import { JOURNAL_IDENTITIES, type BookingLedgerEvaluation } from "@/lib/booking-ledger-projection-census";
import { legacySeedCents, unrecordedRefundedCents } from "@/lib/booking-ledger-projection-census-classes";
import { summarizeBookingLedgerCensus, type BookingLedgerAcknowledgement } from "@/lib/booking-ledger-projection-census-report";
import type { BookingLedgerCensusRow } from "@/lib/booking-ledger-projection-census-row";
import { compareOrdinal } from "@/lib/ordinal-order";
import { LEDGER_ROWS_OLDEST_FIRST } from "@/lib/payment-ledger-order";
import { IntentLedgerRowOnAnotherPaymentError, LegacyIntentNamedTwiceError } from "@/lib/payment-intent-ledger-row-write";
import { grossCapturedCents, isCapturedTransactionStatus, isRecordedRefundStatus, LEGACY_BACKFILL_REASONS } from "@/lib/payment-transaction-status";
import { ensurePaymentTransactionsBackfilled, loadPaymentWithTransactions, recordStripeRefundLedgerEntry } from "@/lib/payment-transactions";
import { findLateCaptureIntentsOnPayment } from "@/lib/refund-note-eligible-cash";
import { readRefundedTotalShortfallCents } from "@/lib/refunded-total-shortfall-audit";
import { STRIPE_TRANSACTION_TYPES } from "@/lib/stripe-balance-classification";
import { readRefundCreditNoteGap, type RefundCreditNoteGap } from "@/lib/xero-refund-credit-note-gap";

type Tx = Prisma.TransactionClient;

/** A booking refused for what its old payment lacks. A refusal may follow writes, so the caller rolls the booking back on one. */
type LegacyRefusal = {
  kind: "refused";
  reason: Extract<BackPostRefusal, "LEGACY_CAPTURE_UNPROVEN" | "LEGACY_REFUND_UNPROVEN" | "LEGACY_REFUND_STARTS_WORK" | "ONE_CHARGE_NAMED_TWICE" | "CHARGE_ON_ANOTHER_PAYMENT">;
  detail: string;
  /** Both figures of each amount the refusal is about. */
  figures: BackPostDisagreement[];
};

const figure = (identity: string, columnCents: number, ledgerCents: number): BackPostDisagreement => ({ identity, columnCents, ledgerCents, deltaCents: columnCents - ledgerCents });

// ---------------------------------------------------------------------------
// Missing transaction rows
// ---------------------------------------------------------------------------

/**
 * Seed the payment's missing rows and say which. The caller holds the Payment
 * row, but some live doors seed without it, so a row one of them commits between
 * these two reads is reported here too; the unique intent key still leaves one.
 */
export async function seedLegacyPaymentRows(tx: Tx, paymentId: string, currency: string): Promise<{ kind: "seeded"; rows: BackPostSeededRow[] } | LegacyRefusal> {
  const before = await loadPaymentWithTransactions(tx, paymentId);
  let after: Awaited<ReturnType<typeof ensurePaymentTransactionsBackfilled>>;
  try {
    after = await ensurePaymentTransactionsBackfilled(tx, paymentId);
  } catch (error) {
    // The live writer refuses these two before or after its insert, never by a failed statement, so the transaction can still be read.
    const refusal = refuseUnwritableCharge(error);
    if (refusal) return refusal;
    throw error;
  }
  const known = new Set(before?.transactions.map((row) => row.id));
  const seeded = (after?.transactions ?? []).filter((row) => !known.has(row.id));
  if (seeded.length > 0) {
    const evidence = await tx.stripeBalanceTransactionEvidence.findMany({
      where: { type: { in: [...STRIPE_TRANSACTION_TYPES.capture] }, paymentIntentId: { in: seeded.flatMap((row) => row.stripePaymentIntentId ?? []) } },
      select: { paymentIntentId: true, amountCents: true, currency: true },
    });
    const refusal = refuseUnprovenCharges({
      seeded, evidence, currency,
      clearsWarning: warnedExtraCents(after) < warnedExtraCents(before),
      totalCents: after!.amountCents,
      recordedCents: grossCapturedCents(after!.transactions),
    });
    if (refusal) return refusal;
  }
  return { kind: "seeded", rows: seeded.map(({ kind, amountCents, refundedAmountCents }) => ({ kind, amountCents, refundedAmountCents })) };
}

/** The live seeding writer's own two refusals, each under a reason of its own; null for any other error. */
function refuseUnwritableCharge(error: unknown): LegacyRefusal | null {
  if (error instanceof LegacyIntentNamedTwiceError) {
    return { kind: "refused", reason: "ONE_CHARGE_NAMED_TWICE", figures: [],
      detail: `the payment names Stripe charge ${error.paymentIntentId} as both its first charge and its extra, and one charge cannot be both: compare the payment with Stripe` };
  }
  if (error instanceof IntentLedgerRowOnAnotherPaymentError) {
    return { kind: "refused", reason: "CHARGE_ON_ANOTHER_PAYMENT", figures: [],
      detail: `Stripe charge ${error.paymentIntentId} is already recorded on payment ${error.rowPaymentId}: find which booking it paid for` };
  }
  return null;
}

/** What Net Collected warns may be missing from the payment's total: a collected extra no captured row records. */
const warnedExtraCents = (payment: Awaited<ReturnType<typeof loadPaymentWithTransactions>>) =>
  summarizeAdditionalLedgerGap([{ id: payment?.id ?? "", payment }]).additionalLedgerGapCents;

/** What to do about a figure Stripe's stored records do not prove. */
const stripeRecordsAdvice = (moreCouldHelp: boolean) =>
  moreCouldHelp
    ? "Fetch Stripe's records with `pnpm run member-money:stripe-evidence --since`, then re-run"
    : "Fetching more of Stripe's records will not settle it: an officer compares the payment with Stripe";

/**
 * Null where nothing Stripe holds contradicts the seeded charges. A charge with
 * a stored capture must have taken exactly its seeded figure, in the club's
 * currency (nothing, for one not captured). Where seeding would clear the
 * warning about a collected extra, each must have a stored capture, and the
 * payment's total must be what its captured rows come to. Pure.
 */
function refuseUnprovenCharges(input: {
  seeded: ReadonlyArray<{ kind: string; status: Parameters<typeof isCapturedTransactionStatus>[0]; amountCents: number; stripePaymentIntentId: string | null }>;
  evidence: ReadonlyArray<{ paymentIntentId: string | null; amountCents: number; currency: string }>;
  currency: string;
  clearsWarning: boolean;
  totalCents: number;
  recordedCents: number;
}): LegacyRefusal | null {
  const charges = input.seeded.map((row) => {
    const own = input.evidence.filter((entry) => entry.paymentIntentId === row.stripePaymentIntentId);
    const takenCents = own.filter((entry) => entry.currency.toLowerCase() === input.currency.toLowerCase()).reduce((sum, entry) => sum + entry.amountCents, 0);
    return { row, stored: own.length > 0, seededCents: isCapturedTransactionStatus(row.status) ? row.amountCents : 0, takenCents };
  });
  const unproven = charges.filter((charge) => (charge.stored || input.clearsWarning) && charge.seededCents !== charge.takenCents);
  const outsideTotal = input.clearsWarning && input.recordedCents !== input.totalCents;
  if (unproven.length === 0 && !outsideTotal) return null;
  return {
    kind: "refused",
    reason: "LEGACY_CAPTURE_UNPROVEN",
    // A charge has one record, so one already stored at another figure stays wrong however many more are fetched.
    detail: `Stripe's stored records and the payment's total do not bear out the charges its missing rows would record. ${stripeRecordsAdvice(!outsideTotal && !unproven.some((charge) => charge.stored))}`,
    figures: [
      ...unproven.map(({ row, seededCents, takenCents }) =>
        figure(`${row.kind} charge ${row.stripePaymentIntentId} (column is the row it would make, ledger is Stripe's record)`, seededCents, takenCents)),
      ...(outsideTotal ? [figure("Payment total (ledger is what its charges would come to)", input.totalCents, input.recordedCents)] : []),
    ],
  };
}

// ---------------------------------------------------------------------------
// Card refunds with no row
// ---------------------------------------------------------------------------

/** One seeded charge, and how much of its refunded total no refund row explains. */
type LegacyCharge = { paymentTransactionId: string; paymentIntentId: string; unexplainedCents: number };

/** One stored Stripe balance transaction of a refund, or of a refund that failed later. */
type LegacyRefundEvidence = Pick<
  Prisma.StripeBalanceTransactionEvidenceGetPayload<object>,
  "id" | "amountCents" | "currency" | "stripeRefundId" | "paymentIntentId" | "stripeCreatedAt"
>;

type RecordedRefund = { stripeRefundId: string; paymentTransactionId: string | null; amountCents: number; status: string };

type ProvenRefund = BackPostLegacyRefund & { charge: LegacyCharge; currency: string; stripeCreatedAt: Date };

type LegacyRefundPlan =
  | { kind: "record"; refunds: ProvenRefund[] }
  | { kind: "unproven"; detail: string; unexplainedCents: number; provenCents: number };

/**
 * The refunds to record for `unexplainedCents`, or why they cannot be proved.
 * Pure. Sum or nothing: every refund Stripe holds on the seeded charges must be
 * one this payment lacks, or one it already records exactly (whose cents the
 * unexplained figure has already left out).
 */
export function planLegacyCardRefunds(input: {
  unexplainedCents: number;
  charges: readonly LegacyCharge[];
  evidence: readonly LegacyRefundEvidence[];
  recorded: readonly RecordedRefund[];
  /** The club's currency, which every booking is priced and charged in. */
  currency: string;
}): LegacyRefundPlan {
  const { unexplainedCents } = input;
  const chargeByIntent = new Map(input.charges.map((charge) => [charge.paymentIntentId, charge]));
  const recordedById = new Map(input.recorded.map((refund) => [refund.stripeRefundId, refund]));
  const refunds: ProvenRefund[] = [];
  const problems: string[] = [];
  const seen = new Set<string>();

  for (const row of [...input.evidence].sort((a, b) => compareOrdinal(a.stripeRefundId ?? a.id, b.stripeRefundId ?? b.id))) {
    // Stripe takes a refund out of the balance, and puts one that failed later back.
    if (row.amountCents >= 0) {
      problems.push(`Stripe put a refund back (${row.id}): one of them failed`);
      continue;
    }
    const charge = row.paymentIntentId === null ? undefined : chargeByIntent.get(row.paymentIntentId);
    if (row.stripeRefundId === null || !charge) {
      problems.push(`${row.id} names no refund, or no charge of this payment`);
      continue;
    }
    if (seen.has(row.stripeRefundId)) {
      problems.push(`Stripe holds two records of refund ${row.stripeRefundId}`);
      continue;
    }
    seen.add(row.stripeRefundId);
    if (row.currency.toLowerCase() !== input.currency.toLowerCase()) {
      problems.push(`refund ${row.stripeRefundId} is in ${row.currency}, not ${input.currency}`);
      continue;
    }
    const amountCents = -row.amountCents;
    const recorded = recordedById.get(row.stripeRefundId);
    if (recorded) {
      const sameRefund = recorded.paymentTransactionId === charge.paymentTransactionId && recorded.amountCents === amountCents && isRecordedRefundStatus(recorded.status);
      if (!sameRefund) problems.push(`refund ${row.stripeRefundId} is already recorded differently`);
      continue;
    }
    refunds.push({ stripeRefundId: row.stripeRefundId, amountCents, charge, currency: row.currency, stripeCreatedAt: row.stripeCreatedAt });
  }

  const provenCents = refunds.reduce((sum, refund) => sum + refund.amountCents, 0);
  for (const charge of input.charges) {
    const onCharge = refunds.filter((refund) => refund.charge === charge).reduce((sum, refund) => sum + refund.amountCents, 0);
    if (onCharge > charge.unexplainedCents) problems.push(`the refunds on ${charge.paymentIntentId} are more than its refunded total leaves unexplained`);
  }
  // Stored records are only ever added to, so one already in the way stays in the way however many more are fetched.
  const moreCouldHelp = problems.length === 0;
  if (moreCouldHelp && provenCents === unexplainedCents) return { kind: "record", refunds };
  if (refunds.length === 0 && moreCouldHelp) problems.push("no stored Stripe record of a refund");
  else if (provenCents !== unexplainedCents) problems.push("the stored Stripe refunds do not come to it");
  return {
    kind: "unproven",
    unexplainedCents,
    provenCents,
    detail: `a card refund has no refund row: ${problems.join("; ")}. ${stripeRecordsAdvice(moreCouldHelp && provenCents < unexplainedCents)}`,
  };
}

/** Read what the plan needs for one booking's unexplained refund; null where nothing is unexplained. */
export async function readLegacyCardRefundPlan(tx: Tx, row: BookingLedgerCensusRow, currency: string): Promise<LegacyRefundPlan | null> {
  const unexplainedCents = legacySeedCents(row);
  if (unexplainedCents <= 0 || !row.payment) return null;
  const seeded = await tx.paymentTransaction.findMany({
    where: { paymentId: row.payment.id, reason: { in: [...LEGACY_BACKFILL_REASONS] }, stripePaymentIntentId: { not: null } },
    orderBy: [...LEDGER_ROWS_OLDEST_FIRST],
    select: { id: true, stripePaymentIntentId: true },
  });
  const charges = seeded.map((txn): LegacyCharge => ({
    paymentTransactionId: txn.id,
    paymentIntentId: txn.stripePaymentIntentId!,
    unexplainedCents: unrecordedRefundedCents(row, row.transactions.find((candidate) => candidate.id === txn.id)!),
  }));
  const evidenceWhere = { type: { in: [...STRIPE_TRANSACTION_TYPES.refund] } };
  const onCharges = await tx.stripeBalanceTransactionEvidence.findMany({
    where: { ...evidenceWhere, paymentIntentId: { in: charges.map((charge) => charge.paymentIntentId) } },
  });
  // Every other record of those refunds, whatever charge it names: a failure must never be missed.
  const refundIds = [...new Set(onCharges.flatMap((entry) => (entry.stripeRefundId === null ? [] : [entry.stripeRefundId])))];
  const elsewhere = await tx.stripeBalanceTransactionEvidence.findMany({
    where: { ...evidenceWhere, stripeRefundId: { in: refundIds }, id: { notIn: onCharges.map((entry) => entry.id) } },
  });
  const recorded = await tx.paymentRefund.findMany({
    where: { stripeRefundId: { in: refundIds } },
    select: { stripeRefundId: true, paymentTransactionId: true, amountCents: true, status: true },
  });
  return planLegacyCardRefunds({ unexplainedCents, charges, evidence: [...onCharges, ...elsewhere], recorded, currency });
}

/**
 * Write the proven refunds' rows. `recordStripeRefundLedgerEntry` alone, never
 * the recorder that also raises the refunded total: the total already counts
 * them. A late `charge.refunded` for one then finds its row and adds nothing.
 */
export async function recordLegacyCardRefunds(tx: Tx, paymentId: string, refunds: readonly ProvenRefund[]): Promise<BackPostLegacyRefund[]> {
  for (const refund of refunds) {
    const { created } = await recordStripeRefundLedgerEntry({
      paymentId,
      paymentTransactionId: refund.charge.paymentTransactionId,
      refund: {
        id: refund.stripeRefundId,
        amount: refund.amountCents,
        currency: refund.currency,
        status: "succeeded",
        created: Math.floor(refund.stripeCreatedAt.getTime() / 1000),
      },
      fallbackPaymentIntentId: refund.charge.paymentIntentId,
      store: tx,
    });
    if (!created) throw new Error(`Stripe refund ${refund.stripeRefundId} was recorded by another writer mid-run; re-run`);
  }
  return refunds.map(({ stripeRefundId, amountCents }) => ({ stripeRefundId, amountCents }));
}

type NoteAsk = Pick<RefundCreditNoteGap, "uncoveredCents" | "noneNeededCents">;
/** What a note is still owed for: raised by the nightly job, or (a voided note's share) asked of an officer who could have it raised. */
const askedCents = (gap: NoteAsk) => gap.uncoveredCents - gap.noneNeededCents;

/**
 * Would recording these refunds start work elsewhere? Pure. A payment's first
 * `PaymentRefund` row moves its cash evidence from the refunded total less the
 * booking's account credit to the rows alone
 * (`resolveStripeCashRefundEvidence`), so an old payment the nightly job asks
 * nothing for could be asked for a Xero refund note, paid from the Stripe
 * account. Refused without a Xero invoice too: one linked later is asked for the
 * same note (`queueNotesOfCancelledBooking`). Whether history should be is the owner's (#3879), never this run's.
 * Nor is a late capture's refund recorded here: it needs a record of its own
 * (#4149), which the nightly check would write, and email officers about.
 * Nor one that makes the refunded total read as short
 * (`deriveRefundedTotalShortfall`): a restored credit with no marker counts
 * beside the refund, a false shortage, and the card-refund writer's floor would
 * then cap the total after a later failure (`expectedRefundedFloorCents`).
 */
export function legacyRefundFollowOn(input: {
  before: NoteAsk;
  after: NoteAsk;
  lateCaptureIntents: readonly string[];
  shortBeforeCents: number;
  shortAfterCents: number;
}): string | null {
  const problems = [
    ...(askedCents(input.after) > askedCents(input.before) ? ["the app would then ask for a Xero refund note it does not ask for today, now or once the booking has a Xero invoice"] : []),
    ...(input.shortAfterCents > input.shortBeforeCents ? ["the refunded total would then read as short, because account credit the booking gave back counts beside the refund"] : []),
    ...(input.lateCaptureIntents.length > 0 ? [`${input.lateCaptureIntents.join(", ")} was captured after the booking was cancelled, which has its own record`] : []),
  ];
  return problems.length === 0 ? null : `Stripe's records prove the card refund, but recording it would start other work: ${problems.join("; ")}`;
}

/**
 * Record one booking's unexplained card refund from Stripe's stored records, or
 * say why not; null where nothing is unexplained.
 */
export async function settleLegacyCardRefunds(
  tx: Tx,
  row: BookingLedgerCensusRow,
  currency: string,
): Promise<{ kind: "recorded"; refunds: BackPostLegacyRefund[] } | LegacyRefusal | null> {
  const plan = await readLegacyCardRefundPlan(tx, row, currency);
  if (!plan || !row.payment) return null;
  if (plan.kind === "unproven") {
    return { kind: "refused", reason: "LEGACY_REFUND_UNPROVEN", detail: plan.detail, figures: [figure("Refunded total no row explains", plan.unexplainedCents, plan.provenCents)] };
  }
  const payment = { id: row.payment.id, bookingId: row.booking.id, refundedAmountCents: row.payment.refundedAmountCents };
  const before = await readRefundCreditNoteGap(payment, tx);
  const shortBeforeCents = await readRefundedTotalShortfallCents(tx, payment);
  const refunds = await recordLegacyCardRefunds(tx, payment.id, plan.refunds);
  const after = await readRefundCreditNoteGap(payment, tx);
  const shortAfterCents = await readRefundedTotalShortfallCents(tx, payment);
  const intents = [...new Set(plan.refunds.map((refund) => refund.charge.paymentIntentId))];
  const lateCaptureIntents = [...(await findLateCaptureIntentsOnPayment(payment.id, intents, tx))];
  const detail = legacyRefundFollowOn({ before, after, lateCaptureIntents, shortBeforeCents, shortAfterCents });
  if (detail) {
    const figures = [
      figure("Refund note asked for (column is with the refund recorded, ledger is today)", askedCents(after), askedCents(before)),
      figure("Refunded total short by (column is with the refund recorded, ledger is today)", shortAfterCents, shortBeforeCents),
    ];
    return { kind: "refused", reason: "LEGACY_REFUND_STARTS_WORK", detail, figures: figures.filter((entry) => entry.deltaCents > 0) };
  }
  return { kind: "recorded", refunds };
}

// ---------------------------------------------------------------------------
// The judgement
// ---------------------------------------------------------------------------

type BackPostJudgement =
  | { kind: "post"; used: BookingLedgerAcknowledgement[]; gone: BookingLedgerAcknowledgement[] }
  | { kind: "refuse"; reason: Extract<BackPostRefusal, "CENSUS_WOULD_NOT_PASS" | "ACKNOWLEDGEMENT_STALE">; detail: string; stale: BackPostStaleAcknowledgement[] };

/**
 * Post, or refuse with the reason. Matching is the census's own
 * (`summarizeBookingLedgerCensus`, `INV-SSOT`): booking, identity or class, and
 * cents. An exact entry lets its disagreement stand. An entry whose figure moved
 * refuses the booking; one whose finding is gone is returned for the run to
 * report. A coverage gap, an integrity finding and a journal disagreement are
 * never waived: no figure the owner signs makes a missing line right.
 */
export function judgeBackPost(evaluation: BookingLedgerEvaluation, acknowledgements: readonly BookingLedgerAcknowledgement[]): BackPostJudgement {
  const own = acknowledgements.filter((entry) => entry.bookingId === evaluation.bookingId);
  const { acknowledged, disagreements } = summarizeBookingLedgerCensus([evaluation], null, own);
  const journalDisagrees = evaluation.identities.some((identity) => identity.status === "DISAGREE" && JOURNAL_IDENTITIES.has(identity.identity));
  const found = [
    ...(disagreements.length > 0 || journalDisagrees ? ["a disagreement"] : []),
    ...(evaluation.coverage.length > 0 ? [`coverage ${evaluation.coverage.join(", ")}`] : []),
    ...(evaluation.integrity.length > 0 ? ["an integrity finding"] : []),
  ].join(", ");
  if (acknowledged.stale.length > 0) {
    return {
      kind: "refuse",
      reason: "ACKNOWLEDGEMENT_STALE",
      detail: `the figure moved since it was signed off${found ? `; the census would also report ${found}` : ""}`,
      stale: acknowledged.stale,
    };
  }
  if (found) return { kind: "refuse", reason: "CENSUS_WOULD_NOT_PASS", detail: `the census would report ${found}`, stale: [] };
  return { kind: "post", used: acknowledged.matched.map(({ matched: _matched, ...entry }) => entry), gone: acknowledged.unmatched };
}

/**
 * The booking's completed edit reviews with no re-price row that can be read,
 * for a refusal's detail. Most needed none; one that declined to re-price before
 * the night-price backfill is the owner's to decide (#4521 Q4), never re-priced here.
 */
export function completedReviewsWithoutRebase(row: BookingLedgerCensusRow): string[] {
  const rebased = new Set(row.modifications.flatMap((modification) => (modification.reviewRebase ? [modification.reviewRebase.taskId] : [])));
  return row.tasks.filter((task) => task.kind === "EDIT_FINANCIAL_REVIEW" && task.status === "COMPLETED" && !rebased.has(task.id)).map((task) => task.id);
}
