import type { Prisma } from "@prisma/client";
import { clubCalendarDateOf, requireInstant, startOfClubDay, type CalendarDate } from "../../club-time";
import logger from "../../logger";
import { exactPrefix } from "../../prisma-exact-prefix";
import { receiptFactContext } from "./booking-receipts";
import { eventPosted, receivableBalances } from "./booking-journal-read";
import { liveComponentSplit } from "./components";
import { memberMoneyApplicationKeys, memberMoneyChainKey, memberMoneyEventKeys, walkMemberMoneyChain, type MemberMoneyEventKey } from "./keys";
import { isBookingJournalInactive, type BookingJournalContext } from "./journal-activity";
import { buildMemberMoneyBatch, MemberMoneyPlanError, type MemberMoneyDebtor, type MemberMoneyPostingContext } from "./plan";
import { postMemberMoneyEvent, reverseMemberMoneyJournal } from "./post";
import { writeMemberMoneyBatch } from "./store";
import {
  planJoiningFee,
  planSubscriptionCharge,
  planSubscriptionExemption,
  planSubscriptionReceipt,
  planSubscriptionReduction,
  subscriptionChargeObligationKey,
  subscriptionChargeSource,
  subscriptionComponentPrefix,
  type LiveSubscriptionComponent,
  type SubscriptionChargeFacts,
} from "./subscription-charges";
import { journalStandingOfCharges, type ChargeStanding } from "./subscription-charge-standing";
import { receiptsOfCharges, type ChargeReceipt } from "./subscription-receipt-read";

/**
 * THE SUBSCRIPTION DOORS' WAY INTO THE JOURNAL (#4519, Ledger M7; `INV-MONEY-060`
 * and `INV-MONEY-061`). Each writer of subscription money calls one of these in its own transaction,
 * with a context resolved before that transaction opened
 * (`resolveSubscriptionMoneyPostingContext`). Nothing here catches a refusal: a
 * refused batch rolls the business write back with it.
 *
 * WHAT POSTS. R18 posts in the transaction that creates a charge, R19 once per
 * member. Every later event posts only for a charge whose R18 is in the journal:
 * a charge from before M7 is M9's (#4521) to back-post and nothing here invents
 * it or catches it up. An event already posted is found before a batch is built,
 * because a retry carries a new clock. A club whose journal is inactive
 * (`journal-activity.ts`) posts nothing.
 *
 * LOCKS (`INV-LOCK-001`, `INV-LOCK-002`). Whoever takes revenue back (a re-bill,
 * a close, a cancellation, an age-up credit) already holds `lock(1)`, which the
 * store asserts, and takes it before anything else. Every door after R18 then
 * holds the charge's row (`lockSubscriptionCharges`), which is what keeps the
 * receipts and collections read here true until commit. Nothing here takes a
 * booking, Payment or lodge key.
 *
 * MEMBER MERGE. A merge re-points `recipientMemberId` and moves the receivable
 * balance (D4). The recipient is therefore read from the charge row under its
 * lock, never from the first obligation: a collection opens a successor
 * obligation for the new recipient, and an exact reversal, which must repeat the
 * old name, has its balance carried to the new one in the same transaction.
 */

type Db = Prisma.TransactionClient;
type Actor = { actorMemberId?: string | null };

/**
 * Take the charges' rows, in id order: every event after R18 is written holding
 * its charge's. `NO KEY`, so the holders exclude each other and every status write
 * but not a foreign-key check: a billing confirm that adds a top-up holds the
 * member's row and needs the season charge's key while a merge holds the charge.
 */
export async function lockSubscriptionCharges(tx: Db, chargeIds: readonly string[]): Promise<void> {
  for (const chargeId of [...new Set(chargeIds)].sort()) {
    await tx.$executeRaw`SELECT 1 FROM "MembershipSubscriptionCharge" WHERE "id" = ${chargeId} FOR NO KEY UPDATE`;
  }
}

/**
 * Hold every charge that names these members or covers their seasons, so a
 * member merge takes charges before `Member` rows like every writer that marks,
 * closes or lets off a charge (`INV-LOCK-002`).
 */
export async function lockSubscriptionChargesOfMembers(tx: Db, memberIds: readonly string[]): Promise<void> {
  const mine = { in: [...memberIds] };
  const charges = await tx.membershipSubscriptionCharge.findMany({
    where: { OR: [{ recipientMemberId: mine }, { coverage: { some: { subscription: { memberId: mine } } } }] }, select: { id: true },
  });
  await lockSubscriptionCharges(tx, charges.map((charge) => charge.id));
}

interface ChargeBooks {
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

const standingOf = async (tx: Db, chargeId: string): Promise<ChargeStanding | undefined> => (await journalStandingOfCharges(tx, [chargeId])).get(chargeId);

/** A charge's books under its row lock; null when its R18 is not posted, was ZERO, or is out of the books. */
async function openBooks(tx: Db, chargeId: string): Promise<ChargeBooks | null> {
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
async function reverseForCharge(tx: Db, context: MemberMoneyPostingContext, chargeId: string, journalId: string,
  input: Actor & { origin: "APP" | "OFFICER" | "XERO"; reason: string }): Promise<void> {
  const eventKey = memberMoneyEventKeys.reversal(journalId);
  await reverseMemberMoneyJournal(tx, context, { reversesJournalId: journalId, source: subscriptionChargeSource(chargeId, eventKey),
    origin: input.origin, reason: input.reason, actorMemberId: input.actorMemberId ?? null });
  const { recipientMemberId } = await tx.membershipSubscriptionCharge.findUniqueOrThrow({ where: { id: chargeId }, select: { recipientMemberId: true } });
  await carryToRecipient(tx, context, chargeId, recipientMemberId, eventKey);
}

/** Take back what a receipt pays, leaving the receipt itself as money held for the member. */
async function uncollect(tx: Db, context: MemberMoneyPostingContext, chargeId: string, receipt: ChargeReceipt, input: Parameters<typeof reverseForCharge>[4]): Promise<void> {
  for (const journalId of receipt.collectionJournalIds) await reverseForCharge(tx, context, chargeId, journalId, input);
}

/** Reverse a receipt: first what it pays, then the money itself. */
async function reverseReceipt(tx: Db, context: MemberMoneyPostingContext, chargeId: string, receipt: ChargeReceipt, input: Parameters<typeof reverseForCharge>[4]): Promise<void> {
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
async function nextFreeKey(tx: Db, base: MemberMoneyEventKey): Promise<MemberMoneyEventKey> {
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
async function postReceipt(tx: Db, context: MemberMoneyPostingContext, books: ChargeBooks,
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
async function applyHeldReceipts(tx: Db, context: MemberMoneyPostingContext, chargeId: string): Promise<void> {
  for (const receipt of await receiptsOfCharges(tx, [chargeId])) {
    const spareCents = receipt.amountCents - receipt.appliedCents;
    if (spareCents <= 0) continue;
    const books = await openBooks(tx, chargeId);
    if (books) await collectFrom(tx, context, books, { ...receipt, spareCents });
  }
}

/**
 * Take the whole of an unpaid charge out of the books: its exact reversal while
 * nothing has moved it since R18, else what is left of it as one correction. One
 * brought back since is taken out again, by a further reversal or a further correction.
 */
async function withdrawCharge(tx: Db, context: MemberMoneyPostingContext, books: ChargeBooks, input: Actor & { reason: string }): Promise<void> {
  if (books.untouched) {
    await reverseForCharge(tx, context, books.chargeId, books.journalId, { ...input, origin: "APP" });
    return;
  }
  if (books.liveCents === 0) return;
  await postMemberMoneyEvent(tx, context, planSubscriptionReduction({ ...input, eventKey: await nextFreeKey(tx, memberMoneyEventKeys.subscriptionWithdrawn(books.chargeId)),
    chargeId: books.chargeId, components: books.live, reduceCents: books.liveCents, debtor: books.recipient, obligationKey: recipientsOwn(books) }));
}

const recipientsOwn = (books: ChargeBooks) => books.owedBy.get(books.recipient.memberId);

/**
 * R18 for a charge this transaction created, dated by the charge's own creation,
 * which is also the date its tax follows (`xero-tax-anchors.ts`). `voidedChargeIds`
 * are the voided charges the new one bills again (owner decision, 10 Nov 2026):
 * each still in the books is taken out, once, so the member owes the season once.
 * If any of them holds a receipt, nothing is taken out and nothing is posted:
 * the money for the season is already here, and the census reports the re-bill.
 */
export async function postSubscriptionCharge(tx: Db, context: BookingJournalContext, input: Actor & {
  facts: SubscriptionChargeFacts; createdAt: Date; voidedChargeIds?: readonly string[];
}): Promise<"posted" | "already-posted" | "voided-charge-paid" | "journal-inactive"> {
  if (isBookingJournalInactive(context)) return "journal-inactive";
  const { chargeId } = input.facts;
  if (await eventPosted(tx, memberMoneyEventKeys.subscriptionCharge(chargeId))) return "already-posted";
  const voided = [...new Set(input.voidedChargeIds ?? [])].filter((id) => id !== chargeId).sort();
  await lockSubscriptionCharges(tx, voided);
  const books: ChargeBooks[] = [];
  for (const id of voided) {
    const open = await openBooks(tx, id);
    if (open) books.push(open);
  }
  const paid = books.filter((open) => open.collectedCents > 0);
  if (paid.length > 0) {
    logger.warn({ chargeId, voidedChargeIds: paid.map((open) => open.chargeId) }, "A re-bill of a voided subscription charge that holds a payment was not posted to the journal: the subscription census lists it (#4519)");
    return "voided-charge-paid";
  }
  for (const open of books) await withdrawCharge(tx, context, open, { actorMemberId: input.actorMemberId, reason: "A new bill replaces this voided, unpaid one" });
  const at = requireInstant(input.createdAt);
  await postMemberMoneyEvent(tx, receiptFactContext(context, at), planSubscriptionCharge(input.facts,
    { taxAnchorDate: clubCalendarDateOf(at, context.zone), actorMemberId: input.actorMemberId }));
  return "posted";
}

/** ZERO for a member this billing run exempted, once per season row. */
export async function postSubscriptionExemption(tx: Db, context: BookingJournalContext, input: Actor & { subscriptionId: string }): Promise<void> {
  if (isBookingJournalInactive(context) || await eventPosted(tx, memberMoneyEventKeys.subscriptionExemption(input.subscriptionId))) return;
  await postMemberMoneyEvent(tx, context, planSubscriptionExemption(input));
}

/**
 * R19, once per member and never again: a repeat, a later officer push or a
 * changed fee schedule finds the first one. `feeAmountCents` null is an exempt
 * member; the caller posts nothing where no fee is configured.
 */
export async function postJoiningFee(tx: Db, context: BookingJournalContext, input: Actor & { memberId: string; feeAmountCents: number | null }): Promise<boolean> {
  if (isBookingJournalInactive(context) || await eventPosted(tx, memberMoneyEventKeys.joiningFee(input.memberId))) return false;
  await postMemberMoneyEvent(tx, context, planJoiningFee({ ...input, taxAnchorDate: context.effectiveDate }));
  return true;
}

const manualReceiptTip = (tx: Db, chargeId: string) => walkMemberMoneyChain(memberMoneyEventKeys.subscriptionManualReceipt(chargeId),
  async (eventKey) => (await tx.memberMoneyEvent.findUnique({ where: { eventKey }, select: { journal: { select: { reversedBy: { select: { id: true } } } } } }))?.journal ?? null);

type ManualReceipt = Actor & { chargeId: string; paidAt: Date };

/** What a hand mark records on this charge: the plan's fields but its key and amount. */
const manualReceiptOf = (input: ManualReceipt, eventKey: MemberMoneyEventKey) => ({
  eventKey, account: "CASH" as const, origin: "OFFICER" as const, source: subscriptionChargeSource(input.chargeId, eventKey),
  reason: "Subscription marked paid by hand", actorMemberId: input.actorMemberId,
});

/**
 * R08: the cash an officer recorded, for all the charge still asks for. One per
 * charge at a time; the caller holds the charge row and decides that every
 * member it covers is settled. Nothing posts where a payment already collected
 * the charge or its R18 is not in the books.
 */
export async function postSubscriptionManualReceipt(tx: Db, context: BookingJournalContext, input: ManualReceipt): Promise<boolean> {
  if (isBookingJournalInactive(context)) return false;
  const books = await openBooks(tx, input.chargeId);
  const owedCents = books ? books.liveCents - books.collectedCents : 0;
  if (!books || owedCents <= 0) return false;
  const eventKey = await manualReceiptTip(tx, input.chargeId);
  if (await eventPosted(tx, eventKey)) return false;
  await postReceipt(tx, receiptFactContext(context, input.paidAt), books, { ...manualReceiptOf(input, eventKey), amountCents: owedCents });
  return true;
}

/**
 * A member marked paid on a charge an officer closed as already paid, with no
 * bill since: the cash is recorded for what the close took out, and held, as a
 * mark made before the close leaves it. It pays nothing, here or on a later bill
 * (owner decision, 31 Dec 2026). The caller decides the charge is a closed one.
 */
export async function postHeldSubscriptionManualReceipt(tx: Db, context: BookingJournalContext, input: ManualReceipt): Promise<boolean> {
  if (isBookingJournalInactive(context)) return false;
  const heldCents = (await receiptsOfCharges(tx, [input.chargeId])).reduce((sum, receipt) => sum + receipt.amountCents, 0);
  const amountCents = await closedCents(tx, input.chargeId) - heldCents;
  if (amountCents <= 0) return false;
  const eventKey = await manualReceiptTip(tx, input.chargeId);
  if (await eventPosted(tx, eventKey)) return false;
  const { recipientMemberId } = await tx.membershipSubscriptionCharge.findUniqueOrThrow({ where: { id: input.chargeId }, select: { recipientMemberId: true } });
  await postMemberMoneyEvent(tx, receiptFactContext(context, input.paidAt), planSubscriptionReceipt({
    ...manualReceiptOf(input, eventKey), chargeId: input.chargeId, amountCents, debtor: { kind: "MEMBER", memberId: recipientMemberId } }));
  return true;
}

/** What taking a charge out whole took off it (`withdrawCharge`): R18's own amount, or what was left of one partly let off. 0 where it still stands. */
async function closedCents(tx: Db, chargeId: string): Promise<number> {
  const standing = await standingOf(tx, chargeId);
  if (!standing?.takenOutBy) return 0;
  // One line for each member it names: a merge's carry is a journal of its own.
  const lines = await tx.memberMoneyLine.findMany({ where: { journalId: standing.takenOutBy, account: "MEMBER_RECEIVABLE" }, select: { amountCents: true } });
  return lines.reduce((sum, line) => sum + line.amountCents, 0);
}

/**
 * A payment that a standing hand mark was counted beside turned out to be
 * deleted: the mark says the whole bill was paid, so the rest is recorded as cash
 * received with it, on the same day. Called once every payment of a read is
 * posted, so a payment entered again is used first. An unmark reverses both.
 */
export async function topUpSubscriptionManualReceipt(tx: Db, context: BookingJournalContext, input: { chargeId: string }): Promise<boolean> {
  if (isBookingJournalInactive(context)) return false;
  const books = await openBooks(tx, input.chargeId);
  const standing = books?.receipts.find((receipt) => receipt.kind === "manual");
  if (!books || !standing) return false;
  const owedCents = books.liveCents - books.collectedCents;
  if (owedCents <= 0) return false;
  const marked = await tx.memberMoneyEvent.findUniqueOrThrow({ where: { eventKey: standing.eventKey }, select: { effectiveAt: true, actorMemberId: true } });
  const eventKey = await nextFreeKey(tx, memberMoneyEventKeys.subscriptionManualReceipt(input.chargeId));
  await postReceipt(tx, receiptFactContext(context, marked.effectiveAt), books, {
    ...manualReceiptOf({ chargeId: input.chargeId, paidAt: marked.effectiveAt, actorMemberId: marked.actorMemberId }, eventKey), amountCents: owedCents,
    reason: "The rest of a subscription marked paid by hand, after a payment beside it was deleted in Xero" });
  return true;
}

/** A hand-recorded payment was taken back, by an officer or because Xero now decides the subscription: its receipts and what they paid are reversed, on a closed charge too. Caller holds the charge row. */
export async function reverseSubscriptionManualReceipt(tx: Db, context: BookingJournalContext, input: Actor & { chargeId: string; reason?: string }): Promise<boolean> {
  if (isBookingJournalInactive(context)) return false;
  const receipts = (await receiptsOfCharges(tx, [input.chargeId])).filter((row) => row.kind === "manual");
  const why = { origin: input.actorMemberId ? "OFFICER" as const : "XERO" as const, reason: input.reason ?? (input.actorMemberId ? "Subscription marked unpaid" : "Xero replaced the payment recorded by hand"), actorMemberId: input.actorMemberId };
  for (const receipt of receipts) await reverseReceipt(tx, context, input.chargeId, receipt, why);
  if (receipts.length > 0) await applyHeldReceipts(tx, context, input.chargeId);
  return receipts.length > 0;
}

export interface SubscriptionXeroPayment { tenantId: string; paymentId: string; invoiceId: string }

/** R07: one Xero payment the app holds, whole, on the day Xero says it was made. Caller holds the charge row. */
export async function postSubscriptionXeroReceipt(tx: Db, context: BookingJournalContext,
  input: SubscriptionXeroPayment & { chargeId: string; amountCents: number; currency: string; paidOn: CalendarDate | null }): Promise<boolean> {
  if (isBookingJournalInactive(context)) return false;
  const eventKey = memberMoneyEventKeys.subscriptionXeroReceipt(input.tenantId, input.paymentId);
  if (await eventPosted(tx, eventKey)) return false;
  const books = await openBooks(tx, input.chargeId);
  if (!books) return false;
  if (input.currency !== context.currency) {
    logger.warn({ chargeId: input.chargeId, paymentId: input.paymentId, currency: input.currency }, "A Xero subscription payment in another currency was not posted to the journal (#4519)");
    return false;
  }
  const at = input.paidOn ? new Date(startOfClubDay(input.paidOn, context.zone)) : context.effectiveAt;
  await postReceipt(tx, receiptFactContext(context, at), books, {
    eventKey, account: "BANK", origin: "XERO", source: { kind: "PROVIDER_FACT", id: input.paymentId, version: eventKey }, amountCents: input.amountCents,
    reason: "Subscription payment recorded in Xero", evidence: { xeroInvoiceId: input.invoiceId, xeroPaymentId: input.paymentId },
  });
  return true;
}

/** Xero says a payment was deleted: its receipt is reversed, once, and any cash the charge holds takes its place. Caller holds the charge row. */
export async function reverseSubscriptionXeroReceipt(tx: Db, context: BookingJournalContext, input: { tenantId: string; paymentId: string; chargeId: string }): Promise<boolean> {
  const eventKey = memberMoneyEventKeys.subscriptionXeroReceipt(input.tenantId, input.paymentId);
  return reverseXeroReceipts(tx, context, input.chargeId, "The payment was deleted in Xero", (receipt) => receipt.eventKey === eventKey);
}

/** Xero voided the invoice, which it refuses while a payment stands on it: every payment recorded on it has been deleted. Caller holds the charge row. */
export async function reverseSubscriptionXeroReceiptsOfVoid(tx: Db, context: BookingJournalContext, input: { chargeId: string }): Promise<boolean> {
  return reverseXeroReceipts(tx, context, input.chargeId, "The payment was deleted in Xero before its invoice was voided", (receipt) => receipt.kind === "xero");
}

async function reverseXeroReceipts(tx: Db, context: BookingJournalContext, chargeId: string, reason: string, gone: (receipt: ChargeReceipt) => boolean): Promise<boolean> {
  if (isBookingJournalInactive(context)) return false;
  const receipts = (await receiptsOfCharges(tx, [chargeId])).filter(gone);
  for (const receipt of receipts) await reverseReceipt(tx, context, chargeId, receipt, { origin: "XERO", reason });
  if (receipts.length > 0) await applyHeldReceipts(tx, context, chargeId);
  return receipts.length > 0;
}

/**
 * A charge closed as already paid owes nothing: whatever its receipts paid is
 * taken back and R18 is reversed exactly. The receipts stay, held for the member
 * (owner decision, 31 Dec 2026): not refunded, not credit, and never applied to
 * a later bill. Returns what is held. Caller holds `lock(1)` and the charge row.
 */
export async function closeSubscriptionCharge(tx: Db, context: BookingJournalContext, input: Actor & { chargeId: string }): Promise<{ heldCents: number }> {
  if (isBookingJournalInactive(context)) return { heldCents: 0 };
  const books = await openBooks(tx, input.chargeId);
  if (!books) return { heldCents: 0 };
  for (const receipt of books.receipts) await uncollect(tx, context, input.chargeId, receipt, { origin: "APP", reason: "Charge closed as already paid", actorMemberId: input.actorMemberId });
  await withdrawCharge(tx, context, { ...books, collectedCents: 0 }, { reason: "Charge closed as already paid", actorMemberId: input.actorMemberId });
  return { heldCents: books.receipts.reduce((sum, receipt) => sum + receipt.amountCents, 0) };
}

/**
 * A voided charge whose every member another invoice covers for the season owes
 * nothing (owner decision, 31 Dec 2026). The caller decides that
 * (`subscription-void-cover-settle.ts`); this refuses only what the journal can
 * see: a charge not in the books, with nothing left on it, or holding any payment,
 * applied or not. Returns the cents taken out. Caller holds `lock(1)`, then the row.
 */
export async function clearCoveredVoidedCharge(tx: Db, context: BookingJournalContext, input: { chargeId: string }): Promise<number> {
  if (isBookingJournalInactive(context)) return 0;
  const books = await openBooks(tx, input.chargeId);
  if (!books || books.liveCents === 0 || books.receipts.length > 0) return 0;
  await withdrawCharge(tx, context, books, { reason: "Another invoice covers everyone this voided bill was for" });
  return books.liveCents;
}

/**
 * The cover is gone, so the debt comes back, once: the journal that took the charge
 * out is itself reversed exactly, and a repeat finds the charge standing. The caller
 * has read, under the locks `clearCoveredVoidedCharge` needs, that the charge is
 * voided and that no later bill replaced it. Returns the cents brought back.
 */
export async function restoreClearedVoidedCharge(tx: Db, context: BookingJournalContext, input: { chargeId: string }): Promise<number> {
  if (isBookingJournalInactive(context)) return 0;
  const standing = await standingOf(tx, input.chargeId);
  if (!standing?.takenOutBy) return 0;
  await reverseForCharge(tx, context, input.chargeId, standing.takenOutBy, { origin: "APP", reason: "No other invoice covers this voided bill any more" });
  return (await openBooks(tx, input.chargeId))?.liveCents ?? 0;
}

/** Why part of a charge is let off, and the one row that names it. */
export type SubscriptionWaiver =
  | { kind: "cancellation"; participantId: string }
  | { kind: "age-up-credit"; adjustmentId: string };

const WAIVERS = {
  cancellation: (id: string) => ({ eventKey: memberMoneyEventKeys.subscriptionCancellation(id), reason: "Membership cancelled: unpaid subscription let off" }),
  "age-up-credit": (id: string) => ({ eventKey: memberMoneyEventKeys.subscriptionAgeUpCredit(id), reason: "Age-group change credited on the season invoice" }),
} as const;

/**
 * R20: let off `cents` of a charge (`"unpaid"`: all it still owes), once per
 * waiver, never more than is unpaid: money already received is kept. Returns the
 * cents let off, 0 when nothing was left to. Caller holds `lock(1)`.
 */
export async function waiveSubscriptionCharge(tx: Db, context: BookingJournalContext, input: Actor & {
  chargeId: string; waiver: SubscriptionWaiver; cents: number | "unpaid";
}): Promise<number> {
  if (isBookingJournalInactive(context)) return 0;
  const { eventKey, reason } = WAIVERS[input.waiver.kind](input.waiver.kind === "cancellation" ? input.waiver.participantId : input.waiver.adjustmentId);
  await lockSubscriptionCharges(tx, [input.chargeId]);
  if (await eventPosted(tx, eventKey)) return 0;
  const books = await openBooks(tx, input.chargeId);
  if (!books) return 0;
  const unpaidCents = books.liveCents - books.collectedCents;
  const reduceCents = input.cents === "unpaid" ? unpaidCents : Math.min(input.cents, unpaidCents);
  if (input.cents !== "unpaid" && input.cents > unpaidCents) {
    logger.warn({ chargeId: input.chargeId, waiver: input.waiver, cents: input.cents, unpaidCents }, "A subscription credit is more than the journal shows unpaid; only the unpaid part was let off (#4519)");
  }
  if (reduceCents <= 0) return 0;
  await postMemberMoneyEvent(tx, context, planSubscriptionReduction({ eventKey, chargeId: input.chargeId, components: books.live, reduceCents,
    debtor: books.recipient, obligationKey: recipientsOwn(books), reason, actorMemberId: input.actorMemberId }));
  return reduceCents;
}
