import type { CreditType, MemberMoneyDebtorKind, MemberMoneyOrigin, OwnMoneyReceiptAccount, Prisma } from "@prisma/client";
import logger from "../../logger";
import { lockMemberCreditLedger } from "../../member-credit-ledger-lock";
import { compareOrdinal } from "@/lib/ordinal-order";
import { exactPrefix } from "@/lib/prisma-exact-prefix";
import { CREDIT_LOT_USE_ORDER } from "../../xero-applied-credit-plan";
import { creditLotWhere } from "../../xero-applied-credit-slice-lookup";
import { memberMoneyApplicationTotals } from "./application-state";
import { readMemberMoneyApplicationState } from "./application-read";
import { readBookingLiveChargeCents } from "./booking-journal-read";
import { restoreLinkProblems } from "./credit-caps";
import type { CreditGrantFunding, CreditLotSlice, CreditOfficerApproval, CreditRelease, CreditSystemApproval } from "./credit-plan";
import {
  planCreditApplication,
  planCreditDeduction,
  planCreditGiveBack,
  planCreditGrant,
  planCreditMergeTransfer,
  planCreditOutsideSpend,
  planCreditRestore,
} from "./credit-plan";
import { isBookingJournalInactive, type BookingJournalContext } from "./journal-activity";
import { CREDIT_EVENT_KEY_PREFIX, memberMoneyApplicationKeys, memberMoneyEventKeys } from "./keys";
import { MemberMoneyPlanError, type MemberMoneyPostingContext } from "./plan";
import { postMemberMoneyEvent, reverseMemberMoneyJournal } from "./post";
import type { MemberMoneyPosting } from "./store";
import { collectExceedsLiveCharge } from "./store";

/**
 * THE APP'S CREDIT DOORS (#4517, Ledger M5b and M5c). The only production caller of every credit plan
 * (`credit-plan.ts`). Each door posts only when the engine can take the whole credit row. A skip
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
] as const;
export type CreditSkipReason = (typeof CREDIT_SKIP_REASONS)[number];

/**
 * What kind of credit row a missing event belongs to. `officer-grant` is an approved positive adjustment
 * (goodwill, own money or a converted Xero document), `write-down` any negative row that is not an
 * application (a deduction, an outside spend, an own-money withdrawal), and `write-down-reversal` a positive
 * adjustment no officer approved (a cancelled deduction, an undone outside spend).
 */
export type CreditRowClass =
  | "opening" | "age-up" | "grant" | "application" | "give-back" | "restore"
  | "officer-grant" | "write-down" | "write-down-reversal";

/**
 * A reversal a credit row records (#4517, M5c): its source is that row, versioned by the row whose batch it
 * reverses, so a row is journaled by a reversal and never by its own `credit:<id>` event. A cancelled
 * deduction's restore row and an own-money withdrawal row are such rows. The census and the lot walk find them
 * by this prefix.
 */
const WRITE_DOWN_REVERSAL_VERSION_PREFIX = "reverses:";
const writeDownReversalSource = (rowId: string, reversedRowId: string) =>
  ({ kind: "CREDIT" as const, id: rowId, version: `${WRITE_DOWN_REVERSAL_VERSION_PREFIX}${reversedRowId}` });

/** The credit rows, of these, that a posted reversal names as its source. */
async function rowsJournaledByReversal(db: Db, rowIds: readonly string[]): Promise<Set<string>> {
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

const active = (context: BookingJournalContext): MemberMoneyPostingContext | null =>
  isBookingJournalInactive(context) ? null : context;

function skipped(reason: CreditSkipReason, memberCreditId: string): CreditSkipReason {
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
async function lotFacts(db: Db, memberId: string, where: Prisma.MemberCreditWhereInput = {}): Promise<LotFact[]> {
  const lots = await creditRowsInUseOrder(db, { ...journalLotWhere(memberId), ...where }, { id: true });
  if (lots.length === 0) return [];
  const carried = await rowsJournaledByReversal(db, lots.map((lot) => lot.id));
  const lines = await db.memberMoneyLine.groupBy({
    by: ["creditLotId", "side"],
    where: { account: "MEMBER_CREDIT", memberId, creditLotId: { in: lots.map((lot) => lot.id) } },
    _sum: { amountCents: true },
  });
  const posted = new Set<string>();
  const remaining = new Map<string, number>();
  for (const line of lines) {
    if (!line.creditLotId) continue;
    posted.add(line.creditLotId);
    const signed = line.side === "CREDIT" ? (line._sum.amountCents ?? 0) : -(line._sum.amountCents ?? 0);
    remaining.set(line.creditLotId, (remaining.get(line.creditLotId) ?? 0) + signed);
  }
  return lots.map((lot) => ({ id: lot.id, posted: posted.has(lot.id) || carried.has(lot.id), remaining: remaining.get(lot.id) ?? 0 }));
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
  open: readonly OpenApplication[],
  cents: number,
  memberId: string,
): { releases: CreditRelease[] } | { skip: "over give-back" | "merged member" } {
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
async function drawApplication(db: Db, memberId: string, bookingId: string, cents: number, cache: ReadCache): Promise<{ slices: CreditLotSlice[] } | { skip: CreditSkipReason }> {
  const debtorSkip = chargeDebtorSkip(await cachedCreditRead(cache.charge, bookingId, () => chargeObligationFact(db, bookingId)), memberId);
  if (debtorSkip) return { skip: debtorSkip };
  const drawn = slicesFromLots(await cachedCreditRead(cache.lots, memberId, () => lotFacts(db, memberId)), cents);
  if ("skip" in drawn) return drawn;
  const block = applicationCollectionSkip({
    unjournaledGiveBack: await cachedCreditRead(cache.giveBack, bookingId, () => bookingHasUnjournaledGiveBack(db, bookingId)),
    collectedCents: await cachedCreditRead(cache.collected, bookingId, () => collectedOnBooking(db, bookingId)),
    liveChargeCents: await cachedCreditRead(cache.live, bookingId, () => readBookingLiveChargeCents(db, bookingId)),
    applicationCents: cents,
  });
  return block ? { skip: block } : drawn;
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
  const posting = active(context);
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
interface CreditOrigin {
  origin?: MemberMoneyOrigin;
}

export async function postMemberCreditApplication(
  db: Db,
  context: BookingJournalContext,
  input: { memberId: string; memberCreditId: string; cents: number; bookingId: string; reason: string; actorMemberId?: string | null } & CreditOrigin,
): Promise<CreditSkipReason | null> {
  const posting = active(context);
  if (!posting || input.cents <= 0) return null;
  const drawn = await drawApplication(db, input.memberId, input.bookingId, input.cents, emptyReadCache());
  if ("skip" in drawn) return skipped(drawn.skip, input.memberCreditId);
  const booking = await bookingPlace(db, input.bookingId);
  await postMemberMoneyEvent(db, posting, planCreditApplication({
    memberId: input.memberId, memberCreditId: input.memberCreditId, origin: input.origin ?? "APP", reason: input.reason,
    actorMemberId: input.actorMemberId, booking, obligationKey: memberMoneyEventKeys.bookingCharge(input.bookingId),
    slices: drawn.slices,
  }));
  return null;
}

export async function postMemberCreditGiveBack(
  db: Db,
  context: BookingJournalContext,
  input: { memberId: string; memberCreditId: string; cents: number; bookingId: string; reason: string; actorMemberId?: string | null } & CreditOrigin,
): Promise<CreditSkipReason | null> {
  const posting = active(context);
  if (!posting || input.cents <= 0) return null;
  const drawn = releasesForGiveBack(await openApplications(db, input.memberId, input.bookingId), input.cents, input.memberId);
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
  const posting = active(context);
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
 * Reverse one posted grant. A grant the journal never recorded is left unused (`unposted grant`).
 * `withdrawnBy` (M5c, an own-money withdrawal) names the negative row that withdraws the lot: the reversal
 * records that row, and is skipped (`over remaining`) unless the journal still holds the whole lot, so a
 * lot spent in part never refuses the withdrawal. Without it the M5b behaviour stands: a cap refusal is not caught.
 */
export async function postMemberCreditGrantReversal(
  db: Db,
  context: BookingJournalContext,
  input: { memberCreditId: string; reason: string; actorMemberId?: string | null; origin?: MemberMoneyOrigin; withdrawnBy?: { memberId: string; rowId: string } },
): Promise<CreditSkipReason | null> {
  const posting = active(context);
  if (!posting) return null;
  const event = await db.memberMoneyEvent.findUnique({
    where: { eventKey: memberMoneyEventKeys.credit(input.memberCreditId) },
    select: { origin: true, journal: { select: { id: true, reversedBy: { select: { id: true } },
      lines: { where: { account: "MEMBER_CREDIT", side: "CREDIT" }, select: { amountCents: true, memberId: true } } } } },
  });
  if (!event?.journal) return skipped("unposted grant", input.withdrawnBy?.rowId ?? input.memberCreditId);
  if (event.journal.reversedBy) return null;
  const withdrawn = input.withdrawnBy;
  if (withdrawn) {
    const granted = event.journal.lines.reduce((sum, line) => sum + line.amountCents, 0);
    // A grant credits its one lot for its one member; a merge moved it, or a spend shrank it: skip, never refuse.
    if (event.journal.lines.some((line) => line.memberId !== withdrawn.memberId)
      || await lotRemaining(db, withdrawn.memberId, input.memberCreditId) !== granted) {
      return skipped("over remaining", withdrawn.rowId);
    }
  }
  await reverseMemberMoneyJournal(db, posting, {
    reversesJournalId: event.journal.id, origin: input.origin ?? event.origin, reason: input.reason,
    actorMemberId: input.actorMemberId,
    source: withdrawn ? writeDownReversalSource(withdrawn.rowId, input.memberCreditId) : { kind: "CREDIT", id: input.memberCreditId, version: "reversal" },
  });
  return null;
}

/** What the journal holds on one lot for one member: credits less debits, whatever the lot row's state. */
async function lotRemaining(db: Db, memberId: string, creditLotId: string): Promise<number> {
  const remaining = await db.memberMoneyLine.groupBy({
    by: ["side"], where: { account: "MEMBER_CREDIT", memberId, creditLotId }, _sum: { amountCents: true },
  });
  return remaining.reduce((sum, row) => sum + (row.side === "CREDIT" ? 1 : -1) * (row._sum.amountCents ?? 0), 0);
}

/** The lot's own journal remaining for this member, as a one-slice spend, or why it cannot take `cents`. */
async function sliceOfLot(db: Db, memberId: string, creditLotId: string, cents: number): Promise<{ slices: CreditLotSlice[] } | { skip: CreditSkipReason }> {
  return (await lotRemaining(db, memberId, creditLotId)) >= cents ? { slices: [{ creditLotId, cents }] } : { skip: "over remaining" };
}

/**
 * R22 (#4517, M5c): credit spent in Xero outside the app, written down from the one lot the note funded.
 * Skipped (`over remaining`) when the journal holds less on that lot for this member than the write-down.
 * `afterGiveBack` is the outcome of the give-back this write-down follows (the converge releases the
 * booking's credit first): a skipped one skips it too (`unjournaled give-back`), so the journal never burns
 * credit it still holds applied to the booking.
 */
export async function postMemberCreditOutsideSpend(
  db: Db,
  context: BookingJournalContext,
  input: {
    memberId: string; memberCreditId: string; creditLotId: string; cents: number; reason: string; actorMemberId?: string | null;
    afterGiveBack?: CreditSkipReason | null;
  } & CreditOrigin,
): Promise<CreditSkipReason | null> {
  const posting = active(context);
  if (!posting || input.cents <= 0) return null;
  if (input.afterGiveBack) return skipped("unjournaled give-back", input.memberCreditId);
  const drawn = await sliceOfLot(db, input.memberId, input.creditLotId, input.cents);
  if ("skip" in drawn) return skipped(drawn.skip, input.memberCreditId);
  await postMemberMoneyEvent(db, posting, planCreditOutsideSpend({
    memberId: input.memberId, memberCreditId: input.memberCreditId, origin: input.origin ?? "XERO", reason: input.reason,
    actorMemberId: input.actorMemberId, slices: drawn.slices,
  }));
  return null;
}

/**
 * Which lots an officer's deduction row takes from, as `reserveNotedCreditDeduction` wrote it: a noted
 * line's own source lot, the lots that carry a converted Xero document, or the member's other lots (no
 * note, no document) in `CREDIT_LOT_USE_ORDER`.
 */
export type CreditDeductionLots =
  | { kind: "lot"; creditLotId: string }
  | { kind: "cash"; xeroCashCreditId: string }
  | { kind: "noteless" };

function deductionLotWhere(lots: CreditDeductionLots): Prisma.MemberCreditWhereInput {
  if (lots.kind === "lot") return { id: lots.creditLotId };
  if (lots.kind === "cash") return { xeroCashCreditId: lots.xeroCashCreditId };
  return { xeroCreditNoteId: null, xeroCashCreditId: null };
}

/**
 * R11 debit (#4517, M5c): one row of an officer's approved deduction, written down from the lots that row
 * names (`CreditDeductionLots`) against its documented counterpart. Skipped when the journal cannot fund it.
 */
export async function postMemberCreditDeduction(
  db: Db,
  context: BookingJournalContext,
  input: { memberId: string; memberCreditId: string; cents: number; lots: CreditDeductionLots; approval: CreditOfficerApproval; reason: string },
): Promise<CreditSkipReason | null> {
  const posting = active(context);
  if (!posting || input.cents <= 0) return null;
  const drawn = slicesFromLots(await lotFacts(db, input.memberId, deductionLotWhere(input.lots)), input.cents);
  if ("skip" in drawn) return skipped(drawn.skip, input.memberCreditId);
  await postMemberMoneyEvent(db, posting, planCreditDeduction({
    memberId: input.memberId, memberCreditId: input.memberCreditId, origin: "OFFICER", reason: input.reason,
    approval: input.approval, slices: drawn.slices,
  }));
  return null;
}

/**
 * Which posted write-downs a reversal undoes: named rows, or every deduction row of one approval request
 * except the named ones, which must add up to `cents` (a cancelled deduction's noteless restore covers its
 * noteless and converted-document rows together, and only the journal still links those rows to the request).
 */
export type CreditWriteDowns =
  | { rowIds: readonly string[] }
  | { memberId: string; approvalRequestId: string; exceptRowIds: readonly string[]; cents: number };

/** The write-down rows' posted batches, or null when the journal never took one of them. */
async function writeDownJournals(db: Db, writeDowns: CreditWriteDowns): Promise<{ rowId: string; journalId: string; reversed: boolean }[] | null> {
  if ("rowIds" in writeDowns) {
    const events = await db.memberMoneyEvent.findMany({
      where: { eventKey: { in: writeDowns.rowIds.map((id) => memberMoneyEventKeys.credit(id)) } },
      select: { eventKey: true, journal: { select: { id: true, reversedBy: { select: { id: true } } } } },
    });
    const journals = new Map(events.map((event) => [event.eventKey, event.journal]));
    const found = writeDowns.rowIds.map((rowId) => ({ rowId, journal: journals.get(memberMoneyEventKeys.credit(rowId)) }));
    if (found.some((row) => !row.journal)) return null;
    return found.map(({ rowId, journal }) => ({ rowId, journalId: journal!.id, reversed: journal!.reversedBy !== null }));
  }
  const lines = await db.memberMoneyLine.findMany({
    where: {
      account: "MEMBER_CREDIT", side: "DEBIT", memberId: writeDowns.memberId,
      AND: [{ evidence: { path: ["deduction"], equals: true } }, { evidence: { path: ["approval", "requestId"], equals: writeDowns.approvalRequestId } }],
      journal: { event: { kind: "ADJUSTMENT" } },
    },
    select: { amountCents: true, journal: { select: { id: true, reversedBy: { select: { id: true } }, event: { select: { eventKey: true } } } } },
  });
  const batches = new Map<string, { rowId: string; journalId: string; reversed: boolean; cents: number }>();
  for (const line of lines) {
    const rowId = line.journal.event.eventKey.slice(CREDIT_EVENT_KEY_PREFIX.length);
    if (writeDowns.exceptRowIds.includes(rowId)) continue;
    const batch = batches.get(line.journal.id) ?? { rowId, journalId: line.journal.id, reversed: line.journal.reversedBy !== null, cents: 0 };
    batch.cents += line.amountCents;
    batches.set(line.journal.id, batch);
  }
  const found = [...batches.values()].sort((a, b) => compareOrdinal(a.rowId, b.rowId));
  return found.reduce((sum, batch) => sum + batch.cents, 0) === writeDowns.cents ? found : null;
}

/**
 * A write-down undone (#4517, M5c): the exact whole-batch reversal of each write-down's posted batch,
 * recorded against the row that undoes them (`writeDownReversalSource`). All or none: a write-down the
 * journal never took skips the lot (`unposted write-down`); one already reversed is not reversed again.
 * A reversal can never return more than its write-down took.
 */
export async function postMemberCreditWriteDownReversal(
  db: Db,
  context: BookingJournalContext,
  input: { restoreRowId: string; writeDowns: CreditWriteDowns; reason: string; actorMemberId?: string | null; origin: MemberMoneyOrigin },
): Promise<CreditSkipReason | null> {
  const posting = active(context);
  if (!posting) return null;
  const journals = await writeDownJournals(db, input.writeDowns);
  if (!journals) return skipped("unposted write-down", input.restoreRowId);
  for (const journal of journals) {
    if (journal.reversed) continue;
    await reverseMemberMoneyJournal(db, posting, {
      reversesJournalId: journal.journalId, origin: input.origin, reason: input.reason, actorMemberId: input.actorMemberId,
      source: writeDownReversalSource(input.restoreRowId, journal.rowId),
    });
  }
  return null;
}

/**
 * An outside spend Xero shows undone (#4517, M5c; design R22: "an undone spend is the exact reverse"). Reverses
 * the newest unreversed R22 batches on this lot, one lot each, only when their totals equal `cents` exactly;
 * anything else is `partial un-spend`, because a reversal is whole and must never return more than was spent.
 */
export async function postMemberCreditOutsideSpendUndo(
  db: Db,
  context: BookingJournalContext,
  input: { memberId: string; restoreRowId: string; creditLotId: string; cents: number; reason: string } & CreditOrigin,
): Promise<CreditSkipReason | null> {
  const posting = active(context);
  if (!posting || input.cents <= 0) return null;
  const lines = await db.memberMoneyLine.findMany({
    where: {
      account: "MEMBER_CREDIT", side: "DEBIT", memberId: input.memberId, creditLotId: input.creditLotId,
      evidence: { path: ["rule"], equals: "R22" }, journal: { reversedBy: null, event: { kind: "ADJUSTMENT" } },
    },
    select: { amountCents: true, journal: { select: { id: true, event: { select: { eventKey: true, recordedAt: true } },
      lines: { where: { account: "MEMBER_CREDIT" }, select: { id: true } } } } },
  });
  // Newest first; a batch that touches another lot is never part of an exact match on this one.
  const batches = lines
    .filter((line) => line.journal.lines.length === 1)
    .sort((a, b) => b.journal.event.recordedAt.getTime() - a.journal.event.recordedAt.getTime() || compareOrdinal(b.journal.id, a.journal.id));
  const chosen: { journalId: string; rowId: string }[] = [];
  let total = 0;
  for (const batch of batches) {
    if (total >= input.cents) break;
    total += batch.amountCents;
    chosen.push({ journalId: batch.journal.id, rowId: batch.journal.event.eventKey.slice(CREDIT_EVENT_KEY_PREFIX.length) });
  }
  if (total !== input.cents) return skipped("partial un-spend", input.restoreRowId);
  for (const batch of chosen) {
    await reverseMemberMoneyJournal(db, posting, {
      reversesJournalId: batch.journalId, origin: input.origin ?? "XERO", reason: input.reason,
      source: writeDownReversalSource(input.restoreRowId, batch.rowId),
    });
  }
  return null;
}

/**
 * D4 for credit (#4517, M5c): after a merge has moved the merged-away member's `MemberCredit` rows to the
 * survivor, under both members' credit-ledger keys, move what the journal still holds on each such lot to
 * the survivor, so the survivor's lot remaining equals the merged-away member's. A lot whose row did not
 * move (none here names it), or that the journal holds nothing on, stays. Applications, give-backs and
 * restores already posted stay on the merged-away member, so their bookings' per-booking nets do not move.
 */
export async function postMemberCreditMergeTransfer(
  tx: Db,
  context: BookingJournalContext,
  input: { fromMemberId: string; toMemberId: string; actorMemberId: string },
): Promise<MemberMoneyPosting | null> {
  // Merge refuses before its transaction while the journal is inactive, as for the receivable transfer.
  if (isBookingJournalInactive(context)) throw new Error("A member merge cannot post its credit transfer while the journal is inactive (#4517).");
  const posted = await tx.memberMoneyEvent.findUnique({
    where: { eventKey: memberMoneyEventKeys.mergeCredit(input.fromMemberId, input.toMemberId) }, select: { id: true },
  });
  if (posted) return null;
  const lines = await tx.memberMoneyLine.groupBy({
    by: ["creditLotId", "side"],
    where: { account: "MEMBER_CREDIT", memberId: input.fromMemberId, creditLotId: { not: null } },
    _sum: { amountCents: true },
  });
  const remaining = new Map<string, number>();
  for (const line of lines) {
    const signed = (line.side === "CREDIT" ? 1 : -1) * (line._sum.amountCents ?? 0);
    remaining.set(line.creditLotId!, (remaining.get(line.creditLotId!) ?? 0) + signed);
  }
  const held = [...remaining].filter(([, cents]) => cents > 0).map(([creditLotId]) => creditLotId);
  if (held.length === 0) return null;
  const moved = await tx.memberCredit.findMany({ where: { id: { in: held }, memberId: input.toMemberId }, select: { id: true } });
  const lots = moved.map((row) => ({ creditLotId: row.id, cents: remaining.get(row.id)! })).sort((a, b) => compareOrdinal(a.creditLotId, b.creditLotId));
  const plan = planCreditMergeTransfer({ ...input, lots });
  return plan ? postMemberMoneyEvent(tx, context, plan) : null;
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
  if (!active(context) || bookingIds.length === 0) return;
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
  if (!active(context)) return;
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

interface CensusRow {
  id: string;
  memberId: string;
  amountCents: number;
  type: CreditType;
  openingCreditBatchId: string | null;
  restoredFromBookingId: string | null;
  approvalRequestId: string | null;
  appliedToBookingId: string | null;
  sourceBookingId: string | null;
  outsideSpendConvergedAt: Date | null;
  requestedById: string | null;
  approvedById: string | null;
  ageUpAdjustment: { id: string } | null;
}

/**
 * A positive adjustment no officer requested: an undone outside spend or a noted deduction's restore (marked,
 * `outsideSpendConvergedAt`), or a noteless deduction's restore (the cancelling officer alone, no request).
 */
function isWriteDownReversalRow(row: CensusRow): boolean {
  if (row.requestedById !== null || row.approvalRequestId !== null) return false;
  return row.outsideSpendConvergedAt !== null || row.approvedById !== null;
}

function classOf(row: CensusRow): CreditRowClass {
  if (row.ageUpAdjustment) return "age-up";
  if (row.openingCreditBatchId) return "opening";
  if (row.restoredFromBookingId) return "restore";
  if (row.type === "BOOKING_APPLIED") return row.amountCents > 0 ? "give-back" : "application";
  if (row.type === "ADMIN_ADJUSTMENT" && row.amountCents > 0) return isWriteDownReversalRow(row) ? "write-down-reversal" : "officer-grant";
  if (row.amountCents < 0) return "write-down";
  return "grant";
}

/**
 * Every credit row with no `credit:<id>` or `credit-restore:<id>` event, and no reversal recorded
 * against it (`writeDownReversalSource`), classed and given the reason the door would skip it today. A row the door would now post was written without one
 * and is not adopted here: its reason is `unposted grant`. A negative opening row whose grant
 * journal is already reversed is omitted; that movement is the reversal, not a missing credit event.
 */
export async function listUnjournaledCreditRows(db: Db): Promise<UnjournaledCreditFinding[]> {
  const rows = await db.memberCredit.findMany({
    select: {
      id: true, memberId: true, amountCents: true, type: true, openingCreditBatchId: true,
      restoredFromBookingId: true, approvalRequestId: true, appliedToBookingId: true, sourceBookingId: true,
      outsideSpendConvergedAt: true, requestedById: true, approvedById: true, ageUpAdjustment: { select: { id: true } },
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
  for (const row of rows) {
    if (!row.openingCreditBatchId || row.amountCents <= 0) continue;
    const key = `${row.memberId}\0${row.openingCreditBatchId}`;
    if (!openingGrantReversed.has(key)) openingGrantReversed.set(key, posted.get(memberMoneyEventKeys.credit(row.id)) === true);
  }
  const cache = emptyReadCache();
  const findings: UnjournaledCreditFinding[] = [];
  for (const row of rows) {
    if (posted.has(memberMoneyEventKeys.credit(row.id)) || posted.has(memberMoneyEventKeys.creditRestore(row.id)) || reversing.has(row.id)) continue;
    const creditClass = classOf(row);
    if (creditClass === "opening" && row.amountCents < 0 && row.openingCreditBatchId
      && openingGrantReversed.get(`${row.memberId}\0${row.openingCreditBatchId}`) === true) continue;
    const reason = await skipReasonForRow(db, row, creditClass, cache);
    findings.push({ creditId: row.id, memberId: row.memberId, class: creditClass, reason });
  }
  return findings;
}

async function skipReasonForRow(db: Db, row: CensusRow, creditClass: CreditRowClass, cache: ReadCache): Promise<CreditSkipReason> {
  if (creditClass === "grant" && row.sourceBookingId) {
    return (await cachedCreditRead(cache.charge, row.sourceBookingId, () => chargeObligationFact(db, row.sourceBookingId!)))
      ? "unposted grant" : "no charge obligation";
  }
  if (creditClass === "application" && row.appliedToBookingId) {
    const drawn = await drawApplication(db, row.memberId, row.appliedToBookingId, -row.amountCents, cache);
    return "skip" in drawn ? drawn.skip : "unposted grant";
  }
  if (creditClass === "give-back" && row.appliedToBookingId) {
    const key = `${row.memberId}\0${row.appliedToBookingId}`;
    const drawn = releasesForGiveBack(
      await cachedCreditRead(cache.open, key, () => openApplications(db, row.memberId, row.appliedToBookingId!)),
      row.amountCents,
      row.memberId,
    );
    return "skip" in drawn ? drawn.skip : "unposted grant";
  }
  if (creditClass === "restore" && row.restoredFromBookingId) {
    const key = `${row.memberId}\0${row.restoredFromBookingId}`;
    const linked = await cachedCreditRead(cache.links, key, () => restoreLinks(db, row.memberId, row.restoredFromBookingId!));
    return "skip" in linked ? linked.skip : "unposted grant";
  }
  // M5c: a reversal is posted only against a write-down the journal took, so one left out never had it.
  if (creditClass === "write-down-reversal") return "unposted write-down";
  if (creditClass === "write-down") {
    const lots = await cachedCreditRead(cache.lots, row.memberId, () => lotFacts(db, row.memberId));
    return lots.reduce((sum, lot) => sum + Math.max(lot.remaining, 0), 0) < -row.amountCents ? "over remaining" : "unposted grant";
  }
  return "unposted grant";
}
