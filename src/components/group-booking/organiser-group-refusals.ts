import { writeForAudience, type WriteWording } from "@/hooks/refused-write";
import { MEMBER_BOOKING_CHANGE_FORBIDDEN, MEMBER_GROUP_SETTLE_FORBIDDEN } from "@/lib/member-refusal-copy";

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

/**
 * Settling holds the joiners' beds, then opens a card payment or raises an
 * invoice, each its own step, and it is also asked about a card payment just
 * made. So a lost reply never says that nothing was paid, held or sent.
 */
export const GROUP_SETTLE_WRITE = organiserWrite(
  {
    failed: "Unable to start settlement right now.",
    outcome: "your request to settle the group went through",
    check:
      "Reload the page and check the group's bill before trying again or paying, because a payment or an invoice may already be under way.",
    contended: true,
  },
  MEMBER_GROUP_SETTLE_FORBIDDEN,
);

/** What `POST /api/group-bookings/[code]/settle` answers when it did something. */
export type SettleOutcome = {
  outcome?: string;
  amountCents: number;
  clientSecret?: string | null;
  reference?: string | null;
};
