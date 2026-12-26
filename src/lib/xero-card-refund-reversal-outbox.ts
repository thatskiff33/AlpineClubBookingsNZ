/**
 * The queued invoice that puts a failed card refund's money back in the
 * Stripe account (#4369, `INV-PAY-151`). The worker lives in
 * `xero-card-refund-reversal-invoice.ts`. This module only names the queue
 * type and reads the payload, so the shared outbox payload module stays
 * inside its line budget.
 */
import type { Prisma } from "@prisma/client";
import { isCalendarDate } from "@/lib/club-time";
import { cancelledInvoiceStatus, isInvoiceLinkCancelledInXero } from "@/lib/xero-cancelled-invoice-status";
import { asRecord, readNumber, readString } from "@/lib/xero-json";
import { buildXeroInvoiceUrl } from "@/lib/xero-links";
import { ReversalInvoiceRecordFailedError } from "@/lib/xero-unrecorded-reversal-invoice";

// Anchored on the Payment; the close record is in the payload and the
// idempotency key.
export const XERO_OUTBOX_CARD_REFUND_REVERSAL_INVOICE_TYPE = "CARD_REFUND_REVERSAL_INVOICE";
export const CARD_REFUND_REVERSAL_INVOICE_ROLE = "CARD_REFUND_REVERSAL_INVOICE";
export const CARD_REFUND_REVERSAL_PAYMENT_ROLE = "CARD_REFUND_REVERSAL_PAYMENT";

/**
 * An invoice create on a Payment that bills the member. A reversal invoice is
 * not one of those (`INV-PAY-151`): readers that treat any invoice create on
 * the Payment as the booking's bill exclude it with this.
 *
 * #5017 review: null-safe. `queueType` is nullable and a plain
 * `NOT: { queueType: X }` is SQL `NOT (queueType = X)`, which also drops every
 * row with no queue type - an older booking-invoice create among them. The
 * `not: null` keeps those rows: `NOT (queueType = X AND queueType IS NOT NULL)`.
 */
export const NOT_CARD_REFUND_REVERSAL_INVOICE = {
  NOT: { queueType: { equals: XERO_OUTBOX_CARD_REFUND_REVERSAL_INVOICE_TYPE, not: null } },
} as const;

/** The same exclusion on an invoice link, which is named by role rather than queue type. */
export const NOT_CARD_REFUND_REVERSAL_INVOICE_LINK = {
  NOT: { role: CARD_REFUND_REVERSAL_INVOICE_ROLE },
} as const;

/**
 * Cents a live reversal invoice still takes off refund-note coverage. A voided
 * or deleted one, or one with no recorded amount, takes off nothing
 * (`INV-PAY-151`). A reversal that has not reached Xero has no link, so it is
 * not passed here.
 */
export function liveCardRefundReversalCents(metadata: unknown): number {
  return isInvoiceLinkCancelledInXero(metadata) ? 0 : raisedCardRefundReversalCents(metadata);
}

/**
 * #4370: cents a reversal invoice was raised for, live, voided or deleted. A
 * voided link keeps its stored cents (`retiredCardRefundReversalLink`), so the
 * inbound recount can tell a failed refund a reversal answered - even one
 * voided since, which then subtracts nothing - from one never reversed.
 */
export function raisedCardRefundReversalCents(metadata: unknown): number {
  const cents = asRecord(metadata)?.amountCents;
  return typeof cents === "number" && Number.isInteger(cents) && cents > 0 ? cents : 0;
}

/**
 * #5017 review (money M1, `INV-PAY-151`): THE REVERSALS A CLOSE HAS QUEUED
 * THAT HAVE NOT REACHED XERO YET. Coverage subtracts only a linked reversal
 * (`liveCardRefundReversalCents`), so a later close sizing its cover would
 * count a queued, sending or FAILED one's card note as still standing and
 * reverse it again. This is the payload amount of each of the payment's
 * reversal rows that is not CANCELLED and whose close has no reversal link
 * yet, active or retired. A linked one is coverage's to count; a voided one
 * reverses nothing. A row whose payload cannot be read counts nothing, as the
 * worker would raise nothing from it.
 *
 * #6010 follow-up (ALP-1102): RESOLVED BY HAND IS NOT AN ANSWER. Such a row is
 * never run again, but the officer may have made the invoice in Xero. Until they
 * give its number (which links it) or say none was made
 * (`saysNoReversalInvoiceWasMade`), it is still counted here, for every caller:
 * cover may yet fall. One stated as never made leaves the note standing in Xero
 * for good, so it is pending nowhere and the note goes on counting as cover.
 */
export async function readPendingCardRefundReversalCents(
  db: Pick<Prisma.TransactionClient, "xeroSyncOperation" | "xeroObjectLink">,
  paymentId: string,
): Promise<number> {
  return (await readPendingReversalRows(db, { localId: paymentId })).reduce((sum, row) => sum + row.payload.amountCents, 0);
}

/**
 * The reversal rows an officer resolved by hand that say neither that their
 * invoice was made nor that none was: on these payments, or on any. Cover rests
 * on the answer, so the Xero operations list keeps asking (`INV-INT-054`) and a
 * voided note it could add to is not answered meanwhile (`INV-ADDPAY-069`).
 */
export async function readUnstatedReversalRowIds(
  db: Pick<Prisma.TransactionClient, "xeroSyncOperation" | "xeroObjectLink">,
  localId?: string | { in: string[] },
): Promise<string[]> {
  const rows = await readPendingReversalRows(db, { ...(localId === undefined ? {} : { localId }), manuallyResolvedAt: { not: null } });
  return rows.map((row) => row.id);
}

/**
 * The failures an officer may still have to act on: none resolved by hand, but
 * for a failed card refund's reversal that does not say whether its invoice was
 * made (ALP-1102, `readUnstatedReversalRowIds`).
 */
export function failuresToActOnWhere(unstatedReversalIds: string[]): Prisma.XeroSyncOperationWhereInput {
  return unstatedReversalIds.length === 0 ? { manuallyResolvedAt: null } : { OR: [{ manuallyResolvedAt: null }, { id: { in: unstatedReversalIds } }] };
}

/** The reversal rows whose invoice may yet stand in Xero with no link here: see `readPendingCardRefundReversalCents`. */
async function readPendingReversalRows(
  db: Pick<Prisma.TransactionClient, "xeroSyncOperation" | "xeroObjectLink">,
  where: { localId?: string | { in: string[] }; manuallyResolvedAt?: { not: null } },
) {
  const rows = await db.xeroSyncOperation.findMany({
    where: {
      direction: "OUTBOUND",
      entityType: "INVOICE",
      operationType: "CREATE",
      localModel: "Payment",
      queueType: XERO_OUTBOX_CARD_REFUND_REVERSAL_INVOICE_TYPE,
      status: { not: "CANCELLED" },
      ...where,
    },
    select: { id: true, requestPayload: true, responsePayload: true, manuallyResolvedAt: true },
  });
  if (rows.length === 0) return [];
  const linkedCloses = await readReversalLinkedCloses(db, where.localId);
  return rows.flatMap((row) => {
    const payload = readCardRefundReversalInvoicePayload(row.requestPayload);
    if (!payload || linkedCloses.has(payload.closeTaskId) || saysNoReversalInvoiceWasMade(row)) return [];
    return [{ id: row.id, payload }];
  });
}

/** Every reversal invoice's link on a payment, or on every payment: live, voided or deleted (`INV-SSOT-001`). */
export const reversalInvoiceLinksWhere = (localId?: Prisma.XeroObjectLinkWhereInput["localId"]) =>
  ({ localModel: "Payment", ...(localId === undefined ? {} : { localId }), xeroObjectType: "INVOICE", role: CARD_REFUND_REVERSAL_INVOICE_ROLE }) satisfies Prisma.XeroObjectLinkWhereInput;

/** The close a reversal's link answers, or null where it names none. */
export const reversalLinkCloseId = (metadata: unknown): string | null => readString(asRecord(metadata)?.closeTaskId);

/** The closes a reversal invoice is on record for, live, voided or deleted. */
export async function readReversalLinkedCloses(
  db: Pick<Prisma.TransactionClient, "xeroObjectLink">,
  localId?: Prisma.XeroObjectLinkWhereInput["localId"],
): Promise<Set<string>> {
  const links = await db.xeroObjectLink.findMany({
    where: reversalInvoiceLinksWhere(localId),
    select: { metadata: true },
  });
  return new Set(links.flatMap((link) => reversalLinkCloseId(link.metadata) ?? []));
}

/** What a close has on record: a reversal invoice not known to be cancelled, with the ids of any it stands in place of, or only voided and deleted ones. */
export type CloseReversalStanding = { live: true; invoiceNumber: string | null; inPlaceOf: string[] } | { live: false };

/**
 * ALP-1160 (`INV-INT-054`): whether a reversal link is live: not voided or
 * deleted in Xero, by the status its last read recorded, never by `active`,
 * which another write can turn back on. One with no status is live.
 */
const isLiveReversalLink = (link: { metadata: unknown }): boolean => !isInvoiceLinkCancelledInXero(link.metadata);

/** The first of a close's reversal links that is live. */
export function liveReversalLink<T extends { metadata: unknown }>(links: readonly T[]): T | undefined {
  return links.find(isLiveReversalLink);
}

/** The standing of each close with a reversal invoice on record (`liveReversalLink`). */
export async function readReversalStandingByClose(db: Pick<Prisma.TransactionClient, "xeroObjectLink">, localId: string | { in: string[] }): Promise<Map<string, CloseReversalStanding>> {
  const links = await db.xeroObjectLink.findMany({
    where: reversalInvoiceLinksWhere(localId),
    select: { xeroObjectId: true, xeroObjectNumber: true, metadata: true },
  });
  const byClose = new Map<string, typeof links>();
  for (const link of links) {
    const closeTaskId = reversalLinkCloseId(link.metadata);
    if (closeTaskId) byClose.set(closeTaskId, [...(byClose.get(closeTaskId) ?? []), link]);
  }
  return new Map([...byClose].map(([closeTaskId, ofClose]): [string, CloseReversalStanding] => {
    const live = liveReversalLink(ofClose);
    if (!live) return [closeTaskId, { live: false }];
    const inPlaceOf = ofClose.filter((link) => !isLiveReversalLink(link)).map((link) => link.xeroObjectId);
    return [closeTaskId, { live: true, invoiceNumber: live.xeroObjectNumber, inPlaceOf }];
  }));
}

/**
 * The one link of a reversal invoice to its close, whether the worker made it
 * or an officer gave its number: cover rests on it (`liveCardRefundReversalCents`).
 */
export function cardRefundReversalInvoiceLink(
  reversal: Pick<QueuedCardRefundReversalInvoiceOutboxPayload, "paymentId" | "closeTaskId" | "amountCents" | "bookingId">,
  invoice: { invoiceId: string; invoiceNumber: string | null; documentDate: string | null },
  metadata: Record<string, unknown> = {},
) {
  const { paymentId, closeTaskId, amountCents, bookingId } = reversal;
  return {
    localModel: "Payment",
    localId: paymentId,
    xeroObjectType: "INVOICE",
    xeroObjectId: invoice.invoiceId,
    xeroObjectNumber: invoice.invoiceNumber,
    xeroObjectUrl: buildXeroInvoiceUrl(invoice.invoiceId),
    role: CARD_REFUND_REVERSAL_INVOICE_ROLE,
    metadata: { closeTaskId, amountCents, bookingId, ...(invoice.documentDate ? { documentDate: invoice.documentDate } : {}), ...metadata },
  };
}

/** The link-metadata key of an invoice an officer made and gave the number of. */
export const REVERSAL_RECORDED_BY_HAND_KEY = "recordedByHand";

/** The response-payload key of an officer's statement that no reversal invoice was made in Xero. */
const NO_REVERSAL_INVOICE_MADE_KEY = "noReversalInvoiceMade";

/** Whether an officer who resolved this row by hand said no reversal invoice was made. A row not resolved says nothing. */
export function saysNoReversalInvoiceWasMade(row: { manuallyResolvedAt: Date | null; responsePayload: unknown }): boolean {
  return row.manuallyResolvedAt !== null && asRecord(asRecord(row.responsePayload)?.[NO_REVERSAL_INVOICE_MADE_KEY]) !== null;
}

/** The response-payload key of the Xero id of an invoice Xero made for this row that is not recorded (`REVERSAL_INVOICE_UNRECORDED`). */
const UNRECORDED_REVERSAL_INVOICE_KEY = "unrecordedReversalInvoiceId";

/** The Xero id of the unrecorded invoice the row names, or null. */
export function namedReversalInvoiceId(responsePayload: unknown): string | null {
  return readString(asRecord(responsePayload)?.[UNRECORDED_REVERSAL_INVOICE_KEY]);
}

/**
 * The row's response payload saying one thing of its invoice: that an officer
 * said none was made, that Xero made one nobody has recorded, or, given
 * neither, that nothing is left to answer. Whatever it said before is taken out.
 */
export function responsePayloadStating(responsePayload: unknown, says: { noneMadeAt: Date } | { unrecordedInvoiceId: string } | null): Prisma.InputJsonObject {
  const kept = { ...asRecord(responsePayload) };
  delete kept[NO_REVERSAL_INVOICE_MADE_KEY];
  delete kept[UNRECORDED_REVERSAL_INVOICE_KEY];
  if (says && "noneMadeAt" in says) kept[NO_REVERSAL_INVOICE_MADE_KEY] = { at: says.noneMadeAt.toISOString() };
  if (says && "unrecordedInvoiceId" in says) kept[UNRECORDED_REVERSAL_INVOICE_KEY] = says.unrecordedInvoiceId;
  return kept as Prisma.InputJsonObject;
}

/**
 * What a failed run stores as its row's response: undefined, the error itself,
 * unless its record failed, when the row keeps the invoice's id beside it.
 */
export function failedReversalResponse(error: unknown): Prisma.InputJsonObject | undefined {
  return error instanceof ReversalInvoiceRecordFailedError ? responsePayloadStating({ error }, { unrecordedInvoiceId: error.invoiceId }) : undefined;
}

/** The links one close holds under a reversal role: its invoice, or that invoice's Stripe receipt (`INV-SSOT-001`). */
export function reversalLinksOfCloseWhere(paymentId: string, closeTaskId: string, role: string) {
  return { localModel: "Payment", localId: paymentId, role, metadata: { path: ["closeTaskId"], equals: closeTaskId } } satisfies Prisma.XeroObjectLinkWhereInput;
}

/** The latest of those links, an active one first. */
export async function reversalLinkOfClose(db: Pick<Prisma.TransactionClient, "xeroObjectLink">, { paymentId, closeTaskId }: { paymentId: string; closeTaskId: string }, role: string) {
  return db.xeroObjectLink.findFirst({
    where: reversalLinksOfCloseWhere(paymentId, closeTaskId, role),
    orderBy: [{ active: "desc" }, { createdAt: "desc" }],
    select: { xeroObjectId: true, xeroObjectNumber: true, active: true, metadata: true },
  });
}

/**
 * ALP-1160 (`INV-INT-055`): whether an officer recorded a reversal invoice for
 * the close. A number is taken only on a row no run holds and none can take
 * again, so a run still alive that finds one is over.
 */
export async function reversalRecordedByHand(db: Pick<Prisma.TransactionClient, "xeroObjectLink">, close: { paymentId: string; closeTaskId: string }): Promise<boolean> {
  const links = await db.xeroObjectLink.findMany({ where: reversalLinksOfCloseWhere(close.paymentId, close.closeTaskId, CARD_REFUND_REVERSAL_INVOICE_ROLE), select: { metadata: true } });
  return links.some((link) => asRecord(link.metadata)?.[REVERSAL_RECORDED_BY_HAND_KEY] === true);
}

/** Whether the invoice is on record as the reversal of some failed refund, on any payment: live, voided or deleted. */
export async function isRecordedReversalInvoice(db: Pick<Prisma.TransactionClient, "xeroObjectLink">, invoiceId: string): Promise<boolean> {
  return (await db.xeroObjectLink.findFirst({ where: { xeroObjectType: "INVOICE", xeroObjectId: invoiceId, role: CARD_REFUND_REVERSAL_INVOICE_ROLE }, select: { id: true } })) !== null;
}

/**
 * What an inbound read of this invoice does to its reversal link (`INV-PAY-151`).
 * A voided or deleted invoice retires the link, keeping the cents already
 * stored. Any other status, and any other role, changes nothing.
 */
export function retiredCardRefundReversalLink(
  role: string,
  invoiceStatus: unknown,
): { active: false; metadata: { status: string }; mergeMetadata: true } | null {
  if (role !== CARD_REFUND_REVERSAL_INVOICE_ROLE) return null;
  const status = cancelledInvoiceStatus(invoiceStatus);
  if (!status) return null;
  return { active: false, metadata: { status }, mergeMetadata: true };
}

/**
 * The covered cents of one Paid another way close, and the club day of that
 * close. The worker dates the invoice that day, or the first open day after a
 * Xero lock, and keeps this day in the reference.
 */
export interface QueuedCardRefundReversalInvoiceOutboxPayload {
  queueType: typeof XERO_OUTBOX_CARD_REFUND_REVERSAL_INVOICE_TYPE;
  bookingId: string;
  paymentId: string;
  closeTaskId: string;
  amountCents: number;
  /** `YYYY-MM-DD`, the club's calendar day of the close. */
  closedOn: string;
}

export function readCardRefundReversalInvoicePayload(
  value: unknown,
): QueuedCardRefundReversalInvoiceOutboxPayload | null {
  const payload = asRecord(value);
  if (!payload) return null;
  const bookingId = readString(payload.bookingId);
  const paymentId = readString(payload.paymentId);
  const closeTaskId = readString(payload.closeTaskId);
  const amountCents = readNumber(payload.amountCents);
  const closedOn = readString(payload.closedOn);
  if (
    !bookingId ||
    !paymentId ||
    !closeTaskId ||
    amountCents === null ||
    !Number.isInteger(amountCents) ||
    amountCents <= 0 ||
    !closedOn ||
    // A real day, not just the shape: the close writes `closedOn` from the club
    // day, so a non-day can only be corruption, and the worker would date a Xero
    // invoice from it.
    !isCalendarDate(closedOn)
  ) {
    return null;
  }
  return {
    queueType: XERO_OUTBOX_CARD_REFUND_REVERSAL_INVOICE_TYPE,
    bookingId,
    paymentId,
    closeTaskId,
    amountCents,
    closedOn,
  };
}
