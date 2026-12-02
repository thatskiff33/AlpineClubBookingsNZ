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
 * the balance checks wait for a refresh taken after it, and for any return of
 * the document's credit to finish (`conversionRoom`'s RETURNING).
 */
import type { Prisma, XeroCashCreditKind } from "@prisma/client";
import { backedCentsXeroHolds, conversionRoom, type XeroCashCreditBacking } from "@/lib/xero-cash-credit-backing";
import { XERO_CASH_CREDIT_KIND_WORD as KIND_WORD } from "@/lib/xero-cash-credit-problems";

export const XERO_CASH_CREDIT_MISMATCH_KINDS = ["APP_HOLDS_LESS", "XERO_HOLDS_LESS", "CREDIT_ON_OTHER_CONTACT", "EARLIER_OWN_MONEY_GRANT"] as const;

export type XeroCashCreditMismatchKind = (typeof XERO_CASH_CREDIT_MISMATCH_KINDS)[number];

export interface XeroCashCreditMismatch {
  kind: XeroCashCreditMismatchKind;
  /** The cents out of step. */
  cents: number;
  message: string;
  /** Where the cents split into parts the officer resolves differently, each part's cents and words. */
  parts?: readonly XeroCashCreditMismatchPart[];
}

/** One part of a mismatch's cents, with its own advice. */
export interface XeroCashCreditMismatchPart {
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
  // The one room rule (`INV-SSOT`): what was never converted, and whether credit is on its way back.
  const room = conversionRoom(document.remainingCents, backing);
  const fresh = backing.lastSliceChangeAt === null || document.syncedAt > backing.lastSliceChangeAt;
  // Mid-return, or on a refresh older than the last allocation change, either side may be short only because it moved.
  const settled = fresh && room.limitedBy !== "RETURNING";
  const deductedOpenCents = settled ? Math.min(backing.deductedCents, room.unconvertedCents) : 0;
  if (deductedOpenCents > 0) {
    mismatches.push({
      kind: "APP_HOLDS_LESS",
      cents: deductedOpenCents,
      message: `Credit from this ${word} was deducted in the app, but Xero still holds the money on the ${word}. Finance needs to refund or use it in Xero, or convert it to credit again.`,
    });
  }
  if (settled && document.remainingCents < appCents) {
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
  // An earlier grant may be the same money as the unconverted balance the conversion held back (less what is
  // already flagged as deducted), or, past that, as the converted credit Xero still backs: two parts, resolved
  // differently, so the officer is never told to deduct credit the hold-back already accounts for.
  const heldBackCents = Math.max(0, room.unconvertedCents - deductedOpenCents);
  const grantCents = settled ? backing.earlierOwnMoneyGrantCents : 0;
  const coveredCents = Math.min(grantCents, heldBackCents);
  const duplicateCents = Math.min(appCents, Math.max(0, grantCents - heldBackCents));
  if (coveredCents + duplicateCents > 0) {
    const pendingCents = Math.min(grantCents, backing.earlierPendingOwnMoneyGrantCents);
    mismatches.push(earlierGrantMismatch(word, splitByPending(coveredCents, duplicateCents, grantCents - pendingCents, pendingCents)));
  }
  return mismatches;
}

/** Each earlier-grant part's cents, split into those of approved grants and those of requests still pending. */
interface EarlierGrantSplit {
  coveredApproved: number;
  coveredPending: number;
  duplicateApproved: number;
  duplicatePending: number;
}

/**
 * Splits the two parts' cents by grant status; the parts' totals are unchanged. A pending request is not the
 * member's credit yet, so approved grants are counted first as a possible duplicate of converted credit and
 * pending requests first as what the hold-back covers.
 */
function splitByPending(coveredCents: number, duplicateCents: number, approvedCents: number, pendingCents: number): EarlierGrantSplit {
  const duplicateApproved = Math.min(duplicateCents, approvedCents);
  const duplicatePending = duplicateCents - duplicateApproved;
  const coveredPending = Math.min(coveredCents, pendingCents - duplicatePending);
  return { coveredApproved: coveredCents - coveredPending, coveredPending, duplicateApproved, duplicatePending };
}

/**
 * The officer's words for a document an earlier own-money grant may duplicate, one part per way it is resolved,
 * and per grant status: a pending request is held back but is not money the member has. There is no in-app
 * override (lane decision, 2 Dec 2026): a grant for other money still counts, in full.
 */
function earlierGrantMismatch(word: string, split: EarlierGrantSplit): XeroCashCreditMismatch {
  const parts: XeroCashCreditMismatchPart[] = [];
  const add = (cents: number, message: string) => {
    if (cents > 0) parts.push({ cents, message });
  };
  add(
    split.coveredApproved,
    `Held back from conversion to cover an approved grant. If the grant was for this ${word}, the member already has this money: do not convert it, and resolve this part of the ${word} in Xero. If the grant was for other money, apply this part of the ${word} by hand in Xero; the app cannot convert it.`,
  );
  add(
    split.coveredPending,
    `Held back from conversion by a request still waiting for approval; the member does not have this money yet. If the request is for this ${word}, reject it, then convert this part. If it is for other money, apply this part of the ${word} by hand in Xero; the app cannot convert it.`,
  );
  add(
    split.duplicateApproved,
    `More than the hold-back covers, from an approved grant, and the member also holds this much credit converted from this ${word}, so they may have it twice. If the grant was for this ${word}, deduct this amount from the member's credit. If the grant was for other money, nothing needs changing here; this stays listed while the converted credit lasts.`,
  );
  add(
    split.duplicatePending,
    `More than the hold-back covers, from a request still waiting for approval, and the member also holds this much credit converted from this ${word}. The request cannot be approved while they hold that credit, so reject it: if it is for this ${word}, the member already has the money; if it is for other money, finance records it directly in Xero.`,
  );
  const cents = split.coveredApproved + split.coveredPending + split.duplicateApproved + split.duplicatePending;
  return {
    kind: "EARLIER_OWN_MONEY_GRANT",
    cents,
    message: `Since this ${word}'s date the member was granted, or asked for, ordinary credit as "Member's own money" (or before grants named an account) that may be the same money. It counts in full, even if since spent, deducted or voided.`,
    parts,
  };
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
