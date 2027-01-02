/**
 * The read of old membership invoices from Xero, and what its file proves of one
 * (#4521, Ledger M9 part 4a): where it may run, what it asks in what batches, what
 * it does at Xero's limits, and each reason an invoice is not posted from. Xero is
 * a stub here; the journey on PostgreSQL with the stateful fake is
 * `member-money-back-post-subscriptions.realdb.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Invoice, XeroClient } from "xero-node";

const role = vi.hoisted(() => ({ value: "PRODUCTION" }));
const budget = vi.hoisted(() => ({ left: Number.POSITIVE_INFINITY }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/environment-role", () => ({ resolveEnvironmentRole: async () => ({ role: role.value }) }));
const yearEnd = vi.hoisted(() => ({ month: 3 as number | null, resolved: 0 }));
vi.mock("@/lib/financial-year-server", () => ({ refreshFinancialYearConfig: async () => { yearEnd.resolved += 1; return 3; }, financialYearEndMonthWithoutProvider: async () => (yearEnd.resolved > 0 ? yearEnd.month : null) }));
vi.mock("@/lib/xero-api-usage", () => ({ xeroDailyBudgetAllowsDeferrableCall: async () => budget.left-- > 0 }));
vi.mock("@/lib/xero-api-client", async (importOriginal) => ({ ...(await importOriginal<object>()), callXeroApi: (call: () => Promise<unknown>) => call() }));

import { OLD_INVOICE_BATCH, oldInvoiceOf, parseOldInvoiceFile, provenOldInvoice, readInvoicesOf, readOldInvoices, readTimesOf, type OldInvoiceFile } from "@/lib/old-membership-invoice-read";
import { XeroDailyLimitError } from "@/lib/xero-api-client";
import { formatCentsPlain } from "@/lib/utils";

const money = (cents: number) => `$${formatCentsPlain(cents)}`;
type Paid = { id: string; amount: number; date?: unknown; status?: string };
/** An invoice as Xero lists it: `paid` is its payments, and its amount paid agrees with them unless `amountPaid` says otherwise. */
const invoice = (id: string, total: number, paid: Paid[] = [], over: Partial<Invoice> = {}): Invoice => ({
  invoiceID: id, invoiceNumber: `INV-${id}`, type: "ACCREC", status: "AUTHORISED", currencyCode: "NZD", total, amountDue: total - paid.reduce((sum, one) => sum + one.amount, 0),
  amountPaid: paid.filter((one) => one.status !== "DELETED").reduce((sum, one) => sum + one.amount, 0), amountCredited: 0, contact: { contactID: `contact-${id}`, name: "Sam Example" },
  payments: paid.map((one) => ({ paymentID: one.id, amount: one.amount, date: "date" in one ? one.date : "2025-06-20", status: one.status ?? "AUTHORISED" })), ...over,
} as unknown as Invoice);

/** A Xero that holds `held`, and answers a batch with those of them it lists (`listed`, all by default). */
function xeroHolding(held: Invoice[], listed: (one: Invoice) => boolean = () => true) {
  const getInvoices = vi.fn(async (_tenant: string, _since: unknown, _where: unknown, _order: unknown, ids: string[], ..._rest: unknown[]) => ({ body: { invoices: held.filter((one) => ids.includes(one.invoiceID!) && listed(one)) } }));
  const getInvoice = vi.fn(async (_tenant: string, id: string) => {
    const found = held.find((one) => one.invoiceID === id);
    if (!found) throw Object.assign(new Error("not found"), { response: { statusCode: 404 } });
    return { body: { invoices: [found] } };
  });
  const openSession = vi.fn(async () => ({ tenantId: "tenant-1", xero: { accountingApi: { getInvoices, getInvoice } } as unknown as XeroClient }));
  return { getInvoices, getInvoice, openSession };
}
const NOW = "2027-01-02T03:04:05.000Z";
const reading = (xero: ReturnType<typeof xeroHolding>, ids: string[], earlier: OldInvoiceFile | null = null, now = NOW) => {
  const saved: number[] = [];
  const pause = vi.fn(async () => undefined);
  return { saved, pause, done: readOldInvoices({ ids, earlier, openSession: xero.openSession, pause, save: (file) => { saved.push(Object.keys(file.invoices).length); }, now: () => new Date(now) }) };
};

beforeEach(() => {
  role.value = "PRODUCTION";
  budget.left = Number.POSITIVE_INFINITY;
  Object.assign(yearEnd, { month: 3, resolved: 0 });
});

describe("reading old invoices from Xero", () => {
  it.each(["NON_PRODUCTION", "UNKNOWN"])("is refused on an installation whose role is %s, before the Xero login is opened or anything is asked", async (value) => {
    role.value = value;
    const xero = xeroHolding([invoice("a", 115)]);
    await expect(reading(xero, ["a"]).done).rejects.toThrow(/live site only/);
    // Opening it can renew the login, which on a copy stops the live site's.
    expect(xero.openSession).not.toHaveBeenCalled();
    expect(xero.getInvoices).not.toHaveBeenCalled();
    expect(yearEnd.resolved).toBe(0);
  });

  it("keeps the month the club's financial year ends; where Xero does not say it, nothing is read and no month is guessed", async () => {
    yearEnd.month = 6;
    expect((await reading(xeroHolding([invoice("a", 115)]), ["a"]).done).file.yearEndMonth).toBe(6);
    yearEnd.month = null;
    const xero = xeroHolding([invoice("a", 115)]);
    await expect(reading(xero, ["a"]).done).rejects.toThrow(/which month the club's financial year ends/);
    expect(xero.getInvoices).not.toHaveBeenCalled();
  });

  it("opens the login again for each batch, and stops if the club was connected to another organisation meanwhile", async () => {
    const ids = Array.from({ length: 50 }, (_, index) => `id-${String(index).padStart(2, "0")}`);
    const xero = xeroHolding(ids.map((id) => invoice(id, 115)));
    await reading(xero, ids).done;
    expect(xero.openSession).toHaveBeenCalledTimes(2);
    const { xero: client } = await xero.openSession();
    xero.openSession.mockResolvedValueOnce({ tenantId: "tenant-1", xero: client }).mockResolvedValueOnce({ tenantId: "tenant-2", xero: client });
    await expect(reading(xero, ids).done).rejects.toThrow(/another Xero organisation while this ran/);
  });

  it("an answer more than three days old is asked for again, and so is one whose payments could not be relied on; a fresh one is not", async () => {
    const xero = xeroHolding(["fresh", "stale", "truncated"].map((id) => invoice(id, 115, [{ id: `p-${id}`, amount: 50 }])));
    const earlier: OldInvoiceFile = { version: 1, tenantId: "tenant-1", yearEndMonth: 3, invoices: {
      fresh: { state: "read", readAt: "2026-12-31T03:04:05.000Z", invoice: invoice("fresh", 115) as never },
      stale: { state: "read", readAt: "2026-12-29T03:04:05.000Z", invoice: invoice("stale", 115) as never },
      truncated: { state: "read", readAt: "2027-01-01T03:04:05.000Z", invoice: invoice("truncated", 115, [], { amountPaid: 50 }) as never },
    } };
    const read = await reading(xero, ["fresh", "stale", "truncated"], earlier).done;
    expect(xero.getInvoices.mock.calls.map((call) => call[4])).toEqual([["stale", "truncated"]]);
    expect(oldInvoiceOf(read.file, "stale")).toMatchObject({ invoice: { amountPaid: 50 } });
    expect(oldInvoiceOf(read.file, "fresh")).toMatchObject({ invoice: { amountPaid: 0 } });
    // And the file says how old its oldest answer is, not only its newest.
    expect(readTimesOf(read.file)).toEqual({ oldest: "2026-12-31T03:04:05.000Z", newest: NOW });
  });

  it("one id Xero refuses does not keep the rest of its batch unread: each is then asked for alone", async () => {
    const xero = xeroHolding([invoice("fine", 115)]);
    xero.getInvoices.mockRejectedValueOnce(Object.assign(new Error("bad id"), { response: { statusCode: 400 } }));
    const read = await reading(xero, ["broken", "fine"]).done;
    expect(read.file.invoices).toMatchObject({ broken: { state: "not-found" }, fine: { state: "read" } });
    xero.getInvoices.mockRejectedValueOnce(Object.assign(new Error("not signed in"), { response: { statusCode: 401 } }));
    expect((await reading(xero, ["fine"]).done).file.invoices).toMatchObject({ fine: { state: "not-read" } });
  });

  it("asks forty at a time, waits before each request and saves after each: 85 invoices are three requests", async () => {
    const ids = Array.from({ length: 85 }, (_, index) => `id-${String(index).padStart(3, "0")}`);
    const xero = xeroHolding(ids.map((id) => invoice(id, 115)));
    const { done, pause, saved } = reading(xero, ids);
    const read = await done;
    expect(read).toMatchObject({ stopped: "done", requests: 3 });
    expect(xero.getInvoices.mock.calls.map((call) => call[4].length)).toEqual([OLD_INVOICE_BATCH, OLD_INVOICE_BATCH, 5]);
    // Paged, so every invoice comes whole.
    expect(xero.getInvoices.mock.calls[0]![8]).toBe(1);
    expect(pause).toHaveBeenCalledTimes(3);
    expect(saved.slice(0, 3)).toEqual([40, 80, 85]);
    expect(xero.getInvoice).not.toHaveBeenCalled();
    expect(read.file).toMatchObject({ version: 1, tenantId: "tenant-1", yearEndMonth: 3, invoices: { "id-000": { readAt: NOW } } });
  });

  it("reads an invoice on its own where the batch leaves it out, or lists payments that cannot be relied on", async () => {
    const voided = invoice("voided", 115, [], { status: "VOIDED" as never });
    const truncated = invoice("truncated", 115, [{ id: "p-1", amount: 50 }], { amountPaid: 115 });
    const whole = invoice("truncated", 115, [{ id: "p-1", amount: 50 }, { id: "p-2", amount: 65 }]);
    const xero = xeroHolding([invoice("fine", 115), voided, truncated], (one) => one !== voided);
    xero.getInvoice.mockImplementation(async (_tenant, id) => ({ body: { invoices: [id === "truncated" ? whole : voided] } }));
    const read = await reading(xero, ["fine", "voided", "truncated", "gone"]).done;
    expect(xero.getInvoice.mock.calls.map((call) => call[1])).toEqual(["gone", "truncated", "voided"]);
    expect(read.requests).toBe(4);
    expect(oldInvoiceOf(read.file, "truncated")).toMatchObject({ state: "read", invoice: { amountPaid: 115, payments: [{ paymentID: "p-1" }, { paymentID: "p-2" }] } });
    expect(oldInvoiceOf(read.file, "voided")).toMatchObject({ state: "read", invoice: { status: "VOIDED" } });
    expect(oldInvoiceOf(read.file, "fine").state).toBe("read");
  });

  it("keeps an invoice Xero has none of as not found, and a read that failed as not read: neither stops the rest", async () => {
    const xero = xeroHolding([invoice("fine", 115)]);
    xero.getInvoice.mockImplementation(async (_tenant, id) => { throw Object.assign(new Error(id === "gone" ? "not found" : "Xero answered 400: bad id"), { response: { statusCode: id === "gone" ? 404 : 400 } }); });
    const read = await reading(xero, ["broken", "fine", "gone"]).done;
    expect(read.stopped).toBe("done");
    expect(read.file.invoices).toMatchObject({ broken: { state: "not-read", reason: "Xero answered 400: bad id" }, fine: { state: "read" }, gone: { state: "not-found" } });
    // The rule that asks whether an invoice covers a voided bill hears "none" for one, and nothing at all for the other.
    expect([...readInvoicesOf(read.file).keys()].sort()).toEqual(["fine", "gone"]);
  });

  it("stops when the day's share of calls is spent, keeping the file; the next run asks only for what is missing", async () => {
    const ids = Array.from({ length: 50 }, (_, index) => `id-${String(index).padStart(2, "0")}`);
    const xero = xeroHolding(ids.map((id) => invoice(id, 115)));
    budget.left = 1;
    const first = await reading(xero, ids).done;
    expect(first).toMatchObject({ stopped: "days-share-spent", requests: 1 });
    expect(Object.keys(first.file.invoices)).toHaveLength(40);
    budget.left = Number.POSITIVE_INFINITY;
    const second = await reading(xero, ids, first.file).done;
    expect(second).toMatchObject({ stopped: "done", requests: 1 });
    expect(xero.getInvoices.mock.calls.at(-1)![4]).toEqual(ids.slice(40));
    expect(Object.keys(second.file.invoices)).toHaveLength(50);
  });

  it.each([
    ["its daily limit is reached", () => new XeroDailyLimitError(3_600)],
    ["it answers 429", () => Object.assign(new Error("slow down"), { response: { statusCode: 429 } })],
    ["it answers 503", () => Object.assign(new Error("unavailable"), { response: { statusCode: 503 } })],
  ])("stops when Xero says to wait (%s), and marks nothing as failed", async (_name, failure) => {
    const xero = xeroHolding([invoice("a", 115)]);
    xero.getInvoices.mockRejectedValueOnce(failure());
    const read = await reading(xero, ["a"]).done;
    expect(read.stopped).toBe("xero-said-wait");
    expect(read.file.invoices).toEqual({});
  });

  it("refuses to carry on from a file read from another organisation", async () => {
    const xero = xeroHolding([invoice("a", 115)]);
    await expect(reading(xero, ["a"], { version: 1, tenantId: "tenant-2", yearEndMonth: 3, invoices: {} }).done).rejects.toThrow(/another Xero organisation/);
  });

  it("keeps each date as the calendar day Xero means, and of the contact only its id", async () => {
    const xero = xeroHolding([invoice("a", 115, [{ id: "p-1", amount: 115, date: new Date("2025-06-19T12:00:00.000Z") }], { date: "2025-06-01T00:00:00" })]);
    const read = await reading(xero, ["a"]).done;
    expect(read.file.invoices.a).toMatchObject({ state: "read", invoice: { date: "2025-06-01", contact: { contactID: "contact-a" }, payments: [{ date: expect.stringMatching(/^2025-06-(19|20)$/) }] } });
    expect(JSON.stringify(read.file)).not.toContain("Sam Example");
    // What is written is what is read back.
    expect(parseOldInvoiceFile(JSON.stringify(read.file))).toEqual(read.file);
  });

  it("refuses a file that is not one it wrote", () => {
    expect(() => parseOldInvoiceFile(JSON.stringify({ version: 2, tenantId: "t", yearEndMonth: 3, invoices: {} }))).toThrow(/not a file/);
    expect(() => parseOldInvoiceFile(JSON.stringify({ version: 1, tenantId: "t", yearEndMonth: 3, invoices: { a: { state: "read", readAt: NOW } } }))).toThrow(/not a file/);
  });
});

describe("what the file proves of one invoice", () => {
  const file = (entry: OldInvoiceFile["invoices"][string]): OldInvoiceFile => ({ version: 1, tenantId: "tenant-1", yearEndMonth: 3, invoices: { a: entry } });
  const held = (one: Invoice) => file({ state: "read", readAt: NOW, invoice: JSON.parse(JSON.stringify(one)) as Record<string, unknown> });
  const expected = { cents: 11_500, currency: "NZD", recordedCreditCents: 0 };
  const proven = (invoices: OldInvoiceFile | null, over: Partial<typeof expected> = {}) => provenOldInvoice(invoices, "a", { ...expected, ...over }, money);

  it("proves a paid, a part paid and an unpaid invoice for the bill's own amount", () => {
    for (const paid of [[], [{ id: "p-1", amount: 50 }], [{ id: "p-1", amount: 50 }, { id: "p-2", amount: 65 }]]) expect(proven(held(invoice("a", 115, paid)))).toHaveProperty("invoice");
  });

  it.each([
    ["no file was given", null, "no --read-xero file was given"],
    ["the file does not name it", { version: 1, tenantId: "tenant-1", yearEndMonth: 3, invoices: {} } as OldInvoiceFile, "linked after the file was made"],
    ["Xero holds none", file({ state: "not-found", readAt: NOW }), "Xero holds no invoice a"],
    ["the read failed", file({ state: "not-read", readAt: NOW, reason: "Xero answered 500" }), "could not be read from Xero (Xero answered 500)"],
    ["its payments do not add up to the amount paid", held(invoice("a", 115, [{ id: "p-1", amount: 50 }], { amountPaid: 115 })), "cannot be relied on"],
    ["it is in another currency", held(invoice("a", 115, [], { currencyCode: "AUD" as never })), "is in AUD, not NZD"],
    ["its total cannot be read", held(invoice("a", 115, [], { total: undefined })), "cannot be read"],
  ])("paid in Xero, amount not held, when %s", (_name, invoices, words) => {
    const answer = proven(invoices);
    expect(answer).toMatchObject({ reason: "AMOUNT_NOT_HELD" });
    expect((answer as { detail: string }).detail).toContain("paid in Xero, amount not held");
    expect((answer as { detail: string }).detail).toContain(words);
  });

  it("lists an invoice for another amount with both, and never posts the invoice's", () => {
    expect(proven(held(invoice("a", 90)))).toEqual({ reason: "INVOICE_AMOUNT_DIFFERS", detail: "its invoice a is for $90.00 in Xero and $115.00 on record here" });
  });

  it("lists a credit Xero shows that this app did not record, or recorded at another amount; one it recorded passes", () => {
    const credited = held(invoice("a", 115, [], { amountCredited: 42 }));
    expect(proven(credited)).toMatchObject({ reason: "CREDITED_IN_XERO", detail: expect.stringContaining("$42.00 credited") });
    expect(proven(credited, { recordedCreditCents: 4_000 })).toMatchObject({ reason: "CREDITED_IN_XERO" });
    expect(proven(credited, { recordedCreditCents: 4_200 })).toHaveProperty("invoice");
    expect(proven(held(invoice("a", 115)), { recordedCreditCents: 4_200 })).toMatchObject({ reason: "CREDITED_IN_XERO" });
  });

  it("lists a payment with no day, and never one Xero has deleted", () => {
    expect(proven(held(invoice("a", 115, [{ id: "p-1", amount: 50, date: undefined }])))).toEqual({ reason: "PAYMENT_DAY_UNKNOWN", detail: "a payment of $50.00 on its invoice a has no day in Xero" });
    expect(proven(held(invoice("a", 115, [{ id: "p-1", amount: 50, date: undefined, status: "DELETED" }])))).toHaveProperty("invoice");
  });

  it("a voided or deleted invoice proves only that: its amount and credits are not compared", () => {
    for (const status of ["VOIDED", "DELETED"]) expect(proven(held(invoice("a", 0, [], { status: status as never, amountCredited: 10, currencyCode: undefined })))).toHaveProperty("invoice");
  });
});
