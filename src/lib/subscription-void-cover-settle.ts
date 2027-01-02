/**
 * A VOIDED SUBSCRIPTION BILL ANOTHER INVOICE COVERS (ALP-1396, `INV-MONEY-062`;
 * owner decision, 31 Dec 2026). Sam is on the family's $300 invoice and a $115 one
 * was raised for him by mistake. An officer voids the $115 in Xero. A void alone
 * leaves the debt standing (10 Nov 2026), and the $300 stops a new bill replacing
 * it, so without this he would owe $115 for good. The debt is taken out of the
 * journal when EVERY member the voided bill covered has another live or paid
 * invoice for the season, and comes back, once, when one of them no longer has.
 *
 * DOUBT KEEPS THE DEBT. Holding a bill back (`findOtherLiveInvoices`) treats an
 * unreadable invoice as live; here it proves nothing. The app's own records only
 * name candidates (`readCoverCandidates`), and each is read in Xero as it is now.
 * There are three answers: covered clears; not covered keeps the debt, or brings it
 * back; not known changes nothing. Amounts are never compared.
 *
 * NEVER CLEARED: a bill holding any payment, one a covered member is marked paid by
 * hand on, one billed in the app only, one with a claim not yet released, one a
 * later bill replaced, and one from before Ledger M7. A family only partly covered
 * stays owed in full, and an officer is told (`subscription-part-covered-task.ts`).
 *
 * WHEN AND HOW (`INV-LOCK-001`, `INV-LOCK-002`). Each writer that can change the
 * answer calls this after its own commit, and the daily membership refresh looks at
 * the whole season, after every member. Only that look tells an officer, so nobody is
 * told of a family whose next member is about to be covered; it also closes a task that
 * no longer asks for anything. Xero is read with no transaction and no lock open. Only a
 * change that is due opens one: `lock(1)`, because revenue is taken back, then the
 * charge's row, then every local fact again. Xero cannot be held still, so after a
 * clear commits it is read once more, and the debt comes back if the cover went
 * meanwhile. Nothing here throws: the caller's own work is done.
 */
import { Prisma, type PrismaClient } from "@prisma/client";
import { Invoice } from "xero-node";

import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { refreshFinancialYearConfig } from "@/lib/financial-year-server";
import logger from "@/lib/logger";
import {
  clearCoveredVoidedCharge,
  isBookingJournalInactive,
  lockSubscriptionCharges,
  resolveSubscriptionMoneyPostingContext,
  restoreClearedVoidedCharge,
  voidedChargeBooks,
  type BookingJournalContext,
  type VoidedChargeBooks,
} from "@/lib/member-money/doors";
import { prisma } from "@/lib/prisma";
import { isReplacedByLaterCharge, NEWEST_CLAIM, readCoverCandidates, VOIDED_XERO_BILL } from "@/lib/subscription-cover-facts";
import { postManualSubscriptionReceiptWhenSettled } from "@/lib/subscription-journal-postings";
import { chargesWithOpenPartCoveredTask, closePartCoveredTasks, raisePartCoveredTask } from "@/lib/subscription-part-covered-task";
import { getAuthenticatedXeroClient, xeroCallsArePaused } from "@/lib/xero-api-client";
import { membershipFeeInvoices } from "@/lib/xero-booking-invoice-reference";
import { LIVE_XERO_DOCUMENT_STATUSES, readInvoiceNow } from "@/lib/xero-hand-made-document";
import {
  buildSubscriptionInvoiceMatchOptions,
  hasStrongSubscriptionInvoiceMatch,
  isCreditedInFull,
  type SubscriptionInvoiceMatchOptions,
} from "@/lib/xero-subscription-invoice-match";
import type { VoidedBillsToAskAgain } from "@/lib/xero-sync-cursors";

/** `unknown` is not "no": it changes nothing. */
type Cover = "covered" | "not-covered" | "unknown";

/** Whether this one invoice, as Xero holds it now, bills this member's subscription for the season. */
// test seam
export function judgeInvoiceCover(
  invoice: Invoice | null | undefined,
  { seasonYear, contactId, match, raisedByApp = false }: { seasonYear: number; contactId: string | null; match: SubscriptionInvoiceMatchOptions; raisedByApp?: boolean },
): Cover {
  if (!invoice?.status || !invoice.type) return "unknown";
  if (invoice.type !== Invoice.TypeEnum.ACCREC || !LIVE_XERO_DOCUMENT_STATUSES.includes(String(invoice.status))) return "not-covered";
  // Its reference says the app raised it for a charge, or a joining fee: whoever's contact it is on, it is not for this member (`readCoverCandidates`).
  if (raisedByApp) return "not-covered";
  const creditedInFull = isCreditedInFull(invoice);
  if (creditedInFull === null) return "unknown";
  if (creditedInFull) return "not-covered";
  // A fee code shared with hut or joining fees is not enough: the inbound reconciler's own test.
  if (!hasStrongSubscriptionInvoiceMatch([invoice], seasonYear, match)) return "not-covered";
  // Who a hand-made invoice is for is known only by its contact. One on a parent's says nothing of Sam.
  const onContact = invoice.contact?.contactID;
  if (!contactId || !onContact) return "unknown";
  return onContact === contactId ? "covered" : "not-covered";
}

interface VoidedCharge {
  chargeId: string;
  seasonYear: number;
  invoice: { id: string; number: string | null };
  books: VoidedChargeBooks;
  members: { rowId: string; memberId: string; contactId: string | null; markedByHand: boolean; left: boolean; candidates: readonly string[] }[];
}

/** The Xero side of the answer, read before any transaction. */
export type CoverReadings = XeroReadings;
interface XeroReadings {
  match: SubscriptionInvoiceMatchOptions;
  /** Null where Xero did not answer, undefined where it holds none; an id never asked about has no entry. */
  invoices: ReadonlyMap<string, Invoice | null | undefined>;
  /** Those the app raised itself, by id. */
  raisedByApp: ReadonlySet<string>;
}
type JudgedCharge = Pick<VoidedCharge, "seasonYear" | "books"> & { members: Omit<VoidedCharge["members"][number], "memberId">[] };

/** Whatever covers them, this bill's debt is not for this rule to clear, so nothing Xero says matters. */
const isKept = ({ books, members }: JudgedCharge): boolean => books.holdsPayment || members.some((member) => member.markedByHand);

/** The answer for each member the bill covered, in their order. */
function coverOfEach(charge: JudgedCharge, readings: XeroReadings | null): Cover[] {
  return charge.members.map(({ candidates, contactId, left }): Cover => {
    const judged = candidates.map((id) => (readings
      ? judgeInvoiceCover(readings.invoices.get(id), { seasonYear: charge.seasonYear, contactId, match: readings.match, raisedByApp: readings.raisedByApp.has(id) }) : "unknown"));
    if (judged.includes("covered")) return "covered";
    // Leaving has the app credit the invoice that covered them. A duplicate already cleared does not come back for that.
    if (judged.includes("unknown") || (left && charge.books.state === "cleared")) return "unknown";
    return "not-covered";
  });
}

// test seam
export function judgeChargeCover(charge: JudgedCharge, readings: XeroReadings | null): Cover | "part-covered" | "kept" {
  if (isKept(charge)) return "kept";
  const each = coverOfEach(charge, readings);
  if (each.includes("not-covered")) return each.includes("covered") ? "part-covered" : "not-covered";
  return each.includes("unknown") ? "unknown" : "covered";
}

type Change = "clear" | "restore" | "tell-officer" | "close-task";
/** Those that move no money: only the season's look makes them. */
const isTaskOnly = (change: Change) => change === "tell-officer" || change === "close-task";

/** Members still with the club that no other invoice covers: those an officer can do something for. */
const missingOf = (charge: VoidedCharge, readings: XeroReadings | null): number =>
  coverOfEach(charge, readings).filter((cover, index) => cover === "not-covered" && !charge.members[index]!.left).length;

/** `taskOpen`: an officer has the part-covered task for this bill, so it may have to be closed. */
function changeDue(charge: VoidedCharge, readings: XeroReadings | null, taskOpen = false): Change | null {
  const cover = judgeChargeCover(charge, readings);
  if (cover === "unknown") return null;
  if (charge.books.state === "cleared") return cover === "covered" ? null : "restore";
  if (cover === "covered") return "clear";
  if (cover === "part-covered" && missingOf(charge, readings) > 0) return "tell-officer";
  // A definite answer only: with one of them not known, the task may still be right.
  return taskOpen && (cover === "kept" || !coverOfEach(charge, readings).includes("unknown")) ? "close-task" : null;
}

type Db = Prisma.TransactionClient | PrismaClient;

const candidatesOf = (charge: VoidedCharge): string[] => [...new Set(charge.members.flatMap((member) => member.candidates))];

/** The voided charges this rule may act on, with what the app knows now. Asked again under the locks. */
async function readVoidedCharges(db: Db, where: Prisma.MembershipSubscriptionChargeWhereInput): Promise<VoidedCharge[]> {
  const rows = await db.membershipSubscriptionCharge.findMany({
    // A claim still held is a member whose own check has not released it yet: that check asks again.
    where: { AND: [where, { ...VOIDED_XERO_BILL, coverage: { some: {}, none: { releasedAt: null } } }] },
    orderBy: { id: "asc" },
    select: {
      id: true, seasonYear: true, xeroInvoiceId: true, xeroInvoiceNumber: true,
      coverage: { orderBy: { subscriptionId: "asc" }, select: { subscriptionId: true, subscription: { select: {
        memberId: true, manuallyMarkedPaidAt: true, member: { select: { xeroContactId: true, cancelledAt: true } }, chargeCoverage: NEWEST_CLAIM,
      } } } },
    },
  });
  const standing = rows.filter((row) => !isReplacedByLaterCharge(row));
  if (standing.length === 0) return [];
  const books = await voidedChargeBooks(db, standing.map((row) => row.id));
  const found = standing.filter((row) => books.has(row.id));
  const candidates = await readCoverCandidates(db, found.flatMap((row) => row.coverage.map((covered) => covered.subscriptionId)));
  return found.map((row) => ({
    chargeId: row.id, seasonYear: row.seasonYear, invoice: { id: row.xeroInvoiceId ?? row.id, number: row.xeroInvoiceNumber }, books: books.get(row.id)!,
    members: row.coverage.map(({ subscriptionId, subscription }) => ({
      rowId: subscriptionId, memberId: subscription.memberId, contactId: subscription.member.xeroContactId, markedByHand: subscription.manuallyMarkedPaidAt !== null, left: subscription.member.cancelledAt !== null, candidates: candidates.get(subscriptionId)!,
    })),
  }));
}

interface SeasonLook {
  /** Runs before each request, which is sent once and not repeated. */
  pause: () => Promise<void>;
  /** Members whose own check has just failed: what covers them is not linked yet, so an officer's task about their bill waits for another day. */
  uncheckedMemberIds?: readonly string[];
}

/** Reads each candidate once for as long as it is kept: a new one asks Xero again. */
function xeroReader(season: SeasonLook | null) {
  const invoices = new Map<string, Invoice | null | undefined>();
  const raisedByApp = new Set<string>();
  let match: SubscriptionInvoiceMatchOptions | undefined;
  let session: Awaited<ReturnType<typeof getAuthenticatedXeroClient>> | null | undefined;
  /** With `askFirst`, those are asked before the rest, and if one is still not answered the rest are left alone. */
  return async (charge: VoidedCharge, askFirst: readonly string[] = []): Promise<XeroReadings | null> => {
    const all = candidatesOf(charge);
    if (all.length === 0 || isKept(charge)) return null;
    const first = all.filter((id) => askFirst.includes(id));
    match ??= await buildSubscriptionInvoiceMatchOptions(await refreshFinancialYearConfig());
    for (const id of [...first, ...all.filter((one) => !first.includes(one))]) {
      if (!first.includes(id) && first.some((asked) => invoices.get(asked) === null)) break;
      if (invoices.has(id)) continue;
      if (session === undefined) {
        session = await getAuthenticatedXeroClient().catch((err: unknown) => {
          logger.warn({ err }, "Xero could not be asked whether another invoice covers a voided subscription bill; nothing is changed");
          return null;
        });
      }
      // Nothing is sent while the app is resting its calls, so nothing is waited for.
      const reachable = session !== null && !xeroCallsArePaused();
      if (reachable) await season?.pause();
      const invoice = reachable ? await readInvoiceNow(session!, id, "settleVoidedSubscriptionCharges", { once: season !== null }) : null;
      invoices.set(id, invoice);
      // A link holds no reference, so whose invoice it is can only be asked now.
      if (invoice && (await membershipFeeInvoices([invoice])).size > 0) raisedByApp.add(id);
    }
    return { match, invoices, raisedByApp };
  };
}

/** Makes one change, if it is still due once nothing local can move. */
async function applyChange(charge: VoidedCharge, change: Change, readings: XeroReadings | null): Promise<boolean> {
  const journal = await resolveSubscriptionMoneyPostingContext();
  if (isBookingJournalInactive(journal)) return false;
  return prisma.$transaction((tx) => settleVoidedChargeIn(tx, journal, charge.chargeId, change, readings), LOCK1_HOLDER_TRANSACTION_BUDGET);
}

/** The body of that transaction: its locks, every local fact again, then the one change if it is still the one due. */
async function settleVoidedChargeIn(tx: Prisma.TransactionClient, journal: BookingJournalContext, chargeId: string, change: Change, readings: XeroReadings | null): Promise<boolean> {
  // Revenue is taken back or put back; a task moves none.
  if (!isTaskOnly(change)) await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
  await lockSubscriptionCharges(tx, [chargeId]);
  const [now] = await readVoidedCharges(tx, { id: chargeId });
  // An invoice linked since Xero was read is not among the readings, so it is not known.
  if (!now || changeDue(now, readings, change === "close-task") !== change) return false;
  if (change === "tell-officer") return raisePartCoveredTask(tx, { ...now, missing: missingOf(now, readings) });
  if (change === "close-task") {
    await closePartCoveredTasks(tx, [chargeId], "this is no longer a bill that another invoice covers only in part, with someone still in the club left out.");
    return true;
  }
  if (change === "clear") {
    if ((await clearCoveredVoidedCharge(tx, journal, { chargeId })) === 0) return false;
    await closePartCoveredTasks(tx, [chargeId], "another invoice now covers everyone on this bill, so it is no longer owed.");
    return true;
  }
  if ((await restoreClearedVoidedCharge(tx, journal, { chargeId })) === 0) return false;
  // Cash marked by hand while the bill was out of the books had nothing to pay until now.
  const marked = now.members.find((member) => member.markedByHand);
  if (marked) await postManualSubscriptionReceiptWhenSettled(tx, journal, { subscriptionId: marked.rowId, heldChargeIds: [chargeId], marking: false });
  return true;
}

/**
 * The member-money trial run's way in (#4521): the money change due on one voided
 * bill, judged by this rule from invoices that were read before the transaction
 * opened, and made by the body the live check runs. It moves money only: an
 * officer's task is never raised or closed for a bill it leaves alone. An invoice
 * with no entry among `invoices` is not known, so the debt stays. The caller holds
 * `lock(1)`, then the charge's row.
 */
export async function settleVoidedChargeFromReadIn(tx: Prisma.TransactionClient, journal: BookingJournalContext, chargeId: string, readings: CoverReadings): Promise<"clear" | "restore" | null> {
  const [charge] = await readVoidedCharges(tx, { id: chargeId });
  const change = charge ? changeDue(charge, readings) : null;
  if (!change || isTaskOnly(change)) return null;
  return (await settleVoidedChargeIn(tx, journal, chargeId, change, readings)) ? change : null;
}

/** What invoices read earlier say, ready for the rule: which the app raised itself, and the club's way of telling a subscription invoice. `yearEndMonth` is given, because looking it up can ask Xero: no provider is asked. */
export async function coverReadingsOf(invoices: ReadonlyMap<string, Invoice | null | undefined>, yearEndMonth: number): Promise<CoverReadings> {
  const match = await buildSubscriptionInvoiceMatchOptions(yearEndMonth);
  const read = [...invoices.values()].flatMap((invoice) => invoice ?? []);
  const raised = await membershipFeeInvoices(read);
  return { match, invoices, raisedByApp: new Set(read.flatMap((invoice) => (raised.has(invoice) && invoice.invoiceID ? [invoice.invoiceID] : []))) };
}

/** The invoices Xero gave no answer for where the answer could still change what is done. */
function awaited(charge: VoidedCharge, readings: XeroReadings | null): string[] {
  if (!readings || isKept(charge)) return [];
  const each = coverOfEach(charge, readings);
  return charge.members.flatMap(({ candidates }, index) => (each[index] === "unknown" ? candidates.filter((id) => readings.invoices.get(id) === null) : []));
}

/** One bill, looked at and settled. Returns the invoices to ask Xero about again. */
async function settleOne(charge: VoidedCharge, read: ReturnType<typeof xeroReader>, season: SeasonLook | null, askFirst: readonly string[], taskOpen: boolean): Promise<string[]> {
  const readings = await read(charge, askFirst);
  const change = changeDue(charge, readings, taskOpen);
  // Only the season's look touches an officer's task, once every member of the bill has been checked.
  const everyoneChecked = season !== null && !charge.members.some(({ memberId }) => season.uncheckedMemberIds?.includes(memberId));
  if (!change || (isTaskOnly(change) && !everyoneChecked) || !(await applyChange(charge, change, readings))) return awaited(charge, readings);
  logger.info({ chargeId: charge.chargeId, change }, "Settled a voided subscription bill against the member's other invoices (ALP-1396)");
  if (change !== "clear") return awaited(charge, readings);
  // The second look: the other invoice, voided, credited or excluded between the first and the clear's commit, found the debt still standing.
  const [cleared] = await readVoidedCharges(prisma, { id: charge.chargeId });
  if (!cleared) return [];
  const now = await xeroReader(season)(cleared);
  if (changeDue(cleared, now) === "restore") await applyChange(cleared, "restore", now);
  return awaited(cleared, now);
}

/** How often a day one bill's unanswered invoices are asked for: the season's look, then the next refreshes. */
const LOOKS_A_DAY = 4;

/** Looks at each bill found. Null when the bills could not be read; else those to look at again, a bill whose own change failed included. */
async function settleVoidedCharges(where: Prisma.MembershipSubscriptionChargeWhereInput, season: SeasonLook | null = null, askAgain: VoidedBillsToAskAgain = {}): Promise<VoidedBillsToAskAgain | null> {
  // A look at the season that could not be finished is made again by the next refresh. Any other is not: the day's look may be done.
  const nextLook = season ? "the next membership refresh asks again" : "the season's next daily look asks again";
  try {
    const read = xeroReader(season);
    const left: Record<string, VoidedBillsToAskAgain[string]> = {};
    const charges = await readVoidedCharges(prisma, where);
    const withTask = season ? await chargesWithOpenPartCoveredTask(prisma, charges.map(({ chargeId }) => chargeId)) : new Set<string>();
    for (const charge of charges) {
      const { asked, invoiceIds } = askAgain[charge.chargeId] ?? { asked: 0, invoiceIds: [] };
      let waitingFor: readonly string[] | null;
      try {
        waitingFor = await settleOne(charge, read, season, invoiceIds, withTask.has(charge.chargeId));
        if (waitingFor.length === 0) continue;
      } catch (err) {
        waitingFor = [];
        logger.error({ err, chargeId: charge.chargeId }, `Could not settle a voided subscription bill against the member's other invoices; ${nextLook}`);
      }
      // A look the app itself held back sent nothing, so it is not one of the day's.
      const times = xeroCallsArePaused() ? asked : asked + 1;
      if (times < LOOKS_A_DAY) left[charge.chargeId] = { asked: times, invoiceIds: waitingFor };
      else logger.warn({ chargeId: charge.chargeId, invoiceIds: waitingFor }, "Xero has not answered about an invoice that may cover a voided subscription bill; it is asked again tomorrow");
    }
    return left;
  } catch (err) {
    logger.error({ err }, `Could not look for voided subscription bills another invoice covers; ${nextLook}`);
    return null;
  }
}

/** After anything changed one member's season row, its links or its hand mark. */
export async function settleVoidedChargesOfRow(row: { id: string } | { memberId: string; seasonYear: number }): Promise<void> {
  await settleVoidedCharges({ coverage: { some: { subscription: row } } });
}

/** After Xero reported a change to an invoice that any season row names, or did. */
export async function settleVoidedChargesOnInvoice(invoiceId: string): Promise<void> {
  try {
    const links = await prisma.xeroObjectLink.findMany({ where: { localModel: "MemberSubscription", xeroObjectId: invoiceId }, select: { localId: true } });
    await settleVoidedCharges({ coverage: { some: { subscription: { OR: [{ xeroInvoiceId: invoiceId }, { id: { in: links.map((link) => link.localId) } }] } } } });
  } catch (err) {
    logger.error({ err, invoiceId }, "Could not find the season rows an invoice covers; the season's next daily look asks again");
  }
}

/**
 * The daily refresh's look, for a change nothing told the app about: every voided bill
 * of the season, or, given what an earlier look today returned, only those bills, each
 * starting with the invoices Xero did not answer about. Null when the bills could not
 * be read, so the look is still to be made.
 *
 * WHAT IT ASKS OF XERO. One request a day for each covering invoice, and one more when
 * its bill is cleared. An invoice Xero does not answer about is asked for four times a
 * day at most, however many refreshes there are, and the rest are left alone unless it
 * answers and their own bill then needs them.
 */
export async function settleVoidedChargesOfSeason(seasonYear: number, look: SeasonLook & { askAgain?: VoidedBillsToAskAgain }): Promise<VoidedBillsToAskAgain | null> {
  const { askAgain } = look;
  return settleVoidedCharges({ seasonYear, ...(askAgain ? { id: { in: Object.keys(askAgain) } } : {}) }, look, askAgain);
}
