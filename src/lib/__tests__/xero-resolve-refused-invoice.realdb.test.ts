/**
 * Real-PostgreSQL proof of ALP-1295 (`INV-INT-058`): an invoice Xero REFUSED,
 * which an officer then makes by hand in Xero, is linked by Resolve, so the
 * member's payment is matched to it and an unpaid hold does not run out with the
 * money in the bank. The same followed through for an invoice that never left
 * the app, a change's extra invoice, and a row where no invoice is owed.
 *
 * REAL: the enqueues, the outbox worker, the Resolve route, the row's Retry, the
 * inbound payment and the hold's expiry. FAKED: Xero itself (`XeroFake`).
 *
 * Ordinary Vitest runs skip the whole file. It owns its `race-1295-` rows.
 */
import { describe, expect, it, vi } from "vitest";
import { RESOLVE_BOOKING_INVOICE_NONE_MESSAGE, RESOLVE_INVOICE_ANSWER_REQUIRED_MESSAGES, bookingInvoiceAlreadyNamedMessage, bookingInvoiceIsAnotherMessage } from "@/lib/xero-resolve-invoice-copy";
import { unansweredCreatesHarness } from "./support/unanswered-creates-harness";

vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());
vi.mock("@/lib/schedule-after-response", async () => (await import("./support/after-response-double")).afterResponseDouble());

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

(RUN ? describe : describe.skip)("an invoice Xero refused, made by hand and resolved - real PostgreSQL (ALP-1295)", { timeout: 90_000 }, () => {
  const h = unansweredCreatesHarness("race-1295", RACE_DB_URL);
  const bookingPayment = () => h.prisma.payment.findUniqueOrThrow({ where: { id: h.PAYMENT }, include: { booking: true } });
  const failedRow = () => h.prisma.xeroSyncOperation.findFirstOrThrow({ where: { ...h.ours(), entityType: "INVOICE", status: "FAILED" }, orderBy: { createdAt: "desc" } });

  /** An unpaid bank-transfer booking holding its beds, whose 200 dollar invoice Xero refuses. */
  async function refusedInvoice() {
    await h.internetBankingBooking(20_000);
    await h.prisma.booking.update({ where: { id: h.BOOKING }, data: { status: "CONFIRMED" } });
    await h.prisma.payment.update({ where: { id: h.PAYMENT }, data: { internetBankingHoldSlots: true, internetBankingHoldUntil: new Date(Date.now() - 60_000) } });
    h.xero.loseNext("createInvoices", "never-arrived", 0, "400");
    await h.outbox.enqueueXeroBookingInvoiceOperation(h.BOOKING, { invoiceEmailDelivery: null });
    await h.runInto("400");
    return failedRow();
  }

  const expiryRuns = async () => (await import("@/lib/internet-banking-payment-cron")).releaseExpiredInternetBankingHolds();
  const byHand = (cents: number) => h.fake.createInvoice("by-hand", h.contact(), cents).invoiceID;
  const isPaidOn = async (invoiceId: string) => {
    expect(await bookingPayment()).toMatchObject({ status: "SUCCEEDED", xeroInvoiceId: invoiceId, booking: { status: "PAID" } });
    await h.nothingWaiting();
  };

  it("MUTATION: made by hand, resolved and paid, it is matched to the booking, and the hold's expiry cancels nothing", async () => {
    const refused = await refusedInvoice();
    expect(refused).toMatchObject({ lastErrorCode: "400", xeroObjectId: null });
    const invoiceId = byHand(20_000);

    // Once this closed the row. The payment then matched nothing, and the expiry cancelled the booking with the money in the bank.
    expect(await h.resolve(refused.id)).toMatchObject({ status: 400, said: RESOLVE_INVOICE_ANSWER_REQUIRED_MESSAGES["booking-or-none"] });
    expect(await h.resolve(refused.id, await h.invoiceNumber())).toMatchObject({ status: 200 });
    expect(await h.statuses("INVOICE")).toEqual(["SUCCEEDED"]);
    await h.memberPays(invoiceId, 20_000);
    expect(await expiryRuns()).toMatchObject({ released: 0 });
    await isPaidOn(invoiceId);
    expect(h.invoiceCents()).toEqual([20_000]);
  });

  async function refusedRetry(outcome: "made" | "never-arrived") {
    await h.internetBankingBooking(20_000);
    h.xero.loseNext("createInvoices", outcome);
    await h.outbox.enqueueXeroBookingInvoiceOperation(h.BOOKING, { invoiceEmailDelivery: null });
    await h.runInto("time-out");
    const original = await h.unansweredRow();
    await h.priceChanges(24_000);
    h.xero.loseNext("createInvoices", "never-arrived", 0, "400");
    await h.retry(original.id);
    expect(h.xero.allLost()).toBe(true);
    expect(await h.prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: original.id } })).toMatchObject({ status: "FAILED", lastErrorCode: "400" });
    return original.id;
  }

  it("a refused Retry cannot close an unanswered invoice as not needed", async () => {
    const id = await refusedRetry("made");
    expect(await h.resolve(id, undefined, { billedAnotherWay: true })).toMatchObject({ status: 400 });
  });

  it("a refused Retry keeps the first paid invoice and bills only the increase", async () => {
    const id = await refusedRetry("made");
    const invoice = h.fake.snapshot().invoices[0]!;
    await h.memberPays(invoice.invoiceID, 20_000);
    expect(await h.resolve(id, await h.invoiceNumber())).toMatchObject({ status: 200 });
    await h.runWorkers();
    expect(await bookingPayment()).toMatchObject({ xeroInvoiceId: invoice.invoiceID });
    expect(await h.prisma.paymentTransaction.findFirstOrThrow({ where: { paymentId: h.PAYMENT, kind: "PRIMARY" } })).toMatchObject({ xeroInvoiceId: invoice.invoiceID, status: "SUCCEEDED", amountCents: 20_000 });
    expect(h.invoiceCents()).toEqual([20_000, 4_000]);
  });

  it("a refused Retry also accepts a replacement for the current worth", async () => {
    const id = await refusedRetry("never-arrived");
    const invoiceId = byHand(24_000);
    expect(await h.resolve(id, await h.invoiceNumber())).toMatchObject({ status: 200 });
    await h.runWorkers();
    expect(await bookingPayment()).toMatchObject({ xeroInvoiceId: invoiceId });
    expect(h.invoiceCents()).toEqual([24_000]);
  });

  it("MUTATION: a second unanswered send is remembered too, after a third try is refused and the price changes again", async () => {
    await h.internetBankingBooking(20_000);
    await h.outbox.enqueueXeroBookingInvoiceOperation(h.BOOKING, { invoiceEmailDelivery: null });
    h.xero.loseNext("createInvoices", "never-arrived");
    await h.runInto("time-out");
    const { id } = await h.unansweredRow();
    await h.priceChanges(24_000);
    h.xero.loseNext("createInvoices", "made");
    await h.retry(id);
    await h.priceChanges(26_000);
    h.xero.loseNext("createInvoices", "never-arrived", 0, "400");
    await h.retry(id);
    expect(h.xero.allLost()).toBe(true);
    const invoice = h.fake.snapshot().invoices[0]!;
    expect(h.invoiceCents()).toEqual([24_000]);
    expect(await h.resolve(id, await h.invoiceNumber())).toMatchObject({ status: 200 });
    await h.runWorkers();
    expect(await bookingPayment()).toMatchObject({ xeroInvoiceId: invoice.invoiceID });
    expect(h.invoiceCents()).toEqual([24_000, 2_000]);
  });

  async function failLink(id: string, number: string) {
    h.xero.loseNext("getInvoice", "never-arrived", 0, "503");
    expect(await h.resolve(id, number)).toMatchObject({ status: 200 });
    await h.runInto("503");
    expect(await bookingPayment()).toMatchObject({ xeroInvoiceId: null });
  }

  it("MUTATION: two sends unanswered and both in Xero: once the one named is voided before its link, the other is still accepted", async () => {
    await h.internetBankingBooking(20_000);
    await h.outbox.enqueueXeroBookingInvoiceOperation(h.BOOKING, { invoiceEmailDelivery: null });
    h.xero.loseNext("createInvoices", "made");
    await h.runInto("time-out");
    const { id } = await h.unansweredRow();
    const first = { id: h.fake.snapshot().invoices[0]!.invoiceID, number: await h.invoiceNumber() };
    await h.priceChanges(24_000);
    h.xero.loseNext("createInvoices", "made");
    await h.retry(id);
    const second = { id: h.fake.snapshot().invoices[1]!.invoiceID, number: await h.invoiceNumber() };
    await h.priceChanges(26_000);
    await failLink(id, first.number);
    h.fake.voidInvoice(first.id);
    await h.retry(id);
    expect(h.invoiceCents()).toEqual([24_000]);
    expect(await h.resolve(id, second.number)).toMatchObject({ status: 200 });
    await h.runWorkers();
    expect(await bookingPayment()).toMatchObject({ xeroInvoiceId: second.id });
    expect(h.invoiceCents()).toEqual([24_000, 2_000]);
  });

  it("two refused rows cannot name two invoices while the first link waits", async () => {
    const first = await refusedInvoice();
    await h.reprice(24_000);
    h.xero.loseNext("createInvoices", "never-arrived", 0, "400");
    await h.outbox.enqueueXeroBookingInvoiceOperation(h.BOOKING, { invoiceEmailDelivery: null });
    await h.runInto("400");
    const second = await failedRow();
    expect(second.id).not.toBe(first.id);
    byHand(24_000);
    const number = await h.invoiceNumber();
    await failLink(first.id, number);
    h.fake.createInvoice("second", h.contact(), 24_000);
    for (const offered of [await h.invoiceNumber(), number]) {
      expect(await h.resolve(second.id, offered)).toEqual({ status: 409, said: bookingInvoiceAlreadyNamedMessage(number) });
    }
  });

  it("a single line covering a change fee leaves only the later price increase", async () => {
    const first = await refusedInvoice();
    await h.prisma.payment.update({ where: { id: h.PAYMENT }, data: { changeFeeCents: 2_500 } });
    byHand(22_500);
    await failLink(first.id, await h.invoiceNumber());
    await returnLinesFromXero([{ quantity: 1, unitAmount: 225 }]);
    await h.priceChanges(21_000);
    if (!(await bookingPayment()).xeroInvoiceId) await h.retry(first.id);
    await h.runWorkers();
    expect(h.invoiceCents()).toEqual([22_500, 1_000]);
    const extra = await h.prisma.xeroSyncOperation.findFirstOrThrow({ where: { ...h.ours(), queueType: "SUPPLEMENTARY_INVOICE" } });
    expect(extra.requestPayload).toMatchObject({ priceDiffCents: 1_000, changeFeeCents: 0 });
  });

  it("a member who paid before Resolve is pressed is matched by it", async () => {
    const refused = await refusedInvoice();
    const invoiceId = byHand(20_000);
    await h.memberPays(invoiceId, 20_000);
    expect(await bookingPayment()).toMatchObject({ status: "PENDING", xeroInvoiceId: null });
    expect(await h.resolve(refused.id, await h.invoiceNumber())).toMatchObject({ status: 200 });
    expect(await expiryRuns()).toMatchObject({ released: 0 });
    await isPaidOn(invoiceId);
  });

  it("MUTATION: one that never left the app is checked against what the booking is worth now", async () => {
    await h.internetBankingBooking(20_000);
    await h.prisma.member.update({ where: { id: h.MEMBER }, data: { xeroContactId: null } });
    h.xero.loseNext("createContacts", "never-arrived", 0, "400");
    await h.outbox.enqueueXeroBookingInvoiceOperation(h.BOOKING, { invoiceEmailDelivery: null });
    await h.runInto("400");
    const failed = await failedRow();
    expect(failed.requestPayload).not.toHaveProperty("invoices");
    const contactId = h.fake.createContact("by-hand-contact", "Una Swered").contactID;
    await h.prisma.member.update({ where: { id: h.MEMBER }, data: { xeroContactId: contactId } });
    await h.reprice(24_000);

    h.fake.createInvoice("too-little", contactId, 20_000);
    expect(await h.resolve(failed.id, await h.invoiceNumber())).toMatchObject({ status: 409, said: expect.stringMatching(/\$200\.00 in Xero, not \$240\.00/) });
    const invoiceId = h.fake.createInvoice("right", contactId, 24_000).invoiceID;
    expect(await h.resolve(failed.id, await h.invoiceNumber())).toMatchObject({ status: 200 });
    expect(h.invoiceCents()).toEqual([20_000, 24_000]);
    await h.memberPays(invoiceId, 24_000);
    await isPaidOn(invoiceId);
    expect(await h.prisma.xeroSyncOperation.count({ where: { ...h.ours(), entityType: "REVIEW" } })).toBe(0);
  });

  it("MUTATION: one marked non-replayable is linked too, and is non-replayable again if that invoice is voided before the link", async () => {
    const refused = await refusedInvoice();
    await h.markNonReplayable(refused.id);
    const first = byHand(20_000);
    const number = await h.invoiceNumber();
    const { nameInvoiceOnRowWhere, requestWithOfficerCheck } = await import("@/lib/xero-booking-invoice-mark");
    await nameInvoiceOnRowWhere(h.prisma, { id: refused.id }, { requestPayload: requestWithOfficerCheck(refused.requestPayload, { checkedCents: null, nonReplayable: true }), invoice: { invoiceId: first, invoiceNumber: number }, by: "officer" });
    h.fake.voidInvoice(first);
    await h.retry(refused.id);
    expect(await h.prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: refused.id } })).toMatchObject({ status: "FAILED", replayable: false, xeroObjectId: null, lastErrorMessage: expect.stringMatching(/marked non-replayable, so the app makes no other/) });
    expect(h.invoiceCents()).toEqual([]);

    const second = h.fake.createInvoice("by-hand-2", h.contact(), 20_000).invoiceID;
    expect(await h.resolve(refused.id, await h.invoiceNumber())).toMatchObject({ status: 200 });
    await h.memberPays(second, 20_000);
    await isPaidOn(second);
    expect(h.invoiceCents()).toEqual([20_000]);
  });

  it("MUTATION: non-replayable, and naming an invoice that stands: another number is refused until that one is voided", async () => {
    const refused = await refusedInvoice();
    const known = byHand(20_000);
    const knownNumber = await h.invoiceNumber();
    const { nameInvoiceOnRowWhere } = await import("@/lib/xero-booking-invoice-mark");
    await nameInvoiceOnRowWhere(h.prisma, { id: refused.id }, { requestPayload: refused.requestPayload, invoice: { invoiceId: known, invoiceNumber: knownNumber }, by: "app" });
    await h.markNonReplayable(refused.id);
    const other = h.fake.createInvoice("other", h.contact(), 20_000).invoiceID;
    const otherNumber = await h.invoiceNumber();
    expect(await h.resolve(refused.id, otherNumber)).toEqual({ status: 409, said: bookingInvoiceIsAnotherMessage(knownNumber) });
    // What it was sent for, whatever the booking is worth by now.
    await h.reprice(24_000);
    expect(await h.resolve(refused.id, otherNumber)).toEqual({ status: 409, said: bookingInvoiceIsAnotherMessage(knownNumber) });
    await h.reprice(20_000);
    h.fake.voidInvoice(known);
    expect(await h.resolve(refused.id, otherNumber)).toMatchObject({ status: 200 });
    expect((await bookingPayment()).xeroInvoiceId).toBe(other);
    await h.nothingWaiting();
  });

  async function returnLinesFromXero(lineItems: object[] | undefined) {
    const { setXeroClientForTests } = await import("@/lib/xero-test-client-override");
    const { xero, tenantId } = h.xero.session;
    const api = new Proxy(xero.accountingApi, {
      get(target, name, receiver) {
        const method: unknown = Reflect.get(target, name, receiver);
        if (name !== "getInvoice" || typeof method !== "function") return method;
        return async (...args: unknown[]) => {
          const answer = (await Reflect.apply(method, target, args)) as { body: { invoices: object[] } };
          return { ...answer, body: { invoices: answer.body.invoices.map((invoice) => ({ ...invoice, ...(lineItems ? { lineItems } : {}) })) } };
        };
      },
    });
    setXeroClientForTests({ tenantId, xero: new Proxy(xero, { get: (client, name, receiver) => (name === "accountingApi" ? api : Reflect.get(client, name, receiver)) }) });
  }

  it.each([
    ["typed with its GST apart from its prices", 20_000, [{ quantity: 1, unitAmount: 173.91 }]],
    ["typed with a discount", 20_000, [{ quantity: 1, unitAmount: 250, discountRate: 20 }]],
    ["for a booking whose own lines do not add up to its worth", 21_000, undefined],
  ])("MUTATION: one %s bills its total: the treasurer is asked nothing", async (_name, cents, lineItems) => {
    const refused = await refusedInvoice();
    await h.prisma.booking.update({ where: { id: h.BOOKING }, data: { totalPriceCents: cents, finalPriceCents: cents } });
    const invoiceId = byHand(cents);
    const number = await h.invoiceNumber();
    await returnLinesFromXero(lineItems);
    expect(await h.resolve(refused.id, number)).toMatchObject({ status: 200 });
    await h.runWorkers();
    expect((await bookingPayment()).xeroInvoiceId).toBe(invoiceId);
    expect(await h.prisma.xeroSyncOperation.count({ where: { ...h.ours(), entityType: "REVIEW" } })).toBe(0);
    expect(h.invoiceCents()).toEqual([cents]);
  });

  it("no invoice is needed: the row closes, links nothing, and the app raises none by itself", async () => {
    const refused = await refusedInvoice();
    expect(await h.resolve(refused.id, undefined, { billedAnotherWay: true })).toMatchObject({ status: 200, said: RESOLVE_BOOKING_INVOICE_NONE_MESSAGE });
    expect(await h.prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: refused.id } })).toMatchObject({ status: "FAILED", manuallyResolvedById: h.OFFICER });
    expect(await h.outbox.enqueueXeroBookingInvoiceOperation(h.BOOKING, { invoiceEmailDelivery: null })).toMatchObject({ queueOperationId: null });
    await h.runWorkers();
    expect(h.invoiceCents()).toEqual([]);
    expect((await bookingPayment()).xeroInvoiceId).toBeNull();
    await h.nothingWaiting();
  });

  it("MUTATION: none is needed loses to a number another officer gave since the row was read", async () => {
    const asRead = await refusedInvoice();
    byHand(20_000);
    const { nameInvoiceOnRowWhere } = await import("@/lib/xero-booking-invoice-mark");
    expect(await nameInvoiceOnRowWhere(h.prisma, { id: asRead.id }, { requestPayload: asRead.requestPayload, invoice: { invoiceId: h.fake.snapshot().invoices[0]!.invoiceID, invoiceNumber: await h.invoiceNumber() }, by: "officer" })).toBe(true);
    const { claimResolvedInXeroMark } = await import("@/lib/xero-operation-resolve-guards");
    expect(await claimResolvedInXeroMark({ id: asRead.id, resolvedAt: new Date(), reason: "None needed", resolvedById: h.OFFICER, asRead: asRead.updatedAt })).toBe(false);
    await h.retry(asRead.id);
    expect((await bookingPayment()).xeroInvoiceId).toBe(h.fake.snapshot().invoices[0]!.invoiceID);
  });

  it("MUTATION: a change's extra invoice Xero refused is linked by its number, and its payment is matched", async () => {
    await h.internetBankingBooking(20_000);
    await h.outbox.enqueueXeroBookingInvoiceOperation(h.BOOKING, { invoiceEmailDelivery: null });
    await h.runWorkers();
    h.xero.loseNext("createInvoices", "never-arrived", 0, "400");
    const editId = await h.priceChanges(30_000);
    const extra = await failedRow();
    expect(extra).toMatchObject({ localModel: "BookingModification", localId: editId, lastErrorCode: "400" });
    const invoiceId = byHand(10_000);
    expect(await h.resolve(extra.id)).toMatchObject({ status: 400, said: RESOLVE_INVOICE_ANSWER_REQUIRED_MESSAGES.extra });
    expect(await h.resolve(extra.id, await h.invoiceNumber())).toMatchObject({ status: 200 });
    await h.memberPays(invoiceId, 10_000);
    const links = await h.prisma.xeroObjectLink.findMany({ where: { localModel: "BookingModification", localId: editId, active: true }, select: { xeroObjectType: true } });
    expect(links.map((link) => link.xeroObjectType).sort()).toEqual(["INVOICE", "PAYMENT"]);
    expect(h.invoiceCents()).toEqual([20_000, 10_000]);
    await h.nothingWaiting();
  });
});
