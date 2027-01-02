import "server-only";

/**
 * OLD MEMBERSHIP INVOICES, READ FROM XERO INTO A FILE (#4521, Ledger M9 part 4;
 * owner decision, 1 Jan 2027: "Yes, read from Xero"). The member-money trial run
 * copies old subscription bills and joining fees into the journal, and what was
 * paid on each is held only in Xero. This reads those invoices, with GET and
 * nothing else, and keeps them in a private file the trial run then reads.
 *
 * WHY A FILE, AND WHY ONLY THE LIVE SITE. The trial run is for a restored copy. A
 * copy holds the live site's Xero login, and a login renewed on the copy replaces
 * the live site's, which then stops working. So Xero is never asked from a copy:
 * the read is refused unless this installation is declared the club's live site,
 * and the trial run asks no provider at all.
 *
 * WHAT IT ASKS, AND HOW MUCH. The invoices named by old subscription bills, by
 * season rows with no bill in the app, by old joining fees, and by whatever may
 * cover a voided bill (`listOldInvoiceIds`, beside the trial). Forty to a request, so 2,400 invoices
 * are about 60 requests; one at a time only where Xero leaves one out of a batch or
 * its payments in the batch cannot be relied on (`invoicePaymentsForAbsence`, the
 * rule the deleted-payment check trusts a payload by). It waits 1.5 s between
 * requests and stops, keeping the file, when the day's deferrable share of Xero
 * calls is spent or Xero says to wait: run again and it carries on. A read that
 * failed is kept as "not read", and the trial lists its bill.
 *
 * WHAT ELSE THE FILE HOLDS. The month the club's financial year ends, which decides
 * the season an invoice covers and may itself only be known to Xero. And for each
 * invoice when it was read: one kept from a run long ago is read again
 * (`OLD_INVOICE_REREAD_AFTER_MS`), because it may have been paid since.
 */
import type { Invoice, XeroClient } from "xero-node";
import { z } from "zod";

import { resolveEnvironmentRole } from "@/lib/environment-role";
import { financialYearEndMonthWithoutProvider, refreshFinancialYearConfig } from "@/lib/financial-year-server";
import { callXeroApi } from "@/lib/xero-api-client";
import { xeroDailyBudgetAllowsDeferrableCall } from "@/lib/xero-api-usage";
import { getXeroErrorStatusCode } from "@/lib/xero-error-shape";
import { providerAmountToCents } from "@/lib/money-provider-amount";
import { isVoidedXeroInvoice } from "@/lib/subscription-xero-receipts";
import { isDeletedXeroPaymentStatus } from "@/lib/xero-payment-status";
import { DEFERRABLE_XERO_READ, deferrableXeroFailure, invoicePaymentsForAbsence } from "@/lib/xero-inbound/deleted-payment-links";
import { xeroCalendarDateText } from "@/lib/xero-provider-dates";

/** How many invoices one request names: well inside the length Xero allows a request line. */
export const OLD_INVOICE_BATCH = 40;
/** Between two requests, so a long read never crowds the minute's limit the live site shares. */
export const OLD_INVOICE_PAUSE_MS = 1_500;
/** An answer this old is asked for again by the next run: long enough for a read that Xero's daily limit spreads over two or three days. */
export const OLD_INVOICE_REREAD_AFTER_MS = 3 * 24 * 60 * 60 * 1_000;
const WORKFLOW = "readOldMembershipInvoices";

/** When Xero answered, or failed to, for this one invoice. */
const readAt = z.iso.datetime();
const entrySchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("read"), readAt, invoice: z.record(z.string(), z.unknown()) }),
  /** Xero answered that it holds none by that id. */
  z.object({ state: z.literal("not-found"), readAt }),
  z.object({ state: z.literal("not-read"), readAt, reason: z.string() }),
]);
const fileSchema = z.object({
  version: z.literal(1),
  /** The Xero organisation the invoices were read from. */
  tenantId: z.string().min(1),
  /** The month the club's financial year ends, as the live site resolved it. */
  yearEndMonth: z.number().int().min(1).max(12),
  invoices: z.record(z.string(), entrySchema),
});
export type OldInvoiceFile = z.infer<typeof fileSchema>;
type Entry = OldInvoiceFile["invoices"][string];

/**
 * The file as the trial run reads it. Anything that is not one is refused whole:
 * half a file is never used. The words are fixed: what a parser says of bad text
 * quotes it, and this text is members' invoices.
 */
export function parseOldInvoiceFile(text: string): OldInvoiceFile {
  let held: unknown;
  try {
    held = JSON.parse(text);
  } catch {
    held = undefined;
  }
  const parsed = fileSchema.safeParse(held);
  if (!parsed.success) throw new Error("This is not a file pnpm run member-money:read-old-invoices wrote, or only part of one. It may be damaged. Give another file, or read the invoices again into a new one.");
  return parsed.data;
}

/** The oldest and the newest answer in the file; null where it holds none. */
export function readTimesOf(file: OldInvoiceFile): { oldest: string; newest: string } | null {
  const times = Object.values(file.invoices).map((entry) => entry.readAt).sort();
  return times.length === 0 ? null : { oldest: times[0]!, newest: times.at(-1)! };
}

/** What the file says of one invoice. `not-asked`: the read never named it, so it was linked since; read again. */
export type OldInvoiceAnswer = { state: "read"; invoice: Invoice } | { state: "not-found" } | { state: "not-asked" } | { state: "not-read"; reason: string };
export const oldInvoiceOf = (file: OldInvoiceFile, invoiceId: string): OldInvoiceAnswer => {
  const entry = file.invoices[invoiceId];
  if (!entry) return { state: "not-asked" };
  return entry.state === "read" ? { state: "read", invoice: entry.invoice as Invoice } : entry;
};

/** Every invoice the file holds as read, for the rule that asks whether one covers a voided bill. One not read has no entry, so it is not known. */
export const readInvoicesOf = (file: OldInvoiceFile): Map<string, Invoice | undefined> =>
  new Map(Object.entries(file.invoices).flatMap(([id, entry]): [string, Invoice | undefined][] => (entry.state === "read" ? [[id, entry.invoice as Invoice]] : entry.state === "not-found" ? [[id, undefined]] : [])));

/** Why an invoice in the file cannot be posted from, in the list's own reasons. */
export type OldInvoiceRefusal = { reason: "AMOUNT_NOT_HELD" | "INVOICE_AMOUNT_DIFFERS" | "CREDITED_IN_XERO" | "PAYMENT_DAY_UNKNOWN"; detail: string };

/**
 * The invoice of one old bill or fee, where the file proves enough of it to post
 * from; else why not. Nothing is posted from an invoice that was not read, whose
 * payments cannot be relied on (`invoicePaymentsForAbsence`), that is in another
 * currency, that is for another amount than the app's own record, that has a payment
 * with no day, or that Xero shows credited by any other amount than this app
 * recorded. A voided or deleted invoice proves only that:
 * its amount is not compared.
 */
export function provenOldInvoice(file: OldInvoiceFile | null, invoiceId: string, expected: { cents: number; currency: string; recordedCreditCents: number }, money: (cents: number) => string): { invoice: Invoice } | OldInvoiceRefusal {
  const notHeld = (detail: string): OldInvoiceRefusal => ({ reason: "AMOUNT_NOT_HELD", detail: `paid in Xero, amount not held: ${detail}` });
  if (!file) return notHeld(`its invoice ${invoiceId} is in Xero and no --read-xero file was given`);
  const answer = oldInvoiceOf(file, invoiceId);
  if (answer.state === "not-asked") return notHeld(`its invoice ${invoiceId} is not in the --read-xero file, so it was linked after the file was made`);
  if (answer.state === "not-found") return notHeld(`Xero holds no invoice ${invoiceId}`);
  if (answer.state !== "read") return notHeld(`its invoice ${invoiceId} could not be read from Xero (${answer.reason})`);
  const { invoice } = answer;
  if (isVoidedXeroInvoice(invoice)) return { invoice };
  const trust = invoicePaymentsForAbsence(invoice);
  if (!trust.trusted) return notHeld(`the payments on its invoice ${invoiceId} cannot be relied on (${trust.reason})`);
  if (String(invoice.currencyCode ?? "") !== expected.currency) return notHeld(`its invoice ${invoiceId} is in ${String(invoice.currencyCode ?? "no currency")}, not ${expected.currency}`);
  const [totalCents, creditedCents] = [providerAmountToCents(invoice.total), providerAmountToCents(invoice.amountCredited ?? 0)];
  if (totalCents === null || creditedCents === null) return notHeld(`the amounts on its invoice ${invoiceId} cannot be read`);
  if (totalCents !== expected.cents) return { reason: "INVOICE_AMOUNT_DIFFERS", detail: `its invoice ${invoiceId} is for ${money(totalCents)} in Xero and ${money(expected.cents)} on record here` };
  if (creditedCents !== expected.recordedCreditCents) {
    return { reason: "CREDITED_IN_XERO", detail: `Xero shows ${money(creditedCents)} credited on its invoice ${invoiceId}, by a credit note, an overpayment or a prepayment, and this app recorded letting off ${money(expected.recordedCreditCents)}` };
  }
  const undated = (invoice.payments ?? []).find((payment) => !isDeletedXeroPaymentStatus(payment.status) && xeroCalendarDateText(payment.date) === null);
  if (undated) return { reason: "PAYMENT_DAY_UNKNOWN", detail: `a payment of ${money(providerAmountToCents(undated.amount) ?? 0)} on its invoice ${invoiceId} has no day in Xero` };
  return { invoice };
}

/**
 * An invoice as the file keeps it: every figure, line, payment and credit, with each
 * date as the calendar day Xero means by it, so reading the file back never depends
 * on the machine's timezone. Of the contact only its id is kept.
 */
function stored(invoice: Invoice): Record<string, unknown> {
  const day = <T extends { date?: unknown }>(row: T) => ({ ...row, date: xeroCalendarDateText(row.date) });
  const plain = JSON.parse(JSON.stringify({
    ...invoice, contact: invoice.contact?.contactID ? { contactID: invoice.contact.contactID } : undefined,
    date: xeroCalendarDateText(invoice.date), dueDate: xeroCalendarDateText(invoice.dueDate), fullyPaidOnDate: xeroCalendarDateText(invoice.fullyPaidOnDate),
    payments: invoice.payments?.map(day), creditNotes: invoice.creditNotes?.map(day), overpayments: invoice.overpayments?.map(day), prepayments: invoice.prepayments?.map(day),
  })) as Record<string, unknown>;
  return plain;
}

export interface OldInvoiceRead {
  file: OldInvoiceFile;
  /** `done`: every invoice has an answer. Otherwise why it stopped early; run again to carry on. */
  stopped: "done" | "days-share-spent" | "xero-said-wait";
  requests: number;
}

/** Whether an invoice says enough of its payments to be kept: a voided or deleted one has none to say. */
const isWhole = (invoice: Invoice) => isVoidedXeroInvoice(invoice) || invoicePaymentsForAbsence(invoice).trusted;

/** Whether an entry already answers for its invoice, lately and in full, so a later run leaves it alone. */
function isAnswered(entry: Entry | undefined, now: Date): boolean {
  if (!entry || entry.state === "not-read" || now.getTime() - Date.parse(entry.readAt) > OLD_INVOICE_REREAD_AFTER_MS) return false;
  return entry.state === "not-found" || isWhole(entry.invoice as Invoice);
}

/** Xero refusing the request itself, such as over one id it cannot read: each invoice is then asked for alone. */
const isRefusedRequest = (error: unknown) => [400, 404].includes(getXeroErrorStatusCode(error) ?? 0);

/**
 * Read `ids` from Xero into `earlier`'s file, or a new one. Refused unless this
 * installation is the club's live site, and that is asked first: opening a session
 * may renew the Xero login, which on a copy is the harm. It is opened again for each
 * batch, so a long read never outlives its login. `save` is called after every request that
 * was answered, so a run that is stopped keeps what it has. Nothing is written to
 * Xero or to this app's database, bar the usage count every Xero call keeps.
 */
export async function readOldInvoices(args: {
  ids: readonly string[];
  earlier: OldInvoiceFile | null;
  openSession: () => Promise<{ xero: XeroClient; tenantId: string }>;
  save: (file: OldInvoiceFile) => void;
  /** Before each request. */
  pause?: () => Promise<void>;
  now?: () => Date;
}): Promise<OldInvoiceRead> {
  const { role } = await resolveEnvironmentRole();
  if (role !== "PRODUCTION") {
    throw new Error("Old invoices are read from Xero on the club's live site only. On a copy, signing in to Xero replaces the live site's login. Run this on the live site, then carry the file to the copy.");
  }
  const first = await args.openSession();
  const { tenantId } = first;
  let { xero } = first;
  if (args.earlier && args.earlier.tenantId !== tenantId) throw new Error("The file given was read from another Xero organisation. Give a new file name to start again.");
  const now = args.now ?? (() => new Date());
  const pause = args.pause ?? (() => new Promise((resolve) => setTimeout(resolve, OLD_INVOICE_PAUSE_MS)));
  // The full answer may ask Xero and falls back to March where it cannot; the second says whether it was really known.
  await refreshFinancialYearConfig();
  const yearEndMonth = await financialYearEndMonthWithoutProvider();
  if (yearEndMonth === null) throw new Error("Xero did not say which month the club's financial year ends, so nothing was read. Run it again shortly.");
  const file: OldInvoiceFile = { version: 1, tenantId, yearEndMonth, invoices: { ...args.earlier?.invoices } };
  let requests = 0;
  const logged = (operation: "getInvoices" | "getInvoice", context: string) => ({ operation, resourceType: "INVOICE", workflow: WORKFLOW, context: `${WORKFLOW}(${context})`, ...DEFERRABLE_XERO_READ });
  /** One request: `stop` where the day's share is spent, or Xero says to wait. */
  const ask = async <T>(request: () => Promise<T>): Promise<{ answer: T } | { failed: unknown } | { stop: OldInvoiceRead["stopped"] }> => {
    if (!await xeroDailyBudgetAllowsDeferrableCall()) return { stop: "days-share-spent" };
    await pause();
    try {
      requests += 1;
      return { answer: await request() };
    } catch (error) {
      return deferrableXeroFailure(error) ? { stop: "xero-said-wait" } : { failed: error };
    }
  };
  const keep = (id: string, answer: { state: "read"; invoice: Record<string, unknown> } | { state: "not-found" } | { state: "not-read"; reason: string }) => {
    file.invoices[id] = { ...answer, readAt: now().toISOString() };
  };
  const why = (error: unknown) => (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").slice(0, 300);
  /** One invoice on its own: the whole of it, as Xero holds it now. */
  const one = async (id: string): Promise<OldInvoiceRead["stopped"] | null> => {
    const asked = await ask(() => callXeroApi(() => xero.accountingApi.getInvoice(tenantId, id), logged("getInvoice", id)));
    if ("stop" in asked) return asked.stop;
    if ("failed" in asked) keep(id, getXeroErrorStatusCode(asked.failed) === 404 ? { state: "not-found" } : { state: "not-read", reason: why(asked.failed) });
    else {
      const invoice = asked.answer.body.invoices?.[0];
      keep(id, invoice ? { state: "read", invoice: stored(invoice) } : { state: "not-found" });
    }
    return null;
  };
  const todo = [...new Set(args.ids)].sort().filter((id) => !isAnswered(file.invoices[id], now()));
  for (let start = 0; start < todo.length; start += OLD_INVOICE_BATCH) {
    const batch = todo.slice(start, start + OLD_INVOICE_BATCH);
    if (start > 0) {
      const session = await args.openSession();
      if (session.tenantId !== tenantId) throw new Error("The club was connected to another Xero organisation while this ran. Give a new file name to start again.");
      ({ xero } = session);
    }
    // Paged, so each invoice comes with its lines and payments; forty ids fit one page.
    const asked = await ask(() => callXeroApi(() => xero.accountingApi.getInvoices(tenantId, undefined, undefined, undefined, [...batch], undefined, undefined, undefined, 1), logged("getInvoices", `${batch.length} from ${batch[0]}`)));
    if ("stop" in asked) return { file, stopped: asked.stop, requests };
    const found = "failed" in asked ? [] : asked.answer.body.invoices ?? [];
    const alone: string[] = [];
    for (const id of batch) {
      const invoice = found.find((one) => one.invoiceID === id);
      if ("failed" in asked && isRefusedRequest(asked.failed)) alone.push(id);
      else if ("failed" in asked) keep(id, { state: "not-read", reason: why(asked.failed) });
      // Left out of the batch, as Xero leaves a voided or deleted one, or listed with payments that cannot be relied on.
      else if (!invoice || !isWhole(invoice)) alone.push(id);
      else keep(id, { state: "read", invoice: stored(invoice) });
    }
    args.save(file);
    for (const id of alone) {
      const stop = await one(id);
      if (stop) return { file, stopped: stop, requests };
      args.save(file);
    }
  }
  args.save(file);
  return { file, stopped: "done", requests };
}
