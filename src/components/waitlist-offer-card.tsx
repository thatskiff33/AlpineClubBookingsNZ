"use client";

import { useState, useEffect, type ReactNode } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { FocusedActionError } from "@/components/focused-action-error";
import { useClubTime } from "@/components/club-time-provider";
import { formatStayDate, parseInstant } from "@/lib/club-time";
import { parseDateOnly } from "@/lib/date-only";
import {
  WAITLIST_OFFER_DATES_CHANGED,
  WAITLIST_OFFER_NOT_BOOKED_YET,
  departedGuestsNote,
  waitlistNightsPassed,
  waitlistMembersAskedAgainNote,
  waitlistNightsPassedNote,
  waitlistReviewNote,
} from "@/lib/waitlist-nights-passed-wording";
import {
  WAITLIST_CONFIRM_AWAITING_OPERATOR_MESSAGE,
  WAITLIST_CONFIRM_RELEASED_UNAVAILABLE_MESSAGE,
  WAITLIST_OFFER_NIGHTS_CHANGED_CODE,
  isWaitlistConfirmAwaitingOperator,
  isWaitlistOfferRevoked,
} from "@/lib/waitlist-confirm-recovery-contract";
import { unverifiedWriteMessage } from "@/lib/unverified-write-copy";
import { formatCents } from "@/lib/utils";
import { useClubFormat } from "@/components/club-format-provider";

/** What the offer covers, as `YYYY-MM-DD` lodge nights. */
interface OfferTerms {
  reviewBeforePayment?: boolean;
  /** Invited members are asked again at another lodge (`INV-GUEST-021`). */
  membersAskedAgain?: boolean;
  removedGuestCount?: number;
  checkIn: string;
  checkOut: string;
  priceCents: number;
}

interface WaitlistOfferCardProps extends Pick<OfferTerms, "reviewBeforePayment" | "membersAskedAgain" | "removedGuestCount"> {
  bookingId: string;
  expiresAt: string;
  checkIn: string;
  checkOut: string;
  /** The check-in the member asked for, once a night has passed (`INV-CAP-044`). */
  requestedCheckIn: string | null;
  finalPriceCents: number;
  // Cross-lodge offer (ADR-004): the alternate lodge and the price quoted
  // for it. Both null for a same-lodge offer, which renders as before.
  offeredLodgeName?: string | null;
  offeredPriceCents?: number | null;
}

/** The countdown shown on an open offer, refreshed every minute. */
function useOfferTimeLeft(expiresAt: string): string {
  const [timeLeft, setTimeLeft] = useState("");

  useEffect(() => {
    function updateCountdown() {
      const now = Date.now();
      const expires = new Date(expiresAt).getTime();
      const diff = expires - now;

      if (diff <= 0) {
        setTimeLeft("Expired");
        return;
      }

      const hours = Math.floor(diff / (1000 * 60 * 60));
      const minutes = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60));
      setTimeLeft(`${hours}h ${minutes}m remaining`);
    }

    updateCountdown();
    const interval = setInterval(updateCountdown, 60000);
    return () => clearInterval(interval);
  }, [expiresAt]);

  return timeLeft;
}

export function WaitlistOfferCard({
  bookingId,
  expiresAt,
  checkIn,
  checkOut,
  requestedCheckIn,
  reviewBeforePayment,
  membersAskedAgain,
  removedGuestCount,
  finalPriceCents,
  offeredLodgeName,
  offeredPriceCents,
}: WaitlistOfferCardProps) {
  const format = useClubFormat();
  const clubTime = useClubTime();
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState("");
  // Why the CTA is gone. `status-unverified` = we could not read the outcome, so
  // another confirm might duplicate a write. `offer-consumed` = the server told
  // us the offer no longer exists, so another confirm is guaranteed to fail with
  // "Booking is not in WAITLIST_OFFERED status" (#2623 T8). Both hide the CTA and
  // both offer the reload; only the heading and the copy differ, because the two
  // situations are not the same thing and were previously conflated (the second
  // one simply left the button live).
  const [confirmSuppressed, setConfirmSuppressed] = useState<
    "status-unverified" | "offer-consumed" | null
  >(null);
  const timeLeft = useOfferTimeLeft(expiresAt);
  // Refreshed quote after an OFFER_PRICE_CHANGED rejection; the member
  // re-confirms at this figure.
  const [updatedPriceCents, setUpdatedPriceCents] = useState<number | null>(null);
  const isCrossLodge = offeredPriceCents !== null && offeredPriceCents !== undefined;
  const offered: OfferTerms = {
    checkIn,
    checkOut,
    priceCents: updatedPriceCents ?? offeredPriceCents ?? finalPriceCents,
    reviewBeforePayment,
    membersAskedAgain,
    removedGuestCount,
  };
  // A night passed before the member confirmed, so the server asks them again at
  // the nights left. `before` is what the card was showing when it did.
  const [nightsChanged, setNightsChanged] = useState<{ before: OfferTerms; now: OfferTerms } | null>(null);
  const terms = nightsChanged?.now ?? offered;
  const displayPriceCents = terms.priceCents;
  const nightsPassedNote = nightsChanged
    ? null
    : waitlistNightsPassedNote(
        {
          requestedCheckIn: requestedCheckIn ? parseDateOnly(requestedCheckIn) : null,
          today: clubTime.today(),
          checkIn: parseDateOnly(checkIn),
          checkOut: parseDateOnly(checkOut),
        },
        format,
      );

  async function handleConfirm() {
    setConfirming(true);
    setError("");

    try {
      const res = await fetch(`/api/bookings/${bookingId}/waitlist-confirm`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ checkIn: terms.checkIn }),
      });

      let data: {
        success?: boolean;
        newBookingId?: string;
        code?: string;
        error?: string;
        updatedPriceCents?: number;
        // #2623 T8 — the server's positive statement that the offer this card is
        // showing has already been consumed.
        offerRevoked?: boolean;
        waitlistPlaceRestored?: boolean;
        awaitingOperatorRecovery?: boolean;
      } & Partial<OfferTerms>;
      try {
        data = (await res.json()) as typeof data;
      } catch {
        showUnconfirmedStatus();
        return;
      }

      if (res.ok && data.success) {
        if (data.newBookingId) {
          // Cross-lodge accept: the entry was replaced by a fresh booking at the
          // offered lodge — hard-navigate there. A full load (not router.push)
          // keeps the F28 guarantee that the CTA can never stick on "Confirming…".
          window.location.assign(`/bookings/${data.newBookingId}`);
          return;
        }
        // Hard reload: the confirm POST succeeded server-side, so re-render the
        // page from the server to its new status (CONFIRMED/PENDING/PAID) with a
        // full document reload. `confirming` stays true until the reload navigates,
        // so the CTA can never stick on "Confirming…". A soft router.refresh()
        // raced the server re-render and could leave the button frozen (#1371 F28).
        window.location.reload();
        return;
      }

      if (res.ok) {
        // A successful HTTP response without the success contract is just as
        // ambiguous as an unreadable response: the write may have landed, so
        // another confirm must remain unavailable until canonical state reloads.
        showUnconfirmedStatus();
        return;
      }

      // #2623 T8 — BEFORE the generic refusal handler, and keyed on the flag
      // rather than the code. `HOSTING_COVERAGE_PARTICIPANT_RETRY` arrives from
      // two places: a phase-one refusal (the claim rolled back, the offer is
      // still live, and keeping the CTA enabled is right) and a phase-two
      // failure (the offer was already consumed). Only the flag distinguishes
      // them, and without it this card invited a second click that could only
      // ever answer "Booking is not in WAITLIST_OFFERED status".
      if (isWaitlistOfferRevoked(data)) {
        showOfferConsumedStatus(
          data.error ||
            (isWaitlistConfirmAwaitingOperator(data)
              ? WAITLIST_CONFIRM_AWAITING_OPERATOR_MESSAGE
              : WAITLIST_CONFIRM_RELEASED_UNAVAILABLE_MESSAGE),
        );
        return;
      }

      if (
        data.code === WAITLIST_OFFER_NIGHTS_CHANGED_CODE &&
        data.checkIn &&
        data.checkOut &&
        typeof data.priceCents === "number"
      ) {
        showChangedNights({
          checkIn: data.checkIn,
          checkOut: data.checkOut,
          priceCents: data.priceCents,
          reviewBeforePayment: data.reviewBeforePayment ?? terms.reviewBeforePayment,
          membersAskedAgain: data.membersAskedAgain ?? terms.membersAskedAgain,
          removedGuestCount: (terms.removedGuestCount ?? 0) + (data.removedGuestCount ?? 0),
        });
        return;
      }

      if (
        data.code === "OFFER_PRICE_CHANGED" &&
        typeof data.updatedPriceCents === "number"
      ) {
        const priceCents = data.updatedPriceCents;
        setUpdatedPriceCents(priceCents);
        setNightsChanged((changed) => changed && { ...changed, now: { ...changed.now, priceCents } });
      }
      setError(data.error || "Failed to confirm booking");
      setConfirming(false);
    } catch {
      showUnconfirmedStatus();
    }
  }

  function showChangedNights(now: OfferTerms) {
    const passed = waitlistNightsPassed(
      {
        requestedCheckIn: parseDateOnly(terms.checkIn),
        today: clubTime.today(),
        checkIn: parseDateOnly(now.checkIn),
        checkOut: parseDateOnly(now.checkOut),
      },
      format,
    );
    setNightsChanged({ before: terms, now });
    setError(
      `${passed ?? WAITLIST_OFFER_DATES_CHANGED}. ${WAITLIST_OFFER_NOT_BOOKED_YET} ` +
        "Please check the new dates and price, then confirm.",
    );
    setConfirming(false);
  }

  function showUnconfirmedStatus() {
    // #2668: this sentence was written here first (#2623 T8) and is now the
    // shared wording every unverified write in the app uses. Byte-for-byte the
    // same string it always was — it just no longer lives in one component.
    setError(
      unverifiedWriteMessage(
        "this offer was confirmed",
        "Reload the booking and check its current status before trying again.",
      ),
    );
    setConfirmSuppressed("status-unverified");
    setConfirming(false);
  }

  function showOfferConsumedStatus(message: string) {
    setError(message);
    setConfirmSuppressed("offer-consumed");
    setConfirming(false);
  }

  const isExpired = timeLeft === "Expired";
  const reviewNote = waitlistReviewNote({
    membersAskedAgain: terms.membersAskedAgain,
    reviewBeforePayment: terms.reviewBeforePayment,
    priceCents: displayPriceCents,
  });
  const askedAgainNote = waitlistMembersAskedAgainNote(terms);
  const price = formatCents(displayPriceCents, format);
  const expiresInstant = parseInstant(expiresAt);

  return (
    <Card className="border-primary/30 bg-card">
      <CardHeader>
        <CardTitle headingLevel={2} className="text-foreground">
          {nightsChanged ? "This offer has changed" : "A Spot Has Opened Up!"}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {isCrossLodge ? (
          <OtherLodgeOffer lodgeName={offeredLodgeName} price={price} />
        ) : nightsChanged ? null : (
          <p className="text-sm text-muted-foreground">
            A spot has become available for your waitlisted booking. Confirm now to secure your place.
          </p>
        )}

        <FocusedActionError
          id="waitlist-confirm-error"
          error={error}
          className={nightsChanged && confirmSuppressed === null ? "border-warning-6 bg-warning-3 text-warning-11" : undefined}
          heading={
            confirmSuppressed === "status-unverified"
              ? "Confirmation status could not be verified"
              : confirmSuppressed === "offer-consumed"
                ? "This offer is no longer open"
                : undefined
          }
          action={
            confirmSuppressed !== null ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => window.location.reload()}
              >
                Reload booking status
              </Button>
            ) : undefined
          }
        />

        <dl className="space-y-1 text-sm">
          <OfferLine label="Check-in">{formatStayDate(terms.checkIn, format)}</OfferLine>
          <OfferLine label="Check-out">{formatStayDate(terms.checkOut, format)}</OfferLine>
          <OfferLine label="Price">
            {price}
            {nightsChanged && nightsChanged.before.priceCents !== displayPriceCents
              ? ` (was ${formatCents(nightsChanged.before.priceCents, format)})`
              : ""}
          </OfferLine>
          {nightsChanged && expiresInstant && (
            <OfferLine label="Offer still ends">{clubTime.instantDateTime(expiresInstant)}</OfferLine>
          )}
        </dl>

        {nightsPassedNote && (
          <p className="rounded-md border border-info-6 bg-info-3 p-3 text-sm text-info-11">
            {nightsPassedNote} You keep your place in line.
          </p>
        )}

        <OfferCountdown timeLeft={timeLeft} isExpired={isExpired} />

        {!!terms.removedGuestCount && <p className="text-sm">{departedGuestsNote(terms.removedGuestCount)}</p>}
        {askedAgainNote && <p className="text-sm">{askedAgainNote}</p>}
        {(reviewNote || displayPriceCents > 0) && (
          <p className="text-sm text-muted-foreground">
            {reviewNote ?? "You will be prompted to complete payment after confirming."}
          </p>
        )}

        <div className="flex gap-3">
          {confirmSuppressed === null ? (
            <Button
              onClick={handleConfirm}
              disabled={confirming || isExpired}
            >
              {confirming
                ? "Confirming..."
                : isCrossLodge
                  ? `Confirm at ${offeredLodgeName ?? "this lodge"} for ${price}`
                  : nightsChanged
                    ? `Confirm for ${price}`
                    : "Confirm Booking"}
            </Button>
          ) : null}
        </div>
      </CardContent>
    </Card>
  );
}

function OfferCountdown({ timeLeft, isExpired }: { timeLeft: string; isExpired: boolean }) {
  return (
    <div className="flex items-center gap-2 text-sm font-medium text-primary">
      <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" strokeWidth="1.5" stroke="currentColor">
        <path strokeLinecap="round" strokeLinejoin="round" d="M12 6v6h4.5m4.5 0a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z" />
      </svg>
      {isExpired ? (
        <span className="text-danger-11">This offer has expired</span>
      ) : (
        <span>{timeLeft}</span>
      )}
    </div>
  );
}

/** An offer at another lodge (ADR-004): which lodge, and that its price is a new one. */
function OtherLodgeOffer({ lodgeName, price }: { lodgeName?: string | null; price: string }) {
  return (
    <>
      <p className="text-sm text-muted-foreground">
        A spot has become available at{" "}
        <strong>{lodgeName ?? "another of our lodges"}</strong>, one
        of the alternate lodges you said you&apos;d accept.
      </p>
      <p className="text-sm text-muted-foreground">
        The price at this lodge for your stay is{" "}
        <strong>{price}</strong>
        , which differs from your original booking. Nothing is booked
        until you confirm this price — your original waitlist entry is
        replaced only once you do.
      </p>
    </>
  );
}

function OfferLine({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex gap-1.5">
      <dt className="text-muted-foreground">{label}:</dt>
      <dd className="font-medium text-foreground">{children}</dd>
    </div>
  );
}
