/**
 * #5721: the create-only arm of the Xero link funnel.
 *
 * `upsertXeroObjectLinkWithClient` in `xero-sync.ts` is the one caller, for a
 * link whose input sets `createOnly`; nothing else imports this module
 * (`xero-object-url-write-guard.test.ts` pins that). It lives here only to keep
 * `xero-sync.ts` within its size budget. The single-active scopes sit here too
 * because both this arm's refusal and the funnel's retire-the-others step read
 * them, and this module cannot import `xero-sync.ts` at run time.
 */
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
 * Writes the row only where none exists for its key and returns the stored
 * row either way. An existing row keeps its state, metadata and activity
 * exactly as they are: one `INSERT ... ON CONFLICT DO NOTHING`, so a row
 * another writer commits first is never overwritten or reactivated, and the
 * race raises no unique error inside the caller's transaction. For a writer
 * that may meet a row a fuller writer (the inbound sync) recorded or retired.
 *
 * Refused for a single-active scope, whose retire-the-others step would change
 * rows a create-only write must not; for a refund-note or refund-payment link,
 * whose pointer and one-note rules this arm does not run; and with
 * `mergeMetadata`, which exists to change an existing row.
 */
export async function createXeroObjectLinkIfAbsentWithClient(
  client: Prisma.TransactionClient,
  link: XeroObjectLinkInput,
  sanitize: typeof sanitizeForJson,
) {
  if (
    isSingleActiveCanonicalLinkScope(link) ||
    REFUND_NOTE_LINK_ROLES.some((role) => isRefundNoteLinkOf(link, role)) ||
    link.role === "REFUND_PAYMENT" ||
    link.mergeMetadata
  ) {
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
