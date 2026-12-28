/**
 * ALP-1205 (`INV-PAY-187`): why a duplicate cannot be deducted by name, or
 * marked as sorted in Xero, for as much as the page asks, and what the officer
 * does instead. The refusals and the page both read these words (`INV-SSOT`);
 * the rule itself is `duplicateAdvice` (`xero-cash-credit-backing.ts`).
 */
import type { NamedDeductionLimit } from "@/lib/xero-cash-credit-backing";

/**
 * What clears an entry once an ordinary deduction and one by name have both been made for a duplicate. By name first:
 * until then the grant holds the other document's room back too. Then one sum, however much the member has spent. How
 * to work out the duplicate, and the steps, are in the guide only: on the page they made one long paragraph.
 *
 * Why the guide's rules are what they are (`xero-cash-credit-duplicate-model.test.ts` reads them from there):
 * - Money finance paid back, or used for what the member owes, reached them once more, so it is added before the total
 *   comes off: only what a grant covered of it is a duplicate.
 * - The credit history shows some money twice: a second conversion of deducted credit, and a refund, fee or booking the
 *   app took off that finance then settled by hand. Counted twice it reads as more duplicate, and too little goes back.
 * - A grant can cover money on two documents, and each document alone then takes the whole grant for its own. Money there
 *   that was never converted is still to reach the member, so it is converted before the sum.
 * - Goodwill credit, because an own-money grant would be counted as one more duplicate.
 */
export const DEDUCT_BY_NAME_THEN_PUT_BACK_TEXT =
  `use "Deduct the duplicate" for anything the page still asks for. Once that is approved, work out what to put back, using the steps under "When one document needs both" in the Xero guide. Put back = every deduction for this duplicate, less the duplicate, less anything already put back. The guide says how to work out the duplicate, what to count only once, what to convert first, and what to do if the answer is below zero. Put it back as Goodwill credit, unless the guide says to convert it again.`;

/** Why a deduction naming a grant can take less than the page's advice, or nothing, now. */
export const namedDeductionLimitMessage = (limit: NamedDeductionLimit, word: string): string => limit === "MARK_STILL_IN_XERO"
  ? `A mark says part of this ${word} was sorted in Xero, but Xero still holds that money. Deducting a duplicate by name as well would make this page ask for the same money twice. If finance has settled it in Xero since, refresh the list. If the mark was a mistake, withdraw it. If it was made because an ordinary deduction took a duplicate off, withdraw it, then ${DEDUCT_BY_NAME_THEN_PUT_BACK_TEXT}`
  : `Part of the credit converted from this ${word} is on a booking, and the app has not recorded that use in Xero yet, so it cannot tell how much of the duplicate is left. Wait for it to be recorded, refresh the list from Xero, then deduct what the page asks for. If this ${word} also lists a problem with a booking's use of it, fix that first.`;

/** Why a grant can be marked for less than may be the same money, or not at all, beside a deduction naming a grant on the document. */
export const markLimitMessage = (word: string): string =>
  `A deduction of a duplicate already names this ${word}, so a mark can cover only money that has left Xero since, beyond that deduction. If finance has still to resolve that amount, or a held-back part, in Xero, do that first and refresh the list. If some of this ${word}'s credit is on a booking and that use is not recorded in Xero yet, wait for it. If an ordinary deduction took this duplicate off, do not mark it: ${DEDUCT_BY_NAME_THEN_PUT_BACK_TEXT}`;
