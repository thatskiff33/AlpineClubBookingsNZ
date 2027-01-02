import type { Prisma } from "@prisma/client";
import type { ClubFormat } from "@/lib/club-format";
import { formatCents } from "@/lib/utils";
import { loadFreeCreditLots } from "@/lib/xero-applied-credit-lots";
import { fundingLotWhere } from "@/lib/xero-applied-credit-slice-lookup";
import type { XeroCreditNoteReading } from "@/lib/xero-credit-note-correction";

/** One note whose credit in the app is more than the note stood for when Xero was read. */
export interface UnbackedNoteCredit {
  reading: XeroCreditNoteReading;
  /** The note's credit the member can still spend that Xero has nothing behind. */
  cents: number;
  /** What the app's credit from the note came to when it was granted. */
  fundedCents: number;
}

/**
 * #5551: after a cancel gives credit back, how much of each note's credit has
 * nothing behind it in Xero. A voided note stands for nothing; an edited one for
 * its new total. What was merely USED of a note is not counted: its total is
 * unchanged, and the outside-spend mirror takes that credit back itself
 * (`xero-credit-note-mirror.ts`).
 *
 * Read in the cancel's transaction after its restore rows, under the member's
 * credit-ledger key. It only reads, so it never stops the cancel. A note with no
 * exact total says nothing.
 */
export async function unbackedCreditAfterCancel(
  tx: Prisma.TransactionClient, memberId: string, readings: readonly XeroCreditNoteReading[],
): Promise<UnbackedNoteCredit[]> {
  const unbacked: UnbackedNoteCredit[] = [];
  for (const reading of readings) {
    const funded = await tx.memberCredit.aggregate({ where: fundingLotWhere(reading.noteId), _sum: { amountCents: true } });
    const fundedCents = funded._sum.amountCents ?? 0;
    const missingCents = fundedCents - (reading.voided ? 0 : reading.totalCents ?? fundedCents);
    if (missingCents <= 0) continue;
    const free = (await loadFreeCreditLots(tx, [memberId])).get(memberId)?.lots ?? [];
    const freeCents = free.reduce((sum, lot) => sum + (lot.xeroCreditNoteId === reading.noteId ? lot.remainingCents : 0), 0);
    const cents = Math.min(missingCents, freeCents);
    if (cents > 0) unbacked.push({ reading, cents, fundedCents });
  }
  return unbacked;
}

/** What the officer is told of each such note: what Xero showed when it was read, the dollars, and what to do. */
export function unbackedCreditWarning(unbacked: readonly UnbackedNoteCredit[], format: ClubFormat): string | null {
  if (unbacked.length === 0) return null;
  const notes = unbacked.map(({ reading, cents, fundedCents }) => {
    const note = reading.number ? `credit note ${reading.number}` : "a credit note";
    const amount = formatCents(cents, format);
    return reading.voided
      ? `When Xero was checked, ${note} was voided, so ${amount} of this member's credit has nothing behind it in Xero. If the member should not keep it, request a deduction of all ${amount} still left on that note, not only what was just given back.`
      : `When Xero was checked, ${note} was for only ${formatCents(reading.totalCents ?? 0, format)}, so ${amount} of this member's credit has nothing behind it in Xero. Ask for the note to be put back to ${formatCents(fundedCents, format)} in Xero. If the member should not keep the ${amount}, then request a deduction of it.`;
  });
  return [...notes, "Ask the treasurer before the member spends it. The Refunds & Credits guide has the steps."].join(" ");
}
