// The token store, not the `@/lib/xero` facade: this module sits in the
// payment-recovery cron's import graph, and the facade drags the whole Xero SDK
// into every route that imports that cron.
import { isXeroConnected } from "@/lib/xero-token-store";
import {
  enqueueXeroRefundCreditNoteOperation,
  kickQueuedXeroOutboxOperationsIfConnected,
} from "@/lib/xero-operation-outbox";
import { lateCaptureNotableRefundCents, readLateCaptureXeroReceipt } from "@/lib/late-capture-xero-receipt";
import { logAudit } from "@/lib/audit";
import logger from "@/lib/logger";
import { ADDITIONAL_ASK_INTENT_TYPE } from "@/lib/ordinary-ask-request";
import { lateCaptureRefundPaymentIntentId } from "@/lib/payment-recovery-keys";
import { prisma } from "@/lib/prisma";
import {
  classifyLateCaptureCardNote,
  readLateCaptureCardNotes,
  readLateCaptureCardNotesInXero,
} from "@/lib/late-capture-card-notes-in-xero";
import { xeroDocumentDateFromInstant } from "@/lib/xero-provider-dates";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import type { Prisma } from "@prisma/client";
import type { ClubTimeZone } from "@/lib/club-time";
import { findLateCaptureRefundPaidAnotherWayCloses, type LateCaptureRefundPaidAnotherWay } from "@/lib/late-capture-paid-another-way";
import { paidAnotherWayCloseXeroNote } from "@/lib/manual-refund-task-settlement-rules";
import { paidAnotherWayCloseNoteRowsWhere } from "@/lib/card-refund-paid-another-way-cash";
import { readLateCaptureCardRefunds, readLateCaptureNotableRefunds, sumLateCaptureNotedCents } from "@/lib/late-capture-note-room";
import { cardRefundIdOfNoteRow, cardRefundNoteCutoverSeconds, madeSinceCardRefundNoteCutover, planLateCaptureCardNotes } from "@/lib/card-refund-own-note-share";
import { readBankRefundVoidMarker } from "@/lib/bank-refund-void-marker";
import { paymentIdsWithVoidedNote, type CardRefundVoidHolder } from "@/lib/card-refund-void-hold";
import { readPaymentVoids } from "@/lib/card-refund-void-cover";

/**
 * #1350 / #3639 / #3635: the Xero correction that follows a refund of a late
 * capture on a cancelled booking, whoever issued the refund - the webhook
 * automatically, the treasurer's approval, the recovery cron replaying that
 * approval, a dashboard refund's `charge.refunded`, or the kept invoice's
 * credit-back once its receipt is in Xero.
 *
 * ONE SIZING, PER CAPTURE (round-3 R4): the capture's own succeeded refunds
 * (`PaymentRefund.stripePaymentIntentId`), capped at what its receipt recorded
 * (#4383, `lateCaptureNotableRefundCents`), less the refund notes already
 * raised for THIS capture (`sumLateCaptureNotedCents`, read from the
 * `paymentIntentId` each such note records). So a replay, a re-keep or a
 * PARTIAL retry of the receipt asks for nothing already noted, whatever else on
 * the payment is uncovered, and a receipt capped at its invoice's room is
 * never noted above what it recorded. The enqueue then caps it against the
 * payment as a whole.
 *
 * Only when there is something to correct: THIS capture has a Xero receipt the
 * app recorded (`readLateCaptureXeroReceipt`, review F2) - its kept-capture
 * invoice, its own receipt, or its change's released supplementary invoice. Never read from
 * `payment.xeroInvoiceId`: for a late capture that is the pre-cancel invoice the
 * cancel already cleared. Dated the day the latest refund left Stripe (R3), so
 * a refund credited back later lands in the period the payout does.
 *
 * NEVER THROWS. The money has already gone back to the member when this runs,
 * and a Xero outage must not undo or replay that. It says what it did (#3635
 * N4) so a caller reporting to an operator claims no note it did not queue:
 * `queued`, `nothing-owed` (no receipt, or every refunded cent already noted),
 * `awaiting-officer` (#6010, `INV-ADDPAY-069`: a note on its payment was voided
 * or retired, so nothing is left to ask for here until an officer answers),
 * `none-needed` (the same, but the officer answered that none is needed), or
 * `failed` (logged; the note must be raised by hand).
 *
 * #4312 (`INV-ADDPAY-047`): ON A BANK-TRANSFER PAYMENT the same ask is split
 * (`planLateCaptureCardNotes`): each refund made since the cutover gets its
 * own note, keyed on it (`cardRefundId`) and naming the capture, so the
 * single-note branch never folds it; older refunds keep the one note for the
 * capture they always had.
 */
export type LateCaptureNoteResult = "queued" | "nothing-owed" | "awaiting-officer" | "none-needed" | "failed";

export async function noteLateCaptureRefunds(params: {
  paymentId: string;
  paymentIntentId: string;
}): Promise<LateCaptureNoteResult> {
  const { paymentId, paymentIntentId } = params;
  try {
    const notable = await readLateCaptureNotableRefunds(prisma, paymentId, paymentIntentId);
    if (!notable) return "nothing-owed";
    const counted = notable.refunds;
    const askCents = notable.notableCents - (await sumLateCaptureNotedCents(prisma, paymentId, paymentIntentId));
    if (askCents <= 0) return (await voidedCaptureNoteResult(paymentId, paymentIntentId)) ?? "nothing-owed";
    const clubZone = await readClubTimeZoneOutsideRequest();
    const dayOf = (refunds: typeof counted) =>
      xeroDocumentDateFromInstant(refunds.map((refund) => refund.stripeCreatedAt ?? refund.createdAt).reduce((max, at) => (at > max ? at : max)), clubZone);
    const plan = await planLateCaptureAsk(paymentId, paymentIntentId, counted, askCents);
    const asks = [
      ...plan.own.map((ask) => ({ cents: ask.askCents, refunds: counted.filter((refund) => refund.stripeRefundId === ask.stripeRefundId), cardRefundId: ask.stripeRefundId })),
      ...(plan.legacyAskCents > 0 ? [{ cents: plan.legacyAskCents, refunds: plan.legacy, cardRefundId: undefined }] : []),
    ];
    let queuedAny = false;
    let refused = false;
    const heldBy = new Set<CardRefundVoidHolder>(); // #6010 (`INV-ADDPAY-069`): its note was voided or retired, and an officer decides.
    for (const ask of asks) {
      const queued = await enqueueXeroRefundCreditNoteOperation(paymentId, ask.cents, {
        refundMethod: "card",
        paymentIntentId,
        documentDate: dayOf(ask.refunds),
        ...(ask.cardRefundId ? { cardRefundId: ask.cardRefundId } : {}),
      });
      if (queued.queueOperationId) queuedAny = true;
      // A refusal over an unreadable hand-resolved note is logged by the
      // enqueue and wants the note raised by hand; anything else is covered.
      else if ("resolvedInXeroOperationId" in queued && queued.resolvedInXeroOperationId) refused = true;
      else if ("heldBy" in queued && queued.heldBy) heldBy.add(queued.heldBy);
    }
    if (!queuedAny) return refused ? "failed" : heldBy.has("officer") ? "awaiting-officer" : heldBy.has("none-needed") ? "none-needed" : "nothing-owed";
    if (await isXeroConnected()) {
      await kickQueuedXeroOutboxOperationsIfConnected({ limit: 1 });
    }
    return "queued";
  } catch (err) {
    logger.error(
      { err, paymentId, paymentIntentId },
      "Failed to queue the corrective Xero refund credit note for a late capture on a cancelled booking",
    );
    return "failed";
  }
}

/**
 * #6010: what stands of THIS capture's voided or retired notes: one waits for
 * an officer, one still holds money an officer said needs no note, or null. The
 * gap is shared newest void first, so another voided note may hold all of it:
 * while any in its pool does, this one is not answered either. A bank
 * transfer's voided card note has its own follow-up (`INV-ADDPAY-042`).
 */
async function voidedCaptureNoteResult(paymentId: string, paymentIntentId: string): Promise<"awaiting-officer" | "none-needed" | null> {
  if (!(await paymentIdsWithVoidedNote(prisma, [paymentId])).has(paymentId)) return null;
  const payment = await prisma.payment.findUnique({ where: { id: paymentId }, select: { source: true } });
  if (payment?.source !== "STRIPE") return null;
  const notes = (await readPaymentVoids(prisma, paymentId))?.notes ?? [];
  const waitingPools = new Set(notes.filter((note) => note.awaitingOfficerCents > 0).map((note) => note.paidAnotherWayTaskId));
  const own = notes.filter((note) => note.paymentIntentId === paymentIntentId);
  if (own.some((note) => !readBankRefundVoidMarker(note.link.metadata) && waitingPools.has(note.paidAnotherWayTaskId))) return "awaiting-officer";
  return own.some((note) => note.noneNeededCents > 0) ? "none-needed" : null;
}

/**
 * #4312: the capture's ask split on a bank transfer (`planLateCaptureCardNotes`):
 * the refunds made since the cutover, each with what the notes naming it
 * already ask, and the older ones. On any other payment, or before the
 * cutover, everything is older - one note for the capture, as before. #4383:
 * every ask together stays within the capture's capped ask (`capCents`).
 */
async function planLateCaptureAsk(
  paymentId: string,
  paymentIntentId: string,
  counted: Awaited<ReturnType<typeof readLateCaptureCardRefunds>>,
  capCents: number,
) {
  const payment = await prisma.payment.findUnique({ where: { id: paymentId }, select: { source: true } });
  const cutoverSeconds = payment?.source === "INTERNET_BANKING" ? await cardRefundNoteCutoverSeconds(prisma) : Number.POSITIVE_INFINITY;
  const own = counted.filter((refund) => madeSinceCardRefundNoteCutover(refund, cutoverSeconds));
  const legacy = counted.filter((refund) => !own.includes(refund));
  const askedByRefund = new Map<string, number>();
  let legacyNotedCents = 0;
  for (const note of await readLateCaptureCardNotes(paymentId, paymentIntentId)) {
    // A note Xero voided still counts as asked until an officer answers for it (`INV-PAY-179`, #6010).
    if (note.status === "SUCCEEDED" && classifyLateCaptureCardNote(note) !== "in-xero") continue;
    const cents = note.askedCents;
    const refundId = cardRefundIdOfNoteRow(note);
    if (refundId && own.some((refund) => refund.stripeRefundId === refundId)) askedByRefund.set(refundId, (askedByRefund.get(refundId) ?? 0) + cents);
    else legacyNotedCents += cents;
  }
  const plan = planLateCaptureCardNotes({
    own: own.map((refund) => ({ stripeRefundId: refund.stripeRefundId, amountCents: refund.amountCents, ownNotedCents: askedByRefund.get(refund.stripeRefundId) ?? 0 })),
    legacyRefundedCents: legacy.reduce((sum, refund) => sum + Math.max(0, refund.amountCents), 0),
    legacyNotedCents,
    capCents,
  });
  return { ...plan, legacy };
}

/**
 * #3924 round 12 (`INV-PAY-122`): THE CAPTURE'S CARD REFUNDS NO NOTE ANSWERS -
 * its own refunds less the refund notes naming it. Never
 * `PaymentTransaction.refundedAmountCents`, which also carries a close's bank
 * cash and any other hand-back allocated to the capture's row. A close's own
 * note names no `paymentIntentId`, so it is never taken off here. What an
 * officer records by hand in Xero once the app raises no card note for the
 * capture: the linked change invoice's 409 and the repair tool's
 * record-by-hand findings.
 *
 * Round 14: each note row stands one of three ways
 * (`classifyLateCaptureCardNote`). IN XERO - its credit note's id recorded, or
 * resolved by hand in Xero - is taken off. NEVER SENT - its payload still the
 * queued shape, or refused by Xero (round 15, `xeroRefusedOperation`) - is
 * not in Xero, so its cents are recorded by hand. SENT, OUTCOME UNKNOWN - the
 * executed payload (`refundCreditNoteCreateAttempted`), no id, and no refusal
 * - may be in Xero: never in `byHandCents`, but named apart
 * (`mayBeInXeroCents`) for the officer to check Xero for that credit note
 * before recording it.
 *
 * Round 15: an officer's retry of a FAILED note runs the note again on a NEW
 * row with no queue type (the retry's `createXeroCreditNote`), which still
 * carries the capture's `paymentIntentId`. So a note is in Xero by its live
 * (active, not recorded voided) `REFUND_CREDIT_NOTE` link naming that `paymentIntentId` (the link the note
 * writer records the moment Xero returns it), and the rows sorted are the
 * queued ones and those retries (never a close's, `paidAnotherWayTaskId`):
 * a retry that landed counts once, by its credit note's id, and the row it
 * retried, never sent, adds nothing. #4051 case 1: nor does that row once
 * resolved by hand naming no note (a resolve before #4424): an original and
 * its retries are one note (`refundNoteRetryGroups`). Case 4: a note Xero
 * voided is not in Xero once its link records the void, switched off or not;
 * its amount is `mayBeInXeroCents`, since another note may stand in its place -
 * until an officer answers for it (#6010): refund money they said needs no note
 * is never recorded by hand either.
 *
 * While the card verdict (`readLateCaptureXeroReceipt`) still names an
 * invoice in Xero, or (round 15) another receipt row is on its way to Xero, a
 * queued or failed note can still land against it (`notesCanStillLand`):
 * nothing is recorded by hand or named as maybe in Xero, and what the note
 * writer has not asked for yet (`notedLaterCents`, sized as it sizes its own
 * ask, `sumLateCaptureNotedCents`) is asked for the next time it notes this
 * capture.
 *
 * #4383: of a receipt that recorded only part of the capture, the refunds
 * above what it recorded (`aboveRecordedCents`) are never a note's, so every
 * figure above is sized from the rest (`lateCaptureNotableRefundCents`). They
 * are named apart, never in `byHandCents`: an officer records them by hand
 * only if they recorded the capture's unrecorded part by hand too. Less any
 * a note already in Xero credits (one raised before #4383 for the whole
 * refund), so nothing is credited twice.
 */
export interface UnnotedLateCaptureCardRefunds {
  byHandCents: number;
  mayBeInXeroCents: number;
  notesCanStillLand: boolean;
  notedLaterCents: number;
  aboveRecordedCents: number;
}

export async function readUnnotedLateCaptureCardRefunds(
  paymentId: string,
  paymentIntentId: string,
): Promise<UnnotedLateCaptureCardRefunds> {
  const refunds = await readLateCaptureCardRefunds(prisma, paymentId, paymentIntentId);
  const allRefundedCents = refunds.reduce((sum, refund) => sum + Math.max(0, refund.amountCents), 0);
  const receipt = await readLateCaptureXeroReceipt(paymentIntentId);
  // Without a recorded receipt nothing is capped: every refund is the officer's.
  const refundedCents =
    receipt.kind === "recorded" ? lateCaptureNotableRefundCents(receipt, allRefundedCents) : allRefundedCents;
  let inXero: Awaited<ReturnType<typeof readLateCaptureCardNotesInXero>> | undefined;
  let aboveRecordedCents = 0;
  if (refundedCents < allRefundedCents) {
    // A note raised before #4383 may already credit refunds above what was
    // recorded: those are in Xero, and nothing of them is recorded by hand.
    inXero = await readLateCaptureCardNotesInXero(paymentId, paymentIntentId);
    aboveRecordedCents = Math.max(0, allRefundedCents - Math.max(refundedCents, inXero.inXeroCents));
  }
  const notesCanStillLand = receipt.kind === "recorded" && (receipt.invoiceId !== null || !receipt.invoiceFailed);
  const none = { byHandCents: 0, mayBeInXeroCents: 0, notesCanStillLand, notedLaterCents: 0, aboveRecordedCents };
  if (refundedCents === 0) return none;
  if (notesCanStillLand) {
    const askedCents = await sumLateCaptureNotedCents(prisma, paymentId, paymentIntentId);
    return { ...none, notedLaterCents: Math.max(0, refundedCents - askedCents) };
  }
  const { inXeroCents, checkFirstCents, noneNeededCents } = inXero ?? (await readLateCaptureCardNotesInXero(paymentId, paymentIntentId));
  const unnotedCents = Math.max(0, refundedCents - inXeroCents - noneNeededCents);
  const mayBeInXeroCents = Math.min(unnotedCents, checkFirstCents);
  return { ...none, byHandCents: unnotedCents - mayBeInXeroCents, mayBeInXeroCents };
}

/** The approval's and the webhook's name for the one sizing above. */
export async function queueLateCaptureRefundCreditNote(params: {
  paymentId: string;
  paymentIntentId: string;
}): Promise<void> {
  await noteLateCaptureRefunds(params);
}

/**
 * The `kind` a `booking.payment.refunded_after_cancellation` entry names:
 * every writer of that entry reads it here (#4149), so the rows are told apart
 * by the row itself, whichever door refunded.
 */
export function lateCaptureAuditKind(captureKind: "primary" | "modification" | null): string | null {
  if (captureKind === null) return null;
  return captureKind === "primary" ? "primary" : ADDITIONAL_ASK_INTENT_TYPE;
}

/**
 * #3639: the record and the Xero correction of a treasurer-approved late-capture
 * refund, written wherever that refund actually went out - inline after the
 * approval, or by the recovery cron replaying it (review F4). The audit entry is
 * the one the automatic refund writes, naming who approved it.
 */
export async function finishApprovedLateCaptureRefund(refund: {
  bookingId: string;
  paymentId: string;
  paymentIntentId: string;
  amountCents: number;
  refundId: string | null;
  captureKind: "primary" | "modification" | null;
  approvedByMemberId: string | null;
  manualRefundTaskId: string | null;
}): Promise<void> {
  logAudit({
    action: "booking.payment.refunded_after_cancellation",
    category: "payment",
    memberId: refund.approvedByMemberId ?? undefined,
    entityType: "Booking",
    entityId: refund.bookingId,
    targetId: refund.bookingId,
    details: JSON.stringify({
      paymentIntentId: refund.paymentIntentId,
      refundId: refund.refundId,
      amountCents: refund.amountCents,
      kind: lateCaptureAuditKind(refund.captureKind),
      approvedByMemberId: refund.approvedByMemberId,
      manualRefundTaskId: refund.manualRefundTaskId,
    }),
  });
  await queueLateCaptureRefundCreditNote({
    paymentId: refund.paymentId,
    paymentIntentId: refund.paymentIntentId,
  });
}

/**
 * #3635 (orchestrator decision 29 Sep 2026): a kept capture's refunds, whenever
 * they were taken, are answered by the ordinary refund credit note against its
 * receipt. Called once the receipt exists - by the kept-capture invoice's
 * worker after it sends, and by the keep of a change payment after its invoice
 * is released - so a dashboard refund taken before the keep (which found no
 * receipt then, `stripeRefundNeedsXeroNoteNow`) or an approval that landed
 * while the invoice was sending is credited back. Sized per capture and dated
 * the refund's day (`noteLateCaptureRefunds`), so a refund already noted is
 * never noted twice. Never throws.
 */
export async function creditBackLateCaptureRefunds(paymentIntentId: string): Promise<void> {
  try {
    const capture = await prisma.paymentTransaction.findFirst({
      where: { source: "STRIPE", stripePaymentIntentId: paymentIntentId },
      select: { paymentId: true },
    });
    if (!capture) return;
    await noteLateCaptureRefunds({ paymentId: capture.paymentId, paymentIntentId });
  } catch (err) {
    logger.error(
      { err, paymentIntentId },
      "Failed to queue the Xero refund credit note for a kept late capture's refunds",
    );
  }
}

/**
 * The recovery cron's replay of a treasurer-approved refund the inline attempt
 * did not finish. The operation's own `paymentIntentId` is the payment's
 * representative intent, so the late capture's is read back off its prefix, and
 * the approving officer off the task that owns it. The refund is the one the
 * replay read back for the plan's first slice (#4126), as the inline path names
 * its own.
 */
export async function finishApprovedLateCaptureRefundAfterReplay(operation: {
  bookingId: string;
  paymentId: string;
  stripeKeyPrefix: string | null;
  amountCents: number;
  refundId: string | null;
}): Promise<void> {
  const paymentIntentId = lateCaptureRefundPaymentIntentId(
    operation.stripeKeyPrefix ?? "",
    operation.bookingId,
  );
  const task = await prisma.manualRefundTask.findUnique({
    where: { lateCaptureApprovalIntentId: paymentIntentId },
    select: { id: true, completedByMemberId: true },
  });
  await finishApprovedLateCaptureRefund({
    bookingId: operation.bookingId,
    paymentId: operation.paymentId,
    paymentIntentId,
    amountCents: operation.amountCents,
    refundId: operation.refundId,
    captureKind: null,
    approvedByMemberId: task?.completedByMemberId ?? null,
    manualRefundTaskId: task?.id ?? null,
  });
}

/**
 * #3924 round 6 (owner, 8 Oct 2026: "Record receipt, then credit";
 * `INV-PAY-122`): THE SECOND STEP for a late capture whose approved refund
 * Stripe gave up on and the treasurer closed as paid another way. The close
 * queued the capture's receipt; this queues the close's bank-transfer refund
 * note against it (`INV-PAY-101`), for exactly the amount paid back, keyed on
 * the close's record (`paidAnotherWayTaskId`), dated the day it closed, and
 * naming the receipt's invoice (`creditsInvoiceId`, round 7, money M5) - never
 * its `paymentIntentId`, which would count it as the capture's card note.
 *
 * Run ONLY once the receipt is in Xero, under the approval task's row lock
 * (`queueWaitingPaidAnotherWayNote`): by the receipt's worker once its link is
 * written, or (round 8) by a change's supplementary invoice for the capture
 * once it is sent. Until then the close's bank cash is outside what any refund
 * note may answer (`readPaidAnotherWayCash`), so the note cannot be sized
 * earlier by anyone.
 *
 * Only a close whose key says its note waits for the receipt
 * (`after-receipt`): one that queued its note itself, or raises none, is left
 * alone. #4516 (round-2 review A): EVERY such close of the capture - a part
 * close whose rest stays owed, then a close of that rest, each waiting on the
 * same receipt - its own note, in close order. AT MOST ONCE (round 7, C9): the
 * worker runs this on every run of the receipt's row, so a note row already
 * asked for a record - in any state but withdrawn; a failed one is retried as
 * its own row - is returned, never a second. Returns each waiting close's note
 * row, and whether this run queued it (#4516 round-4 review 3: one asked for
 * before is never queued now, so the note step counts what it queued, close by
 * close). Throws: the worker then fails its row with the link standing, and the
 * row's retry runs this again.
 */
export async function notePaidAnotherWayCloseOnReceipt(params: {
  paymentIntentId: string;
  /** The receipt's Xero invoice, which the note credits. */
  receiptInvoiceId: string;
  clubZone: ClubTimeZone;
  store: Prisma.TransactionClient;
}): Promise<WaitingCloseNote[]> {
  const noted: WaitingCloseNote[] = [];
  for (const close of await findLateCaptureRefundPaidAnotherWayCloses(params.paymentIntentId, params.store)) {
    const note = await noteOneWaitingClose(close, params);
    if (note !== null) noted.push(note);
  }
  return noted;
}

/** A waiting close's bank-transfer note row, and whether this run queued it (never one asked for before). */
export type WaitingCloseNote = { noteOperationId: string; queuedNow: boolean };

async function noteOneWaitingClose(
  close: LateCaptureRefundPaidAnotherWay,
  params: { receiptInvoiceId: string; clubZone: ClubTimeZone; store: Prisma.TransactionClient },
): Promise<WaitingCloseNote | null> {
  if (paidAnotherWayCloseXeroNote(close) !== "after-receipt" || close.paymentId === null) return null;
  const amountCents = Math.max(0, close.amountCents ?? 0);
  if (amountCents === 0) return null;
  // Round 8 (`INV-SSOT`): the close's rows, found the one way they are.
  const asked = await params.store.xeroSyncOperation.findFirst({
    where: { ...paidAnotherWayCloseNoteRowsWhere(close.paymentId, close.id), status: { not: "CANCELLED" } },
    select: { id: true },
  });
  if (asked) return { noteOperationId: asked.id, queuedNow: false };
  const queued = await enqueueXeroRefundCreditNoteOperation(close.paymentId, amountCents, {
    refundMethod: "internet-banking",
    paidAnotherWayTaskId: close.id,
    creditsInvoiceId: params.receiptInvoiceId,
    ...(close.completedAt
      ? { documentDate: xeroDocumentDateFromInstant(close.completedAt, params.clubZone) }
      : {}),
    ...(close.completedByMemberId ? { createdByMemberId: close.completedByMemberId } : {}),
    store: params.store,
  });
  return queued.queueOperationId ? { noteOperationId: queued.queueOperationId, queuedNow: true } : null;
}

export async function resumeNotesWaitingForReceipt(paymentIntentId: string): Promise<number> {
  const receipt = await readLateCaptureXeroReceipt(paymentIntentId);
  if (receipt.kind !== "recorded" || receipt.invoiceId === null) return 0;
  const { returnOutboxRowToPending, UNCLAIMED } = await import("@/lib/xero-outbox-pending-request");
  const waiting = { queueType: "REFUND_CREDIT_NOTE", manuallyResolvedAt: null, replayable: true, xeroObjectId: null, requestPayload: { path: ["paymentIntentId"], equals: paymentIntentId },
    OR: [{ status: "PENDING", lastErrorCode: "REFUND_NOTE_AWAITING_RESOLVE" }, { status: "FAILED", lastErrorCode: null }], lastErrorMessage: { startsWith: "The receipt of late capture " } } satisfies Prisma.XeroSyncOperationWhereInput;
  let resumed = 0;
  for (const { id } of await prisma.xeroSyncOperation.findMany({ where: waiting, select: { id: true } })) {
    if ((await returnOutboxRowToPending({ operationId: id, where: waiting, data: UNCLAIMED, request: { keep: true } })).outcome === "pending") resumed += 1;
  }
  return resumed;
}
