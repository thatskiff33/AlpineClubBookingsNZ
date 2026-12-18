/**
 * THE INTERIM STRIPE FEE AND PAYOUT POSTER (#4997 PR 2, owner decision 11 Nov
 * 2026 on #4520): each Stripe fee to Xero as one Spend Money (or Receive Money
 * for a fee Stripe gave back) from the Stripe Bank Account, each automatic
 * payout as one bank transfer into the Stripe Payouts Bank Account, and each
 * payout the bank returned as the opposite transfer. Read from Ledger M8's
 * evidence (`StripeBalanceTransactionEvidence`, `StripePayout`), keyed by
 * Stripe's own ids, so Ledger M13 adopts these documents rather than sending
 * them again. The rules are pure, in `stripe-xero-posting-plan.ts`.
 *
 * Off until a treasurer turns it on (`StripeXeroPostingSettings`, its own
 * switch, never M8's journal switch): no row or no start date, and nothing is
 * queued. It never changes the journal, a member's balance, a
 * booking, a payment or any other Xero document.
 *
 * TWO STEPS, NEITHER HOLDING A XERO CALL INSIDE A TRANSACTION (`INV-INT-003`):
 *
 * 1. `enqueueStripeXeroPostings`, a payments-cron task after M8's sweep. For
 *    each eligible fact with no posting record, one short transaction inserts
 *    the outbox operation and the insert-only `StripeXeroPosting` row, whose
 *    unique (kind, Stripe id) key is the claim: a racing or repeated pass
 *    inserts nothing and rolls its operation back. A return is queued only once
 *    its payout's transfer operation SUCCEEDED, so a payout resolved in Xero, or
 *    never sent, gets no return. No advisory lock (`INV-LOCK-001`): no member
 *    money, capacity or settlement is touched, and every fact read is immutable
 *    except the payout head, which the handler re-reads.
 * 2. `runStripeXeroPostingOperation`, the outbox handler of the three queue
 *    types, after the outbox's status-guarded claim. It re-reads the switch, the
 *    start date and, for a payout, the payout. A reason to cancel
 *    (`POSTING_SWITCHED_OFF`, `BEFORE_POSTING_START_DATE`,
 *    `PAYOUT_FAILED_BEFORE_SEND`) cancels at once when no earlier run sent
 *    anything; after an earlier send whose answer was lost it looks the
 *    reference up first, adopts a match as SUCCEEDED (so a return can still be
 *    queued) and cancels only when Xero holds nothing. Otherwise it reads
 *    Xero's lock date, then looks the document up by its exact reference before
 *    creating it, so a reply lost in or after Xero's key window, or an
 *    unanswered earlier try, adopts what Xero holds (never by amount or date). A
 *    fee dated on or before the lock is sent on the first open day; after a
 *    definite lock refusal it re-reads the lock past the cache and re-dates
 *    under the new date's key, at most three times, else
 *    `XERO_PERIOD_LOCK_UNEXPLAINED`. A payout or return
 *    in a locked period is never sent and never re-dated: `XERO_PERIOD_LOCKED`,
 *    FAILED, so only Retry (which re-reads the lock and the payout) or "Resolve
 *    in Xero" moves it. Every outcome is written under the run's claim
 *    (`INV-INT-029`).
 */
import { randomUUID } from "node:crypto";
import { Prisma, type StripeXeroPostingKind } from "@prisma/client";
import { z } from "zod";
import { loadClubTaxSchedule } from "@/lib/club-tax-settings";
import { calendarDateOfDateOnlyInstant, dateOnlyInstantOf, requireCalendarDate, requireInstant, startOfClubDay, type CalendarDate, type ClubTimeZone } from "@/lib/club-time";
import { getClubFormat } from "@/lib/club-format-settings";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import { formatDateOnly } from "@/lib/date-only";
import { readStripeFeeInputGstCents } from "@/lib/member-money";
import { prisma } from "@/lib/prisma";
import { formatCentsPlain } from "@/lib/utils";
import { isPrismaUniqueConstraintError } from "@/lib/prisma-errors";
import { decodeRawRows } from "@/lib/raw-sql-rows";
import { classifyStripeBalanceTransaction, readStripeClassificationIds, STRIPE_DISPUTE_REPORTING_CATEGORIES, STRIPE_TRANSACTION_TYPES } from "@/lib/stripe-balance-classification";
import { clubChargeCurrencyCodeOrThrow } from "@/lib/stripe-charge-currency";
import { stripeFeeTaxComponentCents, stripeFeeTaxTreatmentOn } from "@/lib/stripe-fee-tax-treatment";
import { readStripeFeeTaxTreatment, stripeFeeDateTaxTreatment } from "@/lib/stripe-fee-tax-treatment-settings";
import {
  judgeStripeXeroAdoption,
  planStripeFeeDocument,
  planStripeFeeTax,
  planStripePayoutSend,
  planStripeXeroCancel,
  redateStripeFeeAfterLockRefusal,
  resumeStripeFeeDocument,
  stripeFeeCentsOf,
  stripeFeeDocumentMatches,
  stripeFeeEligibility,
  stripeFeeTaxCategoriesNeeded,
  stripePayoutEligibility,
  stripeTransferMatches,
  stripeXeroCancelReason,
  stripeXeroCorrelationKeys,
  stripeXeroIdempotencyKey,
  stripeXeroReference,
  type StripeXeroCancel,
} from "@/lib/stripe-xero-posting-plan";
import {
  STRIPE_XERO_POSTING_CODES,
  STRIPE_XERO_POSTING_LOCAL_MODEL,
  STRIPE_XERO_POSTING_ROLES,
  STRIPE_XERO_QUEUE_TYPES,
  StripeXeroPostingStop,
  stripeXeroExpectedOperation,
  XERO_OUTBOX_STRIPE_FEE_TYPE,
  XERO_OUTBOX_STRIPE_PAYOUT_RETURN_TYPE,
  XERO_OUTBOX_STRIPE_PAYOUT_TYPE,
  type StripeXeroPostingPayload,
  type StripeXeroQueueType,
} from "@/lib/stripe-xero-posting-payload";
import { getAuthenticatedXeroClient } from "@/lib/xero-api-client";
import {
  createXeroBankTransfer,
  createXeroSpendReceive,
  findXeroBankTransfersByReference,
  findXeroSpendReceiveByReference,
  XeroPeriodLockedRefusal,
  xeroSpendReceiveBody,
  xeroBankTransferBody,
  type XeroBankTransferInput,
  type XeroSpendReceiveInput,
} from "@/lib/xero-bank-transactions";
import { MAPPING_LABELS } from "@/lib/xero-account-mapping-keys";
import { getResolvedAccountMapping } from "@/lib/xero-mappings";
import { outcomeWriteGuard, ownRunningClaim, type XeroOperationClaim } from "@/lib/xero-operation-outcome-guard";
import { getEffectiveXeroLockDate, getXeroLockDates } from "@/lib/xero-organisation";
import { buildXeroPayloadHash, completeXeroSyncOperation, failXeroSyncOperation, startXeroSyncOperation } from "@/lib/xero-sync";
import { xeroOutboxWaitOf } from "@/lib/xero-tax-category-hold";
import { xeroTaxCategoryLabel } from "@/lib/xero-tax-categories";
import { assertXeroLineTaxSentToJudgedOrganisation, loadXeroTaxCategoryMappings, mappedTaxTypeFor, resolveXeroCategoryLineTax } from "@/lib/xero-tax-category-mappings";
import { xeroTaxRenderingOf } from "@/lib/xero-tax-rendering";
import { xeroDocumentDateFromInstant } from "@/lib/xero-provider-dates";

const SETTINGS_ID = "default";
const WORKFLOW = "stripeXeroPostings";

// ---------------------------------------------------------------------------
// The switch
// ---------------------------------------------------------------------------

export type StripeXeroPostingSwitch =
  | { enabled: false }
  | { enabled: true; postFrom: string; stripeContactId: string | null };

/** Off unless the row exists and names a start date: the start date is the switch. */
export async function readStripeXeroPostingSwitch(db: Pick<Prisma.TransactionClient, "stripeXeroPostingSettings"> = prisma): Promise<StripeXeroPostingSwitch> {
  const row = await db.stripeXeroPostingSettings.findUnique({ where: { id: SETTINGS_ID }, select: { postFrom: true, stripeContactId: true } });
  if (!row?.postFrom) return { enabled: false };
  // A `@db.Date` column: its UTC midnight encodes the club date (INV-DATE-010).
  return { enabled: true, postFrom: calendarDateOfDateOnlyInstant(requireInstant(row.postFrom)), stripeContactId: row.stripeContactId };
}

// ---------------------------------------------------------------------------
// The enqueue pass
// ---------------------------------------------------------------------------

const KIND_OF: Record<StripeXeroQueueType, StripeXeroPostingKind> = {
  [XERO_OUTBOX_STRIPE_FEE_TYPE]: "FEE",
  [XERO_OUTBOX_STRIPE_PAYOUT_TYPE]: "PAYOUT",
  [XERO_OUTBOX_STRIPE_PAYOUT_RETURN_TYPE]: "PAYOUT_RETURN",
};

interface PostingClaim {
  queueType: StripeXeroQueueType;
  stripeId: string;
  amountCents: number;
  stripeDate: string;
  correlationKey: string;
}

/** Thrown inside the claim's transaction when the posting record already exists, so its operation rolls back too. */
class PostingAlreadyClaimed extends Error {}

/**
 * Insert one fact's operation and posting record in one short transaction.
 * The record's unique key decides: a second pass, or a racing one, rolls back
 * and reports "exists". The operation's partial unique index on an active
 * correlation key can refuse the race first; that is the same answer.
 */
async function claimPosting(claim: PostingClaim): Promise<"queued" | "exists"> {
  const id = randomUUID();
  try {
    await prisma.$transaction(async (tx) => {
      const operation = await startXeroSyncOperation({
        direction: "OUTBOUND",
        entityType: stripeXeroExpectedOperation(claim.queueType).entityType,
        operationType: "CREATE",
        localModel: STRIPE_XERO_POSTING_LOCAL_MODEL,
        localId: id,
        status: "PENDING",
        correlationKey: claim.correlationKey,
        requestPayload: { queueType: claim.queueType },
        store: tx,
      });
      const inserted = await tx.stripeXeroPosting.createMany({
        data: [{
          id, kind: KIND_OF[claim.queueType], stripeId: claim.stripeId, amountCents: claim.amountCents,
          stripeDate: dateOnlyInstantOf(requireCalendarDate(claim.stripeDate)), operationId: operation.id,
        }],
        skipDuplicates: true,
      });
      if (inserted.count === 0) throw new PostingAlreadyClaimed();
    });
    return "queued";
  } catch (error) {
    if (error instanceof PostingAlreadyClaimed || isPrismaUniqueConstraintError(error)) return "exists";
    throw error;
  }
}

const ID_ROW = z.object({ id: z.string() });

/**
 * While this many poster operations wait in the outbox, a pass queues nothing
 * more: a start date far back must not crowd member and booking invoices out
 * of the shared outbox and Xero's daily call limit. The backlog drains first.
 */
export const STRIPE_XERO_POSTING_BACKLOG_LIMIT = 200;

/**
 * What one kind of posting needs before any of it is queued: its accounts
 * mapped and, for fees, the Stripe contact chosen and the tax categories a fee
 * from the start may need (`stripeFeeTaxCategoriesNeeded`) mapped in the
 * connected Xero organisation. Only the mapping's presence is checked here; a
 * rate Xero no longer accepts is still held at send (`xero-tax-category-hold.ts`).
 */
async function missingPrerequisites(stripeContactId: string | null, postFrom: CalendarDate): Promise<{ fees: string[]; transfers: string[] }> {
  const unset = async (key: PosterAccountKey) => ((await getResolvedAccountMapping(key, prisma, { throwOnReadError: true })).code ? [] : [`${MAPPING_LABELS[key]} account mapping (${key})`]);
  const [stripeBank, fees, payoutBank, schedule, treatment, taxMappings] = await Promise.all([
    unset("stripeBankAccount"), unset("stripeFees"), unset("memberReceiptsBankAccount"), loadClubTaxSchedule(prisma), readStripeFeeTaxTreatment(), loadXeroTaxCategoryMappings(),
  ]);
  const taxCategories = stripeFeeTaxCategoriesNeeded(schedule, postFrom, treatment)
    .filter((category) => mappedTaxTypeFor(taxMappings, category) === null)
    .map((category) => `${xeroTaxCategoryLabel(category)} tax category mapping`);
  return {
    fees: [...stripeBank, ...fees, ...(stripeContactId ? [] : ["Stripe supplier contact"]), ...taxCategories],
    transfers: [...stripeBank, ...payoutBank],
  };
}

/** Poster operations waiting in the outbox, fees apart from transfers, so fees held at send never block a payout. */
async function pendingPostingsByKind(): Promise<{ fees: number; transfers: number }> {
  const rows = await prisma.xeroSyncOperation.groupBy({ by: ["queueType"], where: { status: "PENDING", queueType: { in: [...STRIPE_XERO_QUEUE_TYPES] } }, _count: { _all: true } });
  const count = (type: string) => rows.find((row) => row.queueType === type)?._count._all ?? 0;
  return { fees: count(XERO_OUTBOX_STRIPE_FEE_TYPE), transfers: count(XERO_OUTBOX_STRIPE_PAYOUT_TYPE) + count(XERO_OUTBOX_STRIPE_PAYOUT_RETURN_TYPE) };
}

export type StripeXeroEnqueueResult =
  | { outcome: "disabled" }
  /** Fees and transfers each have `STRIPE_XERO_POSTING_BACKLOG_LIMIT` operations waiting: nothing more is queued. */
  | { outcome: "backlogged"; pending: number }
  | {
      outcome: "queued";
      queued: { fees: number; payouts: number; payoutReturns: number };
      /** Facts another pass claimed between this pass's read and its insert. */
      alreadyClaimed: number;
      /** Facts read and left alone, and why (a manual payout, another currency, no arrival date). */
      skipped: Array<{ id: string; reason: string }>;
      /** A kind queued nothing this pass because a setting it needs is unset; its facts wait for a pass after it is set. */
      waiting: Array<{ kind: "fees" | "transfers"; missing: string[] }>;
      /** A kind queued nothing this pass because its own backlog is at the limit. */
      backlogged: Array<{ kind: "fees" | "transfers"; pending: number }>;
      /** More candidates than this pass finished: they wait for the next one. */
      truncated: boolean;
    };

/**
 * Queue every eligible Stripe fact that has no posting record yet, up to
 * `limit` new postings. Idempotent and safe to race: the posting record's
 * unique key is the only claim, so nothing is queued twice. A kind whose
 * accounts or contact are unset queues nothing, so no operation is queued only
 * to fail; its facts are picked up by the first pass after they are set.
 */
export async function enqueueStripeXeroPostings({ limit = 200 }: { limit?: number } = {}): Promise<StripeXeroEnqueueResult> {
  const postingSwitch = await readStripeXeroPostingSwitch();
  if (!postingSwitch.enabled) return { outcome: "disabled" };
  const pending = await pendingPostingsByKind();
  const backlogged = (["fees", "transfers"] as const).filter((kind) => pending[kind] >= STRIPE_XERO_POSTING_BACKLOG_LIMIT).map((kind) => ({ kind, pending: pending[kind] }));
  if (backlogged.length === 2) return { outcome: "backlogged", pending: pending.fees + pending.transfers };
  const { postFrom } = postingSwitch;
  const [zone, format, missing] = await Promise.all([readClubTimeZoneOutsideRequest(), getClubFormat(), missingPrerequisites(postingSwitch.stripeContactId, requireCalendarDate(postFrom))]);
  const baseCurrency = clubChargeCurrencyCodeOrThrow(format);
  const feesReady = missing.fees.length === 0 && pending.fees < STRIPE_XERO_POSTING_BACKLOG_LIMIT;
  const startAt = startOfClubDay(requireCalendarDate(postFrom), zone);
  const waiting = ([["fees", missing.fees], ["transfers", missing.transfers]] as const).filter(([, names]) => names.length > 0).map(([kind, names]) => ({ kind, missing: names }));

  const queued = { fees: 0, payouts: 0, payoutReturns: 0 };
  const skipped: Array<{ id: string; reason: string }> = [];
  let alreadyClaimed = 0;
  const room = () => (limit - queued.fees - queued.payouts - queued.payoutReturns);
  const record = async (claim: PostingClaim, slot: keyof typeof queued) => {
    if ((await claimPosting(claim)) === "queued") queued[slot] += 1;
    else alreadyClaimed += 1;
  };

  // Transfers go first, so a catch-up of old fees never takes a pass's places while payouts wait.
  // Payouts: each paid payout arriving on or after the start, with no posting record.
  const transfersReady = missing.transfers.length === 0 && pending.transfers < STRIPE_XERO_POSTING_BACKLOG_LIMIT;
  const payoutPage = transfersReady && room() > 0 ? decodeRawRows(await prisma.$queryRaw`
    SELECT p.id FROM "StripePayout" p
    WHERE p.status = 'PAID' AND p.automatic AND lower(p.currency) = lower(${baseCurrency}::text) AND p."arrivalDate" >= ${dateOnlyInstantOf(requireCalendarDate(postFrom))}
      AND NOT EXISTS (SELECT 1 FROM "StripeXeroPosting" x WHERE x.kind = 'PAYOUT' AND x."stripeId" = p.id)
    ORDER BY p."arrivalDate", p.id
    LIMIT ${room() + 1}`, ID_ROW, "Stripe payouts to post to Xero") : [];
  const payoutsTruncated = payoutPage.length > room();
  const payouts = payoutPage.length === 0 ? [] : await prisma.stripePayout.findMany({ where: { id: { in: payoutPage.slice(0, room()).map((row) => row.id) } }, orderBy: [{ arrivalDate: "asc" }, { id: "asc" }] });
  for (const payout of payouts) {
    const arrivalDate = payout.arrivalDate ? calendarDateOfDateOnlyInstant(requireInstant(payout.arrivalDate)) : null;
    const eligibility = stripePayoutEligibility({ ...payout, baseCurrency, arrivalDate, postFrom });
    if (!eligibility.eligible || arrivalDate === null) {
      skipped.push({ id: payout.id, reason: eligibility.eligible ? "Stripe gave it no arrival date" : eligibility.reason });
      continue;
    }
    await record({ queueType: XERO_OUTBOX_STRIPE_PAYOUT_TYPE, stripeId: payout.id, amountCents: payout.amountCents, stripeDate: arrivalDate, correlationKey: stripeXeroCorrelationKeys.payout(payout.id) }, "payouts");
  }

  // Returns: a payout the bank returned, once the app's transfer of it SUCCEEDED; never for one resolved in Xero.
  // A row that brings no money back is left out in SQL, so a skipped row never fills the page ahead of real returns.
  const failureTypes = Prisma.join(STRIPE_TRANSACTION_TYPES.payoutFailure);
  const returnPage = transfersReady && room() > 0 ? decodeRawRows(await prisma.$queryRaw`
    SELECT e.id FROM "StripeBalanceTransactionEvidence" e
    JOIN "StripeXeroPosting" x ON x.kind = 'PAYOUT' AND x."stripeId" = e."payoutId"
    JOIN "XeroSyncOperation" o ON o.id = x."operationId" AND o.status = 'SUCCEEDED'
    WHERE e.type IN (${failureTypes}) AND e."amountCents" > 0
      AND NOT EXISTS (SELECT 1 FROM "StripeXeroPosting" r WHERE r.kind = 'PAYOUT_RETURN' AND r."stripeId" = e.id)
    ORDER BY e."stripeCreatedAt", e.id
    LIMIT ${room() + 1}`, ID_ROW, "Stripe payout returns to post to Xero") : [];
  const returnsTruncated = returnPage.length > room();
  const returns = returnPage.length === 0 ? [] : await prisma.stripeBalanceTransactionEvidence.findMany({ where: { id: { in: returnPage.slice(0, room()).map((row) => row.id) } }, orderBy: [{ stripeCreatedAt: "asc" }, { id: "asc" }] });
  for (const failure of returns) {
    if (!failure.payoutId || failure.amountCents <= 0) {
      skipped.push({ id: failure.id, reason: "it names no payout, or does not bring money back" });
      continue;
    }
    await record({
      queueType: XERO_OUTBOX_STRIPE_PAYOUT_RETURN_TYPE, stripeId: failure.id, amountCents: failure.amountCents,
      stripeDate: stripeDateOf(failure.stripeCreatedAt, zone), correlationKey: stripeXeroCorrelationKeys.payoutReturn(failure.payoutId, failure.id),
    }, "payoutReturns");
  }

  // Fees: every fee-bearing transaction in the club's currency from the start, by anti-join on its posting record.
  // A dispute's (#4911) is left out in SQL as well as by the class below, so the `excluded` list holds only a
  // row the two disagree on and stays empty in practice: no pass re-reads disputes or grows an unbounded list.
  const disputeCategories = Prisma.join(STRIPE_DISPUTE_REPORTING_CATEGORIES);
  const excluded: string[] = [];
  let feesTruncated = false;
  while (feesReady && room() > 0) {
    const notThese = excluded.length === 0 ? Prisma.empty : Prisma.sql`AND e.id NOT IN (${Prisma.join(excluded)})`;
    const page = decodeRawRows(await prisma.$queryRaw`
      SELECT e.id FROM "StripeBalanceTransactionEvidence" e
      WHERE e."stripeCreatedAt" >= ${startAt}
        AND lower(e.currency) = lower(${baseCurrency}::text)
        AND (e."feeCents" <> 0 OR (e."reportingCategory" = 'fee' AND e."amountCents" <> 0))
        AND e."reportingCategory" NOT IN (${disputeCategories})
        AND NOT EXISTS (SELECT 1 FROM "StripeDispute" d WHERE d."stripeDisputeId" = e."sourceId")
        AND NOT EXISTS (SELECT 1 FROM "StripeXeroPosting" p WHERE p.kind = 'FEE' AND p."stripeId" = e.id)
        ${notThese}
      ORDER BY e."stripeCreatedAt", e.id
      LIMIT ${room() + 1}`, ID_ROW, "Stripe fees to post to Xero");
    if (page.length === 0) break;
    const take = page.slice(0, room());
    feesTruncated = page.length > take.length;
    const rows = await prisma.stripeBalanceTransactionEvidence.findMany({ where: { id: { in: take.map((row) => row.id) } }, orderBy: [{ stripeCreatedAt: "asc" }, { id: "asc" }] });
    const ids = await readStripeClassificationIds(prisma, rows.flatMap((row) => [row.paymentIntentId, row.sourceId]).filter((id): id is string => Boolean(id)));
    // Only the dispute test reads the class here; the journal keys never change it.
    const context = { journalledEventKeys: new Set<string>(), reversedEventKeys: new Set<string>(), ...ids };
    for (const row of rows) {
      excluded.push(row.id);
      const feeCents = stripeFeeCentsOf(row);
      const stripeDate = stripeDateOf(row.stripeCreatedAt, zone);
      const eligibility = stripeFeeEligibility({
        cls: classifyStripeBalanceTransaction(row, context).class, feeCents, currency: row.currency, baseCurrency, stripeDate, postFrom,
      });
      if (!eligibility.eligible) {
        skipped.push({ id: row.id, reason: eligibility.reason });
        continue;
      }
      await record({ queueType: XERO_OUTBOX_STRIPE_FEE_TYPE, stripeId: row.id, amountCents: feeCents, stripeDate, correlationKey: stripeXeroCorrelationKeys.fee(row.id) }, "fees");
    }
    if (!feesTruncated) break;
  }

  return { outcome: "queued", queued, alreadyClaimed, skipped, waiting, backlogged, truncated: feesTruncated || payoutsTruncated || returnsTruncated };
}

/** The club day of a Stripe instant: the date in the reference (`INV-CONFIG-002`). */
function stripeDateOf(at: Date, zone: ClubTimeZone): string {
  return xeroDocumentDateFromInstant(requireInstant(at), zone);
}

// ---------------------------------------------------------------------------
// The handlers
// ---------------------------------------------------------------------------

type Posting = NonNullable<Awaited<ReturnType<typeof readPosting>>>;

function readPosting(id: string) {
  return prisma.stripeXeroPosting.findUnique({ where: { id } });
}

/** End an operation that sent nothing, under this run's claim (`INV-INT-029`). */
async function cancelOperation(claim: XeroOperationClaim, cancel: StripeXeroCancel): Promise<void> {
  await prisma.xeroSyncOperation.updateMany({
    where: { id: claim.id, ...outcomeWriteGuard(claim, "CANCELLED", {}) },
    data: { status: "CANCELLED", lastErrorCode: cancel.code, lastErrorMessage: cancel.message, completedAt: new Date() },
  });
}

/**
 * Record the date this run is about to send under, still holding the claim. A
 * later run sends the same date and key unless Xero definitely refused it. A
 * lost claim (a stale reset, a Retry) answers false and this run sends nothing.
 */
async function checkpointDocumentDate(claim: XeroOperationClaim, queueType: StripeXeroQueueType, date: string, lockDay: string | null = null): Promise<boolean> {
  const payload: StripeXeroPostingPayload = { queueType, sentDocumentDate: date, ...(lockDay === null ? {} : { sentLockDay: lockDay }) };
  const written = await prisma.xeroSyncOperation.updateMany({ where: { id: claim.id, ...ownRunningClaim(claim) }, data: { requestPayload: { ...payload } } });
  return written.count === 1;
}

/** Xero's effective lock day, or null when none is set or it could not be read (Xero then enforces its own lock). */
async function readLockDay(forceRefresh: boolean): Promise<string | null> {
  try {
    const lock = getEffectiveXeroLockDate(await getXeroLockDates(forceRefresh));
    return lock ? formatDateOnly(lock) : null;
  } catch {
    return null;
  }
}

type PosterAccountKey = "stripeBankAccount" | "stripeFees" | "memberReceiptsBankAccount";

/** A mapped account code the poster cannot run without, named by the mapping registry's own label. */
async function requiredCode(key: PosterAccountKey, why = ""): Promise<string> {
  const { code } = await getResolvedAccountMapping(key, prisma, { throwOnReadError: true });
  if (!code) throw new Error(`The ${MAPPING_LABELS[key]} account mapping (${key}) is not set, so nothing was sent to Xero.${why} Set it on the Xero setup screen, then press Retry.`);
  return code;
}

/** The one live document Xero holds under the reference that is this fact, null for none, or a stop for a conflict. */
function adoptedOrNull<T extends { status: string }>(found: readonly T[], matches: (doc: T) => boolean, reference: string): T | null {
  const judged = judgeStripeXeroAdoption(found, matches, reference);
  if (judged.outcome === "conflict") throw new StripeXeroPostingStop(judged.code, judged.message);
  return judged.outcome === "adopt" ? judged.doc : null;
}

/** The payout a transfer moves: a payout's posting names it; a return's names the failure, whose evidence names the payout. */
async function readPayoutOf(posting: Posting, isReturn: boolean) {
  const payoutId = isReturn
    ? (await prisma.stripeBalanceTransactionEvidence.findUniqueOrThrow({ where: { id: posting.stripeId }, select: { payoutId: true } })).payoutId
    : posting.stripeId;
  if (!payoutId) throw new Error(`Stripe balance transaction ${posting.stripeId} names no payout, so its return was not sent.`);
  return prisma.stripePayout.findUniqueOrThrow({ where: { id: payoutId }, select: { id: true, status: true } });
}

/**
 * Run one queued posting. The outbox has claimed the operation; `localId` names
 * the posting record. Xero is called here, outside any transaction. A reason
 * to cancel (switched off, a start date moved past it, a payout Stripe failed)
 * cancels at once when no earlier run sent anything; after an earlier send
 * whose answer was lost, the reference is looked up first and a match adopted
 * (`planStripeXeroCancel`). A tax category Xero cannot carry yet is thrown
 * without failing the row, so the outbox holds it in PENDING until it is
 * mapped (`xero-tax-category-hold.ts`); any other error fails the row under
 * this claim and is thrown on.
 */
export async function runStripeXeroPostingOperation(claim: XeroOperationClaim, payload: StripeXeroPostingPayload, postingId: string): Promise<void> {
  try {
    const posting = await readPosting(postingId);
    if (!posting || posting.kind !== KIND_OF[payload.queueType]) throw new Error(`Stripe Xero posting ${postingId} does not exist or is not a ${payload.queueType}.`);
    const postingSwitch = await readStripeXeroPostingSwitch();
    const stripeDate = calendarDateOfDateOnlyInstant(requireInstant(posting.stripeDate));
    const isFee = payload.queueType === XERO_OUTBOX_STRIPE_FEE_TYPE;
    // Re-read at send: a payout Stripe failed before its transfer was sent is a reason to cancel.
    const payout = isFee ? null : await readPayoutOf(posting, payload.queueType === XERO_OUTBOX_STRIPE_PAYOUT_RETURN_TYPE);
    const step = planStripeXeroCancel(stripeXeroCancelReason({
      queueType: payload.queueType, postFrom: postingSwitch.enabled ? postingSwitch.postFrom : null, stripeDate, payoutStatus: payout?.status ?? null,
    }), payload.sentDocumentDate);
    if (step.action === "cancel") {
      await cancelOperation(claim, step.cancel);
      return;
    }
    const cancel = step.action === "look-up-first" ? step.cancel : null;
    if (payout === null) await postFee(claim, payload, posting, stripeDate, postingSwitch.enabled ? postingSwitch.stripeContactId : null, cancel);
    else await postTransfer(claim, payload, posting, stripeDate, payout.id, cancel);
  } catch (error) {
    if (xeroOutboxWaitOf(error)) throw error;
    await failXeroSyncOperation(claim, error);
    throw error;
  }
}

async function postFee(claim: XeroOperationClaim, payload: StripeXeroPostingPayload, posting: Posting, stripeDate: string, contactId: string | null, cancel: StripeXeroCancel | null): Promise<void> {
  const evidence = await prisma.stripeBalanceTransactionEvidence.findUniqueOrThrow({ where: { id: posting.stripeId } });
  const feeCents = stripeFeeCentsOf(evidence);
  if (feeCents !== posting.amountCents) throw new Error(`Stripe balance transaction ${evidence.id}'s fee is ${formatCentsPlain(feeCents)}, not the ${formatCentsPlain(posting.amountCents)} queued.`);
  // Only the bank account is read before the lookup (the matcher needs it), so a switched-off fee whose
  // fee account or tax category was unmapped since is still adopted or cancelled, never failed or held.
  const bankAccountCode = await requiredCode("stripeBankAccount", cancel ? " Looking up an earlier send, which must come before this posting is cancelled, needs it." : "");

  // GST: registration and M8's treatment on the STRIPE date, never the document date.
  const [schedule, chosen, journalGst] = await Promise.all([loadClubTaxSchedule(prisma), readStripeFeeTaxTreatment(), readStripeFeeInputGstCents(prisma, evidence.id)]);
  const clubTax = stripeFeeDateTaxTreatment(schedule, requireCalendarDate(stripeDate));
  const tax = planStripeFeeTax({
    feeCents, registered: clubTax.registered, treatment: stripeFeeTaxTreatmentOn(chosen, clubTax.registered),
    taxComponentCents: stripeFeeTaxComponentCents(evidence.feeDetails, evidence.feeCents), journalInputGstCents: journalGst,
  });
  if (!tax.ok) throw new Error(`Stripe balance transaction ${evidence.id} was not sent to Xero: ${tax.problem}.`);
  const rendering = xeroTaxRenderingOf(clubTax);

  const reference = stripeXeroReference(evidence.id, stripeDate);
  const correlationKey = stripeXeroCorrelationKeys.fee(evidence.id);
  // A date already sent under, by a run whose answer proved nothing, is sent again with its key and its lock day.
  const currentLockDay = await readLockDay(false);
  let { plan, lockDay } = resumeStripeFeeDocument({
    planned: planStripeFeeDocument({ feeCents, stripeDate, lockDay: currentLockDay }),
    stripeDate, lockDay: currentLockDay, sentDocumentDate: payload.sentDocumentDate, sentLockDay: payload.sentLockDay,
  });

  // Whatever an earlier try left in Xero under this reference is adopted, never sent again; it must carry the same tax.
  const existing = adoptedOrNull(
    await findXeroSpendReceiveByReference(reference, { workflow: WORKFLOW }),
    (doc) => stripeFeeDocumentMatches(doc, { kind: plan.kind, bankAccountCode, amountCents: plan.amountCents, taxAmountCents: tax.taxAmountCents }),
    reference,
  );
  if (!existing && cancel) {
    await cancelOperation(claim, cancel);
    return;
  }
  // An adoption sends nothing, so it needs neither the Stripe Fees account nor the line tax, switched off or not:
  // a mapping cleared since never fails or holds it, and neither is recorded for it (Xero's reply names neither).
  const adoptOnly = existing !== null;
  const feesAccountCode = adoptOnly ? null : await requiredCode("stripeFees");
  // An unregistered Stripe date sends no tax type, so no mapping is read (the same rule as the rendering above).
  const lineTax = clubTax.registered && !adoptOnly
    ? await resolveXeroCategoryLineTax({ kind: "instant", at: requireInstant(evidence.stripeCreatedAt) }, tax.category)
    : { lineTax: {} as { taxType?: string }, judged: null };
  const taxType = lineTax.lineTax.taxType ?? null;
  let created = existing;
  let sentBody: unknown = null;
  for (let redates = 0; !created; ) {
    if (!contactId) throw new Error("No Stripe supplier contact is chosen for Stripe fee postings, so nothing was sent to Xero.");
    if (!(await checkpointDocumentDate(claim, payload.queueType, plan.documentDate, plan.redated ? lockDay : null))) return;
    // Null only when adopting, which never reaches here; the read keeps the type honest.
    const accountCode = feesAccountCode ?? (await requiredCode("stripeFees"));
    const body: XeroSpendReceiveInput = {
      kind: plan.kind, contactId, bankAccountCode, date: plan.documentDate, reference, rendering,
      lines: [{ description: plan.description, accountCode, amountCents: plan.amountCents, taxCategory: tax.category, mappedTaxType: taxType, taxAmountCents: tax.taxAmountCents }],
    };
    const keyed = { kind: plan.kind, contactId, bankAccountCode, accountCode, taxCategory: tax.category, taxType, amountCents: plan.amountCents, taxAmountCents: tax.taxAmountCents };
    try {
      const { tenantId } = await getAuthenticatedXeroClient();
      assertXeroLineTaxSentToJudgedOrganisation(lineTax, tenantId);
      created = await createXeroSpendReceive(body, {
        idempotencyKey: stripeXeroIdempotencyKey(correlationKey, plan.documentDate, keyed), workflow: WORKFLOW, context: `Stripe fee ${evidence.id}`,
      });
      sentBody = xeroSpendReceiveBody(body);
    } catch (error) {
      // Only a definite lock refusal moves the date; anything less is retried later with the same date and key.
      if (!(error instanceof XeroPeriodLockedRefusal)) throw error;
      const next = redateStripeFeeAfterLockRefusal({ redates, refusedDate: plan.documentDate, refreshedLockDay: await readLockDay(true), feeCents, stripeDate });
      if (next.stop) throw new StripeXeroPostingStop(next.code, next.message);
      ({ plan, lockDay } = next);
      redates += 1;
    }
  }

  const role = plan.kind === "SPEND" ? STRIPE_XERO_POSTING_ROLES.feeSpend : STRIPE_XERO_POSTING_ROLES.feeReceive;
  const documentDate = created.date ?? plan.documentDate;
  const facts = {
    stripeId: evidence.id, stripeDate, documentDate, redated: documentDate !== stripeDate, lockDay: documentDate !== stripeDate ? lockDay : null,
    amountCents: plan.amountCents, kind: plan.kind, bankAccountCode,
    // Only what this run sent: an adopted document's account and tax type are unknown here, so they are left
    // unset rather than recorded as null, which a reader could take for "no tax".
    ...(adoptOnly ? {} : { accountCode: feesAccountCode, taxType }),
    taxCategory: tax.category, taxAmountCents: tax.taxAmountCents, claimsInputGst: tax.claimsInputGst,
    // An adopted document's body is Xero's, not one this run sent, so no hash is claimed for it.
    payloadHash: sentBody === null ? null : buildXeroPayloadHash(sentBody), adopted: adoptOnly, adoptedAfterCancel: adoptOnly && cancel !== null,
  };
  await completeXeroSyncOperation(claim, {
    status: "SUCCEEDED",
    responsePayload: { ...facts, bankTransaction: created },
    xeroObjectType: "BANK_TRANSACTION",
    xeroObjectId: created.bankTransactionId,
    extraLinks: [{ localModel: STRIPE_XERO_POSTING_LOCAL_MODEL, localId: posting.id, xeroObjectType: "BANK_TRANSACTION", xeroObjectId: created.bankTransactionId, role, metadata: facts }],
  });
}

async function postTransfer(claim: XeroOperationClaim, payload: StripeXeroPostingPayload, posting: Posting, stripeDate: string, payoutId: string, cancel: StripeXeroCancel | null): Promise<void> {
  const isReturn = payload.queueType === XERO_OUTBOX_STRIPE_PAYOUT_RETURN_TYPE;
  const stripeBank = await requiredCode("stripeBankAccount");
  const payoutBank = await requiredCode("memberReceiptsBankAccount");
  const transfer: XeroBankTransferInput = {
    fromBankAccountCode: isReturn ? payoutBank : stripeBank,
    toBankAccountCode: isReturn ? stripeBank : payoutBank,
    amountCents: posting.amountCents,
    date: stripeDate,
    reference: stripeXeroReference(posting.stripeId, stripeDate),
  };

  // A transfer an earlier, unanswered try made is adopted first, whatever the lock or the payout says now: a read posts nothing.
  const existing = adoptedOrNull(
    await findXeroBankTransfersByReference(transfer.reference, { workflow: WORKFLOW }),
    (doc) => stripeTransferMatches(doc, transfer),
    transfer.reference,
  );
  if (!existing && cancel) {
    await cancelOperation(claim, cancel);
    return;
  }
  let created = existing;
  if (!created) {
    // Always past the cache: a Retry of a held payout must see the lock as Xero has it now.
    const lockDay = await readLockDay(true);
    if (!planStripePayoutSend({ stripeDate, lockDay }).send) throw heldForLock(stripeDate, lockDay);
    if (!(await checkpointDocumentDate(claim, payload.queueType, stripeDate))) return;
    const correlationKey = isReturn ? stripeXeroCorrelationKeys.payoutReturn(payoutId, posting.stripeId) : stripeXeroCorrelationKeys.payout(payoutId);
    const keyed = { fromBankAccountCode: transfer.fromBankAccountCode, toBankAccountCode: transfer.toBankAccountCode, amountCents: transfer.amountCents };
    try {
      created = await createXeroBankTransfer(transfer, { idempotencyKey: stripeXeroIdempotencyKey(correlationKey, stripeDate, keyed), workflow: WORKFLOW, context: `Stripe payout ${payoutId}` });
    } catch (error) {
      // The lock moved after the check: held all the same, never re-dated.
      if (error instanceof XeroPeriodLockedRefusal) throw heldForLock(stripeDate, await readLockDay(true));
      throw error;
    }
  }

  const facts = {
    stripeId: posting.stripeId, payoutId, stripeDate, documentDate: stripeDate, amountCents: transfer.amountCents,
    fromBankAccountCode: transfer.fromBankAccountCode, toBankAccountCode: transfer.toBankAccountCode,
    // As for a fee: an adopted transfer's body is Xero's, so no hash is claimed for it.
    payloadHash: existing === null ? buildXeroPayloadHash(xeroBankTransferBody(transfer)) : null, adopted: existing !== null,
  };
  await completeXeroSyncOperation(claim, {
    status: "SUCCEEDED",
    responsePayload: { ...facts, bankTransfer: created },
    xeroObjectType: "BANK_TRANSFER",
    xeroObjectId: created.bankTransferId,
    extraLinks: [{
      localModel: STRIPE_XERO_POSTING_LOCAL_MODEL, localId: posting.id, xeroObjectType: "BANK_TRANSFER", xeroObjectId: created.bankTransferId,
      role: isReturn ? STRIPE_XERO_POSTING_ROLES.payoutReturn : STRIPE_XERO_POSTING_ROLES.payout, metadata: facts,
    }],
  });
}

function heldForLock(stripeDate: string, lockDay: string | null): StripeXeroPostingStop {
  return new StripeXeroPostingStop(
    STRIPE_XERO_POSTING_CODES.periodLocked,
    `Period locked: this Stripe payout is dated ${stripeDate} and Xero is locked to ${lockDay ?? "a date the app could not read"}, so it was not sent. Unlock the period in Xero and press Retry, or, if it was already entered by hand, use Resolve in Xero with that entry's date and amount.`,
  );
}
