import { Prisma, type MemberMoneyExportDocumentRole } from "@prisma/client";
import type { LineItem } from "xero-node";
import { buildStructuredAuditLogCreateArgs } from "@/lib/audit";
import logger from "@/lib/logger";
import type { XeroTaxOverrides } from "@/lib/member-money";
import { prisma } from "@/lib/prisma";
import { responseNamesXeroDocument, storedCreditNoteRequestLines, storedInvoiceRequestLines } from "@/lib/xero-json";
import { xeroTaxOverrideDocumentLabel, type XeroTaxOverrideDocumentRole } from "@/lib/xero-tax-override-document";
import { isPrismaKnownUniqueConstraintError } from "@/lib/prisma-known-errors";
import {
  billsTheSameLines,
  earlierAttemptSentOtherLineTax,
  lineTaxMismatches,
  parseStoredLineTaxMismatches,
  type XeroLineTaxMismatch,
} from "@/lib/xero-line-tax-mismatches";

/**
 * THE LIVE SAFEGUARD ON THE JOURNAL'S GST (#5208, owner decisions 18 and 20 Nov
 * 2026). A new primary invoice carries each line's tax from the journal
 * (Option A), and since #5473 so do a supplementary invoice and an edit's
 * credit note (`XeroTaxOverrideDocumentRole`). Xero documents that a sent
 * `TaxAmount` is kept ("This value can be overriden if the calculated
 * TaxAmount is not correct"), but the app does not take that on trust: after
 * every create of any of the three, and every update of a primary invoice, it
 * compares the tax Xero returns with the tax it sent, line by line.
 *
 * A difference is recorded as one `XeroTaxOverrideMismatch` row per sync
 * operation, naming the document's role (`providerInvoiceId` holds a credit
 * note's id for a note), and while any row is uncleared the overrides are
 * PAUSED for all three kinds: they go without tax amounts and Xero works the
 * tax out itself.
 * The app never switches to another option silently; the pause shows on the
 * Finance dashboard, the Xero health page and the Xero finance page until a
 * finance officer checks the invoices and resumes.
 *
 * No advisory lock (`INV-LOCK-001`): this is a club-wide finance flag that
 * changes no booking status or settlement money. The insert is unique on the
 * sync operation; the clear is a status-guarded claim.
 */

/** A flagged document, as the finance card and the health surfaces show it. */
export interface XeroTaxOverrideMismatchView {
  id: string;
  createdAt: Date;
  bookingId: string;
  /** Null on a row written before #5473, or by the release before it: a primary invoice. */
  documentRole: XeroTaxOverrideDocumentRole | null;
  /** The Xero invoice's id, or the credit note's for an edit credit note. */
  providerInvoiceId: string;
  invoiceNumber: string | null;
  documentKind: "CREATE" | "UPDATE";
  lines: XeroLineTaxMismatch[];
}

/**
 * Whether new primary invoices, supplementary invoices and edit credit notes
 * carry the journal's tax. Read OUTSIDE any
 * transaction, once per outbox run as it builds its lines (`INV-LOCK-004`).
 * A read that fails throws, and the invoice is not sent this run.
 */
export async function readXeroTaxOverridePause(): Promise<XeroTaxOverrides> {
  const open = await prisma.xeroTaxOverrideMismatch.findFirst({ where: { clearedAt: null }, select: { id: true } });
  return open ? "PAUSED" : "ON";
}

/** How many flagged documents hold the pause; zero when the overrides are on. */
export async function countOpenXeroTaxOverrideMismatches(): Promise<number> {
  return prisma.xeroTaxOverrideMismatch.count({ where: { clearedAt: null } });
}

/**
 * The one sentence every surface shows while the pause holds (the Finance
 * dashboard, the Xero health page and the Xero finance page), or null.
 */
export function xeroTaxOverridePauseProblem(openCount: number): string | null {
  if (openCount <= 0) return null;
  const documents = openCount === 1 ? "1 invoice or credit note" : `${openCount} invoices and credit notes`;
  return `Xero changed the GST on ${documents} after the app sent it. Until someone in finance checks them and resumes, `
    + "new invoices and credit notes go to Xero without the club's own GST figures and Xero works the GST out itself.";
}

/** The uncleared mismatches, oldest first: what the pause is made of. */
export async function listOpenXeroTaxOverrideMismatches(): Promise<XeroTaxOverrideMismatchView[]> {
  const rows = await prisma.xeroTaxOverrideMismatch.findMany({
    where: { clearedAt: null },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, createdAt: true, bookingId: true, documentRole: true, providerInvoiceId: true, invoiceNumber: true, documentKind: true, lines: true },
  });
  return rows.map((row) => ({ ...row, documentRole: asTaxOverrideRole(row.documentRole), lines: parseStoredLineTaxMismatches(row.lines) }));
}

/** A stored role, kept only when it is one the safeguard writes; anything else reads as the primary invoice. */
function asTaxOverrideRole(role: MemberMoneyExportDocumentRole | null): XeroTaxOverrideDocumentRole | null {
  return role === "SUPPLEMENTARY_BOOKING_INVOICE" || role === "MODIFICATION_CREDIT_NOTE" || role === "PRIMARY_BOOKING_INVOICE" ? role : null;
}

/**
 * #5208, #5473: the lines each earlier attempt under a document's idempotency
 * key stored (`invoices[0]` or `creditNotes[0]` of its request), newest first,
 * read before this attempt stores its own. Xero answers a replayed create with
 * the document the first request raised, so only an attempt that shows Xero
 * may have raised one counts: its operation holds the document's id, or its
 * stored response names one (#5473 review). An attempt refused or lost before
 * that is not an earlier document, so a difference in Xero's reply is compared
 * as on a first send. A read failure is logged and reads as no earlier attempt,
 * the same comparison: the pause can then trip on a replay, never miss a change.
 */
export async function readEarlierSentLines(idempotencyKey: string): Promise<LineItem[][]> {
  try {
    const operations = await prisma.xeroSyncOperation.findMany({
      where: { idempotencyKey },
      select: { requestPayload: true, responsePayload: true, xeroObjectId: true },
      orderBy: { createdAt: "desc" },
      take: 20,
    });
    return operations.flatMap(({ requestPayload, responsePayload, xeroObjectId }) => {
      if (!xeroObjectId && !responseNamesXeroDocument(responsePayload)) return [];
      const lines = storedInvoiceRequestLines(requestPayload).storedLines ?? storedCreditNoteRequestLines(requestPayload);
      return lines ? [lines] : [];
    });
  } catch (error) {
    logger.error({ err: error, idempotencyKey }, "Could not read the earlier requests under a Xero document's key");
    return [];
  }
}

/**
 * Compare what was sent with what Xero returned and, on a difference, record
 * it and pause the overrides. Lines sent without a `taxAmount` are never
 * compared, so a document sent while paused, or an update that copies Xero's
 * own amounts, can only trip the pause if Xero changed what it already held.
 * A create replayed under its idempotency key returns the ORIGINAL invoice, so
 * a reply is not compared when an earlier attempt under the key sent other
 * line tax (`earlierSent`, e.g. sent while paused or by the release before),
 * or when its lines bill other amounts; the manifest records either as its own
 * conflict.
 * Never throws: the sync operation's outcome is not this check's to change.
 */
export async function recordXeroTaxOverrideMismatch(input: {
  xeroSyncOperationId: string;
  bookingId: string;
  /** Which of the three documents this is (#5473). */
  documentRole: XeroTaxOverrideDocumentRole;
  /** The Xero invoice's id, or the credit note's. */
  providerInvoiceId: string;
  invoiceNumber: string | null;
  documentKind: "CREATE" | "UPDATE";
  sent: ReadonlyArray<LineItem>;
  returned: ReadonlyArray<LineItem>;
  /** The lines each earlier attempt under the same idempotency key stored. */
  earlierSent?: ReadonlyArray<ReadonlyArray<LineItem>>;
}): Promise<void> {
  if (earlierAttemptSentOtherLineTax(input.earlierSent ?? [], input.sent)) {
    logger.info({ bookingId: input.bookingId, xeroSyncOperationId: input.xeroSyncOperationId }, "An earlier attempt sent other line tax, so Xero's reply may be its invoice; GST not compared");
    return;
  }
  if (!billsTheSameLines(input.sent, input.returned)) return;
  const lines = lineTaxMismatches(input.sent, input.returned);
  if (lines.length === 0) return;
  const { xeroSyncOperationId, bookingId, documentRole, providerInvoiceId, invoiceNumber, documentKind } = input;
  const document = xeroTaxOverrideDocumentLabel(documentRole).toLowerCase();
  try {
    await prisma.$transaction(async (tx) => {
      const row = await tx.xeroTaxOverrideMismatch.create({
        data: { xeroSyncOperationId, bookingId, documentRole, providerInvoiceId, invoiceNumber, documentKind, lines: lines as unknown as Prisma.InputJsonArray },
        select: { id: true },
      });
      await tx.auditLog.create(
        buildStructuredAuditLogCreateArgs({
          action: "XERO_TAX_OVERRIDES_PAUSED",
          entity: { type: "XeroTaxOverrideMismatch", id: row.id },
          category: "xero",
          severity: "important",
          outcome: "failure",
          summary: `Xero changed the GST on ${document} ${invoiceNumber ?? providerInvoiceId}; GST overrides are paused`,
          metadata: { bookingId, documentRole, providerInvoiceId, xeroSyncOperationId, documentKind, lines },
        }),
      );
    });
    logger.warn({ bookingId, documentRole, providerInvoiceId, xeroSyncOperationId, lines }, `Xero changed the GST the app sent on ${document} ${invoiceNumber ?? providerInvoiceId}; GST overrides are paused until finance resumes them`);
  } catch (error) {
    if (isPrismaKnownUniqueConstraintError(error)) {
      logger.info({ bookingId, providerInvoiceId, xeroSyncOperationId }, "This operation's GST mismatch was already recorded");
      return;
    }
    logger.error({ err: error, bookingId, providerInvoiceId, xeroSyncOperationId, lines }, "Could not record a GST mismatch Xero returned; the GST overrides were NOT paused");
  }
}

/**
 * Clear the named mismatches, once a finance officer has checked them. Only
 * rows still open and in the list are claimed; a lost claim (another officer
 * cleared them first) writes no audit row. Overrides resume on the next outbox
 * run once no row is open; nothing is re-sent.
 */
export async function clearXeroTaxOverridePause(memberId: string, ids: readonly string[], note: string): Promise<{ cleared: number }> {
  if (ids.length === 0) return { cleared: 0 };
  return prisma.$transaction(async (tx) => {
    const { count } = await tx.xeroTaxOverrideMismatch.updateMany({
      where: { id: { in: [...ids] }, clearedAt: null },
      data: { clearedAt: new Date(), clearedByMemberId: memberId, clearNote: note },
    });
    if (count > 0) {
      await tx.auditLog.create(
        buildStructuredAuditLogCreateArgs({
          action: "XERO_TAX_OVERRIDE_PAUSE_CLEARED",
          actor: { memberId },
          entity: { type: "XeroTaxOverrideMismatch", id: null },
          category: "admin",
          severity: "important",
          outcome: "success",
          summary: `GST overrides resumed: ${count} flagged document${count === 1 ? "" : "s"} checked`,
          metadata: { ids: [...ids], cleared: count, note },
        }),
      );
    }
    return { cleared: count };
  });
}
