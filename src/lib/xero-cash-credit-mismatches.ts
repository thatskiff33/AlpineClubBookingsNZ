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
 * - **The app's receipt (#5527).** Not matched to its bank line long after
 *   its date, or another overpayment on the contact looking like a second
 *   record of it (`own-money-receipt-findings.ts`, one derivation with the
 *   conversion's hold-back).
 *
 * A refresh that read Xero before a booking's allocation of the document last
 * changed could show either side short only because one of them moved since;
 * the balance checks wait for a refresh taken after it, and for any return of
 * the document's credit to finish (`conversionRoom`'s RETURNING).
 */
import type { Prisma, XeroCashCreditKind } from "@prisma/client";
import { backedCentsXeroHolds, conversionRoom, type XeroCashCreditBacking } from "@/lib/xero-cash-credit-backing";
import { XERO_CASH_CREDIT_KIND_WORD as KIND_WORD } from "@/lib/xero-cash-credit-problems";
import type { CalendarDate } from "@/lib/club-time";
import { RECEIPT_DUPLICATE_WINDOW_DAYS, RECEIPT_UNMATCHED_AFTER_DAYS, receiptUnmatched } from "@/lib/own-money-receipt-findings";

export const XERO_CASH_CREDIT_MISMATCH_KINDS = [
  "APP_HOLDS_LESS",
  "XERO_HOLDS_LESS",
  "CREDIT_ON_OTHER_CONTACT",
  "EARLIER_OWN_MONEY_GRANT",
  "RECEIPT_UNMATCHED",
  "POSSIBLE_RECEIPT_DUPLICATE",
] as const;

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
  /** #5527: the receipt checks read these; a caller without them gets no receipt findings. */
  id?: string;
  documentDate?: Date | null;
  totalCents?: number;
  appReceiptMemberCreditId?: string | null;
  bankReconciled?: boolean | null;
}

/**
 * The mismatches on one document, given what the app says it backs and the
 * Xero contact of each member holding a lot on it. Pure: the queue loads both.
 */
export function xeroCashCreditMismatches(
  document: XeroCashCreditMismatchDocument,
  backing: XeroCashCreditBacking,
  contactByMember: ReadonlyMap<string, string | null>,
  /** #5527: the club's today, for the unmatched-receipt check; without it that check is not made. */
  today?: CalendarDate,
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
  // Read from the room, so the flags cannot drift from the cap (`INV-SSOT`). What the cap holds back for an earlier
  // grant is the hold-back the grant's flag covers. A deduction is counted first against the grant's excess (it is
  // how an officer removes a duplicate): only what the room would let be converted again reads as the app holding
  // less, so its "convert it again" can always be done, and a deduction never frees a grant's cents.
  const coveredCents = settled && room.limitedBy === "EARLIER_OWN_MONEY_GRANT" ? room.unconvertedCents - room.cents : 0;
  // #5527: the app's own receipt is never converted again, so all of a deduction Xero still holds is for finance.
  const appHoldsLessCents = backing.appReceipt ? deductedOpenCents : Math.min(deductedOpenCents, room.cents);
  if (appHoldsLessCents > 0) {
    mismatches.push({
      kind: "APP_HOLDS_LESS",
      cents: appHoldsLessCents,
      message: backing.appReceipt
        ? `Credit the app recorded on this ${word} was deducted in the app, but Xero still holds the money on the ${word}. Finance needs to refund or use it in Xero; it cannot be converted to credit again.`
        : `Credit from this ${word} was deducted in the app, but Xero still holds the money on the ${word}. Finance needs to refund or use it in Xero, or convert it to credit again.`,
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
  // Past the hold-back, a grant may be the same money as the converted credit Xero still backs: a second part,
  // resolved differently, so the officer is never told to deduct credit the hold-back already accounts for.
  const grantCents = settled && !backing.appReceipt ? backing.earlierOwnMoneyGrantCents : 0;
  // #5527: a grant whose approver confirmed on the record it was different money from this document is not
  // advice to deduct: the stored confirmation is the approver's answer, read, never re-derived.
  const unconfirmedGrantCents = Math.max(0, grantCents - (settled && !backing.appReceipt ? backing.earlierConfirmedDifferentGrantCents ?? 0 : 0));
  const duplicateCents = Math.min(appCents, Math.max(0, unconfirmedGrantCents - room.unconvertedCents));
  if (coveredCents + duplicateCents > 0) {
    const pendingCents = Math.min(grantCents, backing.earlierPendingOwnMoneyGrantCents);
    mismatches.push(earlierGrantMismatch(word, splitByPending(coveredCents, duplicateCents, pendingCents)));
  }
  mismatches.push(...receiptMismatches(document, backing, today));
  return mismatches;
}

/** #5527: the receipt findings, worded for finance. A likeness is never advice to deduct. */
function receiptMismatches(document: XeroCashCreditMismatchDocument, backing: XeroCashCreditBacking, today: CalendarDate | undefined): XeroCashCreditMismatch[] {
  const found: XeroCashCreditMismatch[] = [];
  const receipt = document.appReceiptMemberCreditId && document.id ? {
    id: document.id,
    kind: document.kind,
    xeroContactId: document.xeroContactId,
    documentDate: document.documentDate ?? null,
    totalCents: document.totalCents ?? 0,
    appReceiptMemberCreditId: document.appReceiptMemberCreditId,
    bankReconciled: document.bankReconciled ?? null,
  } : null;
  if (today && receipt && receiptUnmatched(receipt, today)) {
    found.push({
      kind: "RECEIPT_UNMATCHED",
      cents: receipt.totalCents,
      message: `Xero says the bank transaction the app recorded for this credit is still not matched to a bank statement line, ${RECEIPT_UNMATCHED_AFTER_DAYS} days or more after its date. The treasurer needs to match the bank line to this receipt in Xero (not create another). If the money never arrived, finance needs to check the credit before the member spends it.`,
    });
  }
  if (backing.possibleReceiptDuplicate) {
    found.push({
      kind: "POSSIBLE_RECEIPT_DUPLICATE",
      cents: document.remainingCents,
      message: `This overpayment has the same contact and amount as a receipt the app recorded for a member's own money within ${RECEIPT_DUPLICATE_WINDOW_DAYS} days, so it may be the same money recorded twice in Xero, for example a bank line given a new overpayment instead of being matched to the app's receipt. It is held back from conversion. Finance needs to check it in Xero: if it is the same money, remove the duplicate there; if it is other money, apply it by hand in Xero. Do not deduct the member's credit for it.`,
    });
  }
  return found;
}

/** Each earlier-grant part's cents, split into those of approved grants and those of requests still pending. */
interface EarlierGrantSplit {
  coveredApproved: number;
  coveredPending: number;
  duplicateApproved: number;
  duplicatePending: number;
}

/**
 * Splits the two parts' cents by grant status; the parts' totals are unchanged. A duplicate exists only beside
 * converted credit, and a pending request counted here (one from before #5527) cannot be approved and can only be
 * rejected, which removes its cents. So pending requests are counted first as the duplicate: what is left on approved grants is
 * then never more than the duplicate after those rejections, and deducting it never takes money the member paid.
 * Both shares stay within their grants because the covered and duplicate cents together never exceed the grants.
 */
function splitByPending(coveredCents: number, duplicateCents: number, pendingCents: number): EarlierGrantSplit {
  const duplicatePending = Math.min(duplicateCents, pendingCents);
  const coveredPending = Math.min(coveredCents, pendingCents - duplicatePending);
  return { coveredApproved: coveredCents - coveredPending, coveredPending, duplicateApproved: duplicateCents - duplicatePending, duplicatePending };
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
    `Held back from conversion to cover an approved grant. If the grant was for this ${word}, the member already has this money: do not convert it, and resolve this part of the ${word} in Xero. Once it is resolved there, this entry reads as more than the hold-back covers: do not deduct for it (#5682). If the grant was for other money, apply this part of the ${word} by hand in Xero; the app cannot convert it.`,
  );
  add(
    split.coveredPending,
    `Held back from conversion by a request still waiting for approval; the member does not have this money yet. A "Member's own money" request made before officers chose where money arrived can no longer be approved: reject it. If it was for this ${word}, convert what the page then offers. If it was for other money, ask for it again choosing the account it arrived in (#5527), then convert what the page offers.`,
  );
  add(
    split.duplicateApproved,
    `More than the hold-back covers, from an approved grant, while this much credit converted from this ${word} is also in the app, so the same money may be credited twice. First check the member's credit history: if finance already deducted it, or already resolved the held-back part of this ${word} in Xero, do not deduct again. Otherwise, if the grant was for this ${word}, deduct this amount once (after a re-link or merge, from the member who holds the converted credit). A deduction takes other credit first and converted credit last, oldest first: while the member still holds credit from that grant, it removes the duplicate but this stays listed, because the grant still counts in full; this part clears only when credit converted from this ${word} is deducted (#5682). If the grant was for other money, nothing needs changing; this stays listed while the converted credit lasts.`,
  );
  add(
    split.duplicatePending,
    `More than the hold-back covers, from a request still waiting for approval, while this much credit converted from this ${word} is also in the app. The request was made before officers chose where money arrived and can no longer be approved, so reject it: if it is for this ${word}, that money is already in the app; if it is for other money, ask for it again choosing the account it arrived in (#5527).`,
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
