import type { Prisma } from "@prisma/client";
import { clubCalendarDateOf, requireInstant, type CalendarDate } from "../../club-time";
import logger from "../../logger";
import { receiptFactContext } from "./booking-receipts";
import { eventPosted } from "./booking-journal-read";
import {
  applyHeldReceipts,
  joiningFeeSubject,
  nextFreeKey,
  openBooks,
  postReceipt,
  postXeroReceipt,
  reverseDeletedPayment,
  reverseForCharge,
  reversePaymentsOfVoid,
  reverseReceipt,
  standingOf,
  subscriptionSubject,
  uncollect,
  type ChargeBooks,
} from "./charge-posting";
import { memberMoneyEventKeys, walkMemberMoneyChain, type MemberMoneyEventKey } from "./keys";
import { isBookingJournalInactive, type BookingJournalContext } from "./journal-activity";
import type { MemberMoneyPostingContext } from "./plan";
import { postMemberMoneyEvent } from "./post";
import {
  planJoiningFee,
  planSubscriptionCharge,
  planSubscriptionExemption,
  planSubscriptionReceipt,
  planSubscriptionReduction,
  subscriptionChargeSource,
  type SubscriptionChargeFacts,
} from "./subscription-charges";
import { receiptsOfCharges } from "./subscription-receipt-read";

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
type XeroPaymentOnCharge = { chargeId: string; tenantId: string; paymentId: string; invoiceId: string; amountCents: number; currency: string; paidOn: CalendarDate | null };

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

/**
 * Take the whole of an unpaid charge out of the books: its exact reversal while
 * nothing has moved it since R18, else what is left of it as one correction. One
 * brought back since is taken out again, by a further reversal or a further correction.
 */
async function withdrawCharge(tx: Db, context: MemberMoneyPostingContext, books: ChargeBooks, input: Actor & { reason: string }): Promise<void> {
  if (books.untouched) {
    await reverseForCharge(tx, context, books.subject, books.journalId, { ...input, origin: "APP" });
    return;
  }
  if (books.liveCents === 0) return;
  await postMemberMoneyEvent(tx, context, planSubscriptionReduction({ ...input, eventKey: await nextFreeKey(tx, memberMoneyEventKeys.subscriptionWithdrawn(books.chargeId)),
    chargeId: books.chargeId, components: books.live, reduceCents: books.liveCents, debtor: books.recipient, obligationKey: recipientsOwn(books) }));
}

const recipientsOwn = (books: ChargeBooks) => books.owedBy.get(books.recipient.memberId);

/**
 * Take the voided charges a bill replaces out of the books (owner decision,
 * 10 Nov 2026): each still in them, once, so the member owes the season once. If
 * any of them holds a receipt, nothing is taken out: the money for the season is
 * already here. R18 does this for the bill it posts. The copy-in of old bills
 * (#4521) calls it as well, for a bill already in the journal whose voided
 * predecessor was not in it when that bill was posted. Caller holds `lock(1)`.
 */
export async function withdrawReplacedVoidedCharges(tx: Db, context: BookingJournalContext, input: Actor & { chargeId: string; voidedChargeIds: readonly string[] }): Promise<"withdrawn" | "voided-charge-paid" | "journal-inactive"> {
  if (isBookingJournalInactive(context)) return "journal-inactive";
  const voided = [...new Set(input.voidedChargeIds)].filter((id) => id !== input.chargeId).sort();
  await lockSubscriptionCharges(tx, voided);
  const books: ChargeBooks[] = [];
  for (const id of voided) {
    const open = await openBooks(tx, subscriptionSubject(id));
    if (open) books.push(open);
  }
  const paid = books.filter((open) => open.collectedCents > 0);
  if (paid.length > 0) {
    logger.warn({ chargeId: input.chargeId, voidedChargeIds: paid.map((open) => open.chargeId) }, "A re-bill of a voided subscription charge that holds a payment was not posted to the journal: the subscription census lists it (#4519)");
    return "voided-charge-paid";
  }
  for (const open of books) await withdrawCharge(tx, context, open, { actorMemberId: input.actorMemberId, reason: "A new bill replaces this voided, unpaid one" });
  return "withdrawn";
}

/**
 * R18 for a charge this transaction created, dated by the charge's own creation,
 * which is also the date its tax follows (`xero-tax-anchors.ts`). `voidedChargeIds`
 * are the voided charges the new one bills again (`withdrawReplacedVoidedCharges`).
 * If any of them holds a receipt, nothing is taken out and nothing is posted, and
 * the census reports the re-bill.
 */
export async function postSubscriptionCharge(tx: Db, context: BookingJournalContext, input: Actor & {
  facts: SubscriptionChargeFacts; createdAt: Date; voidedChargeIds?: readonly string[];
}): Promise<"posted" | "already-posted" | "voided-charge-paid" | "journal-inactive"> {
  if (isBookingJournalInactive(context)) return "journal-inactive";
  const { chargeId } = input.facts;
  if (await eventPosted(tx, memberMoneyEventKeys.subscriptionCharge(chargeId))) return "already-posted";
  const replaced = await withdrawReplacedVoidedCharges(tx, context, { chargeId, voidedChargeIds: input.voidedChargeIds ?? [], actorMemberId: input.actorMemberId });
  if (replaced !== "withdrawn") return replaced;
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

/** Hold the joining fees' rows, in id order, as `lockSubscriptionCharges` holds a charge's and after it. */
export async function lockJoiningFeeCharges(tx: Db, feeIds: readonly string[]): Promise<void> {
  for (const feeId of [...new Set(feeIds)].sort()) {
    await tx.$executeRaw`SELECT 1 FROM "MemberJoiningFeeCharge" WHERE "id" = ${feeId} FOR NO KEY UPDATE`;
  }
}

/**
 * R19, once per member and never again: a repeat, a later officer push or a
 * changed fee schedule finds the first one. Dated by the fee's own row, as R18 is by
 * its charge's. `feeAmountCents` null is an exempt member.
 */
export async function postJoiningFee(tx: Db, context: BookingJournalContext, input: Actor & { memberId: string; feeAmountCents: number | null; chargedAt: Date }): Promise<boolean> {
  if (isBookingJournalInactive(context) || await eventPosted(tx, memberMoneyEventKeys.joiningFee(input.memberId))) return false;
  const at = requireInstant(input.chargedAt);
  await postMemberMoneyEvent(tx, receiptFactContext(context, at), planJoiningFee({ ...input, taxAnchorDate: clubCalendarDateOf(at, context.zone) }));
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
  const books = await openBooks(tx, subscriptionSubject(input.chargeId));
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
  const books = await openBooks(tx, subscriptionSubject(input.chargeId));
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
  for (const receipt of receipts) await reverseReceipt(tx, context, subscriptionSubject(input.chargeId), receipt, why);
  if (receipts.length > 0) await applyHeldReceipts(tx, context, subscriptionSubject(input.chargeId));
  return receipts.length > 0;
}

/** R07 on a subscription charge: a Xero payment, one deleted, and every one of a voided invoice. Caller holds the charge row. */
export const postSubscriptionXeroReceipt = (tx: Db, context: BookingJournalContext, { chargeId, tenantId, ...payment }: XeroPaymentOnCharge) =>
  postXeroReceipt(tx, context, subscriptionSubject(chargeId), { ...payment, eventKey: memberMoneyEventKeys.subscriptionXeroReceipt(tenantId, payment.paymentId) });
export const reverseSubscriptionXeroReceipt = (tx: Db, context: BookingJournalContext, input: { tenantId: string; paymentId: string; chargeId: string }) =>
  reverseDeletedPayment(tx, context, subscriptionSubject(input.chargeId), memberMoneyEventKeys.subscriptionXeroReceipt(input.tenantId, input.paymentId));
export const reverseSubscriptionXeroReceiptsOfVoid = (tx: Db, context: BookingJournalContext, input: { chargeId: string; invoiceId: string }) =>
  reversePaymentsOfVoid(tx, context, subscriptionSubject(input.chargeId), input.invoiceId);

/** The same three on a joining fee (ALP-1394): `chargeId` is its row's id. Caller holds that row. */
export const postJoiningFeeXeroReceipt = (tx: Db, context: BookingJournalContext, { chargeId, tenantId, ...payment }: XeroPaymentOnCharge) =>
  postXeroReceipt(tx, context, joiningFeeSubject(chargeId), { ...payment, eventKey: memberMoneyEventKeys.joiningFeeXeroReceipt(tenantId, payment.paymentId) });
export const reverseJoiningFeeXeroReceipt = (tx: Db, context: BookingJournalContext, input: { tenantId: string; paymentId: string; chargeId: string }) =>
  reverseDeletedPayment(tx, context, joiningFeeSubject(input.chargeId), memberMoneyEventKeys.joiningFeeXeroReceipt(input.tenantId, input.paymentId));
export const reverseJoiningFeeXeroReceiptsOfVoid = (tx: Db, context: BookingJournalContext, input: { chargeId: string; invoiceId: string }) =>
  reversePaymentsOfVoid(tx, context, joiningFeeSubject(input.chargeId), input.invoiceId);

/**
 * A charge closed as already paid owes nothing: whatever its receipts paid is
 * taken back and R18 is reversed exactly. The receipts stay, held for the member
 * (owner decision, 31 Dec 2026): not refunded, not credit, and never applied to
 * a later bill. Returns what is held. Caller holds `lock(1)` and the charge row.
 */
export async function closeSubscriptionCharge(tx: Db, context: BookingJournalContext, input: Actor & { chargeId: string }): Promise<{ heldCents: number }> {
  if (isBookingJournalInactive(context)) return { heldCents: 0 };
  const books = await openBooks(tx, subscriptionSubject(input.chargeId));
  if (!books) return { heldCents: 0 };
  for (const receipt of books.receipts) await uncollect(tx, context, books.subject, receipt, { origin: "APP", reason: "Charge closed as already paid", actorMemberId: input.actorMemberId });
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
  const books = await openBooks(tx, subscriptionSubject(input.chargeId));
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
  await reverseForCharge(tx, context, subscriptionSubject(input.chargeId), standing.takenOutBy, { origin: "APP", reason: "No other invoice covers this voided bill any more" });
  return (await openBooks(tx, subscriptionSubject(input.chargeId)))?.liveCents ?? 0;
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
  const books = await openBooks(tx, subscriptionSubject(input.chargeId));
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
