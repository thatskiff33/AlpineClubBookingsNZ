import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { humanizeStatus } from "@/lib/status-colors";
import type { BookingReviewNoticesData } from "../_lib/booking-detail-review-notices";
import type { BookingDetailViewer } from "../_lib/booking-detail-viewer";
import type { BookingDetailEditAccess } from "../_lib/booking-detail-edit-access";
import type { BoundClubTime } from "@/lib/club-time";
import { memberCancelRefusal } from "@/lib/booking-cancel-eligibility";
import { editSkipsBookingLifecycle } from "@/lib/booking-edit-policy";
import { isNoRoomReview, reviewReasonLabel } from "@/lib/review-reason-label";

/**
 * WHO MADE IT AND WHAT WAS ASKED (#2958): the created-on-behalf note, the
 * admin-review notice and the change-request list. `bookingReviewNoticesFor` has
 * already left out what this viewer may not read (ALP-1275), so nothing here
 * gates on it.
 *
 * #3500: the pending-review paragraph reads `access.canModify` rather than the
 * viewer. A youth-only booking a member created is PARKED in `AWAITING_REVIEW`,
 * which every edit door refuses, so telling that member to "amend the booking to
 * include an adult" promised what the tree cannot do; and a PAID booking FLAGGED
 * for review (which can be amended, and clears in place) has already been paid,
 * so "payment cannot be taken" was wrong there. Each sentence now shows only
 * where it is true. ALP-1276: an unpaid booking outside `AWAITING_REVIEW` with
 * its review open (an old one, or one a guest left) waits too, and says so.
 * ALP-1356: once the booking has ended nobody will decide its review, so the
 * notice says that instead of promising a decision. ALP-1283: one holding no
 * beds says so, and says when a draft is removed, since its pay card is hidden;
 * and adding an adult to it needs room, unless this viewer's edit skips that check.
 */
export function BookingReviewNotices({
  booking,
  club,
  viewer,
  access,
}: {
  booking: BookingReviewNoticesData;
  club: BoundClubTime;
  viewer: BookingDetailViewer;
  access: BookingDetailEditAccess;
}) {
  // #3497: the one place the OWNER is told why there is no Cancel button on a
  // booking under review, and what to do instead. The sentence is drawn from
  // `memberCancelRefusal`, the same home the preview and cancel routes refuse
  // with, so the page can never say something the API would contradict. Only
  // for the owner (an officer's door is their own review queue), only while
  // the status is the one the member set excludes, and only while `canCancel`
  // really is false — so the line disappears if the rule is ever widened.
  const ownerCancelNotice =
    viewer.isBookingOwner &&
    booking.status === "AWAITING_REVIEW" &&
    !access.canCancel
      ? memberCancelRefusal(booking.status)
      : null;
  // ALP-1442: this one owes nothing and no child is why, so neither paying nor adding an adult helps.
  const noRoomReview = isNoRoomReview(booking);
  const endedBeforeReview = booking.adminReviewStatus === "PENDING" && !booking.reviewAwaitsOfficer;
  const amendNeedsRoom =
    !booking.holdsBeds && !editSkipsBookingLifecycle(booking.status, viewer.viewerAuthorizationRole);
  return (
    <>
      {booking.createdBy && (
        <div className="rounded-md bg-muted border border-border px-4 py-3 text-sm text-muted-foreground">
          Created by <strong>{booking.createdBy.firstName} {booking.createdBy.lastName}</strong> (admin) on behalf of this member
        </div>
      )}

      {booking.requiresAdminReview && (
        <div className="space-y-2 rounded-md border border-warning-6 bg-warning-3 px-4 py-3 text-sm text-warning-11">
          <p>
            <strong>
              {endedBeforeReview
                ? "This booking ended before an admin reviewed it."
                : booking.reviewAwaitsOfficer
                  ? "Awaiting admin review."
                  : booking.adminReviewStatus === "APPROVED"
                    ? "Approved by admin."
                    : booking.adminReviewStatus === "REJECTED"
                      ? "Declined by admin."
                      : "Admin review required."}
            </strong>{" "}
            {!endedBeforeReview && (booking.adminReviewReason ?? "This booking needs manual review by an admin.")}
          </p>
          {booking.reviewAwaitsOfficer && !noRoomReview &&
            (booking.paymentWaitsForReview || access.canModify) && (
              <p>
                {booking.paymentWaitsForReview &&
                  (booking.status === "AWAITING_REVIEW"
                    ? "Payment cannot be taken until an admin approves, and the booking cannot be changed while it is under review."
                    : "Payment cannot be taken until an admin approves.")}
                {booking.paymentWaitsForReview && access.canModify && " "}
                {access.canModify &&
                  (amendNeedsRoom
                    ? "You can amend the booking so that an adult stays every night a child does, which clears this flag, once the lodge has room for the whole party, or on other dates."
                    : "You can amend the booking so that an adult stays every night a child does if you would like to clear this flag.")}
              </p>
            )}
          {booking.reviewAwaitsOfficer && booking.paymentWaitsForReview && !booking.holdsBeds && (
            <p data-testid="review-no-beds-notice">
              <strong>No beds are held for this booking.</strong>{" "}
              {!noRoomReview && "Once an admin approves it, it can be paid only if the lodge has room then."}
              {booking.status === "DRAFT" && booking.draftExpiresAt && (
                <>
                  {" "}
                  This draft is removed after {club.instantDateTime(booking.draftExpiresAt)}{" "}
                  unless it has been paid by then, even if an admin has not
                  decided.
                </>
              )}
            </p>
          )}
          {booking.memberReviewJustification && (
            <p>
              <span className="font-medium">{reviewReasonLabel(booking.memberReviewJustification, "Your reason")}:</span>{" "}
              {booking.memberReviewJustification}
            </p>
          )}
          {booking.adminReviewNotes && booking.adminReviewStatus !== "PENDING" && (
            <p>
              <span className="font-medium">Admin note:</span> {booking.adminReviewNotes}
            </p>
          )}
        </div>
      )}

      {ownerCancelNotice && (
        <p
          data-testid="owner-cancel-notice"
          className="rounded-md border border-border bg-muted px-4 py-3 text-sm text-muted-foreground"
        >
          {ownerCancelNotice}
        </p>
      )}

      {booking.changeRequests.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle headingLevel={2}>Change Requests</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {booking.changeRequests.map((request) => (
              <div key={request.id} className="rounded-md border p-3 text-sm">
                <div className="flex items-center justify-between gap-3">
                  <p className="font-medium">
                    {request.summary}
                  </p>
                  <Badge variant={request.status === "REQUESTED" ? "outline" : "secondary"}>
                    {humanizeStatus(request.status)}
                  </Badge>
                </div>
                <p className="mt-1 text-muted-foreground">
                  Submitted{" "}
                  {club.instantDate(request.createdAt)}
                </p>
                {request.reason ? (
                  <p className="mt-2 text-muted-foreground">{request.reason}</p>
                ) : null}
                {/* The officer's MEMBER-FACING explanation (#2562), labelled so
                    the member knows who wrote it and can act on it. The officer
                    panel says this field is member-visible before they submit
                    it; the internal note is a different column and is neither
                    selected above nor rendered anywhere here. */}
                {request.adminNotes ? (
                  <div className="mt-2">
                    <p className="font-medium">What the club said</p>
                    <p className="mt-1 whitespace-pre-wrap text-muted-foreground">
                      {request.adminNotes}
                    </p>
                  </div>
                ) : null}
              </div>
            ))}
          </CardContent>
        </Card>
      )}
    </>
  );
}
