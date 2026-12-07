import type { MemberMoneySide, Prisma } from "@prisma/client";
import { memberMoneyEventKeys } from "./keys";

/**
 * Every leg the journal has posted to Stripe clearing, with the event that
 * posted it (#5069, Ledger M8 PR 1b), for the clearing report. A read only,
 * inside the report's read-only snapshot.
 *
 * `kind` says what moved clearing, decided here beside the key builders so no
 * caller parses an event key: an R06 capture (`capture:<intent>`), an R12
 * refund (`refund:<refund>`), or anything else (a reversal of either, a capture
 * keyed by its row, a kept capture). `reversesEventKey` names the event a
 * reversal journal reversed, so a refund Stripe failed later can be matched to
 * the reversal of its R12.
 */
export interface StripeClearingLeg {
  eventKey: string;
  reversesEventKey: string | null;
  kind: "CAPTURE" | "REFUND" | "OTHER";
  effectiveAt: Date;
  /** The journal's currency, as the journal stores it. */
  currency: string;
  side: MemberMoneySide;
  amountCents: number;
}

/** The prefix one builder puts before its id, read from the builder so the two cannot drift. */
const prefixOf = (build: (id: string) => string) => build("x").slice(0, -1);
const CAPTURE_PREFIX = prefixOf(memberMoneyEventKeys.capture);
const REFUND_PREFIX = prefixOf(memberMoneyEventKeys.refund);

export async function readStripeClearingLegs(db: Pick<Prisma.TransactionClient, "memberMoneyLine">): Promise<StripeClearingLeg[]> {
  const lines = await db.memberMoneyLine.findMany({
    where: { account: "STRIPE_CLEARING" },
    select: {
      side: true,
      amountCents: true,
      journal: {
        select: {
          currency: true,
          event: { select: { eventKey: true, effectiveAt: true } },
          reverses: { select: { event: { select: { eventKey: true } } } },
        },
      },
    },
    orderBy: { id: "asc" },
  });
  return lines.map(({ side, amountCents, journal }) => {
    const eventKey = journal.event.eventKey;
    const reversesEventKey = journal.reverses?.event.eventKey ?? null;
    const kind = reversesEventKey ? "OTHER" : eventKey.startsWith(CAPTURE_PREFIX) ? "CAPTURE" : eventKey.startsWith(REFUND_PREFIX) ? "REFUND" : "OTHER";
    return { eventKey, reversesEventKey, kind, effectiveAt: journal.event.effectiveAt, currency: journal.currency, side, amountCents };
  });
}
