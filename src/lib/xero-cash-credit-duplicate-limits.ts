/**
 * ALP-1205 (`INV-PAY-187`): why a duplicate cannot be deducted by name, or
 * marked as sorted in Xero, for as much as the page asks, and what the officer
 * does instead. The refusals and the page both read these words (`INV-SSOT`);
 * the rule itself is `duplicateAdvice` (`xero-cash-credit-backing.ts`).
 */
import type { NamedDeductionLimit } from "@/lib/xero-cash-credit-backing";

/**
 * What clears an entry an ordinary deduction left listed, once a mark cannot. Converting again waits: until it is
 * answered, the grant holds that room back. What it still holds back then, and an app receipt, never convert again, so
 * the member gets that much as Goodwill credit. An own-money grant would be counted as one more duplicate.
 */
const PUT_BACK_AND_DEDUCT_BY_NAME =
  `put back what that deduction took, then use "Deduct the duplicate" for the whole duplicate. Put it back as Goodwill credit on the member's Account Credit card. If it came off another overpayment or prepayment, wait until the deduction of the duplicate is approved. Then convert again there what this page offers, up to that amount, and put back only the rest as Goodwill credit. Finance resolves that rest on the other one in Xero, without paying it to the member.`;

/** Why a deduction naming a grant can take less than the page's advice, or nothing, now. */
export const namedDeductionLimitMessage = (limit: NamedDeductionLimit, word: string): string => limit === "MARK_STILL_IN_XERO"
  ? `A mark says part of this ${word} was sorted in Xero, but Xero still holds that money. Deducting a duplicate by name as well would make this page ask for the same money twice. If finance has settled it in Xero since, refresh the list. If the mark was a mistake, withdraw it. If it was made because an ordinary deduction took a duplicate off, withdraw it, ${PUT_BACK_AND_DEDUCT_BY_NAME}`
  : `Part of the credit converted from this ${word} is on a booking, and the app has not recorded that use in Xero yet, so it cannot tell how much of the duplicate is left. Wait for it to be recorded, refresh the list from Xero, then deduct what the page asks for. If this ${word} also lists a problem with a booking's use of it, fix that first.`;

/** Why a grant can be marked for less than may be the same money, or not at all, beside a deduction naming a grant on the document. */
export const markLimitMessage = (word: string): string =>
  `A deduction of a duplicate already names this ${word}, so a mark can cover only money that has left Xero since, beyond that deduction. If finance has still to resolve that amount, or a held-back part, in Xero, do that first and refresh the list. If some of this ${word}'s credit is on a booking and that use is not recorded in Xero yet, wait for it. If an ordinary deduction took this duplicate off, do not mark it: ${PUT_BACK_AND_DEDUCT_BY_NAME}`;
