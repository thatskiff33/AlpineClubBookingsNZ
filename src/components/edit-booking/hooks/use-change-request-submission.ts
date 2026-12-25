"use client";

import { useState } from "react";
import { bookingWrite } from "@/components/booking-control-refusals";
import { sendWrite, type RefusalAudience } from "@/hooks/refused-write";
import { useActionFocusReturn } from "@/hooks/use-scroll-to-feedback";

/**
 * The "Request Admin Review" submission, as the edit panel holds it: the
 * member's reason, the request in flight, and what the server said.
 *
 * The button is disabled while the request runs, which drops its focus to the
 * page; a refusal leaves it in place, so focus is handed back (#5442).
 *
 * An officer can send one for the member, so a refusal is worded for `audience`
 * (#5347). It is handed back for the card's price estimate, so the two are
 * always worded for the same reader.
 */
export function useChangeRequestSubmission(bookingId: string, audience: RefusalAudience) {
  const [reason, setReason] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const focusReturn = useActionFocusReturn();

  /** Send the proposal `buildBody` makes; resolves whether it was taken. */
  async function submit(buildBody: () => object): Promise<boolean> {
    setError("");
    setSuccess("");
    focusReturn.capture();
    setSubmitting(true);

    const reply = await sendWrite(
      () =>
        fetch(`/api/bookings/${bookingId}/change-requests`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ...buildBody(),
            reason: reason.trim() || undefined,
          }),
        }),
      bookingWrite(audience, "changeRequest"),
    );
    if (reply.ok) {
      setReason("");
      setSuccess("Request sent to admins");
    } else {
      setError(reply.message);
    }
    setSubmitting(false);
    focusReturn.release();
    return reply.ok;
  }

  return { audience, reason, setReason, submitting, error, success, submit };
}
