/**
 * Where an invoice-clearing credit note is allocated (`INV-PAY-017`, #3535).
 *
 * The note is sized over the booking's whole invoicing — the primary invoice
 * plus, for a booking edited upward, the booking change's supplementary
 * invoice, which also carries the change fee (`unpaidInvoiceClearingAmountCents`).
 * Allocating all of it to the primary invoice asked Xero to allocate more than
 * that invoice owes, so Xero refused and the note floated with both invoices
 * open. The note is therefore allocated across the booking's open invoices,
 * the primary first and then each supplementary invoice in the order it was
 * raised, each up to what Xero says it still owes.
 *
 * When those invoices together owe LESS than the note — part of the booking
 * was paid, or an invoice the note is sized for was never raised — nothing is
 * allocated and no note is created: the builder fails the operation with the
 * shortfall, visibly, rather than leaving a note that says the booking was not
 * paid floating against money that was (a part-paid invoice is #3643's).
 *
 * The plan is recorded on the operation (`allocations`), so a PARTIAL note's
 * repair re-allocates exactly what was planned instead of re-deriving it from
 * invoices the first attempt already changed.
 */
import type { Prisma } from "@prisma/client";
import type { XeroClient } from "xero-node";
import { prisma } from "@/lib/prisma";
import { callXeroApi } from "@/lib/xero-api-client";
import { providerAmountToCents } from "@/lib/money-provider-amount";
import { asRecord, readNumber, readString } from "@/lib/xero-json";
import { formatCents } from "@/lib/utils";
import { REDACTED_SECRET } from "@/lib/redact-sensitive-json";
import { XERO_OUTBOX_MODIFICATION_CREDIT_NOTE_TYPE } from "@/lib/xero-operation-outbox-payload";
import {
  readModificationNoteWording,
  type ModificationNoteWording,
} from "@/lib/xero-refund-method";
import type { ClubFormat } from "@/lib/club-format";
import { CLEARING_ALLOCATION_LINK_WHERE, NOTE_ALLOCATION_ROLE, ROLELESS_ALLOCATION_ROLE } from "@/lib/xero-note-allocation-link-roles";
import { CLEARING_TARGET_LINK_ROLES, linkAllocatesClearingTarget, type ClearingAllocationLink, type ClearingAllocationTarget } from "@/lib/xero-clearing-allocation-links";

/** The fixed opening of the shortfall message, which the repair tool reads back. */
const CLEARING_ALLOCATION_SHORTFALL_MARKER = "The booking's open Xero invoices owe ";

/**
 * A FAILED clearing row whose error is the shortfall: the invoices owe less
 * than the note, so retrying it changes nothing until a person looks. The
 * repair tool never offers it as a safe auto-retry.
 */
export function isClearingAllocationShortfall(message: string | null | undefined): boolean {
  return typeof message === "string" && message.startsWith(CLEARING_ALLOCATION_SHORTFALL_MARKER);
}

export class ClearingAllocationShortfallError extends Error {
  constructor(noteCents: number, owedCents: number, format: ClubFormat) {
    super(
      `${CLEARING_ALLOCATION_SHORTFALL_MARKER}${formatCents(owedCents, format)}, less than this ${formatCents(noteCents, format)} invoice-clearing credit note; nothing was created. Part of the booking may have been paid, or an invoice the note is sized for was never raised - review it by hand.`
    );
    this.name = "ClearingAllocationShortfallError";
  }
}

/**
 * Pure: allocate `noteCents` across `invoices` in order, each up to its amount
 * due. Throws when they owe less than the note in total.
 */
export function planClearingAllocations(input: {
  noteCents: number;
  invoices: Array<{ invoiceId: string; amountDueCents: number }>;
  /** The club's format (#3565), for the shortfall message's amounts. */
  format: ClubFormat;
}): ClearingAllocationTarget[] {
  const targets: ClearingAllocationTarget[] = [];
  let remaining = input.noteCents;
  for (const invoice of input.invoices) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, Math.max(0, invoice.amountDueCents));
    if (take > 0) {
      targets.push({ invoiceId: invoice.invoiceId, amountCents: take });
      remaining -= take;
    }
  }
  if (remaining > 0) {
    throw new ClearingAllocationShortfallError(
      input.noteCents,
      input.noteCents - remaining,
      input.format
    );
  }
  return targets;
}

/**
 * The booking changes' own supplementary invoices, oldest first. A review
 * task's second ask (anchored on the task, #3193) bills money outside the
 * booking's stored price, so the clearing note is not sized for it.
 */
export async function findBookingSupplementaryInvoiceIds(
  bookingId: string,
  db: Pick<Prisma.TransactionClient, "bookingModification" | "xeroObjectLink"> = prisma
): Promise<string[]> {
  const modifications = await db.bookingModification.findMany({
    where: { bookingId },
    select: { id: true },
  });
  if (modifications.length === 0) return [];
  const links = await db.xeroObjectLink.findMany({
    where: {
      localModel: "BookingModification",
      localId: { in: modifications.map((modification) => modification.id) },
      xeroObjectType: "INVOICE",
      role: "SUPPLEMENTARY_INVOICE",
      active: true,
    },
    select: { xeroObjectId: true },
    orderBy: { createdAt: "asc" },
  });
  return [...new Set(links.map((link) => link.xeroObjectId))];
}

/** Each invoice's live amount due, in the order given; 0 unless AUTHORISED. */
export async function readInvoiceAmountsDue(
  xero: XeroClient,
  tenantId: string,
  invoiceIds: string[]
): Promise<Array<{ invoiceId: string; amountDueCents: number }>> {
  const out: Array<{ invoiceId: string; amountDueCents: number }> = [];
  for (const invoiceId of invoiceIds) {
    const response = await callXeroApi(
      () => xero.accountingApi.getInvoice(tenantId, invoiceId),
      {
        operation: "getInvoice",
        resourceType: "INVOICE",
        workflow: "createXeroCreditNoteForModification",
        context: `getInvoice(clearing allocation ${invoiceId})`,
      }
    );
    const invoice = response.body.invoices?.[0];
    const authorised = String(invoice?.status ?? "") === "AUTHORISED";
    out.push({
      invoiceId,
      amountDueCents: authorised ? providerAmountToCents(invoice?.amountDue) ?? 0 : 0,
    });
  }
  return out;
}

/**
 * A recorded plan whose invoice id was redacted on the way into storage cannot
 * be replayed: allocating against "[REDACTED]" would fail at best. Refused
 * loudly so a person looks at the row (#3535; the UUID redaction bug that
 * caused it is fixed in `redact-sensitive-json.ts`, but rows written before
 * that fix may still carry it).
 */
export class RedactedClearingPlanError extends Error {
  constructor() {
    super(
      "This clearing note's recorded allocation plan has a redacted invoice id, so it cannot be replayed - allocate the note to the booking's invoices by hand in Xero."
    );
    this.name = "RedactedClearingPlanError";
  }
}

/**
 * The plan a clearing note's operation recorded, or null when it recorded none.
 * Throws `RedactedClearingPlanError` when an invoice id in it was redacted.
 */
export function readRecordedClearingAllocations(
  requestPayload: unknown
): ClearingAllocationTarget[] | null {
  const raw = asRecord(requestPayload)?.allocations;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const targets: ClearingAllocationTarget[] = [];
  for (const entry of raw) {
    const record = asRecord(entry);
    const invoiceId = readString(record?.invoiceId);
    const amountCents = readNumber(record?.amountCents);
    if (invoiceId === REDACTED_SECRET) throw new RedactedClearingPlanError();
    if (!invoiceId || amountCents === null || amountCents <= 0) return null;
    targets.push({ invoiceId, amountCents });
  }
  return targets;
}

/**
 * A FAILED booking-anchored clearing note (the hold-expiry release's, the
 * never-captured cancel path's, the repair tool's re-queue) replays from what
 * its own row recorded: the amount, and the wording through the one reader, so
 * a replay still says the invoice was cleared. Both the queued shape and the
 * builder's execution shape keep `refundAmountCents`; the builder re-plans the
 * allocations, since a FAILED row created no note to allocate.
 */
export function readBookingClearingNoteRetryInput(operation: {
  localModel: string | null;
  localId: string | null;
  requestPayload: unknown;
  queueType?: string | null;
}): { amountCents: number; wording: ModificationNoteWording } | null {
  if (operation.localModel !== "Booking" || !operation.localId) return null;
  const payload = asRecord(operation.requestPayload);
  const amountCents = readNumber(payload?.refundAmountCents);
  const isClearingNoteRow =
    payload?.queueType === XERO_OUTBOX_MODIFICATION_CREDIT_NOTE_TYPE ||
    operation.queueType === XERO_OUTBOX_MODIFICATION_CREDIT_NOTE_TYPE ||
    readString(payload?.invoiceId) !== null;
  if (!isClearingNoteRow || amountCents === null || amountCents <= 0) return null;
  return { amountCents, wording: readModificationNoteWording(payload) };
}

// #5289 B: defined in a leaf the Xero operation funnel reads too.
export { CLEARING_ALLOCATION_LINK_WHERE, NOTE_ALLOCATION_ROLE, ROLELESS_ALLOCATION_ROLE };
// #5950: what the links record lives in a leaf too, so a census can read it.
export * from "@/lib/xero-clearing-allocation-links";

/**
 * Pure: the planned targets no allocation link shows allocated from this note
 * yet (`linkAllocatesClearingTarget`). The one predicate the PARTIAL repair and
 * the repair tool's PARTIAL check share, so a repaired note stops being
 * reported the moment it is whole.
 */
export function targetsWithoutAllocation(
  targets: ClearingAllocationTarget[],
  creditNoteId: string,
  allocationLinks: ClearingAllocationLink[]
): ClearingAllocationTarget[] {
  return targets.filter(
    (target) => !allocationLinks.some((link) => linkAllocatesClearingTarget(link, target, creditNoteId))
  );
}

/**
 * The targets a note's operation planned: its recorded plan, or (an edit's
 * note, or a row from before plans were recorded) its single invoice and
 * amount. Null when neither is readable; throws `RedactedClearingPlanError`
 * for a redacted plan.
 */
export function recordedClearingTargets(
  requestPayload: unknown
): ClearingAllocationTarget[] | null {
  const recorded = readRecordedClearingAllocations(requestPayload);
  if (recorded) return recorded;
  const payload = asRecord(requestPayload);
  const invoiceId = readString(payload?.invoiceId);
  const amountCents = readNumber(payload?.refundAmountCents);
  return invoiceId && amountCents !== null ? [{ invoiceId, amountCents }] : null;
}

/**
 * Does a PARTIAL note still have a planned invoice with no allocation link from
 * it? The repair tool's PARTIAL check; a row repaired before #4259, or whose
 * allocations were linked another way, stays PARTIAL until a retry closes it,
 * so status alone would report a whole note as broken forever. An unreadable (or
 * redacted) plan counts as incomplete; the retry meta then decides whether it
 * can be replayed.
 */
export function partialClearingNoteIsIncomplete(
  requestPayload: unknown,
  creditNoteId: string,
  allocationLinks: ClearingAllocationLink[]
): boolean {
  try {
    const targets = recordedClearingTargets(requestPayload);
    return !targets || targetsWithoutAllocation(targets, creditNoteId, allocationLinks).length > 0;
  } catch {
    return true;
  }
}

/**
 * The planned targets a PARTIAL note has not yet allocated: one whose
 * allocation link already exists is skipped, since re-allocating it would
 * exceed what that invoice now owes. Reads the note's own role and the
 * role-less one (#4767), and `linkAllocatesClearingTarget` decides.
 */
export async function unallocatedClearingTargets(input: {
  creditNoteId: string;
  targets: ClearingAllocationTarget[];
  localModel: string;
  localId: string;
}): Promise<ClearingAllocationTarget[]> {
  const links = await prisma.xeroObjectLink.findMany({
    where: {
      localModel: input.localModel,
      localId: input.localId,
      xeroObjectType: "ALLOCATION",
      role: { in: [...CLEARING_TARGET_LINK_ROLES] },
      active: true,
    },
    select: { role: true, metadata: true },
  });
  return targetsWithoutAllocation(input.targets, input.creditNoteId, links);
}
