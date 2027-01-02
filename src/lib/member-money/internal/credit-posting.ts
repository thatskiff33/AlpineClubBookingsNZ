import type { MemberMoneyOrigin, OwnMoneyReceiptAccount, Prisma } from "@prisma/client";
import logger from "../../logger";
import { lockMemberCreditLedgers } from "../../member-credit-ledger-lock";
import { compareOrdinal } from "@/lib/ordinal-order";
import { CREDIT_NOTE_MIRROR_RESTORE_DESCRIPTION, convergePairKey } from "../../xero-credit-note-write-down";
import { OWN_MONEY_CREDIT_WITHDRAWN_DESCRIPTION } from "../../admin-credit-grant-account";
import { exactPrefix } from "@/lib/prisma-exact-prefix";
import { restoredBookingIdOf } from "../../member-credit-booking-rows";
import { CREDIT_LOT_USE_ORDER } from "../../xero-applied-credit-plan";
import { creditLotAsOfWhere, creditLotWhere, findFundingLotsForNote, fundingLotWhere } from "../../xero-applied-credit-slice-lookup";
import { memberMoneyApplicationTotals } from "./application-state";
import { lockMemberMoneyPaymentRows, readMemberMoneyApplicationState } from "./application-read";
import { readBookingLiveChargeCents, readHistoryCapCents } from "./booking-journal-read";
import { postedCreditCents, restoreLinkProblems, signedCredit } from "./credit-caps";
import { creditRowClass, type CreditRowClass, type CensusRow } from "./credit-row-class";
import type { CreditGrantFunding, CreditLotSlice, CreditOfficerApproval, CreditSystemApproval } from "./credit-plan";
import { approvalProblems, planCreditApplication, planCreditGiveBack, planCreditGrant, planCreditRestore } from "./credit-plan";
import {
  applicationCollectionSkip, chargeDebtorSkip, grantReversalSkip, releasesForGiveBack, slicesFromLots, slicesFromReserved, unknownSplitSkip,
  type ChargeFact, type CreditSkipReason, type GrantJournalFact, type LotFact, type OpenApplication,
} from "./credit-skip-rules";
import { isBookingJournalInactive, type BookingJournalContext } from "./journal-activity";
import { CREDIT_EVENT_KEY_PREFIX, memberMoneyApplicationKeys, memberMoneyEventKeys } from "./keys";
import { blank, MemberMoneyPlanError, type MemberMoneyPostingContext } from "./plan";
import { postMemberMoneyEvent, reverseMemberMoneyJournal } from "./post";

/**
 * THE APP'S CREDIT DOORS (#4517, Ledger M5b and M5c). With `credit-write-downs.ts` (M5c's write-downs, their
 * undoing and the merge transfer), the only production caller of the credit plans (`credit-plan.ts`).
 * Each door posts only when the engine can take the whole credit row. A skip
 * returns before `postMemberMoneyEvent`, so `credit:<id>` and `credit-restore:<id>` stay unused for
 * the later back-post (M9). M5b's four doors never catch a cap refusal: it rolls the caller's credit
 * write back. M5c's doors (an officer's deduction and its cancellation, an outside spend and its undo,
 * an own-money withdrawal, the merge transfer) check what the store would refuse first and return a
 * skip reason instead, so the legacy write they follow always commits.
 *
 * Lots and applied rows are read here, in `CREDIT_LOT_USE_ORDER` (`INV-MONEY-054`); the builders do not order.
 * Whether a row is skipped, and the slices or releases it posts, is decided from those reads by the pure
 * rules in `credit-skip-rules.ts`. A restore links each negative `BOOKING_APPLIED` row and no give-back
 * (`INV-MONEY-055`). The live-charge and restore-link skips ask the store's own rules
 * (`collectExceedsLiveCharge`, `restoreLinkProblems`), so a skip cannot drift from what the store would refuse.
 * After a member merge the journal still names the merged-away member, so a door that would spend, release or
 * collect against that member's lines skips.
 */

/**
 * A reversal a credit row records (#4517, M5c): its source is that row, versioned by the row whose batch it
 * reverses, so a row is journaled by a reversal and never by its own `credit:<id>` event. A cancelled
 * deduction's restore row and an own-money withdrawal row are such rows. The census and the lot walk find them
 * by this prefix.
 */
const WRITE_DOWN_REVERSAL_VERSION_PREFIX = "reverses:";
export const writeDownReversalSource = (rowId: string, reversedRowId: string) =>
  ({ kind: "CREDIT" as const, id: rowId, version: `${WRITE_DOWN_REVERSAL_VERSION_PREFIX}${reversedRowId}` });

/** Every source link such a reversal wrote: the one test of "journaled by a reversal". */
export const writeDownReversalLinkWhere = {
  sourceKind: "CREDIT", sourceVersion: exactPrefix(WRITE_DOWN_REVERSAL_VERSION_PREFIX),
} satisfies Prisma.MemberMoneySourceLinkWhereInput;

/** The credit rows, of these, that a posted reversal names as its source. */
export async function rowsJournaledByReversal(db: Db, rowIds: readonly string[]): Promise<Set<string>> {
  if (rowIds.length === 0) return new Set();
  const links = await db.memberMoneySourceLink.findMany({
    where: { ...writeDownReversalLinkWhere, sourceId: { in: [...rowIds] } },
    select: { sourceId: true },
  });
  return new Set(links.map((link) => link.sourceId));
}

export interface UnjournaledCreditFinding {
  creditId: string;
  memberId: string;
  /** The row's own signed cents: what the journal still lacks for this member. */
  amountCents: number;
  /** When the row was written: one newer than M5's release is a skip or a missed posting, not old credit. */
  createdAt: Date;
  class: CreditRowClass;
  reason: CreditSkipReason;
}

type Db = Prisma.TransactionClient;

/** The posting context, or null while the journal is inactive (a door then posts nothing). */
export const activePosting = (context: BookingJournalContext): MemberMoneyPostingContext | null =>
  isBookingJournalInactive(context) ? null : context;

/** Log and return a skip: the row stays unjournaled for the later back-post. */
export function skipped(reason: CreditSkipReason, memberCreditId: string): CreditSkipReason {
  logger.info({ memberCreditId, reason }, "Member credit row left unjournaled for the later back-post (#4517)");
  return reason;
}

/**
 * #4521 (Ledger M9), history alone: an old credit row posted long after it was written, as the journal would have taken
 * it then. No live door passes one.
 */
export interface CreditHistory {
  /** When the row was written: a spend draws only on credit that existed then. */
  asOf: Date;
  /**
   * Positive rows with nothing to post, because their cents never left the credit they came from: what came back from a
   * booking that was never sold. Each reads as posted and spent, so it blocks no later spend.
   */
  carried: ReadonlySet<string>;
  /** Per lot, the cents an older row took from it that is left out: nobody else's to spend, or that row could never post. */
  held: ReadonlyMap<string, number>;
  /** Lots an older row may have drawn on, where nothing says how much: as good as unposted, so a row that reaches one stops. */
  unknown: ReadonlySet<string>;
}

/** One ordered read of credit rows. The lot-use census allows this function and no other here. */
export async function creditRowsInUseOrder<S extends Prisma.MemberCreditSelect>(
  db: Db,
  where: Prisma.MemberCreditWhereInput,
  select: S,
): Promise<Prisma.MemberCreditGetPayload<{ select: S }>[]> {
  return db.memberCredit.findMany({ where, orderBy: [...CREDIT_LOT_USE_ORDER], select });
}

async function chargeObligationFact(db: Db, bookingId: string): Promise<ChargeFact | null> {
  const obligationKey = memberMoneyEventKeys.bookingCharge(bookingId);
  const obligation = await db.memberMoneyObligation.findUnique({ where: { obligationKey }, select: { debtorKind: true, memberId: true } });
  if (!obligation) return null;
  const successor = await db.memberMoneyObligation.findFirst({
    where: { obligationKey: exactPrefix(memberMoneyApplicationKeys.successorPrefix(obligationKey)) },
    select: { id: true },
  });
  return { ...obligation, superseded: successor !== null };
}

async function bookingPlace(db: Db, bookingId: string): Promise<{ bookingId: string; lodgeId: string }> {
  const booking = await db.booking.findUnique({ where: { id: bookingId }, select: { lodgeId: true } });
  if (!booking) throw new MemberMoneyPlanError([`booking ${bookingId} does not exist`]);
  return { bookingId, lodgeId: booking.lodgeId };
}

/**
 * Grant lots only. A positive `BOOKING_APPLIED` row gives credit back onto the
 * lot the application spent (`planCreditGiveBack`), so the row itself never
 * receives a `MEMBER_CREDIT` line. Treating it as a lot makes it look unposted
 * and blocks every newer lot (`INV-MONEY-054`).
 */
function journalLotWhere(memberId: Prisma.MemberCreditWhereInput["memberId"], history?: CreditHistory): Prisma.MemberCreditWhereInput {
  return { ...(history ? creditLotAsOfWhere(memberId, history.asOf) : creditLotWhere(memberId)), type: { not: "BOOKING_APPLIED" } };
}

/**
 * The member's spendable lots, oldest first, each with what the journal still holds. A lot row whose
 * credit the journal holds on the lots it restored (a cancelled deduction's restore row, posted as the
 * reversal of the deduction) is carried, not missing: it reads as posted and spent, so it never blocks
 * a newer lot.
 */
export async function lotFacts(db: Db, memberId: string, where: Prisma.MemberCreditWhereInput = {}, history?: CreditHistory): Promise<LotFact[]> {
  const lots = await creditRowsInUseOrder(db, { ...journalLotWhere(memberId, history), ...where }, { id: true });
  if (lots.length === 0) return [];
  const carried = await rowsJournaledByReversal(db, lots.map((lot) => lot.id));
  const balances = await creditLotBalances(db, { creditLotId: { in: lots.map((lot) => lot.id) } });
  return lots.map((lot) => {
    const byMember = balances.get(lot.id);
    const elsewhere = [...(byMember ?? [])].reduce((sum, [lineMemberId, cents]) => (lineMemberId === memberId ? sum : sum + cents), 0);
    const posted = (byMember !== undefined && !elsewhere) || carried.has(lot.id) || history?.carried.has(lot.id) === true;
    return { id: lot.id, posted: posted && !history?.unknown.has(lot.id),
      remaining: (byMember?.get(memberId) ?? 0) - (history?.held.get(lot.id) ?? 0) };
  });
}

/**
 * What the journal holds on each lot the lines match, per member the lines name: credits less debits. A lot with
 * any line is present, even at zero. The one grouping of `MEMBER_CREDIT` lines by lot, for `lotFacts` and the
 * member merge's credit transfer (`INV-SSOT`).
 */
export async function creditLotBalances(db: Db, where: Prisma.MemberMoneyLineWhereInput): Promise<Map<string, Map<string | null, number>>> {
  const lines = await db.memberMoneyLine.groupBy({
    by: ["creditLotId", "memberId", "side"],
    where: { creditLotId: { not: null }, ...where, account: "MEMBER_CREDIT" },
    _sum: { amountCents: true },
  });
  const balances = new Map<string, Map<string | null, number>>();
  for (const line of lines) {
    if (!line.creditLotId) continue;
    const byMember = balances.get(line.creditLotId) ?? new Map<string | null, number>();
    byMember.set(line.memberId, (byMember.get(line.memberId) ?? 0) + signedCredit({ side: line.side, amountCents: line._sum.amountCents ?? 0 }));
    balances.set(line.creditLotId, byMember);
  }
  return balances;
}

export function deductionLotWhere(noteId: string | null, cashCreditId: string | null): Prisma.MemberCreditWhereInput {
  if (noteId) return { xeroCreditNoteId: noteId };
  if (cashCreditId) return { xeroCashCreditId: cashCreditId };
  return { xeroCreditNoteId: null, xeroCashCreditId: null };
}

/** The application id a partial give-back's keep continues, from the keep's own key. */
export function keptApplicationId(applicationKey: string): string | null {
  const source = applicationKey.split("|")[1];
  return source?.endsWith(":keep") ? source.slice(0, -":keep".length) : null;
}

/**
 * Open journaled applications of this booking's `BOOKING_APPLIED` rows, oldest first.
 * A keep takes the place of the application it continues, so a second give-back releases
 * that remainder before a newer application.
 */
async function openApplications(db: Db, memberId: string, bookingId: string): Promise<OpenApplication[]> {
  const rows = await creditRowsInUseOrder(db, {
    memberId, appliedToBookingId: bookingId, type: "BOOKING_APPLIED",
  }, { id: true });
  if (rows.length === 0) return [];
  const rowIndex = new Map(rows.map((row, index) => [row.id, index]));
  const obligationKey = memberMoneyEventKeys.bookingCharge(bookingId);
  const events = await db.memberMoneyEvent.findMany({
    where: { eventKey: { in: rows.map((row) => memberMoneyEventKeys.credit(row.id)) } },
    select: { eventKey: true, journal: { select: { applications: { select: {
      id: true, applicationKey: true, amountCents: true, reversesApplicationId: true,
      reversedBy: { select: { id: true } },
      sourceLine: { select: { id: true, creditLotId: true, memberId: true } },
      obligation: { select: { obligationKey: true } },
    } } } } },
  });
  const rowOfApplication = new Map<string, string>();
  const open: OpenApplication[] = [];
  for (const event of events) {
    if (!event.eventKey.startsWith(CREDIT_EVENT_KEY_PREFIX)) continue;
    const rowId = event.eventKey.slice(CREDIT_EVENT_KEY_PREFIX.length);
    for (const application of event.journal?.applications ?? []) {
      rowOfApplication.set(application.id, rowId);
      if (application.reversesApplicationId !== null || application.reversedBy || application.obligation.obligationKey !== obligationKey) continue;
      if (!application.sourceLine.creditLotId) continue;
      open.push({
        id: application.id, applicationKey: application.applicationKey, amountCents: application.amountCents,
        sourceLineId: application.sourceLine.id, creditLotId: application.sourceLine.creditLotId, obligationKey,
        memberId: application.sourceLine.memberId, rowId,
      });
    }
  }
  const rank = (application: OpenApplication) => {
    const kept = keptApplicationId(application.applicationKey);
    const rowId = kept ? rowOfApplication.get(kept) ?? application.rowId : application.rowId;
    return rowIndex.get(rowId) ?? rows.length;
  };
  return open.sort((a, b) => rank(a) - rank(b) || compareOrdinal(a.id, b.id));
}

type RestoreLinks = { ids: string[] } | { skip: "unrestorable link" };

/**
 * Link every negative applying row, or none. The store's own rule decides (`restoreLinkProblems`):
 * a give-back, an unposted row, another member's line or a row already restored skips the restore.
 */
async function restoreLinks(db: Db, memberId: string, bookingId: string): Promise<RestoreLinks> {
  const rows = await creditRowsInUseOrder(db, {
    memberId, appliedToBookingId: bookingId, type: "BOOKING_APPLIED", amountCents: { lt: 0 },
  }, { id: true });
  if (rows.length === 0) return { skip: "unrestorable link" };
  const ids = rows.map((row) => row.id);
  return (await restoreLinkProblems(db, memberId, bookingId, ids)).length > 0 ? { skip: "unrestorable link" } : { ids };
}

/** One census walk shares these reads. A door call passes an empty cache. */
interface ReadCache {
  lots: Map<string, Promise<LotFact[]>>;
  giveBack: Map<string, Promise<boolean>>;
  charge: Map<string, Promise<ChargeFact | null>>;
  collected: Map<string, Promise<number>>;
  live: Map<string, Promise<number>>;
  open: Map<string, Promise<OpenApplication[]>>;
  links: Map<string, Promise<RestoreLinks>>;
}

function emptyReadCache(): ReadCache {
  return { lots: new Map(), giveBack: new Map(), charge: new Map(), collected: new Map(), live: new Map(), open: new Map(), links: new Map() };
}

function cachedCreditRead<K, V>(map: Map<K, Promise<V>>, key: K, read: () => Promise<V>): Promise<V> {
  let pending = map.get(key);
  if (!pending) {
    pending = read();
    map.set(key, pending);
  }
  return pending;
}

/** A positive applied row whose journal event was never written: the member's net is already lower. */
async function bookingHasUnjournaledGiveBack(db: Db, bookingId: string, history?: CreditHistory): Promise<boolean> {
  const rows = await db.memberCredit.findMany({
    // An old spend looks only at what came back before it: a later give-back is still to post, in its own turn.
    where: { appliedToBookingId: bookingId, type: "BOOKING_APPLIED", amountCents: { gt: 0 }, ...(history ? { createdAt: { lt: history.asOf } } : {}) },
    select: { id: true },
  });
  if (rows.length === 0) return false;
  const events = await db.memberMoneyEvent.findMany({
    where: { eventKey: { in: rows.map((row) => memberMoneyEventKeys.credit(row.id)) } },
    select: { eventKey: true },
  });
  return events.length < rows.length;
}

async function collectedOnBooking(db: Db, bookingId: string): Promise<number> {
  return memberMoneyApplicationTotals(await readMemberMoneyApplicationState(db, bookingId)).collected;
}

/** Lots, then the two checks that must skip instead of refusing the caller's transaction. */
async function drawApplication(db: Db, memberId: string, bookingId: string, cents: number, cache: ReadCache, mode: "post" | "census", history?: CreditHistory & { since: Date }): Promise<{ slices: CreditLotSlice[]; liveChargeCents: number } | { skip: CreditSkipReason }> {
  const debtorSkip = chargeDebtorSkip(await cachedCreditRead(cache.charge, bookingId, () => chargeObligationFact(db, bookingId)), memberId);
  if (debtorSkip) return { skip: debtorSkip };
  const drawn = slicesFromLots(await cachedCreditRead(cache.lots, memberId, () => lotFacts(db, memberId, {}, history)), cents);
  if ("skip" in drawn) return drawn;
  // The Payment row first, so the live charge and collections below are read under it (`INV-LOCK-002`). A booking
  // with no unique Payment row keeps its pre-M5c outcome: the checks below may still skip, and a post they allow
  // is refused by the store's own lock (`lockMemberMoneyPayment`), never here.
  if (mode === "post") await lockMemberMoneyPaymentRows(db, bookingId);
  const liveChargeCents = await cachedCreditRead(cache.live, bookingId, () => (history ? readHistoryCapCents(db, bookingId, history) : readBookingLiveChargeCents(db, bookingId)));
  const block = applicationCollectionSkip({
    unjournaledGiveBack: await cachedCreditRead(cache.giveBack, bookingId, () => bookingHasUnjournaledGiveBack(db, bookingId, history)),
    collectedCents: await cachedCreditRead(cache.collected, bookingId, () => collectedOnBooking(db, bookingId)),
    liveChargeCents,
    applicationCents: cents,
  });
  return block ? { skip: block } : { ...drawn, liveChargeCents };
}

export async function postMemberCreditGrant(
  db: Db,
  context: BookingJournalContext,
  input: {
    memberId: string;
    memberCreditId: string;
    cents: number;
    reason: string;
    actorMemberId?: string | null;
  } & (
    | { rule: "R09"; bookingId: string }
    // M5c: an officer's approved grant, funded by goodwill, the member's own money, or a converted Xero document.
    | { rule: "R11"; classification: "opening" | "officer" | "conversion"; approval: CreditOfficerApproval }
    | { rule: "R11"; classification: "own-money"; approval: CreditOfficerApproval; receiptAccount: OwnMoneyReceiptAccount }
    | { rule: "R11"; classification: "age-up"; approval: CreditSystemApproval }
  ),
): Promise<CreditSkipReason | null> {
  const posting = activePosting(context);
  if (!posting || input.cents <= 0) return null;
  if (input.rule === "R09") {
    if (!(await chargeObligationFact(db, input.bookingId))) return skipped("no charge obligation", input.memberCreditId);
    const booking = await bookingPlace(db, input.bookingId);
    await postMemberMoneyEvent(db, posting, planCreditGrant({
      memberId: input.memberId, memberCreditId: input.memberCreditId, cents: input.cents, origin: "APP",
      reason: input.reason, actorMemberId: input.actorMemberId, rule: "R09", booking,
      from: { account: "MEMBER_RECEIVABLE" },
    }));
    return null;
  }
  if (approvalProblems(input.approval)) return skipped("incomplete approval", input.memberCreditId);
  const funding: CreditGrantFunding = input.classification === "own-money" ? { kind: "OWN_MONEY", receiptAccount: input.receiptAccount }
    : input.classification === "conversion" ? { kind: "CONVERTED" } : { kind: "GOODWILL" };
  await postMemberMoneyEvent(db, posting, planCreditGrant({
    memberId: input.memberId, memberCreditId: input.memberCreditId, cents: input.cents,
    origin: input.classification === "age-up" ? "APP" : "OFFICER",
    reason: input.reason, actorMemberId: input.actorMemberId, rule: "R11",
    approval: input.approval, funding,
    evidence: { classification: input.classification },
  }));
  return null;
}

/** Where a door's event came from. APP unless a Xero repair (XERO) or an officer (OFFICER) wrote the row. */
export interface CreditOrigin { origin?: MemberMoneyOrigin }

export async function postMemberCreditApplication(
  db: Db,
  context: BookingJournalContext,
  input: { memberId: string; memberCreditId: string; cents: number; bookingId: string; reason: string; actorMemberId?: string | null; history?: CreditHistory } & CreditOrigin,
): Promise<CreditSkipReason | null> {
  const posting = activePosting(context);
  if (!posting || input.cents <= 0) return null;
  const drawn = await drawApplication(db, input.memberId, input.bookingId, input.cents, emptyReadCache(), "post",
    input.history && { ...input.history, since: posting.effectiveAt });
  if ("skip" in drawn) return skipped(drawn.skip, input.memberCreditId);
  const booking = await bookingPlace(db, input.bookingId);
  await postMemberMoneyEvent(db, posting, planCreditApplication({
    memberId: input.memberId, memberCreditId: input.memberCreditId, origin: input.origin ?? "APP", reason: input.reason,
    actorMemberId: input.actorMemberId, booking, obligationKey: memberMoneyEventKeys.bookingCharge(input.bookingId),
    slices: drawn.slices,
  }), { liveChargeCents: drawn.liveChargeCents });
  return null;
}

/**
 * `fromLotId` (M5c, the outside-spend converge) releases only applications that lot paid, so the write-down
 * that follows takes back exactly the credit this give-back returned to it.
 */
export async function postMemberCreditGiveBack(
  db: Db,
  context: BookingJournalContext,
  input: { memberId: string; memberCreditId: string; cents: number; bookingId: string; reason: string; actorMemberId?: string | null; fromLotId?: string } & CreditOrigin,
): Promise<CreditSkipReason | null> {
  const posting = activePosting(context);
  if (!posting || input.cents <= 0) return null;
  const drawn = releasesForGiveBack(await openApplications(db, input.memberId, input.bookingId), input.cents, input.memberId, input.fromLotId);
  if ("skip" in drawn) return skipped(drawn.skip, input.memberCreditId);
  const booking = await bookingPlace(db, input.bookingId);
  await postMemberMoneyEvent(db, posting, planCreditGiveBack({
    memberId: input.memberId, memberCreditId: input.memberCreditId, origin: input.origin ?? "APP", reason: input.reason,
    actorMemberId: input.actorMemberId, booking, releases: drawn.releases,
  }));
  return null;
}

export async function postMemberCreditRestore(
  db: Db,
  context: BookingJournalContext,
  input: { memberId: string; restoreRowId: string; cents: number; bookingId: string; reason: string; actorMemberId?: string | null },
): Promise<CreditSkipReason | null> {
  const posting = activePosting(context);
  if (!posting || input.cents <= 0) return null;
  const linked = await restoreLinks(db, input.memberId, input.bookingId);
  if ("skip" in linked) return skipped(linked.skip, input.restoreRowId);
  const booking = await bookingPlace(db, input.bookingId);
  await postMemberMoneyEvent(db, posting, planCreditRestore({
    memberId: input.memberId, restoreRowId: input.restoreRowId, cents: input.cents, origin: "APP",
    reason: input.reason, actorMemberId: input.actorMemberId, booking,
    restores: { bookingId: input.bookingId, appliedCreditIds: linked.ids },
    to: { account: "MEMBER_RECEIVABLE" },
  }));
  return null;
}

/**
 * Reverse one posted grant: an opening batch's reversal, or (M5c) an own-money withdrawal, whose negative row
 * `withdrawalRowId` the reversal is then recorded against. A grant the journal never recorded is left unused
 * (`unposted grant`). M5c: skipped, never refused, unless the journal still holds the whole lot for `memberId`,
 * the member whose key the caller holds: a merge left it on the merged-away member (`merged member`), or a
 * journal-only spend shrank it (`over remaining`).
 */
export async function postMemberCreditGrantReversal(
  db: Db,
  context: BookingJournalContext,
  input: { memberId: string; memberCreditId: string; reason: string; actorMemberId?: string | null; origin?: MemberMoneyOrigin; withdrawalRowId?: string; history?: CreditHistory },
): Promise<CreditSkipReason | null> {
  const posting = activePosting(context);
  if (!posting) return null;
  const rowId = input.withdrawalRowId ?? input.memberCreditId;
  const grant = await readGrantReversal(db, input.memberId, input.memberCreditId, input.history);
  if (grant.skip === "reversed") return null;
  if (grant.skip) return skipped(grant.skip, rowId);
  await reverseMemberMoneyJournal(db, posting, {
    reversesJournalId: grant.journalId!, origin: input.origin ?? grant.origin!, reason: input.reason,
    actorMemberId: input.actorMemberId,
    source: input.withdrawalRowId ? writeDownReversalSource(input.withdrawalRowId, input.memberCreditId) : { kind: "CREDIT", id: input.memberCreditId, version: "reversal" },
  });
  return null;
}

/** One grant lot's posted journal and the reversal rule's verdict for `memberId` (`grantReversalSkip`), for the door and the census. */
async function readGrantReversal(db: Db, memberId: string, grantLotId: string, history?: CreditHistory): Promise<{ skip: CreditSkipReason | "reversed" | null; journalId?: string; origin?: MemberMoneyOrigin }> {
  const event = await db.memberMoneyEvent.findUnique({
    where: { eventKey: memberMoneyEventKeys.credit(grantLotId) },
    select: { origin: true, journal: { select: { id: true, reversedBy: { select: { id: true } },
      lines: { where: { account: "MEMBER_CREDIT", side: "CREDIT" }, select: { amountCents: true, memberId: true } } } } },
  });
  const journal = event?.journal;
  const fact: GrantJournalFact | null = journal ? {
    reversed: journal.reversedBy !== null,
    lineMemberIds: journal.lines.map((line) => line.memberId),
    grantedCents: journal.lines.reduce((sum, line) => sum + line.amountCents, 0),
  } : null;
  // What an old row left out took of the grant is not there to take back (#4521).
  const remaining = fact && !fact.reversed ? (await lotRemaining(db, memberId, grantLotId)) - (history?.held.get(grantLotId) ?? 0) : 0;
  return { skip: grantReversalSkip(fact, memberId, remaining), journalId: journal?.id, origin: event?.origin };
}

/** What the journal holds on one lot for one member, whatever the lot row's state: the store's own read. */
const lotRemaining = (db: Db, memberId: string, creditLotId: string): Promise<number> => postedCreditCents(db, { memberId, creditLotId });

export async function sliceOfLot(db: Db, memberId: string, creditLotId: string, cents: number, history?: CreditHistory): Promise<{ slices: CreditLotSlice[] } | { skip: CreditSkipReason }> {
  return (await lotRemaining(db, memberId, creditLotId)) - (history?.held.get(creditLotId) ?? 0) >= cents ? { slices: [{ creditLotId, cents }] } : { skip: "over remaining" };
}

/** Applying rows on these bookings with no `credit:<id>` event, in `CREDIT_LOT_USE_ORDER`. */
async function unjournaledApplicationRows(db: Db, bookingIds: readonly string[]) {
  const rows = await creditRowsInUseOrder(db, {
    appliedToBookingId: { in: [...bookingIds] }, type: "BOOKING_APPLIED", amountCents: { lt: 0 },
  }, { id: true, memberId: true, amountCents: true, appliedToBookingId: true });
  if (rows.length === 0) return [];
  const posted = await db.memberMoneyEvent.findMany({
    where: { eventKey: { in: rows.map((row) => memberMoneyEventKeys.credit(row.id)) } },
    select: { eventKey: true },
  });
  const have = new Set(posted.map((event) => event.eventKey));
  return rows.filter((row) => !have.has(memberMoneyEventKeys.credit(row.id)));
}

/**
 * Take, once and sorted, the credit-ledger key of every member with an unjournaled application on
 * these bookings (`INV-LOCK-002`). A caller posting several bookings' R01s takes them all before the
 * first, so the per-booking hook below only re-enters keys already held, never one out of order.
 */
export async function lockUnjournaledCreditApplicationMembers(
  db: Db,
  context: BookingJournalContext,
  bookingIds: readonly string[],
): Promise<void> {
  if (!activePosting(context) || bookingIds.length === 0) return;
  const pending = await unjournaledApplicationRows(db, bookingIds);
  await lockMemberCreditLedgers(pending.map((row) => row.memberId), db);
}

/**
 * After an R01: post this booking's applying rows the apply door left unjournaled because the
 * charge did not exist yet. Same rows, one event each; a retry finds the event and posts nothing
 * again. Takes each member's credit-ledger key after the caller's `lock(1)` and lodge key.
 */
export async function postUnjournaledBookingCreditApplications(
  db: Db,
  context: BookingJournalContext,
  bookingId: string,
): Promise<void> {
  if (!activePosting(context)) return;
  const pending = await unjournaledApplicationRows(db, [bookingId]);
  if (pending.length === 0) return;
  await lockMemberCreditLedgers(pending.map((row) => row.memberId), db);
  for (const row of pending) {
    await postMemberCreditApplication(db, context, {
      memberId: row.memberId, memberCreditId: row.id, cents: -row.amountCents, bookingId,
      reason: "Credit applied to the booking",
    });
  }
}

/** What `creditRowClass` and the census's reasons read of a credit row, for the census and M9's history alike. */
export const CREDIT_ROW_SELECT = {
  id: true, memberId: true, amountCents: true, type: true, description: true, openingCreditBatchId: true,
  restoredFromBookingId: true, approvalRequestId: true, appliedToBookingId: true, sourceBookingId: true,
  outsideSpendConvergedAt: true, requestedById: true, approvedById: true, ageUpAdjustment: { select: { id: true } },
  xeroCreditNoteId: true, xeroCashCreditId: true, createdAt: true,
} as const satisfies Prisma.MemberCreditSelect;

/**
 * Every credit row with no `credit:<id>` or `credit-restore:<id>` event, and no reversal recorded
 * against it (`writeDownReversalSource`), classed and given the reason the door would skip it today. A row the door would now post was written without one
 * and is not adopted here: its reason is `unposted grant`. A negative opening row whose grant
 * journal is already reversed is omitted; that movement is the reversal, not a missing credit event.
 * For M9: before #1636 a booking could carry two restore rows. Restore links are cached per member
 * and booking, so both read `unposted grant` here, yet the door would refuse the second.
 * `memberIds` reads those members' rows alone, as M9's trial of one member does.
 */
export async function listUnjournaledCreditRows(db: Db, memberIds?: readonly string[]): Promise<UnjournaledCreditFinding[]> {
  const rows = await db.memberCredit.findMany({ where: memberIds ? { memberId: { in: [...memberIds] } } : {}, select: CREDIT_ROW_SELECT });
  const keys = rows.flatMap((row) => [memberMoneyEventKeys.credit(row.id), memberMoneyEventKeys.creditRestore(row.id)]);
  const events = keys.length === 0 ? [] : await db.memberMoneyEvent.findMany({
    where: { eventKey: { in: keys } },
    select: { eventKey: true, journal: { select: { reversedBy: { select: { id: true } } } } },
  });
  const posted = new Map(events.map((event) => [event.eventKey, event.journal?.reversedBy != null]));
  const reversing = await rowsJournaledByReversal(db, rows.map((row) => row.id));
  const reversedGrants = pairReversedGrants(rows);
  const releasePosted = new Map<string, boolean>();
  const pairedNotes = new Map<string, string>();
  for (const row of rows) {
    const pair = convergePairKey(row);
    if (pair && row.amountCents < 0 && row.xeroCreditNoteId) pairedNotes.set(pair, row.xeroCreditNoteId);
    if (row.type === "BOOKING_APPLIED" && row.amountCents > 0) {
      if (pair) releasePosted.set(pair, releasePosted.get(pair) === true || posted.has(memberMoneyEventKeys.credit(row.id)));
    }
  }
  const cache = emptyReadCache();
  const findings: UnjournaledCreditFinding[] = [];
  for (const row of rows) {
    if (posted.has(memberMoneyEventKeys.credit(row.id)) || posted.has(memberMoneyEventKeys.creditRestore(row.id)) || reversing.has(row.id)) continue;
    const creditClass = creditRowClass(row);
    // A whole-grant reversal (an opening reversal row, an own-money withdrawal) is judged by the door's own rule.
    const reversedGrant = reversedGrants.get(row.id);
    if (reversedGrant && creditClass === "opening" && posted.get(memberMoneyEventKeys.credit(reversedGrant)) === true) continue;
    const pair = convergePairKey(row);
    const reason = reversedGrant ? (await readGrantReversal(db, row.memberId, reversedGrant)).skip
      : creditClass === "write-down" && pair && releasePosted.get(pair) === false ? "unjournaled give-back"
        : await skipReasonForRow(db, row, creditClass, cache, pair ? pairedNotes.get(pair) : undefined);
    if (reason === "reversed") continue;
    findings.push({ creditId: row.id, memberId: row.memberId, amountCents: row.amountCents, createdAt: row.createdAt, class: creditClass, reason: reason ?? "unposted grant" });
  }
  return findings;
}

/**
 * Pairs an opening reversal's row with the grant it reverses: same member, batch and cents, each grant taken once.
 * A merge can leave one member two grants of one batch, one reversed in the journal and one skipped; two of equal
 * cents are interchangeable, because only how many are reversed changes what the journal holds.
 */
const openingGrantKey = (row: Pick<CensusRow, "memberId" | "openingCreditBatchId" | "amountCents">) =>
  JSON.stringify([row.memberId, row.openingCreditBatchId, Math.abs(row.amountCents)]);

/**
 * Each row that takes a whole grant back, with the grant it takes: an opening batch's reversal (`openingGrantKey`) and
 * an own-money withdrawal (`withdrawnLotKey`). The one pairing, for the census and M9's history (`INV-SSOT`). A row
 * with no grant to pair is absent.
 */
export function pairReversedGrants(rows: readonly CensusRow[]): Map<string, string> {
  const openingGrants = new Map<string, string[]>();
  const withdrawnLots = new Map<string, string>();
  for (const row of rows) {
    const withdrawn = withdrawnLotKey(row, "lot");
    if (withdrawn) withdrawnLots.set(withdrawn, row.id);
    if (!row.openingCreditBatchId || row.amountCents <= 0) continue;
    openingGrants.set(openingGrantKey(row), [...(openingGrants.get(openingGrantKey(row)) ?? []), row.id]);
  }
  const pairs = new Map<string, string>();
  for (const row of rows) {
    const withdrawal = withdrawnLotKey(row, "withdrawal");
    const grantId = row.openingCreditBatchId && row.amountCents < 0 ? openingGrants.get(openingGrantKey(row))?.shift()
      : withdrawal ? withdrawnLots.get(withdrawal) : undefined;
    if (grantId) pairs.set(row.id, grantId);
  }
  return pairs;
}

/**
 * An officer's deduction row, as `postMemberCreditDeduction` would take it. A noted row draws only on the note's
 * funding lots, each capped at what the reserve took from it (`slicesFromReserved`): with one funding lot that is
 * the whole row; with several the split is not stored, so `unknownSplitSkip` decides. A converted document's row
 * and a noteless row walk the same lots the door does.
 */
async function deductionCensusSkip(db: Db, row: CensusRow): Promise<CreditSkipReason> {
  const cents = -row.amountCents;
  if (!row.xeroCreditNoteId) {
    const drawn = slicesFromLots(await lotFacts(db, row.memberId, deductionLotWhere(null, row.xeroCashCreditId)), cents);
    return "skip" in drawn ? drawn.skip : "unposted grant";
  }
  const where = fundingLotWhere(row.xeroCreditNoteId);
  const lots = await lotFacts(db, row.memberId, where);
  if (lots.length === 1) {
    const drawn = slicesFromReserved(lots, new Map([[lots[0]!.id, cents]]), cents);
    return "skip" in drawn ? drawn.skip : "unposted grant";
  }
  const amounts = new Map((await db.memberCredit.findMany({ where: { id: { in: lots.map((lot) => lot.id) } }, select: { id: true, amountCents: true } }))
    .map((lot) => [lot.id, lot.amountCents]));
  return unknownSplitSkip(lots.map((lot) => ({ ...lot, bound: Math.min(cents, amounts.get(lot.id) ?? 0) }))) ?? "unposted grant";
}

/**
 * An own-money withdrawal (`recoverOwnMoneyReceipt`) writes its negative row with the moment it retires the lot,
 * stamped on both, for the lot's whole amount: this key pairs the two. `lot` reads the positive lot, `withdrawal`
 * the negative row; any other row has none.
 */
function withdrawnLotKey(row: CensusRow, side: "lot" | "withdrawal"): string | null {
  if (!row.outsideSpendConvergedAt || row.type !== "ADMIN_ADJUSTMENT") return null;
  if (side === "lot" ? row.amountCents <= 0 || row.xeroCreditNoteId !== null : row.description !== OWN_MONEY_CREDIT_WITHDRAWN_DESCRIPTION || row.amountCents >= 0) return null;
  return JSON.stringify([row.memberId, row.outsideSpendConvergedAt.toISOString(), Math.abs(row.amountCents)]);
}

async function skipReasonForRow(db: Db, row: CensusRow, creditClass: CreditRowClass, cache: ReadCache, pairedNote?: string): Promise<CreditSkipReason> {
  if ((creditClass === "officer-grant" || creditClass === "write-down") && (row.approvalRequestId || row.requestedById)
    && [row.description, row.requestedById, row.approvedById].some(blank)) return "incomplete approval";
  if (creditClass === "grant" && row.sourceBookingId) {
    return (await cachedCreditRead(cache.charge, row.sourceBookingId, () => chargeObligationFact(db, row.sourceBookingId!)))
      ? "unposted grant" : "no charge obligation";
  }
  if (creditClass === "application" && row.appliedToBookingId) {
    const drawn = await drawApplication(db, row.memberId, row.appliedToBookingId, -row.amountCents, cache, "census");
    return "skip" in drawn ? drawn.skip : "unposted grant";
  }
  if (creditClass === "give-back" && row.appliedToBookingId) {
    const key = `${row.memberId}\0${row.appliedToBookingId}`;
    const funding = pairedNote ? await findFundingLotsForNote(db, row.memberId, pairedNote) : undefined;
    if (funding && funding.length !== 1) return "over give-back";
    const drawn = releasesForGiveBack(
      await cachedCreditRead(cache.open, key, () => openApplications(db, row.memberId, row.appliedToBookingId!)),
      row.amountCents,
      row.memberId,
      funding?.[0]?.id,
    );
    return "skip" in drawn ? drawn.skip : "unposted grant";
  }
  // A pre-marker restore names its booking only as its source, as its writer always has.
  const restoredFrom = restoredBookingIdOf(row);
  if (creditClass === "restore" && restoredFrom) {
    const key = `${row.memberId}\0${restoredFrom}`;
    const linked = await cachedCreditRead(cache.links, key, () => restoreLinks(db, row.memberId, restoredFrom));
    return "skip" in linked ? linked.skip : "unposted grant";
  }
  // A cancelled deduction's restore row does not name the write-down it reverses: the door's word for a reversal it
  // could not find. Where a merge moved that write-down the door says `merged member`, which this cannot tell.
  if (creditClass === "write-down-reversal") return row.description === CREDIT_NOTE_MIRROR_RESTORE_DESCRIPTION ? "partial un-spend" : "unposted write-down";
  if (creditClass === "write-down" && row.requestedById && row.approvedById) return deductionCensusSkip(db, row);
  if (creditClass === "write-down") {
    if (row.xeroCreditNoteId && row.outsideSpendConvergedAt) {
      const funding = await findFundingLotsForNote(db, row.memberId, row.xeroCreditNoteId);
      if (funding.length === 1) {
        const drawn = await sliceOfLot(db, row.memberId, funding[0]!.id, -row.amountCents);
        return "skip" in drawn ? drawn.skip : "unposted grant";
      }
    }
    const lots = await cachedCreditRead(cache.lots, row.memberId, () => lotFacts(db, row.memberId));
    return lots.reduce((sum, lot) => sum + Math.max(lot.remaining, 0), 0) < -row.amountCents ? "over remaining" : "unposted grant";
  }
  return "unposted grant";
}
