/**
 * #6010 (owner decision, 24 Dec 2026, `INV-ADDPAY-069`): AN OFFICER'S ANSWER
 * ABOUT A CARD REFUND WHOSE XERO CREDIT NOTE WAS VOIDED OR RETIRED. One of
 * three, once per note: make a new credit note, I've already made one, or none
 * is needed. `card-refund-void-hold.ts` says how much of the refund the note
 * holds back, which is all an answer decides.
 *
 * NO ANSWER MOVES MONEY. Stripe proves it left, so refund rows, the refunded
 * total and the money ledger stay as they are, and nobody is asked whether the
 * member was paid. Unlike a voided bank-transfer note's answers, these do not
 * wait for `XERO_ENABLE_BANK_REFUND_VOID_WRITES`, which gates an undo.
 *
 * ONCE ONLY, UNDER THE HOUSE LOCKS (`INV-LOCK-002`): `lock(1)`, the Payment
 * row, then the payment's voided links, `NOWAIT` and last. The gap and the hold
 * are read again under the first two, and the answer is refused unless the note
 * still holds the amount the officer was shown. The marker on the voided link
 * is the claim: a second press, or a second officer, finds it and gets a 409
 * with nothing queued. The new note's outbox row or the hand-made note's link,
 * and the audit row, commit with it. Xero is read before the transaction and
 * after it, never inside.
 *
 * WHAT COMES AFTER. A new note that fails is raised again as any failed note
 * is; one that is itself voided, new or made by hand, is asked about again. An
 * answer covers the refund money it was about and no more
 * (`card-refund-void-settle.ts`).
 */
import type { Prisma } from "@prisma/client";

import { createAuditLog } from "@/lib/audit";
import { cardRefundVoidAnswersFor, CARD_REFUND_VOID_ALREADY_MADE_LABEL, DEAD_CARD_REFUNDS_TITLE, RETIRED_NOTE_NO_NEW_NOTE, type CardRefundVoidAnswer } from "@/lib/bank-refund-void-follow-up-copy";
import {
  freshNoteNoInvoiceMessage,
  HAND_MADE_NOTE_AMOUNT_CHANGED_MESSAGE,
  readPaymentHandMadeNoteExpectation,
  reconcileHandMadeNoteAfterRecording,
  refuseAlreadyRecordedHandMadeNote,
  verifyHandMadeRefundNote,
  writeHandMadeRefundNoteLink,
} from "@/lib/bank-refund-void-answer";
import type { VerifiedHandMadeRefundNote } from "@/lib/xero-refund-note-check";
import { BankRefundVoidAnswerRefusal, voidedNoteSentence, writeBankRefundVoidMarker } from "@/lib/bank-refund-void-follow-up";
import { readBankRefundVoidMarker } from "@/lib/bank-refund-void-marker";
import { bookingOwner } from "@/lib/booking-owner";
import { readOutlivedNoneNeeded, readPaymentVoids, resolvedJustNow } from "@/lib/card-refund-void-cover";
import type { CardRefundVoidedNote } from "@/lib/card-refund-void-hold";
import { couldHoldMore, freezeCutsOtherShares, freezeOtherVoidShares, lockVoidedNoteLinks, trimNoneNeededVoids } from "@/lib/card-refund-void-settle";
import type { ClubFormat } from "@/lib/club-format";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { cardRefundRowFailedRefundIds, OPEN_CARD_REFUND_OPERATION_WHERE } from "@/lib/open-card-refund-owed";
import { organiserChildRefundWasReopened } from "@/lib/organiser-child-refund-rearm";
import { lockPaymentForRefundedTotal } from "@/lib/payment-transactions";
import { prisma } from "@/lib/prisma";
import { isPrismaUniqueConstraintError } from "@/lib/prisma-errors";
import { resolveRefundNoteCreditedInvoice } from "@/lib/refund-note-credited-invoice";
import { readPendingCardRefundReversalCents, readUnstatedReversalRowIds } from "@/lib/xero-card-refund-reversal-outbox";
import { enqueueXeroRefundCreditNoteOperation } from "@/lib/xero-operation-outbox";
import { asRecord } from "@/lib/xero-json";
import { isStandingRetirement } from "@/lib/xero-missing-refund-note";
import { REFUND_CREDIT_NOTE_LINK_WHERE } from "@/lib/xero-refund-note-status";

type Reader = Prisma.TransactionClient;

export type CardRefundVoidAnswerInput = {
  /** The voided or retired note's link. */
  linkId: string;
  /** What the officer was shown the note holds back: the answer is refused if that has moved. */
  expectedHeldCents: number;
  actingMemberId: string;
} & ({ answer: "fresh-note" } | { answer: "recorded-in-xero"; creditNoteNumber: string; format: ClubFormat } | { answer: "none-needed"; reason: string });

export interface CardRefundVoidAnswered {
  answer: CardRefundVoidAnswer;
  paymentId: string;
  bookingId: string;
  amountCents: number;
  /** The note the officer made, for "already made". */
  creditNoteNumber: string | null;
}

const NOT_FOUND_MESSAGE = "This credit note is no longer on record here, so nothing was recorded. The list has been refreshed.";
const ALREADY_ANSWERED_MESSAGE = "This credit note has already been answered. The list has been refreshed.";
const NOTHING_TO_ANSWER_MESSAGE = "No refund is waiting on this credit note any more, so nothing was recorded. The list has been refreshed.";
const AMOUNT_MOVED_MESSAGE = "The refund waiting on this credit note changed, so nothing was recorded. Check the new amount and answer again.";
const NOTE_ON_ITS_WAY_MESSAGE =
  "Another credit note for this payment is on its way to Xero, so nothing was recorded. It is on the Xero operations list: wait until it has been sent, then answer again.";
const NO_INVOICE_YET_MESSAGE =
  "The payment this refund was made from has not reached Xero yet, so your credit note cannot be checked against its invoice. Nothing was recorded. Wait until it has been sent, then answer again.";
const REFUND_STILL_OWED_MESSAGE = `Nothing was recorded. A card refund on this payment failed, so the amount waiting on this credit note can still change. If that refund is listed on this page under "${DEAD_CARD_REFUNDS_TITLE}", settle it there. If it is already closed, its reversal invoice has not reached Xero yet: check the Xero operations list. Then answer again.`;
/** ALP-1102: until an officer says, the amount held may be short of the refund by all the failed one's note covers. */
const REVERSAL_NOT_STATED_MESSAGE =
  "Nothing was recorded. A card refund on this payment failed, and the reversal invoice for its credit note was resolved by hand without saying whether it was made in Xero, so the amount waiting on this credit note may be wrong. Find that reversal invoice under failed operations on the Xero page and say there, then answer again.";
const EARLIER_ANSWER_OVERTAKEN_MESSAGE = 'Nothing was recorded. An earlier "None is needed" answer on this payment was about more money than is waiting on it now, and tonight\'s credit check must settle that first. Answer again tomorrow.';
const FRESH_RESOLVE_MESSAGE = "Nothing was recorded. A Xero operation on this payment was resolved by hand within the last hour, and that can still be taken back. Answer again in an hour.";

/** The payment the note is on, read before any lock. */
async function readVoidedNotePaymentId(linkId: string): Promise<string> {
  const link = await prisma.xeroObjectLink.findFirst({ where: { id: linkId, ...REFUND_CREDIT_NOTE_LINK_WHERE }, select: { localId: true } });
  if (!link) throw new BankRefundVoidAnswerRefusal(NOT_FOUND_MESSAGE, 404);
  return link.localId;
}

/** The note as it stands now and the payment's other voided notes, refused unless it still holds what the officer was shown. */
async function readNoteToAnswer(db: Reader, paymentId: string, input: Pick<CardRefundVoidAnswerInput, "linkId" | "expectedHeldCents" | "answer">) {
  const voids = await readPaymentVoids(db, paymentId);
  const note = voids?.notes.find(({ link }) => link.id === input.linkId);
  if (!voids || !note || readBankRefundVoidMarker(note.link.metadata)) {
    const link = await db.xeroObjectLink.findUnique({ where: { id: input.linkId }, select: { metadata: true } });
    if (!voids || !link) throw new BankRefundVoidAnswerRefusal(NOT_FOUND_MESSAGE, 404);
    throw new BankRefundVoidAnswerRefusal(readBankRefundVoidMarker(link.metadata) ? ALREADY_ANSWERED_MESSAGE : NOTHING_TO_ANSWER_MESSAGE, 409);
  }
  if (!cardRefundVoidAnswersFor(isStandingRetirement(note.link)).includes(input.answer)) throw new BankRefundVoidAnswerRefusal(RETIRED_NOTE_NO_NEW_NOTE, 409);
  if (note.awaitingOfficerCents <= 0) throw new BankRefundVoidAnswerRefusal(NOTHING_TO_ANSWER_MESSAGE, 409);
  if (note.awaitingOfficerCents !== input.expectedHeldCents) throw new BankRefundVoidAnswerRefusal(AMOUNT_MOVED_MESSAGE, 409);
  if (note.paidAnotherWayTaskId === null && (await readUnstatedReversalRowIds(db, paymentId)).length > 0) throw new BankRefundVoidAnswerRefusal(REVERSAL_NOT_STATED_MESSAGE, 409);
  // A close's note is about what the bank paid, which no card refund's failure changes.
  const besideCover = note.paidAnotherWayTaskId === null && voids.gap.coveredCents > 0;
  const holdsTooLittle = besideCover && (input.answer === "none-needed" ? couldHoldMore(note) : freezeCutsOtherShares(voids.notes, note));
  const leavesMoneyUnasked = holdsTooLittle || (besideCover && input.answer === "none-needed");
  // Any answer about a card refund trims the card refunds' "none needed" notes, and one that has been overtaken may need asking about instead.
  const earlierOvertaken = note.paidAnotherWayTaskId === null && (await readOutlivedNoneNeeded(db, voids)).some(({ askAgain }) => askAgain);
  if ((leavesMoneyUnasked || earlierOvertaken) && (await failedRefundStillOwed(db, paymentId))) {
    throw new BankRefundVoidAnswerRefusal(REFUND_STILL_OWED_MESSAGE, 409);
  }
  if (earlierOvertaken) throw new BankRefundVoidAnswerRefusal(EARLIER_ANSWER_OVERTAKEN_MESSAGE, 409);
  return { note, notes: voids.notes, bookingId: voids.payment.bookingId, holdsTooLittle };
}

/**
 * Refuse an answer that may rest on an officer's resolve on the payment made
 * within the hour, which can still be withdrawn. Looked for after what may rest
 * on it is read: the cover that has a note hold less than it could
 * (`holdsTooLittle`), and each trim.
 */
async function refuseResolvedJustNow(tx: Prisma.TransactionClient, paymentId: string, now: Date): Promise<void> {
  if (await resolvedJustNow(tx, paymentId, now)) throw new BankRefundVoidAnswerRefusal(FRESH_RESOLVE_MESSAGE, 409);
}

/** `trimNoneNeededVoids`, refused where it trims anything on a fresh resolve: a trim is for good. */
async function trimUnlessResolvedJustNow(tx: Prisma.TransactionClient, paymentId: string, note: CardRefundVoidedNote, now: Date): Promise<void> {
  if ((await trimNoneNeededVoids(tx, paymentId, note)) > 0) await refuseResolvedJustNow(tx, paymentId, now);
}

/**
 * Whether a card refund on the payment failed and is neither sent again nor
 * closed, or its close's reversal is still on its way to Xero (`INV-PAY-151`).
 * The failed refund's own note then covers some of the voided notes' money, so
 * they hold less than they soon will. "None needed" is kept to what it was
 * about, so the rest would be raised with nobody asked. A new note, or one
 * already made, leaves its own refund a note either way, but caps the payment's
 * other unanswered notes (`freezeOtherVoidShares`), so the rest of one holding
 * less than it could would be raised with nobody asked. Where no note covers
 * anything, the money that comes back is the failed refund's own, sent again.
 */
async function failedRefundStillOwed(db: Reader, paymentId: string): Promise<boolean> {
  const owed = await db.paymentRecoveryOperation.findMany({ where: { ...OPEN_CARD_REFUND_OPERATION_WHERE, paymentId }, select: { idempotencyKey: true, allocationPlan: true } });
  // An organiser child's refund is owed again on the row that first made it, under its own mark.
  const failed = owed.some((operation) => cardRefundRowFailedRefundIds(operation).length > 0 || organiserChildRefundWasReopened(operation.allocationPlan));
  return failed || (await readPendingCardRefundReversalCents(db, paymentId)) > 0;
}

/**
 * The invoice a new note for this refund would credit (`resolveRefundNoteCreditedInvoice`).
 * `raisable: false` when the note's own run would raise nothing; a receipt still on its way to
 * Xero is raisable with no invoice yet, since the note waits for it.
 */
async function resolveCreditedInvoice(db: Reader, paymentId: string, note: CardRefundVoidedNote): Promise<{ raisable: boolean; invoiceId: string | null }> {
  const payment = await db.payment.findUnique({ where: { id: paymentId }, select: { id: true, xeroInvoiceId: true } });
  if (!payment) throw new BankRefundVoidAnswerRefusal(NOT_FOUND_MESSAGE, 404);
  const { receipt, invoiceId } = await resolveRefundNoteCreditedInvoice(payment, note, db);
  return { raisable: receipt ? receipt.kind === "recorded" : invoiceId !== null, invoiceId };
}

/** "I've already made one", before the transaction: the note as Xero has it, for exactly the refund held. */
async function checkHandMadeNote(paymentId: string, input: Extract<CardRefundVoidAnswerInput, { answer: "recorded-in-xero" }>): Promise<VerifiedHandMadeRefundNote> {
  const reader = prisma as unknown as Reader;
  const { note } = await readNoteToAnswer(reader, paymentId, input);
  const { raisable, invoiceId } = await resolveCreditedInvoice(reader, paymentId, note);
  if (raisable && !invoiceId) throw new BankRefundVoidAnswerRefusal(NO_INVOICE_YET_MESSAGE, 409);
  const expectation = await readPaymentHandMadeNoteExpectation(paymentId, invoiceId ?? undefined);
  if (!expectation) throw new BankRefundVoidAnswerRefusal(NOT_FOUND_MESSAGE, 404);
  return verifyHandMadeRefundNote({ creditNoteNumber: input.creditNoteNumber, format: input.format, expectedAmountCents: input.expectedHeldCents, ...expectation });
}

/**
 * Queue the new note for exactly the refund held, answering what the voided one
 * answered. The marker is already written, so the hold no longer keeps the
 * money back. The enqueue may hand back a note already on its way, a smaller
 * one, or fail on one queued beside it: none is the note the officer asked for,
 * so the answer rolls back. A webhook or the nightly run queues without
 * `lock(1)`, so the row is known as this answer's own by the transaction that
 * wrote it (`xmin`), never by a list read before.
 */
async function queueNewNote(tx: Reader, paymentId: string, note: CardRefundVoidedNote, actingMemberId: string): Promise<string> {
  if (!(await resolveCreditedInvoice(tx, paymentId, note)).raisable) {
    throw new BankRefundVoidAnswerRefusal(freshNoteNoInvoiceMessage(CARD_REFUND_VOID_ALREADY_MADE_LABEL), 409);
  }
  const heldCents = note.awaitingOfficerCents;
  const queued = await enqueueXeroRefundCreditNoteOperation(paymentId, heldCents, {
    createdByMemberId: actingMemberId,
    store: tx,
    ...(note.creditsInvoiceId ? { creditsInvoiceId: note.creditsInvoiceId } : {}),
    ...(note.paidByBank ? { refundMethod: "internet-banking" as const, noteWording: note.noteWording ?? undefined } : { refundMethod: undefined }),
    ...(note.paidAnotherWayTaskId ? { paidAnotherWayTaskId: note.paidAnotherWayTaskId } : note.paymentIntentId ? { paymentIntentId: note.paymentIntentId } : {}),
  }).catch((error: unknown) => {
    // The unique violation has aborted the transaction, so nothing more is read in it.
    throw isPrismaUniqueConstraintError(error) ? new BankRefundVoidAnswerRefusal(NOTE_ON_ITS_WAY_MESSAGE, 409) : error;
  });
  if (!queued.queueOperationId) throw new BankRefundVoidAnswerRefusal(`No new credit note could be queued, so nothing was recorded. ${queued.message}`, 409);
  const row = await tx.xeroSyncOperation.findUnique({ where: { id: queued.queueOperationId }, select: { requestPayload: true } });
  const ownRows = await tx.$executeRaw`SELECT 1 FROM "XeroSyncOperation" WHERE "id" = ${queued.queueOperationId} AND xmin = pg_current_xact_id()::xid`;
  if (ownRows !== 1 || asRecord(row?.requestPayload)?.refundAmountCents !== heldCents) {
    throw new BankRefundVoidAnswerRefusal(NOTE_ON_ITS_WAY_MESSAGE, 409);
  }
  return queued.queueOperationId;
}

async function recordHandMadeNote(tx: Reader, paymentId: string, note: CardRefundVoidedNote, made: VerifiedHandMadeRefundNote): Promise<void> {
  if (made.amountCents !== note.awaitingOfficerCents) throw new BankRefundVoidAnswerRefusal(HAND_MADE_NOTE_AMOUNT_CHANGED_MESSAGE, 409);
  await refuseAlreadyRecordedHandMadeNote(tx, { paymentId, note: made, door: "card-answer" });
  await writeHandMadeRefundNoteLink(tx, {
    paymentId,
    note: made,
    records: {
      voidedLinkId: note.link.id,
      paidAnotherWayTaskId: note.paidAnotherWayTaskId,
      paymentIntentId: note.paidAnotherWayTaskId ? null : note.paymentIntentId,
      creditsInvoiceId: note.creditsInvoiceId,
      refundMethod: note.paidByBank ? "internet-banking" : null,
      noteWording: note.noteWording,
    },
    refusals: {
      voided: `Credit note ${made.creditNoteNumber} was voided in Xero while this answer was being recorded, so nothing was recorded. A voided note cannot record a refund.`,
      changed: `Credit note ${made.creditNoteNumber} changed in Xero while this answer was being recorded, so nothing was recorded. Refresh and try again.`,
    },
  });
}

const AUDIT_ANSWER: Record<CardRefundVoidAnswer, string> = {
  "fresh-note": "an officer asked for a new credit note, now queued for Xero",
  "recorded-in-xero": "an officer recorded the credit note they had already made in Xero",
  "none-needed": "an officer said no other credit note is needed",
};

/**
 * Record one officer's answer. Throws `BankRefundVoidAnswerRefusal` (404/409),
 * or `ManualBookingPaymentError` where Xero does not have the note they made;
 * a busy link row throws Postgres's lock-not-available. Nothing is recorded or
 * queued on any of them.
 */
export async function answerVoidedCardRefundNote(input: CardRefundVoidAnswerInput, now: Date = new Date()): Promise<CardRefundVoidAnswered> {
  const paymentId = await readVoidedNotePaymentId(input.linkId);
  const made = input.answer === "recorded-in-xero" ? await checkHandMadeNote(paymentId, input) : null;
  const answered = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    await lockPaymentForRefundedTotal(tx, paymentId);
    const { note, notes, bookingId, holdsTooLittle } = await readNoteToAnswer(tx, paymentId, input);
    // Were that resolve withdrawn, the money this answer leaves out would be raised with nobody asked.
    if (holdsTooLittle) await refuseResolvedJustNow(tx, paymentId, now);
    await lockVoidedNoteLinks(tx, notes);
    // An older "none needed" that other cover has since left holding nothing would take back what this answer frees.
    await trimUnlessResolvedJustNow(tx, paymentId, note, now);
    const amountCents = note.awaitingOfficerCents;
    const written = await writeBankRefundVoidMarker(tx, input.linkId, {
      outcome: input.answer,
      at: now.toISOString(),
      memberId: input.actingMemberId,
      note: input.answer === "none-needed" ? input.reason : null,
      amountCents,
    });
    if (!written) throw new BankRefundVoidAnswerRefusal(ALREADY_ANSWERED_MESSAGE, 409);
    // "None needed" still holds its own share, so it leaves the others' alone.
    if (input.answer !== "none-needed") await freezeOtherVoidShares(tx, notes, note);
    const queuedOperationId = input.answer === "fresh-note" ? await queueNewNote(tx, paymentId, note, input.actingMemberId) : null;
    if (made) await recordHandMadeNote(tx, paymentId, note, made);
    await trimUnlessResolvedJustNow(tx, paymentId, note, now);
    const booking = await tx.booking.findUniqueOrThrow({ where: { id: bookingId }, select: { memberId: true } });
    await createAuditLog(
      {
        action: "booking-payment.card-refund.void-answered",
        memberId: input.actingMemberId,
        actorMemberId: input.actingMemberId,
        subjectMemberId: bookingOwner(booking).memberId,
        targetId: bookingId,
        entityType: "XeroObjectLink",
        entityId: input.linkId,
        category: "payment",
        severity: "important",
        outcome: "success",
        summary: `${voidedNoteSentence(note.link, bookingId)}; ${AUDIT_ANSWER[input.answer]}`,
        details: input.answer === "none-needed" ? input.reason : null,
        metadata: {
          paymentId,
          answer: input.answer,
          amountCents,
          noteAmountCents: note.amountCents,
          voidedCreditNoteId: note.link.xeroObjectId,
          voidedCreditNoteNumber: note.link.xeroObjectNumber,
          ...(note.paidAnotherWayTaskId ? { paidAnotherWayTaskId: note.paidAnotherWayTaskId } : {}),
          ...(queuedOperationId ? { queuedOperationId } : {}),
          ...(made ? { creditNoteId: made.creditNoteId, creditNoteNumber: made.creditNoteNumber } : {}),
        },
      },
      tx,
    );
    return { answer: input.answer, paymentId, bookingId, amountCents, creditNoteNumber: made?.creditNoteNumber ?? null };
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);
  if (made) {
    await reconcileHandMadeNoteAfterRecording(made, { alertKey: "card-refund-void-hand-made-note", recordedFor: "a card refund whose credit note was voided or retired" });
  }
  return answered;
}
