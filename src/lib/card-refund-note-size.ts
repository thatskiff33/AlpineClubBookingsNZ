/**
 * How much a card refund's Xero credit note may be raised for when it runs
 * (`createXeroCreditNote`), and what the enqueue says when nothing is owed.
 */
import { readPaidAnotherWayUncoveredCents } from "@/lib/card-refund-paid-another-way-cash";
import { cardRefundGapCents, readUnheldCardRefundGap, type CardRefundVoidHolder, type UnheldGap } from "@/lib/card-refund-void-hold";
import { prisma } from "@/lib/prisma";
import { resolveRefundNoteEligibleCash } from "@/lib/refund-note-eligible-cash";

/** #4104: how often a card note re-reads the closes' figure until it agrees with the cash read between. */
const STABLE_CLOSE_READ_ATTEMPTS = 3;

/**
 * What a card note may be raised for now, and why the rest is held.
 *
 * #3635 round-3 R1: the cash a note may answer, the figure the enqueue
 * capped against, never refunds of late captures Xero never received.
 * #4104 (A-F2): less the closes' cash their own notes do not cover yet,
 * as the self-heal sizes a card note: a card note queued before its
 * refund failed later never bills a close's cash. The two are read
 * without a lock, so a close committing between them would count on one
 * side only: read the closes' figure either side of the cash and size
 * from a pair that agrees.
 *
 * #6010 (`INV-ADDPAY-069`): less what a voided note holds back, so a
 * replacement queued before the hold existed, or before the void, raises
 * nothing an officer has not answered for. Read LAST, after coverage: a
 * void landing in between leaves the money counted covered and held
 * both, so this run raises too little and never the voided note again.
 */
export async function sizeCardRefundNote(
  payment: { id: string; bookingId: string; refundedAmountCents: number },
  coveredCents: number,
): Promise<UnheldGap & { evidenceLog: Record<string, unknown> }> {
  const readEligible = () => resolveRefundNoteEligibleCash({ id: payment.id, bookingId: payment.bookingId, refundedAmountCents: payment.refundedAmountCents });
  let closesUncoveredCents = await readPaidAnotherWayUncoveredCents(prisma, payment.id);
  let eligible = await readEligible();
  for (let attempt = 1; ; attempt += 1) {
    const after = await readPaidAnotherWayUncoveredCents(prisma, payment.id);
    if (after === closesUncoveredCents) break;
    if (attempt >= STABLE_CLOSE_READ_ATTEMPTS) {
      throw new Error(`A "Paid another way" close on payment ${payment.id} kept changing while its card note was sized; the note will be retried`);
    }
    closesUncoveredCents = after;
    eligible = await readEligible();
  }
  const { evidence, eligibleCashCents } = eligible;
  const cardGapCents = cardRefundGapCents(eligibleCashCents - coveredCents, closesUncoveredCents);
  const gap = await readUnheldCardRefundGap(prisma, payment.id, cardGapCents);
  const heldCents = cardGapCents - gap.unheldCents;
  return {
    ...gap,
    evidenceLog: { ...(heldCents > 0 ? { heldAfterVoidCents: heldCents } : {}), cashRefundCents: evidence.cashRefundCents, cashEvidenceSource: evidence.source, paidAnotherWayUncoveredCents: closesUncoveredCents },
  };
}

/** Why nothing was queued, where no voided note holds the ask back. */
function nothingUncoveredMessage(options?: { paidAnotherWayTaskId?: string; cardRefundId?: string }): string {
  if (options?.paidAnotherWayTaskId) return "This paid-another-way close's own refund credit notes already cover what it paid back.";
  if (options?.cardRefundId) return "This card refund's own refund credit notes already cover it, its late capture's receipt leaves no room, or it gets no note of its own.";
  return "No provider-backed Stripe cash refund remains uncovered by refund credit notes for this payment.";
}

/** The enqueue's answer when an ask leaves nothing to raise, saying who holds a voided note's refund back. */
export function refundNoteNotQueued(
  gap: UnheldGap | null,
  options?: Parameters<typeof nothingUncoveredMessage>[0],
): { queueOperationId: null; message: string; heldBy?: CardRefundVoidHolder } {
  return gap?.heldMessage && gap.heldBy
    ? { queueOperationId: null, message: gap.heldMessage, heldBy: gap.heldBy }
    : { queueOperationId: null, message: nothingUncoveredMessage(options) };
}
