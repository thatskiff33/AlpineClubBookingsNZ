import type { MemberMoneySide, Prisma } from "@prisma/client";
import { exactPrefix } from "@/lib/prisma-exact-prefix";
import { CAPTURE_EVIDENCE_KEYS, evidenceIntent } from "./application-read";
import { eventKeyPrefixOf, groupCardReceiptKeyPrefix, memberMoneyEventKeys } from "./keys";

/**
 * Every leg the journal has posted to Stripe clearing, with the event that
 * posted it (#5069, Ledger M8 PR 1b), for the clearing report. A read only,
 * inside the report's read-only snapshot.
 *
 * `kind` says what moved clearing, decided here beside the key builders so no
 * caller parses an event key: an R06 capture (`capture:<intent>`), a group
 * receipt (`group-receipt:<settlement>`, or `group-receipt:<settlement>:stripe:<intent>` for a later payment), an R12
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

/** Every receipt key one settlement can have: its first payment's, and each later card payment's own (ALP-1367). */
const settlementReceiptKeysWhere = (settlementId: string) =>
  ({ OR: [{ eventKey: memberMoneyEventKeys.groupReceipt(settlementId) }, { eventKey: exactPrefix(groupCardReceiptKeyPrefix(settlementId)) }] });

/** The cash leg that proves which card payment a group receipt is of. A bank receipt has none. */
const CARD_CASH_LEG = { account: "STRIPE_CLEARING", side: "DEBIT" } as const;

/** Whether a key is exactly one the builders make for this settlement and intent. */
const isGroupReceiptKeyOf = (eventKey: string, settlementId: string, intent: string) =>
  eventKey === memberMoneyEventKeys.groupReceipt(settlementId) || eventKey === `${groupCardReceiptKeyPrefix(settlementId)}${intent}`;

/** One receipt a group's settlement posted, reversed or not, and the payment its own cash leg proves it is of. */
export interface SettlementGroupReceipt {
  eventKey: string;
  /** `CARD` with its intent; `BANK`; or `UNPROVEN`: card cash whose evidence names no payment, or not its key's. */
  payment: { kind: "CARD"; intent: string } | { kind: "BANK" } | { kind: "UNPROVEN" };
}

/** Every receipt the journal holds of one settlement, its first payment's first. Never read off the settlement's own pointer, which moves. */
export async function readSettlementGroupReceipts(db: Pick<Prisma.TransactionClient, "memberMoneyEvent">, settlementId: string): Promise<SettlementGroupReceipt[]> {
  const events = await db.memberMoneyEvent.findMany({ where: settlementReceiptKeysWhere(settlementId), orderBy: { eventKey: "asc" },
    select: { eventKey: true, journal: { select: { lines: { where: { side: "DEBIT" }, select: { account: true, evidence: true } } } } } });
  return events.map(({ eventKey, journal }) => {
    const cash = journal?.lines ?? [];
    if (cash.length > 0 && cash.every((line) => line.account === "BANK")) return { eventKey, payment: { kind: "BANK" } };
    const card = cash.find((line) => line.account === CARD_CASH_LEG.account);
    const intent = card ? evidenceIntent(card.evidence, CAPTURE_EVIDENCE_KEYS.receipt) : null;
    return { eventKey, payment: intent && isGroupReceiptKeyOf(eventKey, settlementId, intent) ? { kind: "CARD", intent } : { kind: "UNPROVEN" } };
  });
}

/** How many payments one read asks for, well inside PostgreSQL's limit on a statement's parameters. */
const INTENTS_PER_READ = 1_000;

/**
 * Which group receipt each card payment posted (ALP-1367), by the immutable evidence on the receipt's own cash leg:
 * never by the payment its settlement points at now, which a later one replaces. Reversed receipts are included; the
 * caller checks. It has one SQL twin, which cannot call it: the group clause in the candidate query of
 * `readStripeProviderFactCandidates` (`provider-facts.ts`). `stripe-clearing-report.realdb.test.ts` pins that the two
 * agree; `stripe-provider-facts.test.ts` pins the clause's text.
 */
export async function readStripeGroupReceiptKeys(
  db: Pick<Prisma.TransactionClient, "memberMoneyLine">,
  ids: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  const wanted = [...new Set(ids)];
  const keys = new Map<string, string>();
  for (let from = 0; from < wanted.length; from += INTENTS_PER_READ) {
    const legs = await db.memberMoneyLine.findMany({
      where: { ...CARD_CASH_LEG, journal: { event: { eventKey: exactPrefix(eventKeyPrefixOf(memberMoneyEventKeys.groupReceipt)) } },
        OR: wanted.slice(from, from + INTENTS_PER_READ).map((id) => ({ evidence: { path: [CAPTURE_EVIDENCE_KEYS.receipt], equals: id } })) },
      select: { evidence: true, journal: { select: { event: { select: { eventKey: true, sourceIdentity: true } } } } },
      orderBy: { id: "asc" },
    });
    for (const { evidence, journal: { event } } of legs) {
      const intent = evidenceIntent(evidence, CAPTURE_EVIDENCE_KEYS.receipt);
      if (intent && isGroupReceiptKeyOf(event.eventKey, event.sourceIdentity, intent)) keys.set(intent, event.eventKey);
    }
  }
  return keys;
}
