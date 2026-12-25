"use client";

import Link from "next/link";
import { useId, useState } from "react";
import { useRouter } from "next/navigation";

import { bookingWrite } from "@/components/booking-control-refusals";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { promoActionPayload, type PromoAction } from "@/components/edit-booking/hooks/use-promo-selection";
import type { Guest } from "@/components/edit-booking/types";
import { sendWrite } from "@/hooks/refused-write";
import { buildBookingRequestsHref } from "@/lib/admin-booking-requests-path";
import { jsonObjectOrNull } from "@/lib/api-error-message";
import {
  changeRequestPromoChangeSchema,
  type ChangeRequestPromoChange,
} from "@/lib/booking-change-request-promo";

/**
 * #4533: what Edit Booking says on a FINISHED stay, in place of a Save that
 * cannot apply.
 *
 * A finished stay is locked to Save (`getBookingEditPolicy`), for officers too:
 * its corrections run inside the change-request approval (#3750). The promo
 * control still validated and showed the discount, so an officer chose a code
 * and Save simply did nothing. This card says why, and — for a promo code, the
 * one change an officer can raise for a finished stay — sends it as a promo
 * correction request and opens it in the queue, where approving applies it.
 *
 * Rendered by the panel only for an officer on a finished stay with a pending
 * edit (`editPolicy.finishedStayPromoCorrection`).
 */

/**
 * The officer's promo choice as a correction request carries it — Edit
 * Booking's own promo fields (`promoActionPayload`), read through the request's
 * schema — or null for no choice, a removal, or targets for guests being added.
 */
export function promoActionAsCorrection(
  promoAction: PromoAction,
  remainingGuests: readonly Pick<Guest, "id">[],
): ChangeRequestPromoChange | null {
  const parsed = changeRequestPromoChangeSchema.safeParse(promoActionPayload(promoAction, remainingGuests));
  return parsed.success ? parsed.data : null;
}

export const FINISHED_STAY_SAVE_LOCKED_MESSAGE =
  "This stay has finished, so Save can't change it.";

export function FinishedStayPromoCorrectionCard({
  bookingId,
  promoChange,
  otherChanges,
  promoRemoved,
}: {
  bookingId: string;
  /** The promo code(s) the officer chose, as Edit Booking would send them; null when none. */
  promoChange: ChangeRequestPromoChange | null;
  /** The edit also changes something other than the promo code. */
  otherChanges: boolean;
  /** The officer chose to remove the promo code. */
  promoRemoved: boolean;
}) {
  const router = useRouter();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [pendingRequestId, setPendingRequestId] = useState<string | null>(null);
  const canSend = Boolean(promoChange) && !otherChanges && !submitting;
  const statusId = useId();
  // Why Send is unavailable, or why nothing can be sent at all — one sentence
  // in the card's persistent status region.
  const statusMessage = promoRemoved
    ? "A promo code can't be removed from a finished stay."
    : !promoChange
      ? "Only a promo code can be sent as a correction from here. A guest or date correction is made by approving the member's change request."
      : otherChanges
        ? "Only the promo code can be sent as a correction from here. Undo the other changes first."
        : "";

  async function send() {
    if (!promoChange || otherChanges) return;
    setSubmitting(true);
    setError("");
    setPendingRequestId(null);
    // The request is recorded before its alert goes out, so a lost reply may
    // follow one already in the queue (#5347).
    const reply = await sendWrite(
      () =>
        fetch(`/api/bookings/${bookingId}/change-requests`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ promoChange }),
        }),
      bookingWrite("admin", "promoCorrection"),
    );
    setSubmitting(false);
    if (reply.ok) {
      router.push(buildBookingRequestsHref("changes", { requestId: String(reply.body.id) }));
      return;
    }
    setError(reply.message);
    // A refusal because another request is waiting names that request.
    const waitingId = jsonObjectOrNull(reply.body)?.requestId;
    if (typeof waitingId === "string") setPendingRequestId(waitingId);
  }

  return (
    <Card data-testid="finished-stay-promo-correction">
      <CardHeader>
        <CardTitle headingLevel={2}>{FINISHED_STAY_SAVE_LOCKED_MESSAGE}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <p className="text-muted-foreground">
          Changes to a stay that has finished are made by approving a change
          request, so the fee rules, settlement and Xero all run the way they
          do for any other correction.
        </p>
        {promoChange && !promoRemoved ? (
          <>
            <p>
              To apply this promo code, send it as a promo correction request.
              Approving it in Booking change requests applies the code exactly
              as Save would (who it is assigned to and its limits still apply),
              counts it as used, and settles the reduction — as account credit
              unless you choose a refund.
            </p>
            <Button
              type="button"
              onClick={send}
              disabled={!canSend}
              aria-describedby={statusMessage ? statusId : undefined}
            >
              {submitting ? "Sending..." : "Send as a promo correction request"}
            </Button>
          </>
        ) : null}
        {/* Mounted for the card's whole life and only its text changes, so a
            screen reader announces each new reason: a live region inserted
            already populated is dropped by some screen-reader/browser pairings
            (the pattern `requested-room-editor.tsx` documents). */}
        <p id={statusId} role="status" className="min-h-4">
          {statusMessage}
        </p>
        <div role="alert" className="text-destructive">
          {error ? (
            <>
              {error}
              {pendingRequestId ? (
                <>
                  {" "}
                  <Link
                    className="underline"
                    href={buildBookingRequestsHref("changes", { requestId: pendingRequestId })}
                  >
                    Open the pending request
                  </Link>
                </>
              ) : null}
            </>
          ) : null}
        </div>
      </CardContent>
    </Card>
  );
}
