/**
 * #5466 (`INV-PAY-126`): THE RECOUNT AFTER A PAYMENT'S DIRECT LINK TO AN EDIT'S
 * NOTE IS SWITCHED ON OR OFF. Which payment counts an edit's note another
 * payment shares (`shared-note-owner.ts`) depends on every payment's own rows
 * for it, so a writer that turns one payment's refund or account-credit row on
 * or off can move the note onto, or off, another payment: the one its edit was
 * raised on, or one whose invoice carries its allocation. Every such writer
 * calls this after its own commit, so those payments' stored totals follow at
 * once instead of at their next credit-note event.
 *
 * Only an edit's note (an active `MODIFICATION_CREDIT_NOTE` link) is counted on
 * more than its direct payments, so any other note recounts nothing here. The
 * recount is the inbound one with no note being synced
 * (`repairRefundedPaymentBusinessState`, `creditNoteId: null`): reads outside
 * any transaction, writes through its claim on each payment's row, and one
 * re-run when a concurrent writer wins. No lock, no Xero call.
 */
import logger from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { MODIFICATION_CREDIT_NOTE_ROLE } from "@/lib/xero-booking-credit-note-link-roles";
import { asRecord, readString } from "@/lib/xero-json";
import { CLEARING_ALLOCATION_LINK_WHERE } from "@/lib/xero-clearing-allocations";
import { COUNTED_NOTE_ROLES } from "@/lib/xero-account-credit-note-reading";
import { bankTransferPaymentIdsOfInvoices } from "./bank-transfer-payment-of-invoice";
import { repairRefundedPaymentBusinessState } from "./credit-note-repairs";
import { readNoteOwners } from "./shared-note-owner";

export type SharedNoteRecount = { recountedPaymentIds: string[]; unsettledPaymentIds: string[] };

/**
 * Recount every payment an edit's note reaches - its own booking's payment,
 * every payment with a row for it, and the payment each invoice it is
 * allocated to names (a card payment by its own invoice id, a bank transfer by
 * the settle's rule) - less `alreadyRecounted`, which the caller decides
 * itself. Returns what it recounted, and those whose claim was lost twice.
 */
export async function recountPaymentsSharingNote(
  creditNoteId: string,
  options: { alreadyRecounted?: readonly string[] } = {},
): Promise<SharedNoteRecount> {
  const anchored = await prisma.xeroObjectLink.count({
    where: { xeroObjectType: "CREDIT_NOTE", xeroObjectId: creditNoteId, role: MODIFICATION_CREDIT_NOTE_ROLE, active: true },
  });
  if (anchored === 0) return { recountedPaymentIds: [], unsettledPaymentIds: [] };

  const [owner, directRows, allocationLinks] = await Promise.all([
    readNoteOwners([creditNoteId], prisma).then((owners) => owners.get(creditNoteId)),
    prisma.xeroObjectLink.findMany({
      where: { localModel: "Payment", xeroObjectType: "CREDIT_NOTE", xeroObjectId: creditNoteId, role: { in: [...COUNTED_NOTE_ROLES] } },
      select: { localId: true },
    }),
    prisma.xeroObjectLink.findMany({
      where: { xeroObjectType: "ALLOCATION", active: true, AND: [CLEARING_ALLOCATION_LINK_WHERE, { metadata: { path: ["creditNoteId"], equals: creditNoteId } }] },
      select: { metadata: true },
    }),
  ]);
  const invoiceIds = [...new Set(allocationLinks.map((link) => readString(asRecord(link.metadata)?.invoiceId)).filter((id): id is string => Boolean(id)))];
  const [bankPaymentIds, stampedPayments] = await Promise.all([
    bankTransferPaymentIdsOfInvoices(invoiceIds),
    invoiceIds.length === 0 ? [] : prisma.payment.findMany({ where: { xeroInvoiceId: { in: invoiceIds } }, select: { id: true } }),
  ]);
  const skip = new Set(options.alreadyRecounted ?? []);
  const paymentIds = [
    ...new Set([
      ...(owner?.anchorPaymentId ? [owner.anchorPaymentId] : []),
      ...directRows.map((row) => row.localId),
      ...bankPaymentIds.values(),
      ...stampedPayments.map((payment) => payment.id),
    ]),
  ].filter((paymentId) => !skip.has(paymentId));
  if (paymentIds.length === 0) return { recountedPaymentIds: [], unsettledPaymentIds: [] };

  const repair = await repairRefundedPaymentBusinessState({
    creditNoteId: null,
    creditNote: {},
    directPaymentIds: paymentIds,
    modificationRefundAmountsByPaymentId: new Map(),
  });
  return { recountedPaymentIds: paymentIds, unsettledPaymentIds: repair.unsettledPaymentIds ?? [] };
}

/**
 * `recountPaymentsSharingNote` after a writer's commit that must not fail on
 * it: a failure, or a claim lost twice, is logged at error and returned, and
 * the payments' next recount (any later note event on them) catches up.
 */
export async function recountPaymentsSharingNoteAfterCommit(
  creditNoteId: string,
  context: { writer: string; alreadyRecounted?: readonly string[] },
): Promise<SharedNoteRecount | { failed: string }> {
  try {
    const recount = await recountPaymentsSharingNote(creditNoteId, { alreadyRecounted: context.alreadyRecounted });
    if (recount.unsettledPaymentIds.length > 0) {
      logger.error(
        { creditNoteId, writer: context.writer, paymentIds: recount.unsettledPaymentIds },
        "The recount of the payments an edit's note reaches lost its claim twice after a direct link changed; their next recount catches up (#5466)",
      );
    }
    return recount;
  } catch (error) {
    logger.error(
      { err: error, creditNoteId, writer: context.writer },
      "Could not recount the payments an edit's note reaches after a direct link changed; their next recount catches up (#5466)",
    );
    return { failed: error instanceof Error ? error.message : String(error) };
  }
}
