"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { bookingWrite } from "@/components/booking-control-refusals";
import { FocusedActionError } from "@/components/focused-action-error";
import { Button } from "@/components/ui/button";
import { UncoveredNightsQuestion } from "@/components/uncovered-nights-question";
import { sendWrite, type RefusalAudience } from "@/hooks/refused-write";
import { uncoveredChildrenAsked, type UncoveredChildNights } from "@/lib/adult-supervision-question";

/**
 * A saved draft that cannot be confirmed or paid yet, because a child has a night
 * with no adult (`INV-HOST-058`). The member edits the booking or sends it to an
 * officer; an officer acting for them records why it is alright.
 */
export function DraftReviewRequest({
  bookingId,
  audience,
  childNights: asked,
}: {
  bookingId: string;
  audience: RefusalAudience;
  childNights: readonly UncoveredChildNights[];
}) {
  const router = useRouter();
  const [childNights, setChildNights] = useState(asked);
  const [reason, setReason] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [errorAttention, setErrorAttention] = useState(0);
  const officer = audience === "admin";

  async function send() {
    setSending(true);
    setError("");
    const reply = await sendWrite(
      () =>
        fetch(`/api/bookings/${bookingId}/confirm-draft`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ adultSupervisionReason: reason.trim(), adultSupervisionShown: childNights }),
        }),
      bookingWrite(audience, "confirmDraft"),
    );
    setSending(false);
    if (reply.ok) {
      router.refresh();
      return;
    }
    const nights = uncoveredChildrenAsked(reply.status, reply.body);
    if (nights) setChildNights(nights);
    setError(reply.message);
    setErrorAttention((value) => value + 1);
  }

  return (
    <div className="space-y-4">
      <UncoveredNightsQuestion
        id="draft-review"
        childNights={childNights}
        explanation={
          officer ? (
            "You can still confirm this booking. Say why it is alright. Your reason and your name are recorded against the booking, and the member can read this reason."
          ) : (
            <>
              This booking cannot be confirmed yet. <a className="underline" href="#details">Edit the booking</a> so an
              adult stays every night a child does, or say why and send it to an officer. Nothing is paid until they
              approve it.
            </>
          )
        }
        reasonLabel={officer ? "Reason" : "How will the child be looked after on those nights?"}
        reason={reason}
        onReasonChange={setReason}
        disabled={sending}
      />
      <FocusedActionError id="draft-review-error" error={error} attentionKey={errorAttention} />
      <Button onClick={send} disabled={sending || !reason.trim()}>
        {sending ? "Sending..." : officer ? "Record the reason and confirm" : "Send to an officer"}
      </Button>
    </div>
  );
}
