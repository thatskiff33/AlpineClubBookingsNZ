/**
 * `INV-PAY-017` (#3535): how much a note must clear to close an unpaid
 * booking's Xero invoicing — the ONE home of that sizing. The internet-banking
 * hold-expiry release, the never-captured cancel path, the repair tool's
 * cancelled-open-invoice arm and the hold-clearing audit all read it here, so
 * none of them can size the same invoice differently.
 *
 * The booking is invoiced at its FULL price (the primary invoice, plus a
 * supplementary invoice for any upward edit and its change fee), never at the
 * credit-reduced amount the member was asked to pay. What is still open is that
 * total less only the applied credit already allocated to the invoice in Xero:
 * as a credit note (the `MemberCreditNoteAllocation` slices), and (#5204,
 * owner option A, 17 Nov 2026) as an overpayment or prepayment allocation, its
 * own covered amount (the `heldCents` of the `MemberCreditCashAllocation`
 * slices). Cents on their way back to the overpayment (`returningCents`) are
 * NOT coverage: the return removes them from the invoice, which the clearing
 * note must then close, and the note waits for that return
 * (`xero-modification-credit-notes.ts`). Credit applied locally never reduced
 * a Xero balance, so it is not subtracted. Floored at zero.
 *
 * Pure: the caller reads the figures under whatever locks it holds, through
 * {@link loadInvoiceClearingCoverage}, the one loader (`INV-SSOT`).
 */
import type { Prisma } from "@prisma/client";

export function unpaidInvoiceClearingAmountCents(input: {
  finalPriceCents: number;
  changeFeeCents: number;
  /** Sum of the booking's `MemberCreditNoteAllocation.amountCents` (positive). */
  xeroAllocatedAppliedCreditCents: number;
  /** #5204: sum of the booking's `MemberCreditCashAllocation.heldCents`. Required, so no caller can leave it out. */
  xeroAllocatedCashCreditCents: number;
}): number {
  return Math.max(
    0,
    input.finalPriceCents +
      input.changeFeeCents -
      Math.max(0, input.xeroAllocatedAppliedCreditCents) -
      Math.max(0, input.xeroAllocatedCashCreditCents),
  );
}

/** The two allocated figures {@link unpaidInvoiceClearingAmountCents} subtracts, for one booking. */
export interface InvoiceClearingCoverage {
  xeroAllocatedAppliedCreditCents: number;
  xeroAllocatedCashCreditCents: number;
}

type CoverageReader = Pick<Prisma.TransactionClient, "memberCreditNoteAllocation" | "memberCreditCashAllocation">;

/**
 * THE loader of a booking's clearing coverage (#5204, `INV-SSOT`): the cancel,
 * the hold-expiry release, the under-clear audit and the repair tool read both
 * figures here, never with their own aggregates. Two grouped reads whatever the
 * number of bookings; a booking with no slice maps to zeroes.
 */
export async function loadInvoiceClearingCoverage(
  db: CoverageReader,
  bookingIds: readonly string[],
): Promise<Map<string, InvoiceClearingCoverage>> {
  const coverage = new Map<string, InvoiceClearingCoverage>(
    bookingIds.map((id) => [id, { xeroAllocatedAppliedCreditCents: 0, xeroAllocatedCashCreditCents: 0 }]),
  );
  if (bookingIds.length === 0) return coverage;
  const [notes, cash] = await Promise.all([
    db.memberCreditNoteAllocation.groupBy({
      by: ["appliedToBookingId"],
      where: { appliedToBookingId: { in: [...bookingIds] } },
      _sum: { amountCents: true },
    }),
    db.memberCreditCashAllocation.groupBy({
      by: ["appliedToBookingId"],
      where: { appliedToBookingId: { in: [...bookingIds] } },
      _sum: { heldCents: true },
    }),
  ]);
  for (const row of notes) {
    const entry = coverage.get(row.appliedToBookingId);
    if (entry) entry.xeroAllocatedAppliedCreditCents = Math.max(0, row._sum.amountCents ?? 0);
  }
  for (const row of cash) {
    const entry = coverage.get(row.appliedToBookingId);
    if (entry) entry.xeroAllocatedCashCreditCents = Math.max(0, row._sum.heldCents ?? 0);
  }
  return coverage;
}

/**
 * {@link loadInvoiceClearingCoverage} for one booking, as the cancel and the
 * hold-expiry release read it under their locks: the same two sums, over the
 * same rows, without the grouping.
 */
export async function loadBookingClearingCoverage(
  db: Pick<Prisma.TransactionClient, "memberCreditNoteAllocation" | "memberCreditCashAllocation">,
  bookingId: string,
): Promise<InvoiceClearingCoverage> {
  const [notes, cash] = await Promise.all([
    db.memberCreditNoteAllocation.aggregate({ where: { appliedToBookingId: bookingId }, _sum: { amountCents: true } }),
    db.memberCreditCashAllocation.aggregate({ where: { appliedToBookingId: bookingId }, _sum: { heldCents: true } }),
  ]);
  return {
    xeroAllocatedAppliedCreditCents: Math.max(0, notes._sum.amountCents ?? 0),
    xeroAllocatedCashCreditCents: Math.max(0, cash._sum.heldCents ?? 0),
  };
}
