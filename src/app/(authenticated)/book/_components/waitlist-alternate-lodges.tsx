"use client";

import { Checkbox } from "@/components/ui/checkbox";
import { type LodgeOption } from "@/components/lodge-select";
import { cn } from "@/lib/utils";

/**
 * "Happy to stay at another lodge if a spot opens there first?" (ADR-004), in
 * ONE place, on both paths that can put a member on the waitlist (#2930).
 *
 * IT USED TO LIVE INSIDE THE REFUSAL PROMPT and nowhere else, which was fine
 * while that prompt was the only door to the waitlist. #2930 made Join Waitlist
 * the review step's primary action whenever the advisory says the stay cannot be
 * confirmed, and that button never raises the prompt — so the checkboxes were
 * not on screen, `waitlistAlternateLodgeIds` stayed empty, and no alternates
 * were sent. Which member got the option then depended on whether the
 * availability check had resolved in time: a member the advisory caught went
 * straight to the waitlist without it, a member it missed hit the 409 and saw
 * it. An option that arbitrary is worse than one that is absent.
 *
 * Rendered by the route shell rather than by either step, because the lodge list
 * and the opt-in state live in the wizard hook and the steps are presentational.
 *
 * Returns null when there is no second eligible lodge to offer, so both call
 * sites can render it unconditionally.
 */
export function WaitlistAlternateLodges({
  lodges,
  lodgeId,
  waitlistAlternateLodgeIds,
  setWaitlistAlternateLodgeIds,
  rules: { tooShortReasons, takenOffIds },
  disabled,
}: {
  lodges: LodgeOption[];
  lodgeId: string | null;
  waitlistAlternateLodgeIds: string[];
  setWaitlistAlternateLodgeIds: (
    update: (current: string[]) => string[],
  ) => void;
  /**
   * The server's reason for each lodge the stay is too short for (`INV-CAP-046`),
   * and the lodges whose tick that took off: the box may have had the focus, so it
   * is said aloud.
   */
  rules: { tooShortReasons: Record<string, string>; takenOffIds: string[] };
  disabled: boolean;
}) {
  const alternates = lodges.filter((lodge) => lodge.id !== lodgeId);
  if (lodges.length <= 1 || alternates.length === 0) return null;

  return (
    <div className="rounded-md border border-cat1-6 bg-card p-4 space-y-2">
      <p className="text-sm font-medium text-cat1-11">
        Happy to stay at another lodge if a spot opens there first?
      </p>
      {alternates.map((lodge) => {
        const tooShort = tooShortReasons[lodge.id];
        const reasonId = `waitlist-alternate-${lodge.id}-too-short`;
        return (
          <div key={lodge.id}>
            <label
              className={cn(
                "flex items-center gap-2 text-sm text-cat1-11",
                tooShort ? "cursor-not-allowed opacity-60" : "cursor-pointer",
              )}
            >
              <Checkbox
                checked={waitlistAlternateLodgeIds.includes(lodge.id)}
                onCheckedChange={(checked) =>
                  setWaitlistAlternateLodgeIds((current) =>
                    checked
                      ? [...current, lodge.id]
                      : current.filter((id) => id !== lodge.id),
                  )
                }
                className="border-cat1-6"
                disabled={disabled || tooShort !== undefined}
                aria-describedby={tooShort ? reasonId : undefined}
              />
              Also waitlist me for {lodge.name}
            </label>
            {tooShort ? (
              <p id={reasonId} className="pl-6 text-xs text-warning-11">
                Your stay is too short for this lodge. {tooShort}
              </p>
            ) : null}
          </div>
        );
      })}
      <div aria-live="polite" className="sr-only">
        {alternates.filter((lodge) => takenOffIds.includes(lodge.id)).map((lodge) => (
          <p key={lodge.id}>
            {lodge.name} was taken off your waitlist choices. Your stay is too short for this lodge. {tooShortReasons[lodge.id]}
          </p>
        ))}
      </div>
      <p className="text-xs text-cat1-11">
        Prices can differ between lodges. If a spot opens at one of these,
        we&apos;ll email you that lodge&apos;s price for your stay &mdash;
        nothing is booked until you confirm it.
      </p>
    </div>
  );
}
