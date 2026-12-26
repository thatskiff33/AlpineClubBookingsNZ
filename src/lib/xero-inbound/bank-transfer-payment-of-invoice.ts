/**
 * THE ONE BANK-TRANSFER PAYMENT OF AN INVOICE (#5289 C, `INV-PAY-126`,
 * `INV-SSOT`): the rule the inbound settle matches a paid invoice's payment by,
 * and the only rule every writer of a bank-transfer refunded total from Xero
 * uses to find the payment an invoice names.
 *
 * - The settle (`syncInternetBankingPaymentsForPaidInvoice`): an Internet
 *   Banking payment whose own `xeroInvoiceId` is the invoice, or which an
 *   active `Payment` `PRIMARY_INVOICE` link names; it decides only when exactly
 *   one matches. Several are settled in one order (`inInvoiceSettleOrder`).
 * - The note sync's allocation write and removal, and the outbound completion
 *   of an edit's note allocation, lock and decide that same one payment, a
 *   payment named only by its link included.
 *
 * Which invoice's allocations a payment's total counts is one invoice per
 * payment (`decisionInvoiceIdsOf`): the payment's own invoice, or, for a bank
 * transfer, the one its only active link names while none is stamped. The kept settle passes the
 * invoice it settles instead.
 *
 * Reads only, on the caller's client; it takes no lock.
 */
import { PaymentSource, type Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { compareOrdinal } from "@/lib/ordinal-order";
import { asRecord, readString } from "@/lib/xero-json";
import { NOT_CARD_REFUND_REVERSAL_INVOICE_LINK } from "@/lib/xero-card-refund-reversal-outbox";
import { NOTE_ALLOCATION_ROLE, ROLELESS_ALLOCATION_ROLE } from "@/lib/xero-clearing-allocations";

type Db = Pick<Prisma.TransactionClient, "payment" | "xeroObjectLink">;

/** A payment's primary-invoice link, retired ones included. */
const EVER_PRIMARY_INVOICE_LINK_WHERE = {
  localModel: "Payment",
  xeroObjectType: "INVOICE",
  role: "PRIMARY_INVOICE",
  ...NOT_CARD_REFUND_REVERSAL_INVOICE_LINK,
} as const satisfies Prisma.XeroObjectLinkWhereInput;

/** The settle's link: a payment's active primary-invoice link. */
const PRIMARY_INVOICE_LINK_WHERE = { ...EVER_PRIMARY_INVOICE_LINK_WHERE, active: true } as const satisfies Prisma.XeroObjectLinkWhereInput;

/**
 * The settle's payment filter for one invoice: a bank transfer whose own
 * invoice id it is, or one of `linkedPaymentIds` (its active primary-invoice
 * links). The settle reads the links from the invoice sync; every other caller
 * reads them through `bankTransferPaymentIdsOfInvoices`.
 */
export function bankTransferPaymentsOfInvoiceWhere(invoiceId: string, linkedPaymentIds: readonly string[]): Prisma.PaymentWhereInput {
  return {
    source: PaymentSource.INTERNET_BANKING,
    OR: [{ xeroInvoiceId: invoiceId }, ...(linkedPaymentIds.length > 0 ? [{ id: { in: [...linkedPaymentIds] } }] : [])],
  };
}

/**
 * The order the settle takes an invoice's payments in (ALP-1153): the one
 * holding the invoice (its own `xeroInvoiceId`) first, then by id. The column
 * is unique, so a payment the settle has to stamp is refused while another
 * holds the invoice, and the event fails there: taken before the holder, it
 * kept the holder from ever being reached. A linked payment can hold another
 * invoice, so holding any id is not enough. When none holds it, the first one
 * stamped, in id order, holds it from then on.
 */
export function inInvoiceSettleOrder<T extends { id: string; xeroInvoiceId: string | null }>(payments: readonly T[], invoiceId: string): T[] {
  const rank = (payment: T) => (payment.xeroInvoiceId === invoiceId ? 0 : 1);
  return [...payments].sort((a, b) => rank(a) - rank(b) || compareOrdinal(a.id, b.id));
}

/**
 * Whether a primary-invoice link of this payment, active or retired, names a
 * different invoice (ALP-1131): its receipts may then hold that one's cash. A
 * retired link counts because the settle stamps the new invoice on the payment,
 * so the link is all that still says where an older receipt came from, and
 * trusting that receipt would leave a task quietly short. The rows the repair
 * tool reserves (inactive, no money moved) are ALLOCATION rows, never these.
 */
export async function paymentHasAnotherInvoice(paymentId: string, invoiceId: string, db: Db): Promise<boolean> {
  const other = await db.xeroObjectLink.findFirst({
    where: { ...EVER_PRIMARY_INVOICE_LINK_WHERE, localId: paymentId, xeroObjectId: { not: invoiceId } },
    select: { id: true },
  });
  return other !== null;
}

/** Each invoice's linked payment ids (`PRIMARY_INVOICE_LINK_WHERE`). */
async function linkedPaymentIdsByInvoiceId(invoiceIds: readonly string[], db: Db): Promise<Map<string, string[]>> {
  const links = await db.xeroObjectLink.findMany({
    where: { ...PRIMARY_INVOICE_LINK_WHERE, xeroObjectId: { in: [...invoiceIds] } },
    select: { localId: true, xeroObjectId: true },
  });
  const byInvoiceId = new Map<string, string[]>();
  for (const link of links) byInvoiceId.set(link.xeroObjectId, [...(byInvoiceId.get(link.xeroObjectId) ?? []), link.localId]);
  return byInvoiceId;
}

/**
 * For each invoice, the one bank-transfer payment the settle would match
 * (`bankTransferPaymentsOfInvoiceWhere`); an invoice matching none or several
 * is left out, as the settle decides no total for it.
 */
export async function bankTransferPaymentIdsOfInvoices(invoiceIds: readonly string[], db: Db = prisma): Promise<Map<string, string>> {
  const unique = [...new Set(invoiceIds)];
  const byInvoiceId = new Map<string, string>();
  if (unique.length === 0) return byInvoiceId;
  const linked = await linkedPaymentIdsByInvoiceId(unique, db);
  const payments = await db.payment.findMany({
    where: {
      source: PaymentSource.INTERNET_BANKING,
      OR: [{ xeroInvoiceId: { in: unique } }, { id: { in: [...new Set([...linked.values()].flat())] } }],
    },
    select: { id: true, xeroInvoiceId: true },
  });
  for (const invoiceId of unique) {
    const linkedIds = new Set(linked.get(invoiceId) ?? []);
    // "Exactly one" said as a first with no rest (#2800).
    const [only, ...more] = payments.filter((payment) => payment.xeroInvoiceId === invoiceId || linkedIds.has(payment.id));
    if (only && more.length === 0) byInvoiceId.set(invoiceId, only.id);
  }
  return byInvoiceId;
}

/**
 * The invoice whose allocations a payment's refunded total counts
 * (`decideLinkedRefundedTotalCents`): its own invoice id, whatever its source
 * (#4444), or, for a bank transfer while none is stamped, the invoice its only
 * active primary-invoice link names, when that invoice names this payment
 * alone (`bankTransferPaymentIdsOfInvoices`, the settle's rule) and no payment
 * is stamped with it. One invoice per
 * payment, so an older invoice it was once linked to is never added. Absent
 * when no single invoice names it.
 */
export async function decisionInvoiceIdsOf(
  payments: ReadonlyArray<{ id: string; source: PaymentSource; xeroInvoiceId: string | null }>,
  db: Db = prisma,
): Promise<Map<string, string>> {
  const decided = new Map<string, string>();
  const unstamped: string[] = [];
  for (const payment of payments) {
    if (payment.xeroInvoiceId) decided.set(payment.id, payment.xeroInvoiceId);
    else if (payment.source === PaymentSource.INTERNET_BANKING) unstamped.push(payment.id);
  }
  if (unstamped.length === 0) return decided;
  const links = await db.xeroObjectLink.findMany({
    where: { ...PRIMARY_INVOICE_LINK_WHERE, localId: { in: unstamped } },
    select: { localId: true, xeroObjectId: true },
  });
  const candidates = new Map<string, string>();
  for (const paymentId of unstamped) {
    const [only, ...more] = new Set(links.filter((link) => link.localId === paymentId).map((link) => link.xeroObjectId));
    if (only && more.length === 0) candidates.set(paymentId, only);
  }
  // The invoice must name this payment alone: by the settle's rule, and stamped on no other payment of any source,
  // so an invoice is never two payments' (`Payment.xeroInvoiceId` is unique for the stamped ones).
  const [owners, stamped] = await Promise.all([
    bankTransferPaymentIdsOfInvoices([...candidates.values()], db),
    candidates.size === 0
      ? []
      : db.payment.findMany({ where: { xeroInvoiceId: { in: [...new Set(candidates.values())] } }, select: { xeroInvoiceId: true } }),
  ]);
  const stampedInvoiceIds = new Set(stamped.map((payment) => payment.xeroInvoiceId));
  for (const [paymentId, invoiceId] of candidates) {
    if (owners.get(invoiceId) === paymentId && !stampedInvoiceIds.has(invoiceId)) decided.set(paymentId, invoiceId);
  }
  return decided;
}

/**
 * WHICH PAYMENT AN INVOICE NAMES (#5466, `INV-SSOT`): the payment stamped with
 * it (`Payment.xeroInvoiceId`, unique), else the one bank transfer the settle
 * matches it to (`bankTransferPaymentIdsOfInvoices`); an invoice naming none
 * is absent. In invoice order, so two readings compare equal.
 *
 * `decisionInvoiceOnly` keeps a bank transfer only where the invoice is the
 * one its refunded total reads allocations by (`decisionInvoiceIdsOf`), not an
 * older invoice it is still linked to: who would count a cent there. Without
 * it, an older invoice still names its transfer, and an invoice nothing else
 * names names the one payment of any source whose active primary-invoice link
 * names it (a card payment's older invoice): whose invoice it is. A stamped
 * payment's own invoice is its decision invoice either way.
 */
export async function paymentsOfInvoices(
  invoiceIds: readonly string[],
  db: Db,
  options: { decisionInvoiceOnly: boolean },
): Promise<Map<string, string>> {
  const unique = [...new Set(invoiceIds)].sort();
  if (unique.length === 0) return new Map();
  const stamped = await db.payment.findMany({ where: { xeroInvoiceId: { in: unique } }, select: { id: true, xeroInvoiceId: true }, orderBy: { id: "asc" } });
  const named = new Map(stamped.flatMap((payment) => (payment.xeroInvoiceId ? [[payment.xeroInvoiceId, payment.id] as const] : [])));
  const transfers = await bankTransferPaymentIdsOfInvoices(unique.filter((invoiceId) => !named.has(invoiceId)), db);
  const transferIds = [...new Set(transfers.values())].sort();
  const decided =
    !options.decisionInvoiceOnly || transferIds.length === 0
      ? undefined
      : await decisionInvoiceIdsOf(
          await db.payment.findMany({ where: { id: { in: transferIds } }, select: { id: true, source: true, xeroInvoiceId: true }, orderBy: { id: "asc" } }),
          db,
        );
  for (const [invoiceId, paymentId] of transfers) {
    if (!decided || decided.get(paymentId) === invoiceId) named.set(invoiceId, paymentId);
  }
  const unnamed = options.decisionInvoiceOnly ? [] : unique.filter((invoiceId) => !named.has(invoiceId));
  const linked = unnamed.length === 0 ? new Map<string, string[]>() : await linkedPaymentIdsByInvoiceId(unnamed, db);
  for (const invoiceId of unnamed) {
    const [only, ...more] = new Set(linked.get(invoiceId) ?? []);
    if (only && more.length === 0) named.set(invoiceId, only);
  }
  return new Map(unique.flatMap((invoiceId) => (named.has(invoiceId) ? [[invoiceId, named.get(invoiceId)!] as const] : [])));
}

const NOTE_ALLOCATION_LINK_SELECT = {
  localModel: true,
  localId: true,
  xeroObjectType: true,
  xeroObjectId: true,
  xeroObjectNumber: true,
  xeroObjectUrl: true,
  role: true,
  metadata: true,
} as const satisfies Prisma.XeroObjectLinkSelect;

export type StoredNoteAllocationLink = Prisma.XeroObjectLinkGetPayload<{ select: typeof NOTE_ALLOCATION_LINK_SELECT }>;

/** A note's allocation link as stored, and the payment its invoice names. */
export type NoteAllocationOfPayment = { link: StoredNoteAllocationLink; invoiceId: string; paymentId: string | null };

/**
 * #5289 A (owner decision D1): a credit note's still-active allocation links
 * (its own role and the role-less one), each with the invoice it records and
 * the one bank-transfer payment that invoice names
 * (`bankTransferPaymentIdsOfInvoices`), or null. In one fixed order, so a pass
 * that stops part-way has handled a known prefix, and read by `active: true`,
 * so a retry finds only what is left. The removal of a cancelled reading's
 * allocations reads it; #5251 reuses it.
 */
export async function bankTransferPaymentsOfNoteAllocations(
  creditNoteId: string,
  db: Db = prisma,
  /** #5678: an undone retirement also asks which invoices the note was allocated to before. */
  options: { includeInactive?: boolean } = {},
): Promise<NoteAllocationOfPayment[]> {
  const links = await db.xeroObjectLink.findMany({
    where: {
      xeroObjectType: "ALLOCATION",
      ...(options.includeInactive ? {} : { active: true }),
      role: { in: [NOTE_ALLOCATION_ROLE, ROLELESS_ALLOCATION_ROLE] },
      metadata: { path: ["creditNoteId"], equals: creditNoteId },
    },
    orderBy: [{ xeroObjectId: "asc" }, { localModel: "asc" }, { localId: "asc" }, { role: "asc" }],
    select: NOTE_ALLOCATION_LINK_SELECT,
  });
  const withInvoice = links.flatMap((link) => {
    const metadata = asRecord(link.metadata);
    const invoiceId = readString(metadata?.invoiceId);
    return invoiceId && readString(metadata?.creditNoteId) === creditNoteId ? [{ link, invoiceId }] : [];
  });
  const paymentIds = await bankTransferPaymentIdsOfInvoices(withInvoice.map((entry) => entry.invoiceId), db);
  return withInvoice.map((entry) => ({ ...entry, paymentId: paymentIds.get(entry.invoiceId) ?? null }));
}
