/**
 * The Stripe clearing report (#5069, Ledger M8 PR 1b):
 * `pnpm run member-money:stripe-clearing --from <date> --to <date>`.
 *
 * Read-only, and it repairs nothing. For a range of club days it sets the
 * journal's Stripe clearing account beside what Stripe's own balance did, by
 * currency:
 *
 * - the journal: opening clearing, member captures (R06), refunds (R12), other
 *   clearing legs, closing clearing;
 * - each payout created in the range: what it carried (captures, refunds, fees,
 *   other) and the payout itself, or why it cannot be attributed (a manual
 *   payout, one Stripe has not finished reconciling, or one it will not list),
 *   never a guess;
 * - every balance transaction not in the journal, by category: a member item
 *   not yet journalled, a payment the app did not create (with its fee), a
 *   dispute (#4911), an adjustment, a payout, a payout that cannot be
 *   attributed, a payout returned, other; and the fee Stripe kept on each
 *   journalled item, which M8 PR 2's R16 is to post;
 * - journal clearing legs in the range that no transaction in the range names;
 * - the proof: journal clearing legs matched to the range's transactions by
 *   Stripe id, plus the listed items, equals the sum of Stripe's `net` for the
 *   range. A difference names the matches that disagree, and the command exits 2.
 *
 * Each payout's composition is read from Stripe live FIRST, then everything else
 * in one READ ONLY RepeatableRead snapshot, so no Stripe call sits in a
 * transaction and every database figure is from one instant.
 */
import { Prisma, type PrismaClient, type StripePayoutStatus } from "@prisma/client";
import { calendarDateOfDateOnlyInstant, requireInstant } from "@/lib/club-time";
import { readStripeClearingLegs, type StripeClearingLeg } from "@/lib/member-money";
import { prisma } from "@/lib/prisma";
import {
  classifyStripeBalanceTransaction,
  type StripeBalanceClass,
  type StripeBalanceClassificationContext,
  type StripeBalanceFacts,
} from "@/lib/stripe-balance-classification";
import { balanceTransactionEvidence } from "@/lib/stripe-balance-evidence";
import { isStripeReadable, listPayoutBalanceTransactions, retrievePayout } from "@/lib/stripe-balance-read";

/** A balance transaction as the report reads it: the stored row's facts and money. */
export type ClearingTransaction = StripeBalanceFacts & {
  id: string; amountCents: number; feeCents: number; netCents: number; currency: string; payoutId: string | null; stripeCreatedAt: Date;
};

/** What Stripe says a payout carried, read live before the snapshot. */
export type PayoutComposition = { listable: true; transactions: ClearingTransaction[] } | { listable: false; reason: string };

export type ClearingPayout = {
  id: string; amountCents: number; currency: string; status: StripePayoutStatus; automatic: boolean; arrivalDate: Date | null; stripeCreatedAt: Date;
  composition: PayoutComposition;
};

export const CLEARING_REPORT_CATEGORIES = [
  "FEE_ON_JOURNALLED_ITEM",
  "MEMBER_ITEM_NOT_JOURNALLED",
  "UNRECOGNISED_PAYMENT",
  "DISPUTE",
  "ADJUSTMENT",
  "PAYOUT",
  "PAYOUT_UNATTRIBUTABLE",
  "PAYOUT_FAILURE",
  "OTHER",
] as const;
export type ClearingReportCategory = (typeof CLEARING_REPORT_CATEGORIES)[number];

export type ClearingListedItem = {
  transactionId: string; category: ClearingReportCategory; class: StripeBalanceClass; type: string;
  amountCents: number; feeCents: number; listedCents: number; stripeCreatedAt: string;
  paymentIntentId: string | null; stripeRefundId: string | null; payoutId: string | null; reason?: string;
};

export interface StripeClearingReportInput {
  from: Date;
  to: Date;
  /** Every stored transaction created in `[from, to)`. */
  transactions: readonly ClearingTransaction[];
  coverage: { earliest: Date | null; newest: Date | null };
  /** Every Stripe clearing leg the journal holds, of any date. */
  legs: readonly StripeClearingLeg[];
  context: StripeBalanceClassificationContext;
  payouts: readonly ClearingPayout[];
}

const CATEGORY_OF: Record<StripeBalanceClass, ClearingReportCategory | null> = {
  MEMBER_CAPTURE_JOURNALLED: null,
  MEMBER_REFUND_JOURNALLED: null,
  MEMBER_CAPTURE_NOT_JOURNALLED: "MEMBER_ITEM_NOT_JOURNALLED",
  MEMBER_REFUND_NOT_JOURNALLED: "MEMBER_ITEM_NOT_JOURNALLED",
  UNRECOGNISED_PAYMENT: "UNRECOGNISED_PAYMENT",
  DISPUTE: "DISPUTE",
  ADJUSTMENT: "ADJUSTMENT",
  PAYOUT: "PAYOUT",
  PAYOUT_FAILURE: "PAYOUT_FAILURE",
  OTHER: "OTHER",
};

const signed = (leg: Pick<StripeClearingLeg, "side" | "amountCents">) => (leg.side === "DEBIT" ? leg.amountCents : -leg.amountCents);
const sum = (values: Iterable<number>) => [...values].reduce((total, value) => total + value, 0);
/** One currency, however a side writes it: Stripe sends `nzd`, the journal stores `NZD`. */
const currencyKey = (currency: string) => currency.toUpperCase();
const matchKey = (eventKey: string, reversal: boolean) => `${reversal ? "reversal-of" : "event"}|${eventKey}`;

function payoutSummary(payout: ClearingPayout, context: StripeBalanceClassificationContext) {
  const head = { id: payout.id, status: payout.status, automatic: payout.automatic, amountCents: payout.amountCents,
    // A `@db.Date` column: its UTC midnight encodes Stripe's bank date (INV-DATE-010).
    arrivalDate: payout.arrivalDate ? calendarDateOfDateOnlyInstant(requireInstant(payout.arrivalDate)) : null, stripeCreatedAt: payout.stripeCreatedAt.toISOString() };
  if (!payout.composition.listable) return { ...head, attributable: false as const, reason: payout.composition.reason };
  let capturesCents = 0, refundsCents = 0, otherCents = 0, payoutCents = 0;
  const carried = payout.composition.transactions;
  for (const txn of carried) {
    if (txn.type === "payout" && txn.payoutId === payout.id) { payoutCents += txn.netCents; continue; }
    const cls = classifyStripeBalanceTransaction(txn, context).class;
    if (cls.startsWith("MEMBER_CAPTURE")) capturesCents += txn.amountCents;
    else if (cls.startsWith("MEMBER_REFUND")) refundsCents += txn.amountCents;
    else otherCents += txn.amountCents;
  }
  const feesCents = -sum(carried.filter((txn) => !(txn.type === "payout" && txn.payoutId === payout.id)).map((txn) => txn.feeCents));
  return {
    ...head, attributable: true as const, transactions: carried.length, capturesCents, refundsCents, feesCents, otherCents, payoutCents,
    /** Zero when the payout carried exactly what Stripe swept into it. */
    leftInClearingCents: capturesCents + refundsCents + feesCents + otherCents + payoutCents,
  };
}

/** The report, built from what was read. Pure. */
export function buildStripeClearingReport(input: StripeClearingReportInput) {
  const { from, to, context } = input;
  const inRange = (at: Date) => at >= from && at < to;
  const payoutsById = new Map(input.payouts.map((payout) => [payout.id, payout]));
  const currencies = [...new Set([...input.transactions.map((t) => currencyKey(t.currency)), ...input.legs.map((l) => currencyKey(l.currency))])].sort();

  const byCurrency = currencies.map((currency) => {
    const legs = input.legs.filter((leg) => currencyKey(leg.currency) === currency);
    const transactions = input.transactions.filter((txn) => currencyKey(txn.currency) === currency);
    const ranged = legs.filter((leg) => inRange(leg.effectiveAt));
    const journal = {
      openingCents: sum(legs.filter((leg) => leg.effectiveAt < from).map(signed)),
      capturesCents: sum(ranged.filter((leg) => leg.kind === "CAPTURE").map(signed)),
      refundsCents: sum(ranged.filter((leg) => leg.kind === "REFUND").map(signed)),
      otherCents: sum(ranged.filter((leg) => leg.kind === "OTHER").map(signed)),
      closingCents: sum(legs.filter((leg) => leg.effectiveAt < to).map(signed)),
    };

    const listed: ClearingListedItem[] = [];
    const matches = new Map<string, { eventKey: string; reversal: boolean; stripeCents: number; transactionIds: string[] }>();
    for (const txn of transactions) {
      const { class: cls, journal: match } = classifyStripeBalanceTransaction(txn, context);
      const item = (category: ClearingReportCategory, listedCents: number, reason?: string): ClearingListedItem => ({
        transactionId: txn.id, category, class: cls, type: txn.type, amountCents: txn.amountCents, feeCents: txn.feeCents, listedCents,
        stripeCreatedAt: txn.stripeCreatedAt.toISOString(), paymentIntentId: txn.paymentIntentId ?? null, stripeRefundId: txn.stripeRefundId ?? null,
        payoutId: txn.payoutId, ...(reason ? { reason } : {}),
      });
      if (match) {
        const key = matchKey(match.eventKey, match.reversal);
        const entry = matches.get(key) ?? { ...match, stripeCents: 0, transactionIds: [] };
        entry.stripeCents += txn.amountCents;
        entry.transactionIds.push(txn.id);
        matches.set(key, entry);
        if (txn.feeCents !== 0) listed.push(item("FEE_ON_JOURNALLED_ITEM", -txn.feeCents));
        continue;
      }
      const composition = cls === "PAYOUT" ? payoutsById.get(txn.payoutId ?? "")?.composition : undefined;
      if (cls === "PAYOUT" && !composition?.listable) {
        listed.push(item("PAYOUT_UNATTRIBUTABLE", txn.netCents, composition?.reason ?? "The payout's head is not stored, so its composition was not read for this report."));
      } else {
        listed.push(item(CATEGORY_OF[cls]!, txn.netCents));
      }
    }

    // Each match's journal side: the event's own clearing legs, or those of the journal that reversed it, of any date.
    const matchedLegs = new Set<StripeClearingLeg>();
    const disagreements: Array<{ eventKey: string; reversal: boolean; transactionIds: string[]; stripeCents: number; journalCents: number }> = [];
    let journalMatchedCents = 0;
    for (const match of matches.values()) {
      const own = legs.filter((leg) => (match.reversal ? leg.reversesEventKey === match.eventKey : leg.eventKey === match.eventKey && !leg.reversesEventKey));
      for (const leg of own) matchedLegs.add(leg);
      const journalCents = sum(own.map(signed));
      journalMatchedCents += journalCents;
      if (journalCents !== match.stripeCents) disagreements.push({ eventKey: match.eventKey, reversal: match.reversal, transactionIds: match.transactionIds, stripeCents: match.stripeCents, journalCents });
    }
    const stripeMovementCents = sum(transactions.map((txn) => txn.netCents));
    const listedCents = sum(listed.map((item) => item.listedCents));

    const categories = Object.fromEntries(CLEARING_REPORT_CATEGORIES.map((category) => {
      const items = listed.filter((item) => item.category === category);
      return [category, { count: items.length, amountCents: sum(items.map((i) => i.amountCents)), feeCents: sum(items.map((i) => i.feeCents)), listedCents: sum(items.map((i) => i.listedCents)) }];
    })) as Record<ClearingReportCategory, { count: number; amountCents: number; feeCents: number; listedCents: number }>;

    return {
      currency,
      journal,
      stripe: { transactions: transactions.length, grossCents: sum(transactions.map((t) => t.amountCents)), feesCents: -sum(transactions.map((t) => t.feeCents)), movementCents: stripeMovementCents },
      categories,
      listed,
      journalOnlyLegs: ranged.filter((leg) => !matchedLegs.has(leg)).map((leg) => ({ eventKey: leg.eventKey, effectiveAt: leg.effectiveAt.toISOString(), signedCents: signed(leg) })),
      proof: { journalMatchedCents, listedCents, stripeMovementCents, differenceCents: stripeMovementCents - journalMatchedCents - listedCents, disagreements },
    };
  });

  const warnings: string[] = [];
  const { earliest, newest } = input.coverage;
  if (!earliest || !newest) warnings.push("No Stripe balance evidence is stored yet: the sweep has not run, or Stripe is not configured.");
  else {
    if (from < earliest) warnings.push(`Stored evidence starts at ${earliest.toISOString()}, after the range starts; run member-money:stripe-evidence --since for earlier days.`);
    if (newest < from) warnings.push(`The newest stored transaction is from ${newest.toISOString()}, before the range starts: the sweep has not stored anything for it yet.`);
  }

  return {
    from: from.toISOString(),
    to: to.toISOString(),
    coverage: { earliest: earliest?.toISOString() ?? null, newest: newest?.toISOString() ?? null },
    warnings,
    payouts: input.payouts.map((payout) => ({ currency: payout.currency, ...payoutSummary(payout, context) })),
    currencies: byCurrency,
    balanced: byCurrency.every((entry) => entry.proof.differenceCents === 0 && entry.proof.disagreements.length === 0),
  };
}

export type StripeClearingReport = ReturnType<typeof buildStripeClearingReport>;

const TRANSACTION_SELECT = {
  id: true, type: true, reportingCategory: true, sourceId: true, paymentIntentId: true, stripeRefundId: true, payoutId: true,
  amountCents: true, feeCents: true, netCents: true, currency: true, stripeCreatedAt: true,
} as const;

/** One payout's composition, read live from Stripe. */
async function readComposition(payoutId: string): Promise<PayoutComposition> {
  const payout = await retrievePayout(payoutId);
  if (!payout.automatic) return { listable: false, reason: "A manual payout: Stripe does not say which balance transactions it carried." };
  if (payout.reconciliation_status !== "completed") return { listable: false, reason: `Stripe has not finished reconciling this payout (${payout.reconciliation_status}).` };
  const carried = await listPayoutBalanceTransactions(payoutId);
  if (!carried.listable) return carried;
  const transactions: ClearingTransaction[] = [];
  for (const txn of carried.transactions) {
    const mapped = balanceTransactionEvidence(txn);
    if (!mapped.ok) return { listable: false, reason: `Stripe listed transaction ${mapped.id}, which does not add up: ${mapped.problem}.` };
    transactions.push({ ...mapped.value, sourceId: mapped.value.sourceId ?? null, paymentIntentId: mapped.value.paymentIntentId ?? null,
      stripeRefundId: mapped.value.stripeRefundId ?? null, payoutId: mapped.value.payoutId ?? null, stripeCreatedAt: new Date(mapped.value.stripeCreatedAt) });
  }
  return { listable: true, transactions };
}

/**
 * Reads the report: payout compositions from Stripe first (each a failure of its own, reported, never fatal), then
 * one READ ONLY RepeatableRead snapshot of the evidence, the payout heads, the classification ids and the journal.
 */
export async function readStripeClearingReport(
  { from, to }: { from: Date; to: Date },
  db: PrismaClient = prisma,
): Promise<StripeClearingReport> {
  const [payoutRows, headRows] = await Promise.all([
    db.stripeBalanceTransactionEvidence.findMany({ where: { type: "payout", stripeCreatedAt: { gte: from, lt: to }, payoutId: { not: null } }, select: { payoutId: true } }),
    db.stripePayout.findMany({ where: { stripeCreatedAt: { gte: from, lt: to } }, select: { id: true } }),
  ]);
  const payoutIds = [...new Set([...payoutRows.map((row) => row.payoutId!), ...headRows.map((row) => row.id)])].sort();
  const readable = await isStripeReadable();
  const compositions = new Map<string, PayoutComposition>();
  for (const id of payoutIds) {
    if (!readable) { compositions.set(id, { listable: false, reason: "Stripe is not configured, so the payout's composition was not read." }); continue; }
    try {
      compositions.set(id, await readComposition(id));
    } catch (error) {
      compositions.set(id, { listable: false, reason: `Stripe could not be read: ${error instanceof Error ? error.message : String(error)}` });
    }
  }

  const input = await db.$transaction(async (tx) => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    const transactions = await tx.stripeBalanceTransactionEvidence.findMany({ where: { stripeCreatedAt: { gte: from, lt: to } }, select: TRANSACTION_SELECT, orderBy: [{ stripeCreatedAt: "asc" }, { id: "asc" }] });
    const coverage = await tx.stripeBalanceTransactionEvidence.aggregate({ _min: { stripeCreatedAt: true }, _max: { stripeCreatedAt: true } });
    const heads = await tx.stripePayout.findMany({ where: { id: { in: payoutIds } }, orderBy: [{ stripeCreatedAt: "asc" }, { id: "asc" }] });
    const composed = [...compositions.values()].flatMap((composition) => (composition.listable ? composition.transactions : []));
    const ids = [...new Set([...transactions, ...composed].flatMap((txn) => [txn.paymentIntentId, txn.sourceId]).filter((id): id is string => Boolean(id)))];
    const unrecognised = await tx.unrecognisedStripePayment.findMany({
      where: { OR: [{ stripePaymentIntentId: { in: ids } }, { stripeChargeId: { in: ids } }] }, select: { stripePaymentIntentId: true, stripeChargeId: true },
    });
    const disputes = await tx.stripeDispute.findMany({ where: { stripeDisputeId: { in: ids } }, select: { stripeDisputeId: true } });
    const legs = await readStripeClearingLegs(tx);
    return {
      from, to, transactions, legs,
      coverage: { earliest: coverage._min.stripeCreatedAt, newest: coverage._max.stripeCreatedAt },
      context: {
        journalledEventKeys: new Set(legs.filter((leg) => !leg.reversesEventKey).map((leg) => leg.eventKey)),
        reversedEventKeys: new Set(legs.flatMap((leg) => (leg.reversesEventKey ? [leg.reversesEventKey] : []))),
        unrecognisedPaymentIds: new Set(unrecognised.flatMap((row) => [row.stripePaymentIntentId, row.stripeChargeId].filter((id): id is string => Boolean(id)))),
        disputeIds: new Set(disputes.map((row) => row.stripeDisputeId)),
      },
      // A payout transaction whose head is not stored yet is listed as unattributable, by its transaction alone.
      payouts: heads.map((head) => ({ ...head, composition: compositions.get(head.id)! })),
    } satisfies StripeClearingReportInput;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 60_000 });
  return buildStripeClearingReport(input);
}
