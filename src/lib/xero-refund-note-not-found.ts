import "server-only";
import { CreditNote } from "xero-node";
import { prisma } from "@/lib/prisma";
import { readXeroConnection } from "@/lib/xero-connection";
import { getXeroConnectedOrganisation } from "@/lib/xero-organisation";
import { requireConnection, XeroSyncNowError } from "@/lib/xero-sync-now";
import { createXeroCreditNoteReader, XERO_CONNECTION_CHANGED_MESSAGE, XeroCreditNoteReaderTenantChangedError } from "@/lib/xero-revived-refund-note-reader";
import { RevivedReportStop } from "@/lib/xero-revived-refund-note-report";
import { upsertXeroObjectLink } from "@/lib/xero-sync";
import { xeroCreditNoteSnapshotMetadata } from "@/lib/xero-refund-note-status";
import { getRefundContributionCentsFromCreditNoteMetadata } from "@/lib/xero-inbound/amounts";
import { repairRefundedPaymentBusinessState } from "@/lib/xero-inbound/credit-note-repairs";
import { findPaymentIdsWithCancelledRefundNoteMirror } from "@/lib/xero-inbound/object-links";
import { directRecountPaymentIds, retireUnlistedCreditNoteAllocations, withHeldFloorAlerts } from "@/lib/xero-inbound/retire-unlisted-credit-note-allocations";
import { readResolvedRefundCreditNoteCoverage, sumRefundCreditNoteCoverageCents } from "@/lib/xero-resolved-in-xero-fences";
import { asRecord } from "@/lib/xero-json";
import type { MissingRefundNote } from "@/lib/xero-missing-refund-note";

type Totals = { refundedAmountCents: number; coverageCents: number };
type RetirementAudit = {
  number: string | null;
  countedCents: number | null;
  organisationName: string | null;
  tenantId: string;
  before: Totals | null;
  after: Totals | null;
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
    return await createXeroCreditNoteReader({ expectedTenantId: tenantId })(creditNoteId);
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

/** Explicit operator retirement; never called by an automatic sync or a report. */
export async function retireRefundNoteXeroCannotFind(input: {
  bookingId: string; paymentId: string; creditNoteId: string; role: MissingRefundNote["role"];
  confirmedTenantId: string; actorId: string;
}) {
  const audit: RetirementAudit = { number: null, countedCents: null, organisationName: null, tenantId: input.confirmedTenantId, before: null, after: null };
  try {
    await requireConnection();
    await assertTenant(input.confirmedTenantId);
    const payment = await prisma.payment.findFirst({ where: { id: input.paymentId, bookingId: input.bookingId }, select: { id: true } });
    if (!payment) throw new XeroSyncNowError("Payment not found on this booking.", 404);
    const link = await prisma.xeroObjectLink.findFirst({ where: {
      localModel: "Payment", localId: input.paymentId, xeroObjectType: "CREDIT_NOTE", xeroObjectId: input.creditNoteId, role: input.role,
    } });
    if (!link) throw new XeroSyncNowError("Refund-note link not found.", 404);
    const stored = asRecord(link.metadata);
    audit.number = link.xeroObjectNumber;
    audit.countedCents = getRefundContributionCentsFromCreditNoteMetadata(link.metadata);
    // A retry after a committed retirement may still owe its recount. Other inactive links are refused.
    const retired = asRecord(stored?.retiredNotFoundInXero);
    if (!link.active && retired?.tenantId !== input.confirmedTenantId) throw new XeroSyncNowError("This refund-note link is already inactive.", 409);
    const organisation = await missingRefundNoteOrganisation();
    audit.organisationName = organisation.organisationName;
    if (organisation.tenantId !== input.confirmedTenantId) throw new XeroSyncNowError(XERO_CONNECTION_CHANGED_MESSAGE, 409);
    if (await readNote(input.creditNoteId, input.confirmedTenantId)) throw new XeroSyncNowError("Xero has this note; use Sync from Xero now.", 409);
    await assertTenant(input.confirmedTenantId);
    audit.before = await totals(input.paymentId);
    // INV-LOCK-001/002: no new lock and no provider call in a transaction. On the payment's own role the funnel's
    // explicit-void path takes the Payment row, then the link, and releases the pointer; a refund request's note
    // locks only its link, as its void does.
    await upsertXeroObjectLink({
      localModel: "Payment", localId: input.paymentId, xeroObjectType: "CREDIT_NOTE", xeroObjectId: input.creditNoteId,
      xeroObjectNumber: link.xeroObjectNumber, role: input.role, active: false, mergeMetadata: true,
      metadata: { ...deletedSnapshot(stored),
        retiredNotFoundInXero: retired ?? { tenantId: input.confirmedTenantId, organisationName: organisation.organisationName, actorId: input.actorId } },
    });
    // A void writes its reading onto every link the note has, so a note that is also a modification note stops
    // counting its allocations too (#4444). Account-credit links are left to #4347.
    const others = await prisma.xeroObjectLink.findMany({
      where: { xeroObjectType: "CREDIT_NOTE", xeroObjectId: input.creditNoteId, active: true, role: { not: "ACCOUNT_CREDIT_NOTE" } },
      orderBy: { id: "asc" }, select: { localModel: true, localId: true, role: true, metadata: true },
    });
    for (const other of others) {
      await upsertXeroObjectLink({
        localModel: other.localModel, localId: other.localId, xeroObjectType: "CREDIT_NOTE", xeroObjectId: input.creditNoteId,
        xeroObjectNumber: link.xeroObjectNumber, role: other.role, mergeMetadata: true, metadata: deletedSnapshot(other.metadata),
      });
    }
    const repair = await withHeldFloorAlerts(async (held) => {
      // #5289 A: a cancelled reading of a modification note turns off every allocation link it still has and
      // decides those payments' totals, so the retirement does the same; for any other note it turns nothing off.
      const removal = await retireUnlistedCreditNoteAllocations({
        creditNoteId: input.creditNoteId, isModificationNote: others.some((other) => other.role === "MODIFICATION_CREDIT_NOTE"),
        heldFloorAlerts: held.alerts, status: CreditNote.StatusEnum.DELETED, readingMetadata: deletedSnapshot(stored),
        priorSnapshots: [], listedInvoiceIds: new Set<string>(),
      });
      // #4291: a cancelled reading recounts the payments whose own refund-note mirror it turned off, and only them.
      // A refund request's note is not one: its void leaves the payment's total to the request.
      const directPaymentIds = directRecountPaymentIds({
        linkedPaymentIds: [], voidedMirrorPaymentIds: await findPaymentIdsWithCancelledRefundNoteMirror(input.creditNoteId),
        status: CreditNote.StatusEnum.DELETED, removedPaymentIds: removal.decidedPaymentIds,
      });
      held.recountedPaymentIds = new Set(directPaymentIds);
      return repairRefundedPaymentBusinessState({
        creditNoteId: input.creditNoteId, creditNote: { status: CreditNote.StatusEnum.DELETED, creditNoteNumber: link.xeroObjectNumber ?? undefined },
        directPaymentIds,
        // A voided reading lists no allocations, and a note Xero does not hold has none: no modification share.
        modificationRefundAmountsByPaymentId: new Map(),
      });
    });
    if (repair.unsettledPaymentIds?.length) throw new XeroSyncNowError("The link is retired, but its refunded total could not be recounted. Retry Retire to finish.", 409);
    audit.after = await totals(input.paymentId);
    return { ...audit, message: "Refund-note link retired. The refunded total and note coverage have been recounted." };
  } catch (error) {
    throw new RefundNoteRetirementError(error, audit);
  }
}
