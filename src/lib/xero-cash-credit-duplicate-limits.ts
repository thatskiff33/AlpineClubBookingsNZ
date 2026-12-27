/**
 * ALP-1205 (`INV-PAY-187`): why a duplicate cannot be deducted by name, or
 * marked as sorted in Xero, for as much as the page asks, and what the officer
 * does instead. The refusals and the page both read these words (`INV-SSOT`);
 * the rule itself is `duplicateAdvice` (`xero-cash-credit-backing.ts`).
 */
import type { NamedDeductionLimit } from "@/lib/xero-cash-credit-backing";

/**
 * What clears an entry an ordinary deduction left listed, once a mark cannot. The deduction by name comes first: until
 * it is approved, the grant holds the other document's room back too. Then one sum says what to put back, however much
 * the member has spent: every deduction, less the duplicate once. What a grant still holds back on the other document,
 * and an app receipt, never convert again, so that much is Goodwill credit: an own-money grant would be counted as one
 * more duplicate.
 */
const DEDUCT_BY_NAME_THEN_PUT_BACK =
  `use "Deduct the duplicate" for what this page asks. Once it is approved, add up every deduction for this duplicate, and put back what they took beyond the duplicate itself, which is the part of the grant that was also converted. Put it back as Goodwill credit on the member's Account Credit card. But if the ordinary deduction took credit from another overpayment or prepayment, first convert again there what this page offers, up to that amount, and wait if the page says to convert once something finishes. Finance resolves on that one in Xero what was put back as Goodwill credit instead, without paying it to the member.`;

/** Why a deduction naming a grant can take less than the page's advice, or nothing, now. */
export const namedDeductionLimitMessage = (limit: NamedDeductionLimit, word: string): string => limit === "MARK_STILL_IN_XERO"
  ? `A mark says part of this ${word} was sorted in Xero, but Xero still holds that money. Deducting a duplicate by name as well would make this page ask for the same money twice. If finance has settled it in Xero since, refresh the list. If the mark was a mistake, withdraw it. If it was made because an ordinary deduction took a duplicate off, withdraw it, then ${DEDUCT_BY_NAME_THEN_PUT_BACK}`
  : `Part of the credit converted from this ${word} is on a booking, and the app has not recorded that use in Xero yet, so it cannot tell how much of the duplicate is left. Wait for it to be recorded, refresh the list from Xero, then deduct what the page asks for. If this ${word} also lists a problem with a booking's use of it, fix that first.`;

/** Why a grant can be marked for less than may be the same money, or not at all, beside a deduction naming a grant on the document. */
export const markLimitMessage = (word: string): string =>
  `A deduction of a duplicate already names this ${word}, so a mark can cover only money that has left Xero since, beyond that deduction. If finance has still to resolve that amount, or a held-back part, in Xero, do that first and refresh the list. If some of this ${word}'s credit is on a booking and that use is not recorded in Xero yet, wait for it. If an ordinary deduction took this duplicate off, do not mark it: ${DEDUCT_BY_NAME_THEN_PUT_BACK}`;
