import { NextRequest, NextResponse } from "next/server";
import { bookingAmountOwedCents, bookingWorthCents } from "@/lib/booking-payment-state";
import {
  BookingStatus,
  CreditType,
  PaymentSource,
  PaymentStatus,
} from "@prisma/client";
import { bookingOwner } from "@/lib/booking-owner";
import { clubTodayDateOnlyInstant } from "@/lib/club-time/server";
import { getDefaultLodgeId } from "@/lib/lodges";
import { openReviewBlocksNewPayment } from "@/lib/booking-review";
import { openReviewPaymentRefusal } from "@/lib/open-review-payment-refusal";
import { prisma } from "@/lib/prisma";
import { staleIntentAction } from "@/lib/stale-intent-action";
import { supersededMachineryOwnsCapture } from "@/lib/superseded-capture-ownership";
import { auth } from "@/lib/auth";
import { refuseWhilePreviewing } from "@/lib/admin-preview-refusal";
import { requireActiveSessionUser } from "@/lib/session-guards";
import { parseJsonRequestBody } from "@/lib/api-json";
import { CreatePaymentIntentSchema } from "@/types/payments";
import {
  canCreateImmediatePaymentIntent,
  isSwitchableToInternetBanking,
} from "@/lib/booking-payment-flow";
import {
  acquireLodgeCapacityLock,
  checkCapacityForGuestRanges,
} from "@/lib/capacity";
import { bookingHasCapacityOverride } from "@/lib/booking-status";
import { settleHostingCoverageAfterCommit } from "@/lib/adult-member-hosting-coverage-drain";
import {
  HOSTING_COVERAGE_RETRY_BODY,
  isHostingCoverageParticipantRetry,
} from "@/lib/adult-member-hosting-queue-participants";
import { enqueueOwnHostingCoverageReevaluation } from "@/lib/adult-member-hosting-review";
import { reconcileBedAllocationsForBookingWithLodgeLockHeld } from "@/lib/bed-allocation-lifecycle";
import { loadEffectiveModuleFlags } from "@/lib/module-settings";
import { buildInternetBankingPaymentReference } from "@/lib/booking-payment-methods";
import {
  buildInternetBankingHoldUntil,
  checkInternetBankingLeadTime,
  loadInternetBankingPaymentSettings,
} from "@/lib/internet-banking-settings";
import { recordInternetBankingPaymentTransaction } from "@/lib/payment-transactions";
import { postBindingCharge } from "@/lib/booking-ledger-pending-charge";
import { resolveBookingMoneyPostingContext } from "@/lib/member-money/doors";
import { isRefundedPaymentIntentHistory, retireCardIntentBeforeElection } from "@/lib/card-intent-retirement";
import {
  alreadySwitchedBody,
  isLiveSwitchState,
  queueSwitchInvoiceAfterCommit,
} from "@/lib/internet-banking-switch-replay";
import logger from "@/lib/logger";
import { getPaymentIntent } from "@/lib/stripe";
import { hasAdminAccess } from "@/lib/access-roles";
import { lockMemberCreditLedger } from "@/lib/member-credit";
import { consumeStoredCreditElection } from "@/lib/booking-credit-election";
import { clubFormatValues } from "@/lib/club-format-server";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import {
  TRANSACTION_CONTENDED_STATUS_CHECK_MESSAGE,
  transactionContendedResponse,
} from "@/lib/transaction-contended-response";

/**
 * The member's account credit leaves nothing for the invoice to ask for, so
 * there is no Internet Banking payment to make. Thrown INSIDE the transaction
 * on purpose: the rollback puts any election this request consumed straight
 * back on the booking, so the member can settle it at $0 on the card pay step
 * instead with their election untouched.
 */
class CreditCoversWholeBookingError extends Error {
  constructor() {
    super("Account credit covers this booking in full");
    this.name = "CreditCoversWholeBookingError";
  }
}

/**
 * Switch an existing card (Stripe) PAYMENT_PENDING booking to Internet Banking.
 *
 * Mirrors the booking-create Internet Banking branch for an already-created
 * booking: flips its Payment to PaymentSource.INTERNET_BANKING with a BOOKING-
 * reference, voids any open Stripe intent (else refuses, #3638), and raises + emails the Xero invoice.
 * The booking stays PAYMENT_PENDING until Xero inbound reconciliation marks it
 * PAID, exactly like a booking created with Internet Banking. Internet Banking is
 * an optional module, so this 400s when it is off.
 */
// #4365: one refusal for a booking that can no longer switch, early or under the locks.
const NOT_SWITCHABLE_BODY = { error: "This booking can no longer switch to Internet Banking." };

const CARD_PAYMENT_CANCEL_UNCONFIRMED_BODY = {
  error:
    "We couldn't confirm your card payment was cancelled, so this booking has not been switched to Internet Banking. Please try again in a few minutes.",
  code: "CARD_PAYMENT_CANCEL_UNCONFIRMED",
};

/** ALP-1276: the open-review refusal, once Stripe has said what the booking's card payment is doing. */
async function openReviewRefusalBody(payment: { id: string; stripePaymentIntentId: string | null; status: PaymentStatus } | null) {
  if (!payment?.stripePaymentIntentId) return openReviewPaymentRefusal(null, false);
  try {
    const intent = await getPaymentIntent(payment.stripePaymentIntentId);
    const refunded =
      intent.status === "succeeded" &&
      (await isRefundedPaymentIntentHistory({ paymentIntentId: intent.id, paymentStatus: payment.status }));
    if (refunded) return openReviewPaymentRefusal(null, false);
    const goingBack =
      staleIntentAction(intent) === "in_flight" &&
      (await supersededMachineryOwnsCapture(prisma, { paymentId: payment.id, paymentIntentId: intent.id }));
    return openReviewPaymentRefusal(intent, goingBack);
  } catch (err) {
    logger.error({ err }, "Could not read the card payment of a booking under review");
    return CARD_PAYMENT_CANCEL_UNCONFIRMED_BODY;
  }
}

export async function POST(request: NextRequest) {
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

  const modules = await loadEffectiveModuleFlags();
  if (!modules.xeroIntegration || !modules.internetBankingPayments) {
    return NextResponse.json(
      { error: "Internet Banking payments are not available." },
      { status: 400 }
    );
  }

  const { bookingId } = parsed.data;
  // The club's format (#3565), resolved once, before any transaction or
  // lock below — never per amount and never inside a transaction.
  const format = await clubFormatValues();
  // #4628: the journal's posting context, likewise before the transaction (`INV-LOCK-004`).
  const journal = await resolveBookingMoneyPostingContext();
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    include: {
      payment: true,
      guests: { include: { nights: true } },
    },
  });

  if (!booking) {
    return NextResponse.json({ error: "Booking not found" }, { status: 404 });
  }
  if (bookingOwner(booking).memberId !== session.user.id && !hasAdminAccess(session.user)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  if (booking.organiserSettled) {
    return NextResponse.json(
      {
        error:
          "This booking is paid by the group organiser and cannot be paid individually",
      },
      { status: 400 }
    );
  }

  const reference = buildInternetBankingPaymentReference(booking.id);

  // Already on Internet Banking → idempotent success, re-queueing the invoice
  // a live booking may still lack (`queueSwitchInvoiceAfterCommit`).
  if (booking.payment?.source === PaymentSource.INTERNET_BANKING) {
    if (!isLiveSwitchState(booking)) {
      return NextResponse.json(
        NOT_SWITCHABLE_BODY,
        { status: 409 },
      );
    }
    await queueSwitchInvoiceAfterCommit(booking.id, session.user.id);
    return NextResponse.json(alreadySwitchedBody(booking.payment, reference));
  }

  const internetBankingSettings = await loadInternetBankingPaymentSettings();
  const leadTime = checkInternetBankingLeadTime({
    checkIn: booking.checkIn,
    settings: internetBankingSettings,
    // #3123 — the club's PERSISTED zone decides the cutoff day, not the
    // container's. `booking.checkIn` is a stored `@db.Date` calendar day and
    // stays zone-free; this is the other side of that comparison, encoded on
    // the same UTC-midnight frame (`INV-DATE-026`).
    today: await clubTodayDateOnlyInstant(),
  });
  if (!leadTime.allowed) {
    return NextResponse.json(
      {
        error: leadTime.unavailableReason ?? "Internet Banking is not available for this check-in date.",
        code: "INTERNET_BANKING_CUTOFF",
        minimumDaysBeforeCheckIn: leadTime.minimumDaysBeforeCheckIn,
        checkIn: leadTime.checkIn,
      },
      { status: 400 },
    );
  }

  // ALP-1276 (`INV-MOD-013`): refused before the card intent is retired.
  if (openReviewBlocksNewPayment(booking) && booking.payment?.status !== PaymentStatus.SUCCEEDED) {
    return NextResponse.json(await openReviewRefusalBody(booking.payment), { status: 409 });
  }

  // Only an immediately-payable (charge-now) booking can switch; a saved-card
  // hold or organiser-settled / draft booking cannot. The status rule is the
  // page's own (`isSwitchableToInternetBanking`): PAYMENT_PENDING, or an
  // approved member whole-lodge booking — CONFIRMED and held, but owing its
  // whole price with no receivable yet (#4019).
  const wholeLodgeConfirmed =
    booking.status === "CONFIRMED" && booking.wholeLodgeHold === true;
  if (
    !isSwitchableToInternetBanking(booking) ||
    !canCreateImmediatePaymentIntent({
      status: booking.status,
      hasNonMembers: booking.hasNonMembers,
      organiserSettled: booking.organiserSettled,
    })
  ) {
    return NextResponse.json(
      { error: "This booking cannot switch to Internet Banking." },
      { status: 400 }
    );
  }
  if (
    bookingWorthCents({
      finalPriceCents: booking.finalPriceCents,
      changeFeeCents: booking.payment?.changeFeeCents ?? null,
    }) <= 0
  ) {
    return NextResponse.json(
      { error: "This booking has nothing to pay." },
      { status: 400 }
    );
  }
  if (booking.payment?.status === PaymentStatus.SUCCEEDED) {
    return NextResponse.json(
      { error: "This booking has already been paid." },
      { status: 400 }
    );
  }

  // #3638 — the card payment must be DEAD before an invoice can exist beside
  // it. The switch used to call the cancel and ignore the answer, so a card
  // payment that had already gone through (or was going through, or whose
  // cancel failed) survived the switch, settled the booking, and left the
  // member holding an emailed Xero invoice for the same price. Refused here,
  // before the locked transaction, so a refusal writes nothing and raises no
  // invoice. A refunded intent (#1765's repay-after-refund booking) is as dead
  // as a cancelled one. The rule: `INV-PAY-102`.
  const cancelledCardIntentId = booking.payment?.stripePaymentIntentId ?? null;
  if (cancelledCardIntentId && booking.payment) {
    const retired = await retireCardIntentBeforeElection({
      paymentIntentId: cancelledCardIntentId,
      paymentStatus: booking.payment.status,
      bookingId,
      door: "internet-banking-switch",
    });
    if (retired !== "retired") {
      return NextResponse.json(
        retired === "notCancellable"
          ? {
              error:
                "Your card payment for this booking has already gone through, so it can't be switched to Internet Banking. Refresh the page to see the latest status.",
              code: "CARD_PAYMENT_NOT_CANCELLABLE",
            }
          : CARD_PAYMENT_CANCEL_UNCONFIRMED_BODY,
        { status: 409 },
      );
    }
  }

  // #1620 §3 — preserve the payment-mirror invariant `amountCents +
  // creditAppliedCents = finalPriceCents`. The pre-switch (card-origin) payment
  // carries creditAppliedCents = 0 even though credit was consumed, so derive the
  // applied amount from the authoritative BOOKING_APPLIED ledger (NOT the stale
  // mirror) and set the IB payment to the effective amount the member now owes.
  // The invoice is reduced to this effective amount by the applied-credit
  // allocation op enqueued below (Option A: member pays effective).
  // A whole-lodge booking is already CONFIRMED and capacity-holding through
  // its exclusive hold, with no bed-hold clock by design (the approval stamps
  // no deadline onto the one booking that must not be bumped). So it takes no
  // Internet Banking bed hold and no holdUntil: the hold-expiry cron selects on
  // `internetBankingHoldSlots: true`, and this keeps it out of that sweep.
  const holdBedSlots = wholeLodgeConfirmed
    ? false
    : internetBankingSettings.holdBedSlots;
  const holdUntil = wholeLodgeConfirmed
    ? null
    : buildInternetBankingHoldUntil(internetBankingSettings);
  const paymentResult = await prisma.$transaction(async (tx) => {
    // #1881 two-tier protocol. Switching to Internet Banking with holdBedSlots
    // flips the booking to CONFIRMED (a capacity-holding status) — a net-new
    // capacity claim and a money-side-effect (the IB payment). It must take
    // BOTH locks (global lock(1) first, then the per-lodge capacity lock) and
    // re-read the booking UNDER the locks: the pre-transaction `booking`
    // snapshot was read with no lock at all, so before this the capacity check
    // and status flip consumed a stale snapshot and did not mutually exclude a
    // concurrent cancel (lock(1)) or per-lodge creator.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    const bookingLodgeId = booking.lodgeId ?? (await getDefaultLodgeId(tx));
    await acquireLodgeCapacityLock(tx, bookingLodgeId);

    // Re-read under the locks; every status/capacity decision below consumes
    // ONLY this post-lock snapshot. A concurrent cancel/modify that committed
    // during the lock wait is only visible here.
    const locked = await tx.booking.findUnique({
      where: { id: booking.id },
      include: {
        guests: { include: { nights: true } },
        // #3750: a change fee recorded on the payment is invoiced and owed too.
        payment: { select: { changeFeeCents: true } },
      },
    });
    // Lifecycle gates still win over replay: a cancelled/deleted booking must
    // never be resurrected or return an old successful switch response.
    if (!locked || !isLiveSwitchState(locked)) {
      return { type: "notSwitchable" as const };
    }
    const lockedPayment = await tx.payment.findUnique({
      where: { bookingId: booking.id },
    });
    // INV-LOCK-001/002: a switch can leave CONFIRMED or PAYMENT_PENDING
    // unchanged. Source, not a status change, is the idempotence claim. Read it
    // under the existing locks BEFORE credit, hold, invoice or receipt writes.
    if (lockedPayment?.source === PaymentSource.INTERNET_BANKING) {
      return { type: "alreadyInternetBanking" as const, payment: lockedPayment };
    }
    if (locked.status !== booking.status || !isSwitchableToInternetBanking(locked)) {
      return { type: "notSwitchable" as const };
    }

    // #3638 — the upsert below forgets the card intent. It may only forget the
    // one cancelled above: an intent minted while this request waited (a pay
    // page opened in another tab) is still live and still chargeable, and
    // dropping it would re-open the double collection the refusal closed.
    if (
      lockedPayment?.stripePaymentIntentId &&
      lockedPayment.stripePaymentIntentId !== cancelledCardIntentId
    ) {
      return { type: "cardPaymentStarted" as const };
    }

    // Credit writers serialize on a per-member key, not lock(1). Compose all
    // three tiers in the global -> lodge -> member order before aggregating so
    // this read cannot race an applied-credit writer.
    const creditLedgerMemberId = bookingOwner(locked).memberId;
    // #3369: the credit ledger is a MEMBER ledger and an organisation-owned
    // booking has none, so there is no key to take. Passing a null key would
    // either throw inside the helper or degenerate to a shared advisory key,
    // which is an `INV-LOCK` hazard that shows up only under concurrency.
    if (creditLedgerMemberId) {
      await lockMemberCreditLedger(creditLedgerMemberId, tx);
    }

    if (holdBedSlots) {
      const capacity = await checkCapacityForGuestRanges(
        bookingLodgeId,
        locked.checkIn,
        locked.checkOut,
        locked.guests,
        locked.id,
        tx,
      );
      if (!capacity.available && bookingHasCapacityOverride(locked)) {
        // Persisted capacity override (#1771): admitted above the ceiling by an
        // admin, so switching to Internet Banking must not report
        // capacityExceeded — fall through and hold the slots as requested.
        logger.info(
          { bookingId: booking.id },
          "Switching an over-capacity booking with a persisted capacity override (#1771) to Internet Banking; skipping the capacity block"
        );
      }
      if (!capacity.available && !bookingHasCapacityOverride(locked)) {
        return { type: "capacityExceeded" as const };
      }
    }

    // #2265 — an admin-released AWAITING_REVIEW booking can still be carrying
    // the member's stored credit election when they choose Internet Banking.
    // Consume it HERE, under the locks this transaction already holds and
    // before the invoice amount is computed, so the Xero invoice is raised for
    // what the member actually owes rather than the pre-credit price. Without
    // this the switch bypassed the election entirely: the member was invoiced
    // the full amount and their credit stayed stranded on a booking that could
    // never consume it (the card pay path is the only other consumer, and this
    // booking has left it). Deliberately after the capacity decision above —
    // a refused switch must leave the election intact.
    const creditElection = await consumeStoredCreditElection(tx, {
      format,
      bookingId: locked.id, journal,
    });

    // Recompute the payment mirror under the full lock set so a pre-lock
    // price/credit pair cannot be persisted after either side changes. The
    // aggregate is read AFTER the consumption above, so it already includes the
    // election's ledger row.
    const appliedCreditAgg = await tx.memberCredit.aggregate({
      where: { appliedToBookingId: locked.id, type: CreditType.BOOKING_APPLIED },
      _sum: { amountCents: true },
    });
    const creditAppliedCents = Math.max(
      0,
      -(appliedCreditAgg._sum.amountCents ?? 0),
    );
    const amountCents = Math.max(
      0,
      bookingAmountOwedCents({
        finalPriceCents: locked.finalPriceCents,
        changeFeeCents: locked.payment?.changeFeeCents ?? null,
        appliedCreditCents: creditAppliedCents,
      }),
    );

    // Nothing left to invoice. Raising a $0 Internet Banking invoice and asking
    // the member to bank-transfer nothing is not a payment path, and settling
    // the booking to PAID here would duplicate the card route's $0 settlement
    // in a route that is about invoices. Bail: the rollback restores the
    // election, and the member completes the booking on the pay step, which
    // settles a fully covered booking at $0 (#2265).
    if (amountCents === 0) {
      throw new CreditCoversWholeBookingError();
    }

    const payment = await tx.payment.upsert({
      where: { bookingId: booking.id },
      create: {
        bookingId: booking.id,
        amountCents,
        creditAppliedCents,
        source: PaymentSource.INTERNET_BANKING,
        reference,
        status: PaymentStatus.PENDING,
        internetBankingHoldSlots: holdBedSlots,
        internetBankingHoldUntil: holdUntil,
        internetBankingHoldReleasedAt: null,
      },
      update: {
        amountCents,
        creditAppliedCents,
        source: PaymentSource.INTERNET_BANKING,
        reference,
        status: PaymentStatus.PENDING,
        stripePaymentIntentId: null,
        internetBankingHoldSlots: holdBedSlots,
        internetBankingHoldUntil: holdUntil,
        internetBankingHoldReleasedAt: null,
      },
    });

    if (holdBedSlots) {
      // Status-guarded claim (#1881): only a still-PAYMENT_PENDING booking may
      // be claimed CONFIRMED. Under the locks count 0 cannot happen (the
      // re-read gated on it), but the guard means a concurrent cancel that
      // slipped the lock can never be clobbered back to CONFIRMED.
      const claimed = await tx.booking.updateMany({
        where: { id: booking.id, status: BookingStatus.PAYMENT_PENDING },
        data: { status: BookingStatus.CONFIRMED },
      });
      if (claimed.count === 0) {
        return { type: "notSwitchable" as const };
      }
      await reconcileBedAllocationsForBookingWithLodgeLockHeld({
        bookingId: booking.id,
        db: tx,
      });
      // #2576 §9. "Payment completion" on the owner's list: this claim confirms the
      // booking, so the hosting facts have to be re-read against it. Recorded inside
      // the transaction — under the same per-lodge capacity lock every
      // coverage-removing path takes, which is what closes the confirm-while-source-
      // removed race — and drained after commit.
      //
      // ESCALATED RATHER THAN REFUSED, deliberately, and this is the one member-
      // facing confirmation where that is right: the member is not changing the
      // party or the nights, they are choosing how to pay for a booking that already
      // exists and already holds beds. Refusing here would leave them unable to pay
      // for it, which is not one of the three actions §6 tells a member to take.
      await enqueueOwnHostingCoverageReevaluation(booking.id, tx, {
        cause: "SYSTEM_CHANGE",
      });
    }

    await recordInternetBankingPaymentTransaction({
      paymentId: payment.id,
      amountCents,
      status: PaymentStatus.PENDING,
      reference,
      reason: "internet_banking_switch_at_pay",
      store: tx,
    });
    // #4628 (R01): the invoice binds the charge from here, under lock(1) and the lodge key.
    await postBindingCharge(tx, journal, locked.id, locked.lodgeId);

    return { type: "updated" as const, payment, creditElection };
  }, LOCK1_HOLDER_TRANSACTION_BUDGET).catch((err: unknown) => {
    // The "credit covers it all" bail is signalled by a throw so the whole
    // transaction rolls back and the election goes back on the booking. Turn it
    // into an ordinary outcome here; every other error still propagates.
    if (err instanceof CreditCoversWholeBookingError) {
      return { type: "creditCoversBooking" as const };
    }
    if (isHostingCoverageParticipantRetry(err)) {
      return { type: "hostingCoverageRetry" as const };
    }
    // The card intent may already be retired above, so the member checks the
    // status rather than reading "nothing was saved" (INV-LOCK-006).
    const contended = transactionContendedResponse(
      err,
      "Internet Banking switch contended for the lock(1) budget",
      {
        message: TRANSACTION_CONTENDED_STATUS_CHECK_MESSAGE,
        context: { bookingId },
      },
    );
    if (contended) return { type: "contended" as const, response: contended };
    throw err;
  });

  if (paymentResult.type === "contended") return paymentResult.response;
  if (paymentResult.type === "hostingCoverageRetry") {
    return NextResponse.json(HOSTING_COVERAGE_RETRY_BODY, { status: 409 });
  }

  if (paymentResult.type === "creditCoversBooking") {
    return NextResponse.json(
      {
        error:
          "Your account credit covers this booking in full, so there is nothing to pay by Internet Banking. Complete it from the booking page.",
        code: "CREDIT_COVERS_BOOKING",
      },
      { status: 409 },
    );
  }

  if (paymentResult.type === "capacityExceeded") {
    return NextResponse.json(
      {
        error: "The lodge is fully booked on some of your requested dates.",
        code: "CAPACITY_EXCEEDED",
      },
      { status: 409 },
    );
  }

  if (paymentResult.type === "cardPaymentStarted") {
    // #3638: a card payment was started in another window while this request
    // waited on the locks. Nothing was written; a retry cancels that intent
    // first, so this is not the permanent refusal below.
    return NextResponse.json(
      {
        error:
          "A card payment was started for this booking in another window. Finish it there, or try switching to Internet Banking again.",
        code: "CARD_PAYMENT_STARTED",
      },
      { status: 409 },
    );
  }

  if (paymentResult.type === "notSwitchable") {
    // A concurrent cancel/modify moved the booking out of PAYMENT_PENDING while
    // we waited on the locks (#1881), or the status-guarded CONFIRMED claim
    // lost. Nothing was written; report a conflict.
    return NextResponse.json(
      NOT_SWITCHABLE_BODY,
      { status: 409 },
    );
  }

  if (paymentResult.type === "alreadyInternetBanking") {
    // Live under the locks (the gate above), so the replay re-queues too.
    await queueSwitchInvoiceAfterCommit(booking.id, session.user.id);
    return NextResponse.json(alreadySwitchedBody(paymentResult.payment, reference));
  }

  // #2576 §9: drain the re-evaluation the claim above recorded, now that the
  // confirmation has committed. Best-effort; the cron sweep is the authority.
  await settleHostingCoverageAfterCommit({ bookingId: booking.id });

  await queueSwitchInvoiceAfterCommit(booking.id, session.user.id);

  return NextResponse.json({
    reference,
    holdBedSlots,
    holdUntil,
    // #2265 — the same payload the card pay step returns, so a clamped election
    // is reported here too rather than applied in silence. Null when this
    // booking carried no outstanding election.
    creditElection: paymentResult.creditElection,
  });
}
