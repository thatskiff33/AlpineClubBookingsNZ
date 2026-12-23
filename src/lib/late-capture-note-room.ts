import type { Prisma } from "@prisma/client";
import { isRecordedRefundStatus } from "@/lib/payment-transaction-status";
import { parsePaymentCreditNoteRetryInput } from "@/lib/xero-payment-credit-note-payload";
import { lateCaptureCardNoteAsks, readLateCaptureCardNotes } from "@/lib/late-capture-card-notes-in-xero";
import { readVoidedRefundNoteIds } from "@/lib/xero-refund-note-status";
import {
  findLateCapturePaymentIntents,
  lateCaptureNotableRefundCents,
  readLateCaptureXeroReceipt,
} from "@/lib/late-capture-xero-receipt";
import { cardRefundIdOfNoteRow, readCardRefundNoteShare, type CardRefundNoteShare } from "@/lib/card-refund-own-note-share";

/**
 * WHAT ROOM A LATE CAPTURE'S RECEIPT LEAVES FOR ITS REFUND NOTES: the
 * capture's own refunds, what its notes already ask, and (#5343) the cap a
 * card refund's own note on a bank transfer is held to when it is queued and
 * again when it is sent. Read on any client, so the note writer, the enqueue
 * and the note's execution size it one way. It imports nothing that queues.
 */

type NoteRoomStore = Pick<
  Prisma.TransactionClient,
  "manualRefundTask" | "paymentRefund" | "paymentTransaction" | "xeroObjectLink" | "xeroSyncOperation" | "paymentRecoveryOperation"
>;
type ShareRoomStore = NoteRoomStore & Parameters<typeof readCardRefundNoteShare>[0];

/** The capture's own succeeded refunds (`PaymentRefund.stripePaymentIntentId`), the one sizing of its notes. */
export async function readLateCaptureCardRefunds(db: Pick<Prisma.TransactionClient, "paymentRefund">, paymentId: string, paymentIntentId: string) {
  const refunds = await db.paymentRefund.findMany({
    where: { paymentId, stripePaymentIntentId: paymentIntentId },
    select: { stripeRefundId: true, amountCents: true, status: true, stripeCreatedAt: true, createdAt: true },
    orderBy: [{ createdAt: "asc" }, { stripeRefundId: "asc" }],
  });
  return refunds.filter((refund) => isRecordedRefundStatus(refund.status));
}

/**
 * #4383: what a late capture's refund notes may answer at most - its counted
 * refunds (`readLateCaptureCardRefunds`) capped at what its receipt recorded
 * (`lateCaptureNotableRefundCents`) - with the refunds it was read from.
 * Null without a receipt the app recorded: nothing is notable.
 */
export async function readLateCaptureNotableRefunds(db: NoteRoomStore, paymentId: string, paymentIntentId: string) {
  const receipt = await readLateCaptureXeroReceipt(paymentIntentId, db);
  if (receipt.kind !== "recorded") return null;
  const refunds = await readLateCaptureCardRefunds(db, paymentId, paymentIntentId);
  const refundedCents = refunds.reduce((sum, refund) => sum + Math.max(0, refund.amountCents), 0);
  return { refunds, refundedCents, notableCents: lateCaptureNotableRefundCents(receipt, refundedCents) };
}

/**
 * The refund cents already noted for ONE late capture (round-3 R4), as the
 * note writer sizes its own ask: every refund-note create on the payment that
 * records this `paymentIntentId`, at the amount it recorded
 * (`parsePaymentCreditNoteRetryInput`, both payload shapes), in any state but
 * withdrawn: a queued or failed one is not asked for again, and one resolved
 * by hand in Xero covers its amount. A row that completed without raising a
 * note (nothing uncovered, or skipped) covers nothing, nor (#4051 case 4) one
 * whose note Xero voided (`lateCaptureCardNoteAsks`).
 *
 * #5343: `exceptCardRefundId` leaves out the rows of one card refund's own
 * note (`cardRefundIdOfNoteRow`) - the note being sized, whose own rows are
 * read as its coverage instead, so neither the row being sent nor the failed
 * row an officer retries holds its own note back.
 */
export async function sumLateCaptureNotedCents(
  db: Pick<Prisma.TransactionClient, "xeroSyncOperation" | "xeroObjectLink">,
  paymentId: string,
  paymentIntentId: string,
  { exceptCardRefundId }: { exceptCardRefundId?: string } = {},
): Promise<number> {
  let notedCents = 0;
  // #4051 (concurrency L1): links are read before rows, so a void landing
  // between the reads still counts that row as asked - it under-asks once,
  // never over-asks, and the next note call corrects it.
  const voidedNoteIds = await readVoidedRefundNoteIds(paymentId, db);
  for (const note of await readLateCaptureCardNotes(paymentId, paymentIntentId, {}, db)) {
    if (!lateCaptureCardNoteAsks(note, voidedNoteIds)) continue;
    if (exceptCardRefundId !== undefined && cardRefundIdOfNoteRow(note) === exceptCardRefundId) continue;
    notedCents += parsePaymentCreditNoteRetryInput(note)?.amountCents ?? 0;
  }
  return notedCents;
}

/**
 * #5343 (`INV-PAY-110`): THE MOST A CARD REFUND'S OWN NOTE NAMING A LATE
 * CAPTURE MAY ANSWER, at enqueue and at execution alike. Two note calls for
 * one capture can each see different refunds, and a note queued before #4383
 * asked for its whole refund; so each note is held, when queued and when
 * sent, to what the receipt recorded (`lateCaptureNotableRefundCents`, the
 * one spelling of the cap) less the capture's other notes
 * (`sumLateCaptureNotedCents`) and less what this refund's own notes already
 * cover. Applies only to a late capture whose receipt the app recorded for
 * less than was refunded: otherwise the refund's share
 * (`readCardRefundNoteShare`) stands as it always did.
 *
 * A SAFEGUARD, unreachable today: a card refund's own note exists only on an
 * Internet Banking payment (`card-refund-own-note-share.ts`), and a receipt
 * records less than gross only from a stored plan whose one writer stands
 * down off a card payment (`additional-capture-xero-receipt.ts`,
 * "not-a-card-booking"). It holds if a later change lets a capped receipt
 * reach an Internet Banking payment.
 *
 * Stated limit: the other notes are every non-CANCELLED row still asking
 * (`lateCaptureCardNoteAsks`), as main counts asks, so a sibling note that
 * never lands (FAILED, refused) keeps holding its room until it is cancelled
 * and the next note call runs. One whose note Xero voided (#4051) holds none
 * once its link records the void, switched off or not. It under-notes for
 * that while; it never notes past the receipt.
 */
export async function capLateCaptureCardRefundNoteCents(
  db: NoteRoomStore,
  paymentId: string,
  paymentIntentId: string,
  cardRefundId: string,
  share: Pick<CardRefundNoteShare, "coveredCents" | "uncoveredCents">,
): Promise<number> {
  if (!(await findLateCapturePaymentIntents([paymentIntentId], db)).has(paymentIntentId)) return share.uncoveredCents;
  const notable = await readLateCaptureNotableRefunds(db, paymentId, paymentIntentId);
  if (!notable || notable.notableCents >= notable.refundedCents) return share.uncoveredCents;
  const otherNotesCents = await sumLateCaptureNotedCents(db, paymentId, paymentIntentId, { exceptCardRefundId: cardRefundId });
  return Math.max(0, Math.min(share.uncoveredCents, notable.notableCents - otherNotesCents - share.coveredCents));
}

/**
 * #5343: a card refund's own share (`readCardRefundNoteShare`) and the most
 * its note may answer now (`roomCents`): the share's uncovered cents, held to
 * a late capture's receipt where the note names one (above). The one read the
 * enqueue and the note's execution both size a card refund's own note by.
 * Null when the payment has no such refund row.
 */
export async function readCardRefundNoteRoom(
  db: ShareRoomStore,
  paymentId: string,
  cardRefundId: string,
  paymentIntentId: string | null | undefined,
): Promise<(CardRefundNoteShare & { roomCents: number }) | null> {
  const share = await readCardRefundNoteShare(db, paymentId, cardRefundId);
  if (!share) return null;
  const roomCents = paymentIntentId
    ? await capLateCaptureCardRefundNoteCents(db, paymentId, paymentIntentId, cardRefundId, share)
    : share.uncoveredCents;
  return { ...share, roomCents };
}
