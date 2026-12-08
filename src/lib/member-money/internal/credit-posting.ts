import type { CreditType, MemberMoneyOrigin, Prisma } from "@prisma/client";
import logger from "../../logger";
import { lockMemberCreditLedger } from "../../member-credit-ledger-lock";
import { compareOrdinal } from "@/lib/ordinal-order";
import { CREDIT_LOT_USE_ORDER } from "../../xero-applied-credit-plan";
import { creditLotWhere } from "../../xero-applied-credit-slice-lookup";
import { memberMoneyApplicationTotals } from "./application-state";
import { readMemberMoneyApplicationState } from "./application-read";
import { readBookingLiveChargeCents } from "./booking-journal-read";
import type { CreditLotSlice, CreditOfficerApproval, CreditRelease, CreditSystemApproval } from "./credit-plan";
import { planCreditApplication, planCreditGiveBack, planCreditGrant, planCreditRestore } from "./credit-plan";
import { isBookingJournalInactive, type BookingJournalContext } from "./journal-activity";
import { CREDIT_EVENT_KEY_PREFIX, memberMoneyEventKeys } from "./keys";
import { MemberMoneyPlanError, type MemberMoneyPostingContext } from "./plan";
import { postMemberMoneyEvent, reverseMemberMoneyJournal } from "./post";

/**
 * THE APP'S CREDIT DOORS (#4517, Ledger M5b). The only production caller of `planCreditGrant`,
 * `planCreditApplication`, `planCreditGiveBack` and `planCreditRestore`. `planCreditOutsideSpend`
 * stays uncalled (M5c). Each door posts only when the engine can take the whole credit row. A skip
 * returns before `postMemberMoneyEvent`, so `credit:<id>` and `credit-restore:<id>` stay unused for
 * the later back-post (M9). A cap refusal is never caught: it rolls the caller's credit write back.
 *
 * Lot slices are this module's, in `CREDIT_LOT_USE_ORDER` (`INV-MONEY-054`). The builders do not order.
 * A restore links each negative `BOOKING_APPLIED` row and no give-back (`INV-MONEY-055`).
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
] as const;
export type CreditSkipReason = (typeof CREDIT_SKIP_REASONS)[number];

/** What kind of credit row a missing event belongs to. `later` is M5c's, not posted here. */
export type CreditRowClass = "opening" | "age-up" | "grant" | "application" | "give-back" | "restore" | "later";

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

async function chargeObligationExists(db: Db, bookingId: string): Promise<boolean> {
  const obligation = await db.memberMoneyObligation.findUnique({
    where: { obligationKey: memberMoneyEventKeys.bookingCharge(bookingId) },
    select: { id: true },
  });
  return obligation !== null;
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

/** The member's spendable lots, oldest first, each with what the journal still holds. */
async function lotFacts(db: Db, memberId: string): Promise<LotFact[]> {
  const lots = await creditRowsInUseOrder(db, journalLotWhere(memberId), { id: true });
  if (lots.length === 0) return [];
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
  return lots.map((lot) => ({ id: lot.id, posted: posted.has(lot.id), remaining: remaining.get(lot.id) ?? 0 }));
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
  if (input.collectedCents + input.applicationCents > input.liveChargeCents) return "over the live charge";
  return null;
}

interface OpenApplication {
  id: string;
  applicationKey: string;
  amountCents: number;
  sourceLineId: string;
  creditLotId: string;
  obligationKey: string;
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
      sourceLine: { select: { id: true, creditLotId: true } },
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
        sourceLineId: application.sourceLine.id, creditLotId: application.sourceLine.creditLotId, obligationKey, rowId,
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

/** Release oldest open applications until `cents` is covered. The last, partial slice sets `keepCents`. */
export function releasesForGiveBack(open: readonly OpenApplication[], cents: number): { releases: CreditRelease[] } | { skip: "over give-back" } {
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

interface AppliedRowLink {
  id: string;
  /** A posted forward application of this member on this booking. A give-back is not one. */
  restorable: boolean;
}

/** Link every negative applying row, or none: one unrestorable row skips the restore. */
export function restoreLinkIds(rows: readonly AppliedRowLink[]): { ids: string[] } | { skip: "unrestorable link" } {
  if (rows.length === 0 || rows.some((row) => !row.restorable)) return { skip: "unrestorable link" };
  return { ids: rows.map((row) => row.id) };
}

async function appliedRowLinks(db: Db, memberId: string, bookingId: string): Promise<AppliedRowLink[]> {
  const rows = await creditRowsInUseOrder(db, {
    memberId, appliedToBookingId: bookingId, type: "BOOKING_APPLIED", amountCents: { lt: 0 },
  }, { id: true });
  if (rows.length === 0) return [];
  const events = await db.memberMoneyEvent.findMany({
    where: { eventKey: { in: rows.map((row) => memberMoneyEventKeys.credit(row.id)) } },
    select: { eventKey: true, kind: true, journal: { select: {
      applications: { where: { reversesApplicationId: { not: null } }, select: { id: true }, take: 1 },
      lines: { where: { account: "MEMBER_CREDIT", side: "DEBIT", bookingId, memberId }, select: { id: true }, take: 1 },
    } } },
  });
  const byKey = new Map(events.map((event) => [event.eventKey, event]));
  return rows.map((row) => {
    const event = byKey.get(memberMoneyEventKeys.credit(row.id));
    const restorable = event?.kind === "CREDIT_APPLICATION"
      && (event.journal?.applications.length ?? 0) === 0
      && (event.journal?.lines.length ?? 0) > 0;
    return { id: row.id, restorable };
  });
}

/** One census walk shares these reads. A door call passes an empty cache. */
interface ReadCache {
  lots: Map<string, Promise<LotFact[]>>;
  giveBack: Map<string, Promise<boolean>>;
  charge: Map<string, Promise<boolean>>;
  collected: Map<string, Promise<number>>;
  live: Map<string, Promise<number>>;
  open: Map<string, Promise<OpenApplication[]>>;
  links: Map<string, Promise<AppliedRowLink[]>>;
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
  if (!(await cachedCreditRead(cache.charge, bookingId, () => chargeObligationExists(db, bookingId)))) return { skip: "no charge obligation" };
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
    | { rule: "R11"; classification: "opening"; approval: CreditOfficerApproval }
    | { rule: "R11"; classification: "age-up"; approval: CreditSystemApproval }
  ),
): Promise<CreditSkipReason | null> {
  const posting = active(context);
  if (!posting || input.cents <= 0) return null;
  if (input.rule === "R09") {
    if (!(await chargeObligationExists(db, input.bookingId))) return skipped("no charge obligation", input.memberCreditId);
    const booking = await bookingPlace(db, input.bookingId);
    await postMemberMoneyEvent(db, posting, planCreditGrant({
      memberId: input.memberId, memberCreditId: input.memberCreditId, cents: input.cents, origin: "APP",
      reason: input.reason, actorMemberId: input.actorMemberId, rule: "R09", booking,
      from: { account: "MEMBER_RECEIVABLE" },
    }));
    return null;
  }
  await postMemberMoneyEvent(db, posting, planCreditGrant({
    memberId: input.memberId, memberCreditId: input.memberCreditId, cents: input.cents,
    origin: input.classification === "age-up" ? "APP" : "OFFICER",
    reason: input.reason, actorMemberId: input.actorMemberId, rule: "R11",
    approval: input.approval, funding: { kind: "GOODWILL" },
    evidence: { classification: input.classification },
  }));
  return null;
}

export async function postMemberCreditApplication(
  db: Db,
  context: BookingJournalContext,
  input: { memberId: string; memberCreditId: string; cents: number; bookingId: string; reason: string; actorMemberId?: string | null },
): Promise<CreditSkipReason | null> {
  const posting = active(context);
  if (!posting || input.cents <= 0) return null;
  const drawn = await drawApplication(db, input.memberId, input.bookingId, input.cents, emptyReadCache());
  if ("skip" in drawn) return skipped(drawn.skip, input.memberCreditId);
  const booking = await bookingPlace(db, input.bookingId);
  await postMemberMoneyEvent(db, posting, planCreditApplication({
    memberId: input.memberId, memberCreditId: input.memberCreditId, origin: "APP", reason: input.reason,
    actorMemberId: input.actorMemberId, booking, obligationKey: memberMoneyEventKeys.bookingCharge(input.bookingId),
    slices: drawn.slices,
  }));
  return null;
}

export async function postMemberCreditGiveBack(
  db: Db,
  context: BookingJournalContext,
  input: { memberId: string; memberCreditId: string; cents: number; bookingId: string; reason: string; actorMemberId?: string | null },
): Promise<CreditSkipReason | null> {
  const posting = active(context);
  if (!posting || input.cents <= 0) return null;
  const drawn = releasesForGiveBack(await openApplications(db, input.memberId, input.bookingId), input.cents);
  if ("skip" in drawn) return skipped(drawn.skip, input.memberCreditId);
  const booking = await bookingPlace(db, input.bookingId);
  await postMemberMoneyEvent(db, posting, planCreditGiveBack({
    memberId: input.memberId, memberCreditId: input.memberCreditId, origin: "APP", reason: input.reason,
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
  const linked = restoreLinkIds(await appliedRowLinks(db, input.memberId, input.bookingId));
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

/** Reverse one posted grant. A grant the journal never recorded is left unused (`unposted grant`). */
export async function postMemberCreditGrantReversal(
  db: Db,
  context: BookingJournalContext,
  input: { memberCreditId: string; reason: string; actorMemberId?: string | null; origin?: MemberMoneyOrigin },
): Promise<CreditSkipReason | null> {
  const posting = active(context);
  if (!posting) return null;
  const event = await db.memberMoneyEvent.findUnique({
    where: { eventKey: memberMoneyEventKeys.credit(input.memberCreditId) },
    select: { origin: true, journal: { select: { id: true, reversedBy: { select: { id: true } } } } },
  });
  if (!event?.journal) return skipped("unposted grant", input.memberCreditId);
  if (event.journal.reversedBy) return null;
  await reverseMemberMoneyJournal(db, posting, {
    reversesJournalId: event.journal.id, origin: input.origin ?? event.origin, reason: input.reason,
    actorMemberId: input.actorMemberId, source: { kind: "CREDIT", id: input.memberCreditId, version: "reversal" },
  });
  return null;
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
  const rows = await creditRowsInUseOrder(db, {
    appliedToBookingId: bookingId, type: "BOOKING_APPLIED", amountCents: { lt: 0 },
  }, { id: true, memberId: true, amountCents: true });
  if (rows.length === 0) return;
  const posted = await db.memberMoneyEvent.findMany({
    where: { eventKey: { in: rows.map((row) => memberMoneyEventKeys.credit(row.id)) } },
    select: { eventKey: true },
  });
  const have = new Set(posted.map((event) => event.eventKey));
  const pending = rows.filter((row) => !have.has(memberMoneyEventKeys.credit(row.id)));
  if (pending.length === 0) return;
  for (const memberId of [...new Set(pending.map((row) => row.memberId))].sort(compareOrdinal)) {
    await lockMemberCreditLedger(memberId, db);
  }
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
  ageUpAdjustment: { id: string } | null;
}

function classOf(row: CensusRow): CreditRowClass {
  if (row.ageUpAdjustment) return "age-up";
  if (row.openingCreditBatchId) return "opening";
  if (row.restoredFromBookingId) return "restore";
  if (row.type === "BOOKING_APPLIED" && row.amountCents < 0) return "application";
  if (row.type === "BOOKING_APPLIED" && row.amountCents > 0) return "give-back";
  if ((row.type === "CANCELLATION_REFUND" || row.type === "BOOKING_MODIFICATION_REFUND") && row.amountCents > 0) return "grant";
  return "later";
}

/**
 * Every credit row with no `credit:<id>` or `credit-restore:<id>` event, classed and given the
 * reason the door would skip it today. A row the door would now post was written without one
 * and is not adopted here: its reason is `unposted grant`. A negative opening row whose grant
 * journal is already reversed is omitted; that movement is the reversal, not a missing credit event.
 */
export async function listUnjournaledCreditRows(db: Db): Promise<UnjournaledCreditFinding[]> {
  const rows = await db.memberCredit.findMany({
    select: {
      id: true, memberId: true, amountCents: true, type: true, openingCreditBatchId: true,
      restoredFromBookingId: true, approvalRequestId: true, appliedToBookingId: true, sourceBookingId: true,
      outsideSpendConvergedAt: true, ageUpAdjustment: { select: { id: true } },
    },
  });
  const keys = rows.flatMap((row) => [memberMoneyEventKeys.credit(row.id), memberMoneyEventKeys.creditRestore(row.id)]);
  const events = keys.length === 0 ? [] : await db.memberMoneyEvent.findMany({
    where: { eventKey: { in: keys } },
    select: { eventKey: true, journal: { select: { reversedBy: { select: { id: true } } } } },
  });
  const posted = new Map(events.map((event) => [event.eventKey, event.journal?.reversedBy != null]));
  const openingGrantReversed = new Map<string, boolean>();
  for (const row of rows) {
    if (!row.openingCreditBatchId || row.amountCents <= 0) continue;
    const key = `${row.memberId}\0${row.openingCreditBatchId}`;
    if (!openingGrantReversed.has(key)) openingGrantReversed.set(key, posted.get(memberMoneyEventKeys.credit(row.id)) === true);
  }
  const cache = emptyReadCache();
  const findings: UnjournaledCreditFinding[] = [];
  for (const row of rows) {
    if (posted.has(memberMoneyEventKeys.credit(row.id)) || posted.has(memberMoneyEventKeys.creditRestore(row.id))) continue;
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
    return (await cachedCreditRead(cache.charge, row.sourceBookingId, () => chargeObligationExists(db, row.sourceBookingId!)))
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
    );
    return "skip" in drawn ? drawn.skip : "unposted grant";
  }
  if (creditClass === "restore" && row.restoredFromBookingId) {
    const key = `${row.memberId}\0${row.restoredFromBookingId}`;
    const linked = restoreLinkIds(await cachedCreditRead(cache.links, key, () => appliedRowLinks(db, row.memberId, row.restoredFromBookingId!)));
    return "skip" in linked ? linked.skip : "unposted grant";
  }
  return "unposted grant";
}
