// A paid Xero invoice's cash evidence and its quantification in cents, moved
// from `invoice-paid-effects.ts` (#4926: that file is past its hard ceiling
// and may only stay or shrink). Pure functions of the invoice payload and the
// app's own overpayment allocations the caller read: no database, no lock, no
// provider call. `invoice-paid-effects.ts` re-exports both functions, so every
// existing import keeps its path.
import { type Invoice } from "xero-node";
import { providerAmountToCents } from "@/lib/money-provider-amount";
import { isDeletedXeroPaymentStatus } from "@/lib/xero-inbound/object-links";
import { sumListedXeroPaymentCents } from "@/lib/xero-inbound/amounts";

type XeroInvoiceCashEvidence = "cash" | "none" | "indeterminate";

/**
 * #5204: the cents the app itself has allocated to an invoice from each Xero
 * overpayment or prepayment, by that document's Xero id. Spent member credit,
 * not money paid towards the invoice. A booking's own invoice reads it with
 * `invoice-app-cash-allocations.ts`; an invoice the app never spends credit on
 * passes {@link NO_APP_CASH_ALLOCATIONS}.
 */
export type AppCashAllocations = ReadonlyMap<string, number>;

export const NO_APP_CASH_ALLOCATIONS: AppCashAllocations = new Map();

/**
 * The overpayments and prepayments the invoice lists as applied, each with the
 * app's own cents on it. A listed document that carries no id cannot be told
 * from the app's, so it answers for all of them.
 */
function listedCashDocuments(invoice: Invoice, appAllocated: AppCashAllocations) {
  const everyAppCent = [...appAllocated.values()].reduce((sum, cents) => sum + Math.max(0, cents), 0);
  return [
    ...(invoice.overpayments ?? []).map((allocation) => ({ allocation, id: allocation.overpaymentID })),
    ...(invoice.prepayments ?? []).map((allocation) => ({ allocation, id: allocation.prepaymentID })),
  ].map(({ allocation, id }) => ({
    id,
    appliedCents: providerAmountToCents(allocation.appliedAmount),
    totalCents: providerAmountToCents(allocation.total),
    appCents: id ? Math.max(0, appAllocated.get(id) ?? 0) : everyAppCent,
  }));
}

/** A listed document that is, or may be, cash beyond what the app itself allocated from it. */
const holdsCashBeyondTheAppsOwn = (document: ReturnType<typeof listedCashDocuments>[number]) =>
  document.appCents === 0 || (document.appliedCents !== null && document.appliedCents > document.appCents);

/**
 * ALP-1136 (`INV-PAY-188`): the Xero ids of everything the invoice lists as its
 * cash: each payment not reversed, and each overpayment or prepayment that is
 * not wholly the app's own credit. They say whether two reports list the same
 * money, which their totals cannot. Null when the list cannot say so: an item
 * carries no id, or cash is reported with nothing listed for it.
 */
export function listedCashIds(invoice: Invoice, appAllocated: AppCashAllocations): string[] | null {
  const payments = (invoice.payments ?? []).filter((payment) => !isDeletedXeroPaymentStatus(payment.status));
  if (payments.length === 0 && (providerAmountToCents(invoice.amountPaid) ?? 0) > 0) return null;
  const ids = [
    ...payments.map((payment) => payment.paymentID),
    ...listedCashDocuments(invoice, appAllocated).filter(holdsCashBeyondTheAppsOwn).map((document) => document.id),
  ];
  const known = ids.filter((id): id is string => Boolean(id));
  return known.length > 0 && known.length === ids.length ? [...new Set(known)] : null;
}

/**
 * The cents paid directly, and whether all of them were read: `amountPaid`, or
 * the payments not reversed when it cannot be used. With neither field
 * (ALP-1224), what was paid directly is unknown, not $0. The figure takes both
 * answers; the evidence shares only `complete` (`INV-SSOT`), and still reads
 * the two fields itself to say whether they show cash.
 */
function readDirectPayments(invoice: Invoice): { cents: number; complete: boolean } {
  const amountPaidCents = providerAmountToCents(invoice.amountPaid);
  if (amountPaidCents !== null) return { cents: amountPaidCents, complete: true };
  if (!Array.isArray(invoice.payments)) return { cents: 0, complete: false };
  const listed = sumListedXeroPaymentCents(invoice.payments);
  // A total that is present but unreadable (e.g. a stringly-typed degraded payload) leaves the sum unproven.
  return { cents: listed.cents, complete: listed.complete && (invoice.amountPaid ?? null) === null };
}

// A PAID invoice event alone is not cash (#1357/#1435): Xero also reports
// PAID when a credit note is ALLOCATED against the invoice — allocations
// accrue to amountCredited, never amountPaid, and the app's own
// invoice-clearing notes produce exactly that zero-cash PAID event on every
// ordinary unpaid-IB cancellation.
//
// Evidence order:
//  1. Overpayment/prepayment allocations count as cash: they are real member
//     money sitting on the Xero contact that an operator deliberately applied
//     (a standard bank-rec flow for transfers with mangled references). Xero
//     books them under amountCredited. The exception (#5204) is the app's own
//     allocation of overpayment-backed member credit: that is credit the
//     member spent, the same zero-cash echo as a clearing note, so a listed
//     document counts only for what it applies beyond the app's own cents.
//     A document that comes to $0 is evidence only when everything was read
//     (ALP-1224): cash that quantifies to nothing and is incomplete would be
//     credited at the payment's own amount, on no proof of any.
//  2. `amountPaid` is authoritative when present as a finite number — an
//     explicit 0 means Xero says no cash arrived, and the payments fallback
//     must NOT override it (stale entries could linger there).
//  3. The invoice's actual payment records are the fallback, ignoring
//     DELETED (reversed) payments. With none left to count, they say "none"
//     only when `amountPaid` is missing: one that is present but unreadable may
//     be cash (ALP-1287), so the answer is "indeterminate".
//  4. A payload with neither cash field, and no document that counts, is
//     "indeterminate" too. Both callers read a fresh getInvoice (this module's
//     reconcile, and the hold-expiry payment check and cancel-time
//     recognition, #3643), which always carries the cash fields, so "indeterminate"
//     only guards degraded payload shapes; the hold-expiry check treats it as
//     unreadable, never as unpaid.
export function classifyXeroInvoiceCashEvidence(
  invoice: Invoice,
  appAllocated: AppCashAllocations
): XeroInvoiceCashEvidence {
  const directRead = readDirectPayments(invoice).complete;
  const beyondTheAppsOwn = listedCashDocuments(invoice, appAllocated)
    .filter(holdsCashBeyondTheAppsOwn)
    .some(({ appliedCents, totalCents }) => {
      const cents = appliedCents ?? totalCents;
      return cents === null || cents > 0 || (directRead && appliedCents !== null);
    });
  if (beyondTheAppsOwn) {
    return "cash";
  }
  const amountPaidCents = providerAmountToCents(invoice.amountPaid);
  if (amountPaidCents !== null) {
    return amountPaidCents > 0 ? "cash" : "none";
  }
  if (Array.isArray(invoice.payments)) {
    const cashPayments = invoice.payments.filter((payment) => !isDeletedXeroPaymentStatus(payment.status));
    return cashPayments.length > 0 ? "cash" : directRead ? "none" : "indeterminate";
  }
  return "indeterminate";
}

// Quantification of the invoice's cash in integer cents — the sizing
// companion to the boolean classifier above, used by both credit-minting
// arms (#1459). `knownCents` is the verified cash floor; `complete` is false
// when any cash component present on the payload had to be estimated or
// skipped, or the payload carries no field for the direct payments, so
// callers can label the figure as unverified.
export type XeroInvoiceCashQuantification = {
  knownCents: number;
  complete: boolean;
};

// Components mirror the classifier's evidence order and never double-count:
// a finite `amountPaid` is the sum of direct bank payments (falling back to
// the invoice's own non-DELETED payment records only when `amountPaid` is
// unusable), and each overpayment/prepayment allocation is additive on top
// because Xero accrues those to `amountCredited`, never `amountPaid`. An
// allocation without a usable `appliedAmount` contributes its `total`
// instead — an upper bound (the overpayment may be partly applied
// elsewhere), so it also marks the result incomplete. The app's own cents on
// a document (#5204) come off what it applies; with no usable `appliedAmount`
// such a document contributes nothing and marks the result incomplete. Any present-but-
// unreadable component marks the result incomplete without discarding the
// components that did quantify: the known floor stays usable. So does a payload
// with neither `amountPaid` nor `payments` (ALP-1224): what was paid directly is
// unknown, so its overpayments and prepayments are only a floor. Both callers
// (this module and #3643's hold payment check) quantify a fresh getInvoice,
// which always carries the amount fields, so incomplete results only arise
// from degraded payload shapes; #3643 refuses to record an incomplete figure
// as captured money.
export function quantifyXeroInvoiceCashCents(
  invoice: Invoice,
  appAllocated: AppCashAllocations
): XeroInvoiceCashQuantification {
  let { cents: knownCents, complete } = readDirectPayments(invoice);

  for (const { appliedCents, totalCents, appCents } of listedCashDocuments(invoice, appAllocated)) {
    if (appliedCents !== null) {
      knownCents += Math.max(0, appliedCents - appCents);
    } else if (totalCents !== null && appCents === 0) {
      knownCents += totalCents;
      complete = false;
    } else {
      complete = false;
    }
  }

  return { knownCents, complete };
}
