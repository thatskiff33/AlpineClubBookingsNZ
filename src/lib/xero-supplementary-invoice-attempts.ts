import type { Prisma, XeroSyncOperation } from "@prisma/client";

import { isPrimaryInvoiceGapPayload, readGapBilledChangeIds } from "@/lib/additional-capture-receipt-payload";
import { XERO_ACTIVE_OPERATION_STATUSES } from "@/lib/xero-active-operation-statuses";
import { isInvoiceLinkCancelledInXero } from "@/lib/xero-cancelled-invoice-status";
import { asRecord, readNumber, readString, responseProvesXeroRefusedCreate } from "@/lib/xero-json";
import { XERO_ORPHANED_STALE_RUNNING_ERROR_CODE } from "@/lib/xero-operation-error-codes";
import { readQueueType, supplementaryInvoiceBilledCents, XERO_OUTBOX_SUPPLEMENTARY_INVOICE_TYPE } from "@/lib/xero-operation-outbox-payload";
import { STALE_RUNNING_XERO_OPERATION_MINUTES } from "@/lib/xero-stale-operations";
import type { XeroSupplementaryInvoiceAnchorModel } from "@/lib/xero-supplementary-invoice-key";
import { SUPPLEMENTARY_INVOICE_ATTEMPT_WHERE } from "@/lib/xero-supplementary-invoice-statuses";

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
 * How long a claim ran, at the least, for its failure to be read as "it may be
 * in Xero": a minute inside the stale reset's own, because a late failure
 * overwrites the code the reset wrote. Always past the 6 minutes Xero keeps an
 * idempotency key, so sending again would raise a second invoice.
 */
const SLOW_SEND_MINUTES = STALE_RUNNING_XERO_OPERATION_MINUTES - 1;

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

type AttemptRow = Pick<XeroSyncOperation, "id" | "status" | "correlationKey" | "startedAt" | "completedAt" | "requestPayload" | "responsePayload" | "lastErrorCode" | "xeroObjectId">;
type AttemptKind = Pick<XeroSyncOperation, "direction" | "entityType" | "operationType" | "localModel" | "localId" | "requestPayload"> & { queueType?: string | null };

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
 * An invoice create of a booking change, of a review share's second ask, or of
 * the booking itself; never the kept late capture's own invoice. A retry's row
 * has no queue type. On a `Booking` such a row could be any invoice, so there
 * the type must say so.
 */
export function isSupplementaryInvoiceCreate(operation: AttemptKind): boolean {
  if (operation.direction !== "OUTBOUND" || operation.entityType !== "INVOICE" || operation.operationType !== "CREATE" || !operation.localId) return false;
  const queueType = operation.queueType ?? readQueueType(operation.requestPayload);
  if (operation.localModel === "Booking") return queueType === XERO_OUTBOX_SUPPLEMENTARY_INVOICE_TYPE;
  if (operation.localModel !== "BookingModification" && operation.localModel !== "ManualRefundTask") return false;
  return !queueType || queueType === XERO_OUTBOX_SUPPLEMENTARY_INVOICE_TYPE;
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
  links: Array<{ metadata: Prisma.JsonValue | null }>;
  billedChangeIds: (row: XeroSyncOperation) => string[];
  /** Whether `row` already asks for all of `request`, so nothing more has to be queued. */
  covers: (row: XeroSyncOperation, request: { localId: string; changeIds: readonly string[]; cents: number }) => boolean;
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
const holdsXeroBody = (row: AttemptRow) => Array.isArray(asRecord(row.requestPayload)?.invoices);

/**
 * Whether another run is sending this row's invoice to Xero now. A stamp left
 * by an earlier claim cannot say who runs the row, so its body is read as the
 * previous version's: that answer ends with the run.
 */
export function isSendingToXero(row: AttemptRow): boolean {
  if (row.status !== "RUNNING") return false;
  const stamp = stampOfClaim(row);
  return stamp ? stamp.sentAt !== null : holdsXeroBody(row);
}

/**
 * Whether Xero never answered a send of this failed row, so its invoice may be
 * there. A stamp of any claim says whether one went out; only a row with none
 * is judged by its Xero body. Not where the same request reached Xero later,
 * and not where Xero refused it and every send before that was answered. The
 * answer stored beside a stale reset is an earlier claim's, so it proves nothing.
 */
function hasUnansweredSend(row: AttemptRow, rows: readonly AttemptRow[]): boolean {
  if (row.status !== "FAILED") return false;
  const stamp = readCreateSendingStamp(row.requestPayload);
  if (stamp ? !stamp.firstSentAt : !holdsXeroBody(row)) return false;
  if (row.lastErrorCode !== XERO_ORPHANED_STALE_RUNNING_ERROR_CODE && !stamp?.earlierSendUnanswered && responseProvesXeroRefusedCreate(row.responsePayload)) return false;
  return !rows.some(
    (other) => other.id !== row.id && row.correlationKey !== null && other.correlationKey === row.correlationKey && reachedXero(other) && (other.completedAt ?? new Date(0)) > (row.startedAt ?? new Date(0)),
  );
}

/**
 * Whether a failed row's invoice may be in Xero with its key already forgotten
 * there: an unanswered send whose claim was reset as stale, or ran about as
 * long. Nothing may be sent beside it, whether or not an officer resolved it.
 */
export function mayHaveBeenSentSlowly(row: AttemptRow, rows: readonly AttemptRow[]): boolean {
  if (!hasUnansweredSend(row, rows)) return false;
  if (row.lastErrorCode === XERO_ORPHANED_STALE_RUNNING_ERROR_CODE) return true;
  if (!row.startedAt || !row.completedAt) return false;
  return row.completedAt.getTime() - row.startedAt.getTime() >= SLOW_SEND_MINUTES * 60_000;
}

/** An unanswered send its row recorded: another request's retry is not sent beside it. */
export const hasStampedUnansweredSend = (row: AttemptRow, rows: readonly AttemptRow[]) => Boolean(readCreateSendingStamp(row.requestPayload)?.firstSentAt) && hasUnansweredSend(row, rows);
