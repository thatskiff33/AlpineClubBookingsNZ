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
 * (`xero-membership-sync.ts`) even when the webhook beats the worker's save.
 * The member and family billing holds read the active links. A void or an
 * officer's exclusion retires a link without erasing it. One recorded while the
 * member was on a different Xero contact is ignored, not retired, so linking
 * the first contact again brings the hold back.
 *
 * No season, lodge or global key is taken. The covered season rows are locked
 * in id order and read again, so nothing puts another invoice on a row between
 * that read and the move, and the two writers cannot both raise the task
 * (`INV-LOCK-001`..`003`, `docs/CONCURRENCY_AND_LOCKING.md`).
 */
import { Prisma, type PrismaClient } from "@prisma/client";
import { Invoice, type XeroClient } from "xero-node";

import { settleHostingCoverageAfterCommit } from "@/lib/adult-member-hosting-coverage-drain";
import { enqueueHostingCoverageReevaluationForMember } from "@/lib/adult-member-hosting-review";
import { createAuditLog } from "@/lib/audit";
import { clubToday, dateOnlyInstantOf } from "@/lib/club-time";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import logger from "@/lib/logger";
import { UNINVOICED_SEASON_ROW } from "@/lib/member-season-subscription";
import { prisma } from "@/lib/prisma";
import { redactSensitiveText } from "@/lib/redact-sensitive-json";
import { callXeroApi } from "@/lib/xero-api-client";
import { HAND_MADE_DOCUMENT_READ } from "@/lib/xero-hand-made-document";
import { SECOND_LIVE_SUBSCRIPTION_INVOICE_CODE } from "@/lib/xero-operation-error-codes";
import { PRIMARY_INVOICE_REVIEW_ENTITY_TYPE } from "@/lib/xero-primary-invoice-review-task";
import { sanitizeForJson, upsertXeroObjectLink } from "@/lib/xero-sync";

/** The link role of a live invoice a season row was moved off. */
export const OTHER_SUBSCRIPTION_INVOICE_ROLE = "OTHER_SUBSCRIPTION_INVOICE";

const otherLink = { localModel: "MemberSubscription", xeroObjectType: "SUBSCRIPTION", role: OTHER_SUBSCRIPTION_INVOICE_ROLE };

type InvoiceName = { id: string; number: string | null };

const isGone = (status: unknown) => status === Invoice.StatusEnum.VOIDED || status === Invoice.StatusEnum.DELETED;

/** Season rows before their links, everywhere here: the recorder's order and the void's. */
const lockSeasonRows = (tx: Prisma.TransactionClient, rowIds: readonly string[]) =>
  tx.$executeRaw`SELECT 1 FROM "MemberSubscription" WHERE "id" IN (${Prisma.join([...rowIds])}) ORDER BY "id" FOR NO KEY UPDATE`;

/** The rows on an invoice other than this one. */
const onAnotherInvoice = (rowIds: readonly string[], invoiceId: string | null) => ({
  id: { in: [...rowIds] },
  AND: [{ xeroInvoiceId: { not: null } }, { xeroInvoiceId: { not: invoiceId } }],
}) satisfies Prisma.MemberSubscriptionWhereInput;

/**
 * The invoices these rows are on, other than `invoiceId`, that Xero says are
 * voided or deleted. Asked BEFORE the transaction that moves the rows, one
 * read per invoice, and only when a row is on another one.
 *
 * It never throws. The member's own invoice may already be in Xero and still
 * need saving, so an invoice Xero cannot be asked about counts as live: an
 * officer looks at one too many rather than a family being billed twice.
 */
export async function readVoidedOtherInvoices(
  { xero, tenantId }: { xero: XeroClient; tenantId: string },
  { rowIds, invoiceId }: { rowIds: readonly string[]; invoiceId: string | null },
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
  await lockSeasonRows(tx, rowIds);
  const rows = await tx.memberSubscription.findMany({
    where: onAnotherInvoice(rowIds, invoice.id),
    orderBy: { id: "asc" },
    select: { id: true, xeroInvoiceId: true, xeroInvoiceNumber: true, member: { select: { xeroContactId: true } } },
  });
  for (const row of rows) {
    if (!row.xeroInvoiceId || voidedInvoiceIds.has(row.xeroInvoiceId)) continue;
    const other = { id: row.xeroInvoiceId, number: row.xeroInvoiceNumber };
    // The app recorded this invoice as something else, such as a joining fee.
    if (await tx.xeroObjectLink.findFirst({
      where: { xeroObjectId: other.id, xeroObjectType: "INVOICE", role: { notIn: ["SUBSCRIPTION_INVOICE", "AGE_UP_CREDITED_INVOICE"] } },
      select: { id: true },
    })) continue;
    const link = await upsertXeroObjectLink({
      ...otherLink,
      createOnly: true,
      localId: row.id,
      xeroObjectId: other.id,
      xeroObjectNumber: other.number,
      metadata: { seasonYear, ...(row.member.xeroContactId ? { xeroContactId: row.member.xeroContactId } : {}) },
    }, { store: tx });
    if (link.active) await raiseSecondInvoiceTask(tx, { rowId: row.id, other, own: invoice, seasonYear });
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
    where: { ...otherLink, xeroObjectId: { in: goneIds }, active: true },
    data: { active: false },
  });
}

/**
 * Every other live invoice recorded, by season row id, in a stable order. One
 * recorded under a contact the member has since been moved off is not theirs,
 * so it is left out. An unlinked member has not been moved to another contact.
 */
export async function findOtherLiveInvoices(db: Prisma.TransactionClient | PrismaClient, rowId?: string): Promise<ReadonlyMap<string, InvoiceName[]>> {
  const links = await db.xeroObjectLink.findMany({
    where: { ...otherLink, active: true, ...(rowId ? { localId: rowId } : {}) },
    orderBy: [{ localId: "asc" }, { xeroObjectId: "asc" }],
    select: { localId: true, xeroObjectId: true, xeroObjectNumber: true, metadata: true },
  });
  const rows = links.length === 0 ? [] : await db.memberSubscription.findMany({
    where: { id: { in: links.map(({ localId }) => localId) } },
    select: { id: true, member: { select: { xeroContactId: true } } },
  });
  const contactNow = new Map(rows.map(({ id, member }) => [id, member.xeroContactId]));
  const byRow = new Map<string, InvoiceName[]>();
  for (const link of links) {
    const current = contactNow.get(link.localId);
    const recorded = (link.metadata as { xeroContactId?: string } | null)?.xeroContactId;
    if (current && recorded && current !== recorded) continue;
    byRow.set(link.localId, [...(byRow.get(link.localId) ?? []), { id: link.xeroObjectId, number: link.xeroObjectNumber }]);
  }
  return byRow;
}

/**
 * An officer's answer that another invoice is not this member's subscription
 * for the season. Only the call that retires the link writes the audit entry.
 * A check may since have put the row back on that invoice, so the row is
 * cleared of it too, as a void clears it. False when no active link matches.
 */
export async function excludeOtherSubscriptionInvoice(
  { memberId, seasonYear, invoiceId }: { memberId: string; seasonYear: number; invoiceId: string }, officerId: string,
): Promise<boolean> {
  // `INV-LOCK-004`: the club's day is read before the transaction opens.
  const today = dateOnlyInstantOf(clubToday(await readClubTimeZoneOutsideRequest()));
  const outcome = await prisma.$transaction(async (tx) => {
    const row = await tx.memberSubscription.findUnique({ where: { memberId_seasonYear: { memberId, seasonYear } }, select: { id: true } });
    if (!row) return { excluded: false, cleared: false };
    await lockSeasonRows(tx, [row.id]);
    const retired = await tx.xeroObjectLink.updateMany({
      where: { ...otherLink, localId: row.id, xeroObjectId: invoiceId, active: true },
      data: { active: false },
    });
    if (retired.count === 0) return { excluded: false, cleared: false };
    const { count } = await tx.memberSubscription.updateMany({ where: { id: row.id, xeroInvoiceId: invoiceId }, data: UNINVOICED_SEASON_ROW });
    await tx.xeroObjectLink.updateMany({
      where: { localModel: otherLink.localModel, localId: row.id, xeroObjectId: invoiceId, role: "SUBSCRIPTION_INVOICE", active: true },
      data: { active: false },
    });
    await createAuditLog({
      action: "membership-subscription-billing.exclude-other-invoice", category: "payment",
      entityType: "MemberSubscription", entityId: row.id, memberId: officerId, targetId: memberId,
      details: JSON.stringify({ seasonYear, invoiceId }),
    }, tx);
    if (count > 0) await enqueueHostingCoverageReevaluationForMember(memberId, tx, today, { cause: "SYSTEM_CHANGE" });
    return { excluded: true, cleared: count > 0 };
  });
  if (outcome.cleared) await settleHostingCoverageAfterCommit({ limit: 50 });
  return outcome.excluded;
}

/** Leaves out invoices voided or excluded for this row, so a check cannot link one again. */
export async function withoutRetiredOtherInvoices(invoices: Invoice[], rowId?: string): Promise<Invoice[]> {
  if (!rowId || !invoices.length) return invoices;
  const retired = await prisma.xeroObjectLink.findMany({
    where: { ...otherLink, localId: rowId, active: false }, select: { xeroObjectId: true },
  });
  const ids = new Set(retired.map(({ xeroObjectId }) => xeroObjectId));
  return invoices.filter(({ invoiceID }) => !invoiceID || !ids.has(invoiceID));
}
