import type { WaitlistPausedReason } from "@/lib/waitlist-queue";

/**
 * What the Waitlist page says about an entry that is waiting. A pause is worded
 * only from the reason the server read with the position (ALP-1211).
 */
export function formatWaitingContext(entry: {
  waitlistPosition: number | null;
  waitlistPausedReason: WaitlistPausedReason | null;
}) {
  // #2258: a silenced entry is deliberately excluded from offers, so it will sit
  // here indefinitely. Say so plainly — otherwise it reads as an ordinary entry
  // waiting its turn, and an officer wonders why it is never offered. While
  // silenced it shows no position and is not counted in the positions of the
  // members behind it; clearing the switch puts it back in its original place
  // (owner decision, 22 Nov 2026, #5402; `INV-LOCKOUT-060`).
  if (entry.waitlistPausedReason === "silenced") {
    return "Silenced — will not be offered while emails are off";
  }

  if (entry.waitlistPausedReason === "alternates_only") {
    return "This lodge is deactivated. The member may still get offers at other open lodges they chose. The entry keeps its original join time.";
  }

  if (entry.waitlistPausedReason === "lodge_deactivated") {
    return "Offers paused while this lodge is deactivated. The entry keeps its original join time.";
  }

  if (entry.waitlistPosition) {
    return `Position #${entry.waitlistPosition} waiting for capacity`;
  }

  // No number and no reason: the entry changed between the two reads. Never
  // say it is paused without being told so.
  return "Waiting for capacity";
}
