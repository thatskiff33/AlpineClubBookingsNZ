/**
 * THE VOIDED BANK REFUND NOTES A PERSON ANSWERS on Stuck States (#4162, #4391, `INV-ADDPAY-042`): which ones, the refunds
 * each may be picked for, and the undo a pick asks for. What a voided note calls for is classified in
 * `bank-refund-void-scan.ts`; nothing here writes.
 */
import type { Prisma } from "@prisma/client";

import {
  classifyVoidedBankRefundNote,
  isCardMoneyVoidReason,
  isLineStillCovered,
  isRequestNote,
  lineCents,
  lineOwnLiveCoverageCents,
  readPaymentHandBacks,
  readVoidedBankRefundNoteLinkIds,
  undoableHandBacksOf,
  type BankRefundVoidUndo,
  type BankRefundVoidUnmatchedReason,
  type ClassifiedVoidedNote,
} from "@/lib/bank-refund-void-scan";
import { unwindableHandBackCents } from "@/lib/refund-allocation-unwind";
import { isStandingRetirement } from "@/lib/xero-missing-refund-note";

type Reader = Prisma.TransactionClient;

/** A live hand-back line a person may pick as the one a voided note recorded, with what the treasurer sees of it. */
interface PickableHandBackLine {
  lineId: string;
  taskId: string;
  amountCents: number;
  /** Its refund is exactly what is left of the note's amount to pick: the likeliest one. */
  matchesNote: boolean;
}

/** A live bank hand-back line its own live notes record in part: not offered, shown with its live share. */
interface PartlyCoveredHandBackLine {
  lineId: string;
  taskId: string;
  amountCents: number;
  /** What its own live notes in Xero still record of it: more than 0, less than `amountCents`. */
  coveredCents: number;
}

/** The payment's live bank hand-backs (never a card refund's record) whose own live notes record part of them. None for a request's note, which answers its refund whole (#4391). */
export async function readPartlyCoveredHandBackLines(db: Reader, note: Pick<ClassifiedVoidedNote, "link" | "paymentId">, bookingId: string): Promise<PartlyCoveredHandBackLine[]> {
  if (isRequestNote(note.link)) return [];
  const { paymentId } = note;
  const { undoableLines } = await readPaymentHandBacks(db, paymentId, bookingId);
  const out: PartlyCoveredHandBackLine[] = [];
  for (const line of undoableLines) {
    const amountCents = lineCents(line);
    const coveredCents = await lineOwnLiveCoverageCents(db, paymentId, line);
    if (coveredCents > 0 && coveredCents < amountCents) out.push({ lineId: line.id, taskId: line.anchorId, amountCents, coveredCents });
  }
  return out;
}

/**
 * The live bank hand-backs a person may pick for an unmatched note: of its
 * payment, or (#4391) of its refund request; never a card refund's record, never one live notes still record
 * even in part (money B), and none larger than what is left of the note's amount to pick
 * (`remainingCents`; any size when the amount cannot be read). Each says
 * whether its refund is exactly what is left.
 */
export async function readPickableHandBackLines(
  db: Reader,
  note: Pick<ClassifiedVoidedNote, "link" | "paymentId">,
  bookingId: string,
  remainingCents: number | null,
): Promise<PickableHandBackLine[]> {
  const out: PickableHandBackLine[] = [];
  const candidates = await undoableHandBacksOf(db, note, bookingId);
  // #4391: nor, for a request's note, one the payment's detail no longer holds, which no pick could take back: the row
  // then takes an answer. The payment's own notes keep #4162's list.
  const unwindableCents = isRequestNote(note.link) && candidates.length > 0 ? await unwindableHandBackCents(db, note.paymentId) : Infinity;
  for (const { line, refundRequestId } of candidates) {
    const amountCents = lineCents(line);
    if (amountCents > unwindableCents || (remainingCents !== null && amountCents > remainingCents)) continue;
    if (await isLineStillCovered(db, note.paymentId, line, refundRequestId)) continue;
    out.push({ lineId: line.id, taskId: line.anchorId, amountCents, matchesNote: amountCents === remainingCents });
  }
  return out;
}

/** Why a person's pick is refused, in the words the panel shows. */
export type PickRefusal = "not-unmatched" | "line-not-pickable" | "still-covered" | "too-large" | "detail-short";

/**
 * #4162 (owner decision 18 Oct 2026, comment 6247741127): the undo a person's
 * pick asks for, re-read under the caller's locks - the note still unmatched,
 * the line a live hand-back line of THIS payment that an undo may take back,
 * that no live note of its own still records even in part (money B), no larger than what is left of the
 * note's amount to pick (money A), and the payment's detail still holding its
 * refund. The undo takes back the picked line's refund.
 */
export async function resolvePickedUndo(
  db: Reader,
  note: ClassifiedVoidedNote,
  lineId: string,
): Promise<{ undo: BankRefundVoidUndo; remainingCents: number | null } | { refusal: PickRefusal }> {
  const c = note.classification;
  if (c.kind !== "unmatched" || isCardMoneyVoidReason(c.reason) || !note.bookingId) {
    return { refusal: "not-unmatched" };
  }
  const picked = (await undoableHandBacksOf(db, note, note.bookingId)).find((candidate) => candidate.line.id === lineId);
  if (!picked) return { refusal: "line-not-pickable" };
  const { line, refundRequestId } = picked;
  const amountCents = lineCents(line);
  if (await isLineStillCovered(db, note.paymentId, line, refundRequestId)) return { refusal: "still-covered" };
  if (c.remainingCents !== null && amountCents > c.remainingCents) return { refusal: "too-large" };
  if ((await unwindableHandBackCents(db, note.paymentId)) < amountCents) return { refusal: "detail-short" };
  return { undo: { amountCents, taskId: line.anchorId, line, refundRequestId }, remainingCents: c.remainingCents };
}

/** A void deferred this long is listed for a person, so a stuck create never hides it (review, money 4). */
export const BANK_REFUND_VOID_DEFERRAL_ALERT_DAYS = 7;

/** One voided note a person answers on Stuck States. */
export interface BankRefundVoidForAPerson {
  linkId: string;
  /** The link's role: which notes may be acted on is asked of it (`mayWriteBankRefundVoid`). */
  role: string;
  paymentId: string;
  bookingId: string;
  creditNoteNumber: string | null;
  creditNoteId: string;
  /** The voided note's recorded amount, or null when it cannot be read. */
  amountCents: number | null;
  /** What is left of it to pick (money A): null when the amount cannot be read, or the note is deferred. */
  remainingCents: number | null;
  /** When the app found the note voided (the link's last write), as an ISO instant - not Xero's own void time. */
  foundVoidedAt: string;
  /** #5233: an operator retired the note because Xero does not hold it (`INV-PAY-172`); Xero never voided it. */
  retiredNotFoundInXero: boolean;
  /** Why it is here: unmatched (a person picks), deferred too long (shown, nothing to pick yet), or retired with its refund asked about on Money to settle (shown for its Undo alone, #4391). */
  reason: BankRefundVoidUnmatchedReason | "deferred" | "asked";
  /** For an unmatched note, the payment's live bank refunds it may have recorded. Empty otherwise. */
  pickableLines: PickableHandBackLine[];
  /** For an unmatched note, the bank refunds not offered because their own live notes still record part of them. */
  partlyCoveredLines: PartlyCoveredHandBackLine[];
}

/**
 * Every voided bank-transfer refund note a person must look at, oldest first:
 * the `unmatched` ones (with the refunds a person may pick), and those
 * deferred for more than `BANK_REFUND_VOID_DEFERRAL_ALERT_DAYS`. Read with the
 * pooled client, as advice: a pick re-classifies under the writer's locks.
 */
export async function listBankRefundVoidsForAPerson(db: Reader, now: Date = new Date()): Promise<BankRefundVoidForAPerson[]> {
  const items: BankRefundVoidForAPerson[] = [];
  const deferredBefore = now.getTime() - BANK_REFUND_VOID_DEFERRAL_ALERT_DAYS * 24 * 60 * 60 * 1000;
  for (const linkId of await readVoidedBankRefundNoteLinkIds(db)) {
    const note = await classifyVoidedBankRefundNote(db, linkId);
    if (!note?.bookingId) continue;
    const c = note.classification;
    const unmatched = c.kind === "unmatched";
    // #4391: a retired note keeps its row while its refund is asked about elsewhere, for the Undo retirement only it offers.
    const listedForUndo = c.kind === "asked" && isStandingRetirement(note.link);
    if (!unmatched && !listedForUndo && !(c.kind === "deferred" && note.link.updatedAt.getTime() < deferredBefore)) continue;
    items.push({
      linkId,
      role: note.link.role,
      paymentId: note.paymentId,
      bookingId: note.bookingId,
      creditNoteNumber: note.link.xeroObjectNumber ?? null,
      creditNoteId: note.link.xeroObjectId,
      amountCents: c.kind === "unmatched" || c.kind === "asked" ? c.amountCents : null,
      remainingCents: c.kind === "unmatched" ? c.remainingCents : null,
      foundVoidedAt: note.link.updatedAt.toISOString(),
      retiredNotFoundInXero: isStandingRetirement(note.link),
      reason: c.kind === "unmatched" ? c.reason : c.kind === "asked" ? "asked" : "deferred",
      pickableLines:
        c.kind === "unmatched" && !isCardMoneyVoidReason(c.reason)
          ? await readPickableHandBackLines(db, note, note.bookingId, c.remainingCents)
          : [],
      partlyCoveredLines:
        c.kind === "unmatched" && !isCardMoneyVoidReason(c.reason) ? await readPartlyCoveredHandBackLines(db, note, note.bookingId) : [],
    });
  }
  return items;
}
