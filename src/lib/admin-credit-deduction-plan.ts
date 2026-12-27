/** Pure reservation plan for an officer deduction (#5241). Loader order is retained. */
import { MemberCreditValidationError } from "@/lib/policies/member-credit";

export interface DeductionLot {
  memberCreditId: string;
  xeroCreditNoteId: string;
  remainingCents: number;
  totalCents: number;
  hasSlices: boolean;
  writtenDownCents: number;
  /** Another positive credit row is funded by the same Xero note, free or not. */
  sharesNote: boolean;
}

/** One per Xero note: its reference and idempotency keys name the request and the note alone. */
export interface DeductionLine {
  slices: { creditLotId: string; cents: number }[];
  /** The first lot the line draws on. */
  memberCreditId: string;
  xeroCreditNoteId: string;
  amountCents: number;
  mode: "VOID" | "INVOICE";
}

/** A backed lot's free credit (#5204): deducted by a row stamped with its document, never by a Xero call. */
export interface CashDeductionLot {
  memberCreditId: string;
  xeroCashCreditId: string;
  remainingCents: number;
}

/** One document's deducted cents; the deduction row carries the document. */
export interface CashDeductionLine {
  xeroCashCreditId: string;
  amountCents: number;
}

/** The member's backed credit: what the backed lots hold free, and what is still on its way back to them. */
export interface CashBackedCredit {
  lots: readonly CashDeductionLot[];
  returningCents: number;
}

export const CASH_CREDIT_RETURNING_DEDUCTION_MESSAGE =
  "Part of this deduction is credit still being returned to its Xero overpayment or prepayment after a cancellation. Deduct it once the return has finished.";

export const MIXED_NOTED_AND_CASH_DEDUCTION_MESSAGE =
  "This deduction would take both credit raised as a Xero credit note and credit backed by a Xero overpayment or prepayment. Deduct the credit-note credit first, then the rest as a separate deduction.";

export const NAMED_CREDIT_SHORT_MESSAGE =
  "The member does not hold enough unspent credit converted from the overpayment or prepayment this deduction names, and it takes no other credit.";

/**
 * ALP-1205 (`INV-PAY-187`): a deduction that names its document takes free
 * credit converted from that document and nothing else, whatever other credit
 * the member holds. It is refused, never topped up, when that is too little:
 * cents from elsewhere would leave the duplicate standing. The approval's own
 * cap (`xero-cash-credit-named-deduction.ts`) refuses it first, naming the
 * figure; this is the rule itself.
 */
export function planNamedCreditDeduction(cents: number, xeroCashCreditId: string, lots: readonly CashDeductionLot[]): CashDeductionLine {
  if (!Number.isSafeInteger(cents) || cents <= 0) {
    throw new MemberCreditValidationError("A deduction must be a positive whole number of cents.");
  }
  const freeCents = lots.reduce((sum, lot) => sum + (lot.xeroCashCreditId === xeroCashCreditId ? lot.remainingCents : 0), 0);
  if (cents > freeCents) throw new MemberCreditValidationError(NAMED_CREDIT_SHORT_MESSAGE);
  return { xeroCashCreditId, amountCents: cents };
}

/**
 * Net balance, rather than positive noteless lots, proves unbacked availability:
 * those lots still include credit promised to bookings. (Earlier noteless
 * deductions are written off them, `admin-credit-noteless-deductions.ts`.)
 * Credit is taken noteless first, then from credit notes (corrected in Xero),
 * then from overpayment- or prepayment-backed lots, oldest first (#5204, owner
 * decision 3 of 17 Nov 2026). A backed deduction sends nothing to Xero; the
 * finance queue shows the document as out of step with the app until finance
 * resolves it. One request never mixes a credit-note correction with backed
 * cents: cancelling the correction restores the request's cents as unbacked
 * credit, which would turn overpayment money into a second credit note.
 */
export function planAdminCreditDeduction(
  cents: number,
  balanceCents: number,
  cash: CashBackedCredit,
  lots: readonly DeductionLot[],
): { notelessCents: number; lines: DeductionLine[]; cashLines: CashDeductionLine[] } {
  if (!Number.isSafeInteger(cents) || cents <= 0) {
    throw new MemberCreditValidationError("A deduction must be a positive whole number of cents.");
  }
  if (cents > balanceCents) {
    throw new MemberCreditValidationError("This deduction exceeds the member's available credit balance.");
  }
  const notedCents = lots.reduce((sum, lot) => sum + lot.remainingCents, 0);
  const cashBackedCents = cash.lots.reduce((sum, lot) => sum + lot.remainingCents, 0) + cash.returningCents;
  const notelessCents = Math.min(cents, Math.max(0, balanceCents - notedCents - cashBackedCents));
  let remaining = cents - notelessCents;
  const lines: DeductionLine[] = [];
  for (const lot of lots) {
    const amountCents = Math.min(remaining, lot.remainingCents);
    if (amountCents <= 0) continue;
    remaining -= amountCents;
    const sameNote = lines.find((line) => line.xeroCreditNoteId === lot.xeroCreditNoteId);
    const slice = { creditLotId: lot.memberCreditId, cents: amountCents };
    if (sameNote) {
      sameNote.slices.push(slice);
      sameNote.amountCents += amountCents;
      sameNote.mode = "INVOICE";
      continue;
    }
    // Voiding takes the whole note, so only a lot that is the whole note may plan it.
    const wholeNote = !lot.sharesNote && !lot.hasSlices && lot.writtenDownCents === 0 && amountCents === lot.totalCents;
    lines.push({
      slices: [slice],
      memberCreditId: lot.memberCreditId,
      xeroCreditNoteId: lot.xeroCreditNoteId,
      amountCents,
      mode: wholeNote ? "VOID" : "INVOICE",
    });
  }
  const cashLines: CashDeductionLine[] = [];
  for (const lot of cash.lots) {
    const amountCents = Math.min(remaining, lot.remainingCents);
    if (amountCents <= 0) continue;
    remaining -= amountCents;
    const sameDocument = cashLines.find((line) => line.xeroCashCreditId === lot.xeroCashCreditId);
    if (sameDocument) sameDocument.amountCents += amountCents;
    else cashLines.push({ xeroCashCreditId: lot.xeroCashCreditId, amountCents });
  }
  if (remaining > 0) throw new MemberCreditValidationError(CASH_CREDIT_RETURNING_DEDUCTION_MESSAGE);
  if (lines.length > 0 && cashLines.length > 0) throw new MemberCreditValidationError(MIXED_NOTED_AND_CASH_DEDUCTION_MESSAGE);
  return { notelessCents, lines, cashLines };
}
