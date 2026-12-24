"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import {
  RESEND_FAILED,
  RESEND_SERVER_UNCONFIRMED,
  RESEND_UNCONFIRMED,
  RESEND_WORDED_5XX,
} from "@/components/admin/booking-desk-refusals";
import { writeOutcomeSentence } from "@/hooks/refused-write";
import { jsonObjectOrNull, readApiErrorBody } from "@/lib/api-error-message";

/**
 * Re-send the "you still owe this" email for a booking's uncollected additional
 * payment (#2350).
 *
 * A plain `Button` rather than a `ViewOnlyActionButton`, which IS a divergence
 * from how most top-level admin panel actions are built — noted here so the next
 * reader does not copy it by accident. It is deliberate: the panel around this
 * control renders it only for an admin who already holds `bookings:edit`, the
 * route re-checks that permission server-side, and a view-only admin is told why
 * the button is missing in prose, in reading order, rather than being shown a
 * disabled control they have to hover to understand. What the view-only rule
 * protects — that an admin without write access is never left guessing — is
 * satisfied; the shared component would only add a control that cannot be used.
 *
 * The server refuses a second send inside the cooldown window, so double-clicking
 * cannot fan out; the refusal is surfaced verbatim rather than being retried.
 */
export function ResendAdditionalPaymentButton({
  bookingId,
}: {
  bookingId: string;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");

  async function send() {
    setBusy(true);
    setError("");
    setDone("");
    try {
      let res: Response;
      try {
        res = await fetch(
          `/api/admin/bookings/${bookingId}/additional-payment-reminder`,
          { method: "POST", headers: { "content-type": "application/json" } },
        );
      } catch {
        // A dropped connection may follow the send, so it never says it failed.
        setError(RESEND_UNCONFIRMED);
        return;
      }
      const body = await readApiErrorBody(res);
      if (!res.ok) {
        // The route words its 502 (could not send) and 503 (nothing was sent); any other server
        // fault may follow the send (its audit row is written after it).
        setError(
          writeOutcomeSentence(res.status, body, {
            failed: RESEND_FAILED,
            unconfirmed: RESEND_SERVER_UNCONFIRMED,
            worded: RESEND_WORDED_5XX,
          }),
        );
        return;
      }
      if (jsonObjectOrNull(body) === null) {
        // A success reply that cannot be read leaves the send unconfirmed.
        setError(RESEND_UNCONFIRMED);
        return;
      }
      setDone("Payment request emailed to the member.");
      // The panel shows when the member was last chased, so re-read it.
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-2">
      <Button type="button" variant="outline" onClick={send} disabled={busy}>
        {busy ? "Sending..." : "Resend payment request email"}
      </Button>
      {done ? <p className="text-sm text-success-11">{done}</p> : null}
      {error ? <p className="text-sm text-destructive">{error}</p> : null}
    </div>
  );
}
