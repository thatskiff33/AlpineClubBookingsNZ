/**
 * The Stripe balance evidence sweep (#5069, Ledger M8 PR 1b): the payments
 * cron's `stripe-balance-evidence` job, and the `member-money:stripe-evidence`
 * command's `--since` back-fill for M9.
 *
 * A pull sweep, not webhook events: `STRIPE_WEBHOOK_EVENT_TYPES` is unchanged.
 * It stores what Stripe says moved the club's balance, and nothing else:
 *
 * 1. A club with Stripe unconfigured runs nothing: no read, no write.
 * 2. Everything is read from Stripe FIRST, outside any transaction: every page of
 *    balance transactions since the window start, the payouts created in it, and
 *    a fresh read of each payout still PENDING or IN_TRANSIT here and each payout
 *    a failure or cancel transaction names. The sweep opens no interactive
 *    transaction, so no Stripe call can sit inside one.
 * 3. Then it writes. Evidence rows are insert-only: `createMany` with
 *    `skipDuplicates`, so a transaction read twice, or by two sweeps racing, is
 *    stored once (the primary key is Stripe's id). Evidence rows are never
 *    locked: `SELECT FOR UPDATE` needs the UPDATE privilege the table does not
 *    grant.
 * 4. Payout heads are inserted the same way, then a status Stripe has moved on is
 *    claimed with a status-guarded `updateMany` on the status this sweep read. A
 *    claim another sweep won first updates nothing and has no side effect. A
 *    status only moves forward (`STATE_MACHINES.md`, "Stripe payout head").
 *
 * The cron's read has a time budget (`STRIPE_EVIDENCE_READ_BUDGET_MS`); past it the
 * sweep gives up before writing and says to run the `--since` back-fill, which has
 * none.
 *
 * The window starts at `since` when given; else 7 days before the newest stored
 * transaction, so a transaction Stripe stamped earlier but listed late is still
 * read; else 7 days before now. Older history is the `--since` back-fill's.
 *
 * No advisory lock (`INV-LOCK-001`): no booking lifecycle, settlement money,
 * capacity or member-night state is read or written. The primary key settles the
 * insert race; the guarded update settles the payout head.
 */
import type { PrismaClient, StripePayoutStatus } from "@prisma/client";
import type Stripe from "stripe";
import { PAYMENTS_CRON_JOB_NAMES } from "@/lib/payments-cron-jobs";
import { prisma } from "@/lib/prisma";
import {
  balanceTransactionEvidence,
  payoutHead,
  type StripeBalanceEvidenceRow,
  type StripeEvidenceRefusal,
  type StripePayoutHead,
} from "@/lib/stripe-balance-evidence";
import { isStripePermissionError, isStripeResourceMissingError, readStripeErrorFields } from "@/lib/stripe-errors";
import {
  isStripeReadable,
  listBalanceTransactionsSince,
  listPayoutsSince,
  retrievePayout,
} from "@/lib/stripe-balance-read";

/** How far before the newest stored transaction each sweep reads again. */
export const STRIPE_EVIDENCE_OVERLAP_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The cron-run record of a sweep that read Stripe to the end: what "a
 * successful sweep" means to every reader of the record (`INV-SSOT`).
 */
export const STRIPE_EVIDENCE_SWEPT_RUN_WHERE = {
  jobName: PAYMENTS_CRON_JOB_NAMES.stripeBalanceEvidence,
  status: "SUCCESS",
  resultSummary: { path: ["outcome"], equals: "swept" },
} as const;

/**
 * How long the cron's sweep may spend reading Stripe before it gives up, writing nothing. The payments cycle runs
 * every 15 minutes with a 10-minute runtime bound and other tasks before this one, so a slow Stripe and a wide window
 * must not hold the cycle past its next run. The back-fill command passes no budget.
 */
export const STRIPE_EVIDENCE_READ_BUDGET_MS = 4 * 60 * 1000;

/** Thrown by the read budget's check; caught by the sweep alone. */
class StripeEvidenceReadBudgetExceeded extends Error {}

type Db = Pick<PrismaClient, "stripeBalanceTransactionEvidence" | "stripePayout">;

export type StripeBalanceEvidenceSweepResult =
  | { outcome: "skipped"; reason: "stripe-not-configured" }
  | { outcome: "permission-denied"; since: string; message: string }
  /** The read ran past its time budget; nothing was written. The back-fill command (`--since`) has no budget. */
  | { outcome: "read-budget-exceeded"; since: string; budgetMs: number; requestsMade: number }
  | {
      outcome: "swept";
      since: string;
      transactionsRead: number;
      transactionsInserted: number;
      payoutsRead: number;
      /** Stored open payouts Stripe answered it does not have for this key; left as stored. */
      payoutsNotFound: number;
      payoutsInserted: number;
      payoutStatusesMoved: number;
      /** A status another sweep moved first; this sweep changed nothing for it. */
      payoutStatusClaimsLost: number;
      /** Objects the evidence tables refused (they did not add up, or a status the app does not know). Never stored. */
      refused: StripeEvidenceRefusal[];
    };

/**
 * The moves a stored payout head may make, exactly as `STATE_MACHINES.md` ("Stripe payout head lifecycle") draws
 * them: forward only; a paid payout can still fail (the bank returns it) but is never cancelled; FAILED and CANCELED
 * are final. Any other read leaves the head as stored.
 */
const PAYOUT_STATUS_MOVES: Record<StripePayoutStatus, readonly StripePayoutStatus[]> = {
  PENDING: ["IN_TRANSIT", "PAID", "FAILED", "CANCELED"],
  IN_TRANSIT: ["PAID", "FAILED", "CANCELED"],
  PAID: ["FAILED"],
  FAILED: [],
  CANCELED: [],
};

export function isPayoutStatusAdvance(from: StripePayoutStatus, to: StripePayoutStatus): boolean {
  return PAYOUT_STATUS_MOVES[from].includes(to);
}

/** The transaction types whose source is a payout whose status Stripe has just changed. */
const PAYOUT_STATUS_TYPES = new Set(["payout_failure", "payout_cancel"]);

export async function syncStripeBalanceEvidence({
  since,
  now = new Date(),
  db = prisma,
  readBudgetMs = STRIPE_EVIDENCE_READ_BUDGET_MS,
}: { since?: Date; now?: Date; db?: Db; readBudgetMs?: number } = {}): Promise<StripeBalanceEvidenceSweepResult> {
  if (!(await isStripeReadable())) return { outcome: "skipped", reason: "stripe-not-configured" };

  const windowStart = since ?? (await defaultWindowStart(db, now));
  const open = await db.stripePayout.findMany({ where: { status: { in: ["PENDING", "IN_TRANSIT"] } }, select: { id: true } });

  // The read budget, checked before every Stripe request on a monotonic clock (the frozen test clock does not stop
  // it). Running out stops the read before any write: rows are never written page by page, because Stripe lists
  // newest first and a partial write would move the next window's start past rows never read.
  const readStartedAt = performance.now();
  let requestsMade = 0;
  const checkDeadline = () => {
    if (performance.now() - readStartedAt >= readBudgetMs) throw new StripeEvidenceReadBudgetExceeded();
    requestsMade += 1;
  };

  // Every Stripe read, before the first write.
  let transactions: Stripe.BalanceTransaction[];
  let payouts: Map<string, Stripe.Payout>;
  let payoutsNotFound = 0;
  try {
    transactions = await listBalanceTransactionsSince(windowStart, undefined, checkDeadline);
    payouts = new Map((await listPayoutsSince(windowStart, checkDeadline)).map((payout) => [payout.id, payout]));
    // A payout a transaction in the window carries as its own source, when the payout list did not hold it.
    for (const txn of transactions) {
      const source = txn.source;
      if (source && typeof source === "object" && source.object === "payout" && !payouts.has(source.id)) payouts.set(source.id, source);
    }
    // A fresh read of each payout still open here, and of each payout a failure or cancel transaction names.
    const refresh = new Set(open.map((head) => head.id));
    for (const txn of transactions) {
      if (PAYOUT_STATUS_TYPES.has(txn.type)) {
        const id = typeof txn.source === "string" ? txn.source : txn.source?.id;
        if (id) refresh.add(id);
      }
    }
    for (const id of refresh) {
      checkDeadline();
      try {
        payouts.set(id, await retrievePayout(id));
      } catch (error) {
        // A stored payout this key's account and mode do not hold (the club changed its Stripe account, or moved
        // from test to live) is left as stored and counted; any other failure fails the sweep.
        if (!isStripeResourceMissingError(error)) throw error;
        payoutsNotFound += 1;
      }
    }
  } catch (error) {
    if (error instanceof StripeEvidenceReadBudgetExceeded) {
      return { outcome: "read-budget-exceeded", since: windowStart.toISOString(), budgetMs: readBudgetMs, requestsMade };
    }
    if (!isStripePermissionError(error)) throw error;
    return { outcome: "permission-denied", since: windowStart.toISOString(), message: readStripeErrorFields(error).message };
  }

  const refused: StripeEvidenceRefusal[] = [];
  const rows: StripeBalanceEvidenceRow[] = [];
  for (const txn of transactions) {
    const mapped = balanceTransactionEvidence(txn);
    if (mapped.ok) rows.push(mapped.value);
    else refused.push({ id: mapped.id, problem: mapped.problem });
  }
  const heads: StripePayoutHead[] = [];
  for (const payout of payouts.values()) {
    const mapped = payoutHead(payout);
    if (mapped.ok) heads.push(mapped.value);
    else refused.push({ id: mapped.id, problem: mapped.problem });
  }

  const inserted = rows.length ? (await db.stripeBalanceTransactionEvidence.createMany({ data: rows, skipDuplicates: true })).count : 0;
  const payoutWrite = await recordPayoutHeads(db, heads);
  return {
    outcome: "swept",
    since: windowStart.toISOString(),
    transactionsRead: transactions.length,
    transactionsInserted: inserted,
    payoutsRead: payouts.size,
    payoutsNotFound,
    ...payoutWrite,
    refused,
  };
}

async function defaultWindowStart(db: Db, now: Date): Promise<Date> {
  const newest = await db.stripeBalanceTransactionEvidence.aggregate({ _max: { stripeCreatedAt: true } });
  const from = newest._max.stripeCreatedAt ?? now;
  return new Date(from.getTime() - STRIPE_EVIDENCE_OVERLAP_MS);
}

/** Inserts new payout heads, then moves each stored head whose status Stripe has advanced. */
async function recordPayoutHeads(db: Db, heads: readonly StripePayoutHead[]) {
  if (heads.length === 0) return { payoutsInserted: 0, payoutStatusesMoved: 0, payoutStatusClaimsLost: 0 };
  const payoutsInserted = (await db.stripePayout.createMany({ data: [...heads], skipDuplicates: true })).count;
  const stored = new Map(
    (await db.stripePayout.findMany({ where: { id: { in: heads.map((head) => head.id) } }, select: { id: true, status: true } }))
      .map((head) => [head.id, head.status]),
  );
  let payoutStatusesMoved = 0;
  let payoutStatusClaimsLost = 0;
  for (const head of heads) {
    const from = stored.get(head.id);
    if (!from || !isPayoutStatusAdvance(from, head.status)) continue;
    if (await claimPayoutStatus(db, from, head)) payoutStatusesMoved += 1;
    else payoutStatusClaimsLost += 1;
  }
  return { payoutsInserted, payoutStatusesMoved, payoutStatusClaimsLost };
}

/**
 * Moves one stored payout head from the status this sweep read to Stripe's, only
 * while it still holds the status read. Returns whether this sweep's claim won;
 * a lost claim changed nothing.
 */
export async function claimPayoutStatus(db: Db, from: StripePayoutStatus, head: StripePayoutHead): Promise<boolean> {
  const moved = await db.stripePayout.updateMany({
    where: { id: head.id, status: from },
    data: { status: head.status, arrivalDate: head.arrivalDate, failureBalanceTransactionId: head.failureBalanceTransactionId },
  });
  return moved.count === 1;
}
