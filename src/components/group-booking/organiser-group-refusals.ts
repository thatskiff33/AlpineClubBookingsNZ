import { writeForAudience, type WriteWording } from "@/hooks/refused-write";
import type { GroupSettlementIntentResult } from "@/lib/group-settlement";
import { MEMBER_BOOKING_CHANGE_FORBIDDEN, MEMBER_GROUP_SETTLE_FORBIDDEN } from "@/lib/member-refusal-copy";
import { unconfirmedServerWriteMessage } from "@/lib/unverified-write-copy";

/**
 * How the organiser's group card words a refused or unanswered request (#5347).
 * Only the booking's owner sees the card, and its routes have no officer branch,
 * so every reader is a member. The routes sit behind the group bookings module.
 */
const organiserWrite = (write: WriteWording, memberForbidden: string) =>
  writeForAudience("member", { ...write, moduleGated: true }, memberForbidden);

export const OPEN_GROUP_WRITE = organiserWrite(
  {
    failed: "Unable to open the group right now.",
    outcome: "the group was opened",
    check: "Reload the page to see whether it has a join code before trying again.",
  },
  MEMBER_BOOKING_CHANGE_FORBIDDEN,
);

export const GROUP_JOINING_WRITE = organiserWrite(
  {
    failed: "Unable to update the group right now.",
    outcome: "your change to the group was saved",
    check: "Reload the page to see whether the group is open to new joins before trying again.",
    contended: true,
  },
  MEMBER_BOOKING_CHANGE_FORBIDDEN,
);

const JUST_PAID = "If you have just paid by card, do not pay again until you have checked with the club.";

/**
 * Settling holds the joiners' beds, then opens a card payment or raises an
 * invoice, each its own step, and it is also asked about a card payment just
 * made. So nothing here says that nothing was paid, held or sent. After a reload
 * the card shows an invoice or a paid bill, but not a card payment still going through.
 */
export const GROUP_SETTLE_WRITE = organiserWrite(
  {
    failed: `The group's bill could not be settled or checked right now. ${JUST_PAID}`,
    outcome: "your request to settle the group went through",
    check: `Reload the page and check the group's bill before trying again or paying, because an invoice or a payment may already be under way. A card payment may not show there yet. ${JUST_PAID}`,
    contended: true,
  },
  MEMBER_GROUP_SETTLE_FORBIDDEN,
);

/** What `POST /api/group-bookings/[code]/settle` answers when it did not refuse. */
export type SettleOutcome = Pick<GroupSettlementIntentResult, "outcome" | "amountCents" | "clientSecret"> & {
  reference: string | null;
};

/**
 * A 200 that settled nothing and gave nothing to pay with. The route sends these
 * four only for a card payment Stripe has taken and the bill could not use (its
 * total had moved, or it was cancelled, refunded or gone). An answer the card
 * does not know is unconfirmed.
 */
export function settleProblem(outcome: SettleOutcome["outcome"]): string {
  switch (outcome) {
    case "amount_mismatch":
    case "cancelled":
    case "refunded":
    case "not_found":
      return "A card payment was received but was not put towards the group's bill. Do not pay again until you have checked with the club.";
    default:
      return unconfirmedServerWriteMessage(GROUP_SETTLE_WRITE.outcome, GROUP_SETTLE_WRITE.check);
  }
}
