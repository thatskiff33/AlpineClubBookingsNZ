import { prisma } from "@/lib/prisma";
import { type XeroObjectLinkInput } from "@/lib/xero-sync";
import { ACCOUNT_CREDIT_NOTE_ROLE } from "@/lib/xero-booking-credit-note-link-roles";
import { isAccountCreditNoteLinkOf, isRefundNoteLinkOf } from "@/lib/xero-refund-note-status";
import { dedupeResolvedXeroObjectLinks, dedupeXeroObjectLinks, findActiveXeroObjectLinks, recoverBookingScopedLinksFromOutboundOperations } from "./object-links";
import type { ResolvedXeroObjectLink } from "./types";

/**
 * THE ONE RULE FOR WHICH LINKS A CREDIT-NOTE READING WRITES, for the inbound sync (`reconcileXeroCreditNote`) and the
 * operator's retirement of a note Xero cannot find (#5233, `INV-PAY-172`), which records a DELETED reading through it:
 * every active link of the note, the booking-scoped links recovered from the outbound operations that raised it, a
 * `REFUND_CREDIT_NOTE` link for each payment whose pointer names the note but holds none, and (the sync only, #4347)
 * an account-credit link for each payment the member-credit resolver found. Each link takes `snapshotFor`'s metadata,
 * merged over the stored row (F4, #1354). `withoutAccountCredit` leaves the note's account-credit rows out entirely.
 */
export async function creditNoteReadingLinks(input: {
  creditNoteId: string;
  creditNoteNumber: string | null;
  snapshotFor: (link: ResolvedXeroObjectLink) => Record<string, unknown>;
  /** Read beside the note's links; the retirement answers none. */
  readAccountCreditPaymentIds: () => Promise<readonly string[]>;
  withoutAccountCredit?: boolean;
  includeRetirements?: boolean;
}): Promise<XeroObjectLinkInput[]> {
  const { creditNoteId } = input;
  const [existing, recovered, pointing, accountCreditPaymentIdsRead] = await Promise.all([
    findActiveXeroObjectLinks("CREDIT_NOTE", creditNoteId, input.includeRetirements),
    recoverBookingScopedLinksFromOutboundOperations("CREDIT_NOTE", creditNoteId),
    prisma.payment.findMany({ where: { xeroRefundCreditNoteId: creditNoteId }, select: { id: true } }),
    input.readAccountCreditPaymentIds(),
  ]);
  const related = dedupeResolvedXeroObjectLinks([...existing, ...recovered]).filter((link) => !input.withoutAccountCredit || link.role !== ACCOUNT_CREDIT_NOTE_ROLE);
  const refundPaymentIds = new Set(related.filter((link) => isRefundNoteLinkOf(link)).map((link) => link.localId));
  const accountCreditPaymentIds = new Set(related.filter((link) => isAccountCreditNoteLinkOf(link)).map((link) => link.localId));
  const write = (link: ResolvedXeroObjectLink): XeroObjectLinkInput => ({
    localModel: link.localModel, localId: link.localId, xeroObjectType: "CREDIT_NOTE", xeroObjectId: creditNoteId,
    xeroObjectNumber: input.creditNoteNumber, role: link.role, metadata: input.snapshotFor(link), mergeMetadata: true,
  });
  const paymentLink = (localId: string, role: string): ResolvedXeroObjectLink => ({ localModel: "Payment", localId, xeroObjectType: "CREDIT_NOTE", role });
  return dedupeXeroObjectLinks([
    ...related.map(write),
    ...pointing.filter((payment) => !refundPaymentIds.has(payment.id)).map((payment) => write(paymentLink(payment.id, "REFUND_CREDIT_NOTE"))),
    ...(input.withoutAccountCredit ? [] : accountCreditPaymentIdsRead)
      .filter((paymentId) => !accountCreditPaymentIds.has(paymentId))
      .map((paymentId) => write(paymentLink(paymentId, ACCOUNT_CREDIT_NOTE_ROLE))),
  ]);
}

/** The payments a reading recounts as refunded through the note: those its refund-note links name, and any still pointing at it. */
export async function refundPaymentsOfReading(creditNoteId: string, links: readonly XeroObjectLinkInput[]) {
  const linkedRefundPaymentIds = links.filter((link) => isRefundNoteLinkOf(link)).map((link) => link.localId);
  return prisma.payment.findMany({
    where: { OR: [{ xeroRefundCreditNoteId: creditNoteId }, ...(linkedRefundPaymentIds.length > 0 ? [{ id: { in: linkedRefundPaymentIds } }] : [])] },
    select: { id: true, xeroRefundCreditNoteId: true },
  });
}

/**
 * The reading's second link pass, shared by the sync and the retirement: a `REFUND_CREDIT_NOTE` link for each payment
 * the reading recounts (`refundPaymentsOfReading`, read after the first pass) that the links already written do not
 * give one - a pointer set to the note between the link list being built and that read. `write` shapes each link.
 */
export function refundLinksForUncoveredPayments(
  links: readonly XeroObjectLinkInput[],
  payments: ReadonlyArray<{ id: string }>,
  write: (paymentId: string) => XeroObjectLinkInput,
): XeroObjectLinkInput[] {
  return payments.filter((payment) => !links.some((link) => link.localId === payment.id && isRefundNoteLinkOf(link))).map((payment) => write(payment.id));
}
