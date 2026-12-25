/**
 * What a group settlement's existing card payment says about settling it again
 * (`INV-PAY-181`, #3635, ALP-1108). Split from `group-settlement.ts`, whose
 * card and bank-transfer paths both ask it: the Stripe read before any lock,
 * and the re-check each bank-transfer write makes under `lock(1)`.
 */
import { PaymentStatus } from "@prisma/client";
import { GroupBookingError } from "@/lib/group-booking";
import { organiserHasPaidSettlement } from "@/lib/group-organiser-paid";
import logger from "@/lib/logger";
import {
  PAYMENT_PROCESSING_CODE,
  PAYMENT_PROCESSING_MESSAGE,
} from "@/lib/payment-recovery-contract";
import { getPaymentIntent } from "@/lib/stripe";
import { isStripeResourceAbsentHere } from "@/lib/stripe-errors";

type SettlementIntent = Awaited<ReturnType<typeof getPaymentIntent>>;

/**
 * #1883: a refunded Stripe intent reports `succeeded` forever, so the intent of
 * a settlement with refund history is never read, reused or reconciled.
 */
export function settlementHasRefundHistory(
  settlement: { status: PaymentStatus } | null | undefined
): boolean {
  return (
    settlement?.status === PaymentStatus.REFUNDED ||
    settlement?.status === PaymentStatus.PARTIALLY_REFUNDED
  );
}

/**
 * #3635: a settlement intent Stripe is still `processing` (a bank debit, say)
 * is never superseded, whatever the total or currency now is - its cancel
 * fails, and the fresh intent or invoice raised beside it would bill the group
 * twice. Nor is it handed back: it cannot be confirmed a second time. The
 * organiser is told to wait, with the body both single-booking card doors send.
 */
function refuseProcessingSettlementIntent(intent: { status: string }): void {
  if (intent.status === "processing") {
    throw new GroupBookingError(PAYMENT_PROCESSING_MESSAGE, 409, {
      code: PAYMENT_PROCESSING_CODE,
    });
  }
}

/**
 * The same rule read from Stripe, for a capture handed back in full before the
 * settlement was marked: refunded by staff in Stripe after the webhook's own
 * refund failed, or by a webhook that stopped between its refund and the mark.
 * One refunded in part still counts as a capture: the club holds the rest, and
 * the full bill is never invoiced on top of it.
 */
function captureFullyRefunded(intent: SettlementIntent): boolean {
  const charge = intent.latest_charge;
  return charge !== null && typeof charge === "object" && charge.refunded;
}

/**
 * The settlement's existing card intent as Stripe has it now, read outside any
 * transaction, refusing one still processing. `null` when there is none to ask
 * about: no intent, or refund history, recorded here (`settlementHasRefundHistory`)
 * or only in Stripe (`captureFullyRefunded`). The charge is asked for only once
 * a payment succeeded, so a restricted key that cannot read charges still
 * settles every group whose payment has not.
 */
export async function readSettlementCardIntent(
  settlement: { status: PaymentStatus; stripePaymentIntentId: string | null } | null | undefined
): Promise<SettlementIntent | null> {
  if (!settlement?.stripePaymentIntentId || settlementHasRefundHistory(settlement)) return null;
  const intent = await getPaymentIntent(settlement.stripePaymentIntentId);
  refuseProcessingSettlementIntent(intent);
  if (intent.status !== "succeeded") return intent;
  const captured = await getPaymentIntent(intent.id, { expand: ["latest_charge"] });
  return captureFullyRefunded(captured) ? null : captured;
}

/**
 * {@link readSettlementCardIntent} for a bank-transfer settle: an invoice is
 * never raised on a card payment nobody could read, so Stripe out of reach
 * refuses with a sentence of its own. It names the club because a revoked key
 * or a missing permission reads the same and never clears by waiting. A payment
 * this Stripe account says it does not hold (`isStripeResourceAbsentHere`: the
 * club changed accounts, say) is an answer, not a failed read: it can take no
 * money here, and refusing on it would refuse every later attempt too. Stripe's
 * message is the only signal: a key for the wrong account it does not name as
 * such reads as absent.
 */
export async function readSettlementCardIntentBeforeInvoice(
  settlement: Parameters<typeof readSettlementCardIntent>[0]
): Promise<SettlementIntent | null> {
  try {
    return await readSettlementCardIntent(settlement);
  } catch (err) {
    if (err instanceof GroupBookingError) throw err;
    if (isStripeResourceAbsentHere(err)) {
      logger.warn(
        { paymentIntentId: settlement?.stripePaymentIntentId },
        "Stripe does not hold the group settlement's card payment; its invoice replaces it"
      );
      return null;
    }
    logger.error(
      { err, paymentIntentId: settlement?.stripePaymentIntentId },
      "Could not read the group settlement's card payment before raising its invoice"
    );
    throw new GroupBookingError(
      "We couldn't check your group's card payment just now, so nothing was invoiced. Please try again in a few minutes, and contact the club if it keeps happening.",
      503,
      { code: "GROUP_SETTLEMENT_CARD_PAYMENT_UNVERIFIED" }
    );
  }
}

/**
 * ALP-1108: what each bank-transfer write re-checks on the settlement row it
 * re-read under `lock(1)`, before it claims a bed or raises an invoice.
 *
 * - The organiser's payment was applied since the Stripe read: returns `true`,
 *   and the caller writes nothing.
 * - The settlement is on a card intent this attempt did not read (another tab
 *   started one): refused, because nobody has asked Stripe about it. The
 *   organiser is sent back to settle again, never to finish the other payment:
 *   beds this attempt has claimed may not be in its total.
 *
 * A dropped intent (`null`) passes: a bank-transfer settle got there first, and
 * the bound-invoice rule answers. A payment on the intent that WAS read, which
 * started processing or was captured since but is not applied yet, cannot be
 * seen here; the webhook refunds it once the settlement has left it.
 */
export function cardPaymentSettledBeforeInvoice(
  current: { status: PaymentStatus; stripePaymentIntentId: string | null } | null,
  readIntentId: string | null
): boolean {
  if (!current) return false;
  if (organiserHasPaidSettlement(current)) return true;
  if (current.stripePaymentIntentId && current.stripePaymentIntentId !== readIntentId) {
    throw new GroupBookingError(
      "A card payment was started for this group in another window, so no invoice was raised. Reload this page, then choose how to pay again.",
      409,
      { code: "GROUP_SETTLEMENT_CARD_PAYMENT_STARTED" }
    );
  }
  return false;
}
