import type { ClubFormat } from "@/lib/club-format";
import { ManualBookingPaymentError } from "@/lib/manual-booking-payment-error";
import { exactProviderAmountToCents, providerAmountToCents } from "@/lib/money-provider-amount";
import { formatCents } from "@/lib/utils";
import { xeroAllocationsOf } from "@/lib/xero-credit-note-outside-spend";
import { refuseHandMadeDocumentInAnotherCurrency, wrongHandMadeAmountMessage } from "@/lib/xero-hand-made-document";
import { isLiveXeroPaymentStatus } from "@/lib/xero-payment-status";
import { xeroInstant } from "@/lib/xero-provider-dates";

/** A hand-made note as Xero reported it, checked. Carried into the completion's transaction. */
export interface VerifiedHandMadeRefundNote {
  creditNoteId: string;
  creditNoteNumber: string;
  amountCents: number;
  status: string;
  total: number;
  /** #4288: Xero's `UpdatedDateUTC` for the reading checked, as an ISO instant, or null when Xero sent none. */
  updatedDateUTC: string | null;
}

/** What the "already in Xero" check needs of the follow-up's payment: the invoice it credits, or the owner's contact. */
export interface HandMadeNoteExpectation {
  expectedAmountCents: number;
  /**
   * `"exact"` (the default) requires the note's total to be the expected amount.
   * `"at-most"` accepts a smaller live note, never a larger one (#5269: a
   * historical card refund's hand-made note may cover only the gap still open).
   */
  amountRule?: "exact" | "at-most";
  /** The payment's Xero invoice: the note must belong to its contact and be allocated to no other invoice. */
  xeroInvoiceId: string | null;
  /** The booking owner's Xero contact, used when the payment has no invoice. */
  ownerXeroContactId: string | null;
  /** What the note stands for: a refund, or a member's account credit (ALP-1198), which floats on the member's own contact. */
  records?: "refund" | "credit";
}

/** How this check's refusals name the note. */
export const refundNoteAsked = (number: string, records: HandMadeNoteExpectation["records"] = "refund") => ({ number, kind: "credit note", purpose: `record this ${records}` }) as const;

/** The parts of a Xero credit note the check below reads. */
export interface CheckableRefundNote {
  creditNoteID?: string;
  type?: unknown;
  total?: number;
  currencyCode?: unknown;
  updatedDateUTC?: unknown;
  contact?: { contactID?: string };
  allocations?: Array<{ invoice?: { invoiceID?: string }; amount?: unknown; isDeleted?: boolean }>;
  payments?: Array<{ status?: unknown }>;
  remainingCredit?: unknown;
}

/**
 * ALP-1198: whether a note still holds everything a member's credit needs of it: no cash refund on it, and
 * nothing gone but what is on this booking's own invoice. Account credit is spent from the note, so one with
 * less left backs nothing. A remaining amount Xero did not say, or not in whole cents, is not taken as whole.
 */
function holdsItsWholeCredit(note: CheckableRefundNote, totalCents: number, ownInvoiceId: string | null): boolean {
  if (note.payments?.some((payment) => isLiveXeroPaymentStatus(payment.status))) return false;
  const onOwnInvoice = xeroAllocationsOf(note.allocations)
    .filter((allocation) => allocation.invoiceId === ownInvoiceId)
    .reduce((cents, allocation) => cents + allocation.cents, 0);
  const remaining = exactProviderAmountToCents(note.remainingCredit);
  return remaining !== null && remaining >= totalCents - onOwnInvoice;
}

/**
 * THE check that one live Xero note records this payment's refund (`INV-SSOT`), shared by a hand-made note's number
 * (`verifyHandMadeRefundNote`) and the undo of a retirement (#5678, `undoRefundNoteRetirement`): a sales credit note,
 * for the expected contact, allocated to no invoice but the payment's (and `allowedInvoiceIds`), in the refund's
 * currency, for the amount. The caller read the note live and checked its status.
 */
export async function checkRefundNoteAgainstPayment(input: {
  number: string;
  note: CheckableRefundNote;
  status: string;
  expectedContactId: string | null;
  paymentInvoice: { currencyCode?: unknown } | null;
  expectation: HandMadeNoteExpectation;
  /** Other invoices the app itself recorded this note's allocations to. */
  allowedInvoiceIds?: ReadonlySet<string>;
  format: ClubFormat;
}): Promise<VerifiedHandMadeRefundNote> {
  const { number, note, expectation } = input;
  const records = expectation.records ?? "refund";
  const asked = refundNoteAsked(number, records);
  if (String(note.type ?? "") !== "ACCRECCREDIT") {
    throw new ManualBookingPaymentError(`Credit note ${number} is not a sales credit note in Xero, so it does not record a ${records} to a member.`, 409);
  }
  if (!input.expectedContactId) {
    // Final review, security low 2: say why nothing could be compared.
    throw new ManualBookingPaymentError(
      expectation.xeroInvoiceId
        ? `Credit note ${number} cannot be checked: this booking's Xero invoice has no contact to check it against.`
        : records === "credit"
          ? `Credit note ${number} cannot be checked: the member has no Xero contact, so there is no Xero contact to check it against.`
          : `Credit note ${number} cannot be checked: this payment has no Xero invoice and the booking's owner has no Xero contact, so there is no Xero contact to check it against.`,
      409,
    );
  }
  if (note.contact?.contactID !== input.expectedContactId) {
    throw new ManualBookingPaymentError(`Credit note ${number} is for a different contact in Xero than ${expectation.xeroInvoiceId || records === "refund" ? "this booking's invoice" : "this member"}, so it does not record this ${records}.`, 409);
  }
  const allocatedElsewhere = (note.allocations ?? []).some((allocation) => {
    const invoiceId = allocation.invoice?.invoiceID;
    return Boolean(invoiceId) && invoiceId !== expectation.xeroInvoiceId && !input.allowedInvoiceIds?.has(invoiceId!);
  });
  if (allocatedElsewhere) {
    throw new ManualBookingPaymentError(`Credit note ${number} is allocated to another invoice in Xero, so it does not record this ${records}.`, 409);
  }
  await refuseHandMadeDocumentInAnotherCurrency(asked, note, input.paymentInvoice);
  const amountCents = providerAmountToCents(note.total);
  const amountRule = expectation.amountRule ?? "exact";
  const amountFits =
    amountCents !== null &&
    (amountRule === "at-most" ? amountCents > 0 && amountCents <= expectation.expectedAmountCents : amountCents === expectation.expectedAmountCents);
  if (!amountFits) {
    const expected =
      amountRule === "at-most"
        ? `at most ${formatCents(expectation.expectedAmountCents, input.format)}`
        : formatCents(expectation.expectedAmountCents, input.format);
    throw new ManualBookingPaymentError(wrongHandMadeAmountMessage(asked, amountCents, expected, input.format), 409);
  }
  if (records === "credit" && !holdsItsWholeCredit(note, amountCents, expectation.xeroInvoiceId)) {
    throw new ManualBookingPaymentError(`Credit note ${number} has already been refunded or used in Xero, in whole or in part, so it cannot stand behind this credit. Find the credit note that still has the whole amount left on it.`, 409);
  }
  return {
    creditNoteId: note.creditNoteID!, creditNoteNumber: number, amountCents, status: input.status, total: note.total!,
    updatedDateUTC: xeroInstant(note.updatedDateUTC)?.toISOString() ?? null,
  };
}
