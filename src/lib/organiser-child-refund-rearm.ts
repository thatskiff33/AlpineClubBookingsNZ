/**
 * The allocation slice an organiser child refund debt carries, and the durable
 * marks on it.
 *
 * #4851 review (`INV-PAY-153`): the durable mark a Stuck States "Try the card
 * again" leaves on a given-up organiser child refund debt. The re-arm restarts
 * attempts at 0, so without it the executor could not tell, once the refund
 * goes through, that the owed money is now back. Beside the reopen's own mark
 * (`organiserChildRefundWasReopened`).
 */
import type { Prisma } from "@prisma/client";

/**
 * The allocation an organiser child refund debt carries: one slice naming a
 * transaction that cannot exist (see `reserveOrganiserChildRefund`), so a
 * worker older than #3653 fails the row rather than closing it. The executor
 * reads one thing from it - `reopenedAfterRefundId`, written when a debt whose
 * recorded refund Stripe later failed is reopened
 * (`recordOrganiserChildRefundStatus`, cron or webhook). The reopen restarts
 * the retry budget at 0 attempts; this marker survives every claim and re-arm,
 * and a debt carrying it is raised dead, not reopened again (`INV-PAY-114`).
 */
export function organiserChildRefundAllocationPlan(
  key: string,
  amountCents: number,
  reopenedAfterRefundId?: string,
): Prisma.InputJsonValue {
  return [
    reopenedAfterRefundId
      ? { paymentTransactionId: key, amountCents, reopenedAfterRefundId }
      : { paymentTransactionId: key, amountCents },
  ];
}

/** Whether this organiser child refund debt was reopened after Stripe failed a refund it had recorded. */
export function organiserChildRefundWasReopened(allocationPlan: Prisma.JsonValue): boolean {
  return (
    Array.isArray(allocationPlan) &&
    allocationPlan.some(
      (slice) =>
        typeof slice === "object" &&
        slice !== null &&
        !Array.isArray(slice) &&
        typeof slice.reopenedAfterRefundId === "string",
    )
  );
}

/**
 * #4851 review: the plan a Stuck States "Try the card again" leaves on a
 * given-up debt. The re-arm restarts its attempts at 0, as the reopen does, so
 * the slice carries `rearmedAt` and the executor still says, once the money
 * goes back, that an earlier attempt failed (`organiserChildRefundWasRearmed`).
 * Every other field is kept, so the reopen marker survives a re-arm.
 */
export function organiserChildRefundRearmedPlan(allocationPlan: Prisma.JsonValue, at: Date): Prisma.InputJsonValue {
  return organiserChildRefundMarkedPlan(allocationPlan, { rearmedAt: at.toISOString() });
}

/**
 * The one way a durable mark is added to a per-joiner debt's allocation
 * slice: every existing field is kept, so a re-arm keeps the reopen's mark and
 * a reopen keeps the re-arm's (`INV-PAY-153`, ALP-889).
 */
export function organiserChildRefundMarkedPlan(
  allocationPlan: Prisma.JsonValue,
  mark: Record<string, string>,
): Prisma.InputJsonValue {
  if (!Array.isArray(allocationPlan)) throw new Error("organiserChildRefundMarkedPlan: a per-joiner debt always carries its allocation slice");
  return allocationPlan.map((slice) =>
    typeof slice === "object" && slice !== null && !Array.isArray(slice) ? { ...slice, ...mark } : slice,
  ) as Prisma.InputJsonValue;
}

/** Whether an officer re-armed this organiser child refund debt after its retries ran out. */
export function organiserChildRefundWasRearmed(allocationPlan: Prisma.JsonValue): boolean {
  return (
    Array.isArray(allocationPlan) &&
    allocationPlan.some(
      (slice) => typeof slice === "object" && slice !== null && !Array.isArray(slice) && typeof slice.rearmedAt === "string",
    )
  );
}
