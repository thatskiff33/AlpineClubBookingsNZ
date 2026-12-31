/**
 * The public pay page's read model: what a `/pay/[token]` visitor is told and
 * what the link can still do. Extracted from `payment-link.ts` by
 * responsibility (#2956). Read-only apart from burning the link once the
 * booking is paid; token resolution stays in `payment-link.ts`, and the
 * wording comes from `booking-narrative.ts`, which this module only feeds.
 */
import { latestHeldRefundStatus } from "@/lib/xero-inbound/held-refund-answers";
import { BookingStatus, PaymentSource } from "@prisma/client";
import { bookingOwner } from "@/lib/booking-owner";
import { reviewReasonFor } from "@/lib/booking-review";
import { buildInternetBankingPaymentReference } from "@/lib/booking-payment-methods";
import {
  narrativePaymentTaken,
  resolveBookingNarrative,
  type BookingNarrative,
  type BookingNarrativeState,
  type NarrativeEvent,
  type ResolveBookingNarrativeInput,
} from "@/lib/booking-narrative";
import { readBookingNarrativeMoneyFacts } from "@/lib/booking-narrative-snapshot";
import { withReadOnlySnapshot } from "@/lib/read-only-snapshot";
import { readCancelledCardRefund, readCardShortfallTaskStatuses } from "@/lib/cancel-card-refund-shortfall-status";
import { bindClubTime } from "@/lib/club-time";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import logger from "@/lib/logger";
import { loadEffectiveModuleFlags } from "@/lib/module-settings";
import { INVALID_LINK_MESSAGE, isPaidLikeStatus, isPaymentLinkIssuedToOwner, loadPaymentLinkRecord, PaymentLinkError } from "@/lib/payment-link";
import { bookingPaymentTaken } from "@/lib/payment-net-collected";
import { cancellationCreditRestoreWhere } from "@/lib/member-credit-booking-rows";
import { prisma } from "@/lib/prisma";
import { clubFormatValues } from "@/lib/club-format-server";

/** The data the public page needs to actually take a payment. */
interface PaymentLinkPayable {
  checkIn: string;
  checkOut: string;
  guestCount: number;
  status: BookingStatus;
  amountCents: number;
  /**
   * The bank-transfer reference, present only when the optional Internet
   * Banking module is on. Omitted when the module is off so the public pay
   * page never offers a payment method the club hasn't enabled.
   */
  internetBankingReference?: string;
  /**
   * #3638 (`INV-PAY-102`): false when the booking has switched to Internet
   * Banking. The page then shows the bank-transfer details in place of the card
   * button, because the card door would refuse the payment anyway.
   */
  cardPaymentAvailable: boolean;
  /**
   * The link's hard expiry, ISO. The END OF THE CHECK-IN DAY in the club's
   * PERSISTED timezone (`payment-link-expiry.ts`, `INV-CONFIG-002`) — not the
   * container's, and not spelled as an abbreviation, which `INV-CONFIG-002`
   * forbids and which names one country's zone in a generic product
   * (`INV-CONFIG-001`). The pay page renders this value in that same zone.
   */
  expiresAt: string;
}

export interface PaymentLinkContext {
  state: BookingNarrativeState;
  /** Rich, plain-language wording shared with the admin booking history. */
  narrative: BookingNarrative;
  firstName: string;
  /** Present only when the booking can still be paid via this link. */
  payable: PaymentLinkPayable | null;
  /** True when the page should offer the "email me a fresh link" action. */
  canRequestFreshLink: boolean;
  /**
   * Name of the lodge THIS booking is at (#2919), so the public pay page's
   * confirmation copy names the right property in a multi-lodge club instead of
   * falling back to the club's default lodge. Single-lodge clubs see no change.
   */
  lodgeName: string;
}

/**
 * Build the public payment page context for a raw token. Resolves the booking's
 * narrative from its durable events so guests see the same wording as admins,
 * bar the officer's review note (`isPaymentLinkIssuedToOwner`), for every state
 * — payable, expired-but-payable, paid, bumped, cancelled, declined — never a
 * generic error. Marks the link used (idempotently) once the
 * booking is paid/completed so it cannot be replayed.
 */
export async function getPaymentLinkContext(
  token: string,
): Promise<PaymentLinkContext> {
  // The club's format (#3565), resolved once, before any transaction or
  // lock below — never per amount and never inside a transaction.
  const format = await clubFormatValues();
  const link = await loadPaymentLinkRecord(token);
  const booking = link.booking;
  const now = new Date();

  // The narrative names the day a payment, cancellation or settlement landed
  // AT THE CLUB, so it is read in the club's persisted zone rather than the
  // container's (#3123). The runtime reader, not `clubTime()`: this module is
  // reachable from `src/instrumentation.node.ts`, where `server-only` throws at
  // import. Its stay dates are @db.Date lodge nights and take no zone.
  const club = bindClubTime(await readClubTimeZoneOutsideRequest(), format);

  // #4069 stage 2 (`INV-PAY-159`): every money fact this page states, read in
  // ONE read-only snapshot (`booking-narrative-snapshot.ts`) with the
  // cancelled-only reads beside them, so the narrative, the amount it quotes
  // and the payment it offers describe one moment. The cash cover alone
  // decides whether the money is in.
  // #3955 round 3 (`INV-PAY-119`): the amount this page quotes is what the
  // link's card intent charges — the booking's price plus a change fee
  // recorded on its payment, less applied credit — read from the one home.
  // At or below zero the narrative says there is nothing to pay, and the page
  // offers neither a payment nor a fresh link.
  // #3991: the narrative takes the whole reading (it decides on `owedCents`
  // and quotes `dueCents`); the payable figure below is the unfloored `owedCents`.
  const snapshot = await withReadOnlySnapshot(prisma, async (tx) => {
    const facts = await readBookingNarrativeMoneyFacts(tx, booking.id);
    // Gone since the link was read (a draft deleted): an invalid link, as before it.
    if (!facts) throw new PaymentLinkError(INVALID_LINK_MESSAGE, 404);
    const cancelled = facts.booking.status === BookingStatus.CANCELLED;
    return {
      facts,
      // ALP-1001: what the cancellation's restore rows gave back, by the one
      // restore rule, so a booking paid with credit says what became of it.
      cancellationRestoredCreditCents: cancelled
        ? ((await tx.memberCredit.aggregate({ where: cancellationCreditRestoreWhere(booking.id), _sum: { amountCents: true } }))
            ._sum.amountCents ?? 0)
        : 0,
      // #4097: a card cancel's shortfall parts, so the page says which are done.
      cardShortfallStatuses: cancelled ? await readCardShortfallTaskStatuses(booking.id, tx) : {},
      // ALP-1230 (`INV-PAY-194`): where a refund on hold stands.
      heldRefund: cancelled ? await latestHeldRefundStatus(tx, booking.id) : undefined,
      // #4125: a card cancel's refund with no REFUNDED event - still being sent, made, or stalled;
      // #4145: closed "Paid another way", what the officer paid back.
      cancelledCardRefund: cancelled ? await readCancelledCardRefund(booking.id, tx) : {},
    };
  });
  const { facts } = snapshot;
  const { amountOwed } = facts;
  const { owedCents } = amountOwed;

  const narrativeInput = {
    club,
    // ALP-941: the one "was a payment taken?" answer, as on the booking page.
    paymentTaken: narrativePaymentTaken(bookingPaymentTaken(facts.booking), facts.booking.payment),
    cashCover: facts.cashCover,
    // This page shows no cancellation details to point a reader at.
    cancellationDetailsShown: false,
    // This page deliberately does not set `ownerCreditHidden`: it already
    // tells a link holder that credit was applied (`nothingToPayNarrative`),
    // and the outcome sentence names no amount.
    cancellationRestoredCreditCents: snapshot.cancellationRestoredCreditCents,
    cardShortfallStatuses: { ...snapshot.cardShortfallStatuses, heldRefund: snapshot.heldRefund },
    ...snapshot.cancelledCardRefund,
    booking: {
      status: facts.narrativeStatus,
      finalPriceCents: facts.booking.finalPriceCents,
      amountOwed,
      checkIn: facts.booking.checkIn,
      checkOut: facts.booking.checkOut,
      firstName: bookingOwner(booking).member.firstName,
      adminReviewStatus: facts.booking.adminReviewStatus,
      // ALP-1318: the officer's note is for the booking's owner.
      adminReviewNotes: isPaymentLinkIssuedToOwner(link) ? facts.booking.adminReviewNotes : null,
      adminReviewReason: reviewReasonFor(facts.booking, { readsNights: isPaymentLinkIssuedToOwner(link) }),
    },
    events: facts.events.map(
      (event): NarrativeEvent => ({
        type: event.type,
        occurredAt: event.occurredAt,
        amountCents: event.amountCents,
        reason: event.reason,
        snapshot: event.snapshot,
      })
    ),
    link: {
      expiresAt: link.expiresAt,
      usedAt: link.usedAt,
      revokedAt: link.revokedAt,
    },
    now,
  } satisfies ResolveBookingNarrativeInput;

  const narrative = resolveBookingNarrative(narrativeInput, format);
  const paymentState = narrative.state;

  // A paid/completed booking burns the link so it cannot be replayed. Cohort
  // G2 of #4069 (its own plan): read on the link's record, outside the
  // snapshot, and unchanged by stage 2.
  if (isPaidLikeStatus(booking.status) && !link.usedAt) {
    await prisma.paymentLink
      .update({ where: { id: link.id }, data: { usedAt: now } })
      .catch((err) =>
        logger.error({ err, paymentLinkId: link.id }, "Failed to mark payment link used")
      );
  }

  // Internet Banking is an optional module; only surface the bank-transfer
  // reference on the public pay page when the club has it enabled.
  const ibModules =
    paymentState === "payable" ? await loadEffectiveModuleFlags() : null;
  const internetBankingEnabled = Boolean(
    ibModules?.xeroIntegration && ibModules?.internetBankingPayments
  );
  // A switched booking already has its invoice: its bank-transfer details are
  // shown even if the module has since been turned off.
  const payingByInternetBanking =
    facts.booking.payment?.source === PaymentSource.INTERNET_BANKING;

  const payable: PaymentLinkPayable | null =
    paymentState === "payable"
      ? {
          checkIn: facts.booking.checkIn.toISOString(),
          checkOut: facts.booking.checkOut.toISOString(),
          guestCount: booking.guests.length,
          status: facts.booking.status,
          amountCents: owedCents,
          cardPaymentAvailable: !payingByInternetBanking,
          ...(internetBankingEnabled || payingByInternetBanking
            ? {
                internetBankingReference: buildInternetBankingPaymentReference(
                  booking.id
                ),
              }
            : {}),
          expiresAt: link.expiresAt.toISOString(),
        }
      : null;

  return {
    state: narrative.state,
    narrative,
    firstName: bookingOwner(booking).member.firstName,
    payable,
    canRequestFreshLink: paymentState === "expired_payable",
    lodgeName: booking.lodge.name,
  };
}
