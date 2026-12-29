import { receiptCaptureTime } from "@/lib/stripe-capture-date";
import { NextRequest, NextResponse } from "next/server";
import { readBookingAmountOwed } from "@/lib/booking-amount-owed";
import { bookingPromoEmailFields } from "@/lib/booking-promo-email-options";
import { bookingOwner, bookingOwnerProviderMetadata } from "@/lib/booking-owner";
import { hostingCoverageParticipantRetryResponse } from "@/lib/adult-member-hosting-retry-response";
import { settleHostingCoverageAfterCommit } from "@/lib/adult-member-hosting-coverage-drain";
import { getDefaultLodgeId } from "@/lib/lodges";
import { prisma } from "@/lib/prisma";
import { createPaymentIntent, findOrCreateCustomer, getPaymentIntent } from "@/lib/stripe";
import { markBookingPaymentSucceeded } from "@/lib/payment-reconciliation";
import { queueInvoiceAndDeliverPaidConfirmation } from "@/lib/paid-booking-confirmation-after-commit";
import { CreatePaymentIntentSchema } from "@/types/payments";
import { auth } from "@/lib/auth";
import { refuseWhilePreviewing } from "@/lib/admin-preview-refusal";
import { requireActiveSessionUser } from "@/lib/session-guards";
import logger from "@/lib/logger";
import { BookingEventType, BookingStatus, PaymentSource } from "@prisma/client";
import { canCreateImmediatePaymentIntent } from "@/lib/booking-payment-flow";
import {
  isRefundedPaymentIntentHistory,
  retireCardIntentBeforeElection,
} from "@/lib/card-intent-retirement";
import { attachMintedCardIntent } from "@/lib/card-intent-attach";
import {
  acquireLodgeCapacityLock,
  checkCapacityForGuestRanges,
} from "@/lib/capacity";
import {
  bookingHasCapacityOverride,
  IMMEDIATE_PAYMENT_BOOKING_STATUSES,
} from "@/lib/booking-status";
import { reconcileBedAllocationsForBookingWithLodgeLockHeld } from "@/lib/bed-allocation-lifecycle";
import { parseJsonRequestBody } from "@/lib/api-json";
import {
  queueSupersededPrimaryIntentCancellations,
  type SupersededPrimaryPaymentIntent,
} from "@/lib/booking-payment-cleanup";
import { drainSupersededPrimaryIntents } from "@/lib/booking-modification-settlement";
import { getStripePaymentMethodId, queueSupersededPaymentIntentRefundRecovery } from "@/lib/payment-recovery";
import { supersededIntentReuseRefusal } from "@/lib/superseded-capture-ownership";
import { queueXeroInvoiceForPaidBooking } from "@/lib/xero-booking-invoice-queue";
import { hasAdminAccess } from "@/lib/access-roles";
import {
  consumeStoredCreditElection,
  settleFullyCreditCoveredBooking,
  CreditCoveredSettlementConflictError,
} from "@/lib/booking-credit-election";
import { recordBookingEvent } from "@/lib/booking-events";
import { sendBookingConfirmedEmail } from "@/lib/email";
import { getProvisionalNonMemberChildSummary } from "@/lib/booking-split-summary";
import {
  CREDIT_ELECTION_NOT_APPLIED_BODIES,
  EXISTING_CARD_TRANSACTION_STATUS_UNCONFIRMED_BODY,
  PAYMENT_PROCESSING_BODY,
  PAYMENT_RECEIVED_STATUS_UNCONFIRMED_BODY,
  SUPERSEDED_CARD_PAYMENT_REFUNDING_BODY,
  SUPERSEDED_PAYMENT_PROCESSING_BODY,
  SWITCHED_TO_INTERNET_BANKING_BODY,
} from "@/lib/payment-recovery-contract";
import { clubFormatValues } from "@/lib/club-format-server";
import { resolveBookingMoneyPostingContext } from "@/lib/member-money/doors";
import { BELOW_STRIPE_MINIMUM_MEMBER_BODY, BelowStripeMinimumError, chargeCurrencyRefusal, isLocalChargeRefusal, localChargeRefusal, stripeChargeCurrency, UNSUPPORTED_CHARGE_CURRENCY_MEMBER_MESSAGE as CURRENCY_REFUSED } from "@/lib/stripe-charge-currency";
import { intentCurrencyDiffers } from "@/lib/additional-intent-currency";
import { handPaidConfirmationToMember, intentAwaitsMember } from "@/lib/paid-booking-confirmation-owed";
import { staleIntentAction } from "@/lib/stale-intent-action";
import { openReviewBlocksNewPayment } from "@/lib/booking-review";
import { openReviewPaymentRefusal } from "@/lib/open-review-payment-refusal";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import {
  TRANSACTION_CONTENDED_STATUS_CHECK_MESSAGE,
  transactionContendedResponse,
} from "@/lib/transaction-contended-response";
import {
  CreditElectionIntentConflictError,
  PaymentIntentCapacityError,
  PaymentIntentConflictError,
  PaymentIntentReviewPendingError,
} from "@/lib/payment-intent-route-errors";

/**
 * #3638: the one refusal for a card payment on a booking being paid by
 * Internet Banking — whether it was already switched when this request began,
 * or switched while its intent was being minted. One body, so the pay page
 * needs one arm for it.
 */
function switchedToInternetBankingResponse() {
  return NextResponse.json(SWITCHED_TO_INTERNET_BANKING_BODY, { status: 409 });
}

export async function POST(request: NextRequest) {
  // Arm after Stripe authoritatively reports a succeeded intent, while its
  // captured-versus-refunded classification is still unknown. Clear it once
  // the local ledger proves a refund; otherwise the outer retry mapper uses it
  // to distinguish status/reconciliation recovery from an ordinary
  // pre-capture participant conflict.
  let receivedPaymentIntentId: string | null = null;
  let succeededPaymentIntentObserved = false;
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorised" }, { status: 401 });
    }
    const inactiveResponse = (await requireActiveSessionUser(session.user.id)) ?? (await refuseWhilePreviewing(session.user.id));
    if (inactiveResponse) {
      return inactiveResponse;
    }

    const json = await parseJsonRequestBody(request);
    if (!json.ok) return json.response;

    const parsed = CreatePaymentIntentSchema.safeParse(json.body);

    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid input", details: parsed.error.flatten() },
        { status: 400 }
      );
    }

    const { bookingId } = parsed.data;
    // The club's format (#3565), resolved once, before any transaction or
    // lock below — never per amount and never inside a transaction.
    const format = await clubFormatValues();
    // #3567: refused before any claim, credit write, customer lookup or Stripe call.
    if (chargeCurrencyRefusal(format)) return NextResponse.json({ error: CURRENCY_REFUSED }, { status: 409 });

    const booking = await prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        member: true,
        // #3369: the owner may be an Organisation; bookingOwner() reads both.
        organisation: { select: { name: true, email: true } },
        guests: true,
        payment: true,
      },
    });

    if (!booking) {
      return NextResponse.json(
        { error: "Booking not found" },
        { status: 404 }
      );
    }

    // Verify the requesting user owns this booking or is admin
    if (bookingOwner(booking).memberId !== session.user.id && !hasAdminAccess(session.user)) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    // ORGANISER_PAYS group join: the organiser settles this booking as part of
    // one combined bill, so neither the joiner nor an admin pays it here.
    if (booking.organiserSettled) {
      return NextResponse.json(
        {
          error:
            "This booking is paid by the group organiser and cannot be paid individually",
        },
        { status: 400 }
      );
    }

    if (
      booking.status !== "PENDING" &&
      booking.status !== "PAYMENT_PENDING" &&
      booking.status !== "CONFIRMED" &&
      booking.status !== "DRAFT"
    ) {
      return NextResponse.json(
        { error: "Booking is not in a payable state" },
        { status: 400 }
      );
    }

    if (
      !canCreateImmediatePaymentIntent({
        status: booking.status,
        hasNonMembers: booking.hasNonMembers,
        organiserSettled: booking.organiserSettled,
      })
    ) {
      return NextResponse.json(
        {
          error:
            "This booking must stay in the saved-card flow until the non-member hold window expires",
        },
        { status: 400 }
      );
    }

    if (booking.payment?.source === PaymentSource.INTERNET_BANKING) {
      return switchedToInternetBankingResponse();
    }

    // #3864 (`INV-PAY-024`): an intent this booking holds was minted at the
    // pre-election price, so the election below is spent only once that intent
    // is dead. A live capture leaves it unspent; the settle door clears it.
    const priorIntentId = booking.payment?.stripePaymentIntentId ?? null;
    const retired =
      booking.creditElectionCents != null && booking.payment && priorIntentId &&
      (booking.status === "DRAFT" || booking.status === "PAYMENT_PENDING")
        ? await retireCardIntentBeforeElection({
            paymentIntentId: priorIntentId,
            paymentStatus: booking.payment.status,
            bookingId: booking.id,
            door: "card-pay-step",
          })
        : null;
    if (retired === "unconfirmed") {
      return NextResponse.json(CREDIT_ELECTION_NOT_APPLIED_BODIES.cancelUnconfirmed, { status: 409 });
    }
    const retiredIntentId = retired === "retired" ? priorIntentId : null;

    // This is the point at which a draft becomes a real, capacity-holding,
    // payable booking — so it is also the point at which the member's stored
    // credit election is honoured (#2265) and, if nothing is left to pay, the
    // point at which the booking settles at $0.
    //
    // Everything runs in ONE transaction under the #1881 two-tier lock
    // protocol: the global booking/money lock(1) first, then the booking's
    // per-lodge capacity lock, then (inside the election consumer) the
    // per-member credit-ledger lock. That order is global -> lodge -> member,
    // the same order every other two-lock writer uses, so it is deadlock-free
    // against cancel, capture, settlement and the per-lodge creators. Without
    // lock(1) this transaction did not mutually exclude a concurrent cancel,
    // and its status writes could resurrect a just-cancelled booking.
    //
    // The PAYMENT_PENDING arm of the condition is not redundant: a booking that
    // tripped the no-adult rule is created in AWAITING_REVIEW and is released
    // to PAYMENT_PENDING by an admin approval, never passing through DRAFT
    // here. Its election is consumed on this, its first pay attempt — and
    // because that arm can now settle the booking at $0, it claims capacity
    // like every other settle path (honouring a persisted override, #1771)
    // instead of settling blind.
    const runsDraftTransition =
      (booking.status === "DRAFT" ||
        (booking.status === "PAYMENT_PENDING" &&
          booking.creditElectionCents != null)) &&
      retired !== "notCancellable";
    // #4660: a $0 settle below confirms the booking and posts its R01 from
    // this context, resolved before the transaction opens (`INV-LOCK-004`).
    const journal = runsDraftTransition ? await resolveBookingMoneyPostingContext() : null;
    const draftTransition =
      runsDraftTransition && journal
        ? await prisma.$transaction(async (tx) => {
            // Two-tier lock protocol (#1881): global booking/money lock first,
            // then the per-lodge capacity lock. The booking's lodge cannot
            // change, so reading it for lock-key selection is safe.
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
            const bookingLodgeId =
              booking.lodgeId ?? (await getDefaultLodgeId(tx));
            await acquireLodgeCapacityLock(tx, bookingLodgeId);

            // Re-read under the locks; every status, capacity and money
            // decision below consumes ONLY this post-lock snapshot. The
            // pre-transaction `booking` read held no lock at all.
            const freshBooking = await tx.booking.findUnique({
              where: { id: bookingId },
              include: {
                guests: { include: { nights: true } }, // per-night sets (issue #713)
                // #3750: a change fee recorded on the payment is owed too.
                payment: { select: { changeFeeCents: true } },
              },
            });

            if (!freshBooking) {
              throw new PaymentIntentConflictError();
            }

            let previousRange: { checkIn: Date; checkOut: Date } | null = null;

            if (booking.status === "DRAFT") {
              // For DRAFT bookings: preflight capacity and transition to
              // PAYMENT_PENDING before charging. Payment success performs the
              // final capacity claim.
              if (freshBooking.status !== BookingStatus.DRAFT) {
                throw new PaymentIntentConflictError();
              }

              // #2266: the review invariant, CHECKED, not just stated — a
              // review-flagged booking is created in (or edit-parked to)
              // AWAITING_REVIEW and only an admin approval releases it toward
              // payment, so a DRAFT with an unresolved review must never
              // advance. Fail closed on any non-APPROVED review state.
              if (openReviewBlocksNewPayment(freshBooking)) {
                throw new PaymentIntentReviewPendingError();
              }

              const capacity = await checkCapacityForGuestRanges(
                bookingLodgeId,
                freshBooking.checkIn,
                freshBooking.checkOut,
                freshBooking.guests,
                bookingId,
                tx
              );

              // DRAFT-scoped exemption (#1771): this re-check runs only while the
              // booking is DRAFT, and a DRAFT can never carry a persisted capacity
              // override (#1767 blocks save-as-draft over capacity), so
              // bookingHasCapacityOverride would always be false here — honouring it
              // would be dead code. See docs/CAPACITY_MODEL.md.
              if (!capacity.available) {
                throw new PaymentIntentCapacityError();
              }

              // Status-guarded transition DRAFT -> PAYMENT_PENDING.
              const advanced = await tx.booking.updateMany({
                where: { id: bookingId, status: BookingStatus.DRAFT },
                data: {
                  status: BookingStatus.PAYMENT_PENDING,
                  draftExpiresAt: null,
                },
              });
              if (advanced.count === 0) {
                throw new PaymentIntentConflictError();
              }
              previousRange = {
                checkIn: freshBooking.checkIn,
                checkOut: freshBooking.checkOut,
              };
            } else {
              // Already-PAYMENT_PENDING arm: a booking an admin released from
              // review. This arm can settle the booking at $0 below, which is a
              // terminal money decision, so it re-checks capacity exactly like
              // every other settle path (markBookingPaymentSucceeded, the
              // payment links, the Internet Banking switch) rather than
              // settling on trust.
              if (freshBooking.status !== BookingStatus.PAYMENT_PENDING) {
                throw new PaymentIntentConflictError();
              }
              // ALP-1276 (`INV-MOD-013`): before any stored credit is spent.
              if (openReviewBlocksNewPayment(freshBooking)) {
                throw new PaymentIntentReviewPendingError();
              }

              const capacity = await checkCapacityForGuestRanges(
                bookingLodgeId,
                freshBooking.checkIn,
                freshBooking.checkOut,
                freshBooking.guests,
                bookingId,
                tx
              );

              if (!capacity.available && bookingHasCapacityOverride(freshBooking)) {
                // Persisted capacity override (#1771): a released
                // AWAITING_REVIEW booking CAN carry one, unlike a DRAFT. It was
                // deliberately admitted above the ceiling, so settle it rather
                // than refuse — the same carve-out every other settle path makes.
                logger.info(
                  { bookingId },
                  "Paying an over-capacity booking with a persisted capacity override (#1771); skipping the capacity block"
                );
              }
              if (!capacity.available && !bookingHasCapacityOverride(freshBooking)) {
                // Refuse honestly. Nothing has been charged and nothing has been
                // consumed, so — unlike markBookingPaymentSucceeded, which is
                // cleaning up after a real capture — there is no reason to
                // cancel or refund the booking: a 409 is the whole answer.
                throw new PaymentIntentCapacityError();
              }
            }

            // #3864: under the locks, no intent but the one retired above (say,
            // one a stale tab minted since) may be live beside the spend.
            const lockedPayment =
              freshBooking.creditElectionCents == null
                ? null
                : await tx.payment.findUnique({
                    where: { bookingId },
                    select: { stripePaymentIntentId: true },
                  });
            const lockedIntentId = lockedPayment?.stripePaymentIntentId;
            if (lockedIntentId && lockedIntentId !== retiredIntentId) {
              throw new CreditElectionIntentConflictError();
            }

            // #2265 — honour the election the member made when they saved the
            // draft. Clamps to the live balance and the outstanding price, and
            // reports any shortfall rather than quietly applying less.
            //
            // Deliberately AFTER the capacity decision above: a refusal must
            // leave the election intact so the member can pay once beds free
            // up. The throw would roll the transaction back anyway, but the
            // ordering means the property does not depend on that.
            const creditElection = await consumeStoredCreditElection(tx, {
              format,
              bookingId, journal: journal ?? undefined,
            });

            // Nothing left to pay? Settle here, in the same transaction that
            // advanced the booking, through the same zero-dollar shape
            // booking-create and the modification engine use.
            //
            // This covers more than a fully-covering election. A draft can be
            // repriced to $0 between the member rendering the pay step and
            // clicking it (a promo, an admin edit, a membership change), and a
            // booking can already be fully covered by credit applied elsewhere.
            // Deciding it INSIDE the transaction is the point: the old code
            // committed DRAFT -> PAYMENT_PENDING first and only then hit the
            // "<= 0 effective price" guard below, which 400s — leaving the
            // member with a booking that had left DRAFT and could never be paid.
            // #3991: the one read (ledger credit, recorded fee), under this tx.
            const { owedCents: settledEffectivePriceCents, appliedCreditCents } =
              await readBookingAmountOwed(freshBooking, tx);

            let superseded: SupersededPrimaryPaymentIntent[] = [];
            let settledAtZero = false;
            if (settledEffectivePriceCents <= 0) {
              const settled = await settleFullyCreditCoveredBooking(tx, {
                bookingId,
                appliedCreditCents,
                journal,
              });
              superseded = settled.supersededPrimaryPaymentIntents;
              settledAtZero = true;
            }

            // Reconcile once, against the final status, so a booking that went
            // straight from DRAFT to PAID is allocated exactly once. The
            // released-review arm reconciles too when it settles: it moved
            // PAYMENT_PENDING -> PAID, and every other path that claims PAID
            // reconciles on that claim (markBookingPaymentSucceeded does it
            // immediately after its own guarded claim). An arm that changed no
            // status has nothing to reconcile.
            if (previousRange || settledAtZero) {
              await reconcileBedAllocationsForBookingWithLodgeLockHeld({
                bookingId,
                db: tx,
                previousRange: previousRange ?? {
                  checkIn: freshBooking.checkIn,
                  checkOut: freshBooking.checkOut,
                },
              });
            }

            return {
              creditElection,
              superseded,
              settledAtZero,
              // Post-lock price, so the confirmation email quotes what the
              // booking was actually worth at settlement rather than the
              // pre-transaction snapshot.
              finalPriceCents: freshBooking.finalPriceCents,
            };
          }, LOCK1_HOLDER_TRANSACTION_BUDGET)
        : null;

    // The admin alert for review-flagged bookings is sent once at
    // creation time. Re-alerting here would double up.

    const creditElection = draftTransition?.creditElection ?? null;

    if (draftTransition?.settledAtZero) {
      // #2576 §9: `settleFullyCreditCoveredBooking` queued the bounded hosting
      // re-evaluation with its PAID claim. Drain it first, so a booking that
      // confirmed without cover reaches the officer queue before the confirmation
      // email goes out. Best-effort; the cron sweep is the authority.
      await settleHostingCoverageAfterCommit({ bookingId: booking.id });

      // Post-commit side effects for the $0 settlement, mirroring the
      // fully-credit-covered branch of booking-create and the $0 confirm-draft
      // route: the durable lifecycle event, the member's confirmation email,
      // and the Xero invoice. Each is best-effort and must never fail the
      // (already committed) settlement.
      await recordBookingEvent({
        bookingId: booking.id,
        type: BookingEventType.MEMBER_PAID,
        actorMemberId: session.user.id,
        amountCents: 0,
      }).catch((err) =>
        logger.error(
          { err, bookingId: booking.id },
          "Failed to record MEMBER_PAID event for credit-covered booking",
        ),
      );

      // #3826: every code the booking carries (one per code).
      const promoRedemptions = await prisma.promoRedemption.findMany({
        where: { bookingId: booking.id },
        include: { promoCode: true },
      });
      sendBookingConfirmedEmail(
        { bookingId: booking.id, recipientMemberId: bookingOwner(booking).memberId },
        bookingOwner(booking).member.email,
        bookingOwner(booking).member.firstName,
        booking.checkIn,
        booking.checkOut,
        booking.guests.length,
        draftTransition.finalPriceCents,
        format,
        {
          lodgeId: booking.lodgeId,
          ...bookingPromoEmailFields({
            discountCents: booking.discountCents,
            promoAdjustmentCents: booking.promoAdjustmentCents,
            promoRedemptions,
          }),
        },
      ).catch((err) =>
        logger.error(
          { err, bookingId: booking.id },
          "Failed to send confirmation email for credit-covered booking",
        ),
      );

      // Best-effort like the rest: the settlement is already committed, so a
      // queueing failure must be logged, not turned into a 500 that tells the
      // member their paid booking failed.
      await queueXeroInvoiceForPaidBooking({
        bookingId: booking.id,
        createdByMemberId: session.user.id,
      }).catch((err) =>
        logger.error(
          { err, bookingId: booking.id },
          "Failed to queue Xero invoice for credit-covered booking",
        ),
      );

      await drainSupersededPrimaryIntents({
        bookingId: booking.id,
        supersededPrimaryPaymentIntents: draftTransition?.superseded ?? [],
      });

      return NextResponse.json({
        alreadyPaid: true,
        status: BookingStatus.PAID,
        creditElection,
      });
    }

    // #1641 — the member may have applied account credit at booking-create (the
    // credit was consumed into the BOOKING_APPLIED ledger there). The card charge
    // must be the credit-reduced EFFECTIVE amount, not the full finalPriceCents, or
    // the member double-pays by the applied slice. Derive the applied total from the
    // ledger (the authoritative source; the booking row keeps the full price) and
    // mint / reconcile every intent against the effective amount.
    // #3750/#3991: through the one read, so a change fee recorded on an unpaid
    // booking's payment is collected with the rest.
    const { owedCents: effectivePriceCents, appliedCreditCents } =
      await readBookingAmountOwed(booking);

    // A fully credit-covered booking is confirmed at $0 by the booking-create
    // zero-dollar path before any intent is ever requested; it never legitimately
    // reaches this route. Guard defensively rather than mint a $0 Stripe intent
    // (Stripe rejects those) — do NOT invent a new zero-payment shape here.
    //
    // #2265 — this guard no longer strands anything. Every booking the pay
    // transaction above touched (a DRAFT, or a PAYMENT_PENDING booking with an
    // outstanding election) had its zero case decided INSIDE that transaction
    // and settled at $0 there, so reaching this line means the booking was
    // already in a payable status and was never advanced by this request.
    if (effectivePriceCents <= 0) {
      return NextResponse.json(
        { error: "Fully credit-covered bookings do not take card payment." },
        { status: 400 }
      );
    }

    // #1976 — a split parent (member/non-member party, #738) is priced on the
    // member subset only; its non-member guests live on a provisional child
    // booking that is charged closer to the stay, NOT today. So the intent
    // amount (effectivePriceCents) is the member portion, and the member must
    // see THAT figure at the pay step, not the full party total the wizard
    // computed. Surface the split shape and the deferred guest portion (the
    // child's own server-priced finalPriceCents) so the client renders "charged
    // today" from the server intent rather than client arithmetic. Read-only
    // describe: returns null for a non-split booking (single, all-member, or the
    // flagged whole-party hold), which leaves the response non-split-shaped.
    const provisionalChild = await getProvisionalNonMemberChildSummary({
      id: booking.id,
      memberId: bookingOwner(booking).memberId,
    });
    const splitPaymentMeta = {
      isSplit: provisionalChild !== null,
      deferredGuestAmountCents: provisionalChild?.deferredAmountCents ?? null,
    };

    // Reuse or reconcile an existing PaymentIntent before creating a new one.
    // #1765 — set to the refunded intent's id when the pointed-to intent turns
    // out to be refund history; the block then falls through to mint a fresh
    // repay intent instead of reconciling or reusing.
    let repaySupersededIntentId: string | null = null;
    // #4300: the pointed capture is the superseded machinery's (said beside the fresh secret).
    let supersededCapture = false;
    let reuseRefusal: "mint" | "wait" | null = null;
    // ALP-1276 (`INV-MOD-013`): a card payment already taken is recorded below,
    // but no intent is reused, replaced or minted while the review is open.
    const reviewBlocksPayment = openReviewBlocksNewPayment(booking);
    if (booking.payment?.stripePaymentIntentId) {
      const existingIntent = await getPaymentIntent(booking.payment.stripePaymentIntentId);

      if (reviewBlocksPayment && existingIntent.status !== "succeeded") {
        return NextResponse.json({ ...openReviewPaymentRefusal(existingIntent, false), creditElection }, { status: 409 });
      }
      if (existingIntent.status === "succeeded") {
        // Stripe has established a successful card transaction. Arm the
        // no-retry recovery before the fallible local refund discriminator;
        // until that lookup succeeds we cannot truthfully call it paid OR
        // refunded.
        succeededPaymentIntentObserved = true;
        // #1765 — refund history or a crashed-webhook capture? Stripe cannot
        // tell (a refunded intent stays "succeeded"); the local ledger can.
        const refundedHistory = await isRefundedPaymentIntentHistory({
          paymentIntentId: existingIntent.id,
          paymentStatus: booking.payment.status,
        });
        // #4300 (`INV-PAY-138`): a superseded intent's capture is repaid like refund history.
        supersededCapture = !refundedHistory && (await queueSupersededPaymentIntentRefundRecovery(existingIntent));

        if (!refundedHistory && !supersededCapture) {
          receivedPaymentIntentId = existingIntent.id;
          let reconciliation: Awaited<ReturnType<typeof markBookingPaymentSucceeded>> | null = null; // #5433: null, nothing settled here
          if (booking.payment.status !== "SUCCEEDED") {
            reconciliation = await markBookingPaymentSucceeded({
      capturedAt: receiptCaptureTime(existingIntent),
              format,
              bookingId: booking.id,
              paymentIntentId: existingIntent.id,
              amountCents: existingIntent.amount,
              paymentMethodId: getStripePaymentMethodId(existingIntent),
              owesPaidConfirmation: true, // #5433: the missed webhook, arriving later, finds the booking paid and sends nothing
            });
            if (
              reconciliation.outcome === "cancelled_refunded" ||
              reconciliation.outcome === "cancelled_refund_failed"
            ) {
              return NextResponse.json(
                {
                  error:
                    "Payment succeeded, but lodge capacity is no longer available for this booking.",
                  status: BookingStatus.CANCELLED,
                  refunded: reconciliation.outcome === "cancelled_refunded",
                  capacityRefund: reconciliation.capacityRefund,
                },
                { status: 409 }
              );
            }
            // #4300: the settle's own check under lock(1) found it superseded.
            if (reconciliation.outcome === "superseded_capture") {
              return NextResponse.json({ ...SUPERSEDED_CARD_PAYMENT_REFUNDING_BODY, creditElection }, { status: 409 });
            }
          }

          await queueInvoiceAndDeliverPaidConfirmation(reconciliation, { bookingId: booking.id, format, job: "create-payment-intent", // #5433: invoice, then confirmation
            queueInvoice: () => queueXeroInvoiceForPaidBooking({ bookingId: booking.id, createdByMemberId: session.user.id }) });

          return NextResponse.json({
            alreadyPaid: true,
            // #2265 — this recovery path is reachable AFTER an election was
            // consumed above (an admin payment link or saved-card charge can
            // have minted and captured an intent against a PAYMENT_PENDING
            // booking that still carried one). The member is owed the same
            // account of what happened to their credit here as on every other
            // exit; null when this request consumed nothing.
            creditElection,
          });
        }

        // The local ledger has now authoritatively proved that this succeeded
        // intent was refunded (or, #4300, is being). Any later failure belongs to the new repayment
        // attempt, so it must retain the ordinary initialization retry contract
        // instead of being misreported as an unknown existing card transaction.
        succeededPaymentIntentObserved = false;

        // Refund history (#1765): the succeeded-then-refunded intent is
        // settlement history, not a recoverable payment — reconciling it would
        // re-admit the stale amount (or settle the booking at zero net cash
        // when the price never changed). Leave the refunded transaction
        // immutable, keep the pointer for idempotency-key derivation below,
        // and fall through to mint a fresh card-entry intent at the current
        // effective price. The cancellation queue below only selects
        // PENDING/PROCESSING transactions, so it cannot touch this succeeded
        // (refunded) intent; it runs to sweep any older in-flight primary
        // intent stranded at a wrong amount (#1161).
        repaySupersededIntentId = existingIntent.id;
        await queueSupersededPrimaryIntentCancellations(prisma, {
          bookingId: booking.id,
          paymentId: booking.payment.id,
          newFinalPriceCents: effectivePriceCents,
        });
      } else if (intentCurrencyDiffers(existingIntent, format) && staleIntentAction(existingIntent) === "in_flight") {
        // #3567: an old-currency intent still processing is never superseded (no double charge).
        return NextResponse.json({ ...PAYMENT_PROCESSING_BODY, creditElection }, { status: 409 });
      } else if (
        existingIntent.status !== "canceled" &&
        // #3567: an intent minted in another currency is superseded like a stale amount.
        (existingIntent.amount !== effectivePriceCents || intentCurrencyDiffers(existingIntent, format))
      ) {
        // The booking was modified after this intent was minted (#1161), or the
        // intent predates the #1641 effective-price fix (a legacy full-price
        // intent): handing back its client_secret would let Stripe capture the
        // wrong total and strand the booking in webhook reconciliation. Queue the
        // stale intent's cancellation and fall through to mint a fresh one at the
        // current effective price (this also corrects a not-yet-paid legacy
        // booking forward to the effective amount).
        if (booking.payment) {
          await queueSupersededPrimaryIntentCancellations(prisma, {
            bookingId: booking.id,
            paymentId: booking.payment.id,
            newFinalPriceCents: effectivePriceCents,
            ...(intentCurrencyDiffers(existingIntent, format) ? { wrongCurrencyPaymentIntentId: existingIntent.id } : {}),
          });
        }
      } else if ((reuseRefusal = await supersededIntentReuseRefusal(prisma, existingIntent)) !== null) {
        // #4300 (`INV-PAY-138`): never hand a superseded intent out again; mint fresh, or wait while it is paid.
        if (reuseRefusal === "wait") return NextResponse.json({ ...SUPERSEDED_PAYMENT_PROCESSING_BODY, creditElection }, { status: 409 });
      } else if (existingIntent.client_secret && existingIntent.status !== "canceled") {
        // #5470 case (b): the member completes this intent themselves, so an officer's "do not notify" no longer holds for it.
        if (intentAwaitsMember(existingIntent)) await handPaidConfirmationToMember(prisma, { stripePaymentIntentId: existingIntent.id });
        return NextResponse.json({
          clientSecret: existingIntent.client_secret,
          paymentIntentId: existingIntent.id,
          // #1976 — the amount actually charged today is the reused intent's
          // own amount (server-authoritative, equal to effectivePriceCents on
          // this reuse branch). Render "charged today" from this, not client
          // arithmetic.
          chargedAmountCents: existingIntent.amount,
          ...splitPaymentMeta,
          // #2265 — null unless this request consumed a stored election. The
          // pay wrapper (#4943) discloses the applied amount and any shortfall.
          creditElection,
        });
      }
    }

    if (reviewBlocksPayment) return NextResponse.json({ ...openReviewPaymentRefusal(null, supersededCapture), creditElection }, { status: 409 });
    // #99: below the card minimum, refused before the customer lookup or any mint.
    if (localChargeRefusal(format, effectivePriceCents) instanceof BelowStripeMinimumError) return NextResponse.json({ ...BELOW_STRIPE_MINIMUM_MEMBER_BODY, creditElection }, { status: 409 });
    // Find or create Stripe customer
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

    // Create the PaymentIntent at the credit-reduced effective amount (#1641).
    // #1765 — a repay mint may not re-derive the standard key: the pointer
    // still holds the refunded intent (and clearing it would re-derive the
    // original "_initial" key), and Stripe hard-errors when a key is reused
    // with different params inside its ~24h idempotency window. Key the repay
    // mint by the refunded intent it supersedes: stable across same-generation
    // retries (the pointer only moves once the repay mint commits a newer
    // PRIMARY transaction) and unique per generation (each generation
    // supersedes a different intent), while the "repay" segment keeps it
    // disjoint from every non-repay key.
    const paymentIntent = await createPaymentIntent({
      format,
      amountCents: effectivePriceCents,
      customerId: customer.id,
      metadata: {
        bookingId: booking.id,
        // #3369: a school's intent names its organisation. See
        // `bookingOwnerProviderMetadata`.
        ...bookingOwnerProviderMetadata(booking),
      },
      // #3864 (and #4300 for the repay key): the amount and currency are in the key, so two tabs minting
      // different amounts off one pointer each get their own intent rather than
      // Stripe's idempotency_error (a 500); a retry of the same mint replays.
      idempotencyKey: repaySupersededIntentId
        ? `pi_${booking.id}_repay_${repaySupersededIntentId}_${effectivePriceCents}_${stripeChargeCurrency(format)}`
        : `pi_${booking.id}_${booking.payment?.stripePaymentIntentId ?? "initial"}_${effectivePriceCents}_${stripeChargeCurrency(format)}`,
    });

    // #3638 (`INV-PAY-102`) — attach under lock(1), after re-reading the
    // payment's source and the booking's status: a switch to Internet Banking
    // (or a cancel) that committed while the intent was being minted is seen
    // there, and the new intent is refused and cancelled rather than handed
    // to the browser. The shared helper explains the race both card doors
    // close with it.
    //
    // The Payment mirrors the effective split so the invariant
    // `amountCents + creditAppliedCents = finalPriceCents` holds (#1641). The
    // update branch also corrects a not-yet-paid legacy full-price payment
    // forward to the effective amount when a fresh intent is minted here.
    const attached = await attachMintedCardIntent({
      bookingId: booking.id,
      paymentIntentId: paymentIntent.id,
      payableStatuses: IMMEDIATE_PAYMENT_BOOKING_STATUSES,
      paymentCreate: {
        amountCents: effectivePriceCents,
        creditAppliedCents: appliedCreditCents,
        stripeCustomerId: customer.id,
      },
      paymentUpdate: {
        amountCents: effectivePriceCents,
        creditAppliedCents: appliedCreditCents,
        stripeCustomerId: customer.id,
      },
      transaction: {
        amountCents: effectivePriceCents,
        reason: repaySupersededIntentId
          ? "repay_after_refund"
          : "primary_booking_payment",
        stripeCustomerId: customer.id,
      },
    });

    if (attached === "switchedToInternetBanking") {
      return switchedToInternetBankingResponse();
    }
    if (attached === "notPayable") {
      return NextResponse.json(
        {
          error:
            "This booking is no longer payable. Reload the booking and try again.",
        },
        { status: 409 }
      );
    }

    return NextResponse.json({
      clientSecret: paymentIntent.client_secret,
      paymentIntentId: paymentIntent.id,
      // #1976 — the freshly minted intent charges the credit-reduced member
      // portion (effectivePriceCents). Return it so the pay step displays the
      // real charge from the server, plus the deferred guest portion for a
      // split so the member reads a coherent "charged today / charged later"
      // story instead of the full party total.
      chargedAmountCents: effectivePriceCents,
      ...splitPaymentMeta,
      // #2265 — the outcome of the stored credit election consumed above (null
      // when the booking carried none). The member asked for this credit when
      // they saved the draft, so the pay step must be able to say what actually
      // happened to it, including a clamp forced by a changed balance or price.
      creditElection,
      // #4300: the member's earlier capture is going back to the card.
      ...(supersededCapture ? { previousPaymentRefunding: true } : {}),
    });
  } catch (error) {
    const hostingRetry = hostingCoverageParticipantRetryResponse(
      error,
      receivedPaymentIntentId
          ? {
            paymentReceived: true,
            finalisationPending: true,
          }
        : succeededPaymentIntentObserved
          ? {
              existingCardTransactionFound: true,
              paymentStatusUnconfirmed: true,
            }
        : undefined,
    );
    if (hostingRetry) return hostingRetry;
    logger.error({ err: error }, "Error creating payment intent");
    if (receivedPaymentIntentId) {
      // Stripe is authoritative for capture. Any non-participant error after
      // that fact was observed leaves the browser unable to distinguish a
      // rolled-back reconciliation from one that committed before a later
      // local failure. Never send the member back to a payment form or claim
      // finalisation is definitely pending; require a fresh status read.
      return NextResponse.json(PAYMENT_RECEIVED_STATUS_UNCONFIRMED_BODY, {
        status: 409,
      });
    }
    if (succeededPaymentIntentObserved) {
      return NextResponse.json(
        EXISTING_CARD_TRANSACTION_STATUS_UNCONFIRMED_BODY,
        { status: 409 },
      );
    }
    // After the captured-payment answers above. The pay step commits its draft
    // transition, queues stale-intent cancellations and mints an intent before
    // the lock(1) attach, so an earlier step may have landed (INV-LOCK-006).
    const contended = transactionContendedResponse(
      error,
      "Payment intent creation contended for the lock(1) budget",
      { message: TRANSACTION_CONTENDED_STATUS_CHECK_MESSAGE },
    );
    if (contended) return contended;
    // The pay transaction's capacity refusal and its status-conflict bail both
    // carry an intentionally user-facing message; keep them (and their 409).
    // Every other unexpected error gets the fixed generic message so internal
    // detail (Prisma constraint names, connection strings, ...) never reaches
    // the client (#1888).
    if (error instanceof CreditElectionIntentConflictError) {
      return NextResponse.json(CREDIT_ELECTION_NOT_APPLIED_BODIES.otherPaymentStarted, { status: 409 });
    }
    if (
      error instanceof PaymentIntentCapacityError ||
      error instanceof PaymentIntentConflictError ||
      error instanceof PaymentIntentReviewPendingError
    ) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    // The $0 settlement lost its status-guarded claim: a concurrent cancel got
    // there first and the whole transaction rolled back (including the credit
    // application), so nothing was settled and nothing was spent.
    // #3567 (currency) and #99 (minimum): refused locally; nothing was charged.
    if (isLocalChargeRefusal(error)) return NextResponse.json(error instanceof BelowStripeMinimumError ? BELOW_STRIPE_MINIMUM_MEMBER_BODY : { error: CURRENCY_REFUSED }, { status: 409 });
    if (error instanceof CreditCoveredSettlementConflictError) {
      return NextResponse.json(
        {
          error:
            "This booking is no longer payable. Reload the booking and try again.",
        },
        { status: 409 }
      );
    }
    return NextResponse.json(
      { error: "Failed to create payment intent" },
      { status: 500 }
    );
  }
}
