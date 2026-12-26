/**
 * What a group settlement's existing card payment says about settling it again
 * (`INV-PAY-181`, #3635, ALP-1108, ALP-1113). Split from `group-settlement.ts`,
 * whose card and bank-transfer paths both ask it: the Stripe read before any
 * lock, and the re-check each write makes under `lock(1)`. The webhook's apply
 * asks it whether the capture was handed back.
 */
import { PaymentStatus, type Prisma } from "@prisma/client";
import { intentCurrencyDiffers } from "@/lib/additional-intent-currency";
import { sendAdminAlertOnceEver } from "@/lib/admin-alert-once";
import type { ClubFormat } from "@/lib/club-format";
import { sendAdminPaymentFailureAlert } from "@/lib/email";
import { GroupBookingError } from "@/lib/group-booking";
import { organiserHasPaidSettlement } from "@/lib/group-organiser-paid";
import logger from "@/lib/logger";
import {
  PAYMENT_PROCESSING_CODE,
  PAYMENT_PROCESSING_MESSAGE,
} from "@/lib/payment-recovery-contract";
import { getPaymentIntent } from "@/lib/stripe";
import { isStripePermissionError, isStripeResourceAbsentHere } from "@/lib/stripe-errors";

type SettlementIntent = Awaited<ReturnType<typeof getPaymentIntent>>;

/** The settlement fields the re-checks under `lock(1)` read. */
export type CardSettlement = {
  status: PaymentStatus;
  stripePaymentIntentId: string | null;
  updatedAt: Date;
};

/** A bounded read: a Stripe brown-out must not hold the webhook's delivery open. */
const WEBHOOK_CHARGE_READ_TIMEOUT_MS = 10_000;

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
function captureFullyRefunded(intent: Pick<SettlementIntent, "latest_charge">): boolean {
  const charge = intent.latest_charge;
  return charge !== null && typeof charge === "object" && charge.refunded;
}

/** Whose group it is, and when, as an admin alert about its payment says it. */
type GroupOnAlert = {
  organiserMember: { firstName: string; lastName: string };
  organiserBooking: { checkIn: Date; checkOut: Date };
};

/**
 * The webhook's own read of a capture's charge. Stripe refusing it for want of a
 * permission (`isStripePermissionError`) is alerted once per payment, because no
 * redelivery clears it. Every failure is thrown on.
 */
async function readCaptureCharge(
  { id, amount }: Pick<SettlementIntent, "id" | "amount">,
  group: GroupOnAlert,
  format: ClubFormat
): Promise<SettlementIntent> {
  try {
    return await getPaymentIntent(id, {
      expand: ["latest_charge"],
      timeoutMs: WEBHOOK_CHARGE_READ_TIMEOUT_MS,
    });
  } catch (err) {
    if (isStripePermissionError(err)) {
      await sendAdminAlertOnceEver({
        key: `group-settlement-charge-unreadable:${id}`,
        label: "group settlement charge access alert",
        context: { paymentIntentId: id },
        send: () =>
          sendAdminPaymentFailureAlert(
            {
              memberName: `${group.organiserMember.firstName} ${group.organiserMember.lastName}`,
              checkIn: group.organiserBooking.checkIn,
              checkOut: group.organiserBooking.checkOut,
              amountCents: amount,
              errorMessage: `Stripe took group settlement payment ${id}, but the app could not record it: the club's Stripe key is not allowed to read charges, so the app cannot check whether the payment was refunded. The group reads as unpaid until this is fixed. In Stripe, give the key access to create refunds, which includes reading charges, then press Resend on this payment's payment_intent.succeeded event. If the group's beds have been released or the group was cancelled by then, this refunds the payment instead.`,
              paymentIntentId: id,
            },
            format
          ),
      });
    }
    throw err;
  }
}

/**
 * ALP-1113: `captureFullyRefunded` for the apply, asked before a capture
 * settles anyone. One is handed back with nothing recorded here when, say, the
 * webhook's own refund of a mismatched capture failed, staff refunded it, the
 * total came back to the one recorded and the event was sent again.
 *
 * The webhook's event names the charge without its state, so Stripe is asked;
 * the settle paths hand over an intent whose charge `readSettlementCardIntent`
 * has just read. A read that fails throws: the event is sent again, and nobody
 * is marked paid on money that may have gone back. One Stripe refuses for want of
 * a permission fails the same way on every delivery, so the admins are told.
 */
export async function settlementCaptureHandedBack(
  intent: Pick<SettlementIntent, "id" | "amount"> &
    Partial<Pick<SettlementIntent, "latest_charge">>,
  group: GroupOnAlert,
  format: ClubFormat
): Promise<boolean> {
  const { id, latest_charge: charge } = intent;
  const handedBack = captureFullyRefunded(
    charge !== null && typeof charge === "object"
      ? { latest_charge: charge }
      : await readCaptureCharge(intent, group, format)
  );
  if (handedBack) {
    logger.warn(
      { paymentIntentId: id },
      "Group settlement payment was refunded in Stripe - refusing to settle the group on it"
    );
  }
  return handedBack;
}

/**
 * The settlement's existing card intent as Stripe has it now, read outside any
 * transaction, refusing one still processing. `null` when there is none to ask
 * about: no intent, or refund history, recorded here (`settlementHasRefundHistory`)
 * or only in Stripe (`captureFullyRefunded`). The charge is asked for only once
 * a payment succeeded, so a restricted key that cannot read charges can still
 * start another settle for every group whose payment has not.
 *
 * `null` too for a payment this Stripe account says it does not hold
 * (`isStripeResourceAbsentHere`: the club changed accounts, say). That is an
 * answer, not a failed read: it can take no money here, and refusing on it would
 * refuse every later attempt too. Stripe's message is the only signal: a key for
 * the wrong account it does not name as such reads as absent.
 */
export async function readSettlementCardIntent(
  settlement: { status: PaymentStatus; stripePaymentIntentId: string | null } | null | undefined
): Promise<SettlementIntent | null> {
  if (!settlement?.stripePaymentIntentId || settlementHasRefundHistory(settlement)) return null;
  let intent: SettlementIntent;
  try {
    intent = await getPaymentIntent(settlement.stripePaymentIntentId);
  } catch (err) {
    if (!isStripeResourceAbsentHere(err)) throw err;
    logger.warn(
      { paymentIntentId: settlement.stripePaymentIntentId },
      "Stripe does not hold the group settlement's card payment; the new settle replaces it"
    );
    return null;
  }
  refuseProcessingSettlementIntent(intent);
  if (intent.status !== "succeeded") return intent;
  const captured = await getPaymentIntent(intent.id, { expand: ["latest_charge"] });
  return captureFullyRefunded(captured) ? null : captured;
}

/**
 * {@link readSettlementCardIntent} for a bank-transfer settle: an invoice is
 * never raised on a card payment nobody could read, so Stripe out of reach
 * refuses with a sentence of its own. It names the club because a revoked key
 * or a missing permission reads the same and never clears by waiting.
 */
export async function readSettlementCardIntentBeforeInvoice(
  settlement: Parameters<typeof readSettlementCardIntent>[0]
): Promise<SettlementIntent | null> {
  try {
    return await readSettlementCardIntent(settlement);
  } catch (err) {
    if (err instanceof GroupBookingError) throw err;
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

/** A settle refused because another window has moved the group's payment on. */
function refusePaymentStartedElsewhere(message: string): never {
  throw new GroupBookingError(`${message} Reload this page, then choose how to pay again.`, 409, {
    code: "GROUP_SETTLEMENT_CARD_PAYMENT_STARTED",
  });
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
  current: CardSettlement | null,
  readIntentId: string | null
): boolean {
  if (!current) return false;
  if (organiserHasPaidSettlement(current)) return true;
  if (current.stripePaymentIntentId && current.stripePaymentIntentId !== readIntentId) {
    refusePaymentStartedElsewhere(
      "A card payment was started for this group in another window, so no invoice was raised."
    );
  }
  return false;
}

/**
 * ALP-1113: which attempt at paying for the group a settlement row stands for,
 * and so which one a new card payment follows: `initial` before there is a row,
 * otherwise the payment on it and when the row last changed.
 *
 * It is the last part of the idempotency key a new card payment is asked for
 * under. Stripe answers a key it has seen in the last 24 hours with the payment
 * it made then, cancelled or not, so a new attempt needs a new key, while two
 * presses of one attempt read the same row and share one. The amount alone is not
 * enough: it can change and change back, and the key would replay the payment
 * dropped in between. Nor is the intent id: an invoice clears it, and a refund
 * leaves it in place.
 */
export function settlementAttempt(
  settlement: Pick<CardSettlement, "stripePaymentIntentId" | "updatedAt"> | null
): string {
  if (!settlement) return "initial";
  return `${settlement.stripePaymentIntentId ?? "none"}_${settlement.updatedAt.getTime()}`;
}

/**
 * ALP-1113: whether the settlement row re-read under `lock(1)` is still on the
 * payment this attempt read. An intent on it must be the one read. With none, the
 * attempt must be the same: an invoice raised and dropped since leaves no intent
 * either, but may have cancelled the very one this attempt was given.
 */
export function onThePaymentRead(current: CardSettlement, read: CardSettlement | null): boolean {
  return current.stripePaymentIntentId
    ? current.stripePaymentIntentId === read?.stripePaymentIntentId
    : settlementAttempt(current) === settlementAttempt(read);
}

function refusePaymentChangedElsewhere(): never {
  refusePaymentStartedElsewhere(
    "The payment for this group was changed in another window, so no card payment was started."
  );
}

/**
 * ALP-1113: what the card's child commit re-checks once it has claimed a joiner's
 * bed. A settlement on a payment this attempt did not read (`onThePaymentRead`)
 * refuses, and the throw rolls the claim back: kept, it would raise the group's
 * total past the other window's payment, which would then settle nobody. A press
 * that claims nobody has nothing to roll back, and is the attach's to judge.
 */
export function refuseClaimBesideUnreadPayment(
  current: CardSettlement | null,
  read: CardSettlement | null
): void {
  if (current && !onThePaymentRead(current, read)) refusePaymentChangedElsewhere();
}

/**
 * ALP-1113: what the card attach re-checks on the settlement row it re-read
 * under `lock(1)`, before it points the settlement at the new intent.
 *
 * - The organiser's payment was applied since the row was read: returns `true`,
 *   and the caller writes nothing.
 * - The settlement has moved to a payment this attempt did not read
 *   (`onThePaymentRead`): refused, because nobody has asked Stripe about it.
 *
 * The new intent already attached passes: another press of the same attempt got
 * there first, with the same key and so the same intent. Unless that payment has
 * been taken and refunded since: it cannot be paid again, so it is refused. What
 * `cardPaymentSettledBeforeInvoice` cannot see cannot be seen here either.
 */
export function groupPaidBeforeCardAttach(
  current: CardSettlement | null,
  read: CardSettlement | null,
  newIntentId: string
): boolean {
  if (!current) return false;
  if (organiserHasPaidSettlement(current)) return true;
  const mayAttach =
    current.stripePaymentIntentId === newIntentId
      ? !settlementHasRefundHistory(current)
      : onThePaymentRead(current, read);
  if (!mayAttach) refusePaymentChangedElsewhere();
  return false;
}

/**
 * The outstanding payment a press read, if it can still be handed out: Stripe has
 * not cancelled it, and it is in the club's currency (#3567: one in another is
 * replaced by a fresh payment and voided).
 */
export function reusableCardIntent(
  intent: SettlementIntent | null,
  format: ClubFormat
): { paymentIntentId: string; clientSecret: string } | null {
  if (!intent?.client_secret || intent.status === "canceled" || intentCurrencyDiffers(intent, format)) return null;
  return { paymentIntentId: intent.id, clientSecret: intent.client_secret };
}

/** Whether the settlement is still waiting on the payment a press read, for this much. */
function waitingOnPayment(
  settlement: (CardSettlement & { amountCents: number }) | null,
  paymentIntentId: string | null | undefined,
  amountCents: number
): boolean {
  return (
    settlement?.status === PaymentStatus.PENDING &&
    settlement.stripePaymentIntentId === paymentIntentId &&
    settlement.amountCents === amountCents
  );
}

/**
 * ALP-1144: records, under the claim's `lock(1)`, that this press is about to be
 * handed the outstanding payment, so the clean-up waits for the organiser to type
 * their card (`groupSettlementReleaseDeadline`, which bounds how long). Asked as
 * {@link mayHandBackOutstandingPayment} is about to ask it, and written here so
 * the clean-up cannot run between the two.
 *
 * `updatedAt` is written back as it was: it starts the clean-up's deadline, which
 * pressing must not restart, and it is part of the next payment's Stripe key.
 */
export async function recordPaymentHandedBack(
  tx: Prisma.TransactionClient,
  settlement: (CardSettlement & { id: string; amountCents: number }) | null,
  { paymentIntentId, amountCents, confirmedTotalCents }: {
    paymentIntentId: string | null;
    amountCents: number;
    confirmedTotalCents: number;
  }
): Promise<void> {
  if (!settlement || !paymentIntentId || confirmedTotalCents !== amountCents) return;
  if (!waitingOnPayment(settlement, paymentIntentId, amountCents)) return;
  await tx.groupBookingSettlement.updateMany({
    where: { id: settlement.id, status: PaymentStatus.PENDING, stripePaymentIntentId: paymentIntentId },
    data: { cardPaymentReusedAt: new Date(), updatedAt: settlement.updatedAt },
  });
}

/**
 * ALP-1126: whether a press may be handed the outstanding payment it read, asked
 * on what its claim saw under `lock(1)`. Only while the settlement is still
 * PENDING on that payment (a refund leaves it REFUNDED, and the clean-up leaves it
 * FAILED and is about to cancel the payment), and it is for exactly the joiners
 * who are confirmed: it settles all of them or nobody. Otherwise the press starts
 * a new payment, which the attach judges.
 *
 * The one refusal is a joiner another window has confirmed that this press never
 * listed. A new payment would leave them out too, and would replace this one,
 * which is right again if that window's payment fails and its claim is given back.
 */
export function mayHandBackOutstandingPayment(
  locked: {
    settlement: (CardSettlement & { amountCents: number }) | null;
    confirmedTotalCents: number;
  },
  read: CardSettlement | null,
  amountCents: number
): boolean {
  const { settlement, confirmedTotalCents } = locked;
  if (!waitingOnPayment(settlement, read?.stripePaymentIntentId, amountCents)) return false;
  if (confirmedTotalCents !== amountCents) refuseSettleForChangedTotal();
  return true;
}

/**
 * ALP-1113: the group's total moved between a settle's claim and the write that
 * bills it, so its payment, now on the settlement, or the invoice it was about to
 * raise (ALP-1126), is for the wrong amount. The organiser is not given it to
 * pay. The next press asks for one at the new total.
 */
export function refuseSettleForChangedTotal(): never {
  throw new GroupBookingError(
    "This group's bookings changed while the payment was being started, so it can't be paid. Reload this page, then choose how to pay again.",
    409,
    { code: "GROUP_SETTLEMENT_TOTAL_CHANGED" }
  );
}
