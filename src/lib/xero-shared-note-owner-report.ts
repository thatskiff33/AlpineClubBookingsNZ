/**
 * #5466: WHICH REFUNDED TOTALS THE SHARED-NOTE RULE CHANGES - a read-only
 * report for the owner, run after the release that carries the rule. A note
 * two payments reach now counts once (`shared-note-owner.ts`): an edit's note
 * on the payment of the booking it was raised for (D1), with what that
 * payment's clamp or card cap leaves out on the payment whose invoice the
 * note paid (D2); and one test decides whether a payment's rows count a note
 * (`countedNoteRowsCents`). A stored total moves to the new figure at the
 * payment's next recount.
 *
 * For each candidate payment it decides the figure twice from the links as
 * they are now - under the rule before #5466 and under the rule now
 * (`decideLinkedRefundedTotalCents` with `rule`, then
 * `decideXeroRefundedColumns`: the clamp, the card floor and cap, the
 * bank-transfer floor) - and lists those where the two differ, with both
 * figures and the stored one. So it lists every payment the rule changes
 * whether or not a recount since the deploy has already written the new
 * figure. Both figures start from the stored total where a floor reads it (a
 * card's raise-only floor), so a card total a recount already raised can read
 * the same under both.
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
import { COUNTED_NOTE_ROLES } from "@/lib/xero-account-credit-note-reading";
import { MODIFICATION_CREDIT_NOTE_ROLE } from "@/lib/xero-booking-credit-note-link-roles";
import { asRecord, readString } from "@/lib/xero-json";
import { prisma } from "@/lib/prisma";
import { getClubFormat } from "@/lib/club-format-settings";
import { formatCents } from "@/lib/utils";
import { bankTransferPaymentIdsOfInvoices } from "@/lib/xero-inbound/bank-transfer-payment-of-invoice";
import { decideLinkedRefundedTotalCents } from "@/lib/xero-inbound/linked-refunded-total";
import { readNoteAllocationLinks, readNoteOwners } from "@/lib/xero-inbound/shared-note-owner";
import { decideXeroRefundedColumns } from "@/lib/xero-inbound/xero-refunded-columns";

export type SharedNoteOwnerChange = {
  paymentId: string;
  bookingId: string;
  source: string;
  storedRefundedCents: number;
  oldRuleRefundedCents: number;
  newRuleRefundedCents: number;
  storedStatus: string;
  oldRuleStatus: string;
  newRuleStatus: string;
  creditNoteIds: string[];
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
    const invoiceIds = [...new Set(allocations.map((entry) => entry.invoiceId))];
    const [bankPayments, stamped] = await Promise.all([
      bankTransferPaymentIdsOfInvoices(invoiceIds),
      invoiceIds.length === 0 ? [] : prisma.payment.findMany({ where: { xeroInvoiceId: { in: invoiceIds } }, select: { id: true, xeroInvoiceId: true } }),
    ]);
    for (const creditNoteId of noteIds) {
      const anchor = owners.get(creditNoteId)?.anchorPaymentId;
      const reached = new Set<string>([
        ...(anchor ? [anchor] : []),
        ...directRows.filter((row) => row.xeroObjectId === creditNoteId).map((row) => row.localId),
        ...allocations
          .filter((entry) => entry.creditNoteId === creditNoteId)
          .flatMap((entry) => [bankPayments.get(entry.invoiceId), ...stamped.filter((payment) => payment.xeroInvoiceId === entry.invoiceId).map((payment) => payment.id)])
          .filter((id): id is string => Boolean(id)),
      ]);
      if (reached.size > 1 || (reached.size === 1 && !reached.has(anchor ?? ""))) for (const paymentId of reached) add(paymentId, creditNoteId);
    }
  }
  return byPayment;
}

/** Each candidate payment whose refunded total or status the rule before #5466 and the rule now decide differently. */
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
    const decide = async (rule: "before-5466" | "shared-note-owner") => {
      const linked = (await decideLinkedRefundedTotalCents(prisma, [payment], { rule })).get(payment.id);
      const decided = await decideXeroRefundedColumns(prisma, { payment, decidedCents: linked?.cents ?? 0, correctionCents: linked?.correctionCents ?? 0, creditNoteId: null });
      return { cents: decided.refundedAmountCents, status: decided.status ?? payment.status };
    };
    const before = await decide("before-5466");
    const now = await decide("shared-note-owner");
    if (before.cents === now.cents && before.status === now.status) continue;
    changes.push({
      paymentId: payment.id,
      bookingId: payment.bookingId,
      source: payment.source,
      storedRefundedCents: payment.refundedAmountCents,
      oldRuleRefundedCents: before.cents,
      newRuleRefundedCents: now.cents,
      storedStatus: payment.status,
      oldRuleStatus: before.status,
      newRuleStatus: now.status,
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
    io.err(`Unknown argument ${unknown[0]}. Usage: pnpm run xero:shared-note-owner-report [--json]`);
    return 1;
  }
  const report = await findSharedNoteOwnerChanges();
  const format = await getClubFormat();
  if (argv.includes("--json")) {
    io.out(JSON.stringify(report, null, 2));
    return 0;
  }
  io.out(`${report.candidates} payment(s) reach a credit note another payment shares; the rule changes the refunded total or status of ${report.changes.length}.`);
  for (const change of report.changes) {
    io.out(
      `${change.paymentId}  booking ${change.bookingId}  ${change.source}  refunded: old rule ${formatCents(change.oldRuleRefundedCents, format)}, new rule ${formatCents(change.newRuleRefundedCents, format)}, stored ${formatCents(change.storedRefundedCents, format)}  status: old ${change.oldRuleStatus}, new ${change.newRuleStatus}, stored ${change.storedStatus}  notes ${change.creditNoteIds.join(", ")}`,
    );
  }
  io.out("Nothing was changed. A stored total still at the old figure moves to the new one at the payment's next credit-note recount.");
  return 0;
}
