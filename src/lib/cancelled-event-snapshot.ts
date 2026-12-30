/**
 * `INV-SSOT`: what a stored CANCELLED event says of the money, for the nightly census, the back-post and the read of a payment's card
 * refund debts (`card-refund-debts-read.ts`). It is on its own so that a money sender does not load the census to read one figure.
 */
import { z } from "zod";

/**
 * What is read of the paid path's CANCELLED snapshot (`writePaidCancellationEvent`),
 * by the census and the back-post alike; anything else is ignored.
 */
const CANCELLATION_SNAPSHOT = z.object({
  refundMethod: z.string().nullable().optional(),
  settledAmountCents: z.number().int().nullable().optional(),
  // The paid-but-not-refunded figure every paid-path snapshot froze (`INV-PAY-106`).
  retainedAmountCents: z.number().int().nullable().optional(),
  // #4147: what was paid, and why the system cancelled (`cancelledBecause`, #4125's capacity race).
  paidAmountCents: z.number().int().nullable().optional(),
  cancelledBecause: z.string().nullable().optional(),
  // #3611's frozen ledger figures; absent on a snapshot written before it.
  ledger: z
    .object({
      keptCents: z.number().int(),
      policyKeptCents: z.number().int().optional(),
      appliedCreditCents: z.number().int().optional(),
      creditRestoredCents: z.number().int().optional(),
    })
    .nullable()
    .optional(),
});

type CancelledEventSnapshot = {
  refundMethod: string | null;
  settledAmountCents: number | null;
  retainedAmountCents: number | null;
  paidAmountCents: number | null;
  cancelledBecause: string | null;
  keptCents: number | null;
  policyKeptCents: number | null;
  appliedCreditCents: number | null;
  creditRestoredCents: number | null;
};

/** The one parser of that snapshot; null where it is not one. */
export function parseCancelledEventSnapshot(snapshot: unknown): CancelledEventSnapshot | null {
  if (snapshot === undefined || snapshot === null) return null;
  const parsed = CANCELLATION_SNAPSHOT.safeParse(snapshot);
  if (!parsed.success) return null;
  return {
    refundMethod: parsed.data.refundMethod ?? null,
    settledAmountCents: parsed.data.settledAmountCents ?? null,
    retainedAmountCents: parsed.data.retainedAmountCents ?? null,
    paidAmountCents: parsed.data.paidAmountCents ?? null,
    cancelledBecause: parsed.data.cancelledBecause ?? null,
    keptCents: parsed.data.ledger?.keptCents ?? null,
    policyKeptCents: parsed.data.ledger?.policyKeptCents ?? null,
    appliedCreditCents: parsed.data.ledger?.appliedCreditCents ?? null,
    creditRestoredCents: parsed.data.ledger?.creditRestoredCents ?? null,
  };
}
