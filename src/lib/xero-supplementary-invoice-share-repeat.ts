import "server-only";

import { isDeepStrictEqual } from "node:util";

import type { XeroSyncOperation } from "@prisma/client";

import type { ClubFormat } from "@/lib/club-format";
import logger from "@/lib/logger";
import { providerAmountToCents } from "@/lib/money-provider-amount";
import { prisma } from "@/lib/prisma";
import { asArray, asRecord, readNumber, readString } from "@/lib/xero-json";
import { supplementaryInvoiceBilledCents } from "@/lib/xero-operation-outbox-payload";
import { readStoredInvoiceTotalCents, recordedRepairPayment } from "@/lib/xero-partial-invoice-repair-amount";
import { isStandingInvoiceLink, readCreateSendingStamp, readSupplementaryInvoiceAttempts, sameChanges, type StoredSend } from "@/lib/xero-supplementary-invoice-attempts";
import { newestFirst, planSupplementaryInvoiceRetry, readSupplementaryPayload, type SupplementaryRetrySource } from "@/lib/xero-supplementary-invoice-retry-source";

/**
 * ALP-1179 (`INV-PAY-183`): A SHARE THAT SETTLES AFTER A LOST REPLY.
 *
 * Xero took a change's $90.00 invoice and its answer never arrived. A $30.00
 * share settling next could not be billed: nobody could say whether the $90.00
 * was in Xero. While Xero still remembers the key, asking for that same invoice
 * again answers the question without raising another. So the settlement asks
 * once, and only then may bill its own share beside it.
 *
 * WHAT CAME BACK IS HELD TO WHAT WAS STORED. The share is billed only where the
 * finished retry's amount, payment, booking change, contact, body and key all
 * match the request the lost send stored, Xero answers with an authorised or paid
 * invoice, and that invoice cannot already hold the share. Any doubt answers
 * false, and the share is recorded for an officer as before.
 */

/** The request a repeat sends, as read before it was sent. */
interface RepeatedRequest {
  source: SupplementaryRetrySource;
  repeats: StoredSend;
}

/** The newest failed attempt whose retry would repeat a send Xero never answered; none while any attempt is queued, running or waiting (the plan refuses). */
async function attemptToRepeat(bookingModificationId: string): Promise<(RepeatedRequest & { operationId: string }) | null> {
  const { rows } = await readSupplementaryInvoiceAttempts(prisma, { localModel: "BookingModification", changeIds: [bookingModificationId] });
  const failed = rows
    .filter((row) => row.localId === bookingModificationId && row.status === "FAILED" && row.manuallyResolvedAt === null)
    .sort(newestFirst);
  for (const row of failed) {
    const plan = await planSupplementaryInvoiceRetry(row);
    if (plan?.kind === "replay" && plan.repeats) return { operationId: row.id, source: plan.source, repeats: plan.repeats };
  }
  return null;
}

const onlyInvoice = (invoices: unknown) => {
  const all = asArray(invoices);
  return all.length === 1 ? asRecord(all[0]) : null;
};

/** What a queued request asked for that must not have moved: its amount, whether it records a payment, and which card payment. */
const askedFor = (row: Pick<XeroSyncOperation, "requestPayload">) => {
  const request = readSupplementaryPayload(row.requestPayload);
  return { cents: supplementaryInvoiceBilledCents(row.requestPayload), recordPayment: request?.recordPayment !== false, paymentIntentId: request?.paymentIntentId ?? null };
};

/**
 * What the finished retry fails to match, or null where the share may be billed
 * beside its invoice. Read again from the rows, never from what the retry said.
 */
async function mismatchWith(request: RepeatedRequest, retryRowId: string, share: SettlingShare): Promise<string | null> {
  const { bookingModificationId } = share;
  const [finished, sender, queued, task, attempts, paymentLinks] = await Promise.all([
    prisma.xeroSyncOperation.findUnique({ where: { id: retryRowId } }),
    prisma.xeroSyncOperation.findUnique({ where: { id: request.repeats.operationId } }),
    prisma.xeroSyncOperation.findUnique({ where: { id: request.source.row.id } }),
    prisma.manualRefundTask.findUnique({ where: { id: share.reviewTaskId }, select: { completedAt: true } }),
    readSupplementaryInvoiceAttempts(prisma, { localModel: "BookingModification", changeIds: [bookingModificationId] }),
    prisma.xeroObjectLink.findMany({
      where: { localModel: "BookingModification", localId: bookingModificationId, xeroObjectType: "PAYMENT", role: "SUPPLEMENTARY_INVOICE_PAYMENT", active: true },
      select: { xeroObjectId: true, xeroObjectType: true, role: true, metadata: true },
    }),
  ]);
  if (!finished || !sender || !queued) return "a row is gone";
  if (finished.status !== "SUCCEEDED" || !finished.xeroObjectId) return "the retry did not finish whole";

  // The booking change: every row bills this one alone, and the invoice's link stands on it.
  const [sentStamp, finishedStamp] = [sender, finished].map((row) => readCreateSendingStamp(row.requestPayload));
  if (!sentStamp?.firstSentAt || !finishedStamp?.sentAt) return "a send left no stamp";
  const anchored = [finished, sender, queued].every((row) => row.localModel === "BookingModification" && row.localId === bookingModificationId);
  const billsThisAlone = [sentStamp.billedChangeIds, finishedStamp.billedChangeIds, attempts.billedChangeIds(queued)].every((ids) => sameChanges(ids, [bookingModificationId]));
  if (!anchored || !billsThisAlone) return "it bills another booking change";
  if (!attempts.links.some((link) => link.localId === bookingModificationId && link.xeroObjectId === finished.xeroObjectId && isStandingInvoiceLink(link))) return "its invoice is not linked";

  // The request: the same key and the same body, word for word.
  const sentInvoices = asRecord(sender.requestPayload)?.invoices;
  if (sentStamp.key !== finishedStamp.key || finished.correlationKey !== sentStamp.key) return "it went under another key";
  if (!onlyInvoice(sentInvoices) || !isDeepStrictEqual(asRecord(finished.requestPayload)?.invoices, sentInvoices)) return "its body changed";

  // The amount: Xero's total, the stored lines, both stamps and the queued figures.
  const response = asRecord(finished.responsePayload);
  const raised = onlyInvoice(asRecord(response?.invoice)?.invoices);
  if (readString(raised?.invoiceID) !== finished.xeroObjectId) return "Xero's answer names another invoice";
  // The invoice itself, by what Xero's answer says of it: owed or paid, and on the contact the stored request names.
  if (raised?.status !== "AUTHORISED" && raised?.status !== "PAID") return "its invoice is not authorised or paid";
  const contactOf = (invoice: unknown) => readString(asRecord(asRecord(invoice)?.contact)?.contactID);
  const contactId = contactOf(onlyInvoice(sentInvoices));
  if (!contactId || contactOf(raised) !== contactId) return "its invoice is on another contact";
  const asked = askedFor(queued);
  const cents = providerAmountToCents(readNumber(raised?.total));
  const storedCents = readStoredInvoiceTotalCents({ requestPayload: { invoices: sentInvoices }, responsePayload: null });
  if (cents === null || [storedCents, sentStamp.cents, finishedStamp.cents, asked.cents].some((other) => other !== cents)) return "the amounts differ";
  if (cents > share.totalCents - share.shareCents) return "it may bill this share already";
  // A send that went before this share was settled cannot hold it, whatever the totals come to.
  if (!task?.completedAt || Date.parse(sentStamp.sentAt ?? sentStamp.firstSentAt) >= task.completedAt.getTime()) return "it may have been sent with this share";

  // The payment: recorded or left out as the request says, for the same card payment.
  if (!isDeepStrictEqual(asked, askedFor(request.source.row))) return "the queued request changed";
  const payment = asRecord(response?.payment);
  if (response?.paymentError || response?.paymentSkipped !== !asked.recordPayment) return "its payment is not what was asked for";
  if (!asked.recordPayment) return payment ? "a payment was recorded" : null;
  const recorded = recordedRepairPayment(paymentLinks, { invoiceId: finished.xeroObjectId, amountCents: cents });
  return recorded && recorded.paymentId === readString(payment?.paymentID) ? null : "its payment is not linked";
}

interface SettlingShare {
  bookingModificationId: string;
  reviewTaskId: string;
  /** The change's settled total, this share included. */
  totalCents: number;
  shareCents: number;
}

/**
 * Asks Xero once more, after the settlement committed and with no lock held, for
 * the invoice it never answered for. True only where the share may now be billed
 * on its own. The officer's request waits on it: one try of each write
 * (`tryOnce`), ended after 30 seconds. Never throws. A caller with no single
 * share of its own, or nothing to bill, asks nothing.
 */
export async function repeatUnansweredInvoiceForShare({
  bookingModificationId, reviewTaskId, totalCents, shareCents, createdByMemberId, format,
}: Omit<SettlingShare, "reviewTaskId" | "shareCents"> & { reviewTaskId: string | null; shareCents: number | null; createdByMemberId?: string; format: ClubFormat }): Promise<boolean> {
  if (reviewTaskId === null || shareCents === null || shareCents <= 0) return false;
  try {
    const request = await attemptToRepeat(bookingModificationId);
    if (!request) return false;
    const { retryXeroSyncOperation } = await import("@/lib/xero-operation-retry");
    const { retryRowId } = await retryXeroSyncOperation(request.operationId, format, { createdByMemberId, repeatForShare: { reviewTaskId, cents: shareCents } });
    const mismatch = retryRowId ? await mismatchWith(request, retryRowId, { bookingModificationId, reviewTaskId, totalCents, shareCents }) : "the retry left no row";
    if (mismatch === null) return true;
    logger.warn({ bookingModificationId, reviewTaskId, operationId: request.operationId, retryRowId, mismatch }, "Repeated an unanswered supplementary Xero invoice, but it does not match what was stored, so the settled share is left to an officer (ALP-1179)");
  } catch (err) {
    logger.warn({ err, bookingModificationId, reviewTaskId }, "Could not repeat an unanswered supplementary Xero invoice, so the settled share is left to an officer (ALP-1179)");
  }
  return false;
}
