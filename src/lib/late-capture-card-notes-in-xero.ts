/**
 * A LATE CAPTURE'S CARD REFUND NOTES, AND WHERE EACH STANDS IN XERO. The rows
 * and links the unnoted-refund reader (`readUnnotedLateCaptureCardRefunds`)
 * sorts, read on any client so a writer's transaction can read them too.
 *
 * #4383 review: also the card notes raised before #4383 above what a capped
 * receipt recorded (`readLateCapturePreCapOverNoteCents`).
 */
import type { Prisma } from "@prisma/client";
import { CARD_REFUND_VOID_ANSWERS, type CardRefundVoidAnswer } from "@/lib/bank-refund-void-follow-up-copy";
import { readBankRefundVoidMarker, readRefundNoteLinkRecordedCents, readCardRefundVoidSettledCents, readCardRefundVoidShareCents } from "@/lib/bank-refund-void-marker";
import { prisma } from "@/lib/prisma";
import { lateCaptureIntentOfCardRefundOperation } from "@/lib/late-capture-paid-another-way";
import { paymentRecoveryOperationIdOfPaidAnotherWay } from "@/lib/manual-refund-task-settlement-rules";
import { readLiveCardRefundReversalCentsByClose } from "@/lib/xero-resolved-in-xero-fences";
import {
  findLateCapturePaymentIntents,
  lateCaptureNotableRefundCents,
  readLateCaptureXeroReceipt,
} from "@/lib/late-capture-xero-receipt";
import {
  parsePaymentCreditNoteRetryInput,
  refundCreditNoteCreateAttempted,
} from "@/lib/xero-payment-credit-note-payload";
import { XERO_OUTBOX_REFUND_CREDIT_NOTE_TYPE } from "@/lib/xero-operation-outbox-payload";
import { xeroRefusedOperation } from "@/lib/xero-error-shape";
import { readRefundNoteLinks, refundNoteIdSetsOf } from "@/lib/xero-refund-note-status";
import { refundNoteRetryGroups } from "@/lib/refund-note-retry-group";
import { oldestFirst } from "@/lib/row-order";
import { asRecord, createLeftNothingInXero, readString } from "@/lib/xero-json";

type CardNoteStore = Pick<Prisma.TransactionClient, "xeroSyncOperation" | "xeroObjectLink">;
type PreCapOverNoteStore = Pick<
  Prisma.TransactionClient,
  "cardRefundDashboardAnswer" | "manualRefundTask" | "paymentRecoveryOperation" | "paymentTransaction" | "xeroObjectLink" | "xeroSyncOperation"
>;

/**
 * #4383 review (money M1, `INV-PAY-128`): THE CARD NOTES RAISED BEFORE #4383
 * ABOVE WHAT A CAPPED RECEIPT RECORDED. Before #4383 a late capture's refund
 * note answered the whole refund, even where its receipt recorded only part of
 * the capture (`INV-PAY-139`). Since #4383 the eligible cash no longer counts
 * that part (`resolveRefundNoteEligibleCash`), so such a note would read as
 * coverage above cash: refunds that failed later, which a "Paid another way"
 * close reverses and the inbound recount takes off. It is not: it is an
 * over-note the officer corrects in Xero (`docs/MAINTENANCE.md`).
 *
 * Per late capture whose receipt the app recorded: its card notes in Xero
 * (`readLateCaptureCardNotesInXero`) less what a note may answer of them
 * (`lateCaptureNotableRefundCents`, the one spelling of the cap). Zero for an
 * uncapped receipt, and for every note sized since #4383, which never asks
 * above the cap. A capture with no recorded receipt is left out: its notes
 * were coverage above cash before #4383 too.
 *
 * #4383 delta review (money): coverage is net of live Stripe reversals, so an
 * over-note a reversal already undid is not taken off again. Only the part of
 * the live reversals answering this capture's refunds
 * (`readLateCaptureReversalCentsByIntent`) above its capped share undoes the
 * over-note. A close made before #4383 reversed the failed refund's whole
 * note, the part above the cap with it; one made since reverses only what the
 * receipt recorded (`failedLaterCardNoteCoverCents`), so the over-note still
 * stands for the officer to reverse by hand. Netting the whole reversal would
 * hide a later failed refund's cover after an older close, or read a newer
 * close's over-note as cover and have Xero corrected twice.
 */
export async function readLateCapturePreCapOverNoteCents(paymentId: string, db: PreCapOverNoteStore = prisma): Promise<number> {
  const intents = await readCardNotedPaymentIntentIds(paymentId, db);
  if (intents.length === 0) return 0;
  let overNoteCents = 0;
  let reversedByIntent: Map<string, number> | null = null;
  for (const intent of await findLateCapturePaymentIntents(intents, db)) {
    const receipt = await readLateCaptureXeroReceipt(intent, db);
    if (receipt.kind !== "recorded") continue;
    const { inXeroCents } = await readLateCaptureCardNotesInXero(paymentId, intent, db);
    const grossOverNoteCents = inXeroCents - lateCaptureNotableRefundCents(receipt, inXeroCents);
    if (grossOverNoteCents <= 0) continue;
    reversedByIntent ??= await readLateCaptureReversalCentsByIntent(paymentId, db);
    const cappedShareCents = inXeroCents - grossOverNoteCents;
    const undoneCents = Math.max(0, (reversedByIntent.get(intent) ?? 0) - cappedShareCents);
    overNoteCents += grossOverNoteCents - Math.min(grossOverNoteCents, undoneCents);
  }
  return overNoteCents;
}

/**
 * #4383 delta review (money): the payment's live Stripe reversals by the late
 * capture whose refund each answered. A reversal's close names the card refund
 * row it closed (`paymentRecoveryOperationIdOfPaidAnotherWay`), and that row
 * its late capture as a close's Xero plan reads it
 * (`lateCaptureIntentOfCardRefundOperation`). A reversal answering no late
 * capture's refund is left out.
 */
async function readLateCaptureReversalCentsByIntent(paymentId: string, db: PreCapOverNoteStore): Promise<Map<string, number>> {
  const byIntent = new Map<string, number>();
  for (const [closeTaskId, cents] of await readLiveCardRefundReversalCentsByClose(paymentId, db)) {
    const close = await db.manualRefundTask.findUnique({ where: { id: closeTaskId }, select: { kind: true, occurrenceKey: true } });
    const operationId = close ? paymentRecoveryOperationIdOfPaidAnotherWay(close) : null;
    if (!operationId) continue;
    const closed = await db.paymentRecoveryOperation.findUnique({
      where: { id: operationId },
      select: { idempotencyKey: true, paymentIntentId: true },
    });
    const intent = closed ? await lateCaptureIntentOfCardRefundOperation(closed, db) : null;
    if (intent !== null) byIntent.set(intent, (byIntent.get(intent) ?? 0) + cents);
  }
  return byIntent;
}

/** The capture intents the payment's card refund notes name, by link or by row. */
async function readCardNotedPaymentIntentIds(paymentId: string, db: CardNoteStore): Promise<string[]> {
  const links = await db.xeroObjectLink.findMany({
    where: { localModel: "Payment", localId: paymentId, xeroObjectType: "CREDIT_NOTE", role: "REFUND_CREDIT_NOTE", active: true },
    select: { metadata: true },
  });
  const rows = await db.xeroSyncOperation.findMany({
    where: lateCaptureCardNoteRowsWhere(paymentId),
    select: { requestPayload: true },
  });
  const intents = new Set<string>();
  const add = (value: unknown) => {
    const intent = (value as { paymentIntentId?: unknown } | null)?.paymentIntentId;
    if (typeof intent === "string" && intent.length > 0) intents.add(intent);
  };
  for (const link of links ?? []) add(link.metadata);
  for (const row of rows ?? []) add(row.requestPayload);
  return [...intents];
}

function lateCaptureCardNoteRowsWhere(paymentId: string): Prisma.XeroSyncOperationWhereInput {
  return {
    direction: "OUTBOUND",
    entityType: "CREDIT_NOTE",
    operationType: "CREATE",
    localModel: "Payment",
    localId: paymentId,
    OR: [{ queueType: XERO_OUTBOX_REFUND_CREDIT_NOTE_TYPE }, { queueType: null }],
    status: { not: "CANCELLED" },
  };
}

/**
 * Rounds 14 and 15: the capture's card notes in Xero (`inXeroCents`) - once
 * per credit note id, its link's amount first, plus any row resolved by hand
 * in Xero that names no credit note - and those an officer checks Xero for
 * before recording them (`checkFirstCents`): sent with the outcome unknown, or
 * voided in Xero.
 *
 * #4051 case 1: once per retry group (`refundNoteRetryGroups`). A row
 * resolved by hand naming no note adds nothing where its original or a retry
 * of it holds a credit note, and a group's rows resolved by hand add one
 * amount between them. Case 4: a row whose note Xero voided
 * (`refundNoteIdSetsOf(...).voided`) is not in Xero, nor is that note's link
 * while it waits, still active, for the nightly cleanup. It is one to check
 * first: another note may stand in its place that names no capture - the
 * officer's own, or the nightly credit check's on a card payment.
 *
 * #6010 (`INV-ADDPAY-069`): what an officer answered of a voided note is
 * settled, so it is not one to check first, nor is an unanswered send of the
 * same retry group; only what the note held beyond the answer still is, and
 * (ALP-1102) beyond what earlier answers, taken back since, gave a note of its
 * own. The part answered "none needed" is told apart (`noneNeededCents`), since
 * nothing is recorded by hand for it.
 */
export async function readLateCaptureCardNotesInXero(paymentId: string, paymentIntentId: string, db: CardNoteStore = prisma) {
  const { inXeroByNote, voidedByNote, voidedNoteIds, answers, settledByNote } = await readLateCaptureCardNoteLinks(paymentId, paymentIntentId, db);
  const notes = await readLateCaptureCardNotes(paymentId, paymentIntentId, { withRetries: true }, db);
  const groupOf = refundNoteRetryGroups(notes);
  const notedGroups = new Set<string>();
  const handRows: Array<{ group: string; cents: number }> = [];
  const voidedRows: Array<{ noteId: string; group: string; cents: number }> = [];
  const answeredGroups = new Set(notes.flatMap((note) => (note.xeroObjectId && answers.has(note.xeroObjectId) ? [groupOf.get(note.id)!] : [])));
  let checkFirstCents = 0;
  for (const note of notes) {
    const standing = classifyLateCaptureCardNote(note);
    const cents = parsePaymentCreditNoteRetryInput(note)?.amountCents ?? 0;
    if (note.xeroObjectId && voidedNoteIds.has(note.xeroObjectId)) {
      voidedRows.push({ noteId: note.xeroObjectId, group: groupOf.get(note.id)!, cents: voidedByNote.get(note.xeroObjectId) ?? cents });
    } else if (standing === "sent-outcome-unknown") checkFirstCents += answeredGroups.has(groupOf.get(note.id)!) ? 0 : cents;
    else if (standing !== "in-xero") continue;
    else if (!note.xeroObjectId) handRows.push({ group: groupOf.get(note.id)!, cents });
    else {
      notedGroups.add(groupOf.get(note.id)!);
      if (!inXeroByNote.has(note.xeroObjectId)) inXeroByNote.set(note.xeroObjectId, cents);
    }
  }
  let resolvedByHandCents = 0;
  for (const row of handRows) {
    if (notedGroups.has(row.group)) continue;
    notedGroups.add(row.group);
    resolvedByHandCents += row.cents;
  }
  // Voided notes, once per note and once per retry group. A group holding a live note or a hand
  // resolve is answered, so its rows go first, whatever order the rows came in; a note no row
  // names stands alone.
  const voidedByGroup = new Map<string, number>();
  const countedNoteIds = new Set<string>();
  let noneNeededCents = 0;
  const unansweredCents = (noteId: string, cents: number) => Math.max(0, cents - (settledByNote.get(noteId) ?? 0) - (answers.get(noteId)?.answeredCents ?? 0));
  const countNoneNeeded = (noteId: string) => {
    const answer = answers.get(noteId);
    if (answer?.outcome === "none-needed") noneNeededCents += answer.answeredCents;
  };
  for (const { noteId, group, cents } of voidedRows) {
    if (notedGroups.has(group) || countedNoteIds.has(noteId)) continue;
    countedNoteIds.add(noteId);
    countNoneNeeded(noteId);
    voidedByGroup.set(group, Math.max(unansweredCents(noteId, cents), voidedByGroup.get(group) ?? 0));
  }
  for (const cents of voidedByGroup.values()) checkFirstCents += cents;
  const rowNamedNoteIds = new Set(voidedRows.map((row) => row.noteId));
  for (const [noteId, cents] of voidedByNote) {
    if (rowNamedNoteIds.has(noteId)) continue;
    countNoneNeeded(noteId);
    checkFirstCents += unansweredCents(noteId, cents);
  }
  return { inXeroCents: [...inXeroByNote.values()].reduce((sum, cents) => sum + cents, resolvedByHandCents), checkFirstCents, noneNeededCents };
}

type RefundNoteLinkRow = Awaited<ReturnType<typeof readRefundNoteLinks>>[number];

/** #6010: the officer's answer on each voided note that has one, and the refund money it was about. */
function voidedNoteAnswersOf(links: readonly RefundNoteLinkRow[], voidedNoteIds: ReadonlySet<string>) {
  const answers = new Map<string, { outcome: CardRefundVoidAnswer; answeredCents: number }>();
  for (const link of links) {
    const marker = voidedNoteIds.has(link.xeroObjectId) ? readBankRefundVoidMarker(link.metadata) : null;
    const outcome = CARD_REFUND_VOID_ANSWERS.find((answer) => answer === marker?.outcome);
    if (!marker || !outcome) continue;
    answers.set(link.xeroObjectId, { outcome, answeredCents: marker.amountCents ?? readRefundNoteLinkRecordedCents(link.metadata) ?? 0 });
  }
  return answers;
}

/**
 * #6010 (`INV-ADDPAY-069`): THE MOST A VOIDED NOTE STILL COUNTS AS ASKED, where
 * an officer's answer settled it; a note not in the map counts as it always
 * did. A note answered "make a new note" asks for nothing: its replacement's
 * own row does. One answered otherwise asks for the money the answer was about,
 * and one frozen beside an answer for the share it kept. A note replaced by one
 * made by hand (`voidedLinkId`) follows that note, should it be voided too.
 * Counting less is the safe side: the enqueue never raises what no gap needs.
 */
function askedCapOfVoidedNotes(links: readonly RefundNoteLinkRow[]): Map<string, number> {
  const { cancelled } = refundNoteIdSetsOf(links);
  const replacedByHand = new Map<string, RefundNoteLinkRow>();
  for (const link of links) {
    const replaced = readString(asRecord(link.metadata)?.voidedLinkId);
    if (replaced) replacedByHand.set(replaced, link);
  }
  const capOf = (link: RefundNoteLinkRow, seen: ReadonlySet<string>): number | null => {
    if (!cancelled.has(link.xeroObjectId) || seen.has(link.id)) return null;
    const marker = readBankRefundVoidMarker(link.metadata);
    if (marker?.outcome === "fresh-note") return 0;
    const byHand = marker?.outcome === "recorded-in-xero" ? replacedByHand.get(link.id) : undefined;
    return (byHand && capOf(byHand, new Set([...seen, link.id]))) ?? marker?.amountCents ?? readCardRefundVoidShareCents(link.metadata);
  };
  const caps = new Map<string, number>();
  for (const link of links) {
    const cap = capOf(link, new Set());
    if (cap !== null) caps.set(link.xeroObjectId, cap);
  }
  return caps;
}

/** Round 14: where one card note of a late capture stands in Xero (see above). */
export function classifyLateCaptureCardNote(note: {
  status: string;
  lastErrorCode: string | null;
  xeroObjectId: string | null;
  manuallyResolvedAt: Date | null;
  requestPayload: unknown;
  responsePayload?: unknown;
}): "in-xero" | "sent-outcome-unknown" | "never-sent" {
  if (note.xeroObjectId || note.manuallyResolvedAt) return "in-xero";
  if (!refundCreditNoteCreateAttempted(note.requestPayload)) return "never-sent";
  // Round 15: a call Xero refused (a 4xx) created no credit note.
  return xeroRefusedOperation(note) || (note.status === "FAILED" && createLeftNothingInXero(note.responsePayload)) ? "never-sent" : "sent-outcome-unknown";
}

/**
 * The refund-note rows naming ONE late capture, in any state but withdrawn:
 * the queued ones, and (round 15, `withRetries`) the rows an officer's retry
 * wrote with no queue type - never a paid-another-way close's
 * (`paidAnotherWayTaskId`).
 *
 * `askedCents` is what each row counts for as asked: the amount it recorded,
 * less where an officer's answer settled its voided note
 * (`askedCapOfVoidedNotes`, #6010) - for every row of that note's retry group,
 * so the failed row an officer retried does not keep the ask alive.
 */
export async function readLateCaptureCardNotes(
  paymentId: string,
  paymentIntentId: string,
  { withRetries = false }: { withRetries?: boolean } = {},
  db: CardNoteStore = prisma,
) {
  const found = await db.xeroSyncOperation.findMany({
    where: {
      ...lateCaptureCardNoteRowsWhere(paymentId),
      requestPayload: { path: ["paymentIntentId"], equals: paymentIntentId },
    },
    select: { id: true, createdAt: true, status: true, lastErrorCode: true, xeroObjectId: true, requestPayload: true, responsePayload: true, manuallyResolvedAt: true, correlationKey: true, queueType: true },
  });
  const rows = (found ?? []).filter((note) => !parsePaymentCreditNoteRetryInput(note)?.paidAnotherWayTaskId).sort(oldestFirst);
  const caps = rows.some((note) => note.xeroObjectId) ? askedCapOfVoidedNotes(await readRefundNoteLinks(paymentId, db)) : new Map<string, number>();
  const groupOf = refundNoteRetryGroups(rows);
  // A group holding any note with no cap - a live one, say - counts in full.
  const capOfGroup = new Map<string, number>();
  for (const note of rows) {
    if (!note.xeroObjectId) continue;
    const group = groupOf.get(note.id)!;
    capOfGroup.set(group, Math.max(caps.get(note.xeroObjectId) ?? Number.POSITIVE_INFINITY, capOfGroup.get(group) ?? 0));
  }
  return rows
    .filter((note) => withRetries || note.queueType !== null)
    .map((note) => {
      const recordedCents = parsePaymentCreditNoteRetryInput(note)?.amountCents ?? 0;
      return { ...note, askedCents: Math.min(recordedCents, capOfGroup.get(groupOf.get(note.id)!) ?? recordedCents) };
    });
}

/**
 * Round 15: the capture's card notes in Xero by their live
 * `REFUND_CREDIT_NOTE` links naming its `paymentIntentId`, each credit note's
 * amount as its link records it (`amountCents`). #4051 case 4: live, not
 * merely active (`refundNoteIdSetsOf(...).live`) - an active link marked
 * VOIDED/DELETED holds nothing - and, from the same read of the payment's
 * links, the notes Xero voided, and this capture's by amount.
 */
async function readLateCaptureCardNoteLinks(paymentId: string, paymentIntentId: string, db: CardNoteStore) {
  const links = await readRefundNoteLinks(paymentId, db);
  const { live, voided } = refundNoteIdSetsOf(links);
  const inXeroByNote = new Map<string, number>();
  const voidedByNote = new Map<string, number>();
  for (const link of links) {
    if (asRecord(link.metadata)?.paymentIntentId !== paymentIntentId) continue;
    const byNote = live.has(link.xeroObjectId) ? inXeroByNote : voided.has(link.xeroObjectId) ? voidedByNote : null;
    const recordedCents = readRefundNoteLinkRecordedCents(link.metadata);
    if (recordedCents !== null) byNote?.set(link.xeroObjectId, recordedCents);
  }
  const settledByNote = new Map(links.filter((link) => voided.has(link.xeroObjectId)).map((link) => [link.xeroObjectId, readCardRefundVoidSettledCents(link.metadata)]));
  return { inXeroByNote, voidedByNote, voidedNoteIds: voided, answers: voidedNoteAnswersOf(links, voided), settledByNote };
}
