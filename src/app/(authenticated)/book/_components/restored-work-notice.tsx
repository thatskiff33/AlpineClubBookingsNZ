"use client";

import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import type { RestoredWorkNotice as Notice } from "../_hooks/use-wizard-work-persistence";

/**
 * Tells the member the wizard brought back work kept in this tab, after a
 * profile detour or a refresh (#4950), and offers the way to throw it away. When
 * it could not be brought back (ALP-1247) the copy is still in the tab, so the
 * way on is a reload, and the words do not say whose booking it is.
 */
export function RestoredWorkNotice({
  notice,
  onStartAgain,
}: {
  notice: Notice | null;
  onStartAgain: () => void;
}) {
  if (notice === null) return null;
  const notBroughtBack = notice === "notBroughtBack";
  return (
    <Alert variant="info" data-testid="restored-booking-work">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <p>
          {notBroughtBack
            ? "We could not bring back the booking kept in this tab. Try again, or choose dates to start a new one in its place."
            : notice === "datesDropped"
              ? "We kept your party from the booking you were working on, but its dates can no longer be booked. Choose new dates."
              : "We kept the booking you were working on in this tab."}
        </p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="shrink-0"
          onClick={notBroughtBack ? () => window.location.reload() : onStartAgain}
        >
          {notBroughtBack ? "Try again" : "Start again"}
        </Button>
      </div>
    </Alert>
  );
}
