/**
 * A booking invoice's operation row that NAMES ITS INVOICE before the booking is
 * linked to it (`INV-INT-058`): an officer's Resolve writes it (ALP-1198,
 * `xero-resolve-booking-invoice.ts`), and so does the app, as soon as Xero
 * answers a create (ALP-1294).
 *
 * WHY THE APP DOES. The link's save waits for `lock(1)`, so it can fail after
 * the invoice is there; by the time of a Retry Xero may have forgotten the
 * request, and a second send would make a second invoice. A run that finds its
 * invoice named reads that one instead (`xero-named-invoice.ts`). The link's save
 * clears the app's own mark: from then on the payment says which invoice it is.
 */
import type { Prisma } from "@prisma/client";
import type { Invoice } from "xero-node";

import logger from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { asRecord } from "@/lib/xero-json";
import { buildXeroInvoiceUrl, stripXeroOrgShortCode } from "@/lib/xero-links";
import { sanitizeForJson } from "@/lib/xero-sync";
import { BookingInvoiceNotRecordedError } from "@/lib/xero-unrecorded-booking-invoice";

/** Who wrote an invoice's id on its row: an officer who found it, or the app as Xero answered. */
export type InvoiceNamedBy = "officer" | "app";

/** On the row's stored request once its invoice is named. The row's own object fields say which. */
const NAMED_BY_KEYS = { officer: "invoiceNamedByOfficer", app: "invoiceNamedByApp" } as const satisfies Record<InvoiceNamedBy, string>;

/** What an officer's invoice was checked against where the app's own request raised nothing: what the booking was worth then (ALP-1295). */
const CHECKED_CENTS_KEY = "namedInvoiceCheckedCents";
const CHECKED_FEE_KEY = "namedInvoiceCheckedFeeCents";

export function namedInvoiceCheckedFeeCents(requestPayload: unknown): number | null {
  const fee = asRecord(requestPayload)?.[CHECKED_FEE_KEY];
  return typeof fee === "number" ? fee : null;
}
/** The officer had marked the row non-replayable. Naming the invoice lifts that, since its run then only reads it; forgetting the invoice puts it back (ALP-1295). */
const WAS_NON_REPLAYABLE_KEY = "nonReplayableBeforeNamed";

/** The cents an officer's invoice was checked against, where that is not what the stored request asked for; else null. */
export function namedInvoiceCheckedCents(requestPayload: unknown): number | null {
  const cents = asRecord(requestPayload)?.[CHECKED_CENTS_KEY];
  return typeof cents === "number" ? cents : null;
}

/** Whether naming the invoice lifted an officer's non-replayable mark. */
export const wasNonReplayable = (requestPayload: unknown): boolean => asRecord(requestPayload)?.[WAS_NON_REPLAYABLE_KEY] === true;

/** A stored request with what an officer's answer adds to it. */
export function requestWithOfficerCheck(requestPayload: unknown, check: { checkedCents: number | null; checkedFeeCents?: number | null; nonReplayable: boolean }): Record<string, unknown> {
  return {
    ...asRecord(requestPayload),
    ...(check.checkedCents === null ? {} : { [CHECKED_CENTS_KEY]: check.checkedCents }),
    ...(check.checkedFeeCents == null ? {} : { [CHECKED_FEE_KEY]: check.checkedFeeCents }),
    ...(check.nonReplayable ? { [WAS_NON_REPLAYABLE_KEY]: true } : {}),
  };
}

/** A stored request with the mark that its row names an invoice, and who named it. */
export function requestNamingInvoice(requestPayload: unknown, by: InvoiceNamedBy) {
  return sanitizeForJson({ ...(asRecord(requestPayload) ?? {}), [NAMED_BY_KEYS[by]]: true });
}

/** Names the invoice on the row `where` still matches: the one write of it, for an officer's Resolve and for the app itself. Whether the claim was won. */
export async function nameInvoiceOnRowWhere(
  db: Pick<Prisma.TransactionClient, "xeroSyncOperation">,
  where: Prisma.XeroSyncOperationWhereInput & { id: string },
  naming: { requestPayload: unknown; invoice: { invoiceId: string; invoiceNumber: string | null }; by: InvoiceNamedBy },
): Promise<boolean> {
  const { requestPayload, invoice, by } = naming;
  const named = await db.xeroSyncOperation.updateMany({
    where,
    data: {
      xeroObjectType: "INVOICE",
      xeroObjectId: invoice.invoiceId,
      xeroObjectNumber: invoice.invoiceNumber,
      xeroObjectUrl: stripXeroOrgShortCode(buildXeroInvoiceUrl(invoice.invoiceId)),
      requestPayload: requestNamingInvoice(requestPayload, by),
      ...(by === "officer" ? { replayable: true } : {}),
    },
  });
  return named.count === 1;
}

/** A stored request without the marks, of these writers, that its row names an invoice. */
export function requestWithoutInvoiceMark(requestPayload: unknown, by: readonly InvoiceNamedBy[]): Record<string, unknown> {
  const request = { ...asRecord(requestPayload) };
  for (const who of by) delete request[NAMED_BY_KEYS[who]];
  if (by.includes("officer")) for (const key of [CHECKED_CENTS_KEY, CHECKED_FEE_KEY, WAS_NON_REPLAYABLE_KEY]) delete request[key];
  return request;
}

/** Who named this row's invoice, where no run has finished it yet; else null. */
export function invoiceNamedBy(row: { status: string; xeroObjectId: string | null; requestPayload: unknown }): InvoiceNamedBy | null {
  if (row.xeroObjectId === null || row.status === "SUCCEEDED" || row.status === "CANCELLED") return null;
  const request = asRecord(row.requestPayload);
  if (request?.[NAMED_BY_KEYS.officer] === true) return "officer";
  return request?.[NAMED_BY_KEYS.app] === true ? "app" : null;
}

/** Whether this row names its invoice, which a run has still to finish. */
export function namesItsInvoice(row: { status: string; xeroObjectId: string | null; requestPayload: unknown }): row is typeof row & { xeroObjectId: string } {
  return invoiceNamedBy(row) !== null;
}

/** How often the write of a made invoice's id is tried before its run stops. */
const NAME_INVOICE_ATTEMPTS = 3;

/**
 * ALP-1294: writes the invoice Xero has just made on its row, before anything
 * else happens to it. One guarded update and no advisory key, so it waits for no
 * cancel (`INV-LOCK-001`). It lands whoever holds the row now, a later run too:
 * the invoice is there, and that is what the row must say. It never replaces
 * another invoice or a finished outcome. Where it cannot be written the run stops,
 * and its row waits for an officer ({@link BookingInvoiceNotRecordedError}).
 */
export async function nameMadeInvoiceOnRow(operationId: string, invoice: Pick<Invoice, "invoiceNumber"> & { invoiceID: string }): Promise<void> {
  const made = { invoiceId: invoice.invoiceID, invoiceNumber: invoice.invoiceNumber ?? null };
  let cause: unknown;
  for (let attempt = 1; attempt <= NAME_INVOICE_ATTEMPTS; attempt += 1) {
    try {
      const row = await prisma.xeroSyncOperation.findUnique({ where: { id: operationId }, select: { status: true, xeroObjectId: true, requestPayload: true, updatedAt: true } });
      if (!row) break;
      if (row.status === "SUCCEEDED" && row.xeroObjectId === made.invoiceId) return; // Another run of this row has recorded this very invoice.
      const claim = { id: operationId, updatedAt: row.updatedAt, status: { notIn: ["SUCCEEDED", "CANCELLED"] }, manuallyResolvedAt: null, OR: [{ xeroObjectId: null }, { xeroObjectId: made.invoiceId }] } satisfies Prisma.XeroSyncOperationWhereInput;
      if (await nameInvoiceOnRowWhere(prisma, claim, { requestPayload: row.requestPayload, invoice: made, by: "app" })) return;
    } catch (error) {
      cause = error;
    }
  }
  logger.error({ err: cause, operationId, ...made }, "Xero made a booking's invoice, but its id could not be written on the operation, so the run stops before its payment and email (ALP-1294)");
  throw new BookingInvoiceNotRecordedError(made.invoiceId, made.invoiceNumber, cause === undefined ? undefined : { cause });
}

/** In the link's own transaction: the payment now names the invoice, so the row the app wrote it on no longer has to, and a later run takes the exit for a linked one. */
export async function clearAppInvoiceMark(tx: Prisma.TransactionClient, operationId: string | undefined): Promise<void> {
  if (!operationId) return;
  const row = await tx.xeroSyncOperation.findUnique({ where: { id: operationId }, select: { requestPayload: true } });
  await tx.xeroSyncOperation.update({ where: { id: operationId }, data: { requestPayload: sanitizeForJson(requestWithoutInvoiceMark(row?.requestPayload, ["app"])) } });
}
