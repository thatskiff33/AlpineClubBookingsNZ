/**
 * #6010 (`INV-ADDPAY-069`): WHAT COVERS A PAYMENT'S VOIDED CARD REFUND NOTES,
 * and whether an answer of "none needed" is still about the money it was given
 * for. The nightly run (`card-refund-void-scan.ts`), an officer's answer
 * (`card-refund-void-answer.ts`) and the settling (`card-refund-void-settle.ts`)
 * all go by this one reading. It takes no lock and writes nothing.
 */
import type { Prisma } from "@prisma/client";

import { readBankRefundVoidMarker } from "@/lib/bank-refund-void-marker";
import { readPaidAnotherWayCash } from "@/lib/card-refund-paid-another-way-cash";
import { readCardRefundVoidHold, type CardRefundVoidedNote } from "@/lib/card-refund-void-hold";
import { isRecordedRefundStatus } from "@/lib/payment-transaction-status";
import { readRefundCreditNoteGap, type RefundCreditNoteGap } from "@/lib/xero-refund-credit-note-gap";

type Reader = Prisma.TransactionClient;

export interface PaymentVoids {
  payment: { id: string; bookingId: string; refundedAmountCents: number };
  gap: RefundCreditNoteGap;
  notes: CardRefundVoidedNote[];
}

/** A payment's voided notes and what each holds, measured from its gap as it stands. */
export async function readPaymentVoids(db: Reader, paymentId: string): Promise<PaymentVoids | null> {
  const payment = await db.payment.findUnique({ where: { id: paymentId }, select: { id: true, bookingId: true, refundedAmountCents: true } });
  if (!payment) return null;
  const gap = await readRefundCreditNoteGap(payment, db);
  const hold = await readCardRefundVoidHold(db, paymentId, gap.cardGapCents);
  return { payment, gap, notes: hold.notes };
}

/** What the payment's refund rows and its refunded total each say was paid back. The two can differ (#3640). */
async function readRefundRecordCents(db: Reader, payment: PaymentVoids["payment"]) {
  const paidAnotherWay = await readPaidAnotherWayCash(db, payment.id);
  const refunds = await db.paymentRefund.findMany({ where: { paymentId: payment.id }, select: { amountCents: true, status: true } });
  const sumCents = (rows: typeof refunds) => rows.reduce((sum, row) => sum + row.amountCents, 0);
  const failedCents = sumCents(refunds.filter((row) => !isRecordedRefundStatus(row.status)));
  return {
    /** Refunds that failed, sent again since or not: their rows stay. */
    failedCents,
    onRefundRowsCents: sumCents(refunds) - failedCents + paidAnotherWay.notedCents + paidAnotherWay.awaitingReceiptCents,
    onRefundedTotalCents: payment.refundedAmountCents - paidAnotherWay.unnotedCents,
  };
}

/**
 * Whether live notes cover every card refund the payment ever made, so no card
 * gap is left, and the money no note answers any more is covered too: refunds
 * that failed, those of captures Xero has no receipt for, a close still
 * waiting for its receipt, and what the refunded total holds beyond its refund
 * rows. Without those a gap that closed because its refund went away would read
 * as one a note filled. The rows are added up here, not taken from the gap's
 * cash, which is never more than the refunded total: that can fall short (#3640).
 *
 * STATED LIMIT: a voided note may never be marked on a payment with a failed
 * refund, a refund of a capture Xero never received, account credit, or money
 * handed back for an edit: no live note answers those. None is taken off. The
 * booking's credit, for one, is over-stated on old bookings
 * (`ACCOUNT_CREDIT_DISPOSITION_WHERE`), and here that would mark a note for good
 * that nothing replaced.
 */
export async function liveNotesCoverEveryCardRefund(db: Reader, { payment, gap }: PaymentVoids): Promise<boolean> {
  if (gap.cashRefundCents <= 0) return false;
  const { failedCents, onRefundRowsCents, onRefundedTotalCents } = await readRefundRecordCents(db, payment);
  return gap.coveredCents + gap.paidAnotherWayUncoveredCents >= Math.max(onRefundRowsCents, onRefundedTotalCents) + failedCents;
}

/**
 * Whether the card gap may yet grow by money already refunded: a card refund on
 * the payment ever failed, one is left out for want of a receipt in Xero, which
 * can still be recorded, or the refunded total falls short of its rows and can
 * be put right (#3640).
 */
async function refundMoneyMayReturn(db: Reader, { payment, gap }: PaymentVoids): Promise<boolean> {
  if (gap.lateCaptureExcludedCents + gap.neverReceivedExcludedCents > 0) return true;
  const { failedCents, onRefundRowsCents, onRefundedTotalCents } = await readRefundRecordCents(db, payment);
  return failedCents > 0 || onRefundedTotalCents < onRefundRowsCents;
}

/**
 * How long cover rests on an officer's fresh resolve before a note is marked
 * spare on it: the request that made the mark can still withdraw it and its
 * note (`withdrawResolveRecordingRefundNote`), and a spare is never unmarked.
 */
const RESOLVE_SETTLING_MS = 60 * 60 * 1000;

/** Whether such a resolve was made on the payment. */
export async function resolvedJustNow(db: Reader, paymentId: string, now: Date): Promise<boolean> {
  const since = new Date(now.getTime() - RESOLVE_SETTLING_MS);
  return (await db.xeroSyncOperation.count({ where: { localModel: "Payment", localId: paymentId, manuallyResolvedAt: { gt: since } } })) > 0;
}

/** A card refund's "none needed" note whose answer was about more than the note holds now. */
export interface OutlivedNoneNeeded {
  note: CardRefundVoidedNote;
  /** An officer must be asked again. False: it holds nothing and no money can come back to it, so it is done with. */
  askAgain: boolean;
  /** Asked again, the most the note may then hold; null when that cannot be read. */
  shareCents: number | null;
}

/**
 * The "none needed" answers other cover, or a failure, has overtaken. An answer
 * on this release leaves none (`trimNoneNeededVoids`,
 * `settleNoneNeededAfterFailure`), and an older one does. So, on either, does a
 * refunded total that falls short (#3640), a capture's Xero receipt that is
 * retired, or a note resolved by hand.
 *
 * STATED LIMIT: it goes by what the note holds. A later refund at least as large
 * as the answer fills that up again before the nightly run looks, and reads as
 * the refund the answer was about: `docs/xero/ARCHITECTURE.md`, "Rolling back".
 *
 * An answer is cut down only to nothing, never to part. Held to what is left,
 * it could be holding a refund made since, which nobody was asked about; let go
 * of money that can come back, a note would be raised for what the officer said
 * needs none. Being asked twice is the safer error. A close's own record caps
 * what its note can hold, so its answer never holds back a later refund.
 */
export async function readOutlivedNoneNeeded(db: Reader, voids: PaymentVoids): Promise<OutlivedNoneNeeded[]> {
  const outlived = voids.notes.filter((note) => note.paidAnotherWayTaskId === null && readBankRefundVoidMarker(note.link.metadata) !== null && note.capCents !== note.noneNeededCents);
  if (outlived.length === 0) return [];
  const mayReturn = await refundMoneyMayReturn(db, voids);
  return outlived.map((note) => ({ note, askAgain: mayReturn || note.noneNeededCents > 0, shareCents: mayReturn ? note.capCents : note.noneNeededCents }));
}
