import { Prisma, type MemberMoneyExportDocumentRole } from "@prisma/client";
import type { LineItem } from "xero-node";
import { buildStructuredAuditLogCreateArgs } from "@/lib/audit";
import logger from "@/lib/logger";
import type { XeroTaxOverrides } from "@/lib/member-money";
import { prisma } from "@/lib/prisma";
import { responseNamesXeroDocument, responseProvesXeroRefusedCreate, storedCreditNoteRequestLines, storedInvoiceRequestLines } from "@/lib/xero-json";
import { isXeroTaxOverrideDocumentRole, xeroTaxOverrideDocumentLabel, type XeroTaxOverrideDocumentRole } from "@/lib/xero-tax-override-document";
import { isPrismaKnownUniqueConstraintError } from "@/lib/prisma-known-errors";
import {
  billsTheSameLines,
  earlierAttemptsExplainingReply,
  lineTaxAmountsMatch,
  lineTaxMismatches,
  parseStoredLineTaxMismatches,
  type EarlierXeroAttempt,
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
  return isXeroTaxOverrideDocumentRole(role) ? role : null;
}

/**
 * #5208, #5473: the lines each earlier attempt under a document's idempotency
 * key stored (`invoices[0]` or `creditNotes[0]` of its request), newest first,
 * read before this attempt stores its own, each with how it ended as far as its
 * operation shows (`EarlierXeroAttemptOutcome`). Xero answers a replayed create
 * with the document the first request raised, so the reply to this attempt may
 * be an earlier attempt's document.
 *
 * A read failure is logged and reads as one attempt of unknown outcome that
 * stored no lines. The primary invoice then is not compared, as before #5473;
 * a slice document is, since no lines bill its total: the pause can then trip
 * on a replay, never miss a change.
 */
export async function readEarlierXeroAttempts(idempotencyKey: string): Promise<EarlierXeroAttempt[]> {
  try {
    const operations = await prisma.xeroSyncOperation.findMany({
      where: { idempotencyKey },
      select: { requestPayload: true, responsePayload: true, xeroObjectId: true },
      orderBy: { createdAt: "desc" },
      take: 20,
    });
    return operations.flatMap(({ requestPayload, responsePayload, xeroObjectId }) => {
      const lines = storedInvoiceRequestLines(requestPayload).storedLines ?? storedCreditNoteRequestLines(requestPayload);
      if (!lines) return [];
      const outcome = xeroObjectId || responseNamesXeroDocument(responsePayload) ? "RAISED" : responseProvesXeroRefusedCreate(responsePayload) ? "REFUSED" : "UNKNOWN";
      return [{ lines, outcome }];
    });
  } catch (error) {
    logger.error({ err: error, idempotencyKey }, "Could not read the earlier requests under a Xero document's key");
    return [{ lines: [], outcome: "UNKNOWN" }];
  }
}

/**
 * Compare what was sent with what Xero returned and, on a difference, record
 * it and pause the overrides. Lines sent without a `taxAmount` are never
 * compared, so a document sent while paused, or an update that copies Xero's
 * own amounts, can only trip the pause if Xero changed what it already held.
 *
 * A create replayed under its idempotency key returns the ORIGINAL document,
 * so a reply is not compared when an earlier attempt under the key may have
 * raised it with other line tax (e.g. sent while paused or by the release
 * before), or when its lines bill other amounts; the manifest records either
 * as its own conflict.
 *
 * Which earlier attempts count (the same reasoning as `INV-INT-041`). For a supplementary invoice
 * or an edit's credit note, `earlierAttemptsExplainingReply`: one that billed
 * the same total with other line tax, unless its stored response proves Xero
 * refused it, and whose lines the reply holds. An attempt whose outcome is
 * unknown (a lost reply, a timeout, a 5xx, still in flight) counts, so a lost
 * reply never pauses the club; a proven refusal does not, so Xero changing
 * the GST on the resend still does; nor does an attempt that sent tax the
 * reply does not hold, since Xero then changed one attempt's tax or the
 * other's. The primary invoice keeps #5208's rule unchanged: any earlier
 * attempt that stored other line tax, however it ended.
 *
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
  /** The earlier attempts under the same idempotency key (`readEarlierXeroAttempts`). */
  earlierAttempts?: ReadonlyArray<EarlierXeroAttempt>;
}): Promise<void> {
  const { xeroSyncOperationId, bookingId, documentRole, providerInvoiceId, invoiceNumber, documentKind } = input;
  let lines: XeroLineTaxMismatch[] = [];
  // The comparison sits inside the try as well: stored lines of an unexpected shape must not fail the operation.
  try {
    const earlierAttempts = input.earlierAttempts ?? [];
    const mayBeAnEarlierDocument = documentRole === "PRIMARY_BOOKING_INVOICE"
      ? earlierAttempts.some((earlier) => !lineTaxAmountsMatch(earlier.lines, input.sent))
      : earlierAttemptsExplainingReply(earlierAttempts, input.sent, input.returned).length > 0;
    if (mayBeAnEarlierDocument) {
      logger.info({ bookingId, xeroSyncOperationId }, "An earlier attempt sent other line tax, so Xero's reply may be its document; GST not compared");
      return;
    }
    if (!billsTheSameLines(input.sent, input.returned)) return;
    lines = lineTaxMismatches(input.sent, input.returned);
    if (lines.length === 0) return;
    const document = xeroTaxOverrideDocumentLabel(documentRole).toLowerCase();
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
