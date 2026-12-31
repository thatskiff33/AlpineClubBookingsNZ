"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { bookingWrite } from "@/components/booking-control-refusals";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { FocusedActionError } from "@/components/focused-action-error";
import { DraftReviewRequest, NightsNowCovered } from "@/components/draft-review-request";
import { sendWrite, type RefusalAudience } from "@/hooks/refused-write";
import { uncoveredChildrenAsked, type UncoveredChildNights } from "@/lib/adult-supervision-question";

interface ConfirmDraftButtonProps {
  bookingId: string;
  /** Who has agreed to come. A question asked before it changed goes (`INV-HOST-059`). */
  consentKey?: string;
  /** Who reads a refusal here (#5347): the member, or a Full Admin acting for them. */
  audience: RefusalAudience;
}

/** Keyed by its page on the party, dates and price, so a question asked before an edit goes. */
export function ConfirmDraftButton({ bookingId, consentKey, audience }: ConfirmDraftButtonProps) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState("");
  const [errorAttention, setErrorAttention] = useState(0);
  /** The nights with no adult the route asked about (`INV-HOST-058`). */
  const [uncovered, setUncovered] = useState<UncoveredChildNights[] | null>(null);
  const [covered, setCovered] = useState("");
  useEffect(() => setUncovered(null), [consentKey]);

  async function handleConfirm() {
    setConfirming(true);
    setError("");
    setCovered("");

    const reply = await sendWrite(
      () => fetch(`/api/bookings/${bookingId}/confirm-draft`, { method: "POST" }),
      bookingWrite(audience, "confirmDraft"),
    );
    setConfirming(false);
    if (reply.ok) {
      router.refresh();
      return;
    }
    const childNights = uncoveredChildrenAsked(reply.status, reply.body);
    if (childNights) {
      setUncovered(childNights);
      return;
    }
    setError(reply.message);
    setErrorAttention((value) => value + 1);
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle headingLevel={2}>Confirm Booking</CardTitle>
      </CardHeader>
      {uncovered ? (
        <CardContent>
          <DraftReviewRequest
            bookingId={bookingId}
            audience={audience}
            childNights={uncovered}
            takesFocus
            onNightsCovered={(message) => { setUncovered(null); setCovered(message); }}
          />
        </CardContent>
      ) : (
      <CardContent className="space-y-4">
        <p className="text-sm text-muted-foreground">
          This is a saved draft with no charge. Click below to confirm your booking.
        </p>
        {covered && <NightsNowCovered message={covered} />}
        <FocusedActionError
          id="confirm-draft-error"
          error={error}
          attentionKey={errorAttention}
        />
        <Button onClick={handleConfirm} disabled={confirming}>
          {confirming ? "Confirming..." : "Confirm Booking"}
        </Button>
      </CardContent>
      )}
    </Card>
  );
}
