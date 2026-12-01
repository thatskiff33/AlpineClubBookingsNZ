import type { REFUND_NOTE_LINK_ROLES } from "@/lib/xero-refund-note-status";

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

/** Who retired a link, for which tenant, and whether its recount has finished. */
export interface RetiredNotFoundInXero {
  tenantId: string;
  organisationName: string | null;
  actorId: string;
  recounted: boolean;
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
  };
}
