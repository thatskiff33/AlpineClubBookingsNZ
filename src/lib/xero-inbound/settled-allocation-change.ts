/**
 * Leaf, pure: what officers are told when Xero changes a credit note's allocation
 * to a cancelled booking whose applied credit is already settled (#3792,
 * ALP-1294). The inbound repair (`credit-note-repairs.ts`) reads the totals under
 * the member's lock, and records and sends what this says.
 */
import type { ClubFormat } from "@/lib/club-format";
import { formatCents } from "@/lib/utils";

/**
 * ALP-1294 (`INV-PAY-194`): what officers are told of a settled booking's note
 * allocations, from their total before this sync recorded Xero's and after. A
 * drop is told whole; a rise only above what the cancel kept, which the treasurer
 * may allocate; no change, and so a replay, is not told. `keptCents` is the kept
 * credit that credit notes may hold: less than the cancel kept where an
 * overpayment holds some of it (ALP-1408).
 */
export function settledAllocationChange({ beforeCents, allocatedCents, keptCents }: { beforeCents: number; allocatedCents: number; keptCents: number }) {
  if (allocatedCents <= beforeCents) {
    // The part of a cut that reaches below what the cancel kept: the rest had been given back.
    return { changeCents: allocatedCents - beforeCents, keptCutCents: Math.max(0, Math.min(beforeCents, keptCents) - allocatedCents), aboveKeptCents: null };
  }
  return { changeCents: Math.max(0, allocatedCents - Math.max(keptCents, beforeCents)), keptCutCents: 0, aboveKeptCents: keptCents > beforeCents ? keptCents : null };
}

/** A change in Xero that a settled booking's ledger did not take. */
export interface RefusedAllocationChange {
  bookingId: string;
  memberId: string;
  invoiceId: string;
  direction: "reduced" | "increased";
  refusedCents: number;
  /** The booking's applied credit, which no change in Xero moves once it is cancelled. */
  appliedCents: number;
  restoredCents: number;
  /** Of a cut: the cents taken from what the cancel kept. */
  keptCutCents: number;
  /** Of a rise that passed the kept credit that credit notes may hold: that amount, which `refusedCents` is above. */
  aboveKeptCents: number | null;
}

/** What officers are told of it, and why the member's balance was left alone. */
export function refusedAllocationChangeMessage(creditNoteId: string, refused: RefusedAllocationChange, format: ClubFormat): string {
  const { direction, refusedCents, appliedCents, restoredCents, keptCutCents, aboveKeptCents } = refused;
  const above = aboveKeptCents === null ? "" : ` above the ${formatCents(aboveKeptCents, format)} of kept credit that credit notes may hold`;
  const usedNoCredit = appliedCents === 0 && restoredCents === 0;
  const settled = usedNoCredit
    ? "had used no account credit"
    : restoredCents === 0
      ? "the cancellation gave none of its applied credit back to the member"
      : keptCutCents > 0
        ? `the credit restored to the member was ${formatCents(restoredCents, format)}`
        : `its applied credit (${formatCents(restoredCents, format)}) was already restored to the member`;
  const why = direction === "increased"
    ? "debiting it would charge the member for a cancelled booking"
    : usedNoCredit
      ? "crediting it would give the member credit the booking never used"
      : restoredCents === 0 || keptCutCents === refusedCents
        ? "crediting it would give the member credit the cancellation did not give back"
        : "crediting it would pay the member twice";
  const beyond = keptCutCents > 0 ? ` ${formatCents(keptCutCents, format)} of this is beyond what was restored (the cancellation fee); grant it by hand if the waiver was intended.` : "";
  return `Credit note ${creditNoteId}'s allocation to invoice ${refused.invoiceId} was ${direction} in Xero by ${formatCents(refusedCents, format)}${above}, but booking ${refused.bookingId} is cancelled and ${settled}. The member's balance was left as it is: ${why}.${beyond} Check the credit note and the member's balance in Xero; adjust by hand only if they disagree.`;
}
