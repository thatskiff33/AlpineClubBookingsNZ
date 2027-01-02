import type { Prisma } from "@prisma/client";
import { exactPrefix } from "../../prisma-exact-prefix";
import { eventKeyPrefixOf, memberMoneyEventKeys } from "./keys";
import { subscriptionComponentPrefix } from "./subscription-charges";
import { receiptsOfCharges } from "./subscription-receipt-read";

/**
 * WHETHER A SUBSCRIPTION CHARGE OR A JOINING FEE IS IN THE BOOKS (ALP-1396, ALP-1394). A read only. One
 * definition for the doors, the census and the cover check on a voided charge
 * (`INV-SSOT`). A voided charge can be cleared, brought back and cleared again, so
 * "R18 is reversed" is not the answer: its reversal may itself be reversed.
 */
export interface ChargeStanding {
  /** R18's journal, then each exact reversal of the one before it. */
  chain: string[];
  /** Whether R18 counts now: an odd chain ends on R18 or on what brought it back. */
  stands: boolean;
  /** The journal that took the whole charge out (`withdrawCharge`), which bringing it back reverses; null while it is in the books, or was only let off. */
  takenOutBy: string | null;
}

type Db = Pick<Prisma.TransactionClient, "memberMoneyEvent" | "memberMoneyJournal" | "memberMoneyLine" | "memberMoneySourceLink">;

const WITHDRAWN_PREFIX = eventKeyPrefixOf(memberMoneyEventKeys.subscriptionWithdrawn);

/** By charge id, a joining fee's being its row's. A charge whose R18 (R19 for a joining fee) is not posted, or was ZERO, has no entry. */
export async function journalStandingOfCharges(db: Db, chargeIds: readonly string[]): Promise<Map<string, ChargeStanding>> {
  const standing = new Map<string, ChargeStanding>();
  if (chargeIds.length === 0) return standing;
  const events = await db.memberMoneyEvent.findMany({
    where: { eventKey: { in: chargeIds.flatMap((id) => [memberMoneyEventKeys.subscriptionCharge(id), memberMoneyEventKeys.joiningFee(id)]) }, kind: "CHARGE" },
    select: { sourceIdentity: true, journal: { select: { id: true } } },
  });
  for (const event of events) if (event.journal) standing.set(event.sourceIdentity, { chain: [event.journal.id], stands: true, takenOutBy: null });
  // One reversal per journal, by a unique key, so each pass adds at most one link to each chain, and none ends it.
  for (let open = [...standing.values()]; open.length > 0;) {
    const next = await db.memberMoneyJournal.findMany({
      where: { reversesJournalId: { in: open.map((one) => one.chain.at(-1)!) } }, select: { id: true, reversesJournalId: true },
    });
    open = open.filter((one) => {
      const reversal = next.find((journal) => journal.reversesJournalId === one.chain.at(-1));
      if (reversal) one.chain.push(reversal.id);
      return reversal !== undefined;
    });
  }
  for (const one of standing.values()) {
    one.stands = one.chain.length % 2 === 1;
    if (!one.stands) one.takenOutBy = one.chain.at(-1)!;
  }
  // Part let off first, so what was left was corrected away under R18, not reversed. One withdrawal stands at a time.
  const withdrawals = await db.memberMoneyEvent.findMany({
    where: { sourceKind: "SUBSCRIPTION", sourceIdentity: { in: [...standing.keys()] }, kind: "ADJUSTMENT", eventKey: exactPrefix(WITHDRAWN_PREFIX), journal: { reversedBy: null } },
    select: { sourceIdentity: true, journal: { select: { id: true } } },
  });
  for (const event of withdrawals) if (event.journal) standing.get(event.sourceIdentity)!.takenOutBy = event.journal.id;
  return standing;
}

/** What each charge still asks for before its payments, by charge id: its components' legs, summed. */
export async function liveCentsOfCharges(db: Pick<Db, "memberMoneyLine">, chargeIds: readonly string[]): Promise<Map<string, number>> {
  const cents = new Map(chargeIds.map((id) => [id, 0]));
  if (chargeIds.length === 0) return cents;
  const legs = await db.memberMoneyLine.findMany({
    where: { account: "SUBSCRIPTION_REVENUE", OR: chargeIds.map((id) => ({ chargeIdentity: exactPrefix(subscriptionComponentPrefix(id)) })) },
    select: { chargeIdentity: true, side: true, grossCents: true, amountCents: true },
  });
  for (const leg of legs) {
    const id = chargeIds.find((chargeId) => leg.chargeIdentity!.startsWith(subscriptionComponentPrefix(chargeId)))!;
    cents.set(id, cents.get(id)! + (leg.side === "CREDIT" ? 1 : -1) * (leg.grossCents ?? leg.amountCents));
  }
  return cents;
}

/** What the journal holds for a voided charge: owed, taken out whole, or neither (never posted, or let off). */
export interface VoidedChargeBooks {
  state: "owed" | "cleared";
  /** Whether any payment stands on it, applied or held. */
  holdsPayment: boolean;
}

/** By charge id. A charge with nothing to clear and nothing to bring back has no entry. */
export async function voidedChargeBooks(db: Db, chargeIds: readonly string[]): Promise<Map<string, VoidedChargeBooks>> {
  const standing = await journalStandingOfCharges(db, chargeIds);
  const live = await liveCentsOfCharges(db, [...standing.keys()]);
  const paid = new Set((await receiptsOfCharges(db, [...standing.keys()])).map((receipt) => receipt.chargeId));
  const books = new Map<string, VoidedChargeBooks>();
  for (const [id, { takenOutBy }] of standing) {
    if (takenOutBy) books.set(id, { state: "cleared", holdsPayment: paid.has(id) });
    else if (live.get(id)! > 0) books.set(id, { state: "owed", holdsPayment: paid.has(id) });
  }
  return books;
}
