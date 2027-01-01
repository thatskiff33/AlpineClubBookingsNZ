import { receiptCaptureTime } from "@/lib/stripe-capture-date";
/**
 * Token-authenticated Stripe PaymentIntent creation for a payment link.
 * Extracted from `payment-link.ts` by responsibility (#2956): this is the one
 * card-settlement door a `/pay` token opens, and it runs the same status and
 * capacity revalidation as the session-gated payment-intent route. Token
 * resolution and the refusal vocabulary it throws stay in `payment-link.ts`.
 */
import { PaymentSource, PaymentStatus } from "@prisma/client";
import {
  bookingOwner,
  bookingOwnerProviderMetadata,
} from "@/lib/booking-owner";
import { checkCardPaymentOffer } from "@/lib/payment-bed-check";
import { sendAdminPaymentFailureAlert } from "@/lib/email";
import { formatCents } from "@/lib/utils";
import logger from "@/lib/logger";
import { markBookingPaymentSucceeded } from "@/lib/payment-reconciliation";
import { queueInvoiceAndDeliverPaidConfirmation } from "@/lib/paid-booking-confirmation-after-commit";
import { getStripePaymentMethodId, queueSupersededPaymentIntentRefundRecovery } from "@/lib/payment-recovery";
import { supersededIntentReuseRefusal } from "@/lib/superseded-capture-ownership";
import { isSupersededCaptureOfBooking } from "@/lib/superseded-paid-intent";
import { attachMintedCardIntent } from "@/lib/card-intent-attach";
import { isRefundedPaymentIntentHistory } from "@/lib/card-intent-retirement";
import { isHostingCoverageParticipantRetry } from "@/lib/adult-member-hosting-queue-participants";
import { queueSupersededPrimaryIntentCancellations } from "@/lib/booking-payment-cleanup";
import { readBookingAmountOwed } from "@/lib/booking-amount-owed";
import {
  NOT_PAYABLE_MESSAGE,
  PAYMENT_LINK_PAYABLE_BOOKING_STATUSES,
  PaymentLinkError,
  REVOKED_LINK_MESSAGE,
  USED_LINK_MESSAGE,
  isPaidLikeStatus,
  isPayableByLink,
  resolvePaymentLink,
} from "@/lib/payment-link";
import { prisma } from "@/lib/prisma";
import {
  createPaymentIntent,
  findOrCreateCustomer,
  getPaymentIntent,
} from "@/lib/stripe";
import { queueXeroInvoiceForPaidBooking } from "@/lib/xero-booking-invoice-queue";
import { clubFormatValues } from "@/lib/club-format-server";
import { BELOW_STRIPE_MINIMUM_CODE, BELOW_STRIPE_MINIMUM_MEMBER_MESSAGE, BelowStripeMinimumError, chargeCurrencyRefusal, localChargeRefusal, stripeChargeCurrency, UNSUPPORTED_CHARGE_CURRENCY_MEMBER_MESSAGE } from "@/lib/stripe-charge-currency";
import { intentCurrencyDiffers } from "@/lib/additional-intent-currency";
import { handPaidConfirmationToMember, intentAwaitsMember } from "@/lib/paid-booking-confirmation-owed";
import { staleIntentAction } from "@/lib/stale-intent-action";
import { openReviewBlocksNewPayment } from "@/lib/booking-review";
import { openReviewPaymentRefusal } from "@/lib/open-review-payment-refusal";
import { openJoinerReviewAtLink } from "@/lib/group-join-supervision";
import {
  BOOKING_ALREADY_PAID_CODE,
  PAYMENT_NO_BEDS_EARLIER_GOING_BACK_BODY,
  PAYMENT_PROCESSING_CODE,
  PAYMENT_PROCESSING_MESSAGE,
  SUPERSEDED_PAYMENT_PROCESSING_MESSAGE,
  SWITCHED_TO_INTERNET_BANKING_BODY,
} from "@/lib/payment-recovery-contract";

export type PaymentLinkPaymentRecoveryKind =
  | "payment_received_finalisation_pending"
  | "payment_received_status_unconfirmed"
  | "existing_card_status_unconfirmed"
  | "cancelled_refunded"
  | "cancelled_refund_pending"
  // #4300: the settle refused a capture the superseded machinery owns.
  | "superseded_capture_refunding";

/**
 * Provider-safe recovery signal for failures after Stripe reports a successful
 * intent. The public route maps only these fixed phases and never exposes the
 * intent id or the underlying provider/database error.
 */
export class PaymentLinkPaymentRecoveryError extends Error {
  constructor(readonly kind: PaymentLinkPaymentRecoveryKind) {
    super("Payment-link card status requires recovery");
    this.name = "PaymentLinkPaymentRecoveryError";
  }
}

/**
 * #2265 (#2319 door 1). Deliberately vague to the payer, who is often not the
 * member whose credit is involved: it says the booking needs to be paid another
 * way and points at the club, without disclosing that a member holds an account
 * credit balance or how much of it they elected to spend. The operator alert
 * raised alongside carries the full detail.
 */
const CREDIT_ELECTION_PENDING_MESSAGE =
  "This booking has to be paid from the member's own account rather than through this link. Please contact the club and they'll sort it out.";

/**
 * Signals the unconsumed-credit-election refusal from inside the revalidation
 * transaction (#2265). Thrown, rather than returned, so the transaction rolls
 * back; caught immediately outside it, where the operator alert can be sent
 * without an SES call sitting inside an open transaction.
 */
class UnconsumedCreditElectionError extends Error {
  constructor(readonly electionCents: number) {
    super("Booking carries an unconsumed credit election");
    this.name = "UnconsumedCreditElectionError";
  }
}

/**
 * #3638 (`INV-PAY-102`): the shared switched-to-Internet-Banking refusal
 * (`SWITCHED_TO_INTERNET_BANKING_BODY`, one definition for both card doors),
 * carried as a PaymentLinkError so the route sends its code with the message.
 */
function switchedToInternetBankingError() {
  return new PaymentLinkError(
    SWITCHED_TO_INTERNET_BANKING_BODY.error,
    409,
    SWITCHED_TO_INTERNET_BANKING_BODY.code,
  );
}

/** ALP-1276 (`INV-MOD-013`): the booking waits for an officer, so nothing new is charged. */
function openReviewError(existingIntent: { status: string } | null, earlierPaymentGoingBack: boolean) {
  const { error, code } = openReviewPaymentRefusal(existingIntent, earlierPaymentGoingBack);
  return new PaymentLinkError(error, 409, code);
}

/** ALP-1378 (`INV-LOCKOUT-042`): no beds, so nothing is offered. Also says when an earlier payment is going back (#4300). */
function noBedsError(earlierPaymentGoingBack: boolean) {
  if (!earlierPaymentGoingBack) {
    return new PaymentLinkError("Not enough beds remain available for these dates. Please contact the club.", 409);
  }
  const { error, code } = PAYMENT_NO_BEDS_EARLIER_GOING_BACK_BODY;
  return new PaymentLinkError(error, 409, code);
}

export type PaymentLinkIntentResult =
  | { type: "alreadyPaid" }
  | {
      type: "clientSecret";
      clientSecret: string;
      paymentIntentId: string;
      /** #4300: the payer's earlier capture was superseded and is going back to the card. */
      previousPaymentRefunding?: true;
    };

/**
 * Capacity/status revalidation under the lodge's lock (`checkCardPaymentOffer`),
 * mirroring the session path's preflight. Asked before this link offers a card
 * payment: a new one, or (ALP-1378) one the payer started and has not finished.
 * False when there are no beds; every other refusal is thrown.
 */
async function linkHasBedsForPayment(
  link: Awaited<ReturnType<typeof resolvePaymentLink>>,
  format: Awaited<ReturnType<typeof clubFormatValues>>,
): Promise<boolean> {
  const booking = link.booking;
  const offer = await prisma.$transaction((tx) =>
    checkCardPaymentOffer(tx, booking.id, PAYMENT_LINK_PAYABLE_BOOKING_STATUSES, async (freshBooking) => {
      if (openReviewBlocksNewPayment(freshBooking)) throw openReviewError(null, false);

      // #2265 (#2319 door 1, minting arm). A booking still carrying a stored
      // credit election must not be charged the full price through a public link.
      //
      // Refuse rather than consume, and the reason is authorisation, not scope. The
      // election is the member's standing request to spend money out of their own
      // account-credit balance; this route is authenticated by a bearer token that
      // is routinely held by SOMEONE ELSE (a booking requester, a group joiner, a
      // non-member guest paying for their beds), carries no member session, and has
      // no surface on which to show the member that their election was clamped by a
      // balance or a price that moved. Debiting a member's balance on a
      // third-party's token, with the outcome reportable to nobody, is a worse
      // property than declining to take the payment here.
      //
      // Refuse rather than CLEAR, too: nothing is lost by refusing, because the
      // election is still perfectly honourable — the pay step and the
      // switch-to-Internet-Banking route both consume it, and every booking that
      // can carry one belongs to a member with a login. Clearing would throw away
      // the member's request to make a charge convenient, which is #2265's original
      // bug wearing a different hat. Clearing is only right once the money is
      // actually taken, which is the caller's succeeded-intent arm.
      //
      // Read from the post-lock re-read, so a concurrent pay step that consumed the
      // election a moment ago is seen to have done so and the payer is not refused
      // for nothing. This state is not reachable by any flow that exists today —
      // no PaymentLink mint path attaches a link to a booking that can carry an
      // election — so the guard is an assertion of that invariant rather than a
      // routine branch, and it alerts loudly instead of failing quietly if some
      // future mint path breaks it.
      // The alert and the refusal are raised OUTSIDE this transaction (the SES
      // send must not sit inside a database transaction), so signal with a private
      // error the catch below translates.
      if (freshBooking.creditElectionCents != null) {
        throw new UnconsumedCreditElectionError(freshBooking.creditElectionCents);
      }

      // Re-read the link under the same lock (#1967 FIX-6): the auto-charge cron
      // revokes a booking's links inside its claim transaction (also under this
      // lodge lock) before charging the saved card, so a /pay request that
      // resolved the link just before that claim must not go on to mint an
      // intent — the saved-card charge now owns settlement.
      const freshLink = await tx.paymentLink.findUnique({
        where: { id: link.id },
        select: { revokedAt: true },
      });
      if (!freshLink || freshLink.revokedAt) {
        throw new PaymentLinkError(REVOKED_LINK_MESSAGE, 410);
      }
    }),
  ).catch(async (err: unknown) => {
    // #2265 (#2319 door 1). The unconsumed-election refusal is signalled from
    // inside the transaction so it rolls back with everything else, and is turned
    // into the payer-facing 409 out here — where the operator alert can be sent
    // without holding a database transaction open across an SES call. Every other
    // error, including the route's own PaymentLinkErrors, propagates untouched.
    if (!(err instanceof UnconsumedCreditElectionError)) throw err;

    logger.error(
      {
        bookingId: booking.id,
        paymentLinkId: link.id,
        creditElectionCents: err.electionCents,
      },
      "Refused a payment-link intent for a booking carrying an unconsumed credit election: a public link must not charge the pre-credit price, nor spend a member's credit balance on a bearer token (#2265)"
    );
    await sendAdminPaymentFailureAlert({
      memberName: `${bookingOwner(booking).member.firstName} ${bookingOwner(booking).member.lastName}`,
      checkIn: booking.checkIn,
      checkOut: booking.checkOut,
      amountCents: err.electionCents,
      errorMessage: `This booking still has a saved account-credit choice of ${formatCents(err.electionCents, format)} on it, so the payment link declined to take a card payment: charging through the link would bill the full price and ignore the credit, and a public link must not spend a member's credit balance on its own authority. Nothing was charged and the saved choice is untouched. Ask the member to pay from their own bookings page, where the credit is applied and the card is charged only the remainder.`,
      // No intent exists — nothing was minted — so give the officer the booking
      // reference to search on instead.
      paymentIntentId: booking.id,
    }, format).catch((alertErr) =>
      logger.error(
        { err: alertErr, bookingId: booking.id },
        "Failed to alert admins about a payment link refused for an unconsumed credit election"
      )
    );

    throw new PaymentLinkError(CREDIT_ELECTION_PENDING_MESSAGE, 409);
  });
  if (offer === "notPayable") throw new PaymentLinkError(NOT_PAYABLE_MESSAGE, 410);
  return offer === "mayPay";
}

/**
 * Token-authenticated Stripe payment intent creation. Runs the SAME
 * status and capacity revalidation as the session-gated
 * /api/payments/create-payment-intent path before any Stripe call:
 *   1. booking must still be payable (status check)
 *   2. existing PaymentIntents are reused/reconciled, not duplicated
 *   3. capacity is revalidated under the lodge's lock, before an intent is
 *      minted and before one the payer has not finished is handed back
 * Final capacity claiming happens in markBookingPaymentSucceeded exactly
 * as it does for session payments and webhooks.
 */
export async function createPaymentIntentForPaymentLink(
  token: string,
  /**
   * #4300: the intent the payer has just paid on this page, if any. When the
   * booking's pointer has moved past it and it is the superseded machinery's,
   * the fresh secret goes back with `previousPaymentRefunding`.
   */
  options: { paidPaymentIntentId?: string | null } = {},
): Promise<PaymentLinkIntentResult> {
  // The club's format (#3565), resolved once, before any transaction or
  // lock below — never per amount and never inside a transaction.
  const format = await clubFormatValues();
  // #3567: refused before the link is resolved or anything is written.
  if (chargeCurrencyRefusal(format)) throw new PaymentLinkError(UNSUPPORTED_CHARGE_CURRENCY_MEMBER_MESSAGE, 409);
  const link = await resolvePaymentLink(token);
  const booking = link.booking;

  if (isPaidLikeStatus(booking.status)) {
    throw new PaymentLinkError(USED_LINK_MESSAGE, 410, BOOKING_ALREADY_PAID_CODE);
  }

  if (!isPayableByLink(booking.status)) {
    throw new PaymentLinkError(NOT_PAYABLE_MESSAGE, 410);
  }

  // #3638 — a booking switched to Internet Banking has an emailed invoice; a
  // card payment beside it is the double collection `INV-PAY-102` forbids.
  // Checked here with no lock, and again under lock(1) where the intent is
  // attached, for a switch that commits in between.
  if (booking.payment?.source === PaymentSource.INTERNET_BANKING) {
    throw switchedToInternetBankingError();
  }

  // #3750 (#3955 review F2, `INV-PAY-119`): what the link charges is what the
  // booking owes — its price plus a change fee recorded on its payment, less
  // applied credit — read from the one home, never the bare price. Every
  // intent comparison, mint and row below uses this one figure, `owedCents`,
  // the decision field by convention (#3991: the same read as the link's
  // page). It differs from the floored `dueCents` only below zero, where the
  // `<= 0` refusal below has already stopped.
  const { owedCents } = await readBookingAmountOwed(booking);

  // Reuse or reconcile an existing PaymentIntent before creating a new one
  // (same behaviour as the session payment-intent route).
  //
  // A refunded succeeded intent remains the current Payment pointer until the
  // fresh PRIMARY transaction below is recorded. Carry that exact intent id as
  // a repayment generation marker so the refunded intent cannot fall through
  // to the generic equal-amount/client-secret reuse arm, and so retries use a
  // Stripe idempotency key disjoint from every non-repayment generation.
  let repaySupersededIntentId: string | null = null;
  let previousPaymentRefunding = false;
  // #4300: the payer's just-paid intent, the pointer since moved past it, going back.
  const paidIntentGoingBack = async (returnedIntentId: string | null) =>
    !!options.paidPaymentIntentId &&
    options.paidPaymentIntentId !== returnedIntentId &&
    (await isSupersededCaptureOfBooking(options.paidPaymentIntentId, booking.id).catch(() => false));
  let reuseRefusal: "mint" | "wait" | null = null;
  // ALP-1276 (`INV-MOD-013`): a card payment already taken is recorded below,
  // but no intent is reused, replaced or minted while the review is open.
  const reviewBlocksPayment = openReviewBlocksNewPayment(booking);
  if (booking.payment?.stripePaymentIntentId) {
    const existingIntent = await getPaymentIntent(booking.payment.stripePaymentIntentId);
    if (reviewBlocksPayment && existingIntent.status !== "succeeded") throw openReviewError(existingIntent, false);

    if (existingIntent.status === "succeeded") {
      // A refunded PaymentIntent remains `succeeded` at Stripe. The immutable
      // local transaction row is therefore the discriminator between a
      // captured payment that needs reconciliation and refund history that
      // must lead to a fresh repayment intent.
      let repaymentRequired: boolean;
      try {
        repaymentRequired = await isRefundedPaymentIntentHistory({
          paymentIntentId: existingIntent.id,
          paymentStatus: booking.payment.status,
        });
        // #4300 (`INV-PAY-138`): a superseded intent's capture is repaid like refund history.
        previousPaymentRefunding = !repaymentRequired && (await queueSupersededPaymentIntentRefundRecovery(existingIntent));
        repaymentRequired ||= previousPaymentRefunding;
      } catch (error) {
        logger.error(
          { err: error, bookingId: booking.id },
          "Could not classify an existing successful payment-link intent",
        );
        throw new PaymentLinkPaymentRecoveryError(
          "existing_card_status_unconfirmed",
        );
      }

      if (repaymentRequired) {
        repaySupersededIntentId = existingIntent.id;
        await queueSupersededPrimaryIntentCancellations(prisma, {
          bookingId: booking.id,
          paymentId: booking.payment.id,
          newFinalPriceCents: owedCents,
        });
      } else {
      // #2265 (#2319 door 1, settle arm). The card money is already captured, so
      // a stored credit election can no longer be honoured here — but the clear
      // and its reporting live in `markBookingPaymentSucceeded` below, the single
      // settle door every card path funnels through, rather than being repeated
      // in this caller. When the payment is ALREADY SUCCEEDED this arm settles
      // nothing at all, so an earlier run through that same door has already
      // dealt with it.
        try {
          let reconciliation: Awaited<ReturnType<typeof markBookingPaymentSucceeded>> | null = null; // #5433: null, nothing settled here
          if (booking.payment.status !== PaymentStatus.SUCCEEDED) {
            reconciliation = await markBookingPaymentSucceeded({
      capturedAt: receiptCaptureTime(existingIntent),
              format,
              bookingId: booking.id,
              paymentIntentId: existingIntent.id,
              amountCents: existingIntent.amount,
              paymentMethodId: getStripePaymentMethodId(existingIntent),
              owesPaidConfirmation: true, // #5433: the missed webhook, arriving later, finds the booking paid and sends nothing
            });
            if (reconciliation.outcome === "cancelled_refunded") {
              throw new PaymentLinkPaymentRecoveryError("cancelled_refunded");
            }
            if (reconciliation.outcome === "cancelled_refund_failed") {
              throw new PaymentLinkPaymentRecoveryError("cancelled_refund_pending");
            }
            if (reconciliation.outcome === "superseded_capture") {
              throw new PaymentLinkPaymentRecoveryError("superseded_capture_refunding");
            }
          }

          await queueInvoiceAndDeliverPaidConfirmation(reconciliation, { bookingId: booking.id, format, job: "payment-link", // #5433: invoice, then confirmation
            queueInvoice: () => queueXeroInvoiceForPaidBooking({ bookingId: booking.id }) });
        } catch (error) {
          if (error instanceof PaymentLinkPaymentRecoveryError) throw error;
          logger.error(
            { err: error, bookingId: booking.id },
            "A captured payment-link payment could not finish locally",
          );
          throw new PaymentLinkPaymentRecoveryError(
            isHostingCoverageParticipantRetry(error)
              ? "payment_received_finalisation_pending"
              : "payment_received_status_unconfirmed",
          );
        }

        return { type: "alreadyPaid" };
      }
    }

    // #3567: an old-currency intent still `processing` is never superseded — its
    // cancellation fails and a fresh intent would charge the member twice.
    if (repaySupersededIntentId === null && intentCurrencyDiffers(existingIntent, format) && staleIntentAction(existingIntent) === "in_flight") {
      throw new PaymentLinkError(PAYMENT_PROCESSING_MESSAGE, 409, PAYMENT_PROCESSING_CODE);
    }
    if (
      repaySupersededIntentId === null &&
      existingIntent.status !== "canceled" &&
      // #3567: minted in another currency is superseded like a stale amount.
      (existingIntent.amount !== owedCents || intentCurrencyDiffers(existingIntent, format))
    ) {
      // The booking was modified after this intent was minted (#1161): a
      // stale client_secret would capture the old total. Queue the stale
      // intent's cancellation and fall through to mint a fresh one.
      if (booking.payment) {
        await queueSupersededPrimaryIntentCancellations(prisma, {
          bookingId: booking.id,
          paymentId: booking.payment.id,
          newFinalPriceCents: owedCents,
          ...(intentCurrencyDiffers(existingIntent, format) ? { wrongCurrencyPaymentIntentId: existingIntent.id } : {}),
        });
      }
    } else if (repaySupersededIntentId === null && (reuseRefusal = await supersededIntentReuseRefusal(prisma, existingIntent)) !== null) {
      // #4300 (`INV-PAY-138`): never hand a superseded intent out again; mint fresh, or wait while it is paid.
      if (reuseRefusal === "wait") throw new PaymentLinkError(SUPERSEDED_PAYMENT_PROCESSING_MESSAGE, 409, PAYMENT_PROCESSING_CODE);
    } else if (repaySupersededIntentId === null && existingIntent.client_secret && existingIntent.status !== "canceled") {
      // #5470 case (b): the member completes this intent themselves, so an officer's "do not notify" no longer holds for it.
      if (intentAwaitsMember(existingIntent)) {
        // `INV-HOST-060`: a joiner nobody has judged yet. One being paid is never refused here.
        if (await openJoinerReviewAtLink(booking, format)) throw openReviewError(existingIntent, await paidIntentGoingBack(existingIntent.id));
        // ALP-1378: one being paid is never refused here.
        if (!(await linkHasBedsForPayment(link, format))) throw noBedsError(await paidIntentGoingBack(existingIntent.id));
        await handPaidConfirmationToMember(prisma, { stripePaymentIntentId: existingIntent.id });
      }
      return {
        type: "clientSecret",
        clientSecret: existingIntent.client_secret,
        paymentIntentId: existingIntent.id,
        ...((await paidIntentGoingBack(existingIntent.id)) ? { previousPaymentRefunding: true as const } : {}),
      };
    }
  }

  if (reviewBlocksPayment) throw openReviewError(null, previousPaymentRefunding);
  // `INV-HOST-060`: asked after the arms above, so a payment already taken is recorded.
  if (await openJoinerReviewAtLink(booking, format)) {
    throw openReviewError(null, previousPaymentRefunding || (await paidIntentGoingBack(null)));
  }

  if (!(await linkHasBedsForPayment(link, format))) throw noBedsError(previousPaymentRefunding || (await paidIntentGoingBack(null)));

  // Nothing left to charge (credit covers what is owed): never a $0 intent.
  if (owedCents <= 0) {
    throw new PaymentLinkError(NOT_PAYABLE_MESSAGE, 410);
  }
  // #99: below the card minimum, refused before the customer lookup or any mint.
  if (localChargeRefusal(format, owedCents) instanceof BelowStripeMinimumError) {
    throw new PaymentLinkError(BELOW_STRIPE_MINIMUM_MEMBER_MESSAGE, 409, BELOW_STRIPE_MINIMUM_CODE);
  }

  // Stripe calls stay outside the database transaction.
  // #3369: the Stripe customer is keyed on WHO OWNS the booking. A school's
  // is keyed on its organisation, which is what stops a second customer being
  // minted for it on every payment. `memberId` here is the owning MEMBER's id
  // and is null for a school, never the organisation's id wearing the wrong
  // name.
  const customer = await findOrCreateCustomer({
    email: bookingOwner(booking).member.email,
    name: `${bookingOwner(booking).member.firstName} ${bookingOwner(booking).member.lastName}`,
    memberId: bookingOwner(booking).memberId,
    organisationId: booking.organisationId,
  });

  const paymentIntent = await createPaymentIntent({
    format,
    amountCents: owedCents,
    customerId: customer.id,
    metadata: {
      bookingId: booking.id,
      // #3369: a school's intent names its organisation, not a member that
      // does not exist. `bookingId` is unchanged and is what every reader keys
      // on.
      ...bookingOwnerProviderMetadata(booking),
      paymentLinkId: link.id,
    },
    // #4300: the repay key carries the amount and currency, so a repay
    // generation minted again at a moved price is a new intent, never
    // Stripe's idempotency_error.
    idempotencyKey: repaySupersededIntentId
      ? `pl_pi_${booking.id}_repay_${repaySupersededIntentId}_${owedCents}_${stripeChargeCurrency(format)}`
      : `pl_pi_${booking.id}_${booking.payment?.stripePaymentIntentId ?? "initial"}`,
  });

  // #3638 (`INV-PAY-102`): attached under lock(1) after re-reading the
  // payment's source and the booking's status — see the shared helper. A
  // refused intent is cancelled there and its secret never leaves the server.
  const attached = await attachMintedCardIntent({
    bookingId: booking.id,
    paymentIntentId: paymentIntent.id,
    payableStatuses: PAYMENT_LINK_PAYABLE_BOOKING_STATUSES,
    paymentCreate: {
      amountCents: owedCents,
      stripeCustomerId: customer.id,
    },
    paymentUpdate: {
      stripeCustomerId: customer.id,
    },
    transaction: {
      amountCents: owedCents,
      reason: repaySupersededIntentId
        ? "payment_link_repay_after_refund"
        : "payment_link_booking_payment",
      stripeCustomerId: customer.id,
    },
  });
  if (attached === "switchedToInternetBanking") {
    throw switchedToInternetBankingError();
  }
  if (attached === "notPayable") {
    throw new PaymentLinkError(NOT_PAYABLE_MESSAGE, 410);
  }

  if (!paymentIntent.client_secret) {
    throw new PaymentLinkError("Unable to start the payment. Please try again.", 500);
  }

  return {
    type: "clientSecret",
    clientSecret: paymentIntent.client_secret,
    paymentIntentId: paymentIntent.id,
    ...(previousPaymentRefunding || (await paidIntentGoingBack(paymentIntent.id)) ? { previousPaymentRefunding: true as const } : {}),
  };
}
