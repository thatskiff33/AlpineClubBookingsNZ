/**
 * #5466: WHICH REFUNDED TOTALS THE SHARED-NOTE RULE CHANGES - a read-only
 * report for the owner, run after the release that carries the rule. A note
 * two payments reach counts once (`shared-note-owner.ts`): an edit's note is
 * the money of the booking it was raised for, paid by card or bank alike (D1),
 * and only what that booking has already given back counts on the payment whose
 * invoice the note paid (D2, owner decision of 30 Dec 2026); and one test
 * decides whether a payment's rows count a note (`countedNoteRowsCents`). A
 * stored total moves to the new figure at the payment's next recount.
 *
 * For each candidate payment it decides the figure three times from the links
 * as they are now - under the rule before #5466, under the card rule of 2 Dec
 * 2026 (a card payment's note moved to the other booking whenever its own
 * total could not show it) and under the rule now
 * (`decideLinkedRefundedTotalCents` with `rule`, then
 * `decideXeroRefundedColumns`: the clamp, the card floor and cap, the
 * bank-transfer floor) - and lists those where an earlier rule differs from
 * the rule now, with all three and the stored one. So it lists every payment
 * the rule changes whether or not a recount since the deploy has already
 * written the new figure. The figures start from the stored total where a
 * floor reads it (a card's raise-only floor), so a card total a recount
 * already raised can read the same under each.
 *
 * Apart from those, and whether or not any total differs, it lists each note
 * to CHECK BY HAND: a card booking's note still paying another booking's
 * invoice, an older one included, while that card booking has also given money
 * back. If some of it was the note's own money, the member has had it twice:
 * the app itself refunded the card for a price cut and raised a note too before
 * release 0.14.0 (#3993), and a treasurer can by hand. The report does not decide:
 * an ordinary cancellation refund or account credit is listed too, so an entry
 * is a question for the treasurer, never a finding.
 *
 * And each such note still OPEN: a card booking's edit note not all used on an
 * invoice, while that booking has given money back. The app left its notes from
 * before 0.14.0 so. Nobody has had anything twice yet; spending it later would.
 *
 * Candidates: every payment with both a refund row and an account-credit row
 * for one note, and every payment an edit's note reaches - its anchor, each
 * payment with a row for it, and each whose invoice carries its allocation -
 * where it reaches more than its anchor alone.
 *
 * Reads only: no write, no lock, no Xero call, no alert sent (the floors'
 * alerts are returned and dropped). Changing a stored total is the owner's
 * decision, never this report's.
 */
import { PaymentSource } from "@prisma/client";
import { COUNTED_NOTE_ROLES } from "@/lib/xero-account-credit-note-reading";
import { MODIFICATION_CREDIT_NOTE_ROLE } from "@/lib/xero-booking-credit-note-link-roles";
import { asRecord, readNumber, readString } from "@/lib/xero-json";
import { isIncludedRefundCreditNoteStatus } from "@/lib/xero-refund-note-status";
import { distinctClearingAllocations } from "@/lib/xero-clearing-allocations";
import { organiserChildRefundedCents } from "@/lib/organiser-child-refund";
import { prisma } from "@/lib/prisma";
import { getClubFormat } from "@/lib/club-format-settings";
import { formatCents } from "@/lib/utils";
import { noCashModificationNoteIds } from "@/lib/xero-inbound/account-credit-modification-notes";
import { getRefundContributionCentsFromCreditNoteMetadata, sumAppliedCentsByCreditNote } from "@/lib/xero-inbound/amounts";
import { paymentsOfInvoices } from "@/lib/xero-inbound/bank-transfer-payment-of-invoice";
import { type AnchorSharedNotes, decideLinkedRefundedTotalCents, readAnchorSharedNotes, type SharedNoteRule } from "@/lib/xero-inbound/linked-refunded-total";
import { readNoteAllocationLinks, readNoteOwners } from "@/lib/xero-inbound/shared-note-owner";
import { decideXeroRefundedColumns } from "@/lib/xero-inbound/xero-refunded-columns";

/** A booking edit's note that pays another booking's invoice now: A's money, spent on B. */
export type SharedNoteUse = {
  creditNoteId: string;
  /** A: the payment of the booking the note was raised for. */
  anchorPaymentId: string;
  anchorBookingId: string;
  anchorSource: string;
  /** The cents of the note that pay other bookings' invoices now. */
  sharedCents: number;
  /** What A has given back: card refunds, account credit and hand-backs; null where A was paid by bank transfer. */
  anchorGivenBackCents: number | null;
  /** B: each payment whose invoice the note pays, and how much of it. */
  recipients: Array<{ paymentId: string; cents: number }>;
};

export type SharedNoteOwnerChange = {
  paymentId: string;
  bookingId: string;
  source: string;
  storedRefundedCents: number;
  oldRuleRefundedCents: number;
  /** Under the card rule of 2 Dec 2026, which the owner replaced on 30 Dec 2026. */
  previousCardRuleRefundedCents: number;
  newRuleRefundedCents: number;
  storedStatus: string;
  oldRuleStatus: string;
  previousCardRuleStatus: string;
  newRuleStatus: string;
  creditNoteIds: string[];
  /** The shared notes this payment is A or B of. */
  sharedNotes: SharedNoteUse[];
};

export type SharedNoteOwnerReport = {
  candidates: number;
  changes: SharedNoteOwnerChange[];
  /** Notes whose money may have gone back twice; for a person to check, never proven here. */
  possibleDoubleReturns: SharedNoteUse[];
  /** Notes with something left to spend in Xero, whose card booking has already given money back. */
  openNotes: OpenEditNote[];
};

/** A card booking's edit note not all used in Xero, by the app's own record of it. */
export type OpenEditNote = {
  creditNoteId: string;
  anchorPaymentId: string;
  anchorBookingId: string;
  anchorGivenBackCents: number;
  /** What is left to spend; null where the app never recorded the note's amount. */
  openCents: number | null;
};

/** Notes read a chunk at a time, so one statement never names thousands. */
const CHUNK = 200;

/** The candidate payments, each with the notes that make it one. */
async function candidatePayments(): Promise<Map<string, Set<string>>> {
  const byPayment = new Map<string, Set<string>>();
  const add = (paymentId: string, creditNoteId: string) => byPayment.set(paymentId, (byPayment.get(paymentId) ?? new Set<string>()).add(creditNoteId));

  const directRows = await prisma.xeroObjectLink.findMany({
    where: { localModel: "Payment", xeroObjectType: "CREDIT_NOTE", role: { in: [...COUNTED_NOTE_ROLES] } },
    select: { localId: true, xeroObjectId: true, role: true },
  });
  // A payment with both rows for one note: the one counting test now reads them together.
  const rolesByPaymentNote = new Map<string, Set<string>>();
  for (const row of directRows) {
    const key = `${row.localId}|${row.xeroObjectId}`;
    rolesByPaymentNote.set(key, (rolesByPaymentNote.get(key) ?? new Set<string>()).add(row.role));
  }
  for (const [key, roles] of rolesByPaymentNote) {
    const [paymentId, creditNoteId] = key.split("|") as [string, string];
    if (roles.size > 1) add(paymentId, creditNoteId);
  }

  // Every edit's note: the payments it reaches, where that is more than its anchor alone.
  const editNoteIds = [
    ...new Set(
      (
        await prisma.xeroObjectLink.findMany({
          where: { xeroObjectType: "CREDIT_NOTE", role: MODIFICATION_CREDIT_NOTE_ROLE, active: true },
          select: { xeroObjectId: true },
        })
      ).map((link) => link.xeroObjectId),
    ),
  ].sort();
  for (let start = 0; start < editNoteIds.length; start += CHUNK) {
    const noteIds = editNoteIds.slice(start, start + CHUNK);
    const owners = await readNoteOwners(noteIds, prisma);
    const allocations = (await readNoteAllocationLinks(noteIds, prisma)).flatMap((link) => {
      const metadata = asRecord(link.metadata);
      const invoiceId = readString(metadata?.invoiceId);
      const creditNoteId = readString(metadata?.creditNoteId);
      return invoiceId && creditNoteId ? [{ invoiceId, creditNoteId }] : [];
    });
    // The payment each invoice names, an older invoice's transfer included: the wider set, so no changed payment is missed.
    const named = await paymentsOfInvoices(allocations.map((entry) => entry.invoiceId), prisma, { decisionInvoiceOnly: false });
    for (const creditNoteId of noteIds) {
      const anchor = owners.get(creditNoteId)?.anchorPaymentId;
      const reached = new Set<string>([
        ...(anchor ? [anchor] : []),
        ...directRows.filter((row) => row.xeroObjectId === creditNoteId).map((row) => row.localId),
        ...allocations
          .filter((entry) => entry.creditNoteId === creditNoteId)
          .flatMap((entry) => named.get(entry.invoiceId) ?? []),
      ]);
      if (reached.size > 1 || (reached.size === 1 && !reached.has(anchor ?? ""))) for (const paymentId of reached) add(paymentId, creditNoteId);
    }
  }
  return byPayment;
}

/**
 * Each live edit note of a card booking that has given money back, with cents on no invoice. A note that moved no cash
 * (credit given back, an invoice correction) is left out: spending it hands nobody the same money twice.
 */
async function findOpenEditNotes(): Promise<OpenEditNote[]> {
  const links = await prisma.xeroObjectLink.findMany({
    where: { xeroObjectType: "CREDIT_NOTE", role: MODIFICATION_CREDIT_NOTE_ROLE, active: true },
    select: { xeroObjectId: true, metadata: true },
    orderBy: [{ xeroObjectId: "asc" }, { id: "asc" }],
  });
  const metadataByNote = new Map(links.filter((link) => isIncludedRefundCreditNoteStatus(asRecord(link.metadata)?.status)).map((link) => [link.xeroObjectId, link.metadata]));
  const noteIds = [...metadataByNote.keys()];
  const open: OpenEditNote[] = [];
  for (let start = 0; start < noteIds.length; start += CHUNK) {
    const chunk = noteIds.slice(start, start + CHUNK);
    const owners = await readNoteOwners(chunk, prisma);
    const noCash = await noCashModificationNoteIds(chunk, prisma);
    const appliedCents = sumAppliedCentsByCreditNote(
      distinctClearingAllocations(await readNoteAllocationLinks(chunk, prisma), { requireAmount: true }).map(({ creditNoteId, amountCents }) => ({ creditNoteId, appliedCents: amountCents ?? 0 })),
    );
    const anchorIds = [...new Set([...owners.values()].flatMap((owner) => owner.anchorPaymentId ?? []))];
    const cards = await prisma.payment.findMany({
      where: { id: { in: anchorIds }, source: PaymentSource.STRIPE },
      select: { id: true, bookingId: true, refundedAmountCents: true },
    });
    const cardById = new Map(cards.map((card) => [card.id, card]));
    for (const creditNoteId of chunk) {
      const card = cardById.get(owners.get(creditNoteId)?.anchorPaymentId ?? "");
      if (!card || noCash.has(creditNoteId)) continue;
      const metadata = metadataByNote.get(creditNoteId);
      const noteCents = getRefundContributionCentsFromCreditNoteMetadata(metadata) ?? readNumber(asRecord(metadata)?.amountCents);
      const openCents = noteCents === null ? null : noteCents - (appliedCents.get(creditNoteId) ?? 0);
      if (openCents !== null && openCents <= 0) continue;
      const anchorGivenBackCents = await organiserChildRefundedCents(prisma, card);
      if (anchorGivenBackCents > 0) open.push({ creditNoteId, anchorPaymentId: card.id, anchorBookingId: card.bookingId, anchorGivenBackCents, openCents });
    }
  }
  return open;
}

/** The notes one payment anchors that pay other bookings' invoices, those on an older invoice (which the live rule never moves) included. */
function sharedNoteUses(payment: { id: string; bookingId: string; source: string }, shared: AnchorSharedNotes): SharedNoteUse[] {
  return shared.usedElsewhere.map((note) => ({
    creditNoteId: note.creditNoteId,
    anchorPaymentId: payment.id,
    anchorBookingId: payment.bookingId,
    anchorSource: payment.source,
    sharedCents: note.cents,
    anchorGivenBackCents: shared.cardReturnedCents,
    recipients: note.elsewhere.map(({ paymentId, cents }) => ({ paymentId, cents })),
  }));
}

/**
 * Each candidate payment whose refunded total or status an earlier rule and the
 * rule now decide differently, and the shared notes to check by hand.
 */
export async function findSharedNoteOwnerChanges(): Promise<SharedNoteOwnerReport> {
  const candidates = await candidatePayments();
  const payments = await prisma.payment.findMany({
    where: { id: { in: [...candidates.keys()] } },
    orderBy: { id: "asc" },
    select: {
      id: true,
      bookingId: true,
      source: true,
      amountCents: true,
      refundedAmountCents: true,
      status: true,
      xeroInvoiceId: true,
      booking: { select: { organiserSettled: true } },
    },
  });
  const changes: SharedNoteOwnerChange[] = [];
  // One payment at a time, as a recount decides each: its own reads, never another's.
  const uses: SharedNoteUse[] = [];
  for (const payment of payments) uses.push(...sharedNoteUses(payment, await readAnchorSharedNotes(prisma, payment.id)));
  for (const payment of payments) {
    const decide = async (rule: SharedNoteRule) => {
      const linked = (await decideLinkedRefundedTotalCents(prisma, [payment], { rule })).get(payment.id);
      const decided = await decideXeroRefundedColumns(prisma, { payment, decidedCents: linked?.cents ?? 0, correctionCents: linked?.correctionCents ?? 0, failedCardRefundCents: linked?.failedCardRefundCents ?? 0, creditNoteId: null });
      return { cents: decided.refundedAmountCents, status: decided.status ?? payment.status };
    };
    const before = await decide("before-5466");
    const now = await decide("shared-note-owner");
    const previous = await decide("card-cap-spill");
    if ([before, previous].every((earlier) => earlier.cents === now.cents && earlier.status === now.status)) continue;
    changes.push({
      paymentId: payment.id,
      bookingId: payment.bookingId,
      source: payment.source,
      storedRefundedCents: payment.refundedAmountCents,
      oldRuleRefundedCents: before.cents,
      previousCardRuleRefundedCents: previous.cents,
      newRuleRefundedCents: now.cents,
      storedStatus: payment.status,
      oldRuleStatus: before.status,
      previousCardRuleStatus: previous.status,
      newRuleStatus: now.status,
      creditNoteIds: [...(candidates.get(payment.id) ?? [])].sort(),
      sharedNotes: uses.filter((use) => use.anchorPaymentId === payment.id || use.recipients.some(({ paymentId }) => paymentId === payment.id)),
    });
  }
  // Anything given back at all: which refund returned which money is not something an amount can show.
  const possibleDoubleReturns = uses.filter((use) => (use.anchorGivenBackCents ?? 0) > 0);
  return { candidates: payments.length, changes, possibleDoubleReturns, openNotes: await findOpenEditNotes() };
}

/** `scripts/xero-shared-note-owner-report.ts [--json]`. Returns the exit code. */
export async function runSharedNoteOwnerReportCli(
  argv: readonly string[],
  io: { out: (text: string) => void; err: (text: string) => void },
): Promise<number> {
  const unknown = argv.filter((arg) => arg !== "--json");
  if (unknown.length > 0) {
    io.err(`Unknown argument ${unknown[0]}. Usage: pnpm run xero:shared-note-owner-report [--json]`);
    return 1;
  }
  const report = await findSharedNoteOwnerChanges();
  const format = await getClubFormat();
  if (argv.includes("--json")) {
    io.out(JSON.stringify(report, null, 2));
    return 0;
  }
  const money = (cents: number) => formatCents(cents, format);
  const describeUse = (use: SharedNoteUse) =>
    `note ${use.creditNoteId}: ${money(use.sharedCents)} of A ${use.anchorPaymentId} (booking ${use.anchorBookingId}, ${use.anchorSource}) pays B ${use.recipients.map(({ paymentId, cents }) => `${paymentId} ${money(cents)}`).join(", ")}; given back on A: ${use.anchorGivenBackCents === null ? "see Xero (paid by bank transfer)" : `${money(use.anchorGivenBackCents)} by card refund, account credit or hand-back`}`;
  io.out(`${report.candidates} payment(s) reach a credit note another payment shares; the rule changes the refunded total or status of ${report.changes.length}.`);
  for (const change of report.changes) {
    io.out(
      `${change.paymentId}  booking ${change.bookingId}  ${change.source}  refunded: old rule ${money(change.oldRuleRefundedCents)}, card rule of 2 Dec ${money(change.previousCardRuleRefundedCents)}, new rule ${money(change.newRuleRefundedCents)}, stored ${money(change.storedRefundedCents)}  status: old ${change.oldRuleStatus}, card rule of 2 Dec ${change.previousCardRuleStatus}, new ${change.newRuleStatus}, stored ${change.storedStatus}  notes ${change.creditNoteIds.join(", ")}`,
    );
    for (const use of change.sharedNotes) io.out(`    ${describeUse(use)}`);
  }
  io.out(`${report.possibleDoubleReturns.length} shared note(s) to check by hand: the note still pays another booking, and its own card booking has also given money back. An ordinary cancellation is listed too, so this proves nothing.`);
  for (const use of report.possibleDoubleReturns) io.out(`  CHECK  ${describeUse(use)}`);
  io.out(`${report.openNotes.length} open credit note(s) to check before anyone uses them: a card booking's note with money left on it, and the booking has already given money back.`);
  for (const note of report.openNotes) {
    io.out(
      `  CHECK OPEN  note ${note.creditNoteId}: ${note.openCents === null ? "amount not recorded, see Xero" : `${money(note.openCents)} left`}, raised for ${note.anchorPaymentId} (booking ${note.anchorBookingId}); given back there: ${money(note.anchorGivenBackCents)}`,
    );
  }
  io.out("Nothing was changed. A stored total still at the old figure moves to the new one at the payment's next credit-note recount.");
  return 0;
}
