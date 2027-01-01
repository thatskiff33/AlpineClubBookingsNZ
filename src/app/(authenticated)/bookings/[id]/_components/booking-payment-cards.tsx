import { additionalAskCause } from "@/lib/additional-ask-cause";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import type { BoundClubFormat } from "@/lib/club-format-bound";
import { WaitlistOfferNotes } from "@/components/waitlist-offer-notes";
import { BookingPaymentSection } from "@/components/booking-payment-section";
import { SwitchToInternetBankingButton } from "@/components/switch-to-internet-banking-button";
import { SendGuestPaymentLinkButton } from "@/components/send-guest-payment-link-button";
import { BookingAdditionalPaymentPanelMount } from "@/components/admin/booking-additional-payment-panel-mount";
import { BookingAdditionalPaymentPanel } from "@/components/admin/booking-additional-payment-panel";
import { additionalPaymentEpisodeStartedAt } from "@/lib/additional-payment-chase";
import { InternetBankingPaymentCard } from "./internet-banking-payment-card";
import { ConfirmDraftButton } from "@/components/confirm-draft-button";
import { WaitlistOfferCard } from "@/components/waitlist-offer-card";
import { waitlistOfferAsksMembersAgain, waitlistOfferWaitsForReview } from "@/lib/booking-review";
import { getBookingPaymentMode } from "@/lib/booking-payment-flow";
import { formatDateOnly } from "@/lib/date-only";
import { WAITLIST_OFFER_HOURS } from "@/lib/waitlist";
import { isBookingOwnAmountOwed } from "@/lib/booking-status";
import { openReviewBlocksNewPayment } from "@/lib/booking-review";
import type { BookingDetailRecord } from "../_lib/load-booking-detail";
import type { BoundClubTime } from "@/lib/club-time";
import type { BookingDetailViewer } from "../_lib/booking-detail-viewer";
import type { BookingDetailEditAccess } from "../_lib/booking-detail-edit-access";
import type { BookingDetailLinkedParty } from "../_lib/booking-detail-linked-party";
import { savedCardChargeCents } from "@/lib/booking-payment-state";
import type { BookingDetailPayment } from "../_lib/booking-detail-payment";
import type { BookingDetailMessages } from "../_lib/booking-detail-messages";
import type { BookingDetailWaitlistPlace } from "../_lib/booking-detail-waitlist-position";

type BookingPaymentCardsProps = {
  booking: BookingDetailRecord;
  /**
   * #5402: the booking's place in its lodge's queue, read on this request by
   * the page (`loadBookingDetailWaitlistPosition`). `position` is null when none
   * is shown; `pausedReason` distinguishes alternate offers from a full pause.
   */
  waitlistPlace: BookingDetailWaitlistPlace;
  club: BoundClubTime;
  money: BoundClubFormat;
  viewer: BookingDetailViewer;
  access: BookingDetailEditAccess;
  party: BookingDetailLinkedParty;
  payment: BookingDetailPayment;
  messages: BookingDetailMessages;
};

function waitlistPauseCopy(reason: NonNullable<BookingDetailWaitlistPlace["pausedReason"]>, nonOwnerAdminViewer: boolean, expectsOffer: boolean) {
  if (reason === "alternates_only" && !expectsOffer) return "This lodge is closed. When it reopens, the original join time still counts.";
  if (reason === "alternates_only") {
    return nonOwnerAdminViewer
      ? "This lodge is closed. The member may still get offers at other open lodges they chose. Their original join time still counts."
      : "This lodge is closed. You may still get offers at other open lodges you chose. Your original join time still counts.";
  }
  return "Offers are paused. When they resume, the queue will use the original date and time this booking joined the waitlist.";
}

/** The member's place, then what stops an offer, or when to expect one. */
function WaitingCard({ place, officer }: { place: BookingDetailWaitlistPlace; officer: boolean }) {
  const { position, pausedReason, offerBlock } = place;
  // With every lodge blocked, no email is coming: the notes say what to do instead.
  const expectsOffer = !offerBlock || offerBlock.otherLodgeOpen;
  return (
    <Card className="border-cat1-6 bg-cat1-3">
      <CardHeader>
        <CardTitle headingLevel={2} className="text-cat1-11">On the Waitlist</CardTitle>
      </CardHeader>
      <CardContent className="space-y-2">
        {position !== null && (
          <p className="text-sm font-medium text-cat1-11">Position: #{position}</p>
        )}
        <WaitlistOfferNotes block={offerBlock} officer={officer} paused={pausedReason === "silenced"} />
        {pausedReason !== null ? (
          <p className="text-sm text-cat1-11">{waitlistPauseCopy(pausedReason, officer, expectsOffer)}</p>
        ) : expectsOffer ? (
          <p className="text-sm text-cat1-11">
            {officer
              ? `We'll email the member when a spot opens up. They'll have ${WAITLIST_OFFER_HOURS} hours to confirm the booking.`
              : `We'll email you when a spot opens up. You'll have ${WAITLIST_OFFER_HOURS} hours to confirm your booking.`}
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}

/**
 * What the confirm and payment steps were asked about: an edit to the party, dates or
 * price starts them again. Sorted, because the nights are read in no set order and a
 * new key throws away a card the payer has typed.
 */
function stayKey(booking: BookingDetailRecord): string {
  return JSON.stringify([
    booking.checkIn,
    booking.checkOut,
    booking.finalPriceCents,
    booking.guests
      .map((guest) => [guest.id, guest.firstName, guest.lastName, guest.ageTier, guest.nights.map((night) => formatDateOnly(night.stayDate)).sort()] as const)
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  ]);
}

/** Who on the party has agreed to come: a change drops the question, never an open payment form. */
const consentKey = (booking: BookingDetailRecord) =>
  booking.guests.map((guest) => `${guest.id}:${guest.consentStatus}`).sort().join();

/** What an open offer covers and costs: the nights left, with the check-in first asked for (`INV-CAP-044`). */
function waitlistOfferTerms(booking: BookingDetailRecord) {
  return {
    removedGuestCount: booking.waitlistRemovedGuestCount,
    reviewBeforePayment: waitlistOfferWaitsForReview(booking, booking.waitlistOfferedPriceCents ?? booking.finalPriceCents, booking.memberGuestReplacementPolicy, booking.offerSupervisionMode),
    membersAskedAgain: waitlistOfferAsksMembersAgain(booking, booking.memberGuestReplacementPolicy),
    checkIn: formatDateOnly(booking.checkIn),
    checkOut: formatDateOnly(booking.checkOut),
    requestedCheckIn: booking.waitlistRequestedCheckIn && formatDateOnly(booking.waitlistRequestedCheckIn),
    finalPriceCents: booking.finalPriceCents,
    offeredLodgeName: booking.waitlistOfferedLodge?.name ?? null,
    offeredPriceCents: booking.waitlistOfferedPriceCents,
  };
}

/**
 * THE PAY DOORS (#2958): the draft confirm and complete-booking cards, the
 * waitlist position and offer cards, the internet-banking instructions, the
 * guest payment-link affordance, the on-hold notice, the complete-payment and
 * save-payment-method cards, and the two additional-payment surfaces (the
 * admin panel and the owner's card). Every gate is the one the page applied —
 * owner-positive where the member's own card details are involved (#1303),
 * `nonOwnerAdminViewer` for the admin-side view (#2350). Money is only ever
 * displayed here; the routes behind each control settle it. Moved verbatim
 * from `page.tsx`.
 */
export function BookingPaymentCards({
  booking,
  waitlistPlace,
  club,
  money,
  viewer,
  access,
  party,
  payment,
  messages,
}: BookingPaymentCardsProps) {
  const {
    canManageBooking,
    isBookingOwner,
    nonOwnerAdminViewer,
    canSeeAdminTools,
    canEditFinance,
  } = viewer;
  const { isDeleted, isWaitlisted, isWaitlistOffered } = access;
  // ALP-1283 (`INV-MOD-013`): a draft waiting for an officer cannot be paid or
  // confirmed, so neither draft card shows; `BookingReviewNotices` says why.
  const isPayableDraft = access.isDraft && !openReviewBlocksNewPayment(booking);
  const { hasProvisionalChildren, provisionalChildGuestCount } = party;
  const {
    internetBankingPayment,
    canSwitchToInternetBanking,
    showGuestPaymentLinkStandalone,
    showSavePaymentMethodCard,
    showPaymentOnHoldNotice,
    showCompletePaymentCard,
    creditAppliedCents,
    showCreditApplied,
    changeFeeOwedCents,
    showAmountBreakdown,
    cardAmountDueCents,
  } = payment;
  const {
    paymentRequiredDescription,
    internetBankingPendingDescription,
    switchToInternetBankingDescription,
    switchToInternetBankingConfirmDescription,
  } = messages;
  return (
    <>
      {/* Draft booking: $0 confirm or payment to complete */}
      {canManageBooking && !isDeleted && isPayableDraft && booking.finalPriceCents === 0 && (
        <ConfirmDraftButton key={stayKey(booking)} bookingId={booking.id} consentKey={consentKey(booking)} audience={viewer.refusalAudience} />
      )}

      {/* Draft booking with non-zero price: show payment section to complete.
          Member-personal payment (Stripe card entry) — owner-only so a non-owner
          admin/officer never sees the member's save-card/confirm controls
          (#1303). The $0 ConfirmDraftButton above has no card entry and stays on
          canManageBooking. */}
      {isBookingOwner && !isDeleted && isPayableDraft && booking.finalPriceCents > 0 && (
        <Card>
          <CardHeader>
            {/* #2779 — real heading semantics on the pay door. `CardTitle`
                renders a plain <div> (src/components/ui/card.tsx), so a member
                navigating by headings never finds this card — and this is the
                one card a subscription-locked member has to reach. Marked up
                the way `roster-editor.tsx` already does it rather than as an
                <h2>: `.app-theme-scope :is(h1,h2,h3,h4)` in globals.css swaps
                real heading tags onto --font-heading, which would make this one
                card title look unlike every other card title on the page. Level
                2 sits directly under the page's single <h1> "Booking Details". */}
            <CardTitle headingLevel={2}>
              Complete Booking
            </CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-sm text-muted-foreground mb-4">
              {booking.createdBy
                ? // #2779 — the pick-up-and-pay journey. An admin saved this
                  // booking on the member's behalf; the member confirms it by
                  // paying for it, and that works even while an unpaid
                  // subscription blocks them from STARTING a booking
                  // (INV-LOCKOUT-069). Say who it came from, so the member does
                  // not read a booking they never made as somebody's mistake.
                  "The club saved this booking for you. Review the details above, then pay to confirm it."
                : "This is a saved draft. Review the details above, then confirm when you're ready to pay and finalise the booking."}
            </p>
            {booking.draftExpiresAt ? (
              // #2779 — the 72-hour draft clock. `draft-cleanup` DELETES an
              // expired draft outright (instrumentation.node.ts), so a member
              // who leaves it a week finds nothing at all. The dashboard card
              // has always shown this deadline; the page where the money is
              // actually taken did not.
              <p
                className="text-sm text-warning-11 mb-4"
                data-testid="draft-expiry-notice"
              >
                Pay by {club.instantDateTime(booking.draftExpiresAt)} or this draft
                is removed and the booking will need to be made again.
              </p>
            ) : null}
            <BookingPaymentSection
              key={stayKey(booking)} bookingId={booking.id} consentKey={consentKey(booking)}
              amountCents={booking.finalPriceCents}
              paymentMode={getBookingPaymentMode(booking)}
              showOnMount={false}
              gateDescription="Draft bookings stay editable until you explicitly continue to payment. Payment is still collected immediately once you choose to complete the booking."
              gateCtaLabel="Confirm & Continue to Payment"
            />
          </CardContent>
        </Card>
      )}

      {/* Waitlisted booking: show position */}
      {isWaitlisted && (
        <WaitingCard place={waitlistPlace} officer={nonOwnerAdminViewer} />
      )}

      {/* Waitlist offered: show confirm button with countdown */}
      {canManageBooking && isWaitlistOffered && booking.waitlistOfferExpiresAt && (
        <WaitlistOfferCard
          bookingId={booking.id}
          expiresAt={booking.waitlistOfferExpiresAt.toISOString()}
          {...waitlistOfferTerms(booking)}
        />
      )}

      {!isDeleted &&
        canManageBooking &&
        internetBankingPayment &&
        isBookingOwnAmountOwed(booking) &&
        !openReviewBlocksNewPayment(booking) && (
          <InternetBankingPaymentCard booking={booking} viewer={viewer} access={access} payment={payment} money={money} description={internetBankingPendingDescription} />
        )}

      {/* #1967: parent settled by Internet Banking with a genuine split child
          still provisional — no card on file for the guest charge, so offer
          the payment-link affordance here too (the pre-switch warning inside
          the payment card is gone once the switch has happened). */}
      {showGuestPaymentLinkStandalone && (
        <Card className="border-warning-6 bg-warning-3">
          <CardHeader>
            <CardTitle headingLevel={2} className="text-warning-11">
              Your guests still need paying for
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-2 text-sm text-warning-11">
            <p>
              You&apos;re paying for your own place by internet banking, so we
              don&apos;t have a card on file to charge for your{" "}
              {provisionalChildGuestCount} non-member guest
              {provisionalChildGuestCount === 1 ? "" : "s"} closer to your
              stay. Email yourself a secure link to pay for your guests — if a
              link was already sent, this sends a fresh one and the old link
              stops working.
            </p>
            <SendGuestPaymentLinkButton bookingId={booking.id} />
          </CardContent>
        </Card>
      )}

      {/* Provisional/on-hold booking: explain why no payment is collected yet
          (issue #777). */}
      {showPaymentOnHoldNotice && (
        <Card className="border-info-6 bg-info-3">
          <CardHeader>
            <CardTitle headingLevel={2} className="text-info-11">Payment on hold</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-sm text-info-11">
              This is a provisional booking. We&apos;ll confirm your place and
              collect payment once your guests are confirmed, closer to your
              stay.
            </p>
          </CardContent>
        </Card>
      )}

      {/* Show payment form if payment hasn't been completed (a hold with no non-members left too) */}
      {showCompletePaymentCard && (
        <Card id="payment" className="scroll-mt-20">
          <CardHeader>
            {/* Same heading semantics as the DRAFT "Complete Booking" card
                above, and for the same reason: this is the other door a member
                pays through, and the two are mutually exclusive (DRAFT is not a
                payment-owed status), so only one level-2 heading of this kind
                is ever on the page. */}
            <CardTitle headingLevel={2}>
              Complete Payment
            </CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-sm text-muted-foreground mb-4">
              {paymentRequiredDescription}
            </p>
            {showAmountBreakdown && (
              <div className="mb-4 space-y-1 rounded-md border border-success-6 bg-success-3 px-3 py-2 text-sm text-success-11">
                <div className="flex items-center justify-between">
                  <span>Booking total</span>
                  <span>{money.cents(booking.finalPriceCents)}</span>
                </div>
                {/* #3750 (#3955 review F8): a change fee owed with the price,
                    so the rows add up to the amount due. */}
                {changeFeeOwedCents > 0 && (
                  <div className="flex items-center justify-between">
                    <span>Change fee</span>
                    <span>+{money.cents(changeFeeOwedCents)}</span>
                  </div>
                )}
                {showCreditApplied && (
                  <div className="flex items-center justify-between">
                    <span>Credit applied</span>
                    <span>-{money.cents(creditAppliedCents)}</span>
                  </div>
                )}
                <div className="flex items-center justify-between font-medium">
                  <span>Amount due</span>
                  <span>{money.cents(cardAmountDueCents)}</span>
                </div>
              </div>
            )}
            <BookingPaymentSection
              key={stayKey(booking)} bookingId={booking.id} consentKey={consentKey(booking)}
              amountCents={cardAmountDueCents}
              paymentMode={getBookingPaymentMode(booking)}
            />
            {canSwitchToInternetBanking && (
              <>
                {hasProvisionalChildren ? (
                  // #1967: paying your own place by internet banking leaves no
                  // card on file for the later guest charge. Warn (do not block)
                  // and offer to email a payment link for the guest portion now,
                  // making the hedged "we'll contact you to arrange it" promise
                  // (#1942) real.
                  <div className="mt-4 space-y-2 rounded-md border border-warning-6 bg-warning-3 px-4 py-3 text-sm text-warning-11">
                    <p className="font-medium">
                      Paying by internet banking? Your guests still need paying
                      for
                    </p>
                    <p>
                      If you switch to internet banking we won&apos;t have a card
                      on file to charge for your{" "}
                      {provisionalChildGuestCount} non-member guest
                      {provisionalChildGuestCount === 1 ? "" : "s"} closer to
                      your stay. To keep it automatic, pay for this booking by
                      card instead so we have a card on file. Otherwise, email
                      yourself a secure link now to pay for your guests
                      separately — if we can&apos;t take payment, we&apos;ll
                      contact you to arrange it.
                    </p>
                    <SendGuestPaymentLinkButton bookingId={booking.id} />
                  </div>
                ) : null}
                <SwitchToInternetBankingButton
                  bookingId={booking.id}
                  description={switchToInternetBankingDescription}
                  confirmDescription={switchToInternetBankingConfirmDescription}
                />
              </>
            )}
          </CardContent>
        </Card>
      )}

      {showSavePaymentMethodCard && (
        <Card>
          <CardHeader>
            <CardTitle headingLevel={2}>Save Payment Method</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-sm text-muted-foreground mb-4">
              Please save a payment method. Your card will be charged when your booking is confirmed
              closer to check-in.
            </p>
            <BookingPaymentSection
              key={stayKey(booking)} bookingId={booking.id} consentKey={consentKey(booking)}
              // #4357 (`INV-PAY-119`): what the saved card will be charged.
              amountCents={savedCardChargeCents(booking)}
              paymentMode={getBookingPaymentMode(booking)}
            />
          </CardContent>
        </Card>
      )}

      {/* #2350: the admin-side view of the same outstanding amount. The card
          below is owner-only (it holds the member's own card controls), which
          left every other admin viewer with no sign that money was owing at all.
          Read-only, plus a re-send for admins who may write. */}
      {nonOwnerAdminViewer && !isDeleted && booking.payment ? (
        <BookingAdditionalPaymentPanelMount>
          <BookingAdditionalPaymentPanel
            bookingId={booking.id}
            bookingStatus={booking.status}
            payment={booking.payment}
            requestedOn={additionalPaymentEpisodeStartedAt({
              paymentCreatedAt: booking.payment.createdAt,
              latestAdditionalTransactionCreatedAt:
                booking.payment.transactions[0]?.createdAt ?? null,
            })}
            askCause={additionalAskCause(booking.payment.transactions)}
            canResend={canSeeAdminTools}
            canWithdraw={canEditFinance}
          />
        </BookingAdditionalPaymentPanelMount>
      ) : null}
    </>
  );
}
