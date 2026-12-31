import type { MemberMoneySide, Prisma } from "@prisma/client";
import { compareOrdinal } from "@/lib/ordinal-order";
import { assertGlobalLockHeld } from "@/lib/global-lock-held";
import { exactPrefix } from "@/lib/prisma-exact-prefix";
import { readMemberMoneyApplicationState } from "./application-read";
import { memberMoneyApplicationTotals, refundFamilyKey, type ApplicationObligation, type ApplicationState } from "./application-state";
import { capProblem, isMemberMoneyCapProblem, MEMBER_MONEY_CAP_PROBLEMS } from "./cap-problems";
import { eventPosted } from "./booking-journal-read";
import { debtorId, lineDebtor, ownedBy } from "./booking-receipts";
import {
  memberMoneyApplicationKeys,
  memberMoneyEventKeys,
  walkMemberMoneyChain,
  type MemberMoneyEventKey,
  type RefundObligationScope,
} from "./keys";
import {
  buildMemberMoneyBatch,
  MemberMoneyPlanError,
  type MemberMoneyApplicationPlan,
  type MemberMoneyDebtor,
  type MemberMoneyPostingContext,
  type MemberMoneySource,
} from "./plan";
import { postMemberMoneyEvent } from "./post";
import { readSettlementGroupReceipts, readStripeGroupReceiptKeys } from "./stripe-clearing-read";
import { MemberMoneyReservationRefused, writeMemberMoneyBatch, type ApplicationCheck } from "./store";

/**
 * THE REFUND FAMILY (#4516, Ledger M4c). What every refund writer shares: the R05 key a door's debt lives under,
 * the family's live tip (D4's successor posted lazily under the Payment row), and funding a refund from one
 * exact receipt. Nothing here selects a receipt or an obligation by amount or time (design section 4).
 *
 * Every function here runs inside its caller's transaction, which already holds the booking's Payment row
 * (`lockMemberMoneyPayment`): the store takes it again for any batch with applications, a no-op.
 */

type Db = Prisma.TransactionClient;
export type RefundBooking = { bookingId: string; lodgeId: string };

/** The live tip of a reversal chain. The reversal sits on the journal, never on the event. */
export async function memberMoneyChainTip(tx: Pick<Db, "memberMoneyEvent">, base: MemberMoneyEventKey): Promise<MemberMoneyEventKey> {
  return walkMemberMoneyChain(base, async (eventKey) =>
    (await tx.memberMoneyEvent.findUnique({ where: { eventKey }, select: { journal: { select: { reversedBy: { select: { id: true } } } } } }))?.journal ?? null);
}

/**
 * A card refund's answers (`refund-answer:<id>`), walked once (#5535, `INV-SSOT`). An answer an officer undid is
 * reversed and the next posts under the chain's next key. `live` is the answer standing now; `next` the key a fresh one
 * posts under; `applied` the last answer that said what the refund paid: the live one, or one only Stripe's failure
 * reversed (R13). One an officer undid (`OFFICER`) said nothing, and is never read back.
 */
export async function refundAnswerChain(tx: Pick<Db, "memberMoneyEvent">, stripeRefundId: string): Promise<{
  live: MemberMoneyEventKey | null; next: MemberMoneyEventKey; applied: MemberMoneyEventKey | null;
}> {
  const chain: { live: MemberMoneyEventKey | null; applied: MemberMoneyEventKey | null } = { live: null, applied: null };
  const next = await walkMemberMoneyChain(memberMoneyEventKeys.refundAnswer(stripeRefundId), async (eventKey) => {
    const journal = (await tx.memberMoneyEvent.findUnique({ where: { eventKey },
      select: { journal: { select: { reversedBy: { select: { id: true, event: { select: { origin: true } } } } } } } }))?.journal ?? null;
    if (journal && !journal.reversedBy) chain.live = eventKey;
    if (journal && journal.reversedBy?.event.origin !== "OFFICER") chain.applied = eventKey;
    return journal;
  });
  return { ...chain, next };
}

/**
 * The R05 key a door's refund debt lives under now: its chain's live tip (`memberMoneyChainKey`), or null when no
 * live R05 is posted for it. `next` is the key a fresh R05 for that door posts under.
 */
export async function refundObligationChain(tx: Db, scope: RefundObligationScope, id: string): Promise<{ live: MemberMoneyEventKey | null; next: MemberMoneyEventKey }> {
  const tip = await memberMoneyChainTip(tx, memberMoneyEventKeys.refundObligation(scope, id));
  return (await eventPosted(tx, tip)) ? { live: tip, next: tip } : { live: null, next: tip };
}

/** A family's obligations, root first; the tip is the one no successor superseded. */
export function refundFamily(state: { obligations: readonly ApplicationObligation[] }, rootKey: string): { members: ApplicationObligation[]; tip: ApplicationObligation | null } {
  const members = state.obligations.filter((o) => o.kind === "REFUND" && refundFamilyKey(o.key) === rootKey);
  return { members, tip: members.find((o) => !members.some((c) => memberMoneyApplicationKeys.succeeds(c.key, o.key))) ?? null };
}

/** What a family still owes: its root face less what is paid and what open reservations hold (C3's room). */
export function refundFamilyOpenCents(state: ApplicationState, rootKey: string): number {
  const root = state.obligations.find((o) => o.key === rootKey && o.kind === "REFUND");
  const family = memberMoneyApplicationTotals(state).families.get(rootKey);
  return root ? root.faceCents - (family?.paid ?? 0) - (family?.reserved ?? 0) : 0;
}

/**
 * D4 for a refund family (#4516): its live tip for the booking's current owner. When a member merge moved the
 * owner, the tip's remaining refund-payable balance moves to a successor on the owner, posted here, under the
 * Payment row every refund writer holds, so what it carries forward cannot miss a refund committing beside it
 * (merge holds no Payment row; M4b posts CHARGE successors the same way). The pair carries no application and
 * leaves the root face alone, so C3 and C4 still count the whole family. A tip with nothing left stays where it is.
 */
export async function refundFamilyTip(tx: Db, context: MemberMoneyPostingContext, booking: RefundBooking, rootKey: string,
  owner: MemberMoneyDebtor): Promise<ApplicationObligation | null> {
  const { tip } = refundFamily(await readMemberMoneyApplicationState(tx, booking.bookingId), rootKey);
  if (!tip || ownedBy(tip, owner)) return tip;
  const remaining = (await familyRefundPayable(tx, [tip])).get(tip.id)!;
  if (remaining <= 0) return tip;
  const from = lineDebtor(tip);
  const eventKey = memberMoneyEventKeys.successor(tip.key, debtorId(from), debtorId(owner));
  const successor = memberMoneyApplicationKeys.successor(tip.key, owner.kind, debtorId(owner));
  if (!(await eventPosted(tx, eventKey))) {
    const leg = { type: "amount" as const, account: "REFUND_PAYABLE" as const, amountCents: remaining, booking, evidence: { predecessor: tip.key } };
    await postMemberMoneyEvent(tx, context, { kind: "TRANSFER", eventKey, origin: "APP",
      source: { kind: "BOOKING", id: booking.bookingId, version: eventKey }, reason: "Member merge refund successor",
      obligations: [{ key: successor, kind: "REFUND", debtor: owner, faceCents: remaining, evidence: { predecessor: tip.key } }],
      legs: [{ ...leg, side: "DEBIT", debtor: from, obligationKey: tip.key }, { ...leg, side: "CREDIT", debtor: owner, obligationKey: successor }] });
  }
  return refundFamily(await readMemberMoneyApplicationState(tx, booking.bookingId), rootKey).tip;
}

/**
 * Each family member's net refund-payable (credits less debits), by obligation id: the one line read every refund-family
 * writer and the census share (`refundFamilyTip`, `closeWithdrawnRefundFamily`, `readUnbalancedRefundFamilies`, #5438).
 */
export async function familyRefundPayable(tx: Pick<Db, "memberMoneyLine">, members: readonly Pick<ApplicationObligation, "id">[]): Promise<Map<string, number>> {
  const lines = await tx.memberMoneyLine.findMany({ where: { obligationId: { in: members.map((o) => o.id) }, account: "REFUND_PAYABLE" },
    select: { obligationId: true, side: true, amountCents: true } });
  return new Map(members.map((o) => [o.id, refundPayableOpenCents(lines.filter((l) => l.obligationId === o.id))]));
}

/** One close a withdrawn family posted (#5438): each leg's debt, its member (an id, never a name) and the cents. */
export interface RefundFamilyClose {
  rootKey: string;
  eventKey: string;
  legs: { obligationKey: string; memberId: string | null; side: "DEBIT" | "CREDIT"; cents: number }[];
}

/**
 * WHAT A WITHDRAWN FAMILY'S CLOSE POSTS (#5438): the one rule, pure, that the close (`closeWithdrawnRefundFamily`)
 * posts and the census (`REFUND_PAYABLE_UNBALANCED`'s `repairable`) reports, so the two cannot disagree. From the
 * family's members and each one's net refund-payable (`familyRefundPayable`):
 *
 * - `nothing`: no root, or no member but the root owing anything (no successor, or closed already: a replay).
 * - `refused`: a successor owes less than nothing, or the family does not sum to 0, so no close can bring every
 *   member to 0. Nothing posts; the close's caller rolls back.
 * - `close`: Dr RP on every non-root member owing above 0 (shortest key first, then by key), Cr RP on the root for
 *   their total. Afterwards every member nets 0.
 */
export type RefundFamilyClosePlan =
  | { kind: "nothing" }
  | { kind: "refused"; problem: string }
  | { kind: "close"; legs: { obligation: ApplicationObligation; side: "DEBIT" | "CREDIT"; cents: number }[] };

export function planRefundFamilyClose(rootKey: string, members: readonly ApplicationObligation[], nets: ReadonlyMap<string, number>): RefundFamilyClosePlan {
  const net = (o: ApplicationObligation) => nets.get(o.id) ?? 0;
  const root = members.find((o) => o.key === rootKey);
  const carried = members.filter((o) => o !== root && net(o) !== 0).sort((a, b) => a.key.length - b.key.length || compareOrdinal(a.key, b.key));
  if (!root || carried.length === 0) return { kind: "nothing" };
  const owingLess = carried.filter((o) => net(o) < 0);
  if (owingLess.length > 0) {
    return { kind: "refused", problem: `refund family ${rootKey} has ${owingLess.map((o) => `${o.key} at ${net(o)}`).join(", ")} below 0, so it cannot close on the survivor` };
  }
  const total = members.reduce((n, o) => n + net(o), 0);
  if (total !== 0) {
    return { kind: "refused", problem: `refund family ${rootKey} nets ${total} across its members, so no close brings every member to 0` };
  }
  const cents = carried.reduce((n, o) => n + net(o), 0);
  return { kind: "close", legs: [...carried.map((o) => ({ obligation: o, side: "DEBIT" as const, cents: net(o) })), { obligation: root, side: "CREDIT" as const, cents }] };
}

/**
 * #5438 (owner decision, 27 Nov 2026, comment 7201132011): after a merge, everything belongs to the survivor. A family
 * withdrawn whole (its root R05 reversed exactly, `reversal`) after D4 posted a successor leaves the root owing minus
 * what was carried on, and the successors owing it between them: usually all on the latest one, but a refund answered
 * on a middle member and later failed (R13) leaves part of it there. This posts `planRefundFamilyClose`'s close in one
 * TRANSFER under `refundSuccessorClose`, so every member of the family nets 0 and the merged-away members carry
 * nothing. Refund-payable only: no receivable moves and nobody is paid or charged.
 *
 * `nothing` posts nothing and returns null; `refused` throws, rolling the caller back; and anything but 0 on every
 * member afterwards throws too. `by` is the caller's: a withdrawal door's close is the app's, the owner's repair is
 * the officer's with its own reason. The caller holds `lock(1)` (asserted), then the booking row, then the Payment
 * row, and reads nothing before them: the withdrawal doors (`reverseRefundObligation`) and the repair
 * (`repairBookingRefundFamilies`).
 */
export async function closeWithdrawnRefundFamily(tx: Db, context: MemberMoneyPostingContext, booking: RefundBooking, rootKey: string,
  reversal: MemberMoneyEventKey, by: { origin: "APP" | "OFFICER"; reason: string }): Promise<RefundFamilyClose | null> {
  const { members, tip } = refundFamily(await readMemberMoneyApplicationState(tx, booking.bookingId), rootKey);
  const plan = planRefundFamilyClose(rootKey, members, await familyRefundPayable(tx, members));
  if (plan.kind === "nothing" || !tip) return null;
  // INV-LOCK-001: closing a withdrawn debt changes settlement money the cancel, capture and refund writers read under
  // `lock(1)`; every caller already holds it, so its absence is a caller bug, refused before anything posts.
  await assertGlobalLockHeld(tx, "Closing a withdrawn refund family on the survivor (#5438)");
  if (plan.kind === "refused") throw new MemberMoneyPlanError([plan.problem]);
  // No separate "already posted" read: a family closed nets 0 on every successor and plans `nothing` above, and an
  // identical replay of the key is the store's own (`writeMemberMoneyBatch`), so a second close can never post.
  const eventKey = memberMoneyEventKeys.refundSuccessorClose(reversal, tip.key);
  const leg = { type: "amount" as const, account: "REFUND_PAYABLE" as const, booking, evidence: { closesFamily: rootKey, reversal } };
  await postMemberMoneyEvent(tx, context, { kind: "TRANSFER", eventKey, origin: by.origin,
    source: { kind: "BOOKING", id: booking.bookingId, version: eventKey }, reason: by.reason,
    legs: plan.legs.map((l) => ({ ...leg, amountCents: l.cents, side: l.side, debtor: lineDebtor(l.obligation), obligationKey: l.obligation.key })) });
  const left = [...(await familyRefundPayable(tx, members))].filter(([, net]) => net !== 0);
  if (left.length > 0) {
    throw new MemberMoneyPlanError([`refund family ${rootKey} withdrawn whole still nets ${left.map(([id, net]) => `${net} on ${id}`).join(", ")}`]);
  }
  return { rootKey, eventKey, legs: plan.legs.map((l) => ({ obligationKey: l.obligation.key, memberId: l.obligation.memberId, side: l.side, cents: l.cents })) };
}

/** What refund-payable lines leave owed: their credits less their debits. The one reading of a debt's balance from its lines. */
export function refundPayableOpenCents(lines: Iterable<{ side: MemberMoneySide; amountCents: number }>): number {
  let open = 0;
  for (const line of lines) open += line.side === "CREDIT" ? line.amountCents : -line.amountCents;
  return open;
}

/**
 * One receipt event's live receivable credit on this booking, with the source it was posted for; null when the event is
 * missing or reversed, or credits another booking (a group receipt has one credit a joiner, #4518).
 */
export async function receiptCreditLine(tx: Db, eventKey: string, bookingId: string) {
  const event = await tx.memberMoneyEvent.findUnique({ where: { eventKey },
    select: { journal: { select: { reversedBy: { select: { id: true } }, lines: { where: { account: "MEMBER_RECEIVABLE", side: "CREDIT", bookingId },
      select: { id: true, amountCents: true, debtorKind: true, memberId: true, organisationId: true, source: { select: { sourceKind: true, sourceId: true } } } } } } } });
  if (!event?.journal || event.journal.reversedBy) return null;
  return event.journal.lines[0] ?? null;
}

/**
 * A card capture's live receipt credit on this booking: its own R06, else the booking's line of the group receipt its
 * organiser's payment posted (R15, #4518): that very payment's receipt, never another of the settlement's (ALP-1367).
 * Null when the capture has no live receipt here in the journal.
 */
export async function cardReceiptLine(tx: Db, paymentIntentId: string, bookingId: string) {
  const own = await receiptCreditLine(tx, memberMoneyEventKeys.capture(paymentIntentId), bookingId);
  if (own) return own;
  const groupReceipt = (await readStripeGroupReceiptKeys(tx, [paymentIntentId])).get(paymentIntentId);
  return groupReceipt ? receiptCreditLine(tx, groupReceipt, bookingId) : null;
}

/**
 * A joiner's part of the receipt its group's settlement posted (R15), as a receipt a hand-back or a close is funded
 * from: a joiner's payment has no `PaymentTransaction` of its own, so the settlement names it. Empty when the
 * settlement has no receipt in the journal: one settled before M6a, or none. A settlement paid more than once has a receipt
 * each time, and a joiner is on the one that paid for them (ALP-1367).
 */
export async function groupReceiptFunding(tx: Db, settlementId: string | null | undefined, bookingId: string) {
  if (!settlementId) return [];
  for (const { eventKey } of await readSettlementGroupReceipts(tx, settlementId)) {
    const line = await receiptCreditLine(tx, eventKey, bookingId);
    if (line) return [{ transactionId: settlementId, line }];
  }
  return [];
}

/**
 * A RESERVATION'S ATTEMPT KEY (#4516 review F4). A Stripe key's first reservation is that key, verbatim. One made
 * after every earlier reservation of the key was released without a refund answering it (an appeal re-approved
 * after `release_claim` before ALP-921, a re-send of a refused or superseded key) is the key's next generation, `<key>#<n>`: the
 * journal claims the debt again while Stripe is sent the key exactly as before. Within Stripe's 24-hour idempotency
 * window a refund made under that key is replayed, never repeated; beyond it, the recovery preflight adopts the
 * key's `refundSliceKey` evidence before any replay (`INV-PAY-147`). A replayed refusal answers nothing new (the
 * refusal is not first recorded again), so its generation stays open until the same sender's next key supersedes it
 * (the runner's re-plan to `refused<n>`, SUPERSEDED_KEY), or else the census lists it stranded for the OPERATOR
 * release. `#` is never in a Stripe key.
 */
const GENERATION_MARK = "#";
export function reservationGenerationKey(stripeKey: string, generation: number): string {
  if (stripeKey.length === 0 || stripeKey.includes(GENERATION_MARK) || !Number.isSafeInteger(generation) || generation < 1) {
    throw new MemberMoneyPlanError([`a reservation's Stripe key must be non-empty with no '${GENERATION_MARK}', and its generation a positive integer`]);
  }
  return generation === 1 ? stripeKey : `${stripeKey}${GENERATION_MARK}${generation}`;
}
/** The Stripe key a reservation was made for, whatever its generation. */
export function stripeKeyOfReservation(attemptKey: string): string {
  const mark = attemptKey.indexOf(GENERATION_MARK);
  return mark < 0 ? attemptKey : attemptKey.slice(0, mark);
}
/** Every generation of one Stripe key's reservations, as a where clause. */
export function reservationGenerationsWhere(stripeKey: string) {
  // `exactPrefix` (INV-SSOT-006): a Stripe key carries `_`, which LIKE would read as any character.
  return { OR: [{ attemptKey: stripeKey }, { attemptKey: exactPrefix(`${stripeKey}${GENERATION_MARK}`) }] };
}

/** ALP-1054 review (`INV-SSOT`): an open reservation, one no release answers yet. Every query for only the open ones asks it. */
export const OPEN_RESERVATION_WHERE = { release: { is: null } } as const satisfies Prisma.MemberMoneyRefundReservationWhereInput;

/** A refusal for a broken cap; any other plan error is a fault, rethrown as it is. */
export function asReservationRefusal(error: unknown): unknown {
  if (error instanceof MemberMoneyPlanError && !(error instanceof MemberMoneyReservationRefused) && error.problems.some(isMemberMoneyCapProblem)) {
    return new MemberMoneyReservationRefused(error.problems);
  }
  return error;
}

const live = (state: ApplicationState, id: string) => !state.applications.some((a) => a.reversesApplicationId === id);

/**
 * Take back exactly `shortfallCents` of what the receipt line collected, so it can fund a refund (design section
 * 4, "Un-apply"): only that receipt, the one the legacy plan names, never another. Each live collection on it is
 * reversed whole, in id order (a stable order, never one by amount or time), and what was taken beyond the shortfall is collected again on the same obligation.
 * Its own event (`refundUncollect`), so it outlives any release of the funding it made room for.
 */
async function uncollect(tx: Db, context: MemberMoneyPostingContext, state: ApplicationState, input: {
  receiptLineId: string; shortfallCents: number; fundingKey: MemberMoneyEventKey; source: MemberMoneySource;
}): Promise<void> {
  const eventKey = memberMoneyEventKeys.refundUncollect(input.fundingKey);
  if (await eventPosted(tx, eventKey)) return;
  const charges = new Set(state.obligations.filter((o) => o.kind === "CHARGE").map((o) => o.id));
  const collections = state.applications
    .filter((a) => a.sourceLineId === input.receiptLineId && a.reversesApplicationId === null && charges.has(a.obligationId) && live(state, a.id))
    .sort((a, b) => compareOrdinal(a.id, b.id));
  const applications: MemberMoneyApplicationPlan[] = [];
  let taken = 0;
  let lastObligation: ApplicationObligation | undefined;
  for (const application of collections) {
    if (taken >= input.shortfallCents) break;
    lastObligation = state.obligations.find((o) => o.id === application.obligationId)!;
    applications.push({ key: memberMoneyApplicationKeys.application(eventKey, application.id, lastObligation.key), source: { lineId: input.receiptLineId },
      obligationKey: lastObligation.key, amountCents: application.amountCents, reversesApplicationId: application.id });
    taken += application.amountCents;
  }
  if (taken < input.shortfallCents) {
    throw new MemberMoneyReservationRefused([capProblem(MEMBER_MONEY_CAP_PROBLEMS.C1, `receipt line ${input.receiptLineId} cannot hold the refund it would fund`)]);
  }
  if (taken > input.shortfallCents) {
    applications.push({ key: memberMoneyApplicationKeys.application(eventKey, input.receiptLineId, lastObligation!.key), source: { lineId: input.receiptLineId },
      obligationKey: lastObligation!.key, amountCents: taken - input.shortfallCents });
  }
  await writeMemberMoneyBatch(tx, buildMemberMoneyBatch(context, { kind: "ZERO", eventKey, origin: "APP",
    source: { ...input.source, version: eventKey }, reason: "Take back a receipt's collection for the refund it funds", applications }));
}

/**
 * Fund a refund family's tip from one receipt line, under the key the caller names (`refundFunding` of the
 * reservation's attempt key, or a close's own). The receipt's room comes first; any shortfall is taken back from
 * that receipt's own collection (`uncollect`). `trim`: fund only what the receipt can hold (a close's cash is never
 * refused, design section 4); otherwise a receipt that cannot hold it is a `MemberMoneyReservationRefused`.
 * Returns the funding journal and what it funded; a replay returns the batch already posted.
 */
export async function fundRefundFromReceipt(tx: Db, context: MemberMoneyPostingContext, input: {
  bookingId: string; receiptLineId: string; obligationKey: string; amountCents: number; fundingKey: MemberMoneyEventKey;
  source: MemberMoneySource; trim?: boolean; reason: string;
}): Promise<{ journalId: string; fundedCents: number } | null> {
  const prior = await tx.memberMoneyEvent.findUnique({ where: { eventKey: input.fundingKey }, select: { journal: { select: { id: true, applications: { select: { amountCents: true } } } } } });
  if (prior?.journal) return { journalId: prior.journal.id, fundedCents: prior.journal.applications.reduce((n, a) => n + a.amountCents, 0) };
  const state = await readMemberMoneyApplicationState(tx, input.bookingId);
  const receipt = state.sources.find((s) => s.id === input.receiptLineId);
  if (!receipt) throw new MemberMoneyPlanError([`receipt line ${input.receiptLineId} is not on booking ${input.bookingId}`]);
  const applied = memberMoneyApplicationTotals(state).sources.get(receipt.id) ?? 0;
  const room = Math.max(0, receipt.amountCents - applied);
  const charges = new Set(state.obligations.filter((o) => o.kind === "CHARGE").map((o) => o.id));
  const collected = state.applications.filter((a) => a.sourceLineId === receipt.id && a.reversesApplicationId === null && charges.has(a.obligationId) && live(state, a.id))
    .reduce((n, a) => n + a.amountCents, 0);
  const fundedCents = input.trim ? Math.min(input.amountCents, room + collected) : input.amountCents;
  if (fundedCents <= 0) return null;
  try {
    if (fundedCents > room) await uncollect(tx, context, state, { receiptLineId: receipt.id, shortfallCents: fundedCents - room, fundingKey: input.fundingKey, source: input.source });
    const posted = await writeMemberMoneyBatch(tx, buildMemberMoneyBatch(context, { kind: "ZERO", eventKey: input.fundingKey, origin: "APP",
      source: { ...input.source, version: input.fundingKey }, reason: input.reason,
      applications: [{ key: memberMoneyApplicationKeys.application(input.fundingKey, receipt.id, input.obligationKey), source: { lineId: receipt.id },
        obligationKey: input.obligationKey, amountCents: fundedCents }] }));
    return { journalId: posted.journalId, fundedCents };
  } catch (error) {
    throw asReservationRefusal(error);
  }
}

/** Write a batch whose collect is sized against a live charge the same batch changes (a close-out's retained charge). */
export async function writeWithLiveCharge(tx: Db, context: MemberMoneyPostingContext, plan: Parameters<typeof buildMemberMoneyBatch>[1], check: ApplicationCheck) {
  return writeMemberMoneyBatch(tx, buildMemberMoneyBatch(context, plan), undefined, check);
}
