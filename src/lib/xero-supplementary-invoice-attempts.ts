import type { Prisma, XeroSyncOperation } from "@prisma/client";

import { isPrimaryInvoiceGapPayload, readGapBilledChangeIds } from "@/lib/additional-capture-receipt-payload";
import { XERO_ACTIVE_OPERATION_STATUSES } from "@/lib/xero-active-operation-statuses";
import { isInvoiceLinkCancelledInXero } from "@/lib/xero-cancelled-invoice-status";
import { asRecord, createLeftNothingInXero, readNumber, readString } from "@/lib/xero-json";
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
 * The key beside a stored body saying whether it is word for word what goes to
 * Xero (`withInvoicesStoredAsSent`): storing hides what looks private, and can put
 * text written like JSON another way and leave no mark (ALP-1179).
 */
export const STORED_AS_SENT_KEY = "invoicesStoredAsSent";

/**
 * How long after its first send an invoice Xero never answered for may go again
 * under the same key (ALP-1154). Xero remembers a key for 6 minutes from the
 * first call (https://developer.xero.com/documentation/guides/idempotent-requests/idempotency/): inside them the same request is answered, not raised again, and
 * past them it is a new invoice. A minute less, for the clocks and a try's own
 * time (`XERO_CREATE_TIME_LIMIT_MS`). It is no proof: the last bytes of a request
 * the app ended could, rarely, still reach Xero after the 6.
 */
export const XERO_KEY_REPLAY_MINUTES = 5;

/**
 * How long one try of the create may take before its request is ended on the wire
 * (`withXeroRequestTimeLimit`). Without it a try begun inside the 5 minutes could
 * still be on its way long after the 6.
 */
export const XERO_CREATE_TIME_LIMIT_MS = 30_000;

/** Whether Xero still remembers the key it first heard at `firstSentAt`. Not where that is not known. */
export const xeroStillKnowsKey = (firstSentAt: string | null): boolean =>
  firstSentAt !== null && Date.now() - Date.parse(firstSentAt) < XERO_KEY_REPLAY_MINUTES * 60_000;

/** A settled share that may be billed only once the invoice being asked for again is known to be in Xero, and is not on that invoice. */
export interface WaitingShare {
  reviewTaskId: string;
  cents: number;
}

/** What a retry's row bills: the queued row it replays, the amount, and every booking change in it. */
export interface SupplementaryRetryRecord {
  sourceId: string;
  cents: number;
  billedChangeIds: string[];
  /**
   * Xero never answered an earlier send of the request this one repeats (ALP-1154).
   * For the two Xero panels only (`extraInvoiceFailureOf`): the enqueue, a Retry and
   * the send gate read that send on the row that made it.
   */
  repeatsUnansweredSend: boolean;
  /**
   * The share this repeat was made for (ALP-1179), written before the call: should
   * the process stop there, nothing else names it. Absent for an officer's own Retry.
   */
  waitingShare?: WaitingShare;
}

/** Where a create stands with Xero, stored on its row before every send. */
export interface CreateSendingStamp {
  /** The claim this was written under: a row claimed again has a new one. */
  claimStartedAt: string | null;
  /** When this claim last went to Xero; null until its send gate let it through. */
  sentAt: string | null;
  /**
   * Set where a send of this row may be in Xero: when Xero first heard its key,
   * as far as any row knew (`keyFirstUsedAt`), else when that send went. Kept across claims.
   */
  firstSentAt: string | null;
  /**
   * When Xero first heard `key` on any try, one it refused included. Xero keeps a
   * key for 6 minutes from its FIRST call, so once a send is unanswered its age
   * counts from here. A key only ever refused may always go again.
   */
  keyFirstUsedAt: string | null;
  /** A send before the last one never got an answer, so a refusal of the last proves nothing about it. */
  earlierSendUnanswered: boolean;
  /** The key of the send `firstSentAt` tells of. A row whose amount changed since has another (`sharesKey`). */
  key: string;
  cents: number;
  billedChangeIds: string[];
}

export type AttemptRow = Pick<XeroSyncOperation, "id" | "status" | "correlationKey" | "startedAt" | "completedAt" | "requestPayload" | "responsePayload" | "lastErrorCode" | "xeroObjectId">;

/** What says whether a row was sent. In a browser its start is text. */
type SentRow = { requestPayload?: unknown; startedAt?: Date | string | null };

const stringsOf = (value: unknown): string[] | null => (Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : null);

/** The payload fields a retry's row carries, for every write of that row's payload. */
export const supplementaryRetryFields = (retry: SupplementaryRetryRecord) => ({ [SUPPLEMENTARY_RETRY_KEY]: retry });

/** The queued row a retry's own row says it replays; null for any other row. */
export const replayedRequestId = (requestPayload: unknown): string | null => readString(asRecord(asRecord(requestPayload)?.[SUPPLEMENTARY_RETRY_KEY])?.sourceId);

function sendFigures(stamp: Record<string, unknown>) {
  return { earlierSendUnanswered: stamp.earlierSendUnanswered === true, cents: readNumber(stamp.cents), billedChangeIds: stringsOf(stamp.billedChangeIds) ?? [] };
}

/**
 * ALP-1295: what a booking's own invoice row remembers of sends Xero never
 * answered, under the extra invoice's own stamp and flag. The first is on the
 * stamp itself; any later one, for another amount, is listed beside it.
 */
export function earlierBookingSend(requestPayload: unknown) {
  const stamp = asRecord(asRecord(requestPayload)?.[CREATE_SENDING_KEY]);
  if (!stamp) return null;
  const figures = sendFigures(stamp);
  const later = Array.isArray(stamp.laterUnansweredSends) ? stamp.laterUnansweredSends : [];
  const laterUnansweredSends = later.map((send) => sendFigures(asRecord(send) ?? {})).map(({ cents, billedChangeIds }) => ({ cents, billedChangeIds }));
  return figures.earlierSendUnanswered ? { ...figures, laterUnansweredSends } : null;
}

export function readCreateSendingStamp(requestPayload: unknown): CreateSendingStamp | null {
  const stamp = asRecord(asRecord(requestPayload)?.[CREATE_SENDING_KEY]);
  if (!stamp) return null;
  const figures = sendFigures(stamp);
  return {
    claimStartedAt: readString(stamp.claimStartedAt),
    sentAt: readString(stamp.sentAt),
    firstSentAt: readString(stamp.firstSentAt),
    keyFirstUsedAt: readString(stamp.keyFirstUsedAt),
    ...figures,
    key: readString(stamp.key) ?? "",
    cents: figures.cents ?? 0,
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
 * send that may have reached Xero, or a row that holds neither. What stays is
 * when Xero first heard the key, on a stamp that still names the claim it was
 * written under: a refusal used the key too.
 */
export function withoutUnsentCreate(row: AttemptRow & Pick<XeroSyncOperation, "queueType">): Record<string, unknown> | null {
  if (row.queueType !== XERO_OUTBOX_SUPPLEMENTARY_INVOICE_TYPE) return null;
  const held = readCreateSendingStamp(row.requestPayload);
  if (!held && !holdsXeroBody(row.requestPayload)) return null;
  const stamp = stampOfClaim(row);
  const unsent = row.status === "FAILED" ? !hasUnansweredSend(row, [row]) : stamp !== null && stamp.firstSentAt === null;
  if (!unsent) return null;
  const request = { ...asRecord(row.requestPayload) };
  delete request[CREATE_SENDING_KEY];
  delete request.invoices;
  delete request[STORED_AS_SENT_KEY];
  if (held?.keyFirstUsedAt && held.claimStartedAt !== null) request[CREATE_SENDING_KEY] = { ...held, sentAt: null, firstSentAt: null, earlierSendUnanswered: false } satisfies CreateSendingStamp;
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
  /** What `row` bills, as far as it or the request sharing its key says; null where neither does. */
  cents: (row: XeroSyncOperation) => number | null;
  /** Whether `row`'s own invoice is in Xero and has not been voided or deleted there. */
  standsInXero: (row: XeroSyncOperation) => boolean;
  /**
   * ALP-1198: whether an officer gave the number of `row`'s invoice, which Xero
   * never answered for, and it has not been voided or deleted since. The row
   * stays FAILED and marked, so {@link standsInXero} does not count it.
   */
  namedByOfficer: (row: XeroSyncOperation) => boolean;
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

  const hasStandingLink = (row: XeroSyncOperation) => links.some((link) => link.localId === row.localId && link.xeroObjectId === row.xeroObjectId && isStandingInvoiceLink(link));

  return {
    rows,
    links,
    billedChangeIds,
    cents: (row) => centsOf(row, everyRow),
    standsInXero: (row) => reachedXero(row) && hasStandingLink(row),
    namedByOfficer: (row) => row.status === "FAILED" && row.manuallyResolvedAt !== null && hasStandingLink(row),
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
function stampOfClaim(row: SentRow): CreateSendingStamp | null {
  const stamp = readCreateSendingStamp(row.requestPayload);
  if (!stamp) return null;
  const startedAt = typeof row.startedAt === "string" ? row.startedAt : row.startedAt?.toISOString();
  return stamp.claimStartedAt === null || stamp.claimStartedAt === startedAt ? stamp : null;
}

/** The previous version wrote the Xero body just before its send, and no stamp. */
const holdsXeroBody = (requestPayload: unknown) => Array.isArray(asRecord(requestPayload)?.invoices);

/** Whether a row itself shows that no send of it is unanswered, whatever another row with its key holds. */
const holdsNoSend = (row: SentRow) => !holdsUnansweredSend(row.requestPayload) && (stampOfClaim(row) !== null || !holdsXeroBody(row.requestPayload));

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

type KeyedRow = Pick<AttemptRow, "id"> & Partial<Pick<AttemptRow, "correlationKey" | "requestPayload">>;
/**
 * The key a row's request went to Xero under, or would go under. Where a send of
 * it may be in Xero that is the stamp's: the previous version can change a queued
 * row's amount, and so its key, after such a send, and what Xero may hold is the first.
 */
function keyOf(row: KeyedRow): string | null {
  const stamp = readCreateSendingStamp(row.requestPayload);
  return (stamp?.firstSentAt ? stamp.key : row.correlationKey) || null;
}
/** Whether two rows send one Xero request: the same key, which a retry's row shares with the row it replays. */
export const sharesKey = (row: KeyedRow, other: KeyedRow) => other.id === row.id || (keyOf(row) !== null && keyOf(other) === keyOf(row));
/** The same, where a row that never said its key may share any other's, asked of either: its retry's row has one and it has none (ALP-1179). */
export const mayShareKey = (row: KeyedRow, other: KeyedRow) => keyOf(row) === null || keyOf(other) === null || sharesKey(row, other);

/**
 * ALP-1179: THE TWO MARKS AN OFFICER CAN PUT ON AN ATTEMPT, and what each stops.
 * A Retry's plan and the last question before every send both ask here, under
 * the keys a mark is written under. So does everything that could ask for a
 * change's full total beside one (`xero-supplementary-invoice-officer-marks.ts`).
 */
/** The row that says the invoice queued as `queuedId` at `queuedAt` was made by hand: that row itself, or any marked since. */
export function markedMadeByHand<Row extends Pick<XeroSyncOperation, "id" | "manuallyResolvedAt">>(rows: readonly Row[], queuedId: string | undefined, queuedAt: Date | undefined): Row | undefined {
  return rows.find((row) => row.manuallyResolvedAt && (row.id === queuedId || (queuedAt && row.manuallyResolvedAt > queuedAt)));
}
/** The row that says no more of `row`'s request goes out: any attempt under its key marked non-replayable. A row with no key may be another's first try. `rows` are of one anchor. */
export function markedNonReplayable<Row extends KeyedRow & Pick<XeroSyncOperation, "replayable">>(row: KeyedRow, rows: readonly Row[]): Row | undefined {
  return rows.find((other) => mayShareKey(row, other) && other.replayable === false);
}

/** When Xero first heard `key`, on any try any of `rows` wrote down; null where none did. */
export function keyFirstUsedAt(key: string, rows: readonly Pick<AttemptRow, "requestPayload">[]): string | null {
  const stamps = rows.map((row) => readCreateSendingStamp(row.requestPayload)).filter((stamp) => stamp?.key === key);
  return stamps.flatMap((stamp) => [stamp!.keyFirstUsedAt, stamp!.firstSentAt]).filter((at) => at !== null).sort()[0] ?? null;
}

/** The rows that end without an invoice and without failing: a waiver, or nothing left to bill. Only their stamp can say a send went out. */
const endedUnraised = (row: Pick<AttemptRow, "status">) => row.status === "SKIPPED" || row.status === "SUCCEEDED";

/**
 * Whether Xero never answered a send of this row, so its invoice may be there,
 * WHATEVER THE ROW'S STATUS: one put back in the queue, claimed again, or closed
 * for a resolved sibling still holds what it sent (ALP-1154). A stamp of any
 * claim says that one went out, but only the claim it was written under can say
 * that none did: the previous version keeps a stamp it does not know as it
 * sends, so any other row is judged by its Xero body. Not where the same request
 * reached Xero later, and not where a failed row's answer shows nothing was
 * raised and every send before that was answered. The answer stored beside a
 * stale reset is an earlier claim's, so it proves nothing. Nor does one that
 * ended a later claim than the stamp's: that claim sent nothing, so what was
 * refused was a lookup made on the way.
 */
function hasUnansweredSend(row: AttemptRow, rows: readonly AttemptRow[]): boolean {
  if (reachedXero(row)) return false;
  const stamp = readCreateSendingStamp(row.requestPayload);
  if (holdsNoSend(row) || (!stamp?.firstSentAt && endedUnraised(row))) return false;
  const answersTheSend = row.status === "FAILED" && row.lastErrorCode !== XERO_ORPHANED_STALE_RUNNING_ERROR_CODE && !stamp?.earlierSendUnanswered && (!stamp?.firstSentAt || stampOfClaim(row) !== null);
  if (answersTheSend && createLeftNothingInXero(row.responsePayload)) return false;
  const since = row.startedAt ?? new Date(stamp?.sentAt ?? stamp?.firstSentAt ?? 0);
  return !rows.some((other) => other.id !== row.id && sharesKey(row, other) && reachedXero(other) && (other.completedAt ?? new Date(0)) > since);
}

/** When each row with `row`'s key, itself included, first sent what Xero never answered. Null for one that holds no send time, or no body to say what was sent. */
export function unansweredSendTimes(row: AttemptRow, rows: readonly AttemptRow[]): Array<string | null> {
  return rows
    .filter((other) => sharesKey(row, other) && hasUnansweredSend(other, rows))
    .map((other) => (holdsXeroBody(other.requestPayload) ? (readCreateSendingStamp(other.requestPayload)?.firstSentAt ?? null) : null));
}

/**
 * What Xero may hold of a row (ALP-1154), the one reading the enqueue, the
 * officer's retry, the late-capture revive and the send gate decide on:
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

/** A request Xero never answered, as the row that sent it stored it: what a repeat sends, unchanged (ALP-1179). */
export interface StoredSend {
  /** The row that made the send. */
  operationId: string;
  /** The body of the create, exactly as stored. */
  invoices: unknown[];
  /** How its lines were built, stored beside them. */
  priceLines: unknown;
  /** The settled review shares those lines itemise; null where the row does not say which (the previous version's). */
  itemisedShareTaskIds: string[] | null;
  /** When Xero first heard the key, as far as any row knows. */
  firstUsedAt: string;
}

/**
 * ALP-1179 (`INV-PAY-183`): THE REQUEST A REPEAT OF `row` SENDS. Xero answers a key
 * it remembers only for the same request, so a repeat is the earliest unanswered
 * send of that key word for word, never one built again: its date, contact or lines
 * could differ by then. Null where no send is unanswered, so there is nothing to
 * repeat. `unrepeatable` where there is one that must not go again: Xero may have
 * forgotten the key, no body or send time is stored, or the row does not say its
 * body is what was sent (`STORED_AS_SENT_KEY`; the previous version's never does).
 */
export function storedSendToRepeat(row: AttemptRow, rows: readonly AttemptRow[]): StoredSend | "unrepeatable" | null {
  const sends = rows
    .filter((other) => sharesKey(row, other) && hasUnansweredSend(other, rows))
    .map((sent) => ({ sent, stamp: readCreateSendingStamp(sent.requestPayload), request: asRecord(sent.requestPayload) }));
  if (sends.length === 0) return null;
  if (sends.some(({ stamp, request }) => !stamp?.firstSentAt || !holdsXeroBody(request))) return "unrepeatable";
  const sentAt = ({ stamp, sent }: (typeof sends)[number]) => [stamp!.firstSentAt, stamp!.sentAt ?? stamp!.firstSentAt, sent.id].join(" ");
  const first = sends.sort((left, right) => (sentAt(left) < sentAt(right) ? -1 : 1))[0]!;
  const firstUsedAt = [keyFirstUsedAt(first.stamp!.key, rows), first.stamp!.firstSentAt!].filter((at) => at !== null).sort()[0]!;
  const invoices = first.request!.invoices as unknown[];
  if (!xeroStillKnowsKey(firstUsedAt) || invoices.length !== 1 || first.request![STORED_AS_SENT_KEY] !== true) return "unrepeatable";
  const priceLines = first.request!.priceLines ?? null;
  const itemisedShareTaskIds = stringsOf(first.request!.itemisedShareTaskIds) ?? (asRecord(priceLines)?.shareCount ? null : []);
  return { operationId: first.sent.id, invoices, priceLines, itemisedShareTaskIds, firstUsedAt };
}

/**
 * Whether a row still waiting in the queue may already be in Xero, from a send
 * before it was put back: it holds a send's stamp or body, or another row with
 * its key went unanswered. Its amount, and so its key, must not change. One our
 * own cooldown refused holds neither (`withoutUnsentCreate`).
 */
export function queuedRowMayHaveBeenSent(row: AttemptRow, rows: readonly AttemptRow[]): boolean {
  return holdsUnansweredSend(row.requestPayload) || holdsXeroBody(row.requestPayload) || unansweredSendTimes(row, rows).length > 0;
}

/** Whether the row itself holds a send Xero never answered, by its own stamp. */
export function holdsUnansweredSend(requestPayload: unknown): boolean {
  return Boolean(readCreateSendingStamp(requestPayload)?.firstSentAt);
}

/**
 * What the two Xero panels tell `explainXeroFailure` of the row they show. An
 * invoice that reached Xero still holds its send's stamp, so that is asked first:
 * Xero did answer, and only its payment is left. While a Retry records that, the
 * row is RUNNING and only the invoice's id on it says so. A Retry's own row
 * holds no stamp of the send it repeats, so its record is asked too, and a record
 * that does not say (the previous version's) promises nothing. Safe in a browser.
 */
export function extraInvoiceFailureOf(row: Parameters<typeof isSupplementaryInvoiceCreate>[0] & Pick<AttemptRow, "status" | "xeroObjectId"> & SentRow) {
  const extraInvoice = isSupplementaryInvoiceCreate(row);
  const invoiceInXero = extraInvoice && (reachedXero(row) || Boolean(row.xeroObjectId));
  const retry = asRecord(asRecord(row.requestPayload)?.[SUPPLEMENTARY_RETRY_KEY]);
  const notInXeroYet = extraInvoice && !invoiceInXero;
  return {
    extraInvoice,
    invoiceInXero,
    earlierSendUnanswered: notInXeroYet && (holdsUnansweredSend(row.requestPayload) || retry?.repeatsUnansweredSend === true),
    nothingOfItInXero: notInXeroYet && holdsNoSend(row) && (retry === null || retry.repeatsUnansweredSend === false),
  };
}

/**
 * ALP-1179: the settled share a repeat ended without billing, in cents, for the
 * officer who resets or reads that row; null where it names none, is still on its
 * way, finished, or was resolved. Safe in a browser.
 */
export function waitingShareCentsOf(row: { requestPayload?: unknown; status: string; staleRunning?: boolean; manuallyResolvedAt?: Date | string | null }): number | null {
  if (row.manuallyResolvedAt || !(row.staleRunning || row.status === "FAILED" || row.status === "PARTIAL")) return null;
  return readNumber(asRecord(asRecord(asRecord(row.requestPayload)?.[SUPPLEMENTARY_RETRY_KEY])?.waitingShare)?.cents);
}

/** Whether a send of this row that may be in Xero went under another key than `key`. Xero would raise a second invoice for `key`. */
export function sentUnderAnotherKey(requestPayload: unknown, key: string): boolean {
  return holdsUnansweredSend(requestPayload) && readCreateSendingStamp(requestPayload)!.key !== key;
}

/**
 * Whether a row's own earlier send can no longer be repeated under `key`, the
 * one about to go: Xero may hold its invoice, and has forgotten its key or never
 * heard this one. The previous version can raise a queued row's amount, and so
 * change its key, after a send this version left unanswered on it.
 */
export function ownSendIsTooOld(requestPayload: unknown, key: string): boolean {
  if (sentUnderAnotherKey(requestPayload, key)) return true;
  const firstSentAt = readCreateSendingStamp(requestPayload)?.firstSentAt ?? null;
  return (firstSentAt !== null || holdsXeroBody(requestPayload)) && !xeroStillKnowsKey(firstSentAt);
}

/**
 * Whether the app may still send a queued row that may already be in Xero, by
 * itself, once it is claimed: every send of its key that Xero never answered is
 * one Xero still remembers. An officer must not raise it by hand meanwhile.
 */
export function queuedRowMayStillGo(row: AttemptRow, rows: readonly AttemptRow[]): boolean {
  return !ownSendIsTooOld(row.requestPayload, row.correlationKey ?? "") && unansweredSendTimes(row, rows).every(xeroStillKnowsKey);
}
