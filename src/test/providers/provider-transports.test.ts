import { afterEach, describe, expect, it, vi } from "vitest";
import { CreditNote, Invoice, LineAmountTypes, type LineItem } from "xero-node";
import Stripe from "stripe";
import { xeroTransport } from "./xero-transport";
import { stripeTransport } from "./stripe-transport";
import { XeroFake } from "./xero-fake";
import { getXeroErrorStatusCode } from "@/lib/xero-error-shape";
import { isCreditNoteOverAllocationText } from "@/lib/xero-credit-note-spent-outside-app";
import { StripeFake } from "./stripe-fake";
import { setXeroClientForTests, resetXeroClientForTests } from "@/lib/xero-test-client-override";
import { getAuthenticatedXeroClient, resetXeroRateLimitStateForTests, withXeroRetry, XeroDailyLimitError, getXeroErrorSearchText } from "@/lib/xero-api-client";
import { isXeroConnected } from "@/lib/xero-token-store";
import { getEffectiveXeroLockDate, getXeroLockDates, resetXeroLockDatesCacheForTests } from "@/lib/xero-organisation";
import { formatDateOnly } from "@/lib/date-only";
import { getStripe, getPaymentIntent, processRefund } from "@/lib/stripe";
import { setStripeClientForTests, resetStripeClientForTests } from "@/lib/stripe-test-client-override";
import { assertCaptureNotDisputed } from "@/lib/stripe-dispute-hold";
import { listBalanceTransactionsSince, listPayoutBalanceTransactions, listPayoutsSince, retrievePayout } from "@/lib/stripe-balance-read";

// #4911 (`INV-PAY-154`): `processRefund` first asks the dispute hold, a
// database read. This file has no database, so that read answers "no holding
// dispute" here and is asserted to be asked; the guard itself is pinned in
// `stripe.test.ts` and `stripe-dispute-hold.test.ts`.
vi.mock("@/lib/stripe-dispute-hold", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/stripe-dispute-hold")),
  assertCaptureNotDisputed: vi.fn(async () => undefined),
}));

// #4997: the organisation read goes through `callXeroApi`, whose usage row needs a database this file has not got.
vi.mock("@/lib/xero-api-usage", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-api-usage")),
  recordXeroApiUsage: async () => undefined,
}));

const invoice = (contactID: string): Invoice => ({ type: Invoice.TypeEnum.ACCREC, status: Invoice.StatusEnum.AUTHORISED, contact: { contactID }, lineAmountTypes: LineAmountTypes.Inclusive, lineItems: [{ description: "Stay", quantity: 2, unitAmount: 40 }] });
afterEach(() => { resetXeroClientForTests(); resetXeroRateLimitStateForTests(); resetStripeClientForTests(); vi.unstubAllEnvs(); });

describe("provider transport mapping", () => {
  it("sends SDK invoices and receipts through native Xero JSON, retaining cents and replay identity", async () => {
    const fake = new XeroFake();
    const session = xeroTransport(fake);
    setXeroClientForTests(session);
    const { xero, tenantId } = await getAuthenticatedXeroClient();
    const c = fake.createContact("member", "member-a");
    const created = await xero.accountingApi.createInvoices(tenantId, { invoices: [invoice(c.contactID)] }, undefined, undefined, "invoice-key");
    const id = created.body.invoices![0].invoiceID!;
    expect(created.body.invoices![0]).toMatchObject({ total: 80, amountDue: 80, contact: { contactID: c.contactID }, lineItems: [{ quantity: 2, unitAmount: 40 }] });
    await xero.accountingApi.createPayment(tenantId, { invoice: { invoiceID: id }, amount: 50 }, "receipt-key");
    await xero.accountingApi.createPayment(tenantId, { invoice: { invoiceID: id }, amount: 50 }, "receipt-key");
    expect((await xero.accountingApi.getInvoice(tenantId, id)).body.invoices![0]).toMatchObject({ amountDue: 30, amountPaid: 50, payments: [{ amount: 50 }] });
    expect(fake.snapshot().payments).toHaveLength(1);
    // A replay returns the original document: a rebuilt reference is not echoed.
    await xero.accountingApi.createInvoices(tenantId, { invoices: [{ ...invoice(c.contactID), reference: "rebuilt" }] }, undefined, undefined, "invoice-key");
    expect(fake.snapshot().invoices).toHaveLength(1);
    expect((await xero.accountingApi.getInvoice(tenantId, id)).body.invoices![0].reference).toBeUndefined();
    const contact = await xero.accountingApi.createContacts(tenantId, { contacts: [{ name: "member-b", emailAddress: "first@example.invalid" }] }, undefined, "contact-key");
    await xero.accountingApi.createContacts(tenantId, { contacts: [{ name: "member-b", emailAddress: "retry@example.invalid" }] }, undefined, "contact-key");
    expect((await xero.accountingApi.getContact(tenantId, contact.body.contacts![0].contactID!)).body.contacts![0].emailAddress).toBe("first@example.invalid");
  });

  it("totals documents line by line and refuses what would move Xero's total", async () => {
    const fake = new XeroFake(); const { xero, tenantId } = xeroTransport(fake); const api = xero.accountingApi;
    const c = fake.createContact("contact", "member-a");
    const create = (patch: Partial<Invoice>, lines: LineItem[] = [{ quantity: 3, unitAmount: 33.33 }]) =>
      api.createInvoices(tenantId, { invoices: [{ ...invoice(c.contactID), lineItems: lines, ...patch }] });
    expect((await create({})).body.invoices![0].total).toBe(99.99);
    expect((await create({ lineAmountTypes: LineAmountTypes.NoTax }, [{ quantity: 1, unitAmount: 10, lineAmount: 10 }])).body.invoices![0].total).toBe(10);
    await expect(create({ lineAmountTypes: LineAmountTypes.Exclusive })).rejects.toThrow("Inclusive and NoTax documents only");
    await expect(create({ lineAmountTypes: undefined })).rejects.toThrow("Inclusive and NoTax documents only");
    await expect(create({}, [{ quantity: 1, unitAmount: 40, discountRate: 10 }])).rejects.toThrow("line discounts");
    await expect(create({}, [{ quantity: 1, unitAmount: 40, discountAmount: 5 }])).rejects.toThrow("line discounts");
    await expect(create({}, [{ quantity: 1, lineAmount: 40 }])).rejects.toThrow("quantity and unit amount only");
    expect(getXeroErrorStatusCode(await create({}, [{ quantity: 1, unitAmount: 40, lineAmount: 45 }]).then(() => null, (e: unknown) => e))).toBe(400);
    await expect(api.createCreditNotes(tenantId, { creditNotes: [{ contact: { contactID: c.contactID }, lineAmountTypes: LineAmountTypes.Exclusive, lineItems: [{ quantity: 1, unitAmount: 80 }] }] })).rejects.toThrow("Inclusive and NoTax documents only");
    expect(fake.snapshot().invoices).toHaveLength(2);
  });

  it("keeps a sent line tax, works one out when none is sent, and ignores sent tax when told to recalculate (#5208)", async () => {
    const session = xeroTransport(new XeroFake()); const { xero, tenantId } = session; const api = xero.accountingApi;
    const c = (await api.createContacts(tenantId, { contacts: [{ name: "member-a" }] })).body.contacts![0].contactID!;
    const lines: LineItem[] = [
      { description: "a", quantity: 1, unitAmount: 80, taxType: "OUTPUT2", taxAmount: 10.44 },
      { description: "b", quantity: 1, unitAmount: 80, taxType: "OUTPUT2" },
      { description: "c", quantity: 1, unitAmount: -20, taxType: "OUTPUT2" },
      { description: "d", quantity: 1, unitAmount: 40 },
    ];
    const tax = (body: { invoices?: Invoice[] }) => body.invoices![0].lineItems!.map((line) => line.taxAmount);
    const created = await api.createInvoices(tenantId, { invoices: [{ ...invoice(c), lineItems: lines }] }, undefined, undefined, "k1");
    // 8000c at 15% is 1043.48c; a promo's -2000c is -260.87c; an untyped line is not the fake's to tax.
    expect(tax(created.body)).toEqual([10.44, 10.43, -2.61, undefined]);
    const id = created.body.invoices![0].invoiceID!;
    expect(tax((await api.getInvoice(tenantId, id)).body)).toEqual([10.44, 10.43, -2.61, undefined]);

    session.recalculateTaxNext();
    const recalculated = await api.createInvoices(tenantId, { invoices: [{ ...invoice(c), lineItems: lines }] }, undefined, undefined, "k2");
    expect(tax(recalculated.body)).toEqual([10.43, 10.43, -2.61, undefined]);
    // The switch is spent on one request.
    expect(tax((await api.createInvoices(tenantId, { invoices: [{ ...invoice(c), lineItems: lines }] }, undefined, undefined, "k3")).body)[0]).toBe(10.44);

    // An update keeps the tax sent on its lines unless told to recalculate, and never its total.
    const update = (taxAmount: number) => api.updateInvoice(tenantId, id, { invoices: [{ ...invoice(c), lineItems: [{ ...lines[0]!, taxAmount }, ...lines.slice(1)] }] });
    expect(tax((await update(10.45)).body)[0]).toBe(10.45);
    session.recalculateTaxNext();
    expect(tax((await update(10.45)).body)[0]).toBe(10.43);
    await expect(api.updateInvoice(tenantId, id, { invoices: [invoice(c)] })).rejects.toThrow("keep the total");
    await expect(api.createInvoices(tenantId, { invoices: [{ ...invoice(c), lineItems: [{ quantity: 1, unitAmount: 1, taxType: "OUTPUT9" }] }] }))
      .rejects.toSatisfy((error: unknown) => getXeroErrorStatusCode(error) === 400);
  });

  it("keeps a credit note's sent line tax and recalculates it when told to, as an invoice's (#5473)", async () => {
    const session = xeroTransport(new XeroFake()); const { xero, tenantId } = session; const api = xero.accountingApi;
    const c = (await api.createContacts(tenantId, { contacts: [{ name: "member-a" }] })).body.contacts![0].contactID!;
    const note = (taxAmount: number | undefined, key: string) => api.createCreditNotes(tenantId, { creditNotes: [{
      type: CreditNote.TypeEnum.ACCRECCREDIT, contact: { contactID: c }, lineAmountTypes: LineAmountTypes.Inclusive,
      lineItems: [{ description: "a", quantity: 1, unitAmount: 90, taxType: "OUTPUT2", taxAmount }],
    }] }, undefined, undefined, key);
    const tax = async (reply: ReturnType<typeof note>) => (await reply).body.creditNotes![0].lineItems!.map((line) => line.taxAmount);
    // 9000c at 15% is 1173.91c: the line's own GST, rounded half up, is 11.74; the journal's may be 11.73.
    expect(await tax(note(11.73, "n1"))).toEqual([11.73]);
    expect(await tax(note(undefined, "n2"))).toEqual([11.74]);
    session.recalculateTaxNext();
    expect(await tax(note(11.73, "n3"))).toEqual([11.74]);
    // A replay returns the first request's note, with its tax.
    expect(await tax(note(11.70, "n1"))).toEqual([11.73]);
    // A note whose reply is lost is still made; its replay is the note the lost request made.
    session.failAfterApply("createCreditNotes", { statusCode: 400, body: { Message: "reply lost" } });
    await expect(note(undefined, "n4")).rejects.toBeDefined();
    expect(await tax(note(11.73, "n4"))).toEqual([11.74]);
    // A held reply: the note is made at once, a second request under its key is answered with it, and the first waits.
    const release = session.holdReplyAfterApply("createCreditNotes");
    const held = tax(note(undefined, "n5"));
    expect(await tax(note(11.73, "n5"))).toEqual([11.74]);
    expect(await Promise.race([held, Promise.resolve("in flight")])).toBe("in flight");
    release();
    expect(await held).toEqual([11.74]);
  });

  it("maps credit notes and allocations and preserves Xero validation failures", async () => {
    const fake = new XeroFake(); const { xero, tenantId } = xeroTransport(fake); const api = xero.accountingApi;
    const c = fake.createContact("contact", "member-a"); const i = fake.createInvoice("invoice", c.contactID, 8000);
    const note = await api.createCreditNotes(tenantId, { creditNotes: [{ contact: { contactID: c.contactID }, reference: "refund-ref", lineAmountTypes: LineAmountTypes.Inclusive, lineItems: [{ quantity: 1, unitAmount: 80 }] }] });
    const n = note.body.creditNotes![0].creditNoteID!;
    // The request's own fields come back, as Xero echoes them; the fake's money wins.
    expect(note.body.creditNotes![0]).toMatchObject({ reference: "refund-ref", lineItems: [{ quantity: 1, unitAmount: 80 }], total: 80, remainingCredit: 80 });
    await api.createCreditNoteAllocation(tenantId, n, { allocations: [{ invoice: { invoiceID: i.invoiceID }, amount: 80, date: "2026-07-01" }] }, undefined, "allocation-key");
    await api.createCreditNoteAllocation(tenantId, n, { allocations: [{ invoice: { invoiceID: i.invoiceID }, amount: 80, date: "2026-07-01" }] }, undefined, "allocation-key");
    expect(fake.snapshot().allocations).toEqual([expect.objectContaining({ amountCents: 8000 })]);
    expect((await api.getCreditNote(tenantId, n)).body.creditNotes![0]).toMatchObject({ remainingCredit: 0, allocations: [{ amount: 80, invoice: { invoiceID: i.invoiceID } }] });
    expect((await api.getInvoice(tenantId, i.invoiceID)).body.invoices![0]).toMatchObject({ amountCredited: 80, amountDue: 0, status: "PAID" });
    // A refusal leaves as xero-node's JSON-string 400, which the app's own readers parse.
    const refuse = (invoiceID: string) => api.createCreditNoteAllocation(tenantId, n, { allocations: [{ invoice: { invoiceID }, amount: 1, date: "2026-07-01" }] }).then(() => null, (e: unknown) => e);
    const paidOff = await refuse(i.invoiceID);
    expect(typeof paidOff).toBe("string");
    expect(getXeroErrorStatusCode(paidOff)).toBe(400);
    expect(getXeroErrorSearchText(paidOff)).toContain("already been paid off");
    // More than a note has left, against an open invoice: the wording the app reads as spent outside it.
    const small = fake.createCreditNote("note-2", c.contactID, 5000).creditNoteID;
    const overAllocated: unknown = await api.createCreditNoteAllocation(tenantId, small, { allocations: [{ invoice: { invoiceID: fake.createInvoice("invoice-2", c.contactID, 8000).invoiceID }, amount: 60, date: "2026-07-01" }] }).then(() => null, (e: unknown) => e);
    expect(isCreditNoteOverAllocationText(getXeroErrorSearchText(overAllocated))).toBe(true);
    // A fake bug, not a Xero refusal, still escapes as itself.
    await expect(api.createCreditNoteAllocation(tenantId, n, { allocations: [] })).rejects.toThrow("one document per request");
  });

  it("maps contacts without dropping their containment email", async () => {
    const { xero, tenantId } = xeroTransport(new XeroFake());
    const c = await xero.accountingApi.createContacts(tenantId, { contacts: [{ name: "member-a", emailAddress: "fixture@example.invalid" }] });
    const id = c.body.contacts![0].contactID!;
    expect((await xero.accountingApi.getContact(tenantId, id)).body.contacts![0]).toMatchObject({ contactID: id, emailAddress: "fixture@example.invalid", name: "member-a" });
    const byEmail = await xero.accountingApi.getContacts(tenantId, undefined, 'EmailAddress="FIXTURE@example.invalid"');
    expect(byEmail.body.contacts!.map(c => c.contactID)).toEqual([id]);
    expect((await xero.accountingApi.getContacts(tenantId, undefined, 'EmailAddress="other@example.invalid"')).body.contacts).toEqual([]);
    expect((await xero.accountingApi.getContacts(tenantId, undefined, undefined, undefined, [id])).body.contacts).toHaveLength(1);
    await expect(xero.accountingApi.getContacts(tenantId, undefined, 'Name="member-a"')).rejects.toThrow("does not model");
  });

  it("maps contact groups: a contact's groups on its own read, adds, removes and Xero's 404s (#5476)", async () => {
    const fake = new XeroFake(); const { xero, tenantId } = xeroTransport(fake);
    const c = fake.createContact("contact", "member-a");
    const couple = fake.createContactGroup("Couple");
    const gone = fake.createContactGroup("Old");
    fake.deleteContactGroup(gone.contactGroupID);
    await xero.accountingApi.createContactGroupContacts(tenantId, couple.contactGroupID, { contacts: [{ contactID: c.contactID }] }, "add-key");
    expect((await xero.accountingApi.getContact(tenantId, c.contactID)).body.contacts![0].contactGroups).toMatchObject([{ contactGroupID: couple.contactGroupID, name: "Couple", status: "ACTIVE" }]);
    // Only a single-contact read carries groups, as Xero's list does not.
    expect((await xero.accountingApi.getContacts(tenantId)).body.contacts![0].contactGroups).toBeUndefined();
    const listed = (await xero.accountingApi.getContactGroups(tenantId)).body.contactGroups!;
    expect(listed.map(g => [g.name, g.status])).toEqual([["Couple", "ACTIVE"], ["Old", "DELETED"]]);
    expect((await xero.accountingApi.getContactGroup(tenantId, couple.contactGroupID)).body.contactGroups![0].contacts).toMatchObject([{ contactID: c.contactID, name: "member-a" }]);
    const added = xero.accountingApi.createContactGroupContacts(tenantId, gone.contactGroupID, { contacts: [{ contactID: c.contactID }] }, "late-key");
    await expect(added.catch(getXeroErrorStatusCode)).resolves.toBe(404);
    await xero.accountingApi.deleteContactGroupContact(tenantId, couple.contactGroupID, c.contactID);
    await expect(xero.accountingApi.deleteContactGroupContact(tenantId, couple.contactGroupID, c.contactID).catch(getXeroErrorStatusCode)).resolves.toBe(404);
    expect((await xero.accountingApi.getContact(tenantId, c.contactID)).body.contacts![0].contactGroups).toEqual([]);
  });

  it("pages lists as Xero does, so the app's paging loops end", async () => {
    const fake = new XeroFake(); const { xero, tenantId } = xeroTransport(fake);
    const c = fake.createContact("contact", "member-a");
    for (const n of [1, 2, 3]) fake.createInvoice(`invoice-${n}`, c.contactID, 1000);
    const ids = async (page?: number) => (await xero.accountingApi.getInvoices(tenantId, undefined, undefined, undefined, undefined, undefined, undefined, undefined, page, false, false, undefined, false, 2)).body.invoices!.map(i => i.invoiceID);
    expect(await ids()).toHaveLength(3);
    expect([...await ids(1), ...await ids(2)]).toEqual(await ids());
    expect(await ids(3)).toEqual([]);
    const contactPage = (page: number) => xero.accountingApi.getContacts(tenantId, undefined, undefined, undefined, undefined, page, false, false, undefined, 20);
    expect((await contactPage(1)).body.contacts).toHaveLength(1);
    expect((await contactPage(2)).body.contacts).toEqual([]);
  });

  it("raises injected HTTP failures in xero-node's shape, so the real retry wrapper classifies them", async () => {
    const session = xeroTransport(new XeroFake());
    session.failNext({ statusCode: 429, headers: { "retry-after": "60", "x-rate-limit-problem": "day" } });
    await expect(withXeroRetry(() => session.xero.accountingApi.getContacts(session.tenantId))).rejects.toBeInstanceOf(XeroDailyLimitError);
    // The daily-limit latch is the app's own, so the next session request is refused before any call.
    setXeroClientForTests(session);
    await expect(getAuthenticatedXeroClient()).rejects.toBeInstanceOf(XeroDailyLimitError);
  });

  it("maps captures, refund SDK errors and async refund lists through the production client", async () => {
    const fake = new StripeFake(); const transport = stripeTransport(fake); setStripeClientForTests(transport.client);
    const stripe = await getStripe();
    const i = await stripe.paymentIntents.create({ amount: 8000, currency: "nzd", capture_method: "manual", metadata: { memberId: "member-a" } }, { idempotencyKey: "intent-key" });
    await stripe.paymentIntents.capture(i.id, { amount_to_capture: 5000 }, { idempotencyKey: "capture-key" });
    expect(await stripe.paymentIntents.retrieve(i.id)).toMatchObject({ amount_received: 5000, metadata: { memberId: "member-a" } });
    // The capture date the app reads: the expanded charge's time, from the frozen clock.
    const frozen = Math.floor(Date.now() / 1000);
    expect(await getPaymentIntent(i.id, { timeoutMs: 1_000, expand: ["latest_charge"] })).toMatchObject({ created: frozen, latest_charge: { id: `charge-${i.id}`, created: frozen, amount_captured: 5000 } });
    await expect(stripe.paymentIntents.retrieve(i.id, { expand: ["customer"] })).rejects.toThrow("does not model expand customer");
    const r = await processRefund({ paymentIntentId: i.id, amountCents: 2000, idempotencyKey: "refund-key" });
    expect(assertCaptureNotDisputed).toHaveBeenCalledWith(i.id);
    expect(await processRefund({ paymentIntentId: i.id, amountCents: 2000, idempotencyKey: "refund-key" })).toEqual(r);
    await expect(processRefund({ paymentIntentId: i.id, amountCents: 2000, reason: "duplicate", idempotencyKey: "refund-key" })).rejects.toBeInstanceOf(Stripe.errors.StripeIdempotencyError);
    const listed = []; for await (const item of stripe.refunds.list({ payment_intent: i.id })) listed.push(item);
    expect(listed).toHaveLength(1);
    await expect(processRefund({ paymentIntentId: i.id, amountCents: 4000 })).rejects.toBeInstanceOf(Stripe.errors.StripeInvalidRequestError);
    // Without an amount Stripe refunds what is left, and then refuses.
    expect(await stripe.refunds.create({ payment_intent: i.id })).toMatchObject({ amount: 3000 });
    await expect(stripe.refunds.create({ payment_intent: i.id })).rejects.toMatchObject({ code: "charge_already_refunded" });
    fake.failRefund(r.id);
    expect(transport.events().map(e => e.type)).toContain("refund.failed");
    expect(transport.events().find(e => e.type === "charge.refunded")!.data.object).toMatchObject({ amount_refunded: 2000 });
  });

  it("reads balance transactions and payouts read-only, page by page, from a created bound in Unix seconds (#5069)", async () => {
    const fake = new StripeFake(); const transport = stripeTransport(fake); setStripeClientForTests(transport.client);
    const stripe = await getStripe();
    const list = vi.spyOn(stripe.balanceTransactions, "list");
    const start = new Date(Date.now() + 1_500);
    const i = fake.createIntent("intent", "member-a", 8000);
    fake.capture("capture", i.id, 8000);
    fake.advance(2);
    // Every transaction from here on is at or after the bound; the capture above, a second earlier, is not.
    for (let n = 0; n < 150; n += 1) fake.stripeFee(1);
    const r = fake.refund("refund", i.id, 3000);
    const read = await listBalanceTransactionsSince(start);
    expect(read).toHaveLength(151);
    // Newest first, two pages of at most 100, the second after the first's last id, each bounded with no retries.
    expect(list).toHaveBeenCalledTimes(2);
    expect(list.mock.calls[0]).toEqual([{ created: { gte: Math.floor(start.getTime() / 1000) }, limit: 100, expand: ["data.source"] }, { timeout: 20_000, maxNetworkRetries: 0 }]);
    expect(list.mock.calls[1]![0]).toMatchObject({ starting_after: read[99]!.id });
    expect(read[0]).toMatchObject({ type: "refund", amount: -3000, source: { id: r.id, object: "refund", payment_intent: i.id } });
    expect(new Set(read.map((txn) => txn.id)).size).toBe(151);
    // The expanded charge names its intent.
    const all = await listBalanceTransactionsSince(new Date(0));
    expect(all.at(-1)).toMatchObject({ type: "charge", amount: 8000, fee: 283, net: 7717, source: { object: "charge", payment_intent: i.id } });
    expect(() => stripe.balanceTransactions.list({ expand: ["data.source.customer"] })).toThrow("does not model expand");
  });

  it("lists an automatic payout's transactions, and reports a manual payout's as not listable, never empty (#5069)", async () => {
    const fake = new StripeFake(); setStripeClientForTests(stripeTransport(fake).client);
    const i = fake.createIntent("intent", "member-a", 5000);
    fake.capture("capture", i.id, 5000);
    const automatic = fake.payout("automatic", { automatic: true });
    const manual = fake.payout("manual", { automatic: false, amount: 1000 });
    const carried = await listPayoutBalanceTransactions(automatic.id);
    expect(carried.listable && carried.transactions.map((txn) => txn.type)).toEqual(["payout", "charge"]);
    expect(await listPayoutBalanceTransactions(manual.id)).toEqual({ listable: false, reason: expect.stringMatching(/not manual/) });
    expect((await listPayoutsSince(new Date(0))).map((payout) => payout.id)).toEqual([manual.id, automatic.id]);
    fake.settlePayout(automatic.id, "paid");
    expect(await retrievePayout(automatic.id)).toMatchObject({ status: "paid", automatic: true, reconciliation_status: "completed" });
    await expect(retrievePayout("payout-missing")).rejects.toBeInstanceOf(Stripe.errors.StripeInvalidRequestError);
  });

  it("refuses overrides outside tests and refuses retained overrides after an environment change", async () => {
    const xero = xeroTransport(new XeroFake()); const stripe = stripeTransport(new StripeFake()).client;
    setXeroClientForTests(xero); setStripeClientForTests(stripe);
    // The app's connection check agrees with the client it is about to be handed.
    expect(await isXeroConnected()).toBe(true);
    vi.stubEnv("NODE_ENV", "production");
    expect(() => setXeroClientForTests(xero)).toThrow("test-only");
    expect(() => setStripeClientForTests(stripe)).toThrow("test-only");
    await expect(getAuthenticatedXeroClient()).rejects.toThrow("test-only");
    await expect(getStripe()).rejects.toThrow("test-only");
    await expect(isXeroConnected()).rejects.toThrow("test-only");
  });

  it("reports both lock dates through the organisation read, and refuses a bank transfer on or before the later one (#4997)", async () => {
    const fake = new XeroFake();
    setXeroClientForTests(xeroTransport(fake));
    resetXeroLockDatesCacheForTests();
    expect(await getXeroLockDates(true)).toEqual({ periodLockDate: null, endOfYearLockDate: null });

    fake.setLockDate("2026-10-31");
    fake.setEndOfYearLockDate("2026-03-31");
    const locks = await getXeroLockDates(true);
    expect(locks.periodLockDate && formatDateOnly(locks.periodLockDate)).toBe("2026-10-31");
    expect(locks.endOfYearLockDate && formatDateOnly(locks.endOfYearLockDate)).toBe("2026-03-31");
    expect(formatDateOnly(getEffectiveXeroLockDate(locks)!)).toBe("2026-10-31");

    // The end-of-year lock alone also refuses, when it is the later one.
    fake.setLockDate(null);
    fake.setEndOfYearLockDate("2026-11-30");
    const transfer = { fromBankAccountCode: "606", toBankAccountCode: "090", amountCents: 1_000, reference: "po_1 2026-11-30" };
    expect(() => fake.createBankTransfer("t-1", { ...transfer, date: "2026-11-30" })).toThrow("lock date (2026-11-30)");
    expect(fake.createBankTransfer("t-2", { ...transfer, date: "2026-12-01" })).toMatchObject({ date: "2026-12-01" });
    resetXeroLockDatesCacheForTests();
  });

  it("never falls back to a network SDK for unsupported operations", () => {
    expect(() => stripeTransport(new StripeFake()).client.customers).toThrow("does not implement");
    expect(() => xeroTransport(new XeroFake()).xero.accountingApi.emailInvoice).toThrow("does not implement");
  });
});
