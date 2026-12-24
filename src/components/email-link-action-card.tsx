"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { FocusedActionError } from "@/components/focused-action-error";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { getSafeInternalReturnPath } from "@/lib/internal-return-path";

/**
 * What an emailed-link page says when the press got no usable answer (the
 * network failed, a rate limit, an older server mid-deploy). It never says the
 * link is bad: nothing has told us that.
 */
export const EMAIL_LINK_RETRY_MESSAGE =
  "We couldn't finish that. Wait a moment, then try again.";

/**
 * The page an emailed account link opens: it waits for the button, and only
 * that press sends the token (`INV-AUTH-017`). Mail scanners and link previews
 * open links and run the page's scripts, so nothing here may run on load.
 *
 * `endpoint` answers a POST of `{ token }` with `{ redirectTo }`, a path on
 * this site that shows the outcome, good or bad.
 */
export function EmailLinkActionCard({
  endpoint,
  token,
  title,
  description,
  buttonLabel,
  pendingLabel,
}: {
  endpoint: string;
  token: string;
  title: string;
  description: ReactNode;
  buttonLabel: string;
  pendingLabel: string;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  // A second press can arrive before the disabled button is painted.
  const inFlightRef = useRef(false);

  // Back can restore this page as it was left, still pending. Free the button.
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      inFlightRef.current = false;
      setPending(false);
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);

  async function handleClick() {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setPending(true);
    setError("");

    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });
      const body = (await response.json()) as { redirectTo?: string } | null;
      const destination = getSafeInternalReturnPath(body?.redirectTo);
      if (destination) {
        // Stays pending while the browser leaves this page.
        window.location.assign(destination);
        return;
      }
    } catch {
      // No answer, or not one of ours: the message below covers both.
    }

    inFlightRef.current = false;
    setPending(false);
    setError(EMAIL_LINK_RETRY_MESSAGE);
  }

  return (
    <Card className="w-full max-w-md">
      <CardHeader>
        <CardTitle headingLevel={1} className="text-center">{title}</CardTitle>
      </CardHeader>
      <CardContent className="text-center space-y-4">
        <p className="text-muted-foreground">{description}</p>
        <FocusedActionError id="email-link-action-error" error={error} />
        <Button onClick={() => void handleClick()} disabled={pending}>
          {pending ? pendingLabel : buttonLabel}
        </Button>
      </CardContent>
    </Card>
  );
}
