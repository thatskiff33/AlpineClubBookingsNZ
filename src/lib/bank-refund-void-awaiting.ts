import type { Prisma } from "@prisma/client";

import { classifyVoidedBankRefundNote, type BankRefundVoidClassification } from "@/lib/bank-refund-void-scan";
import { mayWriteBankRefundVoid } from "@/lib/xero-feature-flags";
import { isRefundCreditNoteLinkCancelledInXero, REFUND_CREDIT_NOTE_LINK_WHERE, REFUND_NOTE_LINK_ROLES } from "@/lib/xero-refund-note-status";

/** What the nightly job settles without a person: an undo, a spare's marker, or either once it need wait no longer. */
const SETTLED_BY_THE_JOB: ReadonlySet<BankRefundVoidClassification["kind"]> = new Set(["undo", "spare", "deferred", "awaiting-heal"]);
/** What calls for nothing more, from the job or a person. */
const SETTLED_ALREADY: ReadonlySet<BankRefundVoidClassification["kind"]> = new Set(["handled", "not-in-scope"]);

/**
 * #4162 review (security 12), #4391: whether the payment holds a voided refund
 * note the nightly follow-up will settle by itself - the inbound floor then
 * logs its divergence at info instead of alerting, because the follow-up
 * resolves it. Either role's, by the job's own classifier. One that waits on a
 * person (`unmatched`, `asked`) explains nothing the job will put right, so a
 * shortfall beside it is alerted.
 *
 * While the payment's own notes are report-only (`mayWriteBankRefundVoid`),
 * every one not yet settled still counts, as #4162 shipped: its row on Stuck
 * States takes no answer then, so an alert would come back with no way to
 * settle it.
 */
export async function hasVoidAwaitingFollowUp(db: Prisma.TransactionClient, paymentId: string): Promise<boolean> {
  const where = { ...REFUND_CREDIT_NOTE_LINK_WHERE, role: { in: [...REFUND_NOTE_LINK_ROLES] }, localId: paymentId };
  const links = (await db.xeroObjectLink.findMany({ where, select: { id: true, role: true, metadata: true } })) ?? [];
  for (const link of links.filter(({ metadata }) => isRefundCreditNoteLinkCancelledInXero(metadata))) {
    const kind = (await classifyVoidedBankRefundNote(db, link.id))?.classification.kind;
    if (kind && (mayWriteBankRefundVoid(link.role) ? SETTLED_BY_THE_JOB.has(kind) : !SETTLED_ALREADY.has(kind))) return true;
  }
  return false;
}
