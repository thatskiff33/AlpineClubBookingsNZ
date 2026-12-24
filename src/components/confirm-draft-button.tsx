"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { bookingWrite } from "@/components/booking-control-refusals";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { FocusedActionError } from "@/components/focused-action-error";
import { sendWrite, type RefusalAudience } from "@/hooks/refused-write";

interface ConfirmDraftButtonProps {
  bookingId: string;
  /** Who reads a refusal here (#5347): the member, or a Full Admin acting for them. */
  audience: RefusalAudience;
}

export function ConfirmDraftButton({ bookingId, audience }: ConfirmDraftButtonProps) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState("");
  const [errorAttention, setErrorAttention] = useState(0);

  async function handleConfirm() {
    setConfirming(true);
    setError("");

    const reply = await sendWrite(
      () => fetch(`/api/bookings/${bookingId}/confirm-draft`, { method: "POST" }),
      bookingWrite(audience, "confirmDraft"),
    );
    setConfirming(false);
    if (reply.ok) {
      router.refresh();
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
      <CardContent className="space-y-4">
        <p className="text-sm text-muted-foreground">
          This is a saved draft with no charge. Click below to confirm your booking.
        </p>
        <FocusedActionError
          id="confirm-draft-error"
          error={error}
          attentionKey={errorAttention}
        />
        <Button onClick={handleConfirm} disabled={confirming}>
          {confirming ? "Confirming..." : "Confirm Booking"}
        </Button>
      </CardContent>
    </Card>
  );
}
