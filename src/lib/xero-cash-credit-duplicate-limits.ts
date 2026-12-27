/**
 * ALP-1205 (`INV-PAY-187`): why a duplicate cannot be deducted by name, or
 * marked as sorted in Xero, for as much as the page asks, and what the officer
 * does instead. The refusals and the page both read these words (`INV-SSOT`);
 * the rule itself is `duplicateAdvice` (`xero-cash-credit-backing.ts`).
 */
import { REACHED_MEMBER_AGAIN_TEXT } from "@/lib/admin-credit-grant-account";
import type { NamedDeductionLimit } from "@/lib/xero-cash-credit-backing";

/**
 * What an officer puts back once ordinary and named deductions have both been made for one duplicate. One sum, however
 * much the member has spent. Money finance paid back, or used for what the member owes, reached them once more, so it is
 * added before the total comes off: only what a grant covered of it is a duplicate. What a grant still holds back on the
 * other document, and an app receipt, never convert again, so that much is Goodwill credit: an own-money grant would be
 * counted as one more duplicate.
 */
export const putBackMessage = (word: string): string =>
  `add up every deduction for this duplicate. Take off the duplicate itself and anything already put back. What is left was taken twice, so put it back. The duplicate is the approved grants for this money, plus what was converted from this ${word}, plus any of it ${REACHED_MEMBER_AGAIN_TEXT}, less this ${word}'s total. It is never more than the converted, paid back and used amounts together. Put what was taken twice back as Goodwill credit on the member's Account Credit card. But first, if an ordinary deduction took credit from another overpayment or prepayment, convert again there what this page offers, up to what it took from there and never more than goes back. Wait if the page says to convert once something finishes. Finance resolves on that one in Xero what went back as Goodwill credit instead, without paying it to the member.`;

/** What clears an entry an ordinary deduction left listed, once a mark cannot. By name first: until then the grant holds the other document's room back too. */
const deductByNameThenPutBack = (word: string): string => `use "Deduct the duplicate" for what this page asks. Once it is approved, ${putBackMessage(word)}`;

/** Why a deduction naming a grant can take less than the page's advice, or nothing, now. */
export const namedDeductionLimitMessage = (limit: NamedDeductionLimit, word: string): string => limit === "MARK_STILL_IN_XERO"
  ? `A mark says part of this ${word} was sorted in Xero, but Xero still holds that money. Deducting a duplicate by name as well would make this page ask for the same money twice. If finance has settled it in Xero since, refresh the list. If the mark was a mistake, withdraw it. If it was made because an ordinary deduction took a duplicate off, withdraw it, then ${deductByNameThenPutBack(word)}`
  : `Part of the credit converted from this ${word} is on a booking, and the app has not recorded that use in Xero yet, so it cannot tell how much of the duplicate is left. Wait for it to be recorded, refresh the list from Xero, then deduct what the page asks for. If this ${word} also lists a problem with a booking's use of it, fix that first.`;

/** Why a grant can be marked for less than may be the same money, or not at all, beside a deduction naming a grant on the document. */
export const markLimitMessage = (word: string): string =>
  `A deduction of a duplicate already names this ${word}, so a mark can cover only money that has left Xero since, beyond that deduction. If finance has still to resolve that amount, or a held-back part, in Xero, do that first and refresh the list. If some of this ${word}'s credit is on a booking and that use is not recorded in Xero yet, wait for it. If an ordinary deduction took this duplicate off, do not mark it: ${deductByNameThenPutBack(word)}`;
