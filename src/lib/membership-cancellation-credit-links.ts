import type { Prisma } from "@prisma/client";
import { z } from "zod";

/**
 * THE RECORD A MEMBERSHIP CANCELLATION LEAVES OF WHAT IT CREDITED ON A SUBSCRIPTION
 * INVOICE (#4519): a link on the leaver's season row, written once Xero has taken
 * the allocation. A leaf with no client in it, so the cancellation's sender and the
 * copy-in of old bills (#4521) read the one definition (`INV-SSOT`).
 */
export const MEMBERSHIP_CANCELLATION_CREDIT_ALLOCATION_ROLE = "MEMBERSHIP_CANCELLATION_CREDIT_ALLOCATION";

/** Every such link still standing, on any season row. */
export const cancellationAllocationLinkWhere = {
  localModel: "MemberSubscription", xeroObjectType: "ALLOCATION", active: true, role: MEMBERSHIP_CANCELLATION_CREDIT_ALLOCATION_ROLE,
} as const satisfies Prisma.XeroObjectLinkWhereInput;

/** What a link must say to prove a credit: the invoice, and how much came off it. */
export const RECORDED_ALLOCATION = z.object({ invoiceId: z.string().min(1), amountCents: z.number().int().positive() });
