/**
 * #3955 review X4 (`INV-PAY-119`) and #3980 (`INV-PAY-136`): the primary invoice bills the
 * booking as the create read it - its guests, promotion lines and the change
 * fee recorded on the payment - but it is built before Xero is asked for
 * anything, and its link is saved seconds later. Two things can leave it
 * billing something other than what the booking is worth:
 *
 *  - an edit that read no invoice link and committed while the create was in
 *    flight - an ordinary edit, a guest add or removal, an acceptance re-price,
 *    or a finished-stay correction (its lines were already built); and
 *  - a lost response retried under the same idempotency key, which makes Xero
 *    hand back the ORIGINAL invoice whatever the retry's payload now says.
 *
 * THE FIGURES ARE TAKEN AT THE LINK (#3955 round 4, finding 1). The gap is
 * measured from what the booking was worth AT THE MOMENT its invoice link was
 * saved, never from what it is worth later: an edit after the link reads the
 * link and bills or credits its own change on its own document, so counting it
 * here would bill it twice. {@link persistPrimaryInvoiceLink} saves the link,
 * reads the fee back from that same row update and the booking's worth after
 * it, and records them on the create operation in ONE transaction. The
 * update's row lock orders it against every edit's claim on the payment row
 * (`claimPrimaryInvoiceStillUnlinked`, `recordFinishedStayFeeOwed`): an edit
 * that claimed first is in the figures, one that claims after is refused.
 *
 * RETRY-SAFE (#3955 round 3, finding 2). A run that dies after the link is
 * saved is re-driven through the create's "invoice already exists" exit, which
 * re-runs the check from the stored figures alone
 * ({@link recheckPrimaryInvoiceWorthGap}). A gap whose own invoice is queued on
 * its anchors is not queued again. One the treasurer was told of is queued as
 * soon as it can be while their task is open, and never once a person has
 * resolved it (ALP-1257; `xero-primary-invoice-shortfall-sweep.ts` asks again).
 */
import { BookingStatus, PaymentSource, type Prisma } from "@prisma/client";
import type { Invoice, LineItem, Payment as XeroPayment } from "xero-node";

import { bookingWorthCents, hasCapturedPayment, recordedChangeFeeCents } from "@/lib/booking-payment-state";
import { getClubFormat } from "@/lib/club-format-settings";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { isTransactionContention } from "@/lib/prisma-errors";
import { requestWithoutInvoiceMark, type SavedWithInvoiceLink } from "@/lib/xero-named-invoice";
import { closeShortfallTasksForInvoice, MEASURED_ON_WORTH_NOW, NO_CHANGE_CARRIES_SHORTFALL, raisePrimaryInvoiceReviewTask } from "@/lib/xero-primary-invoice-review-task";
import {
  primaryInvoiceGapAnchors,
  primaryInvoiceReplayCutoff,
  readQueuedGapInvoiceCovering,
  readPrimaryInvoiceFeeAtLink,
  racingMarkedEdits,
  racingReductionSettlement,
  readMarkedPrimaryInvoiceEdits,
} from "@/lib/xero-primary-invoice-gap-anchors";
import logger from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { isLiveXeroPaymentStatus } from "@/lib/xero-payment-status";
import {
  capturesRecordedAtLink,
  PRIMARY_INVOICE_FEE_AT_LINK_KEY,
  type PrimaryInvoiceBilledFee,
  type PrimaryInvoiceFeeAtLink,
} from "@/lib/xero-primary-invoice-fee-at-link";
import {
  CHANGE_FEE_LINE_DESCRIPTION,
  invoiceLineItemsTotalCents,
} from "@/lib/xero-modification-line-items";
import { unallocatedAppliedCents } from "@/lib/xero-applied-credit-ledger-state";
import { isCreditOnlyCardPayment } from "@/lib/credit-only-card-payment";
import { enqueueXeroSupplementaryInvoiceOperation, lockSupplementaryInvoiceAnchors } from "@/lib/xero-supplementary-invoice-enqueue";
import { readPrimaryInvoiceGapCash } from "@/lib/xero-primary-invoice-gap-cash";
import { queueReceiptsForUnrecordedCaptures } from "@/lib/additional-capture-receipt-enqueue";
import { sanitizeForJson } from "@/lib/xero-sync";

/** The change fee an invoice's lines bill: its change-fee lines, as Xero adds them. */
export function billedChangeFeeCents(lineItems: ReadonlyArray<LineItem>): number {
  return invoiceLineItemsTotalCents(
    lineItems.filter((line) => line.description === CHANGE_FEE_LINE_DESCRIPTION),
  );
}

export type { PrimaryInvoiceBilledFee, PrimaryInvoiceFeeAtLink } from "@/lib/xero-primary-invoice-fee-at-link";

export function primaryInvoiceBilledFee(
  xeroInvoiceId: string,
  lineItems: ReadonlyArray<LineItem>,
): PrimaryInvoiceBilledFee {
  return {
    xeroInvoiceId,
    billedChangeFeeCents: billedChangeFeeCents(lineItems),
    billedTotalCents: invoiceLineItemsTotalCents(lineItems),
  };
}

type CardSettlePayment = {
  source: PaymentSource | null;
  status: string;
  amountCents: number;
  refundedAmountCents: number | null;
  creditAppliedCents: number;
};

/**
 * #1641: whether a CARD invoice's settle allocates applied account credit
 * against the primary invoice at all — a card capture with net cash left whose
 * mirror records credit applied, or a $0 credit-only card settle
 * (`isCreditOnlyCardPayment`, #3836), whose credit is all that pays it. False
 * for internet banking (its own outbox op allocates), an uncaptured or
 * refunded-out payment, and a full-price capture (`creditAppliedCents = 0`),
 * which must not allocate. The mirror is the GATE only; how much is allocated
 * is the engine's figure ({@link cardSettleAppliedCreditCents}).
 */
export function cardSettleAllocatesAppliedCredit(payment: CardSettlePayment): boolean {
  if (isCreditOnlyCardPayment(payment)) return true;
  const netCapturedCents = payment.amountCents - (payment.refundedAmountCents ?? 0);
  return (
    payment.source !== PaymentSource.INTERNET_BANKING &&
    hasCapturedPayment(payment) &&
    netCapturedCents > 0 &&
    payment.creditAppliedCents > 0
  );
}

/**
 * #3955 round 4 (finding 3) and round 5 (finding 2): the applied account credit
 * the card settle will allocate against the primary invoice — the allocation
 * engine's OWN figure (`unallocatedAppliedCents`, from the ledger), behind the
 * settle's gate. The primary payment's cash cap reads this, so the cap and the
 * allocation read one source and the allocation always fits.
 */
export async function cardSettleAppliedCreditCents(
  bookingId: string,
  payment: CardSettlePayment,
  db: Pick<Prisma.TransactionClient, "memberCredit"> = prisma,
): Promise<number> {
  if (!cardSettleAllocatesAppliedCredit(payment)) return 0;
  return unallocatedAppliedCents(bookingId, db);
}

/**
 * The Stripe cash recorded against the primary invoice: the net capture,
 * capped at what is due once the applied credit the settle allocates there
 * (`cardSettleAppliedCreditCents`) is allowed for — so that allocation always
 * fits (Xero rejects one beyond the amount due). An invoice built before a fee was recorded bills less than cash
 * plus credit; the cash this leaves over is the gap invoice's (finding 3).
 * `amountDueCents` null (Xero sent none) caps at the net capture alone.
 */
export function primaryInvoiceStripeCashCents(input: {
  netCapturedCents: number;
  amountDueCents: number | null;
  appliedCreditCents: number;
}): number {
  if (input.amountDueCents === null) return input.netCapturedCents;
  return Math.max(0, Math.min(input.netCapturedCents, input.amountDueCents - input.appliedCreditCents));
}

/** The reference the primary invoice's Stripe payment is recorded under. */
export function primaryInvoiceStripePaymentReference(stripePaymentIntentId: string | null): string {
  return `Stripe ${stripePaymentIntentId ?? "payment"}`;
}

/**
 * #3955 round 5, finding 4: the Stripe payment an earlier run of this create
 * already recorded against the invoice Xero handed back — found on the
 * invoice's own payments by its reference. A lost response retried under the
 * same idempotency key returns the original invoice; where that shows the
 * payment already taken, the cap can reach zero, and the run records this
 * payment's link rather than skipping it as cash nothing took.
 */
export function existingPrimaryInvoiceStripePayment(
  invoice: Pick<Invoice, "payments">,
  reference: string,
): XeroPayment | null {
  return (
    (invoice.payments ?? []).find(
      (payment) =>
        Boolean(payment.paymentID) &&
        payment.reference === reference &&
        isLiveXeroPaymentStatus(payment.status),
    ) ?? null
  );
}

/**
 * #3955 round 5, finding 3: captured Stripe cash the primary invoice's cap left
 * off it that no gap invoice takes either - or null where every cent is on a
 * document. It stays on the bank side with no Xero document, so the create
 * logs it with both figures and records it on its operation for a treasurer
 * to reconcile. Only a partial cap counts: a cap at zero is its own loud skip.
 */
export function unrecordedPrimaryInvoiceCash(input: {
  netCapturedCents: number;
  primaryInvoiceCashCents: number;
  gapInvoiceCashCents: number;
}): {
  netCapturedCents: number;
  invoicePaymentCents: number;
  gapInvoiceCashCents: number;
  unrecordedCashCents: number;
} | null {
  const { netCapturedCents, primaryInvoiceCashCents, gapInvoiceCashCents } = input;
  const unrecordedCashCents = netCapturedCents - primaryInvoiceCashCents - gapInvoiceCashCents;
  if (primaryInvoiceCashCents <= 0 || primaryInvoiceCashCents >= netCapturedCents || unrecordedCashCents <= 0) {
    return null;
  }
  return { netCapturedCents, invoicePaymentCents: primaryInvoiceCashCents, gapInvoiceCashCents, unrecordedCashCents };
}

/** How often the link's save is tried where it loses its wait for a lock. */
const LINK_SAVE_ATTEMPTS = 3;

interface PrimaryInvoiceLinkInput {
  operationId: string;
  paymentId: string;
  xeroInvoiceNumber: string | null;
  billed: PrimaryInvoiceBilledFee;
  /** #3980: what the create's own read said the booking was worth, and the total of the lines it sent. */
  built: {
    worthCents: number;
    lineTotalCents: number;
    markedModificationIdsAtBuild?: readonly string[];
    capturesAtBuild?: ReadonlyArray<{ paymentIntentId: string; netCents: number }>;
  };
  /** The Stripe cash recorded against this invoice, computed once by the create. */
  primaryInvoiceCashCents: number;
  /** The Stripe payment the create itself tried to write: what a repair records (#4010). */
  primaryInvoiceAttemptedCashCents: number;
  /** ALP-1300: how that payment ended where it was not recorded. */
  cardPaymentAtLink?: PrimaryInvoiceFeeAtLink["cardPaymentAtLink"];
  /** ALP-1198, ALP-1294: what else commits with the link: cash found on the invoice, and the tasks finance needs for it. */
  savedWithLink?: SavedWithInvoiceLink;
}

/**
 * Saves the payment's invoice link and, in the SAME transaction, records on
 * the create operation what the invoice billed, the fee the payment held at
 * that instant - read back from the link's own row update - and (#3980) what
 * the booking was then worth, read after that update. Either both commit or
 * neither does, so every saved link has its figures, and no later fee or edit
 * can be mistaken for one the invoice should have billed.
 *
 * The link's write takes the payment's row lock first. An edit that read no
 * invoice link claims that row too (`claimPrimaryInvoiceStillUnlinked`), so it
 * either committed before the write - and the worth read after it holds the
 * edit - or it claims after, finds the link and is refused. The worth is read
 * in a statement after the write, so it sees every edit that committed first.
 *
 * ONCE PER INVOICE (#3980 review C3). The write is guarded on the link being
 * unset. A second save of the SAME invoice - a run reset from stale RUNNING and
 * retried, or two runs at once - finds it set under the row lock and returns
 * null without measuring again: the figures the first save stored stand, and
 * the caller re-checks from them (`recheckPrimaryInvoiceWorthGap`). Measuring
 * again would read the worth after edits that were properly billed against the
 * linked invoice, and bill them a second time. A link to a DIFFERENT invoice is
 * overwritten and measured, as it always was.
 *
 * `lock(1)` FIRST, ON EVERY SAVE (ALP-1294, `INV-LOCK-001`, `INV-LOCK-002`). A
 * cancel reads whether the booking has an invoice under that key, and clears the
 * one it finds. So whichever of the two commits second sees the other: the
 * cancel finds the link, or this save finds the booking cancelled and says so
 * (`bookingCancelledAtLink`). A save that lost its wait wrote nothing and is
 * tried again, itself alone; one that loses them all fails the run, whose row
 * names the invoice (`nameMadeInvoiceOnRow`), so its Retry sends no second.
 */
export async function persistPrimaryInvoiceLink(input: PrimaryInvoiceLinkInput): Promise<PrimaryInvoiceFeeAtLink | null> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await savePrimaryInvoiceLink(input);
    } catch (error) {
      if (attempt >= LINK_SAVE_ATTEMPTS || !isTransactionContention(error)) throw error;
      logger.warn({ err: error, attempt, operationId: input.operationId, xeroInvoiceId: input.billed.xeroInvoiceId }, "The save of a booking invoice's link lost its wait for a lock and is tried again (ALP-1294)");
    }
  }
}

function savePrimaryInvoiceLink(input: PrimaryInvoiceLinkInput): Promise<PrimaryInvoiceFeeAtLink | null> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    const link = { xeroInvoiceId: input.billed.xeroInvoiceId, xeroInvoiceNumber: input.xeroInvoiceNumber };
    const fresh = await tx.payment.updateMany({ where: { id: input.paymentId, xeroInvoiceId: null }, data: link });
    if (fresh.count === 0) {
      const current = await tx.payment.findUniqueOrThrow({
        where: { id: input.paymentId },
        select: { xeroInvoiceId: true },
      });
      if (current.xeroInvoiceId === input.billed.xeroInvoiceId) {
        await input.savedWithLink?.raiseTasks(tx, null);
        await clearAppInvoiceMark(tx, input.savedWithLink?.namingOperationId);
        return null;
      }
      await tx.payment.update({ where: { id: input.paymentId }, data: link });
    }
    const linked = await tx.payment.findUniqueOrThrow({
      where: { id: input.paymentId },
      select: { changeFeeCents: true, bookingId: true },
    });
    const booking = await tx.booking.findUniqueOrThrow({
      where: { id: linked.bookingId },
      select: { finalPriceCents: true, status: true },
    });
    const atLink: PrimaryInvoiceFeeAtLink = {
      ...input.billed,
      recordedChangeFeeCentsAtLink: recordedChangeFeeCents(linked),
      primaryInvoiceCashCents: input.primaryInvoiceCashCents,
      primaryInvoiceAttemptedCashCents: input.primaryInvoiceAttemptedCashCents,
      ...(input.cardPaymentAtLink ? { cardPaymentAtLink: input.cardPaymentAtLink } : {}),
      ...(booking.status === BookingStatus.CANCELLED ? { bookingCancelledAtLink: true } : {}),
      worth: {
        atBuildCents: input.built.worthCents,
        builtTotalCents: input.built.lineTotalCents,
        atLinkCents: bookingWorthCents({
          finalPriceCents: booking.finalPriceCents,
          changeFeeCents: linked.changeFeeCents,
        }),
        ...(input.built.markedModificationIdsAtBuild
          ? { markedModificationIdsAtBuild: [...input.built.markedModificationIdsAtBuild] }
          : {}),
      },
      ...(input.built.capturesAtBuild ? capturesRecordedAtLink(input.built.capturesAtBuild, input.primaryInvoiceCashCents) : {}),
    };
    const operation = await tx.xeroSyncOperation.findUnique({
      where: { id: input.operationId },
      select: { requestPayload: true },
    });
    await tx.xeroSyncOperation.update({
      where: { id: input.operationId },
      data: {
        requestPayload: sanitizeForJson({
          ...requestWithoutInvoiceMark(operation?.requestPayload, ["app"]),
          ...input.savedWithLink?.stored,
          [PRIMARY_INVOICE_FEE_AT_LINK_KEY]: atLink,
        }),
      },
    });
    if (input.savedWithLink?.namingOperationId !== input.operationId) await clearAppInvoiceMark(tx, input.savedWithLink?.namingOperationId);
    await input.savedWithLink?.raiseTasks(tx, atLink);
    return atLink;
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);
}

/** The payment now names the invoice, so the row the app wrote it on no longer has to: a later run takes the exit for a linked one. */
async function clearAppInvoiceMark(tx: Prisma.TransactionClient, operationId: string | undefined): Promise<void> {
  if (!operationId) return;
  const row = await tx.xeroSyncOperation.findUniqueOrThrow({ where: { id: operationId }, select: { requestPayload: true } });
  await tx.xeroSyncOperation.update({ where: { id: operationId }, data: { requestPayload: sanitizeForJson(requestWithoutInvoiceMark(row.requestPayload, ["app"])) } });
}

/**
 * #3980 (`INV-PAY-136`): how far the primary invoice falls short of what the
 * booking was worth when its link was saved - positive when it bills too
 * little, negative when it bills too much.
 *
 * MEASURED AS WHAT MOVED, NOT AS A RAW DIFFERENCE. The gap is
 *
 *   (worth at the link - worth the create built from)
 *     + (total the create sent - total Xero billed)
 *
 * The first term is every edit that committed after the create read the
 * booking and before the link was saved. The second is a lost response replayed
 * under the same idempotency key, which hands back the ORIGINAL invoice
 * whatever this run sent. Both totals are net of the promotion lines, which
 * are lines on the invoice like any other. Equivalently, it is the worth at the
 * link less what Xero billed, net of how the create's own lines priced the
 * booking it read: a booking whose stored build-up already disagrees with its
 * headline (`reconcileBookingMoney`), or whose promotion line is the build-up
 * figure, bills that difference on every invoice it ever has, and it is not a
 * race; measuring the raw difference would bill it, or raise it as a task, on
 * every such booking.
 *
 * The fee share is the change fee recorded at the link less the fee lines
 * Xero billed: what the gap invoice bills as a fee, the rest as price.
 *
 * A record written before #3980 has no worth figures and is measured on its
 * fee alone, as it was.
 */
export function primaryInvoiceWorthGap(atLink: PrimaryInvoiceFeeAtLink): {
  gapCents: number;
  feeGapCents: number;
  measuredOn: "worth" | "fee";
} {
  const feeGapCents = atLink.recordedChangeFeeCentsAtLink - atLink.billedChangeFeeCents;
  if (!atLink.worth) return { gapCents: feeGapCents, feeGapCents, measuredOn: "fee" };
  const { atBuildCents, builtTotalCents, atLinkCents } = atLink.worth;
  return {
    gapCents: atLinkCents - atBuildCents + (builtTotalCents - atLink.billedTotalCents),
    feeGapCents,
    measuredOn: "worth",
  };
}

export type PrimaryInvoiceWorthGapResult = {
  gapCents: number;
  queueOperationId: string | null;
  /** The gap was already queued by an earlier run of this check. */
  alreadyQueued: boolean;
  /**
   * The Stripe cash the gap invoice records as paid (its whole figure, or
   * nothing): the part of the capture the primary invoice's cap left over that
   * a document takes (#3955 round 5, finding 3).
   */
  cashTakenCents: number;
  /** #3980: the Xero Operations task raised for a gap nothing can bill automatically, or null. */
  reviewOperationId: string | null;
};

export const NO_GAP: PrimaryInvoiceWorthGapResult = {
  gapCents: 0,
  queueOperationId: null,
  alreadyQueued: false,
  cashTakenCents: 0,
  reviewOperationId: null,
};

/**
 * The create's "invoice already exists" exit re-runs the check from the
 * figures stored with the link — never the fee or price the booking records
 * now, which may include a later edit billed on that edit's own document.
 *
 * An invoice with no stored figures was linked before this check existed, or
 * outside the create; there is nothing to compare, so nothing is billed. That
 * is loud when the payment records a fee, because such a fee may be unbilled
 * (`INV-PAY-119`'s limit; #3955 round 4, finding 2).
 */
export async function recheckPrimaryInvoiceWorthGap(input: {
  bookingId: string;
  xeroInvoiceId: string;
  createdByMemberId?: string;
  /** Round 2 F6: a create's own figures, where another writer linked this invoice first (`reviewUnstoredRelink`). */
  unstoredSave?: { built: { worthCents: number; lineTotalCents: number }; billedTotalCents: number };
}): Promise<PrimaryInvoiceWorthGapResult> {
  const stored = await readPrimaryInvoiceFeeAtLink(input.bookingId, input.xeroInvoiceId);
  const atLink = stored?.atLink ?? null;
  if (!atLink && input.unstoredSave) {
    return reviewUnstoredRelink({ ...input, unstoredSave: input.unstoredSave });
  }
  if (!atLink) {
    const payment = await prisma.payment.findUnique({
      where: { bookingId: input.bookingId },
      select: { changeFeeCents: true },
    });
    const recordedCents = recordedChangeFeeCents(payment);
    if (recordedCents > 0) {
      logger.warn(
        { bookingId: input.bookingId, xeroInvoiceId: input.xeroInvoiceId, recordedChangeFeeCents: recordedCents },
        "The booking's primary Xero invoice has no figures from its link, so whether it billed what the booking is worth is not checked (#3955 X4, #3980)",
      );
    }
    return NO_GAP;
  }
  return queuePrimaryInvoiceWorthGap({
    bookingId: input.bookingId,
    atLink,
    figuresOperationId: stored?.operationId,
    createdByMemberId: input.createdByMemberId,
  });
}

/**
 * Round 2 F6: the create's figures, measured against the worth now, for an
 * invoice another writer linked first. Any gap is the treasurer's task, never
 * billed: which edits after that link adjusted the invoice themselves is not
 * known here.
 */
async function reviewUnstoredRelink(input: {
  bookingId: string;
  xeroInvoiceId: string;
  createdByMemberId?: string;
  unstoredSave: { built: { worthCents: number; lineTotalCents: number }; billedTotalCents: number };
}): Promise<PrimaryInvoiceWorthGapResult> {
  const booking = await prisma.booking.findUniqueOrThrow({
    where: { id: input.bookingId },
    select: { finalPriceCents: true, payment: { select: { changeFeeCents: true } } },
  });
  const worthNowCents = bookingWorthCents({
    finalPriceCents: booking.finalPriceCents,
    changeFeeCents: booking.payment?.changeFeeCents ?? null,
  });
  const { built, billedTotalCents } = input.unstoredSave;
  const gapCents = worthNowCents - built.worthCents + (built.lineTotalCents - billedTotalCents);
  if (gapCents === 0) return NO_GAP;
  const figures = {
    bookingId: input.bookingId,
    xeroInvoiceId: input.xeroInvoiceId,
    measuredOn: MEASURED_ON_WORTH_NOW,
    worthCentsAtBuild: built.worthCents,
    builtTotalCents: built.lineTotalCents,
    billedTotalCents,
    worthCentsNow: worthNowCents,
  };
  logger.error(
    { ...figures, gapCents },
    "The booking's primary Xero invoice was linked by another writer while the create was in flight, and it bills other than the booking is worth; a Xero Operations task asks the treasurer to check it (#3980)",
  );
  const review = await raisePrimaryInvoiceReviewTask({
    kind: gapCents < 0 ? "OVERBILLED" : "UNDERBILLED",
    bookingId: input.bookingId,
    xeroInvoiceId: input.xeroInvoiceId,
    gapCents,
    figures,
    createdByMemberId: input.createdByMemberId,
  });
  return { ...NO_GAP, gapCents, reviewOperationId: review.operationId };
}

/**
 * ALP-1257: raises the task under the keys the gap's invoice is queued under,
 * looking for that invoice once more first. Another run may have queued it since
 * this one was refused, and a task raised beside it would send the treasurer to
 * bill the same money. One short transaction, no Xero call.
 */
async function raiseUnderAnchorKeys(task: Parameters<typeof raisePrimaryInvoiceReviewTask>[0], anchorIds: readonly string[]) {
  const format = await getClubFormat();
  return prisma.$transaction(async (tx) => {
    await lockSupplementaryInvoiceAnchors(tx, { bookingId: task.bookingId, billedChangeIds: anchorIds, mayRecordUnnamedCapture: false });
    const standing = await readQueuedGapInvoiceCovering(anchorIds, task.gapCents, tx);
    return standing ? { standing } : { review: await raisePrimaryInvoiceReviewTask(task, { tx, format }) };
  });
}

/**
 * Bills, or hands to the treasurer, the gap between what the booking was worth
 * when the invoice link was saved and what the primary invoice billed
 * ({@link primaryInvoiceWorthGap}) — all from `atLink`, never a fresh read.
 *
 *  - A POSITIVE gap goes on a supplementary invoice anchored on the newest
 *    edit that landed while the create was in flight (`racingMarkedEdits`),
 *    settled against the primary invoice and moved money, with no financial
 *    review of its own (`primaryInvoiceGapAnchors`). Such an edit raises no
 *    document of its own, but an earlier row on it says nothing by itself: a
 *    re-run is already queued only where the gap's own invoice still bills it
 *    (`readQueuedGapInvoiceCovering`, ALP-1257). A refused one waits for its
 *    Retry, one an officer marked is the treasurer's, and a withdrawn one is
 *    queued afresh. An open task for the shortfall stops none of that: it is
 *    closed with the invoice, and only one a PERSON resolved bars it
 *    (`closeShortfallTasksForInvoice`), since they may have billed it by hand.
 *    Its lines are the fee recorded since the build as a change fee and the
 *    rest as price, signed as an edit's are (#1356). A card capture of the
 *    anchor's own ask is recorded against it later, by that capture's own
 *    receipt (#3953, `INV-PAY-139`, `additional-capture-xero-receipt.ts`).
 *  - A NEGATIVE gap, or a positive one no edit explains, raises a Xero
 *    Operations task for the treasurer (`raisePrimaryInvoiceReviewTask`); no
 *    credit note is raised automatically (owner, 21 Oct 2026). An overcharge's
 *    task says how the reductions behind it settled their money.
 */
export async function queuePrimaryInvoiceWorthGap(input: {
  bookingId: string;
  atLink: PrimaryInvoiceFeeAtLink;
  /** The create operation that stored `atLink` (review round 2 F1: a replay's anchors). */
  figuresOperationId?: string;
  createdByMemberId?: string;
}): Promise<PrimaryInvoiceWorthGapResult> {
  const { bookingId, atLink } = input;
  const { gapCents, feeGapCents, measuredOn } = primaryInvoiceWorthGap(atLink);
  const context = {
    bookingId,
    xeroInvoiceId: atLink.xeroInvoiceId,
    measuredOn,
    billedTotalCents: atLink.billedTotalCents,
    billedChangeFeeCents: atLink.billedChangeFeeCents,
    recordedChangeFeeCentsAtLink: atLink.recordedChangeFeeCentsAtLink,
    ...(atLink.worth
      ? {
          worthCentsAtBuild: atLink.worth.atBuildCents,
          builtTotalCents: atLink.worth.builtTotalCents,
          worthCentsAtLink: atLink.worth.atLinkCents,
        }
      : {}),
  };
  // #3953: every captured change the primary's cash does not cover gets its
  // own receipt row first, so the gap never pays itself from that cash.
  const { notKept } = await queueReceiptsForUnrecordedCaptures(bookingId, atLink);
  if (gapCents === 0) return NO_GAP;

  // Round 2 F1: only the marked edits that landed while the create was in
  // flight - never one already on the primary invoice's lines.
  const racing = racingMarkedEdits(
    await readMarkedPrimaryInvoiceEdits(bookingId),
    atLink.worth?.markedModificationIdsAtBuild,
    await primaryInvoiceReplayCutoff(bookingId, input.figuresOperationId),
  );
  const { recordPayment, coveredCaptures } =
    gapCents > 0 ? await readPrimaryInvoiceGapCash(bookingId, atLink, gapCents, notKept) : { recordPayment: false, coveredCaptures: [] };
  const raiseReview = async (
    kind: "OVERBILLED" | "UNDERBILLED",
    message: string,
    racing?: ReturnType<typeof racingReductionSettlement>,
    keptInvoiceBillsAnchorId?: string,
    anotherInvoiceForChange = false,
    /** ALP-1257: the changes whose keys the raise is made under, so no invoice for the gap is queued beside it. */
    underKeysOf: readonly string[] = [],
  ) => {
    const figures = racing
      ? { ...context, reductionModificationIds: racing.modificationIds, reductionsSettledBy: racing.settledBy }
      : keptInvoiceBillsAnchorId
        ? { ...context, keptLateCaptureInvoiceBillsModificationId: keptInvoiceBillsAnchorId }
        : kind === "UNDERBILLED" && underKeysOf.length === 0
          ? { ...context, [NO_CHANGE_CARRIES_SHORTFALL]: true }
          : context;
    const task = {
      kind,
      bookingId,
      xeroInvoiceId: atLink.xeroInvoiceId,
      gapCents,
      figures,
      settledBy: racing?.settledBy,
      keptInvoiceBillsChange: keptInvoiceBillsAnchorId !== undefined,
      anotherInvoiceForChange,
      cardAlreadyTaken: recordPayment,
      createdByMemberId: input.createdByMemberId,
    };
    const raised = underKeysOf.length > 0 ? await raiseUnderAnchorKeys(task, underKeysOf) : { review: await raisePrimaryInvoiceReviewTask(task) };
    if ("standing" in raised) return { ...NO_GAP, gapCents, ...raised.standing };
    // The sweep asks again every few minutes: one already told is not an error each time.
    logger[raised.review.alreadyRaised ? "info" : "error"]({ ...figures, gapCents, reviewOperationId: raised.review.operationId }, message);
    return { ...NO_GAP, gapCents, reviewOperationId: raised.review.operationId };
  };

  if (gapCents < 0) {
    // An edit lowered what the booking is worth after the create read it, so
    // the invoice bills more than is owed. A credit note is the treasurer's,
    // and the task says how the reduction settled (review M5).
    return raiseReview(
      "OVERBILLED",
      "The booking's primary Xero invoice bills more than the booking was worth when its link was saved; a Xero Operations task asks the treasurer to correct it (#3980)",
      racingReductionSettlement(racing) ?? undefined,
    );
  }

  const anchors = await primaryInvoiceGapAnchors(bookingId, racing);
  const anchorIds = anchors.map((anchor) => anchor.id);
  if (anchorIds.length === 0) {
    return raiseReview(
      "UNDERBILLED",
      "The booking's primary Xero invoice bills less than the booking was worth when its link was saved, and no edit that landed while it was raised anchors the remainder; a Xero Operations task asks the treasurer to bill it (#3980)",
    );
  }

  // ALP-1257: only the gap's own invoice, for all of it and still going, is the gap queued; the enqueue decides beside any other.
  const queuedBefore = await readQueuedGapInvoiceCovering(anchorIds, gapCents);
  if (queuedBefore) {
    logger.info({ ...context, gapCents, queueOperationId: queuedBefore.queueOperationId }, "The booking's primary Xero invoice gap is already queued (#3955 X4, #3980)");
    // ALP-1257: a task still open beside it would ask for the same money.
    await closeShortfallTasksForInvoice(prisma, { bookingId, xeroInvoiceId: atLink.xeroInvoiceId, gapCents, queueOperationId: queuedBefore.queueOperationId }, await getClubFormat());
    return { ...NO_GAP, gapCents, ...queuedBefore };
  }

  // Raised UNPAID like any edit's supplementary invoice, unless a captured
  // Stripe payment already holds the money (`readPrimaryInvoiceGapCash`).
  // The components stay SIGNED, as an edit's own are (#1356,
  // `classifyXeroBookingEditSettlement`): the fee recorded since the build as a
  // change fee, the rest as price, summing to the gap. A correction that kept
  // a fee and removed a guest bills the fee and credits the removal on the one
  // invoice, rather than netting the two into a smaller fee.
  const queued = await enqueueXeroSupplementaryInvoiceOperation(
    {
      bookingId,
      priceDiffCents: gapCents - feeGapCents,
      changeFeeCents: feeGapCents,
      bookingModificationId: anchorIds[0],
    },
    {
      createdByMemberId: input.createdByMemberId,
      recordPayment,
      // #4324 (4384-R2): every racing edit the combined amount bills, each locked and asked whether a kept capture's own invoice bills it.
      // ALP-1257: and the first invoice, whose task is closed with the queued one or stops it.
      primaryInvoiceGap: { coveredCaptures, billedChangeIds: anchorIds, shortfallOfInvoiceId: atLink.xeroInvoiceId },
    },
  );
  const outcome = {
    ...context,
    gapCents,
    bookingModificationId: anchorIds[0],
    recordPayment,
    queueOperationId: queued.queueOperationId,
    enqueueOutcome: queued.outcome,
  };
  if (queued.refusedBy === "shortfall-task") {
    logger.info({ ...outcome, reviewOperationId: queued.shortfallTaskId }, "The booking's primary Xero invoice bills less than the booking was worth when its link was saved, and nothing was queued: a person resolved its Xero Operations task and may have billed it by hand, or the booking is cancelled (ALP-1257)");
    return { ...NO_GAP, gapCents, reviewOperationId: queued.shortfallTaskId };
  }
  // ALP-1125: another invoice may have got there while the anchor's key was waited for. One this gap
  // queued itself, for at least the gap, is the gap's; any other, or (ALP-1225) one an officer marked, leaves a remainder the treasurer is told of.
  if (queued.outcome === "short-sent" || queued.outcome === "short-in-flight" || queued.outcome === "officer-marked") {
    const standing = await readQueuedGapInvoiceCovering(anchorIds, gapCents);
    if (standing) return { ...NO_GAP, gapCents, ...standing };
    return raiseReview(
      "UNDERBILLED",
      "The booking's primary Xero invoice bills less than the booking was worth when its link was saved, and another invoice for an edit that would carry the remainder is being sent, was sent, failed and may be retried, or was marked by an officer, so the remainder was not queued; a Xero Operations task asks the treasurer to bill what is still due (#3980, ALP-1125, ALP-1225, ALP-1257)",
      undefined, undefined, true, anchorIds,
    );
  }
  // The gap had no invoice standing above, so "covers-total" is the fresh one
  // (or a concurrent run's of this same gap, which the enqueue's anchor lock
  // makes the one operation). Anything else bills nothing.
  if (queued.outcome !== "covers-total" || !queued.queueOperationId) {
    // #4324 (`INV-PAY-144`): the anchor is billed by a kept late capture's own
    // invoice, which a gap invoice would bill again; the treasurer bills the
    // rest by hand (orchestrator decision, option 2: no accounting-rule change).
    if (queued.refusedBy === "kept-late-capture-invoice") {
      return raiseReview(
        "UNDERBILLED",
        "The booking's primary Xero invoice bills less than the booking was worth when its link was saved, and the edit that would carry the remainder is already billed by a kept late card payment's own Xero invoice; a Xero Operations task asks the treasurer to bill what is still due (#3980, #4324)",
        undefined,
        queued.keptBilledChangeId ?? anchorIds[0],
        false,
        anchorIds,
      );
    }
    logger.error(
      outcome,
      "The booking's primary Xero invoice bills less than the booking was worth at its link, and the supplementary invoice for the remainder was not queued (#3955 X4, #3980)",
    );
    return { ...NO_GAP, gapCents, queueOperationId: queued.queueOperationId };
  }
  logger.warn(
    outcome,
    "The booking's primary Xero invoice was built before the booking last changed; the remainder is billed on a supplementary invoice (#3955 X4, #3980)",
  );
  return {
    ...NO_GAP,
    gapCents,
    queueOperationId: queued.queueOperationId,
    cashTakenCents: recordPayment ? gapCents : 0,
  };
}
