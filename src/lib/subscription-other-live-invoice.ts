/**
 * A member's season held by TWO live Xero invoices (ALP-1343, `INV-MONEY-059`).
 *
 * A season row (`MemberSubscription`) names one invoice. When the app raises
 * the member's own, it moves the row to it, because a cancellation credits the
 * invoice on that row. If the row was already on a different live invoice,
 * such as one for the whole family raised in Xero on a child's contact, that
 * one would be forgotten and the family billed again.
 *
 * So the other invoice is KEPT, as an active `XeroObjectLink` on the row under
 * its own role, and AN OFFICER IS TOLD, by a Xero Operations review task. Two
 * writers move a row onto a charge's invoice and both record it here: the
 * invoice worker (`xero-subscription-invoices.ts`), and the membership check
 * (`xero-membership-sync.ts`) when one that began before the worker saved the
 * other invoice after it. The family billing hold reads it
 * (`subscription-family-invoice-holds.ts`), and it is retired once Xero says
 * the invoice is voided or deleted.
 *
 * No season, lodge or global key is taken. The covered season rows are locked
 * in id order and read again, so nothing puts another invoice on a row between
 * that read and the move, and the two writers cannot both raise the task
 * (`INV-LOCK-001`..`003`, `docs/CONCURRENCY_AND_LOCKING.md`).
 */
import { Prisma, type PrismaClient } from "@prisma/client";
import { Invoice, type XeroClient } from "xero-node";

import logger from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { redactSensitiveText } from "@/lib/redact-sensitive-json";
import { callXeroApi } from "@/lib/xero-api-client";
import { HAND_MADE_DOCUMENT_READ } from "@/lib/xero-hand-made-document";
import { SECOND_LIVE_SUBSCRIPTION_INVOICE_CODE } from "@/lib/xero-operation-error-codes";
import { PRIMARY_INVOICE_REVIEW_ENTITY_TYPE } from "@/lib/xero-primary-invoice-review-task";
import { sanitizeForJson, upsertXeroObjectLink } from "@/lib/xero-sync";

/** The link role of a live invoice a season row was moved off. */
export const OTHER_SUBSCRIPTION_INVOICE_ROLE = "OTHER_SUBSCRIPTION_INVOICE";

type InvoiceName = { id: string; number: string | null };

const isGone = (status: unknown) => status === Invoice.StatusEnum.VOIDED || status === Invoice.StatusEnum.DELETED;

/** The rows on an invoice other than this one. */
const onAnotherInvoice = (rowIds: readonly string[], invoiceId: string) => ({
  id: { in: [...rowIds] },
  AND: [{ xeroInvoiceId: { not: null } }, { xeroInvoiceId: { not: invoiceId } }],
}) satisfies Prisma.MemberSubscriptionWhereInput;

/**
 * The invoices these rows are on, other than `invoiceId`, that Xero says are
 * voided or deleted. Asked BEFORE the transaction that moves the rows, one
 * read per invoice, and only when a row is on another one.
 *
 * It never throws. The member's own invoice is already in Xero and still has
 * to be saved, so an invoice Xero cannot be asked about counts as live: an
 * officer looks at one too many rather than a family being billed twice.
 */
export async function readVoidedOtherInvoices(
  { xero, tenantId }: { xero: XeroClient; tenantId: string },
  { rowIds, invoiceId }: { rowIds: readonly string[]; invoiceId: string },
): Promise<ReadonlySet<string>> {
  const voided = new Set<string>();
  if (rowIds.length === 0) return voided;
  try {
    const rows = await prisma.memberSubscription.findMany({ where: onAnotherInvoice(rowIds, invoiceId), select: { xeroInvoiceId: true } });
    for (const otherId of new Set(rows.flatMap((row) => row.xeroInvoiceId ?? []))) {
      try {
        const response = await callXeroApi(() => xero.accountingApi.getInvoice(tenantId, otherId), {
          operation: "getInvoice",
          resourceType: "INVOICE",
          workflow: "readVoidedOtherInvoices",
          context: `other invoice ${otherId} on a season row`,
          ...HAND_MADE_DOCUMENT_READ,
        });
        if (isGone(response.body.invoices?.[0]?.status)) voided.add(otherId);
      } catch (err) {
        logger.warn({ err, otherInvoiceId: otherId, invoiceId }, "Could not read the other invoice on a season row; it is treated as live");
      }
    }
  } catch (err) {
    logger.warn({ err, invoiceId }, "Could not read which season rows are on another invoice; any found is treated as live");
  }
  return voided;
}

/**
 * Records every live invoice these rows are about to be moved off, in the
 * transaction that moves them. A row on this same invoice, on none, or on one
 * read as voided records nothing. An invoice linked since that read was never
 * asked about, so it counts as live. A PAID row is included: the worker leaves
 * it where it is, but its next check moves it.
 */
export async function recordOtherLiveInvoices(
  tx: Prisma.TransactionClient,
  { rowIds, invoice, seasonYear, voidedInvoiceIds }: {
    rowIds: readonly string[];
    /** The charge's own invoice, which the rows move to. */
    invoice: InvoiceName;
    seasonYear: number;
    voidedInvoiceIds: ReadonlySet<string>;
  },
): Promise<void> {
  if (rowIds.length === 0) return;
  await tx.$executeRaw`SELECT 1 FROM "MemberSubscription" WHERE "id" IN (${Prisma.join([...rowIds])}) ORDER BY "id" FOR NO KEY UPDATE`;
  const rows = await tx.memberSubscription.findMany({
    where: onAnotherInvoice(rowIds, invoice.id),
    orderBy: { id: "asc" },
    select: { id: true, xeroInvoiceId: true, xeroInvoiceNumber: true },
  });
  for (const row of rows) {
    if (!row.xeroInvoiceId || voidedInvoiceIds.has(row.xeroInvoiceId)) continue;
    const other = { id: row.xeroInvoiceId, number: row.xeroInvoiceNumber };
    await upsertXeroObjectLink({
      localModel: "MemberSubscription",
      localId: row.id,
      xeroObjectType: "SUBSCRIPTION",
      xeroObjectId: other.id,
      xeroObjectNumber: other.number,
      role: OTHER_SUBSCRIPTION_INVOICE_ROLE,
      metadata: { seasonYear },
    }, { store: tx });
    await raiseSecondInvoiceTask(tx, { rowId: row.id, other, own: invoice, seasonYear });
  }
}

/** The redactor blanks a whole message over a number that reads like a phone or account number, so the Xero id stands in for one. */
const shownAs = ({ id, number }: InvoiceName) => (number && redactSensitiveText(number) === number ? number : id);

// test seam
export function secondLiveInvoiceMessage(other: InvoiceName, own: InvoiceName): string {
  const [first, second] = [shownAs(other), shownAs(own)];
  return `This member has two live subscription invoices in Xero for the same season: ${first}, which was already on their record, and ${second}, which the app raised for them and emails as usual. `
    + `Check both in Xero. If ${first} already covers everyone billed on ${second}, void ${second} in Xero, and give back anything paid on it. `
    + `Xero will not void an invoice that holds a payment, so in that case credit ${second} and refund the money in Xero instead. `
    + "If both are right, change nothing. Then choose Resolve (fixed in Xero).";
}

/**
 * Raises the officer's task: a FAILED, non-replayable `REVIEW` operation in one
 * insert, for the reasons `raisePrimaryInvoiceReviewTask` gives. One for a row
 * and pair of invoices, ever: an officer who resolved it has answered. The
 * caller holds the row's lock, so two writers cannot both find none.
 */
async function raiseSecondInvoiceTask(
  tx: Prisma.TransactionClient,
  { rowId, other, own, seasonYear }: { rowId: string; other: InvoiceName; own: InvoiceName; seasonYear: number },
): Promise<void> {
  const task = {
    entityType: PRIMARY_INVOICE_REVIEW_ENTITY_TYPE,
    operationType: SECOND_LIVE_SUBSCRIPTION_INVOICE_CODE,
    correlationKey: `second-live-subscription-invoice:${rowId}:${[other.id, own.id].sort().join(":")}`,
  };
  if (await tx.xeroSyncOperation.findFirst({ where: task, select: { id: true } })) return;
  const now = new Date();
  await tx.xeroSyncOperation.create({
    data: {
      ...task,
      direction: "OUTBOUND",
      localModel: "MemberSubscription",
      localId: rowId,
      status: "FAILED",
      replayable: false,
      lastErrorCode: SECOND_LIVE_SUBSCRIPTION_INVOICE_CODE,
      lastErrorMessage: redactSensitiveText(secondLiveInvoiceMessage(other, own)),
      requestPayload: sanitizeForJson({ seasonYear, otherInvoiceId: other.id, ownInvoiceId: own.id }),
      startedAt: now,
      completedAt: now,
    },
    select: { id: true },
  });
}

/** Stops counting another invoice once Xero shows it voided or deleted. Xero never brings one back. */
export async function retireVoidedOtherInvoices(invoices: readonly Pick<Invoice, "invoiceID" | "status">[]): Promise<void> {
  const goneIds = invoices.flatMap(({ invoiceID, status }) => (invoiceID && isGone(status) ? [invoiceID] : []));
  if (goneIds.length === 0) return;
  await prisma.xeroObjectLink.updateMany({
    where: { localModel: "MemberSubscription", role: OTHER_SUBSCRIPTION_INVOICE_ROLE, xeroObjectId: { in: goneIds }, active: true },
    data: { active: false },
  });
}

/** Every other live invoice recorded, by season row id, in a stable order. */
export async function findOtherLiveInvoices(db: Prisma.TransactionClient | PrismaClient): Promise<ReadonlyMap<string, InvoiceName[]>> {
  const links = await db.xeroObjectLink.findMany({
    where: { localModel: "MemberSubscription", role: OTHER_SUBSCRIPTION_INVOICE_ROLE, active: true },
    orderBy: [{ localId: "asc" }, { xeroObjectId: "asc" }],
    select: { localId: true, xeroObjectId: true, xeroObjectNumber: true },
  });
  const byRow = new Map<string, InvoiceName[]>();
  for (const link of links) {
    byRow.set(link.localId, [...(byRow.get(link.localId) ?? []), { id: link.xeroObjectId, number: link.xeroObjectNumber }]);
  }
  return byRow;
}
