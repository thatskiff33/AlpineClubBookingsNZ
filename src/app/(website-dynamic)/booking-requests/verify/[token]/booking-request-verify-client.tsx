"use client";

import { useRef, useState } from "react";
import { CheckCircle2, AlertTriangle, Clock } from "lucide-react";
import { EMAIL_LINK_RETRY_MESSAGE } from "@/components/email-link-action-card";
import { FocusedActionError } from "@/components/focused-action-error";
import { NoReferrerMeta } from "@/components/no-referrer-meta";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  formatStayDateOrNull,
} from "@/lib/club-time";
import { useClubFormat } from "@/components/club-format-provider";

type VerifyOutcome =
  | "idle"
  | "submitting"
  | "verified"
  | "already_verified"
  | "expired"
  | "invalid";

interface VerifyResult {
  outcome: VerifyOutcome;
  checkIn?: string;
  checkOut?: string;
  guestCount?: number;
  // Present only when the request names a lodge and the club has two or
  // more active lodges (ADR-002 presentation rule).
  lodgeName?: string;
}

export function BookingRequestVerifyClient({
  token,
  clubLodgeName,
}: {
  token: string;
  clubLodgeName: string;
}) {
  const format = useClubFormat();
  const [result, setResult] = useState<VerifyResult>({ outcome: "idle" });
  const [error, setError] = useState("");
  // A second press can arrive before the disabled button is painted.
  const inFlightRef = useRef(false);

  // Only the button calls this. Mail scanners open the emailed link and run the
  // page's scripts, so confirming on load would confirm for them
  // (`INV-AUTH-017`).
  async function confirm() {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setResult({ outcome: "submitting" });
    setError("");
    try {
      const res = await fetch(
        `/api/booking-requests/verify/${encodeURIComponent(token)}`,
        { method: "POST" }
      );
      if (res.status === 404) return setResult({ outcome: "invalid" });
      if (res.status === 410) return setResult({ outcome: "expired" });
      if (res.ok) {
        const data = (await res.json()) as VerifyResult | null;
        if (data?.outcome === "verified" || data?.outcome === "already_verified") {
          return setResult(data);
        }
      }
    } catch {
      // No answer, or not one of ours: the message below covers both.
    } finally {
      inFlightRef.current = false;
    }
    // Anything else says nothing about the link, so keep the button.
    setResult({ outcome: "idle" });
    setError(EMAIL_LINK_RETRY_MESSAGE);
  }

  const awaitingPress = result.outcome === "idle" || result.outcome === "submitting";

  return (
    <Card className="w-full max-w-lg">
      <NoReferrerMeta />
      <CardHeader>
        <CardTitle headingLevel={1}>Booking Request Confirmation</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {awaitingPress ? (
          <>
            <p className="text-sm text-muted-foreground">
              Press the button to confirm your email address. The club reviews your booking
              request once you confirm.
            </p>
            <FocusedActionError id="booking-request-verify-error" error={error} />
            <Button onClick={() => void confirm()} disabled={result.outcome === "submitting"}>
              {result.outcome === "submitting" ? "Confirming..." : "Confirm my email"}
            </Button>
          </>
        ) : null}
        {/* Mounted from the start, so the outcome is announced when it replaces
            the button that had focus. */}
        <div role="status">
          {awaitingPress ? null : result.outcome === "verified" ||
            result.outcome === "already_verified" ? (
            <div className="space-y-3">
              <div className="flex items-center gap-2 text-success-11">
                <CheckCircle2 className="h-6 w-6 shrink-0" />
                <p className="font-medium">Your email address is confirmed.</p>
              </div>
              <p className="text-sm text-muted-foreground">
                Thanks for your booking request with {result.lodgeName ?? clubLodgeName}. It has
                been added to our review queue and an officer will be in touch with pricing and a
                payment link.
              </p>
              {result.checkIn && result.checkOut ? (
                <div className="rounded-md border bg-muted p-3 text-sm text-muted-foreground">
                  {result.lodgeName ? <p className="mb-1">Lodge: {result.lodgeName}</p> : null}
                  <p>
                    Dates: {formatStayDateOrNull(result.checkIn, format) ?? result.checkIn} to{" "}
                    {formatStayDateOrNull(result.checkOut, format) ?? result.checkOut}
                  </p>
                  {typeof result.guestCount === "number" ? (
                    <p className="mt-1">Guests: {result.guestCount}</p>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : result.outcome === "expired" ? (
            <div className="space-y-3">
              <div className="flex items-center gap-2 text-warning-11">
                <Clock className="h-6 w-6 shrink-0" />
                <p className="font-medium">This confirmation link has expired.</p>
              </div>
              <p className="text-sm text-muted-foreground">
                Confirmation links are valid for 48 hours. Please submit a new booking request and
                confirm it from the email we send you.
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              <div className="flex items-center gap-2 text-warning-11">
                <AlertTriangle className="h-6 w-6 shrink-0" />
                <p className="font-medium">This confirmation link is not valid.</p>
              </div>
              <p className="text-sm text-muted-foreground">
                If you submitted a booking request, please check your email for the most recent
                confirmation link, or contact the club for help.
              </p>
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
