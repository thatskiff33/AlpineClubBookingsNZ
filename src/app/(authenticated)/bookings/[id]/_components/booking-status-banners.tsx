import Link from "next/link";
import type { BoundClubFormat } from "@/lib/club-format-bound";
import type { BookingNarrativeState } from "@/lib/booking-narrative";
import { narrativeStayConfirmed } from "@/lib/booking-narrative-cash-cover";
import { bookingNarrativeTone, type BookingNarrativeTone } from "@/lib/booking-narrative-tone";
import { resolveCreditElectionNoticeAudience } from "@/lib/booking-credit-election";
import type { BookingDetailRecord } from "../_lib/load-booking-detail";
import type { BoundClubTime } from "@/lib/club-time";
import type { BookingDetailViewer } from "../_lib/booking-detail-viewer";
import type { BookingDetailEditAccess } from "../_lib/booking-detail-edit-access";
import type { BookingDetailLinkedParty } from "../_lib/booking-detail-linked-party";
import type { BookingDetailPayment } from "../_lib/booking-detail-payment";
import type { BookingDetailHistory } from "../_lib/booking-detail-history";
import type { BookingDetailMessages } from "../_lib/booking-detail-messages";
import { BookingMoneyReconciliationNotice } from "./booking-money-reconciliation-notice";

/**
 * Who is shown each state's banner (`INV-PAY-177`). Every state is listed, so
 * `tsc` makes a new one choose for both audiences.
 *
 * - `ownerMoneyViewer`: a viewer who sees the owner's money (the owner, an
 *   officer) reads the narrative's own wording. A state with a self-contained
 *   outcome gets a banner; the active states (payable, under review) have
 *   their own dedicated UI below.
 * - `linkedGuest`: a viewer kept from the owner's money.
 *   - `own_wording`: the state names none of it. The cancelled states already
 *     name no credit to them (`ownerCreditHidden`).
 *   - `confirmed_only`: the state's own wording says the stay is confirmed
 *     wherever its status confirms it (`narrativeStayConfirmed`). The guest
 *     reads only "Booking confirmed" there, and nothing otherwise.
 *   - `none`: the state does not say the stay is confirmed. The owner is still
 *     asked to pay to confirm it, or the group organiser pays.
 */
type NarrativeBannerAudience = {
  ownerMoneyViewer: boolean;
  linkedGuest: "own_wording" | "confirmed_only" | "none";
};
const NARRATIVE_BANNER_AUDIENCE: Record<BookingNarrativeState, NarrativeBannerAudience> = {
  payable: { ownerMoneyViewer: false, linkedGuest: "none" },
  expired_payable: { ownerMoneyViewer: false, linkedGuest: "none" },
  nothing_to_pay: { ownerMoneyViewer: false, linkedGuest: "none" },
  paid: { ownerMoneyViewer: true, linkedGuest: "confirmed_only" },
  // #4069 stage 2: what the cash cover says that the pay card does not yet.
  balance_owing: { ownerMoneyViewer: true, linkedGuest: "confirmed_only" },
  payment_unconfirmed: { ownerMoneyViewer: true, linkedGuest: "confirmed_only" },
  organiser_pays: { ownerMoneyViewer: true, linkedGuest: "none" },
  bumped: { ownerMoneyViewer: true, linkedGuest: "own_wording" },
  cancelled_pre_payment: { ownerMoneyViewer: true, linkedGuest: "own_wording" },
  cancelled_post_payment: { ownerMoneyViewer: true, linkedGuest: "own_wording" },
  declined: { ownerMoneyViewer: true, linkedGuest: "own_wording" },
  under_review: { ownerMoneyViewer: false, linkedGuest: "none" },
  unknown: { ownerMoneyViewer: false, linkedGuest: "none" },
};

/**
 * How this banner draws each tone. Which tone a narrative state takes is not
 * decided here: `bookingNarrativeTone` is the one map, shared with the public
 * pay link's card (`INV-SSOT-001`).
 */
const NARRATIVE_BANNER_TONE_CLASSES: Record<BookingNarrativeTone, string> = {
  success: "border-success-6 bg-success-3 text-success-11",
  warning: "border-warning-6 bg-warning-3 text-warning-11",
  danger: "border-danger-6 bg-danger-3 text-danger-11",
  info: "border-info-6 bg-info-3 text-info-11",
};

/**
 * THE BANNERS ABOVE THE BOOKING (#2958): payment required, deleted, the shared
 * lifecycle narrative, the three provisional/split-party notices and the #2266
 * saved-credit promise. Presentation only, over projections the page derived;
 * every audience gate (owner second person, admin third person, linked guest
 * nothing) is the one the page applied. Moved verbatim from `page.tsx`.
 */
export function BookingStatusBanners({
  booking,
  club,
  money,
  viewer,
  access,
  party,
  payment,
  history,
  messages,
}: {
  booking: BookingDetailRecord;
  club: BoundClubTime;
  money: BoundClubFormat;
  viewer: BookingDetailViewer;
  access: BookingDetailEditAccess;
  party: BookingDetailLinkedParty;
  payment: BookingDetailPayment;
  history: BookingDetailHistory;
  messages: BookingDetailMessages;
}) {
  const { isBookingOwner, nonOwnerAdminViewer } = viewer;
  const { isDeleted } = access;
  const {
    hasProvisionalChildren,
    provisionalChildGuestCount,
    isProvisionalChild,
    isFlaggedProvisional,
  } = party;
  const { showCompletePaymentCard } = payment;
  const { bookingNarrative } = history;
  // #4069 stage 2: a viewer without the owner's money view (a linked guest) is
  // told no money state. The cash cover, not the status, now picks the state,
  // and the snapshot's status (`history.narrativeStatus`) says whether that
  // state's wording calls the stay confirmed.
  const audience = NARRATIVE_BANNER_AUDIENCE[bookingNarrative.state];
  const linkedGuestBanner = viewer.canSeeOwnerCredit ? null : audience.linkedGuest;
  const neutralFinancialNarrative = linkedGuestBanner === "confirmed_only";
  const showNarrative =
    linkedGuestBanner === null
      ? audience.ownerMoneyViewer
      : neutralFinancialNarrative
        ? narrativeStayConfirmed(history.narrativeStatus)
        : linkedGuestBanner === "own_wording";
  // A linked guest's "Booking confirmed" is not the state's own wording, so it
  // does not take the state's tone: it is calm whatever the owner's banner is.
  const narrativeTone: BookingNarrativeTone = neutralFinancialNarrative
    ? "info"
    : bookingNarrativeTone(bookingNarrative.state);
  const { paymentRequiredDescription } = messages;
  return (
    <>
      {/* #3278: the audience gate is the LOADER's, not this component's. It
          used to be a `viewer.canViewAsAdmin` test right here — a THIRD answer
          to "who is an officer for this verdict", wider than the one the
          history loader applies to the same booking's same verdict on the same
          page. `history.moneyReconciliation` arrives already gated, so the two
          can no longer disagree. */}
      <BookingMoneyReconciliationNotice view={history.moneyReconciliation} />
      {showCompletePaymentCard && (
        <div className="rounded-md border border-warning-6 bg-warning-3 px-4 py-3 text-sm text-warning-11">
          <p className="font-medium">Payment required</p>
          <p>{paymentRequiredDescription}</p>
          <p className="mt-1">
            <a href="#payment" className="font-medium underline">
              Go to payment
            </a>
          </p>
        </div>
      )}

      {isDeleted ? (
        <div className="rounded-md border border-danger-6 bg-danger-3 px-4 py-3 text-sm text-danger-11">
          <p className="font-medium">Deleted cancelled booking</p>
          <p>
            Deleted {booking.deletedAt ? club.instantDateTime(booking.deletedAt) : ""}
            {booking.deletedBy
              ? ` by ${booking.deletedBy.firstName} ${booking.deletedBy.lastName}`
              : ""}
            .
          </p>
          {booking.deletedReason ? (
            <p className="mt-1">Reason: {booking.deletedReason}</p>
          ) : null}
        </div>
      ) : null}

      {showNarrative ? (
        <div
          data-tone={narrativeTone}
          className={`space-y-1 rounded-md border px-4 py-3 text-sm ${NARRATIVE_BANNER_TONE_CLASSES[narrativeTone]}`}
        >
          <p className="font-medium">{neutralFinancialNarrative ? "Booking confirmed" : bookingNarrative.headline}</p>
          <p>{neutralFinancialNarrative ? "This stay is confirmed." : bookingNarrative.message}</p>
          {!neutralFinancialNarrative ? <p>{bookingNarrative.nextStep}</p> : null}
        </div>
      ) : null}

      {hasProvisionalChildren ? (
        <div className="space-y-1 rounded-md border border-info-6 bg-info-3 px-4 py-3 text-sm text-info-11">
          <p className="font-medium">
            {provisionalChildGuestCount} non-member guest
            {provisionalChildGuestCount === 1 ? "" : "s"} held provisionally
          </p>
          {nonOwnerAdminViewer ? (
            <p>
              The member&apos;s own place is confirmed once they pay for this
              booking. Their non-member guests are held in a linked provisional
              booking — <strong>no beds are reserved for them</strong> until
              they are confirmed and paid for closer to the stay.
            </p>
          ) : (
            <p>
              Your own place is confirmed once you pay for this booking. Your
              non-member guests are held in a linked provisional booking —{" "}
              <strong>no beds are reserved for them</strong> until they are
              confirmed and paid for closer to your stay. We&apos;ll be in touch
              before then.
            </p>
          )}
        </div>
      ) : null}

      {isProvisionalChild ? (
        <div className="space-y-1 rounded-md border border-info-6 bg-info-3 px-4 py-3 text-sm text-info-11">
          <p className="font-medium">Provisional non-member guests</p>
          <p>
            This is the non-member portion of{" "}
            {nonOwnerAdminViewer ? "the" : "your"} party, linked to{" "}
            {nonOwnerAdminViewer ? "the" : "your"}{" "}
            <Link
              href={`/bookings/${booking.parentBooking!.id}`}
              className="font-medium underline"
            >
              member booking
            </Link>
            . <strong>No beds are held</strong> for these guests until they are
            confirmed and paid for — nothing has been charged yet.
          </p>
        </div>
      ) : null}

      {isFlaggedProvisional ? (
        <div className="space-y-1 rounded-md border border-warning-6 bg-warning-3 px-4 py-3 text-sm text-warning-11">
          <p className="font-medium">Provisional booking — no beds held yet</p>
          {nonOwnerAdminViewer ? (
            <p>
              The member asked us to only confirm this booking if their guests
              can come, so{" "}
              <strong>no beds are held and nothing has been charged</strong>.
              The whole party — the member and their guests — is confirmed once
              the guests are confirmed and paid for closer to the stay.
            </p>
          ) : (
            <p>
              You asked us to only confirm this booking if your guests can come,
              so <strong>no beds are held and nothing has been charged</strong>.
              We&apos;ll confirm the whole party — you and your guests — once
              your guests are confirmed and paid for closer to your stay.
            </p>
          )}
        </div>
      ) : null}

      {/* #2266 (absorbing #2265's notice surface): a stored credit election is
          a promise the pay step keeps, and the member must see that promise on
          every re-entry — draft save lands here, Resume lands here. Wording is
          the owner-decided sentence from the signed-off mockup. Only shown
          while a consumer will still honour the election (the same statuses
          the edit path may write one onto), and never on a deleted booking.

          Audience (MED-2): the OWNER hears the second-person promise, an
          admin-type viewer the third-person one; a viewer who cannot see the
          owner's credit (`canSeeOwnerCredit` false — a linked guest) sees
          nothing at all, as with the page's other credit surfaces (#3991; see
          resolveCreditElectionNoticeAudience). */}
      {(() => {
        const creditNoticeAudience = resolveCreditElectionNoticeAudience({
          isBookingOwner,
          canSeeOwnerCredit: viewer.canSeeOwnerCredit,
        });
        return !isDeleted &&
          creditNoticeAudience !== null &&
          booking.creditElectionCents != null &&
          booking.creditElectionCents > 0 &&
          ["DRAFT", "AWAITING_REVIEW", "PAYMENT_PENDING"].includes(
            booking.status,
          ) ? (
          <div className="space-y-1 rounded-md border border-success-6 bg-success-3 px-4 py-3 text-sm text-success-11">
            <p className="font-medium">
              {creditNoticeAudience === "admin"
                ? `The member's ${money.cents(booking.creditElectionCents)} credit choice is saved and will be applied when they confirm.`
                : `Your ${money.cents(booking.creditElectionCents)} credit choice is saved and will be applied when you confirm.`}
            </p>
            <p>
              {creditNoticeAudience === "admin"
                ? "No credit has been taken from their balance yet — it is applied at payment, against the balance and price at that moment."
                : "Nothing has been taken from your balance yet — your credit is applied when you pay, against your balance and the price at that moment."}
            </p>
          </div>
        ) : null;
      })()}
    </>
  );
}
