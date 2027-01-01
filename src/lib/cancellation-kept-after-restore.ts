import logger from "@/lib/logger";
import { cancellationKeptCents, type PaidCancellationMoney } from "@/lib/paid-cancellation-money";

/** What the ledger records as kept once the restore has run, with the two warnings that say when it differs from the policy's figure. */
export function keptAfterCreditRestore(
  { bookingId, money, appliedCreditCents, creditRestoredCents }: {
    bookingId: string; money: PaidCancellationMoney; appliedCreditCents: number; creditRestoredCents: number;
  },
): number {
  // The restore caps itself at the applied rows, which the helper predicted;
  // were they ever to differ, the ledger records what was actually restored.
  let ledgerKeptCents = money.ledgerKeptCents;
  if (creditRestoredCents !== money.creditRestoredCents) {
    logger.warn(
      { bookingId, predicted: money.creditRestoredCents, restored: creditRestoredCents },
      "Booking ledger: a cancellation restored a different amount of credit than predicted; the kept figure follows the restore (#3611)",
    );
    ledgerKeptCents = cancellationKeptCents({
      retainedAmountCents: money.retainedAmountCents,
      appliedCreditCents,
      creditRestoredCents,
    });
  }
  // Review D1: money the policy never tiered (paid above price, applied rows the
  // mirror does not count) lands in the ledger's figure too. Said out loud, and
  // frozen in the claim's CANCELLED event, so it is never mistaken for a
  // cancellation fee.
  if (ledgerKeptCents !== money.policyKeptCents) {
    logger.warn(
      {
        bookingId,
        ledgerKeptCents,
        policyKeptCents: money.policyKeptCents,
        paidAboveRefundableCents: money.paidAboveRefundableCents,
        appliedCreditBeyondMirrorCents: money.appliedCreditBeyondMirrorCents,
        appliedCreditAboveRefundableCents: money.appliedCreditAboveRefundableCents,
      },
      "Booking ledger: a cancellation keeps money beyond what its policy keeps; the retained line says so (#3611)",
    );
  }
  return ledgerKeptCents;
}
