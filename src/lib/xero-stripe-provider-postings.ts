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
 *    types, after the outbox's status-guarded claim. It re-reads the switch
 *    (off: CANCELLED, `POSTING_SWITCHED_OFF`) and, for a transfer, the payout
 *    (failed: CANCELLED, `PAYOUT_FAILED_BEFORE_SEND`); reads Xero's lock date;
 *    then looks the document up by its exact reference before creating it, so
 *    a reply lost in or after Xero's key window, or an unanswered earlier try,
 *    adopts what Xero holds (never by amount or date). A fee dated on or before
 *    the lock is sent on the first open day; after a definite lock refusal it
 *    re-reads the lock past the cache and re-dates under the new date's key, at
 *    most three times, else `XERO_PERIOD_LOCK_UNEXPLAINED`. A payout or return
 *    in a locked period is never sent and never re-dated: `XERO_PERIOD_LOCKED`,
 *    FAILED, so only Retry (which re-reads the lock and the payout) or "Resolve
 *    in Xero" moves it. Every outcome is written under the run's claim
 *    (`INV-INT-029`).
 */
import { randomUUID } from "node:crypto";
import { Prisma, type StripeXeroPostingKind } from "@prisma/client";
import { z } from "zod";
import { loadClubTaxSchedule } from "@/lib/club-tax-settings";
import { calendarDateOfDateOnlyInstant, dateOnlyInstantOf, requireCalendarDate, requireInstant, startOfClubDay, type ClubTimeZone } from "@/lib/club-time";
import { getClubFormat } from "@/lib/club-format-settings";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import { formatDateOnly } from "@/lib/date-only";
import { readStripeFeeInputGstCents } from "@/lib/member-money";
import { prisma } from "@/lib/prisma";
import { formatCentsPlain } from "@/lib/utils";
import { isPrismaUniqueConstraintError } from "@/lib/prisma-errors";
import { decodeRawRows } from "@/lib/raw-sql-rows";
import { classifyStripeBalanceTransaction, readStripeClassificationIds, STRIPE_TRANSACTION_TYPES } from "@/lib/stripe-balance-classification";
import { clubChargeCurrencyCodeOrThrow } from "@/lib/stripe-charge-currency";
import { stripeFeeTaxComponentCents, stripeFeeTaxTreatmentOn } from "@/lib/stripe-fee-tax-treatment";
import { readStripeFeeTaxTreatment, stripeFeeDateTaxTreatment } from "@/lib/stripe-fee-tax-treatment-settings";
import {
  planStripeFeeDocument,
  planStripeFeeTax,
  planStripePayoutSend,
  stripeFeeCentsOf,
  stripeFeeEligibility,
  stripeFeeLineDescription,
  stripePayoutEligibility,
  stripeXeroCorrelationKeys,
  stripeXeroIdempotencyKey,
  stripeXeroReference,
} from "@/lib/stripe-xero-posting-plan";
import {
  STRIPE_XERO_POSTING_CODES,
  STRIPE_XERO_POSTING_LOCAL_MODEL,
  STRIPE_XERO_POSTING_ROLES,
  StripeXeroPostingStop,
  XERO_OUTBOX_STRIPE_FEE_TYPE,
  XERO_OUTBOX_STRIPE_PAYOUT_RETURN_TYPE,
  XERO_OUTBOX_STRIPE_PAYOUT_TYPE,
  type StripeXeroPostingCode,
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
import { getResolvedAccountMapping } from "@/lib/xero-mappings";
import { outcomeWriteGuard, ownRunningClaim, type XeroOperationClaim } from "@/lib/xero-operation-outcome-guard";
import { getEffectiveXeroLockDate, getXeroLockDates } from "@/lib/xero-organisation";
import { buildXeroPayloadHash, completeXeroSyncOperation, failXeroSyncOperation, startXeroSyncOperation } from "@/lib/xero-sync";
import { xeroOutboxWaitOf } from "@/lib/xero-tax-category-hold";
import { assertXeroLineTaxSentToJudgedOrganisation, resolveXeroCategoryLineTax } from "@/lib/xero-tax-category-mappings";
import { xeroTaxRenderingOf } from "@/lib/xero-tax-rendering";
import { xeroDocumentDateFromInstant } from "@/lib/xero-provider-dates";
import { isOnOrBeforeXeroLock } from "@/lib/xero-period-lock-guard";

const SETTINGS_ID = "default";
const WORKFLOW = "stripeXeroPostings";
/** How many times one run re-dates a fee after Xero's lock refusal before it stops and says so. */
const MAX_FEE_REDATES = 3;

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
  const transfer = claim.queueType !== XERO_OUTBOX_STRIPE_FEE_TYPE;
  try {
    await prisma.$transaction(async (tx) => {
      const operation = await startXeroSyncOperation({
        direction: "OUTBOUND",
        entityType: transfer ? "BANK_TRANSFER" : "BANK_TRANSACTION",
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

export type StripeXeroEnqueueResult =
  | { outcome: "disabled" }
  | {
      outcome: "queued";
      queued: { fees: number; payouts: number; payoutReturns: number };
      /** Facts another pass claimed between this pass's read and its insert. */
      alreadyClaimed: number;
      /** Facts read and left alone, and why (a dispute, a manual payout, another currency). */
      skipped: Array<{ id: string; reason: string }>;
      /** More candidates than this pass finished: they wait for the next one. */
      truncated: boolean;
    };

/**
 * Queue every eligible Stripe fact that has no posting record yet, up to
 * `limit` new postings. Idempotent and safe to race: the posting record's
 * unique key is the only claim, so nothing is queued twice.
 */
export async function enqueueStripeXeroPostings({ limit = 200 }: { limit?: number } = {}): Promise<StripeXeroEnqueueResult> {
  const postingSwitch = await readStripeXeroPostingSwitch();
  if (!postingSwitch.enabled) return { outcome: "disabled" };
  const [zone, format] = await Promise.all([readClubTimeZoneOutsideRequest(), getClubFormat()]);
  const baseCurrency = clubChargeCurrencyCodeOrThrow(format);
  const { postFrom } = postingSwitch;
  const startAt = startOfClubDay(requireCalendarDate(postFrom), zone);

  const queued = { fees: 0, payouts: 0, payoutReturns: 0 };
  const skipped: Array<{ id: string; reason: string }> = [];
  let alreadyClaimed = 0;
  const room = () => limit - queued.fees - queued.payouts - queued.payoutReturns;
  const record = async (claim: PostingClaim, slot: keyof typeof queued) => {
    if ((await claimPosting(claim)) === "queued") queued[slot] += 1;
    else alreadyClaimed += 1;
  };

  // Fees: every fee-bearing transaction in the club's currency from the start, by anti-join on its posting record.
  const excluded: string[] = [];
  let feesTruncated = false;
  while (room() > 0) {
    const notThese = excluded.length === 0 ? Prisma.empty : Prisma.sql`AND e.id NOT IN (${Prisma.join(excluded)})`;
    const page = decodeRawRows(await prisma.$queryRaw`
      SELECT e.id FROM "StripeBalanceTransactionEvidence" e
      WHERE e."stripeCreatedAt" >= ${startAt}
        AND lower(e.currency) = lower(${baseCurrency}::text)
        AND (e."feeCents" <> 0 OR (e."reportingCategory" = 'fee' AND e."amountCents" <> 0))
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

  // Payouts: each paid payout arriving on or after the start, with no posting record.
  const payoutPage = room() > 0 ? decodeRawRows(await prisma.$queryRaw`
    SELECT p.id FROM "StripePayout" p
    WHERE p.status = 'PAID' AND p.automatic AND lower(p.currency) = lower(${baseCurrency}::text) AND p."arrivalDate" >= ${dateOnlyInstantOf(requireCalendarDate(postFrom))}
      AND NOT EXISTS (SELECT 1 FROM "StripeXeroPosting" x WHERE x.kind = 'PAYOUT' AND x."stripeId" = p.id)
    ORDER BY p."arrivalDate", p.id
    LIMIT ${room() + 1}`, ID_ROW, "Stripe payouts to post to Xero") : [];
  const payoutsTruncated = payoutPage.length > room();
  const payouts = await prisma.stripePayout.findMany({ where: { id: { in: payoutPage.slice(0, room()).map((row) => row.id) } }, orderBy: [{ arrivalDate: "asc" }, { id: "asc" }] });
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
  const failureTypes = Prisma.join(STRIPE_TRANSACTION_TYPES.payoutFailure);
  const returnPage = room() > 0 ? decodeRawRows(await prisma.$queryRaw`
    SELECT e.id FROM "StripeBalanceTransactionEvidence" e
    JOIN "StripeXeroPosting" x ON x.kind = 'PAYOUT' AND x."stripeId" = e."payoutId"
    JOIN "XeroSyncOperation" o ON o.id = x."operationId" AND o.status = 'SUCCEEDED'
    WHERE e.type IN (${failureTypes})
      AND NOT EXISTS (SELECT 1 FROM "StripeXeroPosting" r WHERE r.kind = 'PAYOUT_RETURN' AND r."stripeId" = e.id)
    ORDER BY e."stripeCreatedAt", e.id
    LIMIT ${room() + 1}`, ID_ROW, "Stripe payout returns to post to Xero") : [];
  const returnsTruncated = returnPage.length > room();
  const returns = await prisma.stripeBalanceTransactionEvidence.findMany({ where: { id: { in: returnPage.slice(0, room()).map((row) => row.id) } }, orderBy: [{ stripeCreatedAt: "asc" }, { id: "asc" }] });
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

  return { outcome: "queued", queued, alreadyClaimed, skipped, truncated: feesTruncated || payoutsTruncated || returnsTruncated };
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
async function cancelOperation(claim: XeroOperationClaim, code: StripeXeroPostingCode, message: string): Promise<void> {
  await prisma.xeroSyncOperation.updateMany({
    where: { id: claim.id, ...outcomeWriteGuard(claim, "CANCELLED", {}) },
    data: { status: "CANCELLED", lastErrorCode: code, lastErrorMessage: message, completedAt: new Date() },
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

/** A mapped account code the poster cannot run without. */
async function requiredCode(key: "stripeBankAccount" | "stripeFees" | "memberReceiptsBankAccount", label: string): Promise<string> {
  const { code } = await getResolvedAccountMapping(key, prisma, { throwOnReadError: true });
  if (!code) throw new Error(`The ${label} account mapping (${key}) is not set, so nothing was sent to Xero. Set it on the Xero setup screen, then press Retry.`);
  return code;
}

/** Of the documents Xero holds under this reference, the one live document that is this fact, or why none can be adopted. */
function adoptable<T extends { status: string }>(found: readonly T[], matches: (doc: T) => boolean, reference: string): T | null {
  const live = found.filter((doc) => doc.status !== "DELETED" && doc.status !== "VOIDED");
  if (live.length === 0 && found.length > 0) {
    throw new StripeXeroPostingStop(STRIPE_XERO_POSTING_CODES.referenceConflict, `Xero holds a deleted or voided document with the reference "${reference}", so the app did not send another. If it should stand, use Resolve in Xero.`);
  }
  if (live.length > 1) {
    throw new StripeXeroPostingStop(STRIPE_XERO_POSTING_CODES.referenceConflict, `Xero holds ${live.length} documents with the reference "${reference}", so the app adopted none and sent none. Remove the extra one in Xero, then press Retry, or use Resolve in Xero.`);
  }
  const [doc] = live;
  if (doc && !matches(doc)) {
    throw new StripeXeroPostingStop(STRIPE_XERO_POSTING_CODES.referenceConflict, `Xero holds a document with the reference "${reference}" whose accounts or amount differ from this Stripe fact, so the app adopted none and sent none. Check it in Xero, then use Resolve in Xero.`);
  }
  return doc ?? null;
}

/**
 * Run one queued posting. The outbox has claimed the operation; `localId` names
 * the posting record. Xero is called here, outside any transaction. A tax
 * category Xero cannot carry yet is thrown without failing the row, so the
 * outbox holds it in PENDING until it is mapped (`xero-tax-category-hold.ts`);
 * any other error fails the row under this claim and is thrown on.
 */
export async function runStripeXeroPostingOperation(claim: XeroOperationClaim, payload: StripeXeroPostingPayload, postingId: string): Promise<void> {
  try {
    const posting = await readPosting(postingId);
    if (!posting || posting.kind !== KIND_OF[payload.queueType]) throw new Error(`Stripe Xero posting ${postingId} does not exist or is not a ${payload.queueType}.`);
    const postingSwitch = await readStripeXeroPostingSwitch();
    // Switched off, it stays cancelled: switching on again never re-sends it (issue #4997, section 5).
    if (!postingSwitch.enabled) {
      await cancelOperation(claim, STRIPE_XERO_POSTING_CODES.switchedOff, "Stripe fee and payout posting was switched off before this was sent, so nothing was sent to Xero. Switching it on again does not send it: enter it in Xero by hand.");
      return;
    }
    // A start date moved past it (the treasurer entered that period by hand) sends nothing; a return follows its payout.
    const stripeDate = calendarDateOfDateOnlyInstant(requireInstant(posting.stripeDate));
    if (payload.queueType !== XERO_OUTBOX_STRIPE_PAYOUT_RETURN_TYPE && stripeDate < postingSwitch.postFrom) {
      await cancelOperation(claim, STRIPE_XERO_POSTING_CODES.beforeStartDate, `This Stripe item is dated ${stripeDate}, before the posting start date ${postingSwitch.postFrom}, so nothing was sent to Xero.`);
      return;
    }
    if (payload.queueType === XERO_OUTBOX_STRIPE_FEE_TYPE) await postFee(claim, payload, posting, postingSwitch.stripeContactId);
    else await postTransfer(claim, payload, posting);
  } catch (error) {
    if (xeroOutboxWaitOf(error)) throw error;
    await failXeroSyncOperation(claim, error);
    throw error;
  }
}

async function postFee(claim: XeroOperationClaim, payload: StripeXeroPostingPayload, posting: Posting, contactId: string | null): Promise<void> {
  const evidence = await prisma.stripeBalanceTransactionEvidence.findUniqueOrThrow({ where: { id: posting.stripeId } });
  const stripeDate = calendarDateOfDateOnlyInstant(requireInstant(posting.stripeDate));
  const feeCents = stripeFeeCentsOf(evidence);
  if (feeCents !== posting.amountCents) throw new Error(`Stripe balance transaction ${evidence.id}'s fee is ${formatCentsPlain(feeCents)}, not the ${formatCentsPlain(posting.amountCents)} queued.`);
  if (!contactId) throw new Error("No Stripe supplier contact is chosen for Stripe fee postings, so nothing was sent to Xero.");
  const [bankAccountCode, feesAccountCode] = [await requiredCode("stripeBankAccount", "Stripe Bank Account"), await requiredCode("stripeFees", "Stripe Fees")];

  // GST: registration and M8's treatment on the STRIPE date, never the document date.
  const [schedule, chosen, journalGst] = await Promise.all([loadClubTaxSchedule(prisma), readStripeFeeTaxTreatment(), readStripeFeeInputGstCents(prisma, evidence.id)]);
  const clubTax = stripeFeeDateTaxTreatment(schedule, requireCalendarDate(stripeDate));
  const tax = planStripeFeeTax({
    feeCents, registered: clubTax.registered, treatment: stripeFeeTaxTreatmentOn(chosen, clubTax.registered),
    taxComponentCents: stripeFeeTaxComponentCents(evidence.feeDetails, evidence.feeCents), journalInputGstCents: journalGst,
  });
  if (!tax.ok) throw new Error(`Stripe balance transaction ${evidence.id} was not sent to Xero: ${tax.problem}.`);
  const rendering = xeroTaxRenderingOf(clubTax);
  // An unregistered Stripe date sends no tax type, so no mapping is read (the same rule as the rendering above).
  const lineTax = clubTax.registered
    ? await resolveXeroCategoryLineTax({ kind: "instant", at: requireInstant(evidence.stripeCreatedAt) }, tax.category)
    : { lineTax: {} as { taxType?: string }, judged: null };

  const reference = stripeXeroReference(evidence.id, stripeDate);
  const correlationKey = stripeXeroCorrelationKeys.fee(evidence.id);
  let lockDay = await readLockDay(false);
  // A date already sent under, by a run whose answer proved nothing, is sent again with its key and its lock day.
  let plan = planStripeFeeDocument({ feeCents, stripeDate, lockDay });
  if (payload.sentDocumentDate && payload.sentDocumentDate !== plan.documentDate) {
    const redated = payload.sentDocumentDate !== stripeDate;
    plan = { ...plan, documentDate: payload.sentDocumentDate, redated, description: stripeFeeLineDescription({ receive: plan.kind === "RECEIVE", redated, stripeDate }) };
    lockDay = redated ? payload.sentLockDay ?? null : lockDay;
  }
  const input = (date: string, description: string): XeroSpendReceiveInput => ({
    kind: plan.kind, contactId, bankAccountCode, date, reference, rendering,
    lines: [{ description, accountCode: feesAccountCode, amountCents: plan.amountCents, taxCategory: tax.category, mappedTaxType: lineTax.lineTax.taxType ?? null, taxAmountCents: tax.taxAmountCents }],
  });

  // Whatever an earlier try left in Xero under this reference is adopted, never sent again.
  const existing = adoptable(
    await findXeroSpendReceiveByReference(reference, { workflow: WORKFLOW }),
    (doc) => doc.type === plan.kind && doc.bankAccountCode === bankAccountCode && doc.totalCents === plan.amountCents,
    reference,
  );
  let created = existing;
  let sentBody: unknown = null;
  for (let redates = 0; !created; ) {
    if (!(await checkpointDocumentDate(claim, payload.queueType, plan.documentDate, plan.redated ? lockDay : null))) return;
    const body = input(plan.documentDate, plan.description);
    try {
      const { tenantId } = await getAuthenticatedXeroClient();
      assertXeroLineTaxSentToJudgedOrganisation(lineTax, tenantId);
      created = await createXeroSpendReceive(body, {
        idempotencyKey: stripeXeroIdempotencyKey(correlationKey, plan.documentDate), workflow: WORKFLOW, context: `Stripe fee ${evidence.id}`,
      });
      sentBody = xeroSpendReceiveBody(body);
    } catch (error) {
      // Only a definite lock refusal moves the date; anything less is retried later with the same date and key.
      if (!(error instanceof XeroPeriodLockedRefusal)) throw error;
      const refreshed = await readLockDay(true);
      if (redates >= MAX_FEE_REDATES || !isOnOrBeforeXeroLock(plan.documentDate, refreshed)) {
        throw new StripeXeroPostingStop(STRIPE_XERO_POSTING_CODES.lockUnexplained, `Xero refused this Stripe fee dated ${plan.documentDate} as in a locked period, and its lock date (${refreshed ?? "none read"}) does not explain it after ${redates} re-date(s). Check the lock dates in Xero, then press Retry.`);
      }
      lockDay = refreshed;
      plan = planStripeFeeDocument({ feeCents, stripeDate, lockDay });
      redates += 1;
    }
  }

  const role = plan.kind === "SPEND" ? STRIPE_XERO_POSTING_ROLES.feeSpend : STRIPE_XERO_POSTING_ROLES.feeReceive;
  const documentDate = created.date ?? plan.documentDate;
  const facts = {
    stripeId: evidence.id, stripeDate, documentDate, redated: documentDate !== stripeDate, lockDay: documentDate !== stripeDate ? lockDay : null,
    amountCents: plan.amountCents, kind: plan.kind, bankAccountCode, accountCode: feesAccountCode,
    taxCategory: tax.category, taxType: lineTax.lineTax.taxType ?? null, taxAmountCents: tax.taxAmountCents, claimsInputGst: tax.claimsInputGst,
    // An adopted document's body is Xero's, not one this run sent, so no hash is claimed for it.
    payloadHash: sentBody === null ? null : buildXeroPayloadHash(sentBody), adopted: existing !== null,
  };
  await completeXeroSyncOperation(claim, {
    status: "SUCCEEDED",
    responsePayload: { ...facts, bankTransaction: created },
    xeroObjectType: "BANK_TRANSACTION",
    xeroObjectId: created.bankTransactionId,
    extraLinks: [{ localModel: STRIPE_XERO_POSTING_LOCAL_MODEL, localId: posting.id, xeroObjectType: "BANK_TRANSACTION", xeroObjectId: created.bankTransactionId, role, metadata: facts }],
  });
}

async function postTransfer(claim: XeroOperationClaim, payload: StripeXeroPostingPayload, posting: Posting): Promise<void> {
  const isReturn = payload.queueType === XERO_OUTBOX_STRIPE_PAYOUT_RETURN_TYPE;
  // A payout's posting names the payout; a return's names the failure, whose evidence names the payout.
  const payoutId = isReturn
    ? (await prisma.stripeBalanceTransactionEvidence.findUniqueOrThrow({ where: { id: posting.stripeId }, select: { payoutId: true } })).payoutId
    : posting.stripeId;
  if (!payoutId) throw new Error(`Stripe balance transaction ${posting.stripeId} names no payout, so its return was not sent.`);
  const payout = await prisma.stripePayout.findUniqueOrThrow({ where: { id: payoutId } });
  // Re-read at send: a payout Stripe failed before its transfer was sent sends nothing, and gets no return.
  if (!isReturn && (payout.status === "FAILED" || payout.status === "CANCELED")) {
    await cancelOperation(claim, STRIPE_XERO_POSTING_CODES.payoutFailed, `Stripe reports payout ${payout.id} as ${payout.status.toLowerCase()} before its transfer was sent, so nothing was sent to Xero.`);
    return;
  }
  const stripeDate = calendarDateOfDateOnlyInstant(requireInstant(posting.stripeDate));
  const [stripeBank, payoutBank] = [await requiredCode("stripeBankAccount", "Stripe Bank Account"), await requiredCode("memberReceiptsBankAccount", "Stripe Payouts Bank Account")];
  const transfer: XeroBankTransferInput = {
    fromBankAccountCode: isReturn ? payoutBank : stripeBank,
    toBankAccountCode: isReturn ? stripeBank : payoutBank,
    amountCents: posting.amountCents,
    date: stripeDate,
    reference: stripeXeroReference(posting.stripeId, stripeDate),
  };

  // A transfer an earlier, unanswered try made is adopted first, whatever the lock says now: a read posts nothing.
  const existing = adoptable(
    await findXeroBankTransfersByReference(transfer.reference, { workflow: WORKFLOW }),
    (doc) => doc.amountCents === transfer.amountCents && doc.fromBankAccountCode === transfer.fromBankAccountCode && doc.toBankAccountCode === transfer.toBankAccountCode,
    transfer.reference,
  );
  let created = existing;
  if (!created) {
    // Always past the cache: a Retry of a held payout must see the lock as Xero has it now.
    const lockDay = await readLockDay(true);
    if (!planStripePayoutSend({ stripeDate, lockDay }).send) throw heldForLock(stripeDate, lockDay);
    if (!(await checkpointDocumentDate(claim, payload.queueType, stripeDate))) return;
    const correlationKey = isReturn ? stripeXeroCorrelationKeys.payoutReturn(payoutId, posting.stripeId) : stripeXeroCorrelationKeys.payout(payoutId);
    try {
      created = await createXeroBankTransfer(transfer, { idempotencyKey: stripeXeroIdempotencyKey(correlationKey, stripeDate), workflow: WORKFLOW, context: `Stripe payout ${payoutId}` });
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
