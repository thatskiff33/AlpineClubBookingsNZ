import "server-only";
import { CreditNote } from "xero-node";
import { prisma } from "@/lib/prisma";
import { readXeroConnection } from "@/lib/xero-connection";
import { getXeroConnectedOrganisation } from "@/lib/xero-organisation";
import { requireConnection, XeroSyncNowError } from "@/lib/xero-sync-now";
import { createXeroCreditNoteReader, XERO_CONNECTION_CHANGED_MESSAGE, XeroCreditNoteReaderTenantChangedError } from "@/lib/xero-revived-refund-note-reader";
import { RevivedReportStop } from "@/lib/xero-revived-refund-note-report";
import { type XeroObjectLinkInput, upsertXeroObjectLink } from "@/lib/xero-sync";
import { isRefundNoteLinkOf, xeroCreditNoteSnapshotMetadata } from "@/lib/xero-refund-note-status";
import { getRefundContributionCentsFromCreditNoteMetadata } from "@/lib/xero-inbound/amounts";
import { bankTransferPaymentsOfNoteAllocations } from "@/lib/xero-inbound/bank-transfer-payment-of-invoice";
import { writeCreditNoteLinks } from "@/lib/xero-inbound/modification-note-status-write";
import { readStoredCreditNoteSnapshots } from "@/lib/xero-inbound/retire-unlisted-credit-note-allocations";
import { recountAfterCreditNoteReading } from "@/lib/xero-inbound/credit-note-reading-recount";
import type { BankTransferFloorAlert } from "@/lib/xero-inbound/credit-note-bank-transfer-floor";
import { ACCOUNT_CREDIT_NOTE_ROLE, MODIFICATION_CREDIT_NOTE_ROLE } from "@/lib/xero-booking-credit-note-link-roles";
import { readResolvedRefundCreditNoteCoverage, sumRefundCreditNoteCoverageCents } from "@/lib/xero-resolved-in-xero-fences";
import { asRecord } from "@/lib/xero-json";
import { RETIRED_NOT_FOUND_IN_XERO_KEY, readRetiredNotFoundInXero, type RefundNoteLinkRole, type RetiredNotFoundInXero } from "@/lib/xero-missing-refund-note";

/** The usage meter's name for the retirement's one read of the note. */
const RETIRE_READ_WORKFLOW = "xeroRefundNoteRetireNotFound";

type Totals = { refundedAmountCents: number; coverageCents: number };
/** Another payment the note's links or allocations reach, whose stored refunded total the retirement can change. */
type OtherPayment = { paymentId: string; refundedAmountCentsBefore: number | null; refundedAmountCentsAfter: number | null };
type RetirementAudit = {
  number: string | null;
  countedCents: number | null;
  organisationName: string | null;
  tenantId: string;
  before: Totals | null;
  after: Totals | null;
  otherPayments: OtherPayment[];
};

/** Carries only operator-safe facts, including those available before a refusal. */
export class RefundNoteRetirementError extends Error {
  constructor(readonly original: unknown, readonly audit: RetirementAudit) {
    super("Refund-note retirement did not finish", { cause: original });
  }
}

async function assertTenant(tenantId: string) {
  if ((await readXeroConnection())?.tenantId !== tenantId) throw new XeroSyncNowError(XERO_CONNECTION_CHANGED_MESSAGE, 409);
}

export async function missingRefundNoteOrganisation() {
  await requireConnection();
  const connection = await readXeroConnection();
  if (!connection?.tenantId) throw new XeroSyncNowError(XERO_CONNECTION_CHANGED_MESSAGE, 409);
  const organisation = await getXeroConnectedOrganisation(true);
  await assertTenant(connection.tenantId);
  if (!organisation.name || organisation.readFailure) throw new XeroSyncNowError("Could not read the Xero organisation. Try again before confirming.", 502);
  return { organisationName: organisation.name, tenantId: connection.tenantId };
}

/** The stored figures stay for the audit trail; DELETED alone stops them counting, and always applies (#4288). */
function deletedSnapshot(metadata: unknown) {
  return xeroCreditNoteSnapshotMetadata({ ...asRecord(metadata), status: CreditNote.StatusEnum.DELETED, updatedDateUTC: null });
}

/** One live read of the note, pinned to the confirmed tenant; null means Xero does not hold it. */
async function readNote(creditNoteId: string, tenantId: string) {
  try {
    return await createXeroCreditNoteReader({ expectedTenantId: tenantId, workflow: RETIRE_READ_WORKFLOW })(creditNoteId);
  } catch (error) {
    if (error instanceof XeroCreditNoteReaderTenantChangedError) throw new XeroSyncNowError(XERO_CONNECTION_CHANGED_MESSAGE, 409);
    if (error instanceof RevivedReportStop) {
      throw error.reason === "daily-limit"
        ? new XeroSyncNowError("The app's share of today's Xero calls is used up. Retire the link tomorrow.", 429)
        : new XeroSyncNowError("Xero needs reconnecting (Admin → Finance → Xero Sync) before a link can be retired.", 409);
    }
    throw error;
  }
}

async function totals(paymentId: string): Promise<Totals> {
  const resolved = await readResolvedRefundCreditNoteCoverage(paymentId);
  if (resolved.unreadableOperationIds.length) throw new XeroSyncNowError("Refund-note coverage could not be read. Resolve the Xero operation before retrying.", 409);
  const payment = await prisma.payment.findUniqueOrThrow({ where: { id: paymentId }, select: { refundedAmountCents: true } });
  return { refundedAmountCents: payment.refundedAmountCents, coverageCents: await sumRefundCreditNoteCoverageCents(paymentId, resolved) };
}

async function refundedAmountsCents(paymentIds: readonly string[]): Promise<Map<string, number>> {
  const rows = await prisma.payment.findMany({ where: { id: { in: [...paymentIds] } }, select: { id: true, refundedAmountCents: true } });
  return new Map(rows.map((row) => [row.id, row.refundedAmountCents]));
}

/** The payments other than the operator's that the note's links or bank-transfer allocations reach. */
async function otherPaymentIdsOfNote(creditNoteId: string, paymentId: string): Promise<string[]> {
  const [links, allocations] = await Promise.all([
    prisma.xeroObjectLink.findMany({ where: { localModel: "Payment", xeroObjectType: "CREDIT_NOTE", xeroObjectId: creditNoteId, active: true }, select: { localId: true } }),
    bankTransferPaymentsOfNoteAllocations(creditNoteId),
  ]);
  const ids = [...links.map((link) => link.localId), ...allocations.flatMap((allocation) => (allocation.paymentId ? [allocation.paymentId] : []))];
  return [...new Set(ids)].filter((id) => id !== paymentId).sort();
}

/**
 * The note's links as a DELETED reading writes them: every active one but the account-credit rows (#4347), each
 * keeping its own stored figures. The operator's own link is written even when a retry finds it already inactive,
 * and carries the retirement's record.
 */
async function deletedReadingLinks(input: { creditNoteId: string; paymentId: string; role: RefundNoteLinkRole; number: string | null; ownMetadata: unknown; retired: RetiredNotFoundInXero }) {
  const active = await prisma.xeroObjectLink.findMany({
    where: { xeroObjectType: "CREDIT_NOTE", xeroObjectId: input.creditNoteId, active: true, role: { not: ACCOUNT_CREDIT_NOTE_ROLE } },
    orderBy: { id: "asc" }, select: { localModel: true, localId: true, role: true, metadata: true },
  });
  const isOwn = (link: { localModel: string; localId: string; role: string }) => link.localModel === "Payment" && link.localId === input.paymentId && link.role === input.role;
  const own: XeroObjectLinkInput = {
    localModel: "Payment", localId: input.paymentId, xeroObjectType: "CREDIT_NOTE", xeroObjectId: input.creditNoteId, xeroObjectNumber: input.number,
    role: input.role, active: false, mergeMetadata: true, metadata: { ...deletedSnapshot(input.ownMetadata), [RETIRED_NOT_FOUND_IN_XERO_KEY]: input.retired },
  };
  const others = active.filter((link) => !isOwn(link)).map((link): XeroObjectLinkInput => ({
    localModel: link.localModel, localId: link.localId, xeroObjectType: "CREDIT_NOTE", xeroObjectId: input.creditNoteId, xeroObjectNumber: input.number,
    role: link.role, mergeMetadata: true, metadata: deletedSnapshot(link.metadata),
  }));
  return [own, ...others];
}

/** Explicit operator retirement; never called by an automatic sync or a report. */
export async function retireRefundNoteXeroCannotFind(input: {
  bookingId: string; paymentId: string; creditNoteId: string; role: RefundNoteLinkRole;
  confirmedTenantId: string; actorId: string;
}) {
  const audit: RetirementAudit = { number: null, countedCents: null, organisationName: null, tenantId: input.confirmedTenantId, before: null, after: null, otherPayments: [] };
  try {
    await requireConnection();
    await assertTenant(input.confirmedTenantId);
    const payment = await prisma.payment.findFirst({ where: { id: input.paymentId, bookingId: input.bookingId }, select: { id: true } });
    if (!payment) throw new XeroSyncNowError("Payment not found on this booking.", 404);
    const link = await prisma.xeroObjectLink.findFirst({ where: {
      localModel: "Payment", localId: input.paymentId, xeroObjectType: "CREDIT_NOTE", xeroObjectId: input.creditNoteId, role: input.role,
    } });
    if (!link) throw new XeroSyncNowError("Refund-note link not found.", 404);
    audit.number = link.xeroObjectNumber;
    audit.countedCents = getRefundContributionCentsFromCreditNoteMetadata(link.metadata);
    // A retry after a committed retirement may still owe its recount. Other inactive links are refused.
    const earlier = readRetiredNotFoundInXero(link.metadata);
    if (!link.active && earlier?.tenantId !== input.confirmedTenantId) throw new XeroSyncNowError("This refund-note link is already inactive.", 409);
    const organisation = await missingRefundNoteOrganisation();
    audit.organisationName = organisation.organisationName;
    if (organisation.tenantId !== input.confirmedTenantId) throw new XeroSyncNowError(XERO_CONNECTION_CHANGED_MESSAGE, 409);
    if (await readNote(input.creditNoteId, input.confirmedTenantId)) throw new XeroSyncNowError("Xero has this note; use Sync from Xero now.", 409);
    await assertTenant(input.confirmedTenantId);
    audit.before = await totals(input.paymentId);
    const otherPaymentIds = await otherPaymentIdsOfNote(input.creditNoteId, input.paymentId);
    const othersBefore = await refundedAmountsCents(otherPaymentIds);

    // Recorded as a DELETED reading through the inbound sync's own path (`INV-PAY-169`), so the recount is a void's:
    // the note's links through `writeCreditNoteLinks` (a modification note's under the Payment rows it is counted on,
    // #5251; the payment's own role through the funnel's explicit-void path), then `recountAfterCreditNoteReading`.
    const retired: RetiredNotFoundInXero = earlier ?? { tenantId: input.confirmedTenantId, organisationName: organisation.organisationName, actorId: input.actorId, recounted: false };
    const ownMetadata = link.metadata;
    const priorSnapshots = await readStoredCreditNoteSnapshots(input.creditNoteId);
    const links = await deletedReadingLinks({ ...input, number: link.xeroObjectNumber, ownMetadata, retired: { ...retired, recounted: false } });
    const statusFloorAlerts: BankTransferFloorAlert[] = [];
    await writeCreditNoteLinks(input.creditNoteId, links, statusFloorAlerts);
    const pointing = await prisma.payment.findMany({ where: { xeroRefundCreditNoteId: input.creditNoteId }, select: { id: true } });
    const { refundedPaymentRepair, recountedPaymentIds } = await recountAfterCreditNoteReading({
      creditNoteId: input.creditNoteId,
      creditNote: { status: CreditNote.StatusEnum.DELETED, creditNoteNumber: link.xeroObjectNumber ?? undefined },
      readingMetadata: deletedSnapshot(ownMetadata),
      priorSnapshots,
      isModificationNote: links.some((written) => written.role === MODIFICATION_CREDIT_NOTE_ROLE),
      // A note Xero does not hold lists no allocation, as a voided reading lists none.
      allocationTargets: [],
      allocationLinks: [],
      // As the sync's: the payments the note's REFUND_CREDIT_NOTE links name, and any still pointing at it.
      linkedPaymentIds: [...links.filter((written) => isRefundNoteLinkOf(written)).map((written) => written.localId), ...pointing.map((row) => row.id)],
      statusFloorAlerts,
    });
    if (refundedPaymentRepair.unsettledPaymentIds?.length) throw new XeroSyncNowError("The link is retired, but its refunded total could not be recounted. Retry Retire to finish.", 409);
    // The recount finished, so a later sync stops offering to finish it: the same DELETED write again, flagged.
    await upsertXeroObjectLink({ ...links[0]!, metadata: { ...deletedSnapshot(ownMetadata), [RETIRED_NOT_FOUND_IN_XERO_KEY]: { ...retired, recounted: true } } });
    audit.after = await totals(input.paymentId);
    const othersAfter = await refundedAmountsCents([...new Set([...otherPaymentIds, ...recountedPaymentIds])].filter((id) => id !== input.paymentId));
    audit.otherPayments = [...othersAfter.keys()].sort().map((paymentId) => ({
      paymentId, refundedAmountCentsBefore: othersBefore.get(paymentId) ?? null, refundedAmountCentsAfter: othersAfter.get(paymentId) ?? null,
    }));
    return { ...audit, message: "Refund-note link retired. The refunded total and note coverage have been recounted." };
  } catch (error) {
    throw new RefundNoteRetirementError(error, audit);
  }
}
