"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { scrollToError } from "@/hooks/use-scroll-to-feedback";

/**
 * The 409 "fully booked" card: one of the two doors to the waitlist (#2930 fix
 * round). The other is the review step's primary Join Waitlist, which never
 * raises this prompt. `alternateLodges` is the cross-lodge opt-in (ADR-004), the
 * same control on both.
 *
 * #4945: the prompt sits in a permanently mounted polite region, for the
 * same reason the error box is permanently mounted — a region inserted already
 * populated is missed by some screen-reader/browser pairs. Polite, not an alert:
 * the wizard keeps exactly one assertive region, and the card takes focus as
 * well. Not atomic: a status region is atomic by default, so pressing Join
 * Waitlist (its label changes to "Joining waitlist...") would re-read the whole
 * card.
 *
 * The card is a named group, not a bare div: `aria-labelledby` is ignored
 * on an element with no role, so the focused card would have had no name.
 */
export function WaitlistPrompt({
  prompt,
  onClose,
  fullLodgeName,
  lodgeLabel,
  alternateLodges,
  handleJoinWaitlist,
  joiningWaitlist,
  held,
}: {
  /** Null while there is nothing to offer. A new object for each refusal. */
  prompt: { fullNights: string[] } | null;
  onClose: () => void;
  /** Null where there is only one lodge, so there is none to tell apart. */
  fullLodgeName: string | null;
  lodgeLabel: string;
  alternateLodges: ReactNode;
  handleJoinWaitlist: () => void;
  joiningWaitlist: boolean;
  /** Another press is unanswered, so this one cannot be made yet. */
  held: boolean;
}) {
  // #4945: the card is drawn above the step indicator, so a member who pressed
  // Continue at the foot of the review step would never see it. Each refused
  // create retires the card before it posts, so every 409 is a fresh arrival
  // here. Deliberately NOT keyed on `errorAttentionKey`: a Join Waitlist refused
  // from inside this card raises the error box above it, and that explanation
  // must keep the focus.
  const cardRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!prompt) return;
    scrollToError(cardRef, { block: "center" });
  }, [prompt]);

  return (
    <div
      role="status"
      aria-atomic="false"
      className={prompt ? undefined : "sr-only"}
    >
      {prompt && (
        <Card
          ref={cardRef}
          tabIndex={-1}
          role="group"
          aria-labelledby="booking-waitlist-prompt-heading"
          className="border-cat1-6 bg-cat1-3 outline-none"
        >
          <CardContent className="pt-6 space-y-4">
            <div className="flex items-start gap-3">
              <div className="rounded-full bg-cat1-3 p-2 mt-0.5">
                <svg className="h-5 w-5 text-cat1-11" fill="none" viewBox="0 0 24 24" strokeWidth="1.5" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M12 6v6h4.5m4.5 0a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z" />
                </svg>
              </div>
              <div>
                <h2
                  id="booking-waitlist-prompt-heading"
                  className="font-semibold text-cat1-11"
                >
                  {fullLodgeName
                    ? `${fullLodgeName} is fully booked`
                    : "Lodge is fully booked"}
                </h2>
                <p className="text-sm text-cat1-11 mt-1">
                  {/*
                    #2930: the server now names every night the party cannot
                    occupy, INCLUDING the ones a whole-lodge hold blocks. Those
                    used to be absent from `fullNights` (a held night's available
                    beds are pinned to 0, never negative, so the old filter
                    skipped it), which rendered here as the literal sentence
                    "is at capacity on 0 nights" — a tell that distinguished a
                    held lodge from a full one in plain sight, and ungrammatical
                    besides. The empty arm below is now only reachable if the
                    server sends no list at all, and says nothing about why.
                  */}
                  {prompt.fullNights.length === 0
                    ? `${lodgeLabel} is at capacity on your dates.`
                    : prompt.fullNights.length === 1
                      ? `${lodgeLabel} is at capacity on ${prompt.fullNights[0]}.`
                      : `${lodgeLabel} is at capacity on ${prompt.fullNights.length} of your nights.`}{" "}
                  You can join the waitlist and we&apos;ll email you when a spot opens up.
                </p>
              </div>
            </div>
            {alternateLodges}
            <div className="flex gap-3 justify-end">
              <Button
                variant="outline"
                onClick={onClose}
                disabled={joiningWaitlist}
              >
                Cancel
              </Button>
              <Button
                onClick={handleJoinWaitlist}
                disabled={held}
                className="bg-cat1-9 hover:bg-cat1-9"
              >
                {joiningWaitlist ? "Joining waitlist..." : "Join Waitlist"}
              </Button>
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
