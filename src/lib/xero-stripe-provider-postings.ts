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
 * switch, never M8's journal switch; written only by
 * `stripe-xero-posting-settings.ts`): no row or no start date, and nothing is
 * queued. Off for every club while the capture gate is closed
 * (`stripe-xero-posting-release.ts`): `readStripeXeroPostingSwitch` then answers
 * "off" whatever the row holds, and both steps below read the switch only
 * through it. It never changes the journal, a member's balance, a booking, a
 * payment or any other Xero document.
 *
 * TWO STEPS, NEITHER HOLDING A XERO CALL INSIDE A TRANSACTION (`INV-INT-003`):
 *
 * 1. `enqueueStripeXeroPostings`, a payments-cron task after M8's sweep. For
 *    each eligible fact with no posting record (the one reader of eligibility,
 *    `stripe-xero-posting-eligibility.ts`, which the settings preview shares),
 *    one short transaction inserts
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
import type { Prisma, StripeXeroPostingKind } from "@prisma/client";
import { loadClubTaxSchedule } from "@/lib/club-tax-settings";
import { calendarDateOfDateOnlyInstant, dateOnlyInstantOf, requireCalendarDate, requireInstant, type CalendarDate } from "@/lib/club-time";
import { formatDateOnly } from "@/lib/date-only";
import { readStripeFeeInputGstCents } from "@/lib/member-money";
import { prisma } from "@/lib/prisma";
import { formatCentsPlain } from "@/lib/utils";
import { isPrismaUniqueConstraintError } from "@/lib/prisma-errors";
import {
  missingStripeXeroPrerequisites,
  readEligibleStripeXeroFacts,
  readStripeXeroPostingPrerequisites,
  type StripeXeroPosterAccountKey,
  type StripeXeroPostingFact,
} from "@/lib/stripe-xero-posting-eligibility";
import { stripeXeroPostingReleased } from "@/lib/stripe-xero-posting-release";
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
  stripeTransferMatches,
  stripeXeroCancelReason,
  stripeXeroCorrelationKeys,
  stripeXeroIdempotencyKey,
  stripeXeroReference,
  type StripeXeroCancel,
} from "@/lib/stripe-xero-posting-plan";
import {
  STRIPE_XERO_HELD_WHILE_ON,
  STRIPE_XERO_POSTING_CODES,
  STRIPE_XERO_POSTING_LOCAL_MODEL,
  STRIPE_XERO_POSTING_ROLES,
  STRIPE_XERO_QUEUE_TYPES,
  STRIPE_XERO_WHILE_OFF,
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
import { assertXeroLineTaxSentToJudgedOrganisation, resolveXeroCategoryLineTax } from "@/lib/xero-tax-category-mappings";
import { xeroTaxRenderingOf } from "@/lib/xero-tax-rendering";

/** The id of the one `StripeXeroPostingSettings` row. */
export const STRIPE_XERO_POSTING_SETTINGS_ID = "default";
const WORKFLOW = "stripeXeroPostings";

// ---------------------------------------------------------------------------
// The switch
// ---------------------------------------------------------------------------

export type StripeXeroPostingSwitch =
  | { enabled: false }
  | { enabled: true; postFrom: string; stripeContactId: string | null };

/**
 * Off unless the row exists and names a start date: the start date is the
 * switch. Off for every club, whatever the row says, until the recorded Xero
 * sandbox capture releases posting (`stripe-xero-posting-release.ts`): the
 * enqueue pass and the handler read the switch only here, so a start date set
 * by any other route queues nothing and cancels what is queued.
 */
export async function readStripeXeroPostingSwitch(db: StripeXeroPostingSettingsDb = prisma): Promise<StripeXeroPostingSwitch> {
  if (!stripeXeroPostingReleased()) return { enabled: false };
  const { postFrom, stripeContactId } = await readStoredStripeXeroPostingSettings(db);
  return postFrom === null ? { enabled: false } : { enabled: true, postFrom, stripeContactId };
}

type StripeXeroPostingSettingsDb = Pick<Prisma.TransactionClient, "stripeXeroPostingSettings">;

/**
 * The row as stored, whatever the release says: the one decoding of it. Only
 * the settings module (`stripe-xero-posting-settings.ts`) acts on this; whether
 * anything posts is `readStripeXeroPostingSwitch`'s to say.
 */
export async function readStoredStripeXeroPostingSettings(db: StripeXeroPostingSettingsDb = prisma): Promise<{ postFrom: CalendarDate | null; stripeContactId: string | null }> {
  const row = await db.stripeXeroPostingSettings.findUnique({ where: { id: STRIPE_XERO_POSTING_SETTINGS_ID }, select: { postFrom: true, stripeContactId: true } });
  // A `@db.Date` column: its UTC midnight encodes the club date (INV-DATE-010).
  return { postFrom: row?.postFrom ? calendarDateOfDateOnlyInstant(requireInstant(row.postFrom)) : null, stripeContactId: row?.stripeContactId ?? null };
}

// ---------------------------------------------------------------------------
// The enqueue pass
// ---------------------------------------------------------------------------

const KIND_OF: Record<StripeXeroQueueType, StripeXeroPostingKind> = {
  [XERO_OUTBOX_STRIPE_FEE_TYPE]: "FEE",
  [XERO_OUTBOX_STRIPE_PAYOUT_TYPE]: "PAYOUT",
  [XERO_OUTBOX_STRIPE_PAYOUT_RETURN_TYPE]: "PAYOUT_RETURN",
};

/** Thrown inside the claim's transaction when the posting record already exists, so its operation rolls back too. */
class PostingAlreadyClaimed extends Error {}

/** Thrown inside the claim's transaction when posting was switched off, or the start date moved past the fact, since the pass read the switch. */
class PostingSwitchMoved extends Error {}

/**
 * Insert one fact's operation and posting record in one short transaction.
 * The record's unique key decides: a second pass, or a racing one, rolls back
 * and reports "exists". The operation's partial unique index on an active
 * correlation key can refuse the race first; that is the same answer.
 *
 * The switch is read again inside the transaction, so a save that switched
 * posting off or moved the start date past this fact during the pass claims
 * nothing more: a claim it would cancel at send rolls back and reports
 * "stopped" (`stripeXeroCancelReason`, the handler's own rule, so a payout's
 * return still queues whatever its date). A save that commits after this read
 * finds the operation queued, as one queued a moment earlier.
 */
async function claimPosting(claim: StripeXeroPostingFact): Promise<"queued" | "exists" | "stopped"> {
  const id = randomUUID();
  try {
    await prisma.$transaction(async (tx) => {
      const now = await readStripeXeroPostingSwitch(tx);
      const cancel = stripeXeroCancelReason({ queueType: claim.queueType, postFrom: now.enabled ? now.postFrom : null, stripeDate: claim.stripeDate, payoutStatus: null });
      if (cancel) throw new PostingSwitchMoved();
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
    if (error instanceof PostingSwitchMoved) return "stopped";
    if (error instanceof PostingAlreadyClaimed || isPrismaUniqueConstraintError(error)) return "exists";
    throw error;
  }
}

/**
 * While this many poster operations wait in the outbox, a pass queues nothing
 * more: a start date far back must not crowd member and booking invoices out
 * of the shared outbox and Xero's daily call limit. The backlog drains first.
 */
export const STRIPE_XERO_POSTING_BACKLOG_LIMIT = 200;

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
      /** Posting was switched off, or the start date moved later, during the pass, so it stopped claiming. */
      stoppedBySwitch: boolean;
    };

const QUEUED_SLOT_OF = {
  [XERO_OUTBOX_STRIPE_FEE_TYPE]: "fees",
  [XERO_OUTBOX_STRIPE_PAYOUT_TYPE]: "payouts",
  [XERO_OUTBOX_STRIPE_PAYOUT_RETURN_TYPE]: "payoutReturns",
} as const satisfies Record<StripeXeroQueueType, string>;

/**
 * Queue every eligible Stripe fact that has no posting record yet, up to
 * `limit` new postings. Idempotent and safe to race: the posting record's
 * unique key is the only claim, so nothing is queued twice. A kind whose
 * accounts or contact are unset queues nothing, so no operation is queued only
 * to fail; its facts are picked up by the first pass after they are set. Which
 * facts are eligible is `readEligibleStripeXeroFacts`'s to say, the reader the
 * settings preview counts with too.
 */
export async function enqueueStripeXeroPostings({ limit = 200 }: { limit?: number } = {}): Promise<StripeXeroEnqueueResult> {
  const postingSwitch = await readStripeXeroPostingSwitch();
  if (!postingSwitch.enabled) return { outcome: "disabled" };
  const pending = await pendingPostingsByKind();
  const backlogged = (["fees", "transfers"] as const).filter((kind) => pending[kind] >= STRIPE_XERO_POSTING_BACKLOG_LIMIT).map((kind) => ({ kind, pending: pending[kind] }));
  if (backlogged.length === 2) return { outcome: "backlogged", pending: pending.fees + pending.transfers };
  const postFrom = requireCalendarDate(postingSwitch.postFrom);
  const missing = missingStripeXeroPrerequisites(await readStripeXeroPostingPrerequisites(postingSwitch.stripeContactId, postFrom));
  const waiting = ([["fees", missing.fees], ["transfers", missing.transfers]] as const).filter(([, names]) => names.length > 0).map(([kind, names]) => ({ kind, missing: names }));

  const queued = { fees: 0, payouts: 0, payoutReturns: 0 };
  const skipped: Array<{ id: string; reason: string }> = [];
  let alreadyClaimed = 0;
  // A claim that finds the switch moved ends the pass: no room is left, so the reader hands over nothing more.
  let stoppedBySwitch = false;
  const { truncated } = await readEligibleStripeXeroFacts({
    postFrom,
    transfers: missing.transfers.length === 0 && pending.transfers < STRIPE_XERO_POSTING_BACKLOG_LIMIT,
    fees: missing.fees.length === 0 && pending.fees < STRIPE_XERO_POSTING_BACKLOG_LIMIT,
    room: () => (stoppedBySwitch ? 0 : limit - queued.fees - queued.payouts - queued.payoutReturns),
    take: async (fact) => {
      if (stoppedBySwitch) return;
      const claimed = await claimPosting(fact);
      if (claimed === "queued") queued[QUEUED_SLOT_OF[fact.queueType]] += 1;
      else if (claimed === "stopped") stoppedBySwitch = true;
      else alreadyClaimed += 1;
    },
    skip: (id, reason) => skipped.push({ id, reason }),
  });

  return { outcome: "queued", queued, alreadyClaimed, skipped, waiting, backlogged, truncated: truncated && !stoppedBySwitch, stoppedBySwitch };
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

/** Xero's effective lock day, or that it could not be read. */
export type StripeXeroLockRead = { state: "read"; day: string | null } | { state: "unreadable" };

/** THE one reading of the lock day: the handler sends by it and the settings preview counts by it. */
export async function readStripeXeroLock(forceRefresh = false): Promise<StripeXeroLockRead> {
  try {
    const lock = getEffectiveXeroLockDate(await getXeroLockDates(forceRefresh));
    return { state: "read", day: lock ? formatDateOnly(lock) : null };
  } catch {
    return { state: "unreadable" };
  }
}

/** The lock day to send by: null when none is set or it could not be read (Xero then enforces its own lock). */
async function readLockDay(forceRefresh: boolean): Promise<string | null> {
  const lock = await readStripeXeroLock(forceRefresh);
  return lock.state === "read" ? lock.day : null;
}

/** A mapped account code the poster cannot run without, named by the mapping registry's own label. */
async function requiredCode(key: StripeXeroPosterAccountKey, why = ""): Promise<string> {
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
    // Stored, and shown beside Retry after the switch may have changed, so it carries both answers.
    `Period locked: this Stripe payout is dated ${stripeDate} and Xero is locked to ${lockDay ?? "a date the app could not read"}, so it was not sent. While posting is on: ${STRIPE_XERO_HELD_WHILE_ON} ${STRIPE_XERO_WHILE_OFF}`,
    { stripeDate, lockDay },
  );
}
