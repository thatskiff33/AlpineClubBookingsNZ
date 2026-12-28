/**
 * ALP-1205 (`INV-PAY-187`): why a duplicate cannot be deducted by name, or
 * marked as sorted in Xero, for as much as the page asks, and what the officer
 * does instead. The refusals and the page both read these words (`INV-SSOT`);
 * the rule itself is `duplicateAdvice` (`xero-cash-credit-backing.ts`).
 */
import { REACHED_MEMBER_AGAIN_TEXT } from "@/lib/admin-credit-grant-account";
import type { NamedDeductionLimit } from "@/lib/xero-cash-credit-backing";

/**
 * What clears an entry once an ordinary deduction and one by name have both been made for a duplicate. By name first:
 * until then the grant holds the other document's room back too. Then one sum, however much the member has spent; the
 * steps for putting it back are in the guide.
 *
 * - Money finance paid back, or used for what the member owes, reached them once more, so it is added before the total
 *   comes off: only what a grant covered of it is a duplicate.
 * - The credit history shows some money twice: a second conversion of deducted credit, and a refund, fee or booking the
 *   app took off that finance then settled by hand. Counted twice it reads as more duplicate, and too little goes back.
 * - A grant can cover money on two documents, and each document alone then takes the whole grant for its own. Money there
 *   that was never converted is still to reach the member, so it is converted before the sum.
 * - Goodwill credit, because an own-money grant would be counted as one more duplicate.
 */
export const deductByNameThenPutBack = (word: string): string =>
  `use "Deduct the duplicate" for anything the page still asks for. Once that is approved, work out what to put back. Put back = every deduction for this duplicate, less the duplicate, less anything already put back. The duplicate = the approved grants for this money + what was converted from this ${word} + any of it ${REACHED_MEMBER_AGAIN_TEXT}, less this ${word}'s total. It is never more than the converted, paid back and used amounts together. Count credit only once if it was deducted and then converted again, or if the app took it off for a refund, a fee or a booking and finance then settled that in Xero. If a grant was for money on more than one document, first convert what was never converted there and the page now offers, then do one sum for those documents together. If the answer is below zero, deduct that much with an ordinary deduction. Otherwise put it back as Goodwill credit, except what an ordinary deduction took from another overpayment or prepayment and the page offers to convert again there. The steps are under "When one document needs both" in the Xero guide.`;

/** Why a deduction naming a grant can take less than the page's advice, or nothing, now. */
export const namedDeductionLimitMessage = (limit: NamedDeductionLimit, word: string): string => limit === "MARK_STILL_IN_XERO"
  ? `A mark says part of this ${word} was sorted in Xero, but Xero still holds that money. Deducting a duplicate by name as well would make this page ask for the same money twice. If finance has settled it in Xero since, refresh the list. If the mark was a mistake, withdraw it. If it was made because an ordinary deduction took a duplicate off, withdraw it, then ${deductByNameThenPutBack(word)}`
  : `Part of the credit converted from this ${word} is on a booking, and the app has not recorded that use in Xero yet, so it cannot tell how much of the duplicate is left. Wait for it to be recorded, refresh the list from Xero, then deduct what the page asks for. If this ${word} also lists a problem with a booking's use of it, fix that first.`;

/** Why a grant can be marked for less than may be the same money, or not at all, beside a deduction naming a grant on the document. */
export const markLimitMessage = (word: string): string =>
  `A deduction of a duplicate already names this ${word}, so a mark can cover only money that has left Xero since, beyond that deduction. If finance has still to resolve that amount, or a held-back part, in Xero, do that first and refresh the list. If some of this ${word}'s credit is on a booking and that use is not recorded in Xero yet, wait for it. If an ordinary deduction took this duplicate off, do not mark it: ${deductByNameThenPutBack(word)}`;
