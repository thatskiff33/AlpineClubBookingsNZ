import type { BoundClubFormat } from "@/lib/club-format-bound";
import { CancelBookingButton } from "@/components/cancel-booking-button";
import { DeleteBookingButton } from "@/components/delete-booking-button";
import { RefundAppealButton } from "@/components/refund-appeal-button";
import { ORGANISER_CARD_APPEAL_PENDING_MEMBER_NOTE } from "@/lib/group-organiser-paid";
import { appealCardRefundOwedMemberNote } from "@/lib/refund-request-card-refund-copy";
import type { BookingDetailRecord } from "../_lib/load-booking-detail";
import type { BookingDetailViewer } from "../_lib/booking-detail-viewer";
import type { BookingDetailEditAccess } from "../_lib/booking-detail-edit-access";
import type { BookingDetailPayment } from "../_lib/booking-detail-payment";
import type { BookingDetailMessages } from "../_lib/booking-detail-messages";

/**
 * THE LIFECYCLE ACTIONS (#2958): cancel, delete (draft or soft-delete
 * cancelled) and the refund appeal. Each button fronts a server route that
 * authorizes for itself; the gates here are the page's own, unchanged, so no
 * button is offered that its route would refuse. Moved verbatim from
 * `page.tsx`.
 */
export function BookingLifecycleActions({
  booking,
  viewer,
  access,
  payment,
  messages,
  canDeleteDraft,
  canSoftDeleteCancelled,
  backHref,
  money,
  organiserCardAppeal = false,
  organiserCardAppealPending = false,
}: {
  booking: BookingDetailRecord;
  viewer: BookingDetailViewer;
  access: BookingDetailEditAccess;
  payment: BookingDetailPayment;
  messages: BookingDetailMessages;
  canDeleteDraft: boolean;
  canSoftDeleteCancelled: boolean;
  backHref: string;
  money: BoundClubFormat;
  /** #3956: the appeal ceiling is the group organiser's card payment's (`organiserCardAppealCeilingFor`). */
  organiserCardAppeal?: boolean;
  /** #3956: ...and the group cancel's own refund to that card is not made yet, so the appeal waits (`combinedRefundPending`). */
  organiserCardAppealPending?: boolean;
}) {
  const { viewerAuthorizationRole, actingOnBehalf, canManageBooking, refusalAudience } = viewer;
  const { canCancel, isDeleted } = access;
  const { refundAppealDescription } = messages;
  // Refund appeals: owner-or-Full-Admin only, matching the backing route
  // (/api/bookings/[id]/refund-request, owner-or-hasAdminAccess). The #1289
  // read-only guard also admits Booking Officers and read-only admins to this
  // page, and they would be refused the list and the form alike.
  const mayReadAppeals = canManageBooking && !isDeleted && booking.status === "CANCELLED";
  // ALP-1201: the appeals already made always show; only a new one needs money
  // left to refund. The route refuses one on a REFUNDED payment whatever the
  // ceiling says, so there the form's maximum is zero.
  const paymentTakesAppeals = Boolean(booking.payment) && booking.payment?.status !== "REFUNDED";
  const maxRefundableCents = paymentTakesAppeals ? payment.maxRefundableCents : 0;
  const appealCardRefundOwedCents = paymentTakesAppeals ? payment.appealCardRefundOwedCents : 0;
  const hasAppeals = booking.refundRequests.length > 0;
  const hasPendingAppeal = booking.refundRequests.some((request) => request.status === "PENDING");
  return (
    <>
      {canCancel && (
        <CancelBookingButton
          bookingId={booking.id}
          refundAppealDescription={refundAppealDescription}
          onBehalfOfMember={actingOnBehalf}
          // Issue #1705: the notify dialog shows iff the cancel route will
          // honour the choice — viewerAuthorizationRole is the same
          // booking-management role the route resolves for its 403 gate.
          canChooseMemberEmail={viewerAuthorizationRole === "ADMIN"}
          canOverrideHostingCoverage={viewerAuthorizationRole === "ADMIN"}
          // #2259: with the switch on there is no email choice to honour, so
          // the dialog states that instead of asking. Spread rather than a
          // conditional value, so a member's payload carries no `noEmails` KEY
          // at all — React Flight serialises the key too, and `noEmails:false`
          // would still tell a member the switch exists.
          {...(viewerAuthorizationRole === "ADMIN"
            ? { noEmails: booking.noEmails }
            : {})}
        />
      )}

      {canDeleteDraft ? (
        <DeleteBookingButton
          bookingId={booking.id}
          mode="draft"
          returnHref={backHref}
          audience={refusalAudience}
        />
      ) : null}

      {canSoftDeleteCancelled ? (
        <DeleteBookingButton
          bookingId={booking.id}
          mode="cancelled"
          returnHref={backHref}
          audience={refusalAudience}
        />
      ) : null}

      {mayReadAppeals &&
        paymentTakesAppeals &&
        organiserCardAppealPending &&
        // ALP-1201: never "you can appeal once" beside an appeal already waiting.
        !hasPendingAppeal && (
          // A wait, not "nothing left": the button stays hidden (the member's
          // appeal route refuses meanwhile) and the line says why.
          <p className="text-sm text-muted-foreground">{ORGANISER_CARD_APPEAL_PENDING_MEMBER_NOTE}</p>
        )}
      {mayReadAppeals && (hasAppeals || maxRefundableCents > 0) && (
        <RefundAppealButton
          bookingId={booking.id}
          audience={refusalAudience}
          maxRefundableCents={maxRefundableCents}
          description={refundAppealDescription}
          organiserCardRefund={organiserCardAppeal}
          cardRefundOwedCents={appealCardRefundOwedCents}
          // A new array on every refresh, so the list is read again with the page.
          pageAppeals={booking.refundRequests.map(({ status }) => ({ status }))}
        />
      )}
      {mayReadAppeals && !hasAppeals && maxRefundableCents <= 0 && appealCardRefundOwedCents > 0 && (
        // #4124: the button is hidden because a card refund not yet made is
        // everything left to refund - say so rather than hide it silently.
        // ALP-1201: with an appeal made, the list above says it instead, so it
        // can leave out a figure the list already gives.
        <p className="text-sm text-muted-foreground">
          {appealCardRefundOwedMemberNote(appealCardRefundOwedCents, [], true, money.cents)}
        </p>
      )}
    </>
  );
}
