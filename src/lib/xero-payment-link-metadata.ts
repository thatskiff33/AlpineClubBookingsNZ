/**
 * #5749 (`INV-MONEY`, `INV-SSOT`): the amount a payment link records, written
 * and read in one place.
 *
 * A `PAYMENT` link on a Xero invoice stores the payment's amount in its
 * metadata. It used to be stored two ways: the first run, its replay and both
 * inbound syncs wrote Xero's dollars as `amount`; the PARTIAL repair and the
 * supplementary invoice wrote integer cents as `amountCents`. A reader that
 * knew only one key could not read the other's links (the settled-cash audit
 * listed a repaired invoice as "cannot be read").
 *
 * Every writer of a link whose amount is read (`INVOICE_PAYMENT`,
 * `SUPPLEMENTARY_INVOICE_PAYMENT`) now builds the metadata here, in integer
 * cents under `amountCents` and never `amount`; so does the inbound payment
 * sync for a link of any other role it rewrites. The other roles' own writers
 * still build theirs by hand (the census test lists them). There is no
 * backfill: a link keeps the shape it was written in until an inbound sync
 * next rewrites it, and the reader takes both. Nothing sent to Xero is built
 * from this: it is local metadata only.
 */
import type { Payment as XeroPayment } from "xero-node";
import { providerAmountToCents } from "@/lib/money-provider-amount";
import { asRecord, readNumber } from "@/lib/xero-json";

/** What the inbound sync also records about a payment Xero reported, as Xero reported it. */
type InboundPaymentFields = {
  creditNoteId?: string | null;
  date?: string | null;
  paymentType?: XeroPayment["paymentType"] | string | null;
  status?: XeroPayment["status"] | string | null;
};

/**
 * A payment link's metadata: the invoice it pays, its amount in integer cents
 * (null when Xero reported none) and, from the inbound sync, what else Xero
 * said about it.
 */
export function invoicePaymentLinkMetadata(
  input: { invoiceId: string | null; amountCents: number | null } & InboundPaymentFields,
) {
  const { invoiceId, amountCents, creditNoteId, date, paymentType, status } = input;
  if (amountCents !== null && !Number.isSafeInteger(amountCents)) {
    throw new Error(`A payment link's amount must be whole cents, got ${amountCents}`);
  }
  // Named keys only, so no `amount` (or anything else) rides in on the input.
  const named: InboundPaymentFields = { creditNoteId, date, paymentType, status };
  const extra = Object.fromEntries(Object.entries(named).filter(([, value]) => value !== undefined)) as InboundPaymentFields;
  return { invoiceId, amountCents, ...extra };
}

/**
 * The amount a stored payment link records, in integer cents, or null when it
 * records none that can be read. Reads `amountCents` first, then a link stored
 * before #5749 with Xero's dollars as `amount`: the expression the PARTIAL
 * repair's "already paid?" check has always used, so that check recognises
 * exactly the links it did. An `amountCents` that is not whole cents is not
 * money and reads as none, never as its `amount` instead.
 */
export function readPaymentLinkAmountCents(metadata: unknown): number | null {
  const record = asRecord(metadata);
  if (!record) return null;
  const amountCents = readNumber(record.amountCents);
  if (amountCents !== null) return Number.isSafeInteger(amountCents) ? amountCents : null;
  return providerAmountToCents(readNumber(record.amount));
}
