/**
 * #5749 (`INV-MONEY`, `INV-SSOT`): the amount a payment link records, written
 * and read in one place.
 *
 * A `PAYMENT` link on a Xero invoice (`INVOICE_PAYMENT`, and the other roles
 * the inbound sync rewrites) stores the payment's amount in its metadata. It
 * used to be stored two ways: the first run, its replay and both inbound syncs
 * wrote Xero's dollars as `amount`; the PARTIAL repair wrote integer cents as
 * `amountCents`. A reader that knew only one key could not read the other's
 * links (the settled-cash audit listed a repaired invoice as "cannot be read").
 *
 * Every writer now builds the metadata here, in integer cents under
 * `amountCents` and never `amount`. Links already stored keep whichever shape
 * they were written in, and the reader takes both, so no stored row needs
 * rewriting. Nothing sent to Xero is built from this: it is local metadata
 * only.
 */
import { providerAmountToCents } from "@/lib/money-provider-amount";
import { asRecord, readNumber } from "@/lib/xero-json";

/** What the inbound sync also records about a payment Xero reported. */
type InboundPaymentFields = {
  creditNoteId?: string | null;
  date?: string | null;
  paymentType?: string | null;
  status?: string | null;
};
const INBOUND_PAYMENT_KEYS = ["creditNoteId", "date", "paymentType", "status"] as const satisfies readonly (keyof InboundPaymentFields)[];

/**
 * A payment link's metadata: the invoice it pays, its amount in integer cents
 * (null when Xero reported none) and, from the inbound sync, what else Xero
 * said about it.
 */
export function invoicePaymentLinkMetadata(
  input: { invoiceId: string | null; amountCents: number | null } & InboundPaymentFields,
) {
  const { invoiceId, amountCents, ...inbound } = input;
  if (amountCents !== null && !Number.isSafeInteger(amountCents)) {
    throw new Error(`A payment link's amount must be whole cents, got ${amountCents}`);
  }
  // Named keys only, so no `amount` (or anything else) rides in on the input.
  const extra: InboundPaymentFields = {};
  for (const key of INBOUND_PAYMENT_KEYS) if (inbound[key] !== undefined) extra[key] = inbound[key];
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
