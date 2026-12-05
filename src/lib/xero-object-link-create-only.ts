import type { Prisma } from "@prisma/client";
import { buildXeroObjectUrl, stripXeroOrgShortCode } from "./xero-links";
import { isRefundNoteLinkOf, REFUND_NOTE_LINK_ROLES } from "./xero-refund-note-status";
import type { sanitizeForJson, XeroObjectLinkInput } from "./xero-sync";

const SINGLE_ACTIVE_CANONICAL_LINK_SCOPES = [
  { localModel: "Member", role: "CONTACT" },
  { localModel: "Payment", role: "PRIMARY_INVOICE" },
  { localModel: "MemberSubscription", role: "SUBSCRIPTION_INVOICE" },
] as const;

export function isSingleActiveCanonicalLinkScope(link: XeroObjectLinkInput) {
  return SINGLE_ACTIVE_CANONICAL_LINK_SCOPES.some(
    (scope) => scope.localModel === link.localModel && scope.role === link.role
  );
}

/**
 * #5721: `createOnly`'s write. The row as the link names it, or nothing when one
 * exists for its key; either way the stored row is returned. No refund-note,
 * pointer or single-active rule applies: a create-only link is none of those.
 */
export async function createXeroObjectLinkIfAbsentWithClient(
  client: Prisma.TransactionClient,
  link: XeroObjectLinkInput,
  sanitize: typeof sanitizeForJson,
) {
  if (isSingleActiveCanonicalLinkScope(link) || REFUND_NOTE_LINK_ROLES.some((role) => isRefundNoteLinkOf(link, role)) || link.role === "REFUND_PAYMENT" || link.mergeMetadata) {
    throw new Error(`A create-only Xero link cannot be a ${link.localModel} ${link.role} link or merge metadata`);
  }
  const key = {
    localModel: link.localModel,
    localId: link.localId,
    xeroObjectType: link.xeroObjectType,
    xeroObjectId: link.xeroObjectId,
    role: link.role,
  };
  const xeroObjectUrl = stripXeroOrgShortCode(link.xeroObjectUrl ?? buildXeroObjectUrl(link.xeroObjectType, link.xeroObjectId));
  await client.xeroObjectLink.createMany({
    data: [{
      ...key,
      xeroObjectNumber: link.xeroObjectNumber ?? null,
      xeroObjectUrl,
      active: link.active ?? true,
      metadata: sanitize(link.metadata),
    }],
    skipDuplicates: true,
  });
  return client.xeroObjectLink.findUniqueOrThrow({ where: { localModel_localId_xeroObjectType_xeroObjectId_role: key } });
}
