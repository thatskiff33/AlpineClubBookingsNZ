/**
 * Which of a contact's Xero invoices is a member's subscription for the season, where a
 * voided bill, one credited in full or a fee that shares a code is among them (ALP-1396,
 * ALP-1445; `INV-MONEY-060`). The membership check (`xero-membership-sync.ts`) asks it when
 * it finds a void and at every later check, so both answer by one rule (`INV-SSOT`).
 * `xero-subscription-invoice-match.ts` says what a subscription looks like. Nothing here
 * calls Xero or writes.
 */
import type { Invoice } from "xero-node";
import { prisma } from "@/lib/prisma";
import { chargeInvoiceLines } from "@/lib/subscription-charge-invoice-lines";
import { readReleasedVoidedBills } from "@/lib/subscription-cover-facts";
import { isVoidedXeroInvoice } from "@/lib/subscription-xero-receipts";
import { membershipFeeInvoices } from "@/lib/xero-booking-invoice-reference";
import { findSubscriptionInvoice, hasStrongSubscriptionInvoiceMatch, isCreditedInFull, isStrongSubscriptionBill, type SubscriptionInvoiceMatchOptions } from "@/lib/xero-subscription-invoice-match";

export interface SeasonSearch {
  year: number; matchOptions: SubscriptionInvoiceMatchOptions;
  /** The reference of the row's own live charge while its invoice id is still being saved: that invoice is the member's, though the app raised it. */
  ownReference: string | null;
}

/**
 * Those as clearly a subscription as the bill they stand beside. One known only by a fee
 * code, which a hut fee can share, is none beside a `clear` bill; beside a bill known no
 * better itself it can be the member's (ALP-1445).
 */
const asClearAs = (clear: boolean, invoices: Invoice[], { year, matchOptions }: SeasonSearch) =>
  (clear ? invoices.filter((invoice) => hasStrongSubscriptionInvoiceMatch([invoice], year, matchOptions)) : invoices);

/**
 * The live invoice raised by hand among these, where it is as clearly a subscription as
 * `beside` (a hut fee sharing a code is not). ALP-1396: neither voided, nor one the app
 * raised for somebody's charge or joining fee. `named`, the invoice the row is on, stays
 * in the running while it is voided, so its void is still seen and released first.
 */
async function findHandMadeInvoice(invoices: Invoice[], beside: Invoice, search: SeasonSearch, named: string | null = null): Promise<Invoice | null> {
  const { year, matchOptions, ownReference } = search;
  const raisedByApp = await membershipFeeInvoices(invoices);
  const live = findSubscriptionInvoice(
    invoices.filter((invoice) => (isVoidedXeroInvoice(invoice)
      ? named !== null && invoice.invoiceID === named
      : !raisedByApp.has(invoice) || (ownReference !== null && invoice.reference === ownReference))),
    year, matchOptions,
  );
  return (live && asClearAs(hasStrongSubscriptionInvoiceMatch([beside], year, matchOptions), [live], search)[0]) ?? null;
}

/** Xero shows an invoice credited in full as PAID, but nobody paid it. */
const isUnpaidThoughCredited = (invoice: Invoice) => !isVoidedXeroInvoice(invoice) && isCreditedInFull(invoice) === true;

/**
 * Those that can still be the season's invoice beside the member's voided bill: none
 * credited in full and, where one that was clearly a subscription is left out for that,
 * only those as clear as the bill. One rule for the check that releases the void and every
 * later one.
 */
function standingBeside(candidates: Invoice[], voidedBillIsClear: boolean, search: SeasonSearch): Invoice[] {
  const wasSubscription = hasStrongSubscriptionInvoiceMatch(candidates.filter(isUnpaidThoughCredited), search.year, search.matchOptions);
  return asClearAs(voidedBillIsClear && wasSubscription, candidates.filter((invoice) => !isUnpaidThoughCredited(invoice)), search);
}

/** The live invoice raised by hand that takes the place of `voided`, the member's own bill whatever its date, among their contact's invoices. */
export const findBesideVoid = (listed: Invoice[], voided: Invoice, search: SeasonSearch): Promise<Invoice | null> =>
  findHandMadeInvoice(standingBeside(listed, isStrongSubscriptionBill(voided, search.matchOptions), search), voided, search);

/**
 * The member's voided bill for the season, and whether it is `clear`ly a subscription: as Xero
 * lists it or, for one dated outside the season, by the lines the app raised it with (ALP-1445).
 * One clear bill among several is enough. Null with none.
 */
async function findVoidedBill(candidates: Invoice[], rowId: string | undefined, { year, matchOptions }: SeasonSearch): Promise<{ clear: boolean } | null> {
  const listed = candidates.filter(isVoidedXeroInvoice);
  if (hasStrongSubscriptionInvoiceMatch(listed, year, matchOptions)) return { clear: true };
  const bills = rowId ? await readReleasedVoidedBills(prisma, rowId) : [];
  if (bills.length === 0) return null;
  const unlisted = bills.filter((bill) => !listed.some((invoice) => invoice.invoiceID === bill.xeroInvoiceId));
  return { clear: unlisted.some((bill) => isStrongSubscriptionBill({ lineItems: chargeInvoiceLines(bill, matchOptions.yearEndMonth) }, matchOptions)) };
}

/**
 * The season invoice among a contact's, for a row no live charge bills. ALP-1396: a voided one, or one the app raised for somebody else, must not hide one raised by hand.
 * One credited in full is never preferred, and is out beside a voided bill (`standingBeside`).
 */
export async function findSeasonInvoice(candidates: Invoice[], row: { id: string; xeroInvoiceId: string | null } | null, search: SeasonSearch): Promise<Invoice | null> {
  const voidedBill = candidates.some(isUnpaidThoughCredited) ? await findVoidedBill(candidates, row?.id, search) : null;
  const standing = voidedBill ? standingBeside(candidates, voidedBill.clear, search) : candidates;
  const pick = findSubscriptionInvoice(standing, search.year, search.matchOptions);
  const handMade = pick && await findHandMadeInvoice(standing, pick, search, row?.xeroInvoiceId);
  return handMade && isCreditedInFull(handMade) !== true ? handMade : pick;
}
