import type { Prisma } from "@prisma/client";
import { exactPrefix } from "../../prisma-exact-prefix";
import { receivableBalances } from "./booking-journal-read";
import { journalStandingOfCharges, type ChargeStanding } from "./charge-standing";
import { liveComponentSplit } from "./components";
import { isBookingJournalInactive, type BookingJournalContext } from "./journal-activity";
import { memberMoneyApplicationKeys, memberMoneyChainKey, memberMoneyEventKeys, type MemberMoneyEventKey } from "./keys";
import { buildMemberMoneyBatch, MemberMoneyPlanError, type MemberMoneyDebtor, type MemberMoneyPostingContext } from "./plan";
import { postMemberMoneyEvent, reverseMemberMoneyJournal } from "./post";
import { writeMemberMoneyBatch } from "./store";
import {
  planSubscriptionReceipt,
  subscriptionChargeObligationKey,
  subscriptionChargeSource,
  subscriptionComponentPrefix,
  type LiveSubscriptionComponent,
} from "./subscription-charges";
import { receiptsOfCharges, type ChargeReceipt } from "./subscription-receipt-read";

/**
 * ONE CHARGE'S BOOKS, and what every door does with them (#4519, Ledger M7;
 * `INV-MONEY-061`): read them under the charge's row lock, take a receipt, pay the
 * charge from it, and take either back. The doors in `subscription-posting.ts` decide
 * what happened; nothing here takes a lock.
 */

type Db = Prisma.TransactionClient;
type Actor = { actorMemberId?: string | null };

export interface ChargeBooks {
  chargeId: string;
  recipient: Extract<MemberMoneyDebtor, { kind: "MEMBER" }>;
  /** The journal that puts the charge in the books now: R18's own, or the one that last brought it back. */
  journalId: string;
  /** The obligation no successor superseded. */
  tip: { key: string; memberId: string | null };
  /** Every member the charge has been owed by, with their obligation: R18's own, then one for each merge that moved it. */
  owedBy: Map<string, string>;
  /** What the charge still asks for, component by component, in the order they were posted. */
  live: LiveSubscriptionComponent[];
  liveCents: number;
  /** Whether anything but the charge itself, taken out and brought back whole, has moved a component. */
  untouched: boolean;
  receipts: ChargeReceipt[];
  collectedCents: number;
}

export const standingOf = async (tx: Db, chargeId: string): Promise<ChargeStanding | undefined> => (await journalStandingOfCharges(tx, [chargeId])).get(chargeId);

/** A charge's books under its row lock; null when its R18 is not posted, was ZERO, or is out of the books. */
export async function openBooks(tx: Db, chargeId: string): Promise<ChargeBooks | null> {
  const standing = await standingOf(tx, chargeId);
  if (!standing?.stands) return null;
  const { recipientMemberId, components } = await tx.membershipSubscriptionCharge.findUniqueOrThrow({
    where: { id: chargeId },
    select: { recipientMemberId: true, components: { orderBy: [{ sortOrder: "asc" }, { id: "asc" }], select: { id: true } } },
  });
  const prefix = subscriptionComponentPrefix(chargeId);
  const legs = await tx.memberMoneyLine.findMany({
    where: { account: "SUBSCRIPTION_REVENUE", chargeIdentity: exactPrefix(prefix) },
    select: { journalId: true, account: true, chargeIdentity: true, side: true, amountCents: true, grossCents: true, netCents: true, taxCents: true, taxCode: true, bookingId: true, lodgeId: true },
  });
  const live = components.flatMap(({ id }): LiveSubscriptionComponent[] => {
    const split = liveComponentSplit(legs, "SUBSCRIPTION_REVENUE", `${prefix}${id}`);
    if (split && "problem" in split) throw new MemberMoneyPlanError([split.problem]);
    return split && split.grossCents !== 0 ? [{ chargeIdentity: `${prefix}${id}`, grossCents: split.grossCents, taxCode: split.taxCode }] : [];
  });
  const root = subscriptionChargeObligationKey(chargeId);
  const obligations = await tx.memberMoneyObligation.findMany({
    where: { OR: [{ obligationKey: root }, { obligationKey: exactPrefix(memberMoneyApplicationKeys.successorPrefix(root)) }] },
    select: { obligationKey: true, memberId: true },
  });
  const tip = obligations.find((o) => !obligations.some((other) => memberMoneyApplicationKeys.succeeds(other.obligationKey, o.obligationKey)));
  if (!tip) throw new MemberMoneyPlanError([`subscription charge ${chargeId} has no live obligation`]);
  const receipts = await receiptsOfCharges(tx, [chargeId]);
  return {
    chargeId, recipient: { kind: "MEMBER", memberId: recipientMemberId }, journalId: standing.chain.at(-1)!,
    tip: { key: tip.obligationKey, memberId: tip.memberId },
    owedBy: new Map(obligations.flatMap((o) => (o.memberId ? [[o.memberId, o.obligationKey] as const] : []))),
    live, liveCents: live.reduce((sum, component) => sum + component.grossCents, 0),
    untouched: legs.every((leg) => standing.chain.includes(leg.journalId)),
    receipts, collectedCents: receipts.reduce((sum, receipt) => sum + receipt.appliedCents, 0),
  };
}

/** An exact reversal repeats the debtor it reverses; carry what it left on a merged-away member to the charge's recipient. */
async function carryToRecipient(tx: Db, context: MemberMoneyPostingContext, chargeId: string, recipientMemberId: string, eventKey: MemberMoneyEventKey): Promise<void> {
  const lines = await tx.memberMoneyLine.findMany({
    where: { journal: { event: { eventKey } }, account: "MEMBER_RECEIVABLE", debtorKind: "MEMBER", memberId: { not: recipientMemberId } },
    select: { memberId: true, side: true, amountCents: true },
  });
  for (const [from, cents] of receivableBalances(lines, (line) => line.memberId)) {
    if (cents === 0) continue;
    const key = memberMoneyEventKeys.mergeResidue(from, recipientMemberId, eventKey);
    const leg = { type: "amount" as const, account: "MEMBER_RECEIVABLE" as const, amountCents: Math.abs(cents), evidence: { chargeId, strayEventKey: eventKey } };
    await postMemberMoneyEvent(tx, context, {
      kind: "TRANSFER", eventKey: key, origin: "APP", source: subscriptionChargeSource(chargeId, key), reason: "Follow a member merge to the subscription's recipient",
      legs: [
        { ...leg, side: cents > 0 ? "CREDIT" : "DEBIT", debtor: { kind: "MEMBER", memberId: from } },
        { ...leg, side: cents > 0 ? "DEBIT" : "CREDIT", debtor: { kind: "MEMBER", memberId: recipientMemberId } },
      ],
    });
  }
}

/** Reverse one journal of a charge exactly, then keep the balance on the charge's recipient. */
export async function reverseForCharge(tx: Db, context: MemberMoneyPostingContext, chargeId: string, journalId: string,
  input: Actor & { origin: "APP" | "OFFICER" | "XERO"; reason: string }): Promise<void> {
  const eventKey = memberMoneyEventKeys.reversal(journalId);
  await reverseMemberMoneyJournal(tx, context, { reversesJournalId: journalId, source: subscriptionChargeSource(chargeId, eventKey),
    origin: input.origin, reason: input.reason, actorMemberId: input.actorMemberId ?? null });
  const { recipientMemberId } = await tx.membershipSubscriptionCharge.findUniqueOrThrow({ where: { id: chargeId }, select: { recipientMemberId: true } });
  await carryToRecipient(tx, context, chargeId, recipientMemberId, eventKey);
}

/** Take back what a receipt pays, leaving the receipt itself as money held for the member. */
export async function uncollect(tx: Db, context: MemberMoneyPostingContext, chargeId: string, receipt: ChargeReceipt, input: Parameters<typeof reverseForCharge>[4]): Promise<void> {
  for (const journalId of receipt.collectionJournalIds) await reverseForCharge(tx, context, chargeId, journalId, input);
}

/** Reverse a receipt: first what it pays, then the money itself. */
export async function reverseReceipt(tx: Db, context: MemberMoneyPostingContext, chargeId: string, receipt: ChargeReceipt, input: Parameters<typeof reverseForCharge>[4]): Promise<void> {
  await uncollect(tx, context, chargeId, receipt, input);
  await reverseForCharge(tx, context, chargeId, receipt.journalId, input);
}

/**
 * What this member owes the charge under: the obligation that names them, or, for
 * one a merge moved the charge to, a successor for what is still uncollected,
 * posted as a zero-net pair because the merge already moved the balance.
 */
async function obligationKeyOf(tx: Db, context: MemberMoneyPostingContext, books: ChargeBooks, memberId: string): Promise<string> {
  const { chargeId, tip } = books;
  const owed = books.owedBy.get(memberId);
  if (owed) return owed;
  const debtor = { kind: "MEMBER" as const, memberId };
  const eventKey = memberMoneyEventKeys.successor(tip.key, tip.memberId!, memberId);
  const key = memberMoneyApplicationKeys.successor(tip.key, "MEMBER", memberId);
  const faceCents = books.liveCents - books.collectedCents;
  const leg = { type: "amount" as const, account: "MEMBER_RECEIVABLE" as const, amountCents: faceCents, debtor, evidence: { chargeId, predecessor: tip.key } };
  await postMemberMoneyEvent(tx, context, {
    kind: "TRANSFER", eventKey, origin: "APP", source: subscriptionChargeSource(chargeId, eventKey), reason: "Member merge charge successor",
    obligations: [{ key, kind: "CHARGE", debtor, faceCents, evidence: { chargeId, predecessor: tip.key } }],
    legs: [{ ...leg, side: "DEBIT", obligationKey: key }, { ...leg, side: "CREDIT" }],
  });
  return key;
}

/** `base`, or, where it is posted, the first free key after it, each naming the journal before it. */
export async function nextFreeKey(tx: Db, base: MemberMoneyEventKey): Promise<MemberMoneyEventKey> {
  for (let key = base; ;) {
    const posted = await tx.memberMoneyEvent.findUnique({ where: { eventKey: key }, select: { journal: { select: { id: true } } } });
    if (!posted?.journal) return key;
    key = memberMoneyChainKey(base, posted.journal.id);
  }
}

/** Collect what the charge still asks for from one of its own receipts. The cash and the debt it pays name the same member. */
async function collectFrom(tx: Db, context: MemberMoneyPostingContext, books: ChargeBooks, receipt: { eventKey: string; creditLineId: string; memberId: string; spareCents: number }): Promise<void> {
  const { chargeId } = books;
  const amountCents = Math.min(receipt.spareCents, books.liveCents - books.collectedCents);
  if (amountCents <= 0) return;
  const obligationKey = await obligationKeyOf(tx, context, books, receipt.memberId);
  const collectKey = await nextFreeKey(tx, memberMoneyEventKeys.collect(receipt.eventKey as MemberMoneyEventKey));
  await writeMemberMoneyBatch(tx, buildMemberMoneyBatch(context, {
    kind: "ZERO", eventKey: collectKey, origin: "APP", source: subscriptionChargeSource(chargeId, collectKey), reason: "Pay the subscription charge",
    applications: [{ key: memberMoneyApplicationKeys.application(collectKey, chargeId, obligationKey), source: { lineId: receipt.creditLineId }, obligationKey, amountCents }],
  }), undefined, { liveChargeCents: books.liveCents });
}

/** Post a receipt whole, then collect what the charge still asks for; anything over stays held for the member. */
export async function postReceipt(tx: Db, context: MemberMoneyPostingContext, books: ChargeBooks,
  input: Omit<Parameters<typeof planSubscriptionReceipt>[0], "chargeId" | "debtor">): Promise<void> {
  const { chargeId, recipient } = books;
  const { journalId } = await postMemberMoneyEvent(tx, context, planSubscriptionReceipt({ ...input, chargeId, debtor: recipient }));
  const credit = await tx.memberMoneyLine.findFirstOrThrow({ where: { journalId, account: "MEMBER_RECEIVABLE", side: "CREDIT" }, select: { id: true } });
  await collectFrom(tx, context, books, { eventKey: input.eventKey, creditLineId: credit.id, memberId: recipient.memberId, spareCents: input.amountCents });
}

/**
 * A payment was taken back, so the charge asks for its money again: the cash its
 * OTHER receipts still hold pays it, oldest first. Only an open charge has books,
 * so a closed one's cash stays held, and only its own receipts are read, so no
 * charge is ever paid with another's (owner decision, 31 Dec 2026).
 */
export async function applyHeldReceipts(tx: Db, context: MemberMoneyPostingContext, chargeId: string): Promise<void> {
  for (const receipt of await receiptsOfCharges(tx, [chargeId])) {
    const spareCents = receipt.amountCents - receipt.appliedCents;
    if (spareCents <= 0) continue;
    const books = await openBooks(tx, chargeId);
    if (books) await collectFrom(tx, context, books, { ...receipt, spareCents });
  }
}

export async function reverseXeroReceipts(tx: Db, context: BookingJournalContext, chargeId: string, reason: string, gone: (receipt: ChargeReceipt) => boolean): Promise<boolean> {
  if (isBookingJournalInactive(context)) return false;
  const receipts = (await receiptsOfCharges(tx, [chargeId])).filter(gone);
  for (const receipt of receipts) await reverseReceipt(tx, context, chargeId, receipt, { origin: "XERO", reason });
  if (receipts.length > 0) await applyHeldReceipts(tx, context, chargeId);
  return receipts.length > 0;
}
