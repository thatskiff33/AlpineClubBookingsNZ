/**
 * ALP-1328: a fake Xero that keeps what each invoice has DUE, for proofs about
 * what a member is shown as owing. The real senders run against it; a payment
 * it takes lowers that invoice's amount due, and one larger than what is due is
 * refused, as Xero refuses it. No provider is called.
 */
import { vi } from "vitest";

import { CLUB_FORMAT_TEST } from "./club-format-fixture";
import { stripeRaceHooks } from "./stripe-race-double";
import { xeroRefusal } from "./xero-queued-request-fixtures";

type LedgerInvoice = {
  invoiceID: string;
  invoiceNumber: string;
  status: string;
  total: number;
  amountDue: number;
  payments: Array<{ paymentID: string; amount: number; reference?: string; date?: string; status: string }>;
};

const major = (cents: number) => cents / 100;
const cents = (amount: number) => Math.round(amount * 100);

export async function xeroLedgerDouble(prefix: string) {
  const invoices = new Map<string, LedgerInvoice>();
  /** Creates to refuse, by the invoice's cents, until taken out again. */
  const refuseInvoicesOf = new Set<number>();
  /** Run once, while Xero is being read for this invoice. */
  const whileReading = new Map<string, () => Promise<void>>();
  const payments: Array<{ invoiceId: string; cents: number }> = [];
  const alerts: string[] = [];
  let ids = 0;
  const hold = (invoiceID: string, totalCents: number, dueCents = totalCents) => {
    const invoice: LedgerInvoice = { invoiceID, invoiceNumber: `INV-${invoiceID}`, status: "AUTHORISED", total: major(totalCents), amountDue: major(dueCents), payments: [] };
    invoices.set(invoiceID, invoice);
    return invoice;
  };

  const handlers: Record<string, (...args: never[]) => unknown> = {
    createInvoices: async (_tenant: string, body: { invoices: Array<{ lineItems: Array<{ unitAmount?: number; quantity?: number }>; contact?: unknown }> }) => {
      const asked = body.invoices[0]!;
      const total = asked.lineItems.reduce((sum, line) => sum + cents(line.unitAmount ?? 0) * (line.quantity ?? 1), 0);
      if (refuseInvoicesOf.has(total)) throw xeroRefusal("Xero refused the invoice");
      return { body: { invoices: [{ ...hold(`${prefix}ledger-invoice-${++ids}`, total), contact: asked.contact }] } };
    },
    getInvoices: async () => ({ body: { invoices: [] } }),
    getInvoice: async (_tenant: string, invoiceId: string) => {
      const during = whileReading.get(invoiceId);
      whileReading.delete(invoiceId);
      await during?.();
      const invoice = invoices.get(invoiceId);
      return { body: { invoices: invoice ? [{ ...invoice, payments: [...invoice.payments] }] : [] } };
    },
    createPayments: async (_tenant: string, body: { payments: Array<{ invoice: { invoiceID: string }; amount: number; reference?: string; date?: string }> }) => {
      const asked = body.payments[0]!;
      const invoice = invoices.get(asked.invoice.invoiceID);
      if (!invoice || cents(asked.amount) > cents(invoice.amountDue)) throw xeroRefusal("Payment amount exceeds the amount outstanding on this document");
      const paymentID = `${prefix}ledger-payment-${++ids}`;
      invoice.amountDue = major(cents(invoice.amountDue) - cents(asked.amount));
      invoice.payments.push({ paymentID, amount: asked.amount, reference: asked.reference, date: asked.date, status: "AUTHORISED" });
      payments.push({ invoiceId: invoice.invoiceID, cents: cents(asked.amount) });
      return { body: { payments: [{ paymentID }] } };
    },
  };
  const accountingApi = new Proxy(handlers, {
    get(target, name: string) {
      if (name in target) return target[name];
      if (name === "then") return undefined;
      return () => {
        throw new Error(`The ledger double was asked for ${name}, which this proof does not stand in for`);
      };
    },
  });

  const apiClient = await import("@/lib/xero-api-client");
  const contacts = await import("@/lib/xero-contacts");
  const invoicedParty = await import("@/lib/organisation-xero-contacts");
  const receiptWorker = await import("@/lib/additional-capture-xero-receipt");
  const { createXeroPaymentForInvoice } = await import("@/lib/xero-invoice-payments");
  const recordReceipt = receiptWorker.recordAdditionalCaptureReceipt;
  const spies = [
    // The receipt's worker takes its provider calls at load, so it is handed the double's.
    vi.spyOn(receiptWorker, "recordAdditionalCaptureReceipt").mockImplementation((params) =>
      recordReceipt(params, {
        getAuthenticatedXeroClient: apiClient.getAuthenticatedXeroClient,
        callXeroApi: apiClient.callXeroApi,
        createXeroPaymentForInvoice,
        readStripeCaptureDocumentDate: async () => null,
      })),
    vi.spyOn(apiClient, "getAuthenticatedXeroClient").mockResolvedValue({ xero: { accountingApi }, tenantId: `tenant-${prefix}` } as never),
    vi.spyOn(apiClient, "callXeroApi").mockImplementation((async (call: () => unknown) => call()) as never),
    vi.spyOn(invoicedParty, "findOrCreateXeroContactForInvoicedParty").mockResolvedValue(`${prefix}contact`),
    vi.spyOn(contacts, "findOrCreateXeroContact").mockResolvedValue(`${prefix}contact`),
    vi.spyOn(contacts, "retryXeroWriteWithContactRepair").mockImplementation((async (options: { run: (input: { contactId: string }) => unknown; currentContactId: string }) =>
      options.run({ contactId: options.currentContactId })) as never),
    vi.spyOn(await import("@/lib/email"), "sendAdminXeroSyncErrorAlert").mockImplementation((async (alert: { errorMessage: string }) => void alerts.push(alert.errorMessage)) as never),
  ];
  return {
    invoices,
    hold,
    refuseInvoicesOf,
    whileReading,
    payments,
    alerts,
    dueCents: (invoiceId: string) => cents(invoices.get(invoiceId)?.amountDue ?? 0),
    totalDueCents: () => [...invoices.values()].reduce((sum, invoice) => sum + cents(invoice.amountDue), 0),
    paidOn: (invoiceId: string) => payments.filter((payment) => payment.invoiceId === invoiceId).map((payment) => payment.cents),
    undo: () => spies.forEach((spy) => spy.mockRestore()),
  };
}

export type XeroLedgerDouble = Awaited<ReturnType<typeof xeroLedgerDouble>>;

/** Stripe holding each card request the real doors mint. Reset with `resetStripeRaceHooks`. */
export async function stripeRequestsDouble(prefix: string) {
  const { stripeChargeCurrency } = await import("@/lib/stripe-charge-currency");
  type Held = { id: string; amount: number; currency: string; customer: string | null; created: number; client_secret: string; metadata: Record<string, string>; status: string };
  const held = new Map<string, Held>();
  stripeRaceHooks.create = async (args) => {
    const id = `pi_${prefix}${held.size + 1}`;
    const intent: Held = {
      id, amount: args.amountCents, currency: stripeChargeCurrency(CLUB_FORMAT_TEST), customer: args.customerId ?? null,
      created: Math.floor(Date.now() / 1000), client_secret: `secret_${id}`, metadata: { ...args.metadata } as Record<string, string>, status: "requires_payment_method",
    };
    held.set(id, intent);
    return intent;
  };
  stripeRaceHooks.get = async (id) => held.get(id);
  stripeRaceHooks.findByMetadata = async ({ metadataKey, metadataValue }) => [...held.values()].find((intent) => intent.metadata[metadataKey] === metadataValue) ?? null;
  stripeRaceHooks.list = async ({ matches }) => ({ intents: [...held.values()].filter((intent) => matches(intent as never)), complete: true });
  stripeRaceHooks.cancel = async (id) => {
    const intent = held.get(id);
    if (intent) intent.status = "canceled";
    return { paymentIntent: { id, status: "canceled" }, canceled: true };
  };
  stripeRaceHooks.stamp = async (id, metadata) => {
    const intent = held.get(id);
    if (intent) intent.metadata = { ...intent.metadata, ...metadata };
  };
  stripeRaceHooks.customer = async () => ({ id: `cus_${prefix}` });
}
