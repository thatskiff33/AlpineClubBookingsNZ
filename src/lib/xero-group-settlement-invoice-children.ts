/**
 * #4525 (ALP-437): which children a combined group invoice bills, read by both
 * the invoice's lines (`xero-group-settlement-invoice-lines`) and the export
 * manifest's replay. A leaf module, so the member-money manifest can read
 * these without importing the lines module and its alert and email imports,
 * which would close a static import cycle (INV-SSOT-008).
 */
import { BookingStatus, type Prisma } from "@prisma/client";
import { asRecord } from "@/lib/xero-json";

/**
 * The order a combined invoice lists its children. `id` alone: a booking id
 * does not tie, so heap order cannot swap two joiners' blocks of lines. The
 * line builder and the manifest's fallback (a stored request that names no
 * children) both read it.
 */
export const GROUP_INVOICE_CHILDREN_IN_DOCUMENT_ORDER = {
  id: "asc",
} as const satisfies Prisma.BookingOrderByWithRelationInput;

/**
 * The children a stored combined-invoice CREATE request billed
 * (`operationRecord.childBookingIds`), or null for a request written before
 * #4525 recorded them. The one reader of that key (`INV-SSOT`).
 */
export function storedGroupInvoiceChildBookingIds(requestPayload: unknown): string[] | null {
  const ids = storedBookingIds(requestPayload, "childBookingIds");
  return ids && ids.length > 0 ? ids : null;
}

/** ALP-1144: the names a run writes, under the `startedAt` its claim stamped: a row queued again keeps them, and its next run has not said yet. */
export function groupInvoiceChildrenNamedByRun(runStartedAt: Date | null, namedChildBookingIds: string[]) {
  return { namedChildBookingIds, namedByRunStartedAt: runStartedAt?.toISOString() ?? null };
}

/**
 * ALP-1144: the children the run started at `runStartedAt` says it is about to
 * bill, empty when it bills nobody, or null when it has not said. A key of its own,
 * because `childBookingIds` belongs to the lines stored beside it, which can be an
 * earlier run's.
 */
export function namedGroupInvoiceChildBookingIds(requestPayload: unknown, runStartedAt: Date | null): string[] | null {
  if (!runStartedAt || asRecord(requestPayload)?.namedByRunStartedAt !== runStartedAt.toISOString()) return null;
  return storedBookingIds(requestPayload, "namedChildBookingIds");
}

function storedBookingIds(requestPayload: unknown, key: "childBookingIds" | "namedChildBookingIds"): string[] | null {
  if (requestPayload === null || typeof requestPayload !== "object" || Array.isArray(requestPayload)) return null;
  const ids = (requestPayload as Record<string, unknown>)[key];
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string" && id.length > 0)) return null;
  return ids as string[];
}

/** A child whose bed is held for a payment the organiser has not completed. */
export const HELD_CHILD_WHERE = {
  organiserSettled: true,
  deletedAt: null,
  status: BookingStatus.CONFIRMED,
} as const satisfies Prisma.BookingWhereInput;

/**
 * The children a settlement commits and its combined invoice bills: the
 * organiser's CONFIRMED, organiser-settled, undeleted children. The one
 * definition the lines, the export manifest's replay, the settle's own totals
 * and the clean-up's releases read (`INV-SSOT`).
 */
export function committedGroupChildrenWhere(organiserBookingId: string) {
  return { parentBookingId: organiserBookingId, ...HELD_CHILD_WHERE } satisfies Prisma.BookingWhereInput;
}
