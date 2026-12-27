import type { Prisma } from "@prisma/client";
import { keepStoredRefundNoteVoid, readRefundCreditNoteLinkStatus, type REFUND_NOTE_LINK_ROLES } from "@/lib/xero-refund-note-status";
import { MODIFICATION_CREDIT_NOTE_ROLE } from "@/lib/xero-booking-credit-note-link-roles";

/** Either refund-note role a Payment's credit-note link can hold (the report's, the sync's and the retirement's). */
export type RefundNoteLinkRole = (typeof REFUND_NOTE_LINK_ROLES)[number];

/** The booking sync's refund link whose note Xero cannot find, also shown in its confirmation dialog. */
export interface MissingRefundNote {
  creditNoteId: string;
  number: string | null;
  role: RefundNoteLinkRole;
  paymentId: string;
  countedCents: number | null;
  /** Already retired, but its recount did not finish: the officer's Retire finishes it. */
  recountOwed: boolean;
}

/** The metadata key the retirement writes on a link it retired (#5233). */
export const RETIRED_NOT_FOUND_IN_XERO_KEY = "retiredNotFoundInXero";

/** Who retired a link, when, for which tenant, and whether its recount has finished. */
export interface RetiredNotFoundInXero {
  tenantId: string;
  organisationName: string | null;
  actorId: string;
  recounted: boolean;
  /** When it was retired, as an ISO instant; null on a link retired before #5678, which recorded none. */
  retiredAt: string | null;
}

/** The retirement's record on a link's metadata, or null when it was never retired as not found. */
export function readRetiredNotFoundInXero(metadata: unknown): RetiredNotFoundInXero | null {
  if (!metadata || typeof metadata !== "object") return null;
  const value = (metadata as Record<string, unknown>)[RETIRED_NOT_FOUND_IN_XERO_KEY];
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (typeof record.tenantId !== "string" || typeof record.actorId !== "string") return null;
  return {
    tenantId: record.tenantId,
    organisationName: typeof record.organisationName === "string" ? record.organisationName : null,
    actorId: record.actorId,
    recounted: record.recounted === true,
    retiredAt: typeof record.retiredAt === "string" ? record.retiredAt : null,
  };
}

/**
 * #5233 (`INV-PAY-172`): whether an operator EVER retired this link's note because Xero does not hold it, a real void
 * since included. Only the sync, which passes over a note it cannot find, asks this; whoever words a note, or offers
 * its answers or its Undo, asks `isStandingRetirement`.
 */
export function retiredNotFoundInXero(link: { metadata: unknown }): boolean {
  return readRetiredNotFoundInXero(link.metadata) !== null;
}

/**
 * #5678 (`INV-PAY-189`): THE ONE RULE FOR "RETIRED": marked by an operator, and still DELETED as the retirement left it.
 * A reading of Xero's that overtook it makes the note VOIDED, and it is a voided note from then on, everywhere.
 */
export function isStandingRetirement(link: { metadata: unknown }): boolean {
  return retiredNotFoundInXero(link) && readRefundCreditNoteLinkStatus(link.metadata) === "DELETED";
}

/** The metadata key an Undo leaves on each link it brings back (#5678), in the statement that lifts the retirement. */
export const RETIREMENT_UNDONE_KEY = "retirementUndone";

/** Which retirement of a link was undone, and whether the note's recount after it has finished. */
export interface RetirementUndone {
  /** The lifted retirement's own `retiredAt`; null for one recorded before it was dated. */
  retiredAt: string | null;
  /** The undo's own mark, so a recount clears only what it recounted. */
  undoneAt: string;
  recountOwed: boolean;
}

/** The trace of the last retirement undone on a link, or null. */
export function readRetirementUndone(metadata: unknown): RetirementUndone | null {
  const value = metadata && typeof metadata === "object" ? (metadata as Record<string, unknown>)[RETIREMENT_UNDONE_KEY] : null;
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (typeof record.undoneAt !== "string") return null;
  return { undoneAt: record.undoneAt, recountOwed: record.recountOwed === true, retiredAt: typeof record.retiredAt === "string" ? record.retiredAt : null };
}

/**
 * #5233 (`INV-PAY-172`): no sync undoes a retirement, on a modification note's link either: only an officer's Undo
 * does (#5678, `claimRetiredRefundNoteLink`). Its role is outside the refund-note rule (`keepStoredRefundNoteVoid`
 * judges Payment rows only), so a live reading of the note (after a reconnect to an organisation that holds it, say)
 * would otherwise turn the link and its allocations back on while the refund-note link stays retired. A row the retirement marked takes that rule here; any other modification link is written as
 * before. The marker is read before `keepStoredRefundNoteVoid` takes the row lock, so a retirement that marks the row
 * between that read and the lock is not seen by this write (the stated limit in `docs/CONCURRENCY_AND_LOCKING.md`).
 */
export async function keepRetiredModificationNote<L extends {
  localModel: string; localId: string; xeroObjectType: string; xeroObjectId: string; role: string; metadata?: unknown; active?: boolean; mergeMetadata?: boolean;
}>(client: Pick<Prisma.TransactionClient, "$executeRaw" | "xeroObjectLink">, link: L): Promise<L> {
  if (link.role !== MODIFICATION_CREDIT_NOTE_ROLE) return link;
  const stored = await client.xeroObjectLink.findUnique({
    where: { localModel_localId_xeroObjectType_xeroObjectId_role: { localModel: link.localModel, localId: link.localId, xeroObjectType: link.xeroObjectType, xeroObjectId: link.xeroObjectId, role: link.role } },
    select: { metadata: true },
  });
  return readRetiredNotFoundInXero(stored?.metadata) ? keepStoredRefundNoteVoid(client, link) : link;
}
