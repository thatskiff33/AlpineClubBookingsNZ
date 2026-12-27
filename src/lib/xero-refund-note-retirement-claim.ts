import { PaymentSource, type Prisma } from "@prisma/client";

import { BANK_REFUND_VOID_FOLLOW_UP_TASK_WHERE, bankRefundVoidFollowUpOccurrenceKey, bankRefundVoidPickKeyPrefix } from "@/lib/bank-refund-void-follow-up-key";
import {
  BANK_REFUND_VOID_MARKER_KEY,
  CARD_REFUND_VOID_ASKED_AGAIN_KEY,
  CARD_REFUND_VOID_SETTLED_KEY,
  CARD_REFUND_VOID_SHARE_KEY,
  readBankRefundVoidMarker,
  readCardRefundVoidSettledCents,
  readRefundNoteLinkRecordedCents,
  type BankRefundVoidMarkerOutcome,
} from "@/lib/bank-refund-void-marker";
import { ManualBookingPaymentError } from "@/lib/manual-booking-payment-error";
import { providerAmountToCents } from "@/lib/money-provider-amount";
import { exactPrefix } from "@/lib/prisma-exact-prefix";
import { resolveRefundNoteEligibleCash } from "@/lib/refund-note-eligible-cash";
import { readRefundRequestIdFromPayload, REFUND_REQUEST_CREDIT_NOTE_ROLE } from "@/lib/refund-request-credit-note";
import { compareOrdinal } from "@/lib/ordinal-order";
import { rerunnableOperationWhere } from "@/lib/xero-active-operation-statuses";
import { ACCOUNT_CREDIT_NOTE_ROLE } from "@/lib/xero-booking-credit-note-link-roles";
import { asRecord } from "@/lib/xero-json";
import { readRetiredNotFoundInXero, RETIRED_NOT_FOUND_IN_XERO_KEY } from "@/lib/xero-missing-refund-note";
import { XERO_OUTBOX_MODIFICATION_ACCOUNT_CREDIT_NOTE_TYPE } from "@/lib/xero-operation-outbox-payload";
import { findBlockingRefundCreditNoteOperationId } from "@/lib/xero-refund-note-link-repair";
import {
  isRefundCreditNoteLinkCancelledInXero,
  isRefundNoteLinkOf,
  judgedRefundNoteReading,
  readRefundCreditNoteLinkStatus,
  readRefundNoteLinks,
  recordedRefundNoteAmountCents,
  REFUND_NOTE_SNAPSHOT_AT_KEY,
  refundNoteIdSets,
  refundRequestOwnNotes,
  xeroCreditNoteSnapshotMetadata,
} from "@/lib/xero-refund-note-status";
import { paymentRefundNoteCreateRowsWhere, readResolvedRefundCreditNoteCoverage, sumRefundCreditNoteCoverageCents } from "@/lib/xero-resolved-in-xero-fences";
import { linkReviewTaskId, queuedReviewTaskId } from "@/lib/xero-review-task-key";
import { upsertXeroObjectLink } from "@/lib/xero-sync";

/**
 * #5678 (`INV-PAY-186`): WHAT AN UNDO ASKS AND CLAIMS OF A RETIRED REFUND NOTE, INSIDE ITS CALLER'S TRANSACTION. Shared
 * by its two writers, so neither can drift: the completion that closes a "Refund to re-confirm"
 * (`recordBankRefundVoidAnswerInTransaction`) and the restore of the links no follow-up holds
 * (`undoRefundNoteRetirement`). Both hold `lock(1)`, then the Payment row; the link row is taken last, by the claim.
 */

/** A note's link as the retirement and its undo read it. */
const STORED_REFUND_NOTE_LINK_SELECT = {
  id: true, localModel: true, localId: true, xeroObjectType: true, xeroObjectId: true, xeroObjectNumber: true,
  role: true, active: true, metadata: true, createdAt: true,
} as const satisfies Prisma.XeroObjectLinkSelect;

export type StoredRefundNoteLink = Prisma.XeroObjectLinkGetPayload<{ select: typeof STORED_REFUND_NOTE_LINK_SELECT }>;

type Db = Prisma.TransactionClient;

/** Every row of the note bar account-credit ones (#4347), active or not, as stored now. */
export async function storedRefundNoteLinks(creditNoteId: string, db: Pick<Db, "xeroObjectLink">): Promise<StoredRefundNoteLink[]> {
  return db.xeroObjectLink.findMany({
    where: { xeroObjectType: "CREDIT_NOTE", xeroObjectId: creditNoteId, role: { not: ACCOUNT_CREDIT_NOTE_ROLE } },
    orderBy: { id: "asc" }, select: STORED_REFUND_NOTE_LINK_SELECT,
  });
}

/** Whether a link is still as a retirement left it: marked, and DELETED, which no reading of Xero's has overtaken. */
export function isStandingRetirement(link: { metadata: unknown }): boolean {
  return readRetiredNotFoundInXero(link.metadata) !== null && readRefundCreditNoteLinkStatus(link.metadata) === "DELETED";
}

/** How a sentence names a retired note: by its number, never its id. */
export function retiredNoteName(number: string | null): string {
  return number ? `Credit note ${number}` : "This credit note";
}

/** The refusal of an undo whose retirement no longer stands: undone already, or overtaken by a void Xero recorded. */
export function retirementNotStandingMessage(link: { xeroObjectNumber: string | null; metadata: unknown } | null): string {
  if (link && readRetiredNotFoundInXero(link.metadata)) {
    return `${retiredNoteName(link.xeroObjectNumber)} has since been voided in Xero, so its retirement cannot be undone. Nothing was changed.`;
  }
  return `${retiredNoteName(link?.xeroObjectNumber ?? null)} is not retired here, or its retirement was already undone. Nothing was changed. Refresh the page. If the payment's refunded total looks wrong, open the booking and use Sync from Xero now.`;
}

/** The refusal of an undo that lost a link to another writer. */
export function changedWhileUndoingMessage(number: string | null): string {
  return `${retiredNoteName(number)} changed while its retirement was being undone, so nothing was changed. Refresh the page and try again.`;
}

/** The refusal while a create queued, running or failed and retryable could make a second note for the refund. */
function noteWaitingMessage(where: string, number: string | null): string {
  return `Another credit note for ${where} is waiting to be made in Xero, or its attempt failed and can be retried. Let it finish, or settle it on the Xero operations page, then undo the retirement of ${number ?? "this credit note"}. Nothing was changed.`;
}

/** What each answer already recorded on a retired note's link says replaced it; an answer absent here replaced nothing. */
const REPLACED_BY_ANSWER: Partial<Record<BankRefundVoidMarkerOutcome, string>> = {
  "fresh-note": "an officer had a new credit note made for its refund",
  "recorded-in-xero": "an officer recorded another credit note for its refund",
  spare: "this payment's other credit notes already cover its refunds",
};

function refuse(message: string): never {
  throw new ManualBookingPaymentError(message, 409);
}

/** The follow-ups a note's retirement (or void) raised on one payment that no undo has closed, picks included. */
export async function followUpsOfRetiredNote(db: Pick<Db, "manualRefundTask">, paymentId: string, creditNoteId: string) {
  return db.manualRefundTask.findMany({
    where: {
      paymentId, kind: BANK_REFUND_VOID_FOLLOW_UP_TASK_WHERE.kind,
      OR: [
        { occurrenceKey: bankRefundVoidFollowUpOccurrenceKey(paymentId, creditNoteId) },
        { occurrenceKey: exactPrefix(bankRefundVoidPickKeyPrefix(paymentId, creditNoteId)) },
      ],
    },
    orderBy: { id: "asc" }, select: { id: true, status: true, amountCents: true },
  });
}

/** The refund a link records for its note: the row that raised it included for a payment's own note, else its stored total. */
export async function retiredLinkFigureCents(
  db: Pick<Db, "xeroSyncOperation">, link: Pick<StoredRefundNoteLink, "localModel" | "localId" | "xeroObjectType" | "xeroObjectId" | "role" | "metadata">,
): Promise<number | null> {
  const recorded = isRefundNoteLinkOf(link) ? await recordedRefundNoteAmountCents(link.localId, link, db) : readRefundNoteLinkRecordedCents(link.metadata);
  return recorded ?? providerAmountToCents(asRecord(link.metadata)?.total as number | null | undefined);
}

/**
 * What a booking change's note was replaced by, if anything: `"recorded"`, a newer note on the change, or `"waiting"`, a
 * create that could still make one. An edit's own note and a review task's share stand side by side on one change
 * (#3791), so only a note of the SAME scope replaces it. A queued retry needs no look of its own: the create it retries
 * is still failed and retryable, so it is found here, and that row is the one that names the scope.
 */
async function bookingChangeNoteReplacement(db: Db, link: StoredRefundNoteLink, since: Date): Promise<"recorded" | "waiting" | null> {
  const { localModel, localId, xeroObjectType, xeroObjectId, role } = link;
  const scope = linkReviewTaskId(link);
  const newer = await db.xeroObjectLink.findMany({
    where: { localModel, localId, xeroObjectType, role, active: true, xeroObjectId: { not: xeroObjectId }, createdAt: { gte: since } },
    select: { metadata: true },
  });
  if (newer.some((other) => linkReviewTaskId(other) === scope)) return "recorded";
  const creates = await db.xeroSyncOperation.findMany({
    where: {
      direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", localModel, localId,
      AND: [rerunnableOperationWhere(), { OR: [{ xeroObjectId: null }, { xeroObjectId: { not: xeroObjectId } }] }],
    },
    select: { queueType: true, requestPayload: true },
  });
  // The change's account-credit note shares the anchor and records no refund.
  return creates.some((row) => row.queueType !== XERO_OUTBOX_MODIFICATION_ACCOUNT_CREDIT_NOTE_TYPE && queuedReviewTaskId(row) === scope) ? "waiting" : null;
}

/** Whether a live note, or one an officer resolved by hand, was recorded on the payment since the retirement. */
async function newerPaymentNote(db: Db, paymentId: string, since: Date): Promise<boolean> {
  const live = (await refundNoteIdSets(paymentId, db)).live;
  const newerLink = await db.xeroObjectLink.findFirst({
    where: { id: { in: (await readRefundNoteLinks(paymentId, db)).filter((other) => live.has(other.xeroObjectId)).map((other) => other.id) }, createdAt: { gte: since } }, select: { id: true },
  });
  if (newerLink) return true;
  return (await db.xeroSyncOperation.findFirst({ where: { ...paymentRefundNoteCreateRowsWhere(paymentId), manuallyResolvedAt: { gte: since } }, select: { id: true } })) !== null;
}

/** On a card payment, the refunds a refund note may answer; null for a bank payment, whose refund detail is that figure. */
async function cardCashCents(db: Db, paymentId: string): Promise<number | null> {
  const payment = await db.payment.findUnique({ where: { id: paymentId }, select: { id: true, bookingId: true, refundedAmountCents: true, source: true } });
  return payment?.source === PaymentSource.STRIPE ? (await resolveRefundNoteEligibleCash(payment, db)).eligibleCashCents : null;
}

/**
 * Refuses an undo of a note that was REPLACED since it was retired, or whose refund someone has settled another way:
 * counting it again would record one refund twice. Read by both writers under their locks, and unlocked beforehand so an
 * officer hears it before anything moves. `completingTaskId` is the follow-up the caller is closing in this transaction.
 */
export async function refuseReplacedRetiredNote(
  db: Db,
  input: { link: StoredRefundNoteLink; amountCents: number; completingTaskId?: string },
): Promise<void> {
  const { link } = input;
  const name = retiredNoteName(link.xeroObjectNumber);
  const replaced = (because: string) => refuse(`${name} was replaced after it was retired: ${because}. Counting it again would record one refund twice, so nothing was changed.`);
  const retiredAt = readRetiredNotFoundInXero(link.metadata)?.retiredAt;
  // A retirement moves the payment's pointer to an OLDER live note, so only a note recorded since it replaced this one.
  const since = retiredAt ? new Date(retiredAt) : link.createdAt;

  if (link.localModel !== "Payment") {
    const replacement = await bookingChangeNoteReplacement(db, link, since);
    if (replacement === "recorded") replaced("another credit note was recorded for the same booking change");
    if (replacement === "waiting") refuse(noteWaitingMessage("this booking change", link.xeroObjectNumber));
    return;
  }

  const paymentId = link.localId;
  const answer = readBankRefundVoidMarker(link.metadata)?.outcome;
  const answeredWith = answer && REPLACED_BY_ANSWER[answer];
  if (answeredWith) replaced(answeredWith);
  if (readCardRefundVoidSettledCents(link.metadata) > 0) replaced("an officer answered for part of its refund with another credit note");

  const followUps = (await followUpsOfRetiredNote(db, paymentId, link.xeroObjectId)).filter((task) => task.id !== input.completingTaskId);
  if (followUps.some((task) => task.status === "DISMISSED")) {
    refuse(`An officer answered that the club keeps the refund ${name} recorded. Put that item back on the queue on the refund list first, then undo the retirement. Nothing was changed.`);
  }
  if (followUps.some((task) => task.status !== "OPEN")) replaced("its refund was re-confirmed with another credit note");

  // A create still queued, running or replayable could raise a second note for the refund. A cancelled note cannot be raised again.
  const cancelledNoteIds = [...new Set([link.xeroObjectId, ...(await refundNoteIdSets(paymentId, db)).cancelled])];
  if (await findBlockingRefundCreditNoteOperationId(paymentId, db, { ignoreXeroObjectIds: cancelledNoteIds })) {
    refuse(noteWaitingMessage("this payment", link.xeroObjectNumber));
  }

  if (link.role === REFUND_REQUEST_CREDIT_NOTE_ROLE) {
    const refundRequestId = readRefundRequestIdFromPayload(link.metadata);
    if (refundRequestId && (await refundRequestOwnNotes(paymentId, refundRequestId, db)).live) replaced("its refund request has another credit note");
    return;
  }

  const resolved = await readResolvedRefundCreditNoteCoverage(paymentId, db);
  if (resolved.unreadableOperationIds.length > 0) refuse("Refund-note coverage could not be read. Resolve the Xero operation before undoing. Nothing was changed.");
  const detail = await db.paymentTransaction.aggregate({ where: { paymentId }, _sum: { refundedAmountCents: true } });
  // What the note's own open follow-ups took back out of the records goes back with the undo.
  const cashCents = Math.max(0, detail._sum.refundedAmountCents ?? 0) + followUps.reduce((sum, task) => sum + Math.max(0, task.amountCents ?? 0), 0);
  if (cashCents > 0) {
    const coveredElsewhereCents = await sumRefundCreditNoteCoverageCents(paymentId, resolved, db);
    const withThisCents = coveredElsewhereCents + input.amountCents;
    if (withThisCents > cashCents) replaced("with it, this payment's credit notes would come to more than was refunded");
    // A card payment's refund detail also holds what went back as account credit, which no refund note answers. Above the
    // cash alone, a note recorded since the retirement replaced this one; with none, the cover stood that way before it.
    const cardCents = await cardCashCents(db, paymentId);
    if (cardCents === null || withThisCents <= cardCents) return;
  }
  // Or no refund on the payment's own records to measure against (one known only from its note): any later note replaced it.
  if (await newerPaymentNote(db, paymentId, since)) replaced("another credit note was recorded for this payment");
}

/** What the retirement, and the void follow-ups that read it as one, wrote on a link: all of it goes with the retirement. */
const RETIREMENT_KEYS = [
  RETIRED_NOT_FOUND_IN_XERO_KEY, "status", REFUND_NOTE_SNAPSHOT_AT_KEY,
  BANK_REFUND_VOID_MARKER_KEY, CARD_REFUND_VOID_SHARE_KEY, CARD_REFUND_VOID_SETTLED_KEY, CARD_REFUND_VOID_ASKED_AGAIN_KEY,
];

/**
 * THE CLAIM of an undo on one link, and the only statement that lifts a retirement. One guarded update takes off the
 * marker and the stored DELETED, so a second undo, or one a real void overtook, finds no row and refuses. The caller
 * writes the live reading through `upsertXeroObjectLink` next, in the same transaction, so no reader ever sees the row
 * with no status.
 */
export async function claimRetiredRefundNoteLink(tx: Pick<Db, "$executeRaw">, link: StoredRefundNoteLink): Promise<void> {
  const claimed = await tx.$executeRaw`
    UPDATE "XeroObjectLink"
    SET "metadata" = "metadata" - ${RETIREMENT_KEYS}::text[]
    WHERE "id" = ${link.id} AND upper(btrim("metadata" ->> 'status')) = 'DELETED'
      AND jsonb_typeof("metadata" -> ${RETIRED_NOT_FOUND_IN_XERO_KEY}::text) = 'object'`;
  if (claimed !== 1) refuse(changedWhileUndoingMessage(link.xeroObjectNumber));
}

/**
 * A pick of a note several refunds share was just undone, and others are still open: take off the note's "picked in
 * full" (or "answered") marker, which stopped being true when that pick's key was freed. Should the undo go no further
 * (a crash, a void in Xero, another answer to the refunds left), the freed refund is offered to pick again on Stuck
 * States, never counted with no note and no way to ask about it. Caller holds `lock(1)` and the Payment row.
 */
export async function reopenRetiredNoteForPicks(tx: Pick<Db, "$executeRaw">, link: StoredRefundNoteLink): Promise<void> {
  await tx.$executeRaw`
    UPDATE "XeroObjectLink" SET "metadata" = "metadata" - ${BANK_REFUND_VOID_MARKER_KEY}::text WHERE "id" = ${link.id}`;
}

/** The live reading an undo writes back on a link: what the checks passed (`VerifiedHandMadeRefundNote`). */
export interface LiveRefundNoteReading { creditNoteNumber: string; status: string; total: number; updatedDateUTC: string | null }

/** The retired links an undo writes in one transaction, in one fixed order: a payment's own first, then the rest (`INV-LOCK-002`). */
export function inRestoreOrder(links: readonly StoredRefundNoteLink[]): StoredRefundNoteLink[] {
  const rank = (link: StoredRefundNoteLink) => (link.localModel === "Payment" ? 0 : 1);
  return [...links].sort((a, b) => rank(a) - rank(b) || compareOrdinal(a.localModel, b.localModel) || compareOrdinal(a.localId, b.localId) || compareOrdinal(a.role, b.role));
}

/**
 * Restore one retired link no follow-up is named on: claim it, then write the live reading through the funnel. It keeps
 * the figures and owner it was recorded with. Where the retirement moved a bank payment's pointer to another note, this
 * one stands beside that as a note per refund, so neither turns the other off.
 */
export async function restoreRetiredRefundNoteLink(tx: Db, link: StoredRefundNoteLink, note: LiveRefundNoteReading): Promise<void> {
  await claimRetiredRefundNoteLink(tx, link);
  const payment = isRefundNoteLinkOf(link) ? await tx.payment.findUnique({ where: { id: link.localId }, select: { source: true, xeroRefundCreditNoteId: true } }) : null;
  const pointsElsewhere = payment !== null && payment.source !== "STRIPE" && payment.xeroRefundCreditNoteId !== null && payment.xeroRefundCreditNoteId !== link.xeroObjectId;
  const metadata = {
    ...xeroCreditNoteSnapshotMetadata({ status: note.status, total: note.total, updatedDateUTC: note.updatedDateUTC }),
    ...(pointsElsewhere ? { perDelta: true } : {}),
  };
  const written = await upsertXeroObjectLink({
    localModel: link.localModel, localId: link.localId, xeroObjectType: link.xeroObjectType, xeroObjectId: link.xeroObjectId, xeroObjectNumber: note.creditNoteNumber,
    role: link.role, active: true, metadata, mergeMetadata: true,
  }, { store: tx });
  if (!written.active || isRefundCreditNoteLinkCancelledInXero(written.metadata) || judgedRefundNoteReading(metadata, written).stale) {
    refuse(changedWhileUndoingMessage(link.xeroObjectNumber));
  }
}

/**
 * Restore the retired links no follow-up is named on, together: every one is asked whether it was replaced before any is
 * written. `completingTaskId` is the follow-up the caller is closing beside them, which replaced nothing.
 */
export async function restoreRetiredRefundNoteLinks(
  tx: Db, links: readonly StoredRefundNoteLink[], note: LiveRefundNoteReading & { amountCents: number }, completingTaskId?: string,
): Promise<void> {
  for (const link of links) await refuseReplacedRetiredNote(tx, { link, amountCents: note.amountCents, completingTaskId });
  for (const link of inRestoreOrder(links)) await restoreRetiredRefundNoteLink(tx, link, note);
}
