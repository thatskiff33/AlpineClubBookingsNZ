"use client";

import { useEffect, useRef } from "react";
import Link from "next/link";
import { ExternalLink } from "lucide-react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { scrollToError } from "@/hooks/use-scroll-to-feedback";
import { OPEN_EARLIER_BOOKING } from "@/lib/booking-create-attempt";
import type { LateAnswer } from "../_hooks/use-booking-presses";

/**
 * An answer about a booking the page no longer shows (ALP-1163), apart from the
 * error box, which is about the booking on it. The region is mounted before its
 * words arrive, and polite: the wizard keeps exactly one assertive region. The
 * notice takes focus because the member is likely to be further down the page.
 */
export function LateAnswerNotice({ answer }: { answer: LateAnswer | null }) {
  const noticeRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!answer) return;
    scrollToError(noticeRef, { block: "center" });
  }, [answer]);

  return (
    <div role="status" className={answer ? undefined : "sr-only"}>
      {answer && (
        <Alert
          ref={noticeRef}
          tabIndex={-1}
          role="group"
          aria-label="About your earlier booking"
          variant="warning"
          className="outline-none"
        >
          <p>{answer.message}</p>
          {answer.earlierBookingId && (
            <Button asChild size="sm" variant="outline" className="mt-3">
              <Link href={`/bookings/${answer.earlierBookingId}`}>
                <ExternalLink className="mr-2 h-4 w-4" />
                {OPEN_EARLIER_BOOKING}
              </Link>
            </Button>
          )}
        </Alert>
      )}
    </div>
  );
}
