import type { MemberMoneyDebtorKind, MemberMoneyOrigin, OwnMoneyReceiptAccount, Prisma } from "@prisma/client";
import logger from "../../logger";
import { lockMemberCreditLedger } from "../../member-credit-ledger-lock";
import { compareOrdinal } from "@/lib/ordinal-order";
import { CREDIT_NOTE_MIRROR_RESTORE_DESCRIPTION } from "../../xero-credit-note-write-down";
import { exactPrefix } from "@/lib/prisma-exact-prefix";
import { restoredBookingIdOf } from "../../member-credit-booking-rows";
import { CREDIT_LOT_USE_ORDER } from "../../xero-applied-credit-plan";
import { creditLotWhere, findFundingLotsForNote } from "../../xero-applied-credit-slice-lookup";
import { memberMoneyApplicationTotals } from "./application-state";
import { lockMemberMoneyPayment, readMemberMoneyApplicationState } from "./application-read";
import { readBookingLiveChargeCents } from "./booking-journal-read";
import { postedCreditCents, restoreLinkProblems, signedCredit } from "./credit-caps";
import { convergencePairKey, creditRowClass, type CreditRowClass, type CensusRow } from "./credit-row-class";
import type { CreditGrantFunding, CreditLotSlice, CreditOfficerApproval, CreditRelease, CreditSystemApproval } from "./credit-plan";
import { approvalProblems, planCreditApplication, planCreditGiveBack, planCreditGrant, planCreditRestore } from "./credit-plan";
import { isBookingJournalInactive, type BookingJournalContext } from "./journal-activity";
import { CREDIT_EVENT_KEY_PREFIX, memberMoneyApplicationKeys, memberMoneyEventKeys } from "./keys";
import { blank, MemberMoneyPlanError, type MemberMoneyPostingContext } from "./plan";
import { postMemberMoneyEvent, reverseMemberMoneyJournal } from "./post";
import { collectExceedsLiveCharge } from "./store";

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
 * Lot slices are this module's, in `CREDIT_LOT_USE_ORDER` (`INV-MONEY-054`). The builders do not order.
 * A restore links each negative `BOOKING_APPLIED` row and no give-back (`INV-MONEY-055`). The live-charge
 * and restore-link skips ask the store's own rules (`collectExceedsLiveCharge`, `restoreLinkProblems`), so a
 * skip cannot drift from what the store would refuse. After a member merge the journal still names the
 * merged-away member, so a door that would spend, release or collect against that member's lines skips.
 */

/** Why a credit row was left out of the journal. The census reports the same words. */
export const CREDIT_SKIP_REASONS = [
  "no charge obligation",
  "older unposted lot",
  "over remaining",
  "over give-back",
  "unrestorable link",
  "unposted grant",
  "unjournaled give-back",
  "over the live charge",
  "merged member",
  // M5c: a reversal whose write-down the journal never took, and an undone outside spend no whole batch matches.
  "unposted write-down",
  "partial un-spend",
  // M5c: an officer's grant or deduction whose request lacks a reason (a description of spaces) or a person.
  "incomplete approval",
] as const;
export type CreditSkipReason = (typeof CREDIT_SKIP_REASONS)[number];

/**
 * A reversal a credit row records (#4517, M5c): its source is that row, versioned by the row whose batch it
 * reverses, so a row is journaled by a reversal and never by its own `credit:<id>` event. A cancelled
 * deduction's restore row and an own-money withdrawal row are such rows. The census and the lot walk find them
 * by this prefix.
 */
const WRITE_DOWN_REVERSAL_VERSION_PREFIX = "reverses:";
export const writeDownReversalSource = (rowId: string, reversedRowId: string) =>
  ({ kind: "CREDIT" as const, id: rowId, version: `${WRITE_DOWN_REVERSAL_VERSION_PREFIX}${reversedRowId}` });

/** The credit rows, of these, that a posted reversal names as its source. */
export async function rowsJournaledByReversal(db: Db, rowIds: readonly string[]): Promise<Set<string>> {
  if (rowIds.length === 0) return new Set();
  const links = await db.memberMoneySourceLink.findMany({
    where: { sourceKind: "CREDIT", sourceId: { in: [...rowIds] }, sourceVersion: exactPrefix(WRITE_DOWN_REVERSAL_VERSION_PREFIX) },
    select: { sourceId: true },
  });
  return new Set(links.map((link) => link.sourceId));
}

export interface UnjournaledCreditFinding {
  creditId: string;
  memberId: string;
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

/** One ordered read of credit rows. The lot-use census allows this function and no other here. */
async function creditRowsInUseOrder<S extends Prisma.MemberCreditSelect>(
  db: Db,
  where: Prisma.MemberCreditWhereInput,
  select: S,
): Promise<Prisma.MemberCreditGetPayload<{ select: S }>[]> {
  return db.memberCredit.findMany({ where, orderBy: [...CREDIT_LOT_USE_ORDER], select });
}

/** The booking's root charge obligation: its debtor, and whether a member merge's successor has replaced it. */
interface ChargeFact {
  debtorKind: MemberMoneyDebtorKind;
  memberId: string | null;
  superseded: boolean;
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

/**
 * An application collects the root charge, which must name the spending member. A merge leaves it
 * naming the merged-away member until a collection posts a successor; the store refuses either.
 */
export function chargeDebtorSkip(charge: ChargeFact | null, memberId: string): "no charge obligation" | "merged member" | null {
  if (!charge) return "no charge obligation";
  if (charge.superseded || charge.debtorKind !== "MEMBER" || charge.memberId !== memberId) return "merged member";
  return null;
}

async function bookingPlace(db: Db, bookingId: string): Promise<{ bookingId: string; lodgeId: string }> {
  const booking = await db.booking.findUnique({ where: { id: bookingId }, select: { lodgeId: true } });
  if (!booking) throw new MemberMoneyPlanError([`booking ${bookingId} does not exist`]);
  return { bookingId, lodgeId: booking.lodgeId };
}

interface LotFact {
  id: string;
  /** A `MEMBER_CREDIT` line names this lot. No line means the grant was never posted. */
  posted: boolean;
  /** Credits less debits. Zero is spent, not missing. */
  remaining: number;
}

/**
 * Grant lots only. A positive `BOOKING_APPLIED` row gives credit back onto the
 * lot the application spent (`planCreditGiveBack`), so the row itself never
 * receives a `MEMBER_CREDIT` line. Treating it as a lot makes it look unposted
 * and blocks every newer lot (`INV-MONEY-054`).
 */
function journalLotWhere(memberId: Prisma.MemberCreditWhereInput["memberId"]): Prisma.MemberCreditWhereInput {
  return { ...creditLotWhere(memberId), type: { not: "BOOKING_APPLIED" } };
}

/**
 * The member's spendable lots, oldest first, each with what the journal still holds. A lot row whose
 * credit the journal holds on the lots it restored (a cancelled deduction's restore row, posted as the
 * reversal of the deduction) is carried, not missing: it reads as posted and spent, so it never blocks
 * a newer lot.
 */
export async function lotFacts(db: Db, memberId: string, where: Prisma.MemberCreditWhereInput = {}): Promise<LotFact[]> {
  const lots = await creditRowsInUseOrder(db, { ...journalLotWhere(memberId), ...where }, { id: true });
  if (lots.length === 0) return [];
  const carried = await rowsJournaledByReversal(db, lots.map((lot) => lot.id));
  const lines = await db.memberMoneyLine.groupBy({
    by: ["creditLotId", "memberId", "side"],
    where: { account: "MEMBER_CREDIT", creditLotId: { in: lots.map((lot) => lot.id) } },
    _sum: { amountCents: true },
  });
  const posted = new Set<string>();
  const remaining = new Map<string, number>();
  const elsewhere = new Map<string, number>();
  for (const line of lines) {
    if (!line.creditLotId) continue;
    posted.add(line.creditLotId);
    const balances = line.memberId === memberId ? remaining : elsewhere;
    balances.set(line.creditLotId, (balances.get(line.creditLotId) ?? 0) + signedCredit({ side: line.side, amountCents: line._sum.amountCents ?? 0 }));
  }
  return lots.map((lot) => ({ id: lot.id, posted: (posted.has(lot.id) && !elsewhere.get(lot.id)) || carried.has(lot.id), remaining: remaining.get(lot.id) ?? 0 }));
}

/**
 * Spend `cents` from lots in the order given. An older lot with no posted line blocks the walk:
 * a newer posted lot is not used ahead of it. Lots the journal has already spent are passed.
 */
export function slicesFromLots(lots: readonly LotFact[], cents: number): { slices: CreditLotSlice[] } | { skip: CreditSkipReason } {
  let need = cents;
  const slices: CreditLotSlice[] = [];
  for (const lot of lots) {
    if (need === 0) break;
    if (!lot.posted) return { skip: "older unposted lot" };
    if (lot.remaining <= 0) continue;
    const take = Math.min(lot.remaining, need);
    slices.push({ creditLotId: lot.id, cents: take });
    need -= take;
  }
  if (need > 0 || slices.length === 0) return { skip: "over remaining" };
  return { slices };
}

export function deductionLotWhere(sourceLotId: string | null, cashCreditId: string | null): Prisma.MemberCreditWhereInput {
  if (sourceLotId) return { id: sourceLotId };
  if (cashCreditId) return { xeroCashCreditId: cashCreditId };
  return { xeroCreditNoteId: null, xeroCashCreditId: null };
}

/**
 * An application the lots can fund still stays unjournaled when posting it would
 * collect the gross after a give-back the journal never took, or would collect
 * more than the booking's live charge. Either one refuses the confirmation
 * (`C2`) and rolls the settle back; leaving the key unused does not.
 */
export function applicationCollectionSkip(input: {
  unjournaledGiveBack: boolean;
  collectedCents: number;
  liveChargeCents: number;
  applicationCents: number;
}): "unjournaled give-back" | "over the live charge" | null {
  if (input.unjournaledGiveBack) return "unjournaled give-back";
  if (collectExceedsLiveCharge({
    beforeCents: input.collectedCents,
    afterCents: input.collectedCents + input.applicationCents,
    liveChargeCents: input.liveChargeCents,
  })) return "over the live charge";
  return null;
}

interface OpenApplication {
  id: string;
  applicationKey: string;
  amountCents: number;
  sourceLineId: string;
  creditLotId: string;
  obligationKey: string;
  /** The member the application's credit line names. A merge moves the row, never the line. */
  memberId: string | null;
  /** The credit row whose journal posted it, for ordering keeps with the application they continue. */
  rowId: string;
}

/** The application id a partial give-back's keep continues, from the keep's own key. */
function keptApplicationId(applicationKey: string): string | null {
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

/**
 * Release oldest open applications until `cents` is covered. The last, partial slice sets `keepCents`.
 * An open application whose line names another member (a merge) skips the whole give-back: releasing
 * it would return credit to `memberId` on a booking where the journal applied none of theirs.
 */
export function releasesForGiveBack(
  applications: readonly OpenApplication[],
  cents: number,
  memberId: string,
  fromLotId?: string,
): { releases: CreditRelease[] } | { skip: "over give-back" | "merged member" } {
  const open = fromLotId === undefined ? applications : applications.filter((application) => application.creditLotId === fromLotId);
  if (open.some((application) => application.memberId !== memberId)) return { skip: "merged member" };
  let need = cents;
  const releases: CreditRelease[] = [];
  for (const application of open) {
    if (need === 0) break;
    const take = Math.min(application.amountCents, need);
    if (take <= 0) continue;
    releases.push({
      applicationId: application.id, sourceLineId: application.sourceLineId, obligationKey: application.obligationKey,
      creditLotId: application.creditLotId, applicationCents: application.amountCents, keepCents: application.amountCents - take,
    });
    need -= take;
  }
  if (need > 0 || releases.length === 0) return { skip: "over give-back" };
  return { releases };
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
async function bookingHasUnjournaledGiveBack(db: Db, bookingId: string): Promise<boolean> {
  const rows = await db.memberCredit.findMany({
    where: { appliedToBookingId: bookingId, type: "BOOKING_APPLIED", amountCents: { gt: 0 } },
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
async function drawApplication(db: Db, memberId: string, bookingId: string, cents: number, cache: ReadCache, mode: "post" | "census"): Promise<{ slices: CreditLotSlice[]; liveChargeCents: number } | { skip: CreditSkipReason }> {
  const debtorSkip = chargeDebtorSkip(await cachedCreditRead(cache.charge, bookingId, () => chargeObligationFact(db, bookingId)), memberId);
  if (debtorSkip) return { skip: debtorSkip };
  const drawn = slicesFromLots(await cachedCreditRead(cache.lots, memberId, () => lotFacts(db, memberId)), cents);
  if ("skip" in drawn) return drawn;
  if (mode === "post") await lockMemberMoneyPayment(db, bookingId);
  const liveChargeCents = await cachedCreditRead(cache.live, bookingId, () => readBookingLiveChargeCents(db, bookingId));
  const block = applicationCollectionSkip({
    unjournaledGiveBack: await cachedCreditRead(cache.giveBack, bookingId, () => bookingHasUnjournaledGiveBack(db, bookingId)),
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
  input: { memberId: string; memberCreditId: string; cents: number; bookingId: string; reason: string; actorMemberId?: string | null } & CreditOrigin,
): Promise<CreditSkipReason | null> {
  const posting = activePosting(context);
  if (!posting || input.cents <= 0) return null;
  const drawn = await drawApplication(db, input.memberId, input.bookingId, input.cents, emptyReadCache(), "post");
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
  input: { memberId: string; memberCreditId: string; reason: string; actorMemberId?: string | null; origin?: MemberMoneyOrigin; withdrawalRowId?: string },
): Promise<CreditSkipReason | null> {
  const posting = activePosting(context);
  if (!posting) return null;
  const rowId = input.withdrawalRowId ?? input.memberCreditId;
  const event = await db.memberMoneyEvent.findUnique({
    where: { eventKey: memberMoneyEventKeys.credit(input.memberCreditId) },
    select: { origin: true, journal: { select: { id: true, reversedBy: { select: { id: true } },
      lines: { where: { account: "MEMBER_CREDIT", side: "CREDIT" }, select: { amountCents: true, memberId: true } } } } },
  });
  if (!event?.journal) return skipped("unposted grant", rowId);
  if (event.journal.reversedBy) return null;
  if (event.journal.lines.some((line) => line.memberId !== input.memberId)) return skipped("merged member", rowId);
  const granted = event.journal.lines.reduce((sum, line) => sum + line.amountCents, 0);
  if (await lotRemaining(db, input.memberId, input.memberCreditId) !== granted) return skipped("over remaining", rowId);
  await reverseMemberMoneyJournal(db, posting, {
    reversesJournalId: event.journal.id, origin: input.origin ?? event.origin, reason: input.reason,
    actorMemberId: input.actorMemberId,
    source: input.withdrawalRowId ? writeDownReversalSource(input.withdrawalRowId, input.memberCreditId) : { kind: "CREDIT", id: input.memberCreditId, version: "reversal" },
  });
  return null;
}

/** What the journal holds on one lot for one member, whatever the lot row's state: the store's own read. */
const lotRemaining = (db: Db, memberId: string, creditLotId: string): Promise<number> => postedCreditCents(db, { memberId, creditLotId });

export async function sliceOfLot(db: Db, memberId: string, creditLotId: string, cents: number): Promise<{ slices: CreditLotSlice[] } | { skip: CreditSkipReason }> {
  return (await lotRemaining(db, memberId, creditLotId)) >= cents ? { slices: [{ creditLotId, cents }] } : { skip: "over remaining" };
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

/** Each member's credit-ledger key once, in one sorted order (`INV-LOCK-002`). */
async function lockCreditMembersSorted(db: Db, rows: readonly { memberId: string }[]): Promise<void> {
  for (const memberId of [...new Set(rows.map((row) => row.memberId))].sort(compareOrdinal)) {
    await lockMemberCreditLedger(memberId, db);
  }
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
  await lockCreditMembersSorted(db, pending);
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
  await lockCreditMembersSorted(db, pending);
  for (const row of pending) {
    await postMemberCreditApplication(db, context, {
      memberId: row.memberId, memberCreditId: row.id, cents: -row.amountCents, bookingId,
      reason: "Credit applied to the booking",
    });
  }
}

/**
 * Every credit row with no `credit:<id>` or `credit-restore:<id>` event, and no reversal recorded
 * against it (`writeDownReversalSource`), classed and given the reason the door would skip it today. A row the door would now post was written without one
 * and is not adopted here: its reason is `unposted grant`. A negative opening row whose grant
 * journal is already reversed is omitted; that movement is the reversal, not a missing credit event.
 * For M9: before #1636 a booking could carry two restore rows. Restore links are cached per member
 * and booking, so both read `unposted grant` here, yet the door would refuse the second.
 */
export async function listUnjournaledCreditRows(db: Db): Promise<UnjournaledCreditFinding[]> {
  const rows = await db.memberCredit.findMany({
    select: {
      id: true, memberId: true, amountCents: true, type: true, description: true, openingCreditBatchId: true,
      restoredFromBookingId: true, approvalRequestId: true, appliedToBookingId: true, sourceBookingId: true,
      outsideSpendConvergedAt: true, requestedById: true, approvedById: true, ageUpAdjustment: { select: { id: true } },
      xeroCreditNoteId: true, xeroCashCreditId: true, deductionCorrectionLine: { select: { sourceMemberCreditId: true } },
    },
  });
  const keys = rows.flatMap((row) => [memberMoneyEventKeys.credit(row.id), memberMoneyEventKeys.creditRestore(row.id)]);
  const events = keys.length === 0 ? [] : await db.memberMoneyEvent.findMany({
    where: { eventKey: { in: keys } },
    select: { eventKey: true, journal: { select: { reversedBy: { select: { id: true } } } } },
  });
  const posted = new Map(events.map((event) => [event.eventKey, event.journal?.reversedBy != null]));
  const reversing = await rowsJournaledByReversal(db, rows.map((row) => row.id));
  const openingGrantReversed = new Map<string, boolean>();
  const releasePosted = new Map<string, boolean>();
  const pairedNotes = new Map<string, string>();
  for (const row of rows) {
    const pair = convergencePairKey(row);
    if (pair && row.amountCents < 0 && row.xeroCreditNoteId) pairedNotes.set(pair, row.xeroCreditNoteId);
    if (row.type === "BOOKING_APPLIED" && row.amountCents > 0) {
      if (pair) releasePosted.set(pair, releasePosted.get(pair) === true || posted.has(memberMoneyEventKeys.credit(row.id)));
    }
    if (!row.openingCreditBatchId || row.amountCents <= 0) continue;
    const key = `${row.memberId}\0${row.openingCreditBatchId}`;
    if (!openingGrantReversed.has(key)) openingGrantReversed.set(key, posted.get(memberMoneyEventKeys.credit(row.id)) === true);
  }
  const cache = emptyReadCache();
  const findings: UnjournaledCreditFinding[] = [];
  for (const row of rows) {
    if (posted.has(memberMoneyEventKeys.credit(row.id)) || posted.has(memberMoneyEventKeys.creditRestore(row.id)) || reversing.has(row.id)) continue;
    const creditClass = creditRowClass(row);
    if (creditClass === "opening" && row.amountCents < 0 && row.openingCreditBatchId
      && openingGrantReversed.get(`${row.memberId}\0${row.openingCreditBatchId}`) === true) continue;
    const pair = convergencePairKey(row);
    const reason = creditClass === "write-down" && pair && releasePosted.get(pair) === false ? "unjournaled give-back"
      : await skipReasonForRow(db, row, creditClass, cache, pair ? pairedNotes.get(pair) : undefined);
    findings.push({ creditId: row.id, memberId: row.memberId, class: creditClass, reason });
  }
  return findings;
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
  // M5c: a reversal is posted only against a write-down the journal took, so one left out never had it.
  if (creditClass === "write-down-reversal") return row.description === CREDIT_NOTE_MIRROR_RESTORE_DESCRIPTION ? "partial un-spend" : "unposted write-down";
  if (creditClass === "write-down" && row.requestedById && row.approvedById) {
    const where = deductionLotWhere(row.deductionCorrectionLine?.sourceMemberCreditId ?? null, row.xeroCashCreditId);
    const drawn = slicesFromLots(await lotFacts(db, row.memberId, where), -row.amountCents);
    return "skip" in drawn ? drawn.skip : "unposted grant";
  }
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
