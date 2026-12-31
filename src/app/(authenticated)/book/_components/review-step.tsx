"use client";

import { useEffect, type Dispatch, type SetStateAction } from "react";
import { type GuestData } from "@/components/guest-form";
import { Button } from "@/components/ui/button";
import { Alert } from "@/components/ui/alert";
import {
  MEMBER_GUEST_REVIEW_EXPLAINER,
  describeMemberGuestConsentBadge,
  describeMemberGuestHoldSentence,
  describeMemberGuestPendingHeading,
} from "@/lib/member-guest-consent-card";
import {
  memberGuestConsentPreviewColumns,
  pendingMemberGuestFirstNames,
} from "@/components/book/member-guest-preview";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { CancellationScheduleBlock } from "@/components/booking/cancellation-schedule-block";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { OptionCard, OptionCardGroup } from "@/components/ui/option-card";
import { Textarea } from "@/components/ui/textarea";
import { UncoveredNightsList } from "@/components/uncovered-nights-list";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { CapacityShortNotice } from "./capacity-short-notice";
import { type LodgeOption } from "@/components/lodge-select";
import { formatMissingPaidUpAdultRefusal } from "@/lib/policies/subscription-lockout-pricing";
import { sumDeferredGuestPortionCents } from "@/lib/deferred-guest-portion";
import {
  addCalendarDays,
  formatClubWeekdayDate,
  requireCalendarDate,
} from "@/lib/club-time";
import { type PromoResult } from "@/components/promo-code-input";
import { BookingPromoCodes, PromoAdjustmentRows } from "@/components/booking-promo-codes";
import { TimePicker } from "@/components/time-picker";
import { RequestOfficerApprovalCard } from "@/components/booking/request-officer-approval-card";
import type { ExceptionRequestSubmitResult } from "@/components/booking/send-exception-request";
import {
  newBookingExceptionOmittedChanges,
  newBookingExceptionOmitsPricedChoice,
  type ExceptionOffer,
  type NewBookingExceptionExtras,
} from "@/lib/booking-exception-offer";
import { useAgeTierOptions } from "@/lib/use-age-tier-options";
import { formatCents } from "@/lib/utils";
import { CreditCard, Landmark } from "lucide-react";
import { useClubFormat } from "@/components/club-format-provider";
import type {
  AvailablePromoCode,
  BookingPaymentMethod,
  GroupPaymentMode,
  PriceQuote,
  RoomOption,
  WorkPartyEvent,
} from "@/components/book/booking-wizard-types";
import { BOOKING_EXCEPTION_REQUEST_ID, BOOKING_WIZARD_ERROR_ID } from "@/components/book/booking-wizard-types";

export function ReviewStep({
  checkIn,
  checkOut,
  nights,
  guests,
  priceQuote,
  lodgeId,
  selectedLodge,
  cancellationSchedule,
  reviewGuestPayload,
  bookingDateStrings,
  perGuestDatesEnabled,
  appliedPromos,
  setAppliedPromos,
  combineWorkPartyWithCodes,
  setMultiPromoCodes,
  availableCreditCents,
  appliedCreditCents,
  remainingToPay,
  useCredit,
  setUseCredit,
  groupTrip,
  groupBookingsEnabled,
  groupPaymentMode,
  showPaymentMethodChoice,
  paymentMethod,
  setPaymentMethod,
  internetBankingEnabled,
  internetBankingUnavailableReason,
  internetBankingHoldSummary,
  cardPaymentDescription,
  internetBankingPaymentDescription,
  internetBankingUnavailableCopy,
  notes,
  setNotes,
  requiresAdminReviewLocal,
  memberReviewJustification,
  setMemberReviewJustification,
  expectedArrivalTime,
  setExpectedArrivalTime,
  roomRequestEnabled,
  roomOptions,
  requestedRoomId,
  setRequestedRoomId,
  activeWorkPartyEvents,
  attendingWorkParty,
  setAttendingWorkParty,
  selectedWorkPartyEventId,
  setSelectedWorkPartyEventId,
  workPartyError,
  setWorkPartyError,
  workPartyClearedNotice,
  setWorkPartyClearedNotice,
  availablePromoCodes,
  promoCodesEnabled,
  cancelIfGuestsBumped,
  setCancelIfGuestsBumped,
  setStep,
  handleSaveAsDraft,
  handleSubmit,
  submitting,
  held,
  waitlistOnly,
  capacityShortMessage,
  capacityShortNights,
  waitlistAlternateLodges,
  handleJoinWaitlist,
  joiningWaitlist,
  savingDraft,
  memberGuestPendingHoldExpiryDays,
  exceptionOffer,
  replaceExceptionRequestId,
  submitExceptionRequest,
  reviewReasonMissing = false,
}: {
  // NZ date-only lodge nights (#2474).
  checkIn: string | null;
  checkOut: string | null;
  nights: number;
  guests: GuestData[];
  priceQuote: PriceQuote;
  lodgeId: string | null;
  selectedLodge: LodgeOption | null;
  /**
   * #4946: the club's current cancellation schedule rows for THIS lodge and
   * check-in, or null when unknown (the block then shows its neutral fallback).
   */
  cancellationSchedule: readonly string[] | null;
  reviewGuestPayload: GuestData[];
  bookingDateStrings: { checkIn: string; checkOut: string } | null;
  perGuestDatesEnabled: boolean;
  appliedPromos: PromoResult[];
  setAppliedPromos: Dispatch<SetStateAction<PromoResult[]>>;
  /** #3492 / D-3813-3: the club lets a working bee and promo codes combine. */
  combineWorkPartyWithCodes: boolean;
  setMultiPromoCodes: (value: boolean | null) => void;
  availableCreditCents: number;
  appliedCreditCents: number;
  remainingToPay: number;
  useCredit: boolean;
  setUseCredit: (value: boolean) => void;
  groupTrip: boolean;
  groupBookingsEnabled: boolean;
  groupPaymentMode: GroupPaymentMode;
  showPaymentMethodChoice: boolean;
  paymentMethod: BookingPaymentMethod;
  setPaymentMethod: (method: BookingPaymentMethod) => void;
  internetBankingEnabled: boolean;
  internetBankingUnavailableReason: string | null;
  internetBankingHoldSummary: string | null;
  cardPaymentDescription: string;
  internetBankingPaymentDescription: string;
  internetBankingUnavailableCopy: string;
  notes: string;
  setNotes: (value: string) => void;
  requiresAdminReviewLocal: boolean;
  memberReviewJustification: string;
  setMemberReviewJustification: (value: string) => void;
  expectedArrivalTime: string | null;
  setExpectedArrivalTime: (value: string | null) => void;
  roomRequestEnabled: boolean;
  roomOptions: RoomOption[];
  requestedRoomId: string | null;
  setRequestedRoomId: (value: string | null) => void;
  activeWorkPartyEvents: WorkPartyEvent[];
  attendingWorkParty: boolean;
  setAttendingWorkParty: (value: boolean) => void;
  selectedWorkPartyEventId: string | null;
  setSelectedWorkPartyEventId: (value: string | null) => void;
  workPartyError: string;
  setWorkPartyError: (value: string) => void;
  workPartyClearedNotice: string | null;
  setWorkPartyClearedNotice: (value: string | null) => void;
  availablePromoCodes: AvailablePromoCode[];
  promoCodesEnabled: boolean;
  cancelIfGuestsBumped: boolean;
  setCancelIfGuestsBumped: (value: boolean) => void;
  setStep: (step: "dates" | "guests" | "review" | "pay") => void;
  handleSaveAsDraft: () => void | Promise<void>;
  handleSubmit: () => void | Promise<void>;
  submitting: boolean;
  /** A press is unanswered, for this booking or an earlier one, so none can be made. */
  held: boolean;
  /**
   * The stay cannot be confirmed as it stands, so the honest primary action is
   * a waitlist place rather than a booking (#2930, settled contract point 5).
   *
   * When it is set, the payment-method chooser is already withheld upstream
   * (`showPaymentMethodChoice` is false) and the confirm button is replaced by
   * the waitlist join, which posts the same proposal and lets the SERVER decide:
   * a booking if beds turned out to be free, a waitlist place otherwise. A
   * waitlist place takes no money and stores no payment method, so asking for
   * one here would be asking for something that cannot be used or kept.
   *
   * A held night reaches this exactly as a full one does and is described in
   * the same words (`INV-CAP-021`, ADR-001 decision 6).
   */
  waitlistOnly: boolean;
  capacityShortMessage: string | null;
  capacityShortNights: string[];
  /**
   * The cross-lodge waitlist opt-in (ADR-004), built by the route shell and
   * rendered here as well as in the 409 refusal prompt (#2930 fix round). It
   * arrives as a node rather than as three props because the lodge list and the
   * opt-in state belong to the wizard hook and this component is presentational.
   * Without it the alternates were unreachable from this path entirely.
   */
  waitlistAlternateLodges: React.ReactNode;
  handleJoinWaitlist: () => void | Promise<void>;
  joiningWaitlist: boolean;
  savingDraft: boolean;
  /** D-4: the club's own configured hold length, for the explainer's sentence 1. */
  memberGuestPendingHoldExpiryDays: number;
  /**
   * #2562 — the server-confirmed offer to ask a Booking Officer, or null. Null
   * means the last refusal was not reviewable (or there was none), and the card is
   * not drawn. This step never decides that for itself.
   */
  exceptionOffer: ExceptionOffer | null;
  /** The open request this submission replaces, from `/book?replaceRequest=<id>`. */
  replaceExceptionRequestId: string | null;
  submitExceptionRequest: (input: {
    memberMessage: string;
    supersedeRequestId: string | null;
  }) => Promise<ExceptionRequestSubmitResult>;
  /** The wizard's error box holds the missing-reason refusal right now (#4945). */
  reviewReasonMissing?: boolean;
}) {
  const format = useClubFormat();
  // The reason field is what the refusal is about until it is filled in.
  const reasonRefused = reviewReasonMissing && !memberReviewJustification.trim();
  // The club's own age-tier labels, so the request card names a tier the way every
  // other member-facing screen does rather than echoing the raw enum.
  const ageTierOptions = useAgeTierOptions();
  // MG3 (#2308), owner sign-off answer 4: all four sentences, always visible,
  // whenever anybody the booker added is still waiting.
  const pendingMemberGuestNames = pendingMemberGuestFirstNames(reviewGuestPayload);
  const provisionalHoldWillBeCreated =
    guests.some((guest) => !guest.isMember) &&
    priceQuote.nonMemberHoldDecision?.shouldBePending === true;
  // A split happens only when the party mixes member and non-member guests: the
  // member places are charged and held up front (the parent), the non-member
  // places become a provisional linked booking (the child). An all-non-member
  // provisional party is a single hold, not a split.
  //
  // The server split predicate (booking-create.ts) ALSO requires that the
  // member did NOT tick "Only book if my guests can come" (cancelIfGuestsBumped
  // — that flag keeps the whole party as one provisional PENDING booking,
  // nothing charged up front) and that the booking is NOT held for admin review
  // (the whole party waits in AWAITING_REVIEW, nothing split or charged). If we
  // showed the split banner in either case the "today you only pay for the
  // member places / we'll take the guest portion later" claims would be false —
  // so gate on both here to keep the banner honest.
  const hasMemberGuest = guests.some((guest) => guest.isMember);
  const willSplit =
    provisionalHoldWillBeCreated &&
    hasMemberGuest &&
    !cancelIfGuestsBumped &&
    !requiresAdminReviewLocal;

  // Names of the guests that become provisional (the non-members). Sourced from
  // the review payload so the copy can name exactly who is held provisionally.
  const provisionalGuestNames = reviewGuestPayload
    .filter((guest) => !guest.isMember)
    .map((guest) => `${guest.firstName} ${guest.lastName}`.trim())
    .filter(Boolean);
  // The provisional (guest-portion) sub-amount that is charged later rather than
  // today. The SERVER computes this (priceQuote.deferredGuestPortionCents) by
  // pricing the non-member subset through the SAME helper booking-create charges
  // the split child with (#2003) — so this banner's "about $X" equals the real
  // deferred charge even under a group discount, where the non-member subset can
  // fall under minGroupSize while the whole party meets it. We do NOT sum the
  // whole-party non-member rows here: those rows are group-discounted on the
  // whole party and would UNDER-QUOTE the subset that is actually charged. The
  // client sum is only a fallback for an old cached quote predating the field.
  const provisionalGuestPortionCents =
    priceQuote.deferredGuestPortionCents ??
    sumDeferredGuestPortionCents(priceQuote.guests);
  const holdDays = priceQuote.nonMemberHoldDecision?.holdDays ?? 0;
  // Approximate hold deadline: check-in minus the policy's hold-days. The exact
  // hold-until timestamp is set server-side; this is the member-facing "around
  // when" so the copy can say when the second charge is attempted. Computed with
  // UTC date-only arithmetic (#2474): subtracting whole days from a lodge-night
  // string is exact and DST-immune, where the old local-midnight `Date` minus a
  // millisecond span landed off-midnight and could name the wrong night.
  //
  // AND IT NEEDS NO TIMEZONE AT ALL (CT-4, #2870): a lodge night is a CALENDAR
  // DATE, the same day in every zone on earth. `formatNZWeekdayDate` projected
  // it through `APP_TIME_ZONE`, the identity only east of Greenwich.
  const holdDeadline =
    checkIn && holdDays > 0
      ? addCalendarDays(requireCalendarDate(checkIn), -holdDays)
      : null;
  const holdDeadlineLabel = holdDeadline
    ? formatClubWeekdayDate(holdDeadline, format)
    : null;

  useEffect(() => {
    if (!provisionalHoldWillBeCreated && cancelIfGuestsBumped) {
      setCancelIfGuestsBumped(false);
    }
  }, [cancelIfGuestsBumped, provisionalHoldWillBeCreated, setCancelIfGuestsBumped]);

  /**
   * The wizard choices an exception request does NOT carry (#2562 review).
   *
   * Read straight off the same state the create call sends, so the two cannot
   * disagree about what was chosen. `submitExceptionRequest` posts only the lodge,
   * the nights, the party and the member's message; everything gathered here is
   * dropped, and the card names it rather than letting the member assume their
   * whole screen was submitted.
   */
  const exceptionExtras: NewBookingExceptionExtras = {
    promoCode:
      appliedPromos.flatMap((promo) => (promo.code ? [promo.code] : [])).join(", ") || null,
    workPartyEventId:
      attendingWorkParty && selectedWorkPartyEventId
        ? selectedWorkPartyEventId
        : null,
    // A work-party discount arrives as an applied promo with no member-visible
    // code, so the code check alone would miss the free night entirely.
    workPartyDiscountApplied: appliedPromos.some((promo) => promo.workPartyEvent),
    appliedCreditCents,
    requestedRoomId: requestedRoomId || null,
    expectedArrivalTime: expectedArrivalTime || null,
    notes: notes.trim() ? notes : null,
    internetBankingChosen: paymentMethod === "internet_banking",
    // Only meaningful while a provisional hold is actually on the cards; the
    // effect above clears the tick otherwise, and a stale tick is not a choice.
    cancelIfGuestsBumped: provisionalHoldWillBeCreated && cancelIfGuestsBumped,
    groupTrip: groupTrip && groupBookingsEnabled,
  };

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle headingLevel={2}>Booking Summary</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {/*
            #2701, owner decision: A MEMBER ALWAYS SEES WHICH LODGE THEY ARE
            BOOKING — on every booking, not only in a multi-lodge club.

            This line used to be conditional on `lodges.length > 1`, and that
            condition is exactly what made a failed lodge list dangerous: an
            outage empties the list, so the test went false, the line vanished,
            and the member confirmed and PAID with nothing on screen naming a
            lodge — while the server stamped the club's default one on the
            booking. Showing it unconditionally changes the single-lodge club's
            review step too, and that is the point: the member is told what they
            are buying, and the screen can no longer look identical in the one
            state where it is lying.
          */}
          <div className="text-sm">
            <span className="text-muted-foreground">Lodge:</span>{" "}
            <span className="font-medium">
              {selectedLodge?.name ?? "Not yet known"}
            </span>
          </div>
          <div className="grid grid-cols-1 gap-4 text-sm sm:grid-cols-2">
            <div>
              <span className="text-muted-foreground">Check-in:</span>{" "}
              <span className="font-medium">
                {formatClubWeekdayDate(requireCalendarDate(checkIn!), format)}
              </span>
            </div>
            <div>
              <span className="text-muted-foreground">Check-out:</span>{" "}
              <span className="font-medium">
                {formatClubWeekdayDate(requireCalendarDate(checkOut!), format)}
              </span>
            </div>
            <div>
              <span className="text-muted-foreground">Nights:</span>{" "}
              <span className="font-medium">{nights}</span>
            </div>
            <div>
              <span className="text-muted-foreground">Guests:</span>{" "}
              <span className="font-medium">{guests.length}</span>
            </div>
          </div>

          <div className="border-t pt-4">
            <h2 className="font-medium mb-2 text-base">Guests</h2>
            {reviewGuestPayload.map((g, i) => {
              const stayStart = g.stayStart ?? bookingDateStrings?.checkIn;
              const stayEnd = g.stayEnd ?? bookingDateStrings?.checkOut;
              const guestNights = priceQuote.guests[i]?.nights ?? 0;

              return (
                <div key={i} className="flex flex-col gap-1 py-1 text-sm sm:flex-row sm:justify-between sm:gap-3">
                  <span>
                    {g.firstName} {g.lastName} ({g.ageTier}, {g.isMember ? "Member" : "Non-member"})
                    {(() => {
                      const columns = memberGuestConsentPreviewColumns(g);
                      if (!columns) return null;
                      const badge = describeMemberGuestConsentBadge({
                        guest: { memberId: g.memberId ?? null, ...columns },
                        audience: "WIZARD",
                        targetFirstName: g.firstName,
                      });
                      return badge ? (
                        <span className="block text-xs text-muted-foreground">
                          {badge.label}
                        </span>
                      ) : null;
                    })()}
                    {perGuestDatesEnabled && stayStart && stayEnd && (
                      <span className="block text-xs text-muted-foreground">
                        Date In {stayStart} - Date Out {stayEnd} ({guestNights} night{guestNights === 1 ? "" : "s"})
                      </span>
                    )}
                  </span>
                  <span className="shrink-0 font-medium tabular-nums">
                    {formatCents(priceQuote.guests[i]?.priceCents || 0, format)}
                  </span>
                </div>
              );
            })}
          </div>

          {/*
            MG3 (#2308), owner sign-off answer 4: SAY ALL FOUR PLAINLY, ALWAYS
            VISIBLE while anyone is still deciding — not folded behind a "what
            happens next" link.

            Two of the four exist only because of earlier owner decisions taken
            against the recommendation, and they are the reason this block is
            above the money rather than below it. D-11: a person the booker adds
            can see the whole booking, other guests' names included, BEFORE they
            decide. D-13: their agreement carries over if the booker later moves
            the dates, so nobody is asked again. Both are defensible; neither is
            obvious to a member who has not been told, and a member who meets
            either after the fact has a legitimate complaint.

            The wording itself lives in `member-guest-consent-card.ts` and is
            pinned by a test, including the two phrases it is forbidden from
            containing.
          */}
          {pendingMemberGuestNames.length > 0 && (
            <Alert variant="warning">
              <div className="space-y-2">
                <p className="font-medium">
                  {describeMemberGuestPendingHeading(pendingMemberGuestNames)}
                </p>
                <p>
                  {describeMemberGuestHoldSentence(memberGuestPendingHoldExpiryDays)}
                </p>
                <p>{MEMBER_GUEST_REVIEW_EXPLAINER.decline}</p>
                <p>{MEMBER_GUEST_REVIEW_EXPLAINER.disclosure}</p>
                <p>{MEMBER_GUEST_REVIEW_EXPLAINER.scopeAndRemoval}</p>
              </div>
            </Alert>
          )}

          {/*
            #2543, owner decision 2 Aug 2026: under the club's
            NON_MEMBER_PRICING mode a member whose subscription is unpaid may
            still book, but "there still has to be at least one paid-up adult
            member on the booking". This is that refusal, said BEFORE the member
            fills in the rest of the wizard — the whole point of surfacing it on
            the quote is that they find out here rather than on submit.

            Owner decision 3 Aug 2026 widened WHEN the server sets this flag: the
            requirement also fires when the person BOOKING has an unpaid
            subscription, whether or not they are staying. That case carries no
            rate notice — nobody's nights were repriced — so this warning is the
            only thing standing between an unfinancial member booking beds for
            non-members and a 409 on submit. Nothing here needed to change to
            cover it, because the flag is the server's own answer rather than
            anything this component re-derives.

            Deliberately NOT behind a disclosure and NOT gating the button: the
            server owns the refusal, and a Booking Officer can approve an
            override (the violation is exception-eligible and holds the bed), so
            a stale or missing quote must never be what decides the outcome.

            The sentence is the SERVER's own — `formatMissingPaidUpAdultRefusal`,
            the same string the write paths refuse with — so the warning and the
            refusal can never drift into saying different things.
          */}
          {priceQuote.paidUpAdultMemberMissing === true && (
            <Alert variant="warning" data-testid="paid-up-adult-missing-notice">
              <p>{formatMissingPaidUpAdultRefusal()}</p>
            </Alert>
          )}

          {/*
            #2543 "tell them why". Sits directly above the totals because it
            explains the numbers below it: somebody on this party is priced at
            non-member rates because their subscription is unpaid. Rendered
            VERBATIM from the quote — the server builds it, so the wording stays
            in step with the pricing decision that produced it and is never
            rebuilt here. Absent or null means nobody is being repriced.
          */}
          {priceQuote.subscriptionMemberRateNotice ? (
            <Alert variant="warning" data-testid="subscription-member-rate-notice">
              <p>{priceQuote.subscriptionMemberRateNotice}</p>
            </Alert>
          ) : null}

          {appliedPromos.some((promo) => promo.promoAdjustmentCents !== 0) ? (
            <>
              <div className="border-t pt-4 flex justify-between text-sm">
                <span>Subtotal</span>
                <span>{formatCents(priceQuote.totalPriceCents, format)}</span>
              </div>
              <PromoAdjustmentRows applied={appliedPromos} palette="member" />
              {appliedCreditCents > 0 && (
                <div className="flex justify-between gap-3 text-sm text-success">
                  <span>Account credit</span>
                  <span>-{formatCents(appliedCreditCents, format)}</span>
                </div>
              )}
              <div className="flex justify-between font-bold text-lg">
                <span>{appliedCreditCents > 0 ? "Remaining to pay" : "Total"}</span>
                <span>{formatCents(remainingToPay, format)}</span>
              </div>
            </>
          ) : (
            <>
              {appliedCreditCents > 0 && (
                <>
                  <div className="border-t pt-4 flex justify-between text-sm">
                    <span>Subtotal</span>
                    <span>{formatCents(priceQuote.totalPriceCents, format)}</span>
                  </div>
                  <div className="flex justify-between gap-3 text-sm text-success">
                    <span>Account credit</span>
                    <span>-{formatCents(appliedCreditCents, format)}</span>
                  </div>
                </>
              )}
              <div className={`${appliedCreditCents === 0 ? "border-t pt-4 " : ""}flex justify-between font-bold text-lg`}>
                <span>{appliedCreditCents > 0 ? "Remaining to pay" : "Total"}</span>
                <span>{formatCents(remainingToPay, format)}</span>
              </div>
            </>
          )}

          {groupTrip && groupBookingsEnabled && (
            <div className="rounded-md border border-info/20 bg-info-muted p-4 text-sm text-info">
              <span className="font-medium">Group trip</span> —{" "}
              {groupPaymentMode === "EACH_PAYS_OWN"
                ? "each person pays their own beds."
                : "you pay for everyone and settle one combined bill."}{" "}
              You&apos;ll get a shareable join link after confirming.
            </div>
          )}

          {availableCreditCents > 0 && (
            <div className="mt-2 rounded-md border border-success/20 bg-success-muted p-4">
              <p className="mb-2 text-sm text-success">
                You have <strong>{formatCents(availableCreditCents, format)}</strong> in account credit
              </p>
              <label className="flex cursor-pointer items-center gap-2 text-sm text-success">
                <input
                  type="checkbox"
                  checked={useCredit}
                  onChange={(e) => setUseCredit(e.target.checked)}
                  className="rounded border-success/40"
                />
                Apply credit to this booking
              </label>
              {/*
                #2930 second fix round: SAY WHICH BRANCH THE MEMBER IS ON.

                The control above is offered whenever the member holds credit,
                and that is right — `handleJoinWaitlist` posts the same proposal
                `handleSubmit` does, `POST /api/bookings` tries the ordinary
                create FIRST, and the applied credit travels with it, so a stay
                that turns out to be confirmable is booked with the credit on it.
                Withholding the control on this branch would zero the applied
                credit and re-open exactly that hole.

                What could not be said honestly was the sentence below it. On a
                waitlist-only stay the totals can read "Remaining to pay $0" and
                promise "no card payment needed", while the outcome the member is
                actually about to get is a waitlist PLACE: `createWaitlistedBooking`
                takes no `applyCreditCents` and stores no election, so a later
                promotion prices the stay again and quotes the full amount. No
                money is lost either way — the screen simply stated an outcome
                this branch does not deliver.
              */}
              {waitlistOnly ? (
                <p
                  className="mt-2 text-sm text-success"
                  data-testid="waitlist-credit-caveat"
                >
                  Your credit is applied only if we can confirm this stay now. A
                  waitlist place holds no credit — if a bed opens up later
                  we will price the stay again and you can apply your credit
                  then.
                </p>
              ) : useCredit && remainingToPay === 0 ? (
                <p className="mt-2 text-sm font-medium text-success">
                  Credit covers entire booking — no card payment needed
                </p>
              ) : null}
            </div>
          )}

          {showPaymentMethodChoice && (
            <OptionCardGroup
              label="Payment method"
              className="space-y-3 rounded-md border border-border p-4"
            >
              <OptionCard
                selected={paymentMethod === "stripe"}
                onSelect={() => setPaymentMethod("stripe")}
                icon={CreditCard}
                title="Card"
                className="min-h-20"
              >
                {cardPaymentDescription}
              </OptionCard>
              {internetBankingEnabled ? (
                <OptionCard
                  selected={paymentMethod === "internet_banking"}
                  onSelect={() => setPaymentMethod("internet_banking")}
                  icon={Landmark}
                  title="Internet Banking"
                  className="min-h-20"
                >
                  {internetBankingPaymentDescription}
                  {internetBankingHoldSummary ? (
                    <span className="mt-1 block">{internetBankingHoldSummary}</span>
                  ) : null}
                </OptionCard>
              ) : internetBankingUnavailableReason ? (
                <div className="flex min-h-20 items-start gap-3 rounded-md border border-border bg-muted p-3 text-left text-sm text-muted-foreground">
                  <Landmark aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>
                    <span className="block font-medium">Internet Banking</span>
                    <span className="block text-xs">{internetBankingUnavailableCopy}</span>
                  </span>
                </div>
              ) : null}
            </OptionCardGroup>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardContent className="pt-6 space-y-4">
          <div className="space-y-2">
            <Label htmlFor="notes">Notes (optional)</Label>
            <Input
              id="notes"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Any special requirements..."
            />
          </div>
          {requiresAdminReviewLocal && (
            <div className="space-y-2 rounded-md border border-warning/20 bg-warning-muted p-4">
              <Label htmlFor="review-justification" className="text-warning">
                Why is no adult staying with a child? (required)
              </Label>
              <p className="text-sm text-warning">
                No adult who has agreed to come is staying on these nights:
              </p>
              <UncoveredNightsList
                id="review-justification-nights"
                className="text-sm text-warning"
                childNights={(priceQuote.adultSupervision?.children ?? []).map((child) => ({
                  name:
                    `${guests[child.guestIndex]?.firstName ?? ""} ${guests[child.guestIndex]?.lastName ?? ""}`.trim() ||
                    `Guest ${child.guestIndex + 1}`,
                  nights: child.nights,
                }))}
              />
              <p className="text-sm text-warning">
                Go back to add an adult for them or change the stay, or explain here so
                an admin can review it. Payment cannot be taken until an admin approves
                it. Beds are held while it waits only if the lodge has room.
              </p>
              <Textarea
                id="review-justification"
                aria-invalid={reasonRefused || undefined}
                aria-describedby={`review-justification-nights${reasonRefused ? ` ${BOOKING_WIZARD_ERROR_ID}` : ""}`}
                value={memberReviewJustification}
                onChange={(e) => setMemberReviewJustification(e.target.value)}
                rows={3}
                maxLength={1000}
                placeholder="How will the child be looked after on those nights?"
              />
            </div>
          )}
          <div className="space-y-2">
            <Label htmlFor="arrival-time">Expected Arrival Time (optional)</Label>
            {/* #2621: the `id` is what makes the label above more than
                decoration. Without it the `htmlFor` pointed at nothing, so a
                screen reader announced a bare combo box and clicking the visible
                label did not focus the control. */}
            <TimePicker
              id="arrival-time"
              value={expectedArrivalTime}
              onChange={setExpectedArrivalTime}
            />
          </div>
          {roomRequestEnabled && roomOptions.length > 0 && (
            <div className="space-y-2">
              <Label htmlFor="requested-room">Preferred room (optional)</Label>
              <Select
                value={requestedRoomId ?? "none"}
                onValueChange={(value) =>
                  setRequestedRoomId(value === "none" ? null : value)
                }
              >
                <SelectTrigger id="requested-room">
                  <SelectValue placeholder="No preference" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">No preference</SelectItem>
                  {roomOptions.map((room) => (
                    <SelectItem key={room.id} value={room.id}>
                      {room.name} ({room.bedCount} {room.bedCount === 1 ? "bed" : "beds"})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                We&apos;ll try to allocate your group to this room, but it
                isn&apos;t guaranteed if it&apos;s full.
              </p>
            </div>
          )}
          {activeWorkPartyEvents.length > 0 && (
            <div className="space-y-3 rounded-md border p-4">
              <label className="flex items-center gap-2 text-sm font-medium cursor-pointer">
                <input
                  type="checkbox"
                  checked={attendingWorkParty}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setAttendingWorkParty(checked);
                    setWorkPartyError("");
                    setWorkPartyClearedNotice(null);
                    if (!checked) {
                      setSelectedWorkPartyEventId(null);
                      // Combined (D-3813-3), the codes stay and are re-priced
                      // without the working bee; alone, the discount just goes.
                      if (!combineWorkPartyWithCodes) {
                        setAppliedPromos((current) =>
                          current.some((promo) => promo.workPartyEvent) ? [] : current
                        );
                      }
                    } else {
                      // "Exactly one event to attend" said as a first with
                      // nothing after it, so the event that gets selected is
                      // the one the condition tested for (#2801).
                      const [onlyEvent, ...otherEvents] =
                        activeWorkPartyEvents;
                      if (onlyEvent && otherEvents.length === 0) {
                        setSelectedWorkPartyEventId(onlyEvent.id);
                      }
                    }
                  }}
                  className="rounded border-input"
                  disabled={
                    !combineWorkPartyWithCodes &&
                    appliedPromos.some((promo) => !promo.workPartyEvent)
                  }
                />
                I am attending a working bee
              </label>
              {!combineWorkPartyWithCodes &&
                appliedPromos.some((promo) => !promo.workPartyEvent) && (
                <p className="text-sm text-muted-foreground">
                  Remove your promo code to select a working bee event — a
                  booking can only use one discount.
                </p>
              )}
              {combineWorkPartyWithCodes && attendingWorkParty && (
                <p className="text-sm text-muted-foreground">
                  The working bee discount covers its own nights first; any
                  promo codes you add cover the nights it does not.
                </p>
              )}
              {attendingWorkParty && (
                <div className="space-y-2">
                  {activeWorkPartyEvents.length > 1 && (
                    <select
                      aria-label="Working bee event"
                      className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                      value={selectedWorkPartyEventId ?? ""}
                      onChange={(e) =>
                        setSelectedWorkPartyEventId(e.target.value || null)
                      }
                    >
                      <option value="">Select an event…</option>
                      {activeWorkPartyEvents.map((event) => (
                        <option key={event.id} value={event.id}>
                          {event.name}
                          {event.lodgeName ? ` — held at ${event.lodgeName}` : ""}{" "}
                          ({event.startDate} – {event.endDate})
                        </option>
                      ))}
                    </select>
                  )}
                  {selectedWorkPartyEventId && (
                    (() => {
                      const event = activeWorkPartyEvents.find(
                        (e) => e.id === selectedWorkPartyEventId
                      );
                      if (!event) return null;
                      return (
                        <p className="text-sm text-muted-foreground">
                          {event.discountPercent}% discount on nights
                          between {event.startDate} and {event.endDate}
                          {event.description ? ` — ${event.description}` : ""}.
                        </p>
                      );
                    })()
                  )}
                  {workPartyError && (
                    <p className="text-sm text-danger">{workPartyError}</p>
                  )}
                </div>
              )}
            </div>
          )}
          {workPartyClearedNotice && (
            <div className="rounded-md border border-warning/20 bg-warning-muted p-3 text-sm text-warning">
              &ldquo;{workPartyClearedNotice}&rdquo; no longer overlaps your
              selected dates, so the working bee discount has been
              cleared.
            </div>
          )}
          {promoCodesEnabled && (
            <BookingPromoCodes
              checkIn={checkIn!}
              checkOut={checkOut!}
              guests={reviewGuestPayload}
              // Combined (the club's `multiPromoCodes` switch on, D-3813-3) the
              // working bee rides along with the codes and each code is priced
              // after it; otherwise the two stay exclusive, exactly as before.
              applied={
                combineWorkPartyWithCodes
                  ? appliedPromos
                  : appliedPromos.filter((promo) => !promo.workPartyEvent)
              }
              onChange={setAppliedPromos}
              lodgeId={lodgeId}
              ownCodes={availablePromoCodes}
              disabled={!combineWorkPartyWithCodes && attendingWorkParty}
              disabledReason="A promo code cannot be combined with a working bee discount. Untick 'I am attending a working bee' to enter a code instead."
              workPartyEventId={
                combineWorkPartyWithCodes
                  ? appliedPromos.find((promo) => promo.workPartyEvent)?.workPartyEvent?.id
                  : undefined
              }
              onMultiPromoCodesChange={setMultiPromoCodes}
            />
          )}
        </CardContent>
      </Card>

      {provisionalHoldWillBeCreated && (
        <div className="space-y-3">
          {willSplit ? (
            <div className="space-y-2 rounded-md border border-warning/20 bg-warning-muted p-4 text-sm text-warning">
              <p>
                <strong>Your non-member guests are held provisionally.</strong>{" "}
                Because your stay is more than {holdDays} day
                {holdDays === 1 ? "" : "s"} away, member and non-member places
                are booked separately.
              </p>
              {provisionalGuestNames.length > 0 && (
                <p>
                  Held provisionally:{" "}
                  <strong>{provisionalGuestNames.join(", ")}</strong>. No bed is
                  reserved for them yet &mdash; members have priority if the
                  lodge fills up.
                </p>
              )}
              <p>
                <strong>
                  Today you only pay for the member places on this booking.
                </strong>{" "}
                Your non-member guests&apos; places (about{" "}
                <strong>{formatCents(provisionalGuestPortionCents, format)}</strong> at
                non-member rates) are not charged today.
              </p>
              <p>
                If beds are still available
                {holdDeadlineLabel ? ` around ${holdDeadlineLabel}` : ""}, we&apos;ll
                automatically take the non-member portion from your saved payment
                method and your guests are confirmed. If we can&apos;t take
                payment, we&apos;ll contact you to arrange it. If the lodge has
                filled with member bookings by then, that portion is not charged
                and those guests are bumped.
              </p>
            </div>
          ) : (
            <div className="rounded-md border border-warning/20 bg-warning-muted p-4 text-sm text-warning">
              <strong>Note:</strong> This booking includes non-member guests.
              Your booking is held provisionally until closer to check-in.
              Members have priority &mdash; no beds are reserved until your
              booking is confirmed and paid.
            </div>
          )}
          {hasMemberGuest && (
            <label className="flex items-start gap-2 rounded-md border p-3 text-sm">
              <input
                type="checkbox"
                className="mt-1"
                checked={cancelIfGuestsBumped}
                onChange={(e) => setCancelIfGuestsBumped(e.target.checked)}
              />
              <span>
                <strong>Only book if my guests can come.</strong> Tick this
                and we&apos;ll keep your whole party together as a single
                provisional booking instead of booking your place now:{" "}
                <strong>no beds are held and nothing is charged up front</strong>
                , and we only confirm and take payment once your guests are
                confirmed closer to your stay.
              </span>
            </label>
          )}
        </div>
      )}

      {/* #2562 — the exception-request door, drawn ONLY when the server's own
          refusal said every blocking failure is reviewable. It sits above the
          confirm buttons because at this point confirming cannot succeed: the
          member's next honest move is either to change the proposal or to ask. */}
      {exceptionOffer && bookingDateStrings ? (
        <RequestOfficerApprovalCard
          // #4945: where the error box's "Go to the request" link lands.
          id={BOOKING_EXCEPTION_REQUEST_ID}
          source="NEW_BOOKING"
          offer={exceptionOffer}
          replaceRequestId={replaceExceptionRequestId}
          onSubmit={submitExceptionRequest}
          proposal={{
            lodgeName: selectedLodge?.name ?? null,
            checkIn: bookingDateStrings.checkIn,
            checkOut: bookingDateStrings.checkOut,
            envelopeNightCount: nights,
            base: null,
            // #2562 review: the proposal is the party and the nights, but the
            // MEMBER's screen carries more than that, and the request carries none
            // of it — no promo, no working-bee discount, no credit election, no
            // room request, no arrival time, no note, no payment-method choice.
            // `executeApprovedNewBooking` calls the canonical create with none of
            // them, so an approval prices at the club's normal rates. Naming them
            // is what makes the card's disclosure block render on this path.
            omittedChanges: newBookingExceptionOmittedChanges(exceptionExtras),
            // The quote the SERVER produced for this party, labelled as a quote.
            // `priceQuote` is a required prop of this step, so it is always the
            // club's own figure and never a client calculation.
            priceImpact: {
              // The label changes when a discount the member can see above is NOT
              // part of what they are sending: an unlabelled figure beside a
              // dropped promo is the wrong number twice over.
              label: newBookingExceptionOmitsPricedChoice(exceptionExtras)
                ? "Total for this stay at the club's normal rates"
                : "Total for this stay",
              // The UNDISCOUNTED server quote, always. The request carries no promo
              // and no credit election, so the discounted figure the price summary
              // above shows is one no approval could ever produce.
              amountCents: priceQuote.totalPriceCents,
            },
            guests: reviewGuestPayload.map((guest) => ({
              firstName: guest.firstName,
              lastName: guest.lastName,
              ageTierLabel:
                ageTierOptions.find((option) => option.tier === guest.ageTier)
                  ?.label ?? guest.ageTier,
              isMember: guest.isMember,
              // The member's own choice, echoed back in the form they made it: a
              // picked night set, a picked range, or (both absent) the whole stay.
              // `buildGuestPayload` sends only one of the two shapes, so these are
              // never both populated.
              nights: guest.nights ?? [],
              stay:
                guest.stayStart && guest.stayEnd
                  ? { start: guest.stayStart, end: guest.stayEnd }
                  : null,
            })),
          }}
        />
      ) : null}

      {waitlistOnly ? (
        <CapacityShortNotice
          headline="This stay can only go on the waitlist."
          message={capacityShortMessage ?? ""}
          shortNights={capacityShortNights}
        >
          The price above is what your stay would cost and is held for you. No
          bed is reserved and nothing is charged now, so we are not asking how
          you want to pay yet &mdash; we will do that if a place opens up and we
          can confirm your booking.
        </CapacityShortNotice>
      ) : null}

      {waitlistOnly ? waitlistAlternateLodges : null}

      {/* #4946: the refund terms sit on the screen where the member commits,
          directly above the primary button, on every payment path. Phrased as
          what happens once paid, never as a refund of money not yet taken. */}
      <CancellationScheduleBlock
        rows={cancellationSchedule}
        lead="If you pay and later cancel, the club's current cancellation schedule for this stay refunds what you have paid as follows:"
      />

      <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-between">
        <Button variant="outline" onClick={() => setStep("guests")}>
          Back
        </Button>
        <div className="flex flex-col gap-3 sm:flex-row">
          <Button
            variant="outline"
            onClick={handleSaveAsDraft}
            disabled={held}
            className="w-full sm:w-auto"
          >
            {savingDraft ? "Saving draft..." : "Save as Draft"}
          </Button>
          {waitlistOnly ? (
            <Button onClick={handleJoinWaitlist} disabled={held} size="lg" className="w-full sm:w-auto">
              {joiningWaitlist ? "Joining waitlist..." : "Join Waitlist"}
            </Button>
          ) : (
            <Button onClick={handleSubmit} disabled={held} size="lg" className="w-full sm:w-auto">
              {submitting
                ? "Creating booking..."
                : requiresAdminReviewLocal
                  ? "Submit for Review"
                  : remainingToPay > 0
                    ? "Continue to Payment"
                    : "Confirm Booking"}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
