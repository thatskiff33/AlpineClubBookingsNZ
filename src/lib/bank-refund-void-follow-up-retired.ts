import type { ManualRefundTaskKind, Prisma } from "@prisma/client";

import { readBankRefundVoidFollowUpContext } from "@/lib/bank-refund-void-follow-up-copy";
import { isBankRefundVoidFollowUpTask } from "@/lib/bank-refund-void-follow-up-key";
import { isStandingRetirement } from "@/lib/xero-missing-refund-note";
import { isRefundNoteLinkOf, REFUND_NOTE_LINK_ROLES } from "@/lib/xero-refund-note-status";

/**
 * #5678 (`INV-PAY-189`): which "Refund to re-confirm" items are about a note STILL retired here, by task id. An item
 * keeps what was true when it was raised; a real void Xero recorded since makes the note a voided one, whose refund may
 * be answered with a new credit note again. Its link says so now, so nobody is offered an Undo that must refuse.
 */
export async function followUpNotesStillRetired(
  db: Pick<Prisma.TransactionClient, "xeroObjectLink">,
  tasks: readonly { id: string; occurrenceKey: string | null; kind: ManualRefundTaskKind | null; reviewContext: unknown }[],
): Promise<Set<string>> {
  const raisedRetired = tasks.flatMap((task) => {
    const context = isBankRefundVoidFollowUpTask(task) ? readBankRefundVoidFollowUpContext(task.reviewContext) : null;
    return context?.retiredNotFoundInXero ? [{ id: task.id, creditNoteId: context.voidedCreditNoteId }] : [];
  });
  if (raisedRetired.length === 0) return new Set();
  const links = await db.xeroObjectLink.findMany({
    where: { xeroObjectType: "CREDIT_NOTE", xeroObjectId: { in: raisedRetired.map((task) => task.creditNoteId) } },
    select: { localModel: true, xeroObjectType: true, xeroObjectId: true, role: true, metadata: true },
  });
  const retired = new Set(links.filter((link) => REFUND_NOTE_LINK_ROLES.some((role) => isRefundNoteLinkOf(link, role)) && isStandingRetirement(link)).map((link) => link.xeroObjectId));
  return new Set(raisedRetired.filter((task) => retired.has(task.creditNoteId)).map((task) => task.id));
}
