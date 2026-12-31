/**
 * `INV-PAY-191`: how much of a card capture the shortfall's ("gap") invoice
 * may take. Beside a paying change invoice, the first invoice draws on that
 * same share first, even where no change raced its creation.
 *
 * The gap invoice bills the changes that raced the booking's first invoice
 * (`INV-PAY-136`). Their money may arrive on a payment for another change: a
 * later request carries every earlier unpaid balance (`carriedAskCents`,
 * `INV-PAY-098`), and a price reduction re-issues what is left under its own id.
 * An older payment names no change at all.
 *
 * `carriedAskCents` proves the money was CARRIED, not which change it was first
 * asked for. So what other changes' own invoices bill comes out of it first
 * ({@link readOtherInvoicesClaim}), leaving only the rest to share. Where a
 * payment names no change and an invoice not linked to it is still unpaid, whose
 * money it is cannot be told: none goes to the gap, and an officer is told.
 */
import type { Prisma } from "@prisma/client";
import { isCreditReleaseAskReason } from "@/lib/additional-ask-cause";
import { captureChangeId } from "@/lib/additional-capture-receipt-link";
import { isPrimaryInvoiceGapPayload, type AdditionalCaptureReceiptTarget } from "@/lib/additional-capture-receipt-payload";
import { LEDGER_ROWS_OLDEST_FIRST } from "@/lib/payment-ledger-order";
import { isCapturedTransactionStatus } from "@/lib/payment-transaction-status";
import { SUPPLEMENTARY_INVOICE_TAKEN_BACK_FROM_KEY } from "@/lib/supplementary-invoice-parked-from";
import { asRecord } from "@/lib/xero-json";
import { supplementaryInvoiceBilledCents, XERO_OUTBOX_SUPPLEMENTARY_INVOICE_TYPE } from "@/lib/xero-operation-outbox-payload";
import { isPrimaryInvoiceGapChange, readPrimaryInvoiceFeeAtLink, readPrimaryInvoiceGapBilling, type GapAnchorStore } from "@/lib/xero-primary-invoice-gap-anchors";
import { RETIRED_INVOICE_CANDIDATE_CODES } from "@/lib/xero-supplementary-invoice-retired-codes";
/** The capture whose recorder is asked for. */
export type RecorderInput = { bookingId: string; primaryInvoiceId: string; paymentIntentId: string; bookingModificationId: string | null };

/** What a paying invoice bills, or that the figure cannot be read. */
export function billedCentsOf(payload: Prisma.JsonValue | null): number | null {
  const billed = supplementaryInvoiceBilledCents(payload);
  return billed === null || !Number.isInteger(billed) || billed < 0 ? null : billed;
}

/** The capture's own row, as the share reads it. */
export type GapShareCapture = {
  amountCents: number;
  /** Of `amountCents`, what the request took over from earlier unpaid ones. */
  carriedAskCents: number;
  reason: string | null;
  bookingCancelled: boolean;
};

/** What other changes' unpaid invoices bill: those naming this capture, and those naming no payment that will pay them. */
export type OtherInvoicesClaim = {
  namedCents: number;
  unlinkedCents: number;
  /** Of `unlinkedCents`, invoices never sent: still waiting, or retired while they waited. */
  stillToComeCents: number;
  /** The earlier requests those unlinked ones still wait on. */
  waitingOnIntentIds: string[];
};

/**
 * Some of the payment may be another change's money, whose invoice does not name
 * it: the gap was given none of that part, and an officer is told. `carried`: it
 * took over earlier unpaid money; `unnamed`: it names no change and took over none.
 */
export type DisputedMoney = { how: "carried" | "unnamed"; waitingOnIntentIds: string[] };

export type GapShare = {
  /** The most the gap and, when marked, the first invoice may take together. */
  gapMayTakeCents: number;
  /** Refused whole, rather than recorded in part, while the gap's invoice may still come. */
  heldForGap: boolean;
  /** ALP-1370: set beside a paying invoice only. The most of that share the first invoice may take: never more than was carried. */
  primaryMayTakeCents?: number;
};

const NO_SHARE: GapShare = { gapMayTakeCents: 0, heldForGap: false };

/** A credit-release request names no change either, but what its own money is for is known. */
const namesNoChange = (capture: GapShareCapture, changeId: string | null): boolean => changeId === null && !isCreditReleaseAskReason(capture.reason);

/**
 * What is left of the carried money once invoices claim `claimedCents`. Pure.
 * Of a capture naming no change, its own change's invoice is among those, so
 * they come out of the whole capture, not out of what it carried.
 */
function carriedLeft(capture: GapShareCapture, changeId: string | null, claimedCents: number): number {
  const carried = Math.min(capture.carriedAskCents, capture.amountCents);
  return Math.max(0, namesNoChange(capture, changeId) ? Math.min(carried, capture.amountCents - claimedCents) : carried - claimedCents);
}

/** The share. Pure. `claim` null: an invoice's figure could not be read, so nothing is guessed. */
export function gapShareOfCapture(input: {
  capture: GapShareCapture;
  /** The change the capture pays for; null where its row names none. */
  changeId: string | null;
  /** Whether that change is one the gap bills (`isPrimaryInvoiceGapChange`). */
  gapBillsChange: boolean;
  claim: OtherInvoicesClaim | null;
}): GapShare {
  const { capture, changeId, claim } = input;
  if (input.gapBillsChange) return { gapMayTakeCents: capture.amountCents, heldForGap: true };
  if (capture.bookingCancelled || !claim) return NO_SHARE;
  const unnamed = namesNoChange(capture, changeId);
  if (unnamed && claim.unlinkedCents > 0) return NO_SHARE;
  const claimedCents = claim.namedCents + claim.unlinkedCents;
  const gapMayTakeCents = unnamed ? Math.max(0, capture.amountCents - claimedCents) : carriedLeft(capture, changeId, claimedCents);
  return { gapMayTakeCents, heldForGap: gapMayTakeCents > 0 && capture.carriedAskCents > 0 };
}

/** The share less the released credit the capture carried, which the credit-release sweep records (`INV-ADDPAY-046`). Pure. */
export function gapShareLessCreditRelease(share: GapShare & { gapBillsChange: boolean }, capture: GapShareCapture, creditReleaseCents: number): GapShare {
  const { primaryMayTakeCents } = share;
  if (share.gapBillsChange) return { gapMayTakeCents: share.gapMayTakeCents, heldForGap: share.heldForGap, primaryMayTakeCents };
  // A release request's own money was never in what it carried.
  const ownReleaseCents = isCreditReleaseAskReason(capture.reason) ? capture.amountCents - capture.carriedAskCents : 0;
  const carriedReleaseCents = Math.max(0, creditReleaseCents - ownReleaseCents);
  const gapMayTakeCents = Math.max(0, share.gapMayTakeCents - carriedReleaseCents);
  return {
    gapMayTakeCents,
    heldForGap: share.heldForGap && gapMayTakeCents > 0,
    primaryMayTakeCents: primaryMayTakeCents === undefined ? undefined : Math.max(0, primaryMayTakeCents - carriedReleaseCents),
  };
}

export type GapShareStore = Pick<Prisma.TransactionClient, "xeroSyncOperation" | "paymentTransaction">;

/** The capture's row, or null where there is none. */
export async function readGapShareCapture(paymentIntentId: string, store: Pick<GapShareStore, "paymentTransaction">): Promise<GapShareCapture | null> {
  const row = await store.paymentTransaction.findUnique({
    where: { stripePaymentIntentId: paymentIntentId },
    select: { amountCents: true, carriedAskCents: true, reason: true, payment: { select: { booking: { select: { status: true } } } } },
  });
  if (!row) return null;
  return { amountCents: row.amountCents, carriedAskCents: row.carriedAskCents, reason: row.reason, bookingCancelled: row.payment.booking.status === "CANCELLED" };
}

/**
 * What OTHER changes' own supplementary invoices still bill of money this
 * capture may hold; null where one's figure cannot be read. The gap's own is
 * never one, nor is the capture's own change's: that is not carried money.
 *
 * Counted: an invoice naming this capture; one waiting on an earlier request
 * that never paid it (`INV-PAY-140` moves it to the request that took the
 * balance over, and may refuse to, or not have run yet); one raised unpaid
 * naming none; and one retired while it waited, with none in its place. Not
 * counted: one a later request, or an earlier captured one, pays.
 */
export async function readOtherInvoicesClaim(
  input: { bookingId: string; paymentIntentId: string; changeId: string | null },
  store: GapShareStore,
): Promise<OtherInvoicesClaim | null> {
  const rows = await store.xeroSyncOperation.findMany({
    where: {
      queueType: XERO_OUTBOX_SUPPLEMENTARY_INVOICE_TYPE,
      requestPayload: { path: ["bookingId"], equals: input.bookingId },
      OR: [{ status: { not: "CANCELLED" } }, { lastErrorCode: { in: [...RETIRED_INVOICE_CANDIDATE_CODES] } }],
    },
    select: { status: true, localModel: true, localId: true, requestPayload: true },
  });
  const others = rows
    .map((row) => {
      const payload = asRecord(row.requestPayload);
      const change = row.localModel === "BookingModification" ? row.localId : payload?.bookingModificationId;
      return { ...row, payload, changeId: typeof change === "string" ? change : null };
    })
    .filter((row, _index, all) =>
      !isPrimaryInvoiceGapPayload(row.payload) &&
      (row.changeId === null || row.changeId !== input.changeId) &&
      (row.status !== "CANCELLED" || !all.some((other) => other.status !== "CANCELLED" && other.localId === row.localId)));
  const claim: OtherInvoicesClaim = { namedCents: 0, unlinkedCents: 0, stillToComeCents: 0, waitingOnIntentIds: [] };
  if (others.length === 0) return claim;

  const requests = await store.paymentTransaction.findMany({
    where: { payment: { bookingId: input.bookingId }, kind: "ADDITIONAL" },
    orderBy: [...LEDGER_ROWS_OLDEST_FIRST],
    select: { status: true, stripePaymentIntentId: true, bookingModificationId: true, reason: true },
  });
  const captureAt = requests.findIndex((request) => request.stripePaymentIntentId === input.paymentIntentId);
  const paidByAnother = (row: (typeof others)[number]): boolean => {
    const named = row.payload?.paymentIntentId;
    if (typeof named !== "string") {
      if (row.payload?.recordPayment !== false) return true;
      return requests.some((request, at) => at !== captureAt && isCapturedTransactionStatus(request.status) && row.changeId !== null && captureChangeId(request) === row.changeId);
    }
    const at = requests.findIndex((request) => request.stripePaymentIntentId === named);
    if (at < 0) return false;
    // Still waiting on a captured request: that one was superseded and its money goes back, so the invoice is not its.
    return at > captureAt || (isCapturedTransactionStatus(requests[at]!.status) && row.status !== "WAITING_PAYMENT");
  };
  for (const row of others) {
    const claimed = row.payload?.paymentIntentId === input.paymentIntentId || row.payload?.[SUPPLEMENTARY_INVOICE_TAKEN_BACK_FROM_KEY] === input.paymentIntentId;
    if (!claimed && paidByAnother(row)) continue;
    const billed = billedCentsOf(row.requestPayload);
    if (billed === null) return null;
    if (claimed) {
      claim.namedCents += billed;
      continue;
    }
    claim.unlinkedCents += billed;
    if (row.status === "WAITING_PAYMENT" || row.status === "CANCELLED") claim.stillToComeCents += billed;
    if (row.status === "WAITING_PAYMENT" && typeof row.payload?.paymentIntentId === "string") claim.waitingOnIntentIds.push(row.payload.paymentIntentId);
  }
  return claim;
}

/** The primary's figures, its gap, and what of the capture that gap may take. */
export async function readGapForCapture(input: RecorderInput, capture: GapShareCapture | null, store: GapShareStore & GapAnchorStore) {
  const { bookingId, paymentIntentId, bookingModificationId: changeId } = input;
  const figures = await readPrimaryInvoiceFeeAtLink(bookingId, input.primaryInvoiceId, store);
  const { gap, anchorIds } = figures ? await readPrimaryInvoiceGapBilling(bookingId, figures, store) : { gap: null, anchorIds: [] };
  const gapBillsChange = isPrimaryInvoiceGapChange({ anchorIds }, changeId);
  const billing = { figures, gap, gapBillsChange, hasGapChanges: anchorIds.length > 0 };
  if (!capture) return { ...billing, share: { gapMayTakeCents: 0, heldForGap: gapBillsChange }, disputed: null, primaryMayTakeCents: 0, unreadable: false, unexplainedCents: 0 };
  // Other invoices are read only where the answer turns on them.
  const asksOthers = !gapBillsChange && (billing.hasGapChanges || capture.carriedAskCents > 0) && !capture.bookingCancelled;
  const claim = asksOthers ? await readOtherInvoicesClaim({ bookingId, paymentIntentId, changeId }, store) : null;
  const how = capture.carriedAskCents > 0 ? "carried" : changeId === null ? "unnamed" : null;
  const disputed: DisputedMoney | null =
    asksOthers && how && (claim === null || claim.unlinkedCents > 0) ? { how, waitingOnIntentIds: claim?.waitingOnIntentIds ?? [] } : null;
  const share = gapShareOfCapture({ capture, changeId, gapBillsChange, claim });
  const carriedLeftCents = claim ? carriedLeft(capture, changeId, claim.namedCents + claim.unlinkedCents) : 0;
  return {
    ...billing,
    share,
    disputed,
    primaryMayTakeCents: gapBillsChange ? share.gapMayTakeCents : Math.min(share.gapMayTakeCents, carriedLeftCents),
    unreadable: asksOthers && claim === null,
    /** Carried cents that no invoice linked to the capture, or still to come, accounts for. */
    unexplainedCents: claim ? carriedLeft(capture, changeId, claim.namedCents + claim.stillToComeCents) : 0,
  };
}

/**
 * Whether a receipt must look at carried money beside a paying invoice: some
 * may be recorded, or an officer must be told. With no gap, a carry wholly
 * claimed by invoices still to come needs neither: each follows the money
 * (`INV-PAY-140`), or the repair report names it as missing. One already sent
 * unpaid does neither, so it hides nothing.
 */
export const leavesCarriedMoney = (read: Awaited<ReturnType<typeof readGapForCapture>>): boolean =>
  read.share.gapMayTakeCents > 0 || (read.disputed !== null && (read.hasGapChanges || read.unreadable || read.unexplainedCents > 0));

/**
 * The share as a receipt carries it. With no paying invoice and no raced change
 * there is nothing to share: the first invoice takes what it has due, as ever.
 */
export function shareForReceipt(read: Awaited<ReturnType<typeof readGapForCapture>>, besidePaying: boolean): GapShare & { disputed?: DisputedMoney } {
  const { share, hasGapChanges, primaryMayTakeCents, disputed } = read;
  const applies = besidePaying || hasGapChanges;
  return {
    gapMayTakeCents: applies ? share.gapMayTakeCents : 0,
    heldForGap: share.heldForGap && hasGapChanges,
    ...(besidePaying ? { primaryMayTakeCents } : {}),
    ...(disputed && applies ? { disputed } : {}),
  };
}

/** The most of the share an invoice may take, or null where it does not draw on it. */
const shareLimitCents = (target: AdditionalCaptureReceiptTarget, share: GapShare): number | null =>
  target === "GAP_INVOICE" ? share.gapMayTakeCents : target === "PRIMARY_INVOICE" ? (share.primaryMayTakeCents ?? null) : null;

/** The share as a receipt spends it, invoice by invoice in the order asked. */
export function drawFromShare(share: GapShare) {
  let leftCents = share.gapMayTakeCents;
  return {
    /** What of `dueCents` this invoice may take, spent from the share where it draws on it. */
    roomFor(target: AdditionalCaptureReceiptTarget, dueCents: number): number {
      const limitCents = shareLimitCents(target, share);
      if (limitCents === null) return dueCents;
      const roomCents = Math.max(0, Math.min(dueCents, limitCents, leftCents));
      leftCents -= roomCents;
      return roomCents;
    },
    leftCents: () => leftCents,
  };
}

/** Whether decided legs still fit the share: each would be given its whole amount again. Pure. */
export function legsFitShare(legs: ReadonlyArray<{ target: AdditionalCaptureReceiptTarget; amountCents: number }>, share: GapShare): boolean {
  const draw = drawFromShare(share);
  return legs.every((leg) => draw.roomFor(leg.target, leg.amountCents) === leg.amountCents);
}

/** The paying invoices read so far, each one's billed cents counted once. */
export function payingInvoiceCount() {
  const operationIds: string[] = [];
  let cents = 0;
  let unreadable = false;
  return {
    operationIds,
    cents: () => cents,
    unreadable: () => unreadable,
    /** Named on the recorder's answer only where there is more than one to tell apart. */
    several: () => (operationIds.length > 1 ? { payingOperationIds: operationIds } : {}),
    count: (row: { id: string; requestPayload: Prisma.JsonValue | null }) => {
      if (operationIds.includes(row.id)) return;
      operationIds.push(row.id);
      const billed = billedCentsOf(row.requestPayload);
      if (billed === null) unreadable = true;
      else cents += billed;
    },
  };
}
