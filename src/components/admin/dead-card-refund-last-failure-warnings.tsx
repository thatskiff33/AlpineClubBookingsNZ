"use client";

import { useClubFormat } from "@/components/club-format-provider";
import type { DeadCardRefundPanelRow } from "@/components/admin/dead-card-refunds-panel";
import { formatCents } from "@/lib/utils";

/** The warning a refund whose last failure may have reached Stripe carries, on its row and in its dialog. */
export const STRIPE_MAY_HAVE_REFUNDED_WARNING =
  "Stripe may have refunded: check the Stripe dashboard first.";

/**
 * What a card refund's last failure warns of, on its row and in its dialog: that Stripe may have refunded after all, and
 * (#5535) which Stripe refunds the app stopped it on. Without those an officer can take another refund for the one
 * meant, and pay by bank a member who already has the money. And (`INV-PAY-190`) how much of it another card refund's
 * Stripe refund may have paid already, where nothing in the app can settle that.
 */
export function LastFailureWarnings({ row, className }: { row: DeadCardRefundPanelRow | null; className: string }) {
  const format = useClubFormat();
  const toCheck = row?.refundsToCheck ?? [];
  const mayBePaidCents = row?.refundsMayHavePaidCents ?? 0;
  const warning = `${className} font-medium break-words text-warning-11`;
  return (
    <>
      {row?.stripeMayHaveRefunded ? <p className={warning}>{STRIPE_MAY_HAVE_REFUNDED_WARNING}</p> : null}
      {toCheck.length > 0 ? (
        <p className={warning}>
          The app sent nothing. Check {toCheck.length === 1 ? "this Stripe refund" : "these Stripe refunds"} before
          paying the member: {toCheck.join(", ")}
        </p>
      ) : null}
      {row && mayBePaidCents > 0 ? (
        <p className={warning}>
          A Stripe refund matched to another card refund came to more than that one, and may already have paid{" "}
          {formatCents(mayBePaidCents, format)} of this.{" "}
          {row.tryCardAgainRefusal === null && toCheck.length === 0 ? "Use Try the card again if you can: the app checks that refund first. " : null}
          {mayBePaidCents < row.owedCents && !row.wholeAmountOnly
            ? `If it did, pay the member only the other ${formatCents(row.owedCents - mayBePaidCents, format)}, and choose that the club keeps the rest.`
            : "If it did, do not pay the member again: tell whoever looks after the site."}
        </p>
      ) : null}
    </>
  );
}
