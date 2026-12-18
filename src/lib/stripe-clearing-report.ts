/**
 * The Stripe clearing report (#5069, Ledger M8 PR 1b):
 * `pnpm run member-money:stripe-clearing --from <date> --to <date>`.
 *
 * Read-only, and it repairs nothing. For a range of club days it sets the
 * journal's Stripe clearing account beside what Stripe's own balance did, by
 * currency:
 *
 * - the journal: opening clearing, member captures (R06), refunds (R12), Stripe
 *   fees (R16), payouts and their returns (R17), other clearing legs, closing
 *   clearing;
 * - each payout created in the range: what it carried (captures, refunds, fees,
 *   other) and the payout itself, or why it cannot be attributed (a manual
 *   payout, one Stripe has not finished reconciling, or one it will not list),
 *   never a guess;
 * - every balance transaction not in the journal, by category: a member item
 *   not yet journalled, a payment the app did not create (with its fee), a
 *   dispute (#4911), an adjustment, a payout, a payout that cannot be
 *   attributed, a payout returned, other; and the fee Stripe kept on a
 *   journalled item whose R16 is not posted yet. A posted R16 is matched to its
 *   transaction's fee, and a posted R17 or its return to the payout's own
 *   transaction, by Stripe id like the rest (#4520, M8 PR 2);
 * - journal clearing legs in the range that no transaction in the range names;
 * - the proof: journal clearing legs matched to the range's transactions by
 *   Stripe id, plus the listed items, equals the sum of Stripe's `net` for the
 *   range, with the journal-only legs' total beside it. A difference names the
 *   matches that disagree.
 * - the verdict: `DIFFERENCE` when the proof does not balance (the command exits
 *   2); `INCOMPLETE` when it balances but cannot vouch for the range (exit 3):
 *   neither the last good sweep nor the newest stored transaction reaches the
 *   range's end, a sweep refused a transaction it may hold, or the journal holds
 *   clearing legs in the range no transaction names; `BALANCED` only otherwise.
 *   A balanced proof says the matched amounts and listed items add up, nothing
 *   about evidence the sweep never stored.
 * - the coding: the Xero account each clearing-report leg kind is sent to, read
 *   from the account registry and the club's mappings, so the treasurer can
 *   check them before an export posts them (#4520).
 * - the Xero side (#4997, `stripe-clearing-report-xero.ts`): what the interim
 *   poster did with each fee, payout and payout return in the range, and two
 *   sections to act on: fees re-dated past a Xero lock, and payouts and returns
 *   held because their period is locked. It changes neither the proof nor the
 *   verdict.
 *
 * Each payout's composition is read from Stripe live FIRST, then everything else
 * in one READ ONLY RepeatableRead snapshot, so no Stripe call sits in a
 * transaction and every database figure is from one instant.
 */
import type { PrismaClient, StripePayoutStatus } from "@prisma/client";
import { calendarDateOfDateOnlyInstant, requireInstant } from "@/lib/club-time";
import { journalHoldsInputGstLegs, journalKeysOfStripeClearingLegs, MEMBER_MONEY_ACCOUNTS, readStripeClearingLegs, type StripeClearingLeg } from "@/lib/member-money";
import { resolveMappingCode } from "@/lib/xero-account-mapping-keys";
import { isProposedMemberMoneyMappingKey } from "@/lib/member-money-proposed-mapping-keys";
import { prisma } from "@/lib/prisma";
import { formatCentsPlain } from "@/lib/utils";
import { withReadOnlySnapshot } from "@/lib/read-only-snapshot";
import {
  classifyStripeBalanceTransaction,
  readStripeClassificationIds,
  type StripeBalanceClass,
  type StripeBalanceClassificationContext,
  type StripeBalanceFacts,
} from "@/lib/stripe-balance-classification";
import { balanceTransactionEvidence } from "@/lib/stripe-balance-evidence";
import { buildStripeClearingXero, readStripeClearingXeroPostings, stripeClearingXeroFacts, type ClearingXeroPosting } from "@/lib/stripe-clearing-report-xero";
import { isStripeReadable, listPayoutBalanceTransactions, retrievePayout } from "@/lib/stripe-balance-read";
import { STRIPE_EVIDENCE_OVERLAP_MS, STRIPE_EVIDENCE_SWEPT_RUN_WHERE } from "@/lib/stripe-balance-evidence-sync";
import { stripeFeeTaxCodingNote, type StripeFeeTaxTreatment } from "@/lib/stripe-fee-tax-treatment";
import { readStripeFeeTaxTreatment } from "@/lib/stripe-fee-tax-treatment-settings";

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
  /**
   * The cron sweep's record: when its last successful read began (it holds every transaction created before then),
   * and the ids any sweep that could have read the range refused (stored only in its run summary, never as evidence).
   */
  sweep: { lastGoodRunAt: Date | null; refusedIds: readonly string[] };
  /** Every Stripe clearing leg the journal holds, of any date. */
  legs: readonly StripeClearingLeg[];
  context: StripeBalanceClassificationContext;
  payouts: readonly ClearingPayout[];
  /** The Xero account each leg kind the Stripe postings write is sent to (`STRIPE_CODING_ACCOUNTS`). */
  coding: StripeClearingCoding;
  /** Where the club records the GST on Stripe's fee. The report's input-GST note follows it. */
  feeTaxTreatment: StripeFeeTaxTreatment;
  /** Whether this snapshot's journal holds any input-GST leg. The "already posted" note follows it. */
  holdsInputGstLegs: boolean;
  /** The interim poster's record of each fee, payout and return in the range (#4997); none while it has queued nothing. */
  xeroPostings: readonly ClearingXeroPosting[];
}

/** The journal accounts R06/R12/R16/R17 post to, whose Xero coding the report shows. */
export const STRIPE_CODING_ACCOUNTS = ["STRIPE_CLEARING", "STRIPE_FEES", "INPUT_GST", "BANK"] as const;
export type StripeClearingCoding = Record<(typeof STRIPE_CODING_ACCOUNTS)[number], {
  mappingKey: string;
  /** The Xero account code in force; null when unset, or for a key that is not a setting yet. */
  code: string | null;
  /** Set when the key is one of the ledger's proposed keys, which no screen sets yet. */
  note?: string;
}>;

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
      feesCents: sum(ranged.filter((leg) => leg.kind === "FEE").map(signed)),
      payoutsCents: sum(ranged.filter((leg) => leg.kind === "PAYOUT").map(signed)),
      otherCents: sum(ranged.filter((leg) => leg.kind === "OTHER").map(signed)),
      closingCents: sum(legs.filter((leg) => leg.effectiveAt < to).map(signed)),
    };

    const listed: ClearingListedItem[] = [];
    const matches = new Map<string, { eventKey: string; reversal: boolean; stripeCents: number; transactionIds: string[] }>();
    for (const txn of transactions) {
      const { class: cls, journal: match, fee } = classifyStripeBalanceTransaction(txn, context);
      const item = (category: ClearingReportCategory, listedCents: number, reason?: string): ClearingListedItem => ({
        transactionId: txn.id, category, class: cls, type: txn.type, amountCents: txn.amountCents, feeCents: txn.feeCents, listedCents,
        stripeCreatedAt: txn.stripeCreatedAt.toISOString(), paymentIntentId: txn.paymentIntentId ?? null, stripeRefundId: txn.stripeRefundId ?? null,
        payoutId: txn.payoutId, ...(reason ? { reason } : {}),
      });
      const matchTo = (journal: { eventKey: string; reversal: boolean }, stripeCents: number) => {
        const key = matchKey(journal.eventKey, journal.reversal);
        const entry = matches.get(key) ?? { ...journal, stripeCents: 0, transactionIds: [] };
        entry.stripeCents += stripeCents;
        entry.transactionIds.push(txn.id);
        matches.set(key, entry);
      };
      // #4520: a posted R16 is matched to the fee Stripe kept, as the item's own entry is matched to its amount.
      if (fee) matchTo(fee, -txn.feeCents);
      if (match) {
        matchTo(match, txn.amountCents);
        if (txn.feeCents !== 0 && !fee) listed.push(item("FEE_ON_JOURNALLED_ITEM", -txn.feeCents));
        continue;
      }
      // What of the transaction the journal does not hold: all of it, or its amount when only its fee is posted.
      const unmatchedCents = fee ? txn.amountCents : txn.netCents;
      const composition = cls === "PAYOUT" ? payoutsById.get(txn.payoutId ?? "")?.composition : undefined;
      if (cls === "PAYOUT" && !composition?.listable) {
        listed.push(item("PAYOUT_UNATTRIBUTABLE", unmatchedCents, composition?.reason ?? "The payout's head is not stored, so its composition was not read for this report; the next sweep stores it."));
      } else {
        listed.push(item(CATEGORY_OF[cls]!, unmatchedCents));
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
    const journalOnlyLegs = ranged.filter((leg) => !matchedLegs.has(leg)).map((leg) => ({ eventKey: leg.eventKey, effectiveAt: leg.effectiveAt.toISOString(), signedCents: signed(leg) }));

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
      journalOnlyLegs,
      proof: {
        journalMatchedCents, listedCents, stripeMovementCents, differenceCents: stripeMovementCents - journalMatchedCents - listedCents, disagreements,
        /** Journal clearing in the range that no transaction in the range names: outside the proof, and why it is not complete. */
        journalOnlyCents: sum(journalOnlyLegs.map((leg) => leg.signedCents)),
      },
    };
  });

  const warnings: string[] = [];
  // Each reason the report cannot vouch for the range; any one makes a balanced proof INCOMPLETE.
  const incomplete: string[] = [];
  const { earliest, newest } = input.coverage;
  const { lastGoodRunAt, refusedIds } = input.sweep;
  if (!earliest || !newest) incomplete.push("No Stripe balance evidence is stored yet: the sweep has not run, or Stripe is not configured.");
  else {
    if (from < earliest) incomplete.push(`Stored evidence starts at ${earliest.toISOString()}, after the range starts; run member-money:stripe-evidence --since for earlier days.`);
    // The sweep holds everything created before its last good read began; a quiet club's newest transaction can be
    // older than that, so whichever is later is how far the evidence reaches.
    const reach = lastGoodRunAt && lastGoodRunAt > newest ? lastGoodRunAt : newest;
    if (reach < to) {
      incomplete.push(`Stored evidence reaches only ${reach.toISOString()} (newest transaction ${newest.toISOString()}, last good sweep ${lastGoodRunAt?.toISOString() ?? "none recorded"}), before the range ends at ${to.toISOString()}: Stripe items after it are missing from this report. Check Background Jobs for "Stripe balance evidence", or run member-money:stripe-evidence --since.`);
    }
  }
  if (refusedIds.length > 0) {
    incomplete.push(`A sweep that read this range refused at least ${refusedIds.length} Stripe object(s) (${refusedIds.slice(0, 10).join(", ")}); they are not stored and may belong in the range.`);
  }
  for (const entry of byCurrency) {
    if (entry.proof.journalOnlyCents !== 0) {
      incomplete.push(`${entry.currency}: the journal holds ${formatCentsPlain(entry.proof.journalOnlyCents)} ${entry.currency} of clearing in the range that no stored Stripe transaction in the range names (journalOnlyLegs).`);
    }
  }
  warnings.push(...incomplete);
  const balanced = byCurrency.every((entry) => entry.proof.differenceCents === 0 && entry.proof.disagreements.length === 0);

  return {
    from: from.toISOString(),
    to: to.toISOString(),
    coverage: { earliest: earliest?.toISOString() ?? null, newest: newest?.toISOString() ?? null, lastGoodSweepAt: lastGoodRunAt?.toISOString() ?? null },
    /** `BALANCED` only when the proof balances AND nothing makes it incomplete; never read `balanced` alone. */
    verdict: !balanced ? ("DIFFERENCE" as const) : incomplete.length > 0 ? ("INCOMPLETE" as const) : ("BALANCED" as const),
    warnings,
    coding: codingForFeeTax(input),
    payouts: input.payouts.map((payout) => ({ currency: payout.currency, ...payoutSummary(payout, context) })),
    currencies: byCurrency,
    xero: buildStripeClearingXero({ facts: stripeClearingXeroFacts(input), postings: input.xeroPostings }),
    /** The proof's arithmetic alone: matched journal amounts plus listed items equal Stripe's movement. */
    balanced,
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

type SnapshotClient = Parameters<Parameters<typeof withReadOnlySnapshot>[1]>[0];

/**
 * The Xero coding of each leg kind, by the registry's mapping key for that account (`MEMBER_MONEY_ACCOUNTS`) and the
 * club's stored mapping, resolved by the one rule the senders use (`resolveMappingCode`). A proposed key is not a
 * setting yet. BANK's `memberReceiptsBankAccount` became one with the interim Xero poster (#4997).
 */
function codingForFeeTax(input: StripeClearingReportInput): StripeClearingCoding {
  const current = input.coding.INPUT_GST;
  const note = stripeFeeTaxCodingNote(input.feeTaxTreatment, current.code, input.holdsInputGstLegs);
  const row = note === undefined
    ? { mappingKey: current.mappingKey, code: current.code }
    : { mappingKey: current.mappingKey, code: current.code, note };
  return { ...input.coding, INPUT_GST: row };
}

async function readStripeClearingCoding(tx: SnapshotClient): Promise<StripeClearingCoding> {
  const keys = STRIPE_CODING_ACCOUNTS.map((account) => MEMBER_MONEY_ACCOUNTS[account].mappingKey);
  const rows = await tx.xeroAccountMapping.findMany({ where: { key: { in: keys } }, select: { key: true, code: true } });
  const stored = new Map(rows.map((row) => [row.key, row.code]));
  return Object.fromEntries(STRIPE_CODING_ACCOUNTS.map((account) => {
    const mappingKey = MEMBER_MONEY_ACCOUNTS[account].mappingKey;
    return [account, isProposedMemberMoneyMappingKey(mappingKey)
      ? { mappingKey, code: null, note: "Not a setting yet: registered by the step that first sends this account to Xero." }
      : { mappingKey, code: resolveMappingCode(mappingKey, stored.get(mappingKey)) }];
  })) as StripeClearingCoding;
}

/**
 * The cron sweep's record for the range, from its `CronJobRun` rows: when its last successful read began, and the
 * ids refused by any successful sweep whose window could hold the range (it began after the range started and no
 * more than the overlap after it ended). The back-fill command records no run; the newest stored row covers it.
 */
async function readSweepRecord(tx: SnapshotClient, { from, to }: { from: Date; to: Date }): Promise<StripeClearingReportInput["sweep"]> {
  const swept = STRIPE_EVIDENCE_SWEPT_RUN_WHERE;
  const last = await tx.cronJobRun.findFirst({ where: swept, orderBy: { startedAt: "desc" }, select: { startedAt: true } });
  const refusing = await tx.cronJobRun.findMany({
    where: { AND: [swept, { resultSummary: { path: ["refusedCount"], gt: 0 } }], startedAt: { gte: from, lt: new Date(to.getTime() + STRIPE_EVIDENCE_OVERLAP_MS) } },
    select: { resultSummary: true },
  });
  const refusedIds = new Set<string>();
  for (const run of refusing) {
    const refused = (run.resultSummary as { refused?: unknown } | null)?.refused;
    if (Array.isArray(refused)) for (const entry of refused) if (typeof entry?.id === "string") refusedIds.add(entry.id);
  }
  return { lastGoodRunAt: last?.startedAt ?? null, refusedIds: [...refusedIds].sort() };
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

  const input = await withReadOnlySnapshot(db, async (tx) => {
    const transactions = await tx.stripeBalanceTransactionEvidence.findMany({ where: { stripeCreatedAt: { gte: from, lt: to } }, select: TRANSACTION_SELECT, orderBy: [{ stripeCreatedAt: "asc" }, { id: "asc" }] });
    const coverage = await tx.stripeBalanceTransactionEvidence.aggregate({ _min: { stripeCreatedAt: true }, _max: { stripeCreatedAt: true } });
    // Heads re-read here: a payout the sweep stored after the Stripe reads above is named as such, not as unstored.
    const snapshotPayoutIds = [...new Set([...payoutIds, ...transactions.flatMap((txn) => (txn.type === "payout" && txn.payoutId ? [txn.payoutId] : []))])];
    const heads = await tx.stripePayout.findMany({
      where: { OR: [{ id: { in: snapshotPayoutIds } }, { stripeCreatedAt: { gte: from, lt: to } }] }, orderBy: [{ stripeCreatedAt: "asc" }, { id: "asc" }],
    });
    const xeroPostings = await readStripeClearingXeroPostings(tx, stripeClearingXeroFacts({ transactions, payouts: heads }));
    const sweep = await readSweepRecord(tx, { from, to });
    const composed = [...compositions.values()].flatMap((composition) => (composition.listable ? composition.transactions : []));
    const ids = [...transactions, ...composed].flatMap((txn) => [txn.paymentIntentId, txn.sourceId]).filter((id): id is string => Boolean(id));
    const classificationIds = await readStripeClassificationIds(tx, ids);
    const legs = await readStripeClearingLegs(tx);
    const coding = await readStripeClearingCoding(tx);
    const feeTaxTreatment = await readStripeFeeTaxTreatment(tx);
    const holdsInputGstLegs = await journalHoldsInputGstLegs(tx);
    return {
      from, to, transactions, legs, sweep, coding, feeTaxTreatment, holdsInputGstLegs, xeroPostings,
      coverage: { earliest: coverage._min.stripeCreatedAt, newest: coverage._max.stripeCreatedAt },
      context: { ...journalKeysOfStripeClearingLegs(legs), ...classificationIds },
      // A payout transaction whose head is not stored yet is listed as unattributable, by its transaction alone.
      payouts: heads.map((head) => ({
        ...head,
        composition: compositions.get(head.id)
          ?? { listable: false as const, reason: "The sweep stored this payout while the report was reading Stripe, so its composition was not read; run the report again." },
      })),
    } satisfies StripeClearingReportInput;
  }, { timeout: 60_000 });
  return buildStripeClearingReport(input);
}
