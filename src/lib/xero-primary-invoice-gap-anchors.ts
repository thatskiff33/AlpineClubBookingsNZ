/**
 * #3980 (review rounds 1 and 2): which edits a primary invoice's worth gap
 * belongs to, read at the gap check.
 *
 * The edits that settled against the primary invoice are marked
 * (`markedPrimaryInvoiceEditsWhere`). From them:
 *
 *  - THE RACING EDITS ({@link racingMarkedEdits}, round 2 F1): the marked edits
 *    the create's snapshot did not hold (`markedModificationIdsAtBuild`) - the
 *    ones that landed while it was in flight. An edit the snapshot held is
 *    already on the primary invoice's lines; anchoring a gap on it would bill a
 *    re-base's or a school naming's money (writers that mark nothing) as that
 *    old edit's. Where the create's operation is a replay of an earlier one
 *    (`replayCutoff`), an edit made before that earlier operation is no racing
 *    edit either.
 *  - THE ANCHOR of a shortfall's supplementary invoice
 *    ({@link primaryInvoiceGapAnchors}): a racing edit that moved money and has
 *    no edit-financial review. A $0 edit explains no gap, and a reviewed edit's
 *    review bills its share on a supplementary invoice anchored on that same
 *    edit (round 1 M3).
 *  - THE RACING REDUCTIONS ({@link racingReductionSettlement}): how the
 *    reductions behind an overcharge settled, so the treasurer accounts for any
 *    refund paid out. None when no reduction landed mid-create (round 2 M3).
 */
import type { Prisma, XeroSyncOperation } from "@prisma/client";
import { recordedPrimaryInvoiceSettlement, type PrimaryInvoiceEditSettlement } from "@/lib/booking-primary-invoice-claim";
import { prisma } from "@/lib/prisma";
import { asRecord } from "@/lib/xero-json";
import { markedPrimaryInvoiceEditsWhere } from "@/lib/xero-primary-invoice-read";
import { buildXeroBookingInvoiceCorrelationKey } from "@/lib/xero-booking-invoice-key";
import {
  parsePrimaryInvoiceFeeAtLink,
  PRIMARY_INVOICE_FEE_AT_LINK_KEY,
  type PrimaryInvoiceFeeAtLink,
} from "@/lib/xero-primary-invoice-fee-at-link";
import { isPrimaryInvoiceGapPayload } from "@/lib/additional-capture-receipt-payload";
import { readQueuedOutboxPayload, XERO_OUTBOX_SUPPLEMENTARY_INVOICE_TYPE } from "@/lib/xero-operation-outbox-payload";
import { isActiveAttempt, reachedXero, readSupplementaryInvoiceAttempts, sharesKey } from "@/lib/xero-supplementary-invoice-attempts";
import { readOfficerMarkedMoney } from "@/lib/xero-supplementary-invoice-officer-marks";
import { SUPPLEMENTARY_INVOICE_ATTEMPT_WHERE } from "@/lib/xero-supplementary-invoice-statuses";

export type MarkedPrimaryInvoiceEdit = {
  id: string;
  priceDiffCents: number;
  changeFeeCents: number;
  newData: unknown;
  createdAt: Date;
};

/** The booking's marked edits, newest first. */
/** #3953: the reads below run on a caller's client where it passes one - a transaction, or the repair tool's. */
export type GapAnchorStore = Pick<
  Prisma.TransactionClient,
  "bookingModification" | "manualRefundTask" | "xeroSyncOperation" | "xeroObjectLink"
>;

export async function readMarkedPrimaryInvoiceEdits(
  bookingId: string,
  store: Pick<GapAnchorStore, "bookingModification"> = prisma,
): Promise<MarkedPrimaryInvoiceEdit[]> {
  return store.bookingModification.findMany({
    where: markedPrimaryInvoiceEditsWhere(bookingId),
    orderBy: { createdAt: "desc" },
    select: { id: true, priceDiffCents: true, changeFeeCents: true, newData: true, createdAt: true },
  });
}

/**
 * When the operation that stored these figures is a REPLAY - not the booking's
 * first invoice create operation - when that first one was made: an edit made
 * before it was read by the create that Xero's invoice came from. Null for a
 * first create, or when the figures' operation is not known.
 */
export async function primaryInvoiceReplayCutoff(
  bookingId: string,
  figuresOperationId: string | undefined,
  store: Pick<GapAnchorStore, "xeroSyncOperation"> = prisma,
): Promise<Date | null> {
  if (!figuresOperationId) return null;
  const first = await store.xeroSyncOperation.findFirst({
    where: {
      direction: "OUTBOUND",
      entityType: "INVOICE",
      operationType: "CREATE",
      correlationKey: buildXeroBookingInvoiceCorrelationKey(bookingId),
    },
    orderBy: { createdAt: "asc" },
    select: { id: true, createdAt: true },
  });
  return first && first.id !== figuresOperationId ? first.createdAt : null;
}

/**
 * The marked edits that landed while the create was in flight: not in its
 * snapshot, and not before the operation it replays. A record written before
 * the snapshot existed (`markedAtBuild` undefined) cannot tell, so every marked
 * edit counts, as before.
 */
export function racingMarkedEdits(
  marked: readonly MarkedPrimaryInvoiceEdit[],
  markedAtBuild: readonly string[] | undefined,
  replayCutoff: Date | null,
): MarkedPrimaryInvoiceEdit[] {
  const known = new Set(markedAtBuild ?? []);
  return marked.filter(
    (edit) => !known.has(edit.id) && (replayCutoff === null || edit.createdAt >= replayCutoff),
  );
}

/** The racing edits a shortfall may be anchored on, newest first. */
export async function primaryInvoiceGapAnchors(
  bookingId: string,
  racing: readonly MarkedPrimaryInvoiceEdit[],
  store: Pick<GapAnchorStore, "manualRefundTask"> = prisma,
): Promise<MarkedPrimaryInvoiceEdit[]> {
  const moved = racing.filter((edit) => edit.priceDiffCents !== 0 || edit.changeFeeCents !== 0);
  if (moved.length === 0) return [];
  const reviews = await store.manualRefundTask.findMany({
    where: { bookingId, kind: "EDIT_FINANCIAL_REVIEW" },
    select: { reviewContext: true },
  });
  const reviewed = new Set(
    reviews.flatMap((task) => {
      const id = asRecord(task.reviewContext)?.bookingModificationId;
      return typeof id === "string" ? [id] : [];
    }),
  );
  return moved.filter((edit) => !reviewed.has(edit.id));
}

/**
 * How the reductions behind an overcharge settled (round 1 M5): the racing
 * reductions only. Null when none landed mid-create - then the overcharge has
 * another cause (a replayed invoice, a writer that marks nothing) and the task
 * says nothing about a settlement (round 2 M3).
 */
export function racingReductionSettlement(
  racing: readonly MarkedPrimaryInvoiceEdit[],
): { modificationIds: string[]; settledBy: PrimaryInvoiceEditSettlement } | null {
  const reductions = racing.filter((edit) => edit.priceDiffCents + edit.changeFeeCents < 0);
  if (reductions.length === 0) return null;
  const settledBy = { refundAmountCents: 0, accountCreditAmountCents: 0, appliedCreditGivenBackCents: 0, unpaidAskOffsetCents: 0 };
  for (const edit of reductions) {
    const recorded = recordedPrimaryInvoiceSettlement(edit.newData);
    if (!recorded) continue;
    settledBy.refundAmountCents += recorded.refundAmountCents;
    settledBy.accountCreditAmountCents += recorded.accountCreditAmountCents;
    settledBy.appliedCreditGivenBackCents += recorded.appliedCreditGivenBackCents;
    settledBy.unpaidAskOffsetCents += recorded.unpaidAskOffsetCents;
  }
  return { modificationIds: reductions.map((edit) => edit.id), settledBy };
}

/**
 * The figures the create stored with this invoice's link (`persistPrimaryInvoiceLink`),
 * and the create operation that stored them; null for an invoice linked without them.
 */
export async function readPrimaryInvoiceFeeAtLink(
  bookingId: string,
  xeroInvoiceId: string,
  store: Pick<GapAnchorStore, "xeroSyncOperation"> = prisma,
): Promise<{ atLink: PrimaryInvoiceFeeAtLink; operationId: string } | null> {
  const operation = await store.xeroSyncOperation.findFirst({
    where: {
      direction: "OUTBOUND",
      entityType: "INVOICE",
      operationType: "CREATE",
      correlationKey: buildXeroBookingInvoiceCorrelationKey(bookingId),
      requestPayload: { path: [PRIMARY_INVOICE_FEE_AT_LINK_KEY, "xeroInvoiceId"], equals: xeroInvoiceId },
    },
    orderBy: { createdAt: "desc" },
    select: { id: true, requestPayload: true },
  });
  const atLink = parsePrimaryInvoiceFeeAtLink(operation?.requestPayload, xeroInvoiceId);
  return operation && atLink ? { atLink, operationId: operation.id } : null;
}

type GapInvoiceAttempt = Pick<XeroSyncOperation, "id" | "status" | "xeroObjectId" | "correlationKey" | "requestPayload">;

/**
 * ALP-1257 (`INV-SSOT`): A GAP INVOICE'S OWN ROW THAT BILLS THE GAP, OR STILL
 * MAY: marked as the gap's, and on its way, in Xero or refused, by itself or by
 * its Retry. Not another invoice for one of the same edits, not one withdrawn,
 * and not one that ended with no invoice (SKIPPED, or SUCCEEDED naming none).
 * The card receipt and the gap check both ask here, so neither takes for the
 * gap's what the other does not.
 */
const isGapInvoiceStillBilling = (row: GapInvoiceAttempt, rows: readonly GapInvoiceAttempt[]) =>
  row.status !== "CANCELLED" &&
  isPrimaryInvoiceGapPayload(asRecord(row.requestPayload)) &&
  rows.some((other) => sharesKey(row, other) && (isActiveAttempt(other) || other.status === "FAILED" || reachedXero(other)));

/**
 * The gap's supplementary invoice on these anchors: its newest row
 * ({@link isGapInvoiceStillBilling}), marked by an officer or not, and its
 * `SUPPLEMENTARY_INVOICE` link, active or not. #3953: the late capture's
 * receipt asks this. The gap check asks {@link readQueuedGapInvoiceCovering},
 * which says whether it still bills the whole gap (ALP-1257). A link another
 * request's row names is never the gap's. Where the gap has no row, a link
 * counts only on an edit no invoice row was ever queued for.
 */
async function readGapInvoiceOnAnchors(
  anchorIds: readonly string[],
  store: Pick<GapAnchorStore, "xeroSyncOperation" | "xeroObjectLink"> = prisma,
) {
  if (anchorIds.length === 0) return { operation: null, link: null };
  const onAnchors = { localModel: "BookingModification", localId: { in: [...anchorIds] } };
  const [attempts, links] = await Promise.all([
    store.xeroSyncOperation.findMany({
      where: { ...SUPPLEMENTARY_INVOICE_ATTEMPT_WHERE, ...onAnchors },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { id: true, localId: true, status: true, requestPayload: true, responsePayload: true, manuallyResolvedAt: true, xeroObjectId: true, correlationKey: true },
    }),
    store.xeroObjectLink.findMany({
      where: { ...onAnchors, xeroObjectType: "INVOICE", role: "SUPPLEMENTARY_INVOICE" },
      orderBy: [{ active: "desc" }, { createdAt: "desc" }],
      select: { id: true, localId: true, xeroObjectId: true, active: true },
    }),
  ]);
  const operation = attempts.find((row) => isGapInvoiceStillBilling(row, attempts)) ?? null;
  const anothers = (found: (typeof links)[number]) => attempts.some((row) => row.xeroObjectId === found.xeroObjectId && operation && !sharesKey(operation, row));
  const link =
    (operation
      ? links.find((found) => found.localId === operation.localId && !anothers(found))
      : links.find((found) => !attempts.some((row) => row.localId === found.localId))) ?? null;
  return { operation, link };
}

/**
 * ALP-1125, ALP-1257 (`INV-PAY-136`, `INV-PAY-183`): THE GAP'S OWN INVOICE THAT
 * BILLS AT LEAST THE GAP; null where it has none, and then the enqueue decides
 * under the anchors' keys. Asked before the enqueue, and again where that queued
 * nothing. Not one billing something else, one withdrawn, or one an officer
 * marked, on its own row or its Retry's, nor one that ended with no invoice
 * (SKIPPED, or SUCCEEDED naming none): such a row goes no further, so calling it
 * queued left the gap unbilled with nobody told. One Xero refused and nobody
 * marked is still the gap's: its Retry may yet bill it. So is one Xero never
 * answered for (ALP-1198, `INV-INT-058`), until an officer answers: given its
 * number, that invoice bills the gap, for the amount asked; billed another way,
 * it is a mark like any other. One voided in Xero after it was sent stays the
 * gap's too, as it was before. `store`: the caller's transaction, where it holds
 * the anchors' keys.
 */
export async function readQueuedGapInvoiceCovering(anchorIds: readonly string[], gapCents: number, store: Prisma.TransactionClient = prisma) {
  const asked = { localModel: "BookingModification", changeIds: anchorIds } as const;
  const attempts = await readSupplementaryInvoiceAttempts(store, asked);
  // At most one: the enqueue queues a gap invoice only where no other of its own is waiting, sent or refused.
  const own = attempts.rows.filter((row) => isGapInvoiceStillBilling(row, attempts.rows) && (attempts.cents(row) ?? 0) >= gapCents);
  // One on its way or in Xero, by its own row or its Retry's, bills the gap whatever is marked beside it.
  // Standing by itself, where nobody marked one: refused with its Retry open, or in Xero.
  const standing =
    own.find((row) => attempts.rows.some((other) => sharesKey(row, other) && (isActiveAttempt(other) || attempts.standsInXero(other) || attempts.namedByOfficer(other)))) ??
    ((await readOfficerMarkedMoney(store, asked, attempts)) ? undefined : own[0]);
  return standing ? { queueOperationId: standing.id, alreadyQueued: true as const, cashTakenCents: cashTakenByQueuedInvoice(standing.requestPayload) } : null;
}

/** What the invoice a gap run queued takes of the captured cash: all it bills where it records a payment, else nothing. */
function cashTakenByQueuedInvoice(requestPayload: unknown): number {
  const queued = readQueuedOutboxPayload(requestPayload);
  return queued?.queueType === XERO_OUTBOX_SUPPLEMENTARY_INVOICE_TYPE && queued.recordPayment === true ? queued.priceDiffCents + queued.changeFeeCents : 0;
}

/**
 * #3953 (`INV-PAY-139`): the primary invoice's gap invoice, read from the
 * figures stored with its link exactly as the gap check reads them - the
 * racing edits, then the anchors - with the anchors it may bill for, or null
 * when no figures were stored or no anchor carries one.
 */
export async function findPrimaryInvoiceGapInvoice(
  bookingId: string,
  stored: { atLink: PrimaryInvoiceFeeAtLink; operationId: string },
  store: GapAnchorStore = prisma,
) {
  return (await readPrimaryInvoiceGapBilling(bookingId, stored, store)).gap;
}

/**
 * #4324 Codex re-review: the same reading as
 * {@link findPrimaryInvoiceGapInvoice}, keeping the racing edits it starts
 * from - the marked edits the primary was built WITHOUT (`racingKnown` false
 * where the create stored no snapshot, so it cannot tell).
 */
export async function readPrimaryInvoiceGapBilling(
  bookingId: string,
  stored: { atLink: PrimaryInvoiceFeeAtLink; operationId: string },
  store: GapAnchorStore = prisma,
) {
  const markedAtBuild = stored.atLink.worth?.markedModificationIdsAtBuild;
  const racing = racingMarkedEdits(
    await readMarkedPrimaryInvoiceEdits(bookingId, store),
    markedAtBuild,
    await primaryInvoiceReplayCutoff(bookingId, stored.operationId, store),
  );
  const anchorIds = (await primaryInvoiceGapAnchors(bookingId, racing, store)).map((anchor) => anchor.id);
  const found = await readGapInvoiceOnAnchors(anchorIds, store);
  return {
    racingKnown: Array.isArray(markedAtBuild),
    racingIds: racing.map((edit) => edit.id),
    anchorIds,
    gap: found.operation || found.link ? { ...found, anchorIds } : null,
  };
}

/**
 * ALP-1257 (`INV-SSOT`): IS THIS CHANGE ONE THE GAP'S INVOICE BILLS, or would
 * bill once the app queues it? One of the gap's anchors, any of them. The one
 * rule for what a gap invoice, queued or still to come, has to do with a change:
 * the receipt's targets, whether a receipt is held for the shortfall, and
 * {@link primaryInvoiceGapBillsChange} all ask here.
 */
export function isPrimaryInvoiceGapChange(billing: { anchorIds: readonly string[] } | null, changeId: string | null): boolean {
  return changeId !== null && Boolean(billing?.anchorIds.includes(changeId));
}

/**
 * #4324 Codex re-review (`INV-PAY-144`): DID THE PRIMARY INVOICE MISS THIS
 * MARKED CHANGE? #3980's settlement marker says the edit expected the primary
 * to bill it; one that raced the primary's create was billed by the gap
 * invoice instead, if at all. Read from the create's snapshot where it stored
 * one; where it did not, a gap invoice raised on anchors naming the change
 * (not withdrawn unsent) is the evidence.
 */
export function primaryInvoiceMissedChange(
  billing: Awaited<ReturnType<typeof readPrimaryInvoiceGapBilling>>,
  changeId: string,
): boolean {
  if (billing.racingKnown) return billing.racingIds.includes(changeId);
  const { gap } = billing;
  return Boolean(gap && isPrimaryInvoiceGapChange(gap, changeId) && (gap.link !== null || gap.operation?.status !== "CANCELLED"));
}

/**
 * #4324 review N2 (`INV-PAY-144`, `INV-SSOT`): DOES THIS GAP INVOICE BILL THIS
 * CHANGE? Read from {@link findPrimaryInvoiceGapInvoice}'s own answer, the one
 * `readCaptureRecorder` targets a change's capture at: the change is one of its
 * racing anchors (any of them, not only the first it is anchored on), and the
 * invoice is in Xero (an active link) or may still get there (a row neither
 * CANCELLED nor finished). One that reached Xero and was voided there (link
 * deactivated, row SUCCEEDED or PARTIAL) bills nothing, and a receipt on it
 * would only be refused.
 */
export function primaryInvoiceGapBillsChange(
  gap: Awaited<ReturnType<typeof findPrimaryInvoiceGapInvoice>>,
  changeId: string,
): boolean {
  if (!gap || !isPrimaryInvoiceGapChange(gap, changeId)) return false;
  if (gap.link?.active) return true;
  return gap.operation !== null && !["CANCELLED", "SUCCEEDED", "PARTIAL"].includes(gap.operation.status);
}
