"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { bookingWrite } from "@/components/booking-control-refusals";
import { FocusedActionError } from "@/components/focused-action-error";
import { Button } from "@/components/ui/button";
import { UncoveredNightsQuestion } from "@/components/uncovered-nights-question";
import { scrollToError } from "@/hooks/use-scroll-to-feedback";
import { sendWrite, type RefusalAudience } from "@/hooks/refused-write";
import { supervisionNightsCovered, uncoveredChildrenAsked, type UncoveredChildNights } from "@/lib/adult-supervision-question";

/** The answer to a send that came too late: every night has an adult now, so the member carries on. */
export function NightsNowCovered({ message }: { message: string }) {
  const notice = useRef<HTMLParagraphElement>(null);
  // It replaces the button that was pressed, so it takes the focus that button had.
  useEffect(() => scrollToError(notice, { block: "center" }), []);
  return (
    <p ref={notice} tabIndex={-1} className="rounded-md border border-info-6 bg-info-3 p-3 text-sm text-info-11 outline-none">
      {message}
    </p>
  );
}

/**
 * A draft, or a hold at its payment step, that cannot be confirmed or paid yet
 * because a child has a night with no adult (`INV-HOST-058`). The member edits the
 * booking or sends it to an officer; an officer acting for them records why it is
 * alright. The caller drops it when the party, dates or price change, or once the
 * nights turn out to be covered.
 */
export function DraftReviewRequest({
  bookingId,
  audience,
  childNights: asked,
  takesFocus,
  onNightsCovered,
}: {
  bookingId: string;
  audience: RefusalAudience;
  childNights: readonly UncoveredChildNights[];
  /** The question replaces a button just pressed, so keyboard focus moves to it. */
  takesFocus: boolean;
  onNightsCovered: (message: string) => void;
}) {
  const router = useRouter();
  const [childNights, setChildNights] = useState(asked);
  const [reason, setReason] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [errorAttention, setErrorAttention] = useState(0);
  const officer = audience === "admin";
  const question = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (takesFocus) scrollToError(question, { block: "center" });
  }, [takesFocus]);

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
    if (supervisionNightsCovered(reply.status, reply.body)) {
      onNightsCovered(reply.message);
      return;
    }
    const nights = uncoveredChildrenAsked(reply.status, reply.body);
    if (nights) setChildNights(nights);
    setError(reply.message);
    setErrorAttention((value) => value + 1);
  }

  return (
    <div ref={question} tabIndex={-1} role="group" aria-label="Nights with no adult" className="space-y-4 outline-none">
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
