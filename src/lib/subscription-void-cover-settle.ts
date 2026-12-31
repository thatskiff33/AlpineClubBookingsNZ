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
 * stays owed in full, and an officer is told once.
 *
 * WHEN AND HOW (`INV-LOCK-001`, `INV-LOCK-002`). Each writer that can change the
 * answer calls this after its own commit, and the daily membership refresh looks at
 * the whole season. Xero is read with no transaction and no lock open. Only a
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
  type VoidedChargeBooks,
} from "@/lib/member-money/doors";
import { providerAmountToCents } from "@/lib/money-provider-amount";
import { prisma } from "@/lib/prisma";
import { isReplacedByLaterCharge, NEWEST_CLAIM, readCoverCandidates } from "@/lib/subscription-cover-facts";
import { postManualSubscriptionReceiptWhenSettled } from "@/lib/subscription-journal-postings";
import { getAuthenticatedXeroClient } from "@/lib/xero-api-client";
import { LIVE_XERO_DOCUMENT_STATUSES, readInvoiceNow } from "@/lib/xero-hand-made-document";
import { VOIDED_FAMILY_BILL_PART_COVERED_CODE } from "@/lib/xero-operation-error-codes";
import { invoiceShownAs, raiseStandingReviewTask } from "@/lib/xero-primary-invoice-review-task";
import {
  buildSubscriptionInvoiceMatchOptions,
  hasStrongSubscriptionInvoiceMatch,
  type SubscriptionInvoiceMatchOptions,
} from "@/lib/xero-subscription-invoice-match";

/** `unknown` is not "no": it changes nothing. */
type Cover = "covered" | "not-covered" | "unknown";

/** Whether this one invoice, as Xero holds it now, bills this member's subscription for the season. */
// test seam
export function judgeInvoiceCover(
  invoice: Invoice | null | undefined,
  { seasonYear, contactId, match }: { seasonYear: number; contactId: string | null; match: SubscriptionInvoiceMatchOptions },
): Cover {
  if (!invoice?.status || !invoice.type) return "unknown";
  if (invoice.type !== Invoice.TypeEnum.ACCREC || !LIVE_XERO_DOCUMENT_STATUSES.includes(String(invoice.status))) return "not-covered";
  const totalCents = providerAmountToCents(invoice.total);
  const creditedCents = creditNoteCents(invoice);
  if (totalCents === null || creditedCents === null) return "unknown";
  // Credited in full, or for nothing at all.
  if (creditedCents >= totalCents) return "not-covered";
  // A fee code shared with hut or joining fees is not enough: the inbound reconciler's own test.
  if (!hasStrongSubscriptionInvoiceMatch([invoice], seasonYear, match)) return "not-covered";
  // Who a hand-made invoice is for is known only by its contact. One on a parent's says nothing of Sam.
  const onContact = invoice.contact?.contactID;
  if (!contactId || !onContact) return "unknown";
  return onContact === contactId ? "covered" : "not-covered";
}

/** What credit notes took off it. Xero counts applied overpayments and prepayments in `amountCredited` too, and those are money paid. */
function creditNoteCents(invoice: Invoice): number | null {
  const parts = [invoice.amountCredited, ...[...(invoice.overpayments ?? []), ...(invoice.prepayments ?? [])].map((applied) => applied.appliedAmount)].map(providerAmountToCents);
  if (parts.some((cents) => cents === null)) return null;
  const [credited, ...cash] = parts as number[];
  return credited! - cash.reduce((sum, cents) => sum + cents, 0);
}

interface VoidedCharge {
  chargeId: string;
  seasonYear: number;
  invoice: { id: string; number: string | null };
  books: VoidedChargeBooks;
  members: { rowId: string; contactId: string | null; markedByHand: boolean; left: boolean; candidates: readonly string[] }[];
}

/** The Xero side of the answer, read before any transaction. */
interface XeroReadings { match: SubscriptionInvoiceMatchOptions; invoices: ReadonlyMap<string, Invoice | null | undefined> }

/** `kept`: whatever covers them, this bill's debt is not for this rule to clear. */
// test seam
export function judgeChargeCover(charge: Pick<VoidedCharge, "seasonYear" | "books" | "members">, readings: XeroReadings | null): Cover | "part-covered" | "kept" {
  if (charge.books.holdsPayment || charge.members.some((member) => member.markedByHand)) return "kept";
  const each = charge.members.map(({ candidates, contactId, left }): Cover => {
    const judged = candidates.map((id) => (readings ? judgeInvoiceCover(readings.invoices.get(id), { seasonYear: charge.seasonYear, contactId, match: readings.match }) : "unknown"));
    if (judged.includes("covered")) return "covered";
    // Leaving has the app credit the invoice that covered them. A duplicate already cleared does not come back for that.
    if (judged.includes("unknown") || (left && charge.books.state === "cleared")) return "unknown";
    return "not-covered";
  });
  if (each.includes("not-covered")) return each.includes("covered") ? "part-covered" : "not-covered";
  return each.includes("unknown") ? "unknown" : "covered";
}

type Change = "clear" | "restore" | "tell-officer";

function changeDue(charge: VoidedCharge, readings: XeroReadings | null): Change | null {
  const cover = judgeChargeCover(charge, readings);
  if (cover === "unknown") return null;
  if (charge.books.state === "cleared") return cover === "covered" ? null : "restore";
  return cover === "covered" ? "clear" : cover === "part-covered" ? "tell-officer" : null;
}

type Db = Prisma.TransactionClient | PrismaClient;

/** The voided charges this rule may act on, with what the app knows now. Asked again under the locks. */
async function readVoidedCharges(db: Db, where: Prisma.MembershipSubscriptionChargeWhereInput): Promise<VoidedCharge[]> {
  const rows = await db.membershipSubscriptionCharge.findMany({
    // A claim still held is a member whose own check has not released it yet: that check asks again.
    where: { AND: [where, { status: "VOIDED", appOnly: false, coverage: { some: {}, none: { releasedAt: null } } }] },
    orderBy: { id: "asc" },
    select: {
      id: true, seasonYear: true, xeroInvoiceId: true, xeroInvoiceNumber: true,
      coverage: { orderBy: { subscriptionId: "asc" }, select: { subscriptionId: true, subscription: { select: {
        manuallyMarkedPaidAt: true, member: { select: { xeroContactId: true, cancelledAt: true } }, chargeCoverage: NEWEST_CLAIM,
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
      rowId: subscriptionId, contactId: subscription.member.xeroContactId, markedByHand: subscription.manuallyMarkedPaidAt !== null, left: subscription.member.cancelledAt !== null, candidates: candidates.get(subscriptionId)!,
    })),
  }));
}

/** Reads each candidate once for as long as it is kept: a new one asks Xero again. */
function xeroReader() {
  const invoices = new Map<string, Invoice | null | undefined>();
  let match: SubscriptionInvoiceMatchOptions | undefined;
  let session: Awaited<ReturnType<typeof getAuthenticatedXeroClient>> | null | undefined;
  return async (charge: VoidedCharge): Promise<XeroReadings | null> => {
    const wanted = charge.members.flatMap((member) => member.candidates);
    if (wanted.length === 0) return null;
    match ??= await buildSubscriptionInvoiceMatchOptions(await refreshFinancialYearConfig());
    for (const id of wanted) {
      if (invoices.has(id)) continue;
      if (session === undefined) {
        session = await getAuthenticatedXeroClient().catch((err: unknown) => {
          logger.warn({ err }, "Xero could not be asked whether another invoice covers a voided subscription bill; nothing is changed");
          return null;
        });
      }
      invoices.set(id, session === null ? null : await readInvoiceNow(session, id, "settleVoidedSubscriptionCharges"));
    }
    return { match, invoices };
  };
}

/** Makes one change, if it is still due once nothing local can move. */
async function applyChange(charge: VoidedCharge, change: Change, readings: XeroReadings | null): Promise<boolean> {
  const journal = await resolveSubscriptionMoneyPostingContext();
  if (isBookingJournalInactive(journal)) return false;
  const { chargeId } = charge;
  return prisma.$transaction(async (tx) => {
    // Revenue is taken back or put back; a task moves none.
    if (change !== "tell-officer") await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    await lockSubscriptionCharges(tx, [chargeId]);
    const [now] = await readVoidedCharges(tx, { id: chargeId });
    // An invoice linked since Xero was read is not among the readings, so it is not known.
    if (!now || changeDue(now, readings) !== change) return false;
    if (change === "clear") return (await clearCoveredVoidedCharge(tx, journal, { chargeId })) > 0;
    if (change === "tell-officer") {
      await raiseStandingReviewTask(tx, {
        code: VOIDED_FAMILY_BILL_PART_COVERED_CODE, correlationKey: `voided-family-bill-part-covered:${chargeId}`,
        localModel: "MembershipSubscriptionCharge", localId: chargeId, message: partCoveredMessage(now), payload: { seasonYear: now.seasonYear, invoiceId: now.invoice.id },
      });
      return true;
    }
    if ((await restoreClearedVoidedCharge(tx, journal, { chargeId })) === 0) return false;
    // Cash marked by hand while the bill was out of the books had nothing to pay until now.
    const marked = now.members.find((member) => member.markedByHand);
    if (marked) await postManualSubscriptionReceiptWhenSettled(tx, journal, { subscriptionId: marked.rowId, heldChargeIds: [chargeId], marking: false });
    return true;
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);
}

// test seam
export function partCoveredMessage({ invoice, members }: Pick<VoidedCharge, "invoice" | "members">): string {
  return `Voided subscription invoice ${invoiceShownAs(invoice)} was for ${members.length} members. Another invoice covers only some of them for the season, so the app still records the whole bill as owed. `
    + "Check in Xero who the other invoice is for. If it does not cover everyone, bill the members it leaves out in Subscription billing: the new bill replaces the whole of the old debt. "
    + "If it does cover everyone, do not collect the old amount, and do not bill anyone again just to clear it. Then choose Resolve (fixed in Xero).";
}

/** Whether every bill was looked at and Xero answered about every invoice, if only that it holds none. */
async function settleVoidedCharges(where: Prisma.MembershipSubscriptionChargeWhereInput): Promise<boolean> {
  let answered = true;
  try {
    const read = xeroReader();
    for (const charge of await readVoidedCharges(prisma, where)) {
      try {
        const readings = await read(charge);
        if (readings && charge.members.some((member) => member.candidates.some((id) => readings.invoices.get(id) === null))) answered = false;
        const change = changeDue(charge, readings);
        if (!change || !(await applyChange(charge, change, readings))) continue;
        logger.info({ chargeId: charge.chargeId, change }, "Settled a voided subscription bill against the member's other invoices (ALP-1396)");
        if (change === "clear") await restoreIfCoverWent(charge.chargeId);
      } catch (err) {
        answered = false;
        logger.error({ err, chargeId: charge.chargeId }, "Could not settle a voided subscription bill against the member's other invoices; the next membership refresh asks again");
      }
    }
  } catch (err) {
    answered = false;
    logger.error({ err }, "Could not look for voided subscription bills another invoice covers; the next membership refresh asks again");
  }
  return answered;
}

/** The second look: the other invoice, voided, credited or excluded between the first and the clear's commit, found the debt still standing. */
async function restoreIfCoverWent(chargeId: string): Promise<void> {
  const [charge] = await readVoidedCharges(prisma, { id: chargeId });
  if (!charge) return;
  const readings = await xeroReader()(charge);
  if (changeDue(charge, readings) === "restore") await applyChange(charge, "restore", readings);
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
    logger.error({ err, invoiceId }, "Could not find the season rows an invoice covers; the next membership refresh asks again");
  }
}

/** Every voided bill of a season: the daily refresh's look, for a change nothing told the app about. False when Xero did not answer for all of them. */
export const settleVoidedChargesOfSeason = (seasonYear: number): Promise<boolean> => settleVoidedCharges({ seasonYear });
