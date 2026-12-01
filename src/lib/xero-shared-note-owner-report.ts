/**
 * #5466: WHICH STORED REFUNDED TOTALS THE SHARED-NOTE RULE WOULD CHANGE - a
 * read-only report, run once after the release that carries the rule. An
 * edit's credit note two payments reach now counts once, on the payment of
 * the booking it was raised for (`shared-note-owner.ts`), and one test
 * decides whether a payment's rows count a note (`countedNoteRowsCents`). A
 * total stored under the old rule changes, quietly, at whichever credit-note
 * event next recounts it; this lists those payments first, so the treasurer
 * can see them before that happens.
 *
 * Candidates: every payment an edit's note that some payment links directly
 * reaches (its own booking's, each with a row for it, each whose invoice
 * carries its allocation), and every payment with both a refund row and an
 * account-credit row for one note. For each, the figure every writer from
 * Xero would now decide (`decideLinkedRefundedTotalCents`, then
 * `decideXeroRefundedColumns`: the clamp, the card floor and cap, the
 * bank-transfer floor), against the stored one. Only a difference is listed;
 * a candidate can also differ for a reason of its own (a recount still
 * owed), which the notes named beside it help tell apart.
 *
 * Reads only: no write, no lock, no Xero call, no alert sent (the floors'
 * alerts are returned and dropped). Changing a stored total is the owner's
 * decision, never this report's.
 */
import { COUNTED_NOTE_ROLES } from "@/lib/xero-account-credit-note-reading";
import { MODIFICATION_CREDIT_NOTE_ROLE } from "@/lib/xero-booking-credit-note-link-roles";
import { CLEARING_ALLOCATION_LINK_WHERE } from "@/lib/xero-clearing-allocations";
import { asRecord, readString } from "@/lib/xero-json";
import { prisma } from "@/lib/prisma";
import { getClubFormat } from "@/lib/club-format-settings";
import { formatCents } from "@/lib/utils";
import { bankTransferPaymentIdsOfInvoices } from "@/lib/xero-inbound/bank-transfer-payment-of-invoice";
import { decideLinkedRefundedTotalCents } from "@/lib/xero-inbound/linked-refunded-total";
import { readNoteOwners } from "@/lib/xero-inbound/shared-note-owner";
import { decideXeroRefundedColumns } from "@/lib/xero-inbound/xero-refunded-columns";

export type SharedNoteOwnerChange = {
  paymentId: string;
  bookingId: string;
  source: string;
  storedRefundedCents: number;
  decidedRefundedCents: number;
  storedStatus: string;
  decidedStatus: string;
  creditNoteIds: string[];
};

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

  // An edit's note some payment has a row for: every payment it reaches.
  const directNoteIds = [...new Set(directRows.map((row) => row.xeroObjectId))];
  const editNotes =
    directNoteIds.length === 0
      ? []
      : await prisma.xeroObjectLink.findMany({
          where: { xeroObjectType: "CREDIT_NOTE", role: MODIFICATION_CREDIT_NOTE_ROLE, active: true, xeroObjectId: { in: directNoteIds } },
          select: { xeroObjectId: true },
        });
  const sharedNoteIds = [...new Set(editNotes.map((link) => link.xeroObjectId))];
  if (sharedNoteIds.length === 0) return byPayment;
  const owners = await readNoteOwners(sharedNoteIds, prisma);
  for (const row of directRows) if (owners.has(row.xeroObjectId)) add(row.localId, row.xeroObjectId);
  for (const [creditNoteId, owner] of owners) if (owner.anchorPaymentId) add(owner.anchorPaymentId, creditNoteId);
  const allocations = await prisma.xeroObjectLink.findMany({
    where: {
      xeroObjectType: "ALLOCATION",
      active: true,
      AND: [CLEARING_ALLOCATION_LINK_WHERE, { OR: sharedNoteIds.map((creditNoteId) => ({ metadata: { path: ["creditNoteId"], equals: creditNoteId } })) }],
    },
    select: { metadata: true },
  });
  const noteOfInvoice = allocations.flatMap((link) => {
    const metadata = asRecord(link.metadata);
    const invoiceId = readString(metadata?.invoiceId);
    const creditNoteId = readString(metadata?.creditNoteId);
    return invoiceId && creditNoteId ? [{ invoiceId, creditNoteId }] : [];
  });
  const invoiceIds = [...new Set(noteOfInvoice.map((entry) => entry.invoiceId))];
  const [bankPayments, stamped] = await Promise.all([
    bankTransferPaymentIdsOfInvoices(invoiceIds),
    invoiceIds.length === 0 ? [] : prisma.payment.findMany({ where: { xeroInvoiceId: { in: invoiceIds } }, select: { id: true, xeroInvoiceId: true } }),
  ]);
  for (const { invoiceId, creditNoteId } of noteOfInvoice) {
    const bankPaymentId = bankPayments.get(invoiceId);
    if (bankPaymentId) add(bankPaymentId, creditNoteId);
    for (const payment of stamped) if (payment.xeroInvoiceId === invoiceId) add(payment.id, creditNoteId);
  }
  return byPayment;
}

/** Each candidate payment whose stored refunded total or status the rule would now decide differently. */
export async function findSharedNoteOwnerChanges(): Promise<{ candidates: number; changes: SharedNoteOwnerChange[] }> {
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
  for (const payment of payments) {
    const linked = (await decideLinkedRefundedTotalCents(prisma, [payment])).get(payment.id);
    const decided = await decideXeroRefundedColumns(prisma, {
      payment,
      decidedCents: linked?.cents ?? 0,
      correctionCents: linked?.correctionCents ?? 0,
      creditNoteId: null,
    });
    const decidedStatus = decided.status ?? payment.status;
    if (decided.refundedAmountCents === payment.refundedAmountCents && decidedStatus === payment.status) continue;
    changes.push({
      paymentId: payment.id,
      bookingId: payment.bookingId,
      source: payment.source,
      storedRefundedCents: payment.refundedAmountCents,
      decidedRefundedCents: decided.refundedAmountCents,
      storedStatus: payment.status,
      decidedStatus,
      creditNoteIds: [...(candidates.get(payment.id) ?? [])].sort(),
    });
  }
  return { candidates: payments.length, changes };
}

/** `scripts/xero-shared-note-owner-report.ts [--json]`. Returns the exit code. */
export async function runSharedNoteOwnerReportCli(
  argv: readonly string[],
  io: { out: (text: string) => void; err: (text: string) => void },
): Promise<number> {
  const unknown = argv.filter((arg) => arg !== "--json");
  if (unknown.length > 0) {
    io.err(`Unknown argument ${unknown[0]}. Usage: pnpm exec tsx --conditions=react-server scripts/xero-shared-note-owner-report.ts [--json]`);
    return 1;
  }
  const report = await findSharedNoteOwnerChanges();
  const format = await getClubFormat();
  if (argv.includes("--json")) {
    io.out(JSON.stringify(report, null, 2));
    return 0;
  }
  io.out(`${report.candidates} payment(s) reach a credit note another payment shares; ${report.changes.length} would show a different refunded total or status at their next recount.`);
  for (const change of report.changes) {
    io.out(
      `${change.paymentId}  booking ${change.bookingId}  ${change.source}  refunded ${formatCents(change.storedRefundedCents, format)} -> ${formatCents(change.decidedRefundedCents, format)}  status ${change.storedStatus} -> ${change.decidedStatus}  notes ${change.creditNoteIds.join(", ")}`,
    );
  }
  io.out("Nothing was changed. Each total moves on its own at the payment's next credit-note recount.");
  return 0;
}
