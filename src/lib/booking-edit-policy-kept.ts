import { z } from "zod";
import type { Prisma } from "@prisma/client";

/**
 * WHAT THE CANCELLATION POLICY KEPT OF A BOOKING'S PRICE CUTS (#5466). A paid
 * booking's price is cut by $50 at a 50% tier: $25 goes back and the club keeps
 * $25. Every edit door records that share in its history row,
 * `BookingModification.newData.policyRetainedAmountCents`
 * (`applyPaymentAdjustments`), and this is the one reader of it (`INV-SSOT`).
 *
 * The figure is money the club had received and is entitled to keep: the
 * settlement sizes it on the cash still refundable, after any unpaid extra has
 * taken its part of the cut, and adds the share kept of applied credit
 * (#3809). A history row is written once and never edited.
 */
const EDIT_HISTORY = z.object({ policyRetainedAmountCents: z.number().int().nonnegative() });

/** What one edit's history row records as kept; 0 where it records none (no cut, or not a price edit). */
export function recordedPolicyKeptCents(newData: unknown): number {
  const parsed = EDIT_HISTORY.safeParse(newData);
  return parsed.success ? parsed.data.policyRetainedAmountCents : 0;
}

/** What the policy kept across all of a booking's edits, on the caller's client. */
export async function bookingEditPolicyKeptCents(bookingId: string, db: Pick<Prisma.TransactionClient, "bookingModification">): Promise<number> {
  const edits = await db.bookingModification.findMany({ where: { bookingId }, select: { newData: true } });
  return edits.reduce((sum, edit) => sum + recordedPolicyKeptCents(edit.newData), 0);
}
