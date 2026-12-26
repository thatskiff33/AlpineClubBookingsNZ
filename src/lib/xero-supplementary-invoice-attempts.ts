import type { Prisma, XeroSyncOperation } from "@prisma/client";

import { isPrimaryInvoiceGapPayload, readGapBilledChangeIds } from "@/lib/additional-capture-receipt-payload";
import { XERO_ACTIVE_OPERATION_STATUSES } from "@/lib/xero-active-operation-statuses";
import { isInvoiceLinkCancelledInXero } from "@/lib/xero-cancelled-invoice-status";
import { asRecord, readNumber, readString, responseProvesXeroRefusedCreate } from "@/lib/xero-json";
import { XERO_ORPHANED_STALE_RUNNING_ERROR_CODE } from "@/lib/xero-operation-error-codes";
import { supplementaryInvoiceBilledCents, XERO_OUTBOX_SUPPLEMENTARY_INVOICE_TYPE } from "@/lib/xero-operation-outbox-payload";
import type { XeroSupplementaryInvoiceAnchorModel } from "@/lib/xero-supplementary-invoice-key";
import { isSupplementaryInvoiceCreate, SUPPLEMENTARY_INVOICE_ATTEMPT_WHERE } from "@/lib/xero-supplementary-invoice-statuses";

/**
 * ALP-1125 (`INV-PAY-183`): EVERY ATTEMPT TO BILL A BOOKING CHANGE, read one way.
 *
 * One change can be billed by three kinds of row: the invoice queued for it, an
 * officer's retry (which holds only the Xero body, with no `queueType`), and a
 * combined invoice anchored on ANOTHER change of the same booking. The enqueue,
 * the officer's retry and the send each decide whether one more invoice may go
 * out, and each used to see only some of those rows. They all read them here,
 * on their own transaction, holding the keys of the changes they bill
 * (`lockSupplementaryInvoiceAnchors`).
 */

/** The key on a retry's own row naming the queued request it replays. */
const SUPPLEMENTARY_RETRY_KEY = "supplementaryRetry";
/** The key on any create's row saying whether, and when, its invoice went to Xero. */
export const CREATE_SENDING_KEY = "createSending";

/**
 * How long after its first send an invoice Xero never answered for may go again
 * under the same key (ALP-1154). Xero remembers a key for 6 minutes from the
 * first call: inside them the same request is answered, not raised again, and
 * past them it is a new invoice. A minute less, which covers the longest a try may
 * take (`XERO_CREATE_TIME_LIMIT_MS`) and the clocks.
 */
export const XERO_KEY_REPLAY_MINUTES = 5;

/**
 * How long one try of the create may take before its request is ended on the wire
 * (`withXeroRequestTimeLimit`). Without it a try begun inside the 5 minutes could
 * reach Xero after the 6.
 */
export const XERO_CREATE_TIME_LIMIT_MS = 30_000;

/** Whether Xero still remembers the key first sent at `firstSentAt`. Not where that is not known. */
export const xeroStillKnowsKey = (firstSentAt: string | null): boolean =>
  firstSentAt !== null && Date.now() - Date.parse(firstSentAt) < XERO_KEY_REPLAY_MINUTES * 60_000;

/** What a retry's row bills: the queued row it replays, the amount, and every booking change in it. */
export interface SupplementaryRetryRecord {
  sourceId: string;
  cents: number;
  billedChangeIds: string[];
}

/** Where a create stands with Xero, stored on its row before every send. */
export interface CreateSendingStamp {
  /** The claim this was written under: a row claimed again has a new one. */
  claimStartedAt: string | null;
  /** When this claim last went to Xero; null until its send gate let it through. */
  sentAt: string | null;
  /** When the row first went to Xero and Xero did not say no. Kept across claims. */
  firstSentAt: string | null;
  /** A send before the last one never got an answer, so a refusal of the last proves nothing about it. */
  earlierSendUnanswered: boolean;
  key: string;
  cents: number;
  billedChangeIds: string[];
}

export type AttemptRow = Pick<XeroSyncOperation, "id" | "status" | "correlationKey" | "startedAt" | "completedAt" | "requestPayload" | "responsePayload" | "lastErrorCode" | "xeroObjectId">;

const stringsOf = (value: unknown): string[] | null => (Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : null);

/** The payload fields a retry's row carries, for every write of that row's payload. */
export const supplementaryRetryFields = (retry: SupplementaryRetryRecord) => ({ [SUPPLEMENTARY_RETRY_KEY]: retry });

export function readCreateSendingStamp(requestPayload: unknown): CreateSendingStamp | null {
  const stamp = asRecord(asRecord(requestPayload)?.[CREATE_SENDING_KEY]);
  if (!stamp) return null;
  return {
    claimStartedAt: readString(stamp.claimStartedAt),
    sentAt: readString(stamp.sentAt),
    firstSentAt: readString(stamp.firstSentAt),
    earlierSendUnanswered: stamp.earlierSendUnanswered === true,
    key: readString(stamp.key) ?? "",
    cents: readNumber(stamp.cents) ?? 0,
    billedChangeIds: stringsOf(stamp.billedChangeIds) ?? [],
  };
}

/**
 * The request a supplementary row waits in the queue with. Where nothing it
 * sent can be in Xero, the stamp and the body it describes both go: a queued row
 * that holds either is read as one that may have been sent
 * (`queuedRowMayHaveBeenSent`). Only the stamp of the row's own claim can say
 * nothing was sent (ALP-1154): the previous version keeps one it does not know as
 * it sends. A failed row is read as every other reader reads it, Xero's own
 * refusal included. Null where there is nothing to drop: another queue type, a
 * send that may have reached Xero, or a row that holds neither.
 */
export function withoutUnsentCreate(row: AttemptRow & Pick<XeroSyncOperation, "queueType">): Record<string, unknown> | null {
  if (row.queueType !== XERO_OUTBOX_SUPPLEMENTARY_INVOICE_TYPE) return null;
  if (!readCreateSendingStamp(row.requestPayload) && !holdsXeroBody(row.requestPayload)) return null;
  const stamp = stampOfClaim(row);
  const unsent = row.status === "FAILED" ? !hasUnansweredSend(row, [row]) : stamp !== null && stamp.firstSentAt === null;
  if (!unsent) return null;
  const request = { ...asRecord(row.requestPayload) };
  delete request[CREATE_SENDING_KEY];
  delete request.invoices;
  return request;
}

/** The booking changes a row says it bills, or null where it says nothing (a row the previous version wrote). */
function namedChangeIds(requestPayload: unknown): string[] | null {
  const payload = asRecord(requestPayload);
  if (!payload) return null;
  if (isPrimaryInvoiceGapPayload(payload)) return readGapBilledChangeIds(payload);
  return stringsOf(asRecord(payload[SUPPLEMENTARY_RETRY_KEY])?.billedChangeIds) ?? stringsOf(asRecord(payload[CREATE_SENDING_KEY])?.billedChangeIds);
}

/** Every change a row bills, sorted: its anchor, and what it - or else the request its key was queued with - names. */
function billedChangeIdsOf(row: XeroSyncOperation, rows: readonly XeroSyncOperation[]): string[] {
  const request = () => rows.find((other) => sharesRequest(row, other) && namedChangeIds(other.requestPayload) !== null);
  return [...new Set([row.localId!, ...(namedChangeIds(row.requestPayload) ?? namedChangeIds(request()?.requestPayload) ?? [])])].sort();
}

/** The changes a queued row bills, sorted, from its own payload. */
export const billedChangeIdsOfPayload = (anchorId: string, requestPayload: unknown): string[] => [...new Set([anchorId, ...(namedChangeIds(requestPayload) ?? [])])].sort();

export const sameChanges = (left: readonly string[], right: readonly string[]) => left.length === right.length && left.every((id) => right.includes(id));

const sharesRequest = (row: XeroSyncOperation, other: XeroSyncOperation) =>
  other.id !== row.id && other.localId === row.localId && row.correlationKey !== null && other.correlationKey === row.correlationKey;

/** The amount a row bills: its queued figures, else what a retry or its send wrote down, else those of the request sharing its key. */
function centsOf(row: XeroSyncOperation, rows: readonly XeroSyncOperation[]): number | null {
  const read = (payload: unknown) =>
    supplementaryInvoiceBilledCents(payload) ?? readNumber(asRecord(asRecord(payload)?.[SUPPLEMENTARY_RETRY_KEY])?.cents) ?? readCreateSendingStamp(payload)?.cents ?? null;
  const own = read(row.requestPayload);
  if (own !== null) return own;
  const request = rows.find((other) => sharesRequest(row, other) && read(other.requestPayload) !== null);
  return request ? read(request.requestPayload) : null;
}

export interface SupplementaryInvoiceAttempts {
  /** Every create that bills one of the changes asked about, whichever change it is anchored on. */
  rows: XeroSyncOperation[];
  /** The active Xero invoice links of those changes, and of a combined invoice billing them. */
  links: Array<{ localId: string; xeroObjectId: string; metadata: Prisma.JsonValue | null }>;
  billedChangeIds: (row: XeroSyncOperation) => string[];
  /** Whether `row` already asks for all of `request`, so nothing more has to be queued. */
  covers: (row: XeroSyncOperation, request: { localId: string; changeIds: readonly string[]; cents: number }) => boolean;
  /** Whether `row`'s own invoice is in Xero and has not been voided or deleted there. */
  standsInXero: (row: XeroSyncOperation) => boolean;
}

/**
 * Reads every attempt to bill `changeIds`. For booking changes that is every
 * supplementary create of the same booking that is anchored on one of them or
 * names one; a second ask's own task, and a booking, stand alone.
 */
export async function readSupplementaryInvoiceAttempts(
  db: Prisma.TransactionClient,
  asked: { localModel: XeroSupplementaryInvoiceAnchorModel; changeIds: readonly string[] },
): Promise<SupplementaryInvoiceAttempts> {
  const changeIds = [...asked.changeIds];
  const changes =
    asked.localModel === "BookingModification"
      ? await db.bookingModification.findMany({
          where: { booking: { modifications: { some: { id: { in: changeIds } } } } },
          select: { id: true, priceDiffCents: true, changeFeeCents: true },
        })
      : [];
  const anchorIds = [...new Set([...changeIds, ...changes.map((change) => change.id)])];
  const everyRow = (
    await db.xeroSyncOperation.findMany({ where: { ...SUPPLEMENTARY_INVOICE_ATTEMPT_WHERE, localModel: asked.localModel, localId: { in: anchorIds } } })
  ).filter(isSupplementaryInvoiceCreate);
  const billedChangeIds = (row: XeroSyncOperation) => billedChangeIdsOf(row, everyRow);
  const rows = everyRow.filter((row) => billedChangeIds(row).some((id) => changeIds.includes(id)));

  const activeLinks = await db.xeroObjectLink.findMany({
    where: { localModel: asked.localModel, localId: { in: anchorIds }, xeroObjectType: "INVOICE", role: "SUPPLEMENTARY_INVOICE", active: true },
    select: { localId: true, xeroObjectId: true, metadata: true },
  });
  // Another change's link counts only where it is the invoice of a row billing one of these.
  const links = activeLinks.filter((link) => changeIds.includes(link.localId) || rows.some((row) => row.localId === link.localId && row.xeroObjectId === link.xeroObjectId));

  return {
    rows,
    links,
    billedChangeIds,
    standsInXero: (row) => reachedXero(row) && links.some((link) => link.localId === row.localId && link.xeroObjectId === row.xeroObjectId && isStandingInvoiceLink(link)),
    covers: (row, request) => {
      if (row.localId !== request.localId) return false;
      const billed = billedChangeIds(row);
      if (request.changeIds.some((id) => !billed.includes(id))) return false;
      // What a combined invoice bills for a change nobody asked about is that change's, never this request's.
      // One that lowers the price adds nothing to what is left for this request.
      const elsewhere = billed.filter((id) => !request.changeIds.includes(id)).map((id) => changes.find((change) => change.id === id));
      if (elsewhere.some((change) => !change)) return false;
      const cents = centsOf(row, everyRow);
      return cents !== null && cents - elsewhere.reduce((sum, change) => sum + Math.max(0, change!.priceDiffCents + change!.changeFeeCents), 0) >= request.cents;
    },
  };
}

export const isActiveAttempt = (row: Pick<XeroSyncOperation, "status">) => XERO_ACTIVE_OPERATION_STATUSES.some((status) => status === row.status);

/** A link to an invoice that still stands in Xero. */
export const isStandingInvoiceLink = (link: { metadata: Prisma.JsonValue | null }) => !isInvoiceLinkCancelledInXero(link.metadata);

/** Xero has this attempt's invoice: it finished, wholly or with its payment still to record. */
export const reachedXero = (row: Pick<XeroSyncOperation, "status" | "xeroObjectId">) => row.status === "PARTIAL" || (row.status === "SUCCEEDED" && Boolean(row.xeroObjectId));

/**
 * The stamp of the claim the row is held under now, or ended under; null for
 * one the previous version ran. A stamp naming no claim is on a row made for
 * the one attempt.
 */
function stampOfClaim(row: AttemptRow): CreateSendingStamp | null {
  const stamp = readCreateSendingStamp(row.requestPayload);
  if (!stamp) return null;
  return stamp.claimStartedAt === null || stamp.claimStartedAt === row.startedAt?.toISOString() ? stamp : null;
}

/** The previous version wrote the Xero body just before its send, and no stamp. */
const holdsXeroBody = (requestPayload: unknown) => Array.isArray(asRecord(requestPayload)?.invoices);

/**
 * Whether another run is sending this row's invoice to Xero now. A stamp left
 * by an earlier claim cannot say who runs the row, so its body is read as the
 * previous version's: that answer ends with the run.
 */
export function isSendingToXero(row: AttemptRow): boolean {
  if (row.status !== "RUNNING") return false;
  const stamp = stampOfClaim(row);
  return stamp ? stamp.sentAt !== null : holdsXeroBody(row.requestPayload);
}

type KeyedRow = Pick<AttemptRow, "id"> & Partial<Pick<AttemptRow, "correlationKey">>;
/** Whether two rows send one Xero request: the same key, which a retry's row shares with the row it replays. */
export const sharesKey = (row: KeyedRow, other: KeyedRow) => other.id === row.id || (Boolean(row.correlationKey) && other.correlationKey === row.correlationKey);

/**
 * Whether Xero never answered a send of this failed row, so its invoice may be
 * there. A stamp of any claim says that one went out, but only the claim it was
 * written under can say that none did: the previous version keeps a stamp it
 * does not know as it sends, so any other row is judged by its Xero body. Not
 * where the same request reached Xero later, and not where Xero refused it and
 * every send before that was answered. The answer stored beside a stale reset is
 * an earlier claim's, so it proves nothing. Nor does one that ended a later claim
 * than the stamp's: that claim sent nothing, so what was refused was a lookup
 * made on the way (ALP-1154).
 */
function hasUnansweredSend(row: AttemptRow, rows: readonly AttemptRow[]): boolean {
  if (row.status !== "FAILED") return false;
  const stamp = readCreateSendingStamp(row.requestPayload);
  if (!stamp?.firstSentAt && (stampOfClaim(row) !== null || !holdsXeroBody(row.requestPayload))) return false;
  const answersTheSend = row.lastErrorCode !== XERO_ORPHANED_STALE_RUNNING_ERROR_CODE && !stamp?.earlierSendUnanswered && (!stamp?.firstSentAt || stampOfClaim(row) !== null);
  if (answersTheSend && responseProvesXeroRefusedCreate(row.responsePayload)) return false;
  return !rows.some((other) => other.id !== row.id && sharesKey(row, other) && reachedXero(other) && (other.completedAt ?? new Date(0)) > (row.startedAt ?? new Date(0)));
}

/** When each failed row with `row`'s key, itself included, first sent what Xero never answered. Null for one that holds no send time, or no body to say what was sent. */
export function unansweredSendTimes(row: AttemptRow, rows: readonly AttemptRow[]): Array<string | null> {
  return rows
    .filter((other) => sharesKey(row, other) && hasUnansweredSend(other, rows))
    .map((other) => (holdsXeroBody(other.requestPayload) ? (readCreateSendingStamp(other.requestPayload)?.firstSentAt ?? null) : null));
}

/**
 * What Xero may hold of a failed row (ALP-1154), the one reading the enqueue, the
 * officer's retry and the send gate decide on:
 * - `none`: every send of it was answered, or it never went out;
 * - `replayable`: Xero never answered, and still remembers its key, so that same
 *   request may go again;
 * - `unknown`: Xero never answered and may have forgotten the key, so sending it
 *   again could raise a second invoice. A body with no send time on it is one.
 * No other request for the change goes beside either of the last two, whether or
 * not an officer has resolved the row.
 */
export function unansweredSend(row: AttemptRow, rows: readonly AttemptRow[]): "none" | "replayable" | "unknown" {
  if (!hasUnansweredSend(row, rows)) return "none";
  return unansweredSendTimes(row, rows).every(xeroStillKnowsKey) ? "replayable" : "unknown";
}

/**
 * Whether a row still waiting in the queue may already be in Xero, from a send
 * before it was put back: it holds a send's stamp or body, or another row with
 * its key went unanswered. Its amount, and so its key, must not change. One our
 * own cooldown refused holds neither (`withoutUnsentCreate`).
 */
export function queuedRowMayHaveBeenSent(row: AttemptRow, rows: readonly AttemptRow[]): boolean {
  return Boolean(readCreateSendingStamp(row.requestPayload)?.firstSentAt) || holdsXeroBody(row.requestPayload) || unansweredSendTimes(row, rows).length > 0;
}

/** Whether a claimed row's own earlier send can no longer be repeated: Xero may hold its invoice and may have forgotten its key. */
export function ownSendIsTooOld(requestPayload: unknown): boolean {
  const firstSentAt = readCreateSendingStamp(requestPayload)?.firstSentAt ?? null;
  return (firstSentAt !== null || holdsXeroBody(requestPayload)) && !xeroStillKnowsKey(firstSentAt);
}
