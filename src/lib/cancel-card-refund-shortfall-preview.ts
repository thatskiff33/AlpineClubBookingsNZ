import "server-only";

import type { PaymentSource, PrismaClient } from "@prisma/client";

import { cancelRaisesCardShortfall, sizeCancelCardShortfall, sumHeadroomCents, type CancelCardRefundSplit } from "@/lib/cancel-card-refund-shortfall";
import { readCardPlanHeldBackAsAdvice, type CardPlanCharge, type CardPlanHeldBack } from "@/lib/card-plan-held-back";
import { nonCardChargeHeadroom } from "@/lib/cancel-card-refund-shortfall-settle";
import { cancelRefundDisposition } from "@/lib/cancel-refund-method";
import { foldMirrorRefundIntoLedger } from "@/lib/mirror-refund-fold";
import { paidCancellationBranch } from "@/lib/paid-cancellation-event";
import { isCapturedTransactionStatus } from "@/lib/payment-transaction-status";
import { withReadOnlySnapshot } from "@/lib/read-only-snapshot";
import { supersededCaptureHeldBack } from "@/lib/superseded-capture-hold-back";
import { readSupersededCaptureOwnership } from "@/lib/superseded-intent-ownership";
import {
  legacyBackfillRows,
  loadPaymentWithTransactions,
  planCardRefundFromLedger,
  refundHeadroomIncrementCents,
  type PaymentStore,
} from "@/lib/payment-transactions";

/**
 * #4119 (`INV-PAY-131`): the card refund plan a card cancel would freeze right
 * now, and its split, WITHOUT writing. The claim's steps, each from its one
 * home, in its order, on an in-memory copy of the payment's ledger:
 *
 * 1. a partly refunded mirror's unattributed refund is folded onto the captured
 *    rows (`foldMirrorRefundIntoLedger`, capped by `refundHeadroomIncrementCents`),
 *    in the claim's row order (`LEDGER_ROWS_OLDEST_FIRST`, through the loader);
 * 2. a pre-ledger payment's charges are read as its backfill would write them
 *    (`legacyBackfillRows`) - a GET must not write them, racing the cancel's own;
 * 3. the card plan is the claim's own planner (`planCardRefundFromLedger`),
 *    leaving the live superseded captures alone as the claim does
 *    (`supersededCaptureHeldBack`, #4866, read before step 1, whose fold
 *    leaves them alone too) and, ALP-1033, the cash open card refund rows
 *    still owe on each charge (`readCardPlanHeldBackAsAdvice`, the claim's own hold-back read,
 *    sized as the claim sizes it: on the stored charges once folded);
 * 4. the rest is split by the non-card charges' headroom (`nonCardChargeHeadroom`,
 *    `sizeCancelCardShortfall`).
 *
 * So the preview and the cancel differ only if the payment's records move in
 * between. Null when the plan carries the whole refund.
 */
export async function previewCancelCardRefundSplit(
  db: PaymentStore,
  params: { paymentId: string; refundAmountCents: number },
): Promise<CancelCardRefundSplit | null> {
  return splitOnCancelPreviewCardPlan(await readCancelPreviewCardPlanIn(db, params.paymentId), params.refundAmountCents);
}

/**
 * ALP-1048: steps 1 to 3's reads, once: the folded ledger the claim plans on and its hold-back
 * (`CardPlanHeldBack`), which the cancel's money is also sized past (`cancelCashHeldBackCents`).
 */
export type CancelPreviewCardPlan = {
  /** The payment's charges, folded and with any backfill rows, as the claim's planner reads them. */
  ledger: CardPlanCharge[];
  /** The claim's one hold-back reading: the superseded hold-back before the fold, the owed cash after it. */
  heldBack: CardPlanHeldBack;
  /** The payment's `refundedAmountCents` as of the same snapshot, so a refund moved from owed to refunded is counted once. */
  refundedAmountCents: number;
};

/** Steps 1 to 3's reads, inside the caller's read-only snapshot. */
async function readCancelPreviewCardPlanIn(db: PaymentStore, paymentId: string): Promise<CancelPreviewCardPlan> {
  const payment = await loadPaymentWithTransactions(db, paymentId);
  if (!payment) throw new Error("Payment not found");
  const rows = payment.transactions.map((row) => ({ ...row }));
  const captured = () => rows.filter((row) => isCapturedTransactionStatus(row.status));
  // #4866: the live superseded captures, read before the fold as the claim reads them, which neither it nor the plan takes.
  const supersededHeldBack = supersededCaptureHeldBack(await readSupersededCaptureOwnership(db, paymentId), rows);
  await foldMirrorRefundIntoLedger(payment, captured, (row, cents) => {
    const taken = refundHeadroomIncrementCents(row, cents);
    row.refundedAmountCents += taken;
    return taken;
  }, supersededHeldBack.byTransaction);
  // A backfilled row is the newest (inserted after every stored row, #4132); only the planned total is read here,
  // and it does not depend on the order.
  const lastSeq = rows.reduce((max, row) => Math.max(max, row.insertionSeq), 0);
  const ledger = [
    ...rows,
    ...legacyBackfillRows(payment).map((row, index) => ({
      ...row,
      id: `legacy-backfill-${index}`,
      createdAt: new Date(),
      insertionSeq: lastSeq + 1 + index,
    })),
  ];
  // ALP-1033: the claim's plan reads its hold-back after the fold and before the backfill (`readCardPlanHeldBack`), so
  // this sizes what open card refund rows owe each charge on the folded stored rows, beside the same superseded reading.
  const heldBack = await readCardPlanHeldBackAsAdvice(db, paymentId, { superseded: supersededHeldBack, charges: rows });
  return { ledger, heldBack, refundedAmountCents: payment.refundedAmountCents };
}

/** Step 3's plan and step 4's split on a plan already read; reads nothing more. */
function splitOnCancelPreviewCardPlan({ ledger, heldBack }: CancelPreviewCardPlan, refundAmountCents: number): Promise<CancelCardRefundSplit | null> {
  const { plannedAmountCents: plannedCardRefundCents } = planCardRefundFromLedger(ledger, refundAmountCents, heldBack.byTransaction);
  return sizeCancelCardShortfall(
    { refundAmountCents, plannedCardRefundCents },
    () => sumHeadroomCents(nonCardChargeHeadroom(ledger.filter((row) => isCapturedTransactionStatus(row.status)))),
  );
}

/**
 * ALP-1048 (`INV-PAY-131`, `INV-PAY-117`): the cancel preview's reading of the card plan, in ONE read-only
 * `RepeatableRead` snapshot (`withReadOnlySnapshot`): the claim's fold, ledger and hold-back, and the payment's
 * `refundedAmountCents` beside them. The preview's refund is sized past the hold-back as the claim's money is
 * (`cancelCashHeldBackCents`), and its card line is planned on it (`cancelPreviewCardShortfall`). The route read the
 * payment before this snapshot, so it takes the larger of the two refunded figures: a refund recorded in between
 * leaves what open rows owe and is counted as refunded instead, never missed. The safe side of the remaining gap
 * (a hand-back closed, or a capture taken, in between) quotes less, never more. Takes no lock, writes nothing,
 * calls no provider: advisory, the cancel re-reads under its locks.
 */
export async function readCancelPreviewCardPlan(client: Pick<PrismaClient, "$transaction">, paymentId: string): Promise<CancelPreviewCardPlan> {
  return withReadOnlySnapshot(client, (tx) => readCancelPreviewCardPlanIn(tx, paymentId));
}

/**
 * #4119 (`INV-PAY-131`): the cancel preview's card line, sized as the cancel
 * will size it. Since #4097 a card cancel refunds to the card only what its
 * card refund plan carries and owes the rest by hand, so a preview quoting the
 * policy's whole refund as "to card" promised more than the cancel sends.
 *
 * Asked only where the cancel raises those parts (`cancelRaisesCardShortfall`,
 * on the branch `paidCancellationBranch` gives the method the cancel would be
 * forced to, `cancelRefundDisposition`). Planned on the card plan the
 * preview's refund was sized on (`readCancelPreviewCardPlan`, one read-only
 * snapshot), so it reads nothing more. Advisory, like the rest of the preview:
 * the cancel re-plans under its locks.
 *
 * Returns `{ cardShortfall }` to spread into the preview's answer when the plan
 * is short, or nothing when the card carries the whole refund.
 */
export async function cancelPreviewCardShortfall(
  params: {
    payment: { id: string; source: PaymentSource | string | null; manuallyMarkedPaidAt: Date | null };
    /** ALP-1161: the member who owns the booking, or null when an organisation does. */
    ownerMemberId: string | null;
    /** The joiner's booking the group organiser paid by card (`organiserChildCancelBasis` answered). */
    organiserCard: boolean;
    /** #3949: the joiner's booking the group organiser paid by Internet Banking (`paidByOrganiserInternetBanking`). */
    organiserByBank: boolean;
    /** #4911: an OPEN or LOST dispute holds the payment's captures; the cancel hands its refund to the treasurer. */
    disputed: boolean;
    /** The preview's card-tier refund. */
    refundAmountCents: number;
    /** ALP-1048: the plan the preview's refund was sized on (`readCancelPreviewCardPlan`). */
    cardPlan: CancelPreviewCardPlan;
  },
): Promise<{ cardShortfall?: CancelCardRefundSplit }> {
  const { payment, organiserCard, refundAmountCents } = params;
  // The cancel's own method and disposition (`cancelRefundDisposition`, #3949), so the preview asks this only where
  // the cancel raises the card's parts. The card is the method a preview asks about.
  const { refundMethod, manualDisposition } = cancelRefundDisposition({
    ownerMemberId: params.ownerMemberId,
    paymentSource: payment.source,
    organiserCard,
    organiserByBank: params.organiserByBank,
    manuallyMarkedPaid: Boolean(payment.manuallyMarkedPaidAt),
    disputed: params.disputed,
    requested: "card",
  });
  const branch = paidCancellationBranch({ manualDisposition, refundMethod, refundAmountCents });
  if (!cancelRaisesCardShortfall({ branch, organiserCard })) return {};
  const cardShortfall = await splitOnCancelPreviewCardPlan(params.cardPlan, refundAmountCents);
  return cardShortfall ? { cardShortfall } : {};
}
