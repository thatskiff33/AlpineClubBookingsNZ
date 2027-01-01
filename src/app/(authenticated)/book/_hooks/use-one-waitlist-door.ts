import { useEffect } from "react";

/**
 * ONE door to the waitlist on screen at a time (#2930 second fix round).
 *
 * There are two of them. The 409 refusal prompt is raised by `handleSubmit`,
 * which is only reachable from the review step — and it is raised ABOVE that
 * step, which stays mounted. So when `waitlistOnly` is also true, the member
 * sees the "Also waitlist me for ..." checkboxes twice and two Join Waitlist
 * buttons. They cannot disagree, because both render the same
 * `waitlistAlternateLodgeIds` and call the same `handleJoinWaitlist`; it is a
 * duplicated control group and a duplicated primary action, not a split state.
 *
 * The overlap needs the advisory to FLIP while the prompt is open: a member
 * presses Confirm only when `waitlistOnly` is false, and the availability
 * figures behind it can arrive or be recomputed afterwards.
 *
 * The review step's door wins because it is the richer one — it carries the
 * price, the capacity notice and Save as Draft, and it is the door this issue
 * built. Closing the prompt rather than hiding it also means the flag does not
 * sit invisibly true, ready to resurface if the advisory clears again.
 *
 * `closePrompt` must be stable: pass the state setter itself.
 */
export function useOneWaitlistDoor(
  waitlistOnly: boolean,
  promptRaised: boolean,
  closePrompt: (closed: null) => void,
) {
  useEffect(() => {
    if (waitlistOnly && promptRaised) closePrompt(null);
  }, [waitlistOnly, promptRaised, closePrompt]);
}
