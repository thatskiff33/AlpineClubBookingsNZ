import { PaymentSource, type MemberMoneySide, type Prisma } from "@prisma/client";
import { exactPrefix } from "@/lib/prisma-exact-prefix";
import { eventKeyPrefixOf, memberMoneyEventKeys } from "./keys";

/**
 * Every leg the journal has posted to Stripe clearing, with the event that
 * posted it (#5069, Ledger M8 PR 1b), for the clearing report. A read only,
 * inside the report's read-only snapshot.
 *
 * `kind` says what moved clearing, decided here beside the key builders so no
 * caller parses an event key: an R06 capture (`capture:<intent>`), a group
 * receipt (`group-receipt:<settlement>`), an R12
 * refund (`refund:<refund>`), an R16 fee (`stripe-fee:<txn>`, #4520), an R17
 * payout or its return (`stripe-payout:<txn>`, `stripe-payout-return:<txn>`), or
 * anything else (a reversal of any, a capture keyed by its row, a kept capture). `reversesEventKey` names the event a
 * reversal journal reversed, so a refund Stripe failed later can be matched to
 * the reversal of its R12.
 */
export interface StripeClearingLeg {
  eventKey: string;
  reversesEventKey: string | null;
  kind: "CAPTURE" | "REFUND" | "FEE" | "PAYOUT" | "OTHER";
  effectiveAt: Date;
  /** The journal's currency, as the journal stores it. */
  currency: string;
  side: MemberMoneySide;
  amountCents: number;
}

/** Each prefix names one kind; none is a prefix of another (`stripe-payout:` is not of `stripe-payout-return:`). */
const KIND_OF_PREFIX: ReadonlyArray<[string, StripeClearingLeg["kind"]]> = [
  [eventKeyPrefixOf(memberMoneyEventKeys.capture), "CAPTURE"],
  [eventKeyPrefixOf(memberMoneyEventKeys.groupReceipt), "CAPTURE"],
  [eventKeyPrefixOf(memberMoneyEventKeys.refund), "REFUND"],
  [eventKeyPrefixOf(memberMoneyEventKeys.stripeFee), "FEE"],
  [eventKeyPrefixOf(memberMoneyEventKeys.stripePayout), "PAYOUT"],
  [eventKeyPrefixOf(memberMoneyEventKeys.stripePayoutReturn), "PAYOUT"],
];

/**
 * The journal side of classification, from the legs: the events that moved clearing, and the events a reversal
 * journal reversed. The one derivation, for the report and its tests.
 */
export function journalKeysOfStripeClearingLegs(legs: readonly { eventKey: string; reversesEventKey: string | null }[]) {
  return {
    journalledEventKeys: new Set(legs.filter((leg) => !leg.reversesEventKey).map((leg) => leg.eventKey)) as ReadonlySet<string>,
    reversedEventKeys: new Set(legs.flatMap((leg) => (leg.reversesEventKey ? [leg.reversesEventKey] : []))) as ReadonlySet<string>,
  };
}

/**
 * Whether the journal holds any input-GST leg. The clearing report names an
 * already-posted fee on that account only then. A read only, in the same
 * snapshot as the clearing legs.
 */
export async function journalHoldsInputGstLegs(db: Pick<Prisma.TransactionClient, "memberMoneyLine">): Promise<boolean> {
  return (await db.memberMoneyLine.count({ where: { account: "INPUT_GST" } })) > 0;
}

/**
 * How many input-GST legs sit on a Stripe fee (`stripe-fee:`) whose own club
 * date falls in `[from, until)`. A fee posted in a later month than its booking
 * still counts on the fee's date. One read, for the tax-schedule writer: a
 * past period cannot be unmarked while such a leg is dated in it.
 * `from` and `until` are `@db.Date` instants (`dateOnlyInstantOf`), matching
 * `MemberMoneyEvent.effectiveDate`, not club-midnight instants.
 */
export async function countStripeFeeInputGstDatedBetween(
  db: Pick<Prisma.TransactionClient, "memberMoneyLine">,
  from: Date,
  until: Date,
): Promise<number> {
  return db.memberMoneyLine.count({
    where: {
      account: "INPUT_GST",
      journal: {
        event: {
          eventKey: exactPrefix(eventKeyPrefixOf(memberMoneyEventKeys.stripeFee)),
          effectiveDate: { gte: from, lt: until },
        },
      },
    },
  });
}

/**
 * #4997: the input-GST cents a Stripe fee's R16 posted, in Stripe's sign (a
 * debit, GST claimed on a fee Stripe kept, is positive; a credit, GST given back
 * with a fee Stripe returned, negative), or null when the journal holds no R16
 * for that balance transaction. The Xero fee poster claims exactly this, so
 * Xero and the journal never disagree about a fee's GST.
 */
export async function readStripeFeeInputGstCents(
  db: Pick<Prisma.TransactionClient, "memberMoneyEvent">,
  balanceTransactionId: string,
): Promise<number | null> {
  const event = await db.memberMoneyEvent.findUnique({
    where: { eventKey: memberMoneyEventKeys.stripeFee(balanceTransactionId) },
    select: { journal: { select: { lines: { where: { account: "INPUT_GST" }, select: { side: true, amountCents: true } } } } },
  });
  if (!event?.journal) return null;
  return event.journal.lines.reduce((sum, line) => sum + (line.side === "DEBIT" ? line.amountCents : -line.amountCents), 0);
}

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
    const kind = reversesEventKey ? "OTHER" : KIND_OF_PREFIX.find(([prefix]) => eventKey.startsWith(prefix))?.[1] ?? "OTHER";
    return { eventKey, reversesEventKey, kind, effectiveAt: journal.event.effectiveAt, currency: journal.currency, side, amountCents };
  });
}

/**
 * The mapping from a group's current Stripe intent to its receipt key; existence is checked by the caller. It has
 * one SQL twin, which cannot call it: the `GroupBookingSettlement` `EXISTS` clause in the candidate query of
 * `readStripeProviderFactCandidates` (`provider-facts.ts`). `stripe-clearing-report.realdb.test.ts` pins that the
 * two agree for both settlement sources; `stripe-provider-facts.test.ts` pins the clause's text.
 */
export async function readStripeGroupReceiptKeys(
  db: Pick<Prisma.TransactionClient, "groupBookingSettlement">,
  ids: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  if (ids.length === 0) return new Map();
  const settlements = await db.groupBookingSettlement.findMany({
    where: { stripePaymentIntentId: { in: [...new Set(ids)] }, source: PaymentSource.STRIPE },
    select: { id: true, stripePaymentIntentId: true },
  });
  return new Map(settlements.flatMap((row) => row.stripePaymentIntentId
    ? [[row.stripePaymentIntentId, memberMoneyEventKeys.groupReceipt(row.id)] as const] : []));
}
