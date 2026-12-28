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
import { conversionRoom, duplicateAdvice, namedDeductionCapCents, readingIsSettled, xeroShortOfCreditCents, type DuplicateAdvice, type DuplicateGrant, type XeroCashCreditBacking } from "@/lib/xero-cash-credit-backing";
import { compareOrdinal } from "@/lib/ordinal-order";
import { DEDUCT_BY_NAME_THEN_PUT_BACK_TEXT, markLimitMessage, namedDeductionLimitMessage } from "@/lib/xero-cash-credit-duplicate-limits";
import { XERO_CASH_CREDIT_KIND_WORD as KIND_WORD } from "@/lib/xero-cash-credit-kind-words";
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
  /** #5682: the approved grants a possible duplicate may come from, each of which finance can deduct, or mark as sorted in Xero. */
  grants?: readonly XeroCashCreditDuplicateGrant[];
}

/** An approved grant that may duplicate converted credit, as the queue names it. */
export interface XeroCashCreditDuplicateGrant {
  requestId: string;
  /** Whose request it is: a mark is asked for on this member. */
  memberId: string;
  grantedOn: CalendarDate;
  amountCents: number;
  /** The most of it that may be the same money ({@link duplicateAdvice}). */
  duplicateCents: number;
  /** The most of it a mark may name now, which a deduction already naming the document can lower. */
  markableCents: number;
  /** ALP-1205: why less than `duplicateCents` can be marked, and what to do instead; null when all of it can. */
  markLimitReason: string | null;
  /** ALP-1205: who a deduction of the duplicate is asked for on, and the most it can take ({@link namedDeductionCapCents}); null while none of the converted credit is free, or a limit leaves nothing. */
  deductible: { memberId: string; cents: number } | null;
  /** ALP-1205: why a deduction of the duplicate can take less than the page's advice, or nothing, now, and what to do instead. */
  deductionLimitReason: string | null;
  /** The cents of deductions already asked for that name this grant. While one waits, another is refused. */
  waitingDeductionCents: number;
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
  // The one room rule (`INV-SSOT`): what was never converted, and whether credit is on its way back.
  const room = conversionRoom(document.remainingCents, backing);
  // Mid-return, or on a refresh older than the last allocation change, either side may be short only because it moved.
  const settled = readingIsSettled(room, backing, document.syncedAt);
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
      message: `${backing.appReceipt ? "Credit the app recorded on" : "Credit from"} this ${word} was deducted in the app, but Xero still holds the money on the ${word}. First check the member's credit history. If they already have this money, because the deduction took off a duplicate or its credit was put back since, finance resolves it in Xero without paying it to them or using it for something they owe. Otherwise finance needs to refund or use it in Xero${backing.appReceipt ? "; it cannot be converted to credit again." : ", or convert it to credit again."}`,
    });
  }
  const xeroShortCents = settled ? xeroShortOfCreditCents(document.remainingCents, backing) : 0;
  if (xeroShortCents > 0) {
    mismatches.push({
      kind: "XERO_HOLDS_LESS",
      cents: xeroShortCents,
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
  const duplicate = settled ? duplicateAdvice(room, backing) : null;
  // ALP-1205: what a deduction naming its grant already took is held back too, but only finance's part in Xero is left of it.
  const namedHeldCents = duplicate?.namedHeldCents ?? 0;
  const heldBackCents = Math.max(0, coveredCents - namedHeldCents);
  if (heldBackCents + namedHeldCents > 0 || (duplicate && duplicate.approvedCents + duplicate.pendingCents > 0)) {
    const pendingGrantCents = backing.earlierGrants.reduce((sum, grant) => sum + (grant.pending ? grant.roomCents : 0), 0);
    // Pending requests are counted first as the duplicate (`duplicateAdvice`), so only the rest of them are held back.
    const heldBackPending = Math.min(heldBackCents, Math.max(0, pendingGrantCents - (duplicate?.pendingCents ?? 0)));
    mismatches.push(earlierGrantMismatch(word, { approved: heldBackCents - heldBackPending, pending: heldBackPending }, backing, duplicate));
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
      message: `This overpayment has the same amount as a receipt the app recorded for a member's own money within ${RECEIPT_DUPLICATE_WINDOW_DAYS} days, on the same contact or for the member linked to it, so it may be the same money recorded twice in Xero, for example a bank line given a new overpayment instead of being matched to the app's receipt. It is held back from conversion. Finance needs to check it in Xero: if it is the same money, remove the duplicate there; if it is other money, apply it by hand in Xero. Do not deduct the member's credit for it.`,
    });
  }
  return found;
}

/** A grant the advice may come from, with what finance can do about it now. */
function duplicateGrantOf(word: string, backing: XeroCashCreditBacking, duplicate: DuplicateAdvice, entry: DuplicateGrant): XeroCashCreditDuplicateGrant {
  const { grant, cents, markableCents } = entry;
  // More than one member can hold the document's credit after a merge or re-link: the one with the most free can answer the most of it.
  const [holder] = [...backing.freeCentsByMember].filter(([, freeCents]) => freeCents > 0).sort(([a, aCents], [b, bCents]) => bCents - aCents || compareOrdinal(a, b));
  return {
    requestId: grant.requestId, memberId: grant.memberId, grantedOn: grant.grantedOn, amountCents: grant.amountCents, duplicateCents: cents, markableCents,
    markLimitReason: markableCents < cents ? markLimitMessage(word) : null,
    deductible: holder && duplicate.deductibleCents > 0 ? { memberId: holder[0], cents: namedDeductionCapCents(duplicate, entry, holder[1]) } : null,
    deductionLimitReason: duplicate.deductionLimit ? namedDeductionLimitMessage(duplicate.deductionLimit, word) : null,
    waitingDeductionCents: grant.namedDeductions.reduce((sum, deduction) => sum + (deduction.pending ? deduction.amountCents : 0), 0),
  };
}

/**
 * The officer's words for a document an earlier own-money grant may duplicate, one part per way it is resolved,
 * and per grant status: a pending request is held back but is not money the member has. There is no in-app
 * override of the hold-back (lane decision, 2 Dec 2026): a grant for other money still counts.
 */
function earlierGrantMismatch(word: string, heldBack: { approved: number; pending: number }, backing: XeroCashCreditBacking, duplicate: DuplicateAdvice | null): XeroCashCreditMismatch {
  const parts: XeroCashCreditMismatchPart[] = [];
  const add = (part: XeroCashCreditMismatchPart) => {
    if (part.cents > 0) parts.push(part);
  };
  add({
    cents: duplicate?.namedHeldCents ?? 0,
    message: `Already deducted in the app as a duplicate. Do not convert it or deduct it again, and do not pay it to the member, who still has it as the grant. First convert anything the page still offers for this ${word} and have it approved: once this part is resolved in Xero, the page offers less. Finance then only has to resolve this amount of the ${word} in Xero, before any other part held back here; this then clears at the next refresh. If an ordinary deduction was made for this duplicate too, ${DEDUCT_BY_NAME_THEN_PUT_BACK_TEXT}`,
  });
  add({
    cents: heldBack.approved,
    message: `Held back from conversion to cover an approved grant. First convert anything the page still offers for this ${word} and have it approved: once the held part is resolved in Xero, the app holds back that much of the rest instead. Then, if the grant was for this ${word}, the member already has this money: do not convert it or pay it to them as well, and resolve this part of the ${word} in Xero. Once it is resolved there, this entry may ask for a deduction instead: unless the member now has the money twice, do not deduct for it, mark it as sorted in Xero. If an ordinary deduction of a duplicate left this part here, resolve it in Xero without paying it to the member or using it for something they owe. Otherwise, if the grant was for other money, apply this part of the ${word} by hand in Xero; the app cannot convert it.`,
  });
  add({
    cents: heldBack.pending,
    message: `Held back from conversion by a request still waiting for approval; the member does not have this money yet. A "Member's own money" request made before officers chose where money arrived can no longer be approved: reject it. If it was for this ${word}, convert what the page then offers. If it was for other money, ask for it again choosing the account it arrived in (#5527), then convert what the page offers.`,
  });
  add({
    cents: duplicate?.approvedCents ?? 0,
    message: `More than the hold-back covers, from an approved grant, while this much credit converted from this ${word} is also in the app, so the same money may be credited twice. First check the member's credit history. If finance already resolved the overlap in Xero and the member does not have the money twice, do not deduct: mark it as sorted in Xero, and a second officer approves that. If an ordinary deduction already took it off the member's other credit, do not deduct it again ${duplicate?.markLimited
      ? "as it stands: read the reason beside the grant first."
      : "either: mark it as sorted in Xero, giving that deduction as the reason, and if it came off another overpayment or prepayment, resolve the amount on that one in Xero, without paying it to the member or using it for something they owe."} Otherwise, if the grant was for this ${word}, use "Deduct the duplicate" once: it takes only credit converted from this ${word}, never the member's other credit, and a second officer approves it. Finance then resolves the same amount in Xero, without paying it to the member. If the grant was for other money, nothing needs changing; this stays listed while the converted credit lasts.`,
    grants: duplicate?.approvedGrants.map((entry) => duplicateGrantOf(word, backing, duplicate, entry)),
  });
  add({
    cents: duplicate?.pendingCents ?? 0,
    message: `More than the hold-back covers, from a request still waiting for approval, while this much credit converted from this ${word} is also in the app. The request was made before officers chose where money arrived and can no longer be approved, so reject it: if it is for this ${word}, that money is already in the app; if it is for other money, ask for it again choosing the account it arrived in (#5527).`,
  });
  return {
    kind: "EARLIER_OWN_MONEY_GRANT",
    cents: parts.reduce((sum, part) => sum + part.cents, 0),
    message: `Since this ${word}'s date the member was granted, or asked for, ordinary credit as "Member's own money" (or before grants named an account) that may be the same money. What was since deducted from that credit is taken off; it counts even if since spent or voided.`,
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
