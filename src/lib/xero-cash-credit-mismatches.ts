/**
 * #5204 (owner decision 3, 17 Nov 2026): where the app and Xero disagree about
 * how much of an overpayment or prepayment is still the member's to spend. The
 * finance queue shows each one until finance resolves it; nothing here writes,
 * and nothing calls Xero. The app's side is `loadXeroCashCreditBacking` (the
 * cap the conversion uses too); Xero's side is the last refresh.
 *
 * - **The app holds less than Xero.** An officer deducted credit the document
 *   backs (allowed, owner decision 3), so Xero still holds money the app no
 *   longer counts as the member's. Resolved when Xero no longer holds more than
 *   the app: the money is refunded or used in Xero, or converted again.
 * - **Xero holds less than the app.** The document was refunded, voided or
 *   applied by hand in Xero, so the app's credit has less (or nothing, at a
 *   zero balance) behind it there. Spending it will fail for finance.
 * - **Credit on another contact.** A member merge moved backed credit to a
 *   member whose Xero contact is not the document's. Xero refuses to allocate a
 *   document to another contact's invoice, so it cannot be spent as it stands.
 *
 * A refresh that read Xero before a booking's allocation of the document last
 * changed could show either side short only because one of them moved since;
 * the two balance checks wait for a refresh taken after it.
 */
import type { Prisma, XeroCashCreditKind } from "@prisma/client";
import { backedCentsXeroHolds, type XeroCashCreditBacking } from "@/lib/xero-cash-credit-backing";
import { XERO_CASH_CREDIT_KIND_WORD as KIND_WORD } from "@/lib/xero-cash-credit-problems";

export const XERO_CASH_CREDIT_MISMATCH_KINDS = ["APP_HOLDS_LESS", "XERO_HOLDS_LESS", "CREDIT_ON_OTHER_CONTACT", "EARLIER_OWN_MONEY_GRANT"] as const;

export type XeroCashCreditMismatchKind = (typeof XERO_CASH_CREDIT_MISMATCH_KINDS)[number];

export interface XeroCashCreditMismatch {
  kind: XeroCashCreditMismatchKind;
  /** The cents out of step. */
  cents: number;
  message: string;
}

/** A snapshot row as the judgement reads it. */
export interface XeroCashCreditMismatchDocument {
  kind: XeroCashCreditKind;
  xeroContactId: string;
  remainingCents: number;
  syncedAt: Date;
}

/**
 * The mismatches on one document, given what the app says it backs and the
 * Xero contact of each member holding a lot on it. Pure: the queue loads both.
 */
export function xeroCashCreditMismatches(
  document: XeroCashCreditMismatchDocument,
  backing: XeroCashCreditBacking,
  contactByMember: ReadonlyMap<string, string | null>,
): XeroCashCreditMismatch[] {
  const word = KIND_WORD[document.kind];
  const mismatches: XeroCashCreditMismatch[] = [];
  const appCents = backedCentsXeroHolds(backing);
  const fresh = backing.lastSliceChangeAt === null || document.syncedAt > backing.lastSliceChangeAt;
  if (fresh && backing.deductedCents > 0 && document.remainingCents > appCents) {
    mismatches.push({
      kind: "APP_HOLDS_LESS",
      cents: Math.min(backing.deductedCents, document.remainingCents - appCents),
      message: `Credit from this ${word} was deducted in the app, but Xero still holds the money on the ${word}. Finance needs to refund or use it in Xero, or convert it to credit again.`,
    });
  }
  if (fresh && document.remainingCents < appCents) {
    mismatches.push({
      kind: "XERO_HOLDS_LESS",
      cents: appCents - document.remainingCents,
      message:
        document.remainingCents === 0
          ? `Xero shows nothing left on this ${word}, but the app still holds credit backed by it. It may have been refunded, voided or applied by hand in Xero; finance needs to check it before the member spends that credit.`
          : `Xero holds less on this ${word} than the app's credit backed by it. Part of it may have been refunded or applied by hand in Xero; finance needs to check it before the member spends that credit.`,
    });
  }
  let elsewhereCents = 0;
  for (const [memberId, cents] of backing.freeCentsByMember) {
    if (cents > 0 && contactByMember.get(memberId) !== document.xeroContactId) elsewhereCents += cents;
  }
  if (elsewhereCents > 0) {
    mismatches.push({
      kind: "CREDIT_ON_OTHER_CONTACT",
      cents: elsewhereCents,
      message: `Credit backed by this ${word} now belongs to a member whose Xero contact is not the ${word}'s, for example after a member merge. Xero will not apply it to that member's invoices; finance needs to resolve the contact in Xero.`,
    });
  }
  // Of what Xero holds beyond the converted credit, the cents an earlier grant may already have given the member.
  const maybeTwiceCents = Math.min(backing.earlierOwnMoneyGrantCents, Math.max(0, document.remainingCents - appCents));
  if (maybeTwiceCents > 0) {
    mismatches.push({
      kind: "EARLIER_OWN_MONEY_GRANT",
      cents: maybeTwiceCents,
      message: `Since this ${word}'s date the member was granted ordinary credit that may be the same money (as "Member's own money", or before grants named an account), so it is held back from conversion. If the grant was for this ${word}, the member already has the credit: do not convert it, and resolve the ${word} in Xero. If the grant was for other money, apply the ${word} by hand in Xero.`,
    });
  }
  return mismatches;
}

/** The Xero contact of each member holding backed credit, for {@link xeroCashCreditMismatches}. */
export async function loadBackingMemberContacts(
  db: Pick<Prisma.TransactionClient, "member">,
  backings: Iterable<XeroCashCreditBacking>,
): Promise<Map<string, string | null>> {
  const memberIds = new Set<string>();
  for (const backing of backings) for (const memberId of backing.freeCentsByMember.keys()) memberIds.add(memberId);
  if (memberIds.size === 0) return new Map();
  const members = await db.member.findMany({ where: { id: { in: [...memberIds] } }, select: { id: true, xeroContactId: true } });
  return new Map(members.map((member) => [member.id, member.xeroContactId]));
}
