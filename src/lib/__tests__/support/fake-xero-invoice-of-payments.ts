/**
 * ALP-1300: a booking invoice's payment repair reads the invoice in Xero before
 * it sends anything (`findRepairPayment`). For a suite whose fake Xero is one
 * `createPayments` spy, this is the invoice that Xero would show: on it, every
 * payment the spy has answered for, as it was sent.
 */
import type { Mock } from "vitest";

type SentPayment = { invoice?: { invoiceID?: string }; amount?: number; reference?: string };
type Answer = { body?: { payments?: Array<{ paymentID?: string }> } };

export function fakeXeroInvoiceOfPayments(createPayments: Mock) {
  return async (_tenantId: string, invoiceID: string) => {
    const payments = createPayments.mock.settledResults.flatMap((result, call) => {
      const sent = (createPayments.mock.calls[call]?.[1] as { payments?: SentPayment[] } | undefined)?.payments?.[0];
      const paymentID = result.type === "fulfilled" ? (result.value as Answer | undefined)?.body?.payments?.[0]?.paymentID : undefined;
      if (!sent || !paymentID || sent.invoice?.invoiceID !== invoiceID) return [];
      return [{ paymentID, amount: sent.amount, reference: sent.reference, status: "AUTHORISED" }];
    });
    return { body: { invoices: [{ invoiceID, payments }] } };
  };
}
