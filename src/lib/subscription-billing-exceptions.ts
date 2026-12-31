import type { MembershipBillingExceptionResolution, MembershipSubscriptionChargeSource, Prisma } from "@prisma/client";
import type { SubscriptionBillingPlanException } from "@/lib/membership-subscription-billing-types";
import { confirmWithholdsInvoicingWarnings, isInvoicingPreviewWarning, WITHHELD_ON_APPROVAL_NOTE } from "@/lib/subscription-charge-already-paid";
import { MISSING_XERO_ACCOUNT_MAPPING_CODE } from "@/lib/xero-invoicing-off";

/** The stored billing exceptions a confirm or a refresh writes and resolves, in the caller's transaction under the season key. */
export async function persistOpenExceptions(
  tx: Prisma.TransactionClient,
  source: MembershipSubscriptionChargeSource,
  exceptions: SubscriptionBillingPlanException[],
) {
  const withholdWarnings = confirmWithholdsInvoicingWarnings(source);
  for (const item of exceptions) {
    const warning = isInvoicingPreviewWarning(item.code);
    // #4110: an officer's confirm acknowledges an invoicing warning and bills
    // the family it names, so it is never left OPEN. A confirm with no officer
    // (#4110 review F2) withholds that family instead, so the warning stays
    // OPEN for Finance, saying why it was not invoiced.
    if (warning && !withholdWarnings) continue;
    const message = warning ? `${item.message} ${WITHHELD_ON_APPROVAL_NOTE}` : item.message;
    await tx.membershipBillingException.upsert({
      where: { fingerprint: item.fingerprint },
      update: {
        source,
        status: "OPEN",
        message,
        context: item.context as Prisma.InputJsonValue,
        lastSeenAt: new Date(),
        resolvedAt: null,
      },
      create: { ...item, message, source, context: item.context as Prisma.InputJsonValue },
    });
  }
}

// Resolve every OPEN MembershipBillingException for the season that a fresh
// preview no longer regenerated (its fingerprint is not in currentFingerprints),
// recording the resolution provenance (#2148, D2). `scopedMemberIds`:
//  * null — whole-club scope (a whole-club confirm, or the whole-club preview
//    refresh): every superseded OPEN exception for the season resolves, which
//    already covers club-level null-member exceptions.
//  * an array — partial scope (e.g. a NEW_MEMBER_APPROVAL confirm re-evaluating
//    only some members): resolve only exceptions whose subject the preview
//    actually re-evaluated, OR the club-level MISSING_XERO_ACCOUNT_MAPPING
//    (memberId: null) special case that the confirm path has always folded in
//    (#2148 constraint 4). This is the single scoping definition both the
//    confirm and the preview-reconciliation paths reuse.
export async function resolveSupersededExceptions(
  tx: Prisma.TransactionClient,
  input: {
    seasonYear: number;
    currentFingerprints: string[];
    resolvedVia: MembershipBillingExceptionResolution;
    scopedMemberIds: string[] | null;
  },
) {
  return tx.membershipBillingException.updateMany({
    where: {
      seasonYear: input.seasonYear,
      status: "OPEN",
      ...(input.scopedMemberIds ? {
        OR: [
          { memberId: { in: input.scopedMemberIds } },
          { code: MISSING_XERO_ACCOUNT_MAPPING_CODE, memberId: null },
        ],
      } : {}),
      ...(input.currentFingerprints.length ? { fingerprint: { notIn: input.currentFingerprints } } : {}),
    },
    data: { status: "RESOLVED", resolvedAt: new Date(), resolvedVia: input.resolvedVia },
  });
}
