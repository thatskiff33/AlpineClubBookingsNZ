/**
 * ALP-1294 (`INV-INT-058`, `INV-PAY-018`, `INV-PAY-110`): a booking cancelled
 * before it had its Xero invoice, on a real PostgreSQL.
 *
 *  1. Its invoice failed, or was being raised, when it was cancelled: Retry
 *     raises none where nothing was paid, and nobody is emailed.
 *  2. Where the cancel settled card money, the invoice and the refund's note end
 *     with Xero's bank and income both at what the club kept, however the note
 *     stands, and asking again adds nothing.
 *  3. A link's save that loses its wait for `lock(1)` never makes a second
 *     invoice, payment or email.
 *
 * REAL: the member's cancel, the enqueues, both workers, the officer's Retry and
 * the nightly self-heal. FAKED: Xero (`XeroFake`), Stripe, and the email Xero is
 * asked to send. Ordinary Vitest runs skip the file. It owns its `race-1294-` rows.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { unansweredCreatesHarness } from "./support/unanswered-creates-harness";

vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());
vi.mock("@/lib/schedule-after-response", async () => (await import("./support/after-response-double")).afterResponseDouble());
/** The invoices Xero was asked to email, and what runs just before the app decides to ask. */
const mail = vi.hoisted(() => ({ asked: [] as string[], beforeSend: null as null | (() => Promise<unknown>) }));
vi.mock("@/lib/xero-invoice-email", async (actual) => ({
  ...((await actual()) as object),
  resolveXeroInvoiceEmailPolicy: async () => {
    await mail.beforeSend?.();
    return { kind: "allow", clearance: {} };
  },
  sendXeroInvoiceEmail: async ({ invoiceId }: { invoiceId: string }) => {
    mail.asked.push(invoiceId);
    return { body: {} };
  },
}));
const stripe = vi.hoisted(() => ({ refunds: 0 }));
vi.mock("@/lib/stripe", async (actual) => ({
  ...((await actual()) as object),
  processRefund: async (asked: { amountCents: number; paymentIntentId: string; metadata?: object }) => {
    stripe.refunds += 1;
    return { id: `re_race1294_${stripe.refunds}`, object: "refund", status: "succeeded", amount: asked.amountCents, payment_intent: asked.paymentIntentId, charge: "ch_1294", currency: "nzd", reason: null, created: Math.floor(Date.now() / 1000), metadata: asked.metadata ?? {} };
  },
  cancelPaymentIntentIfCancellable: async (id: string) => ({ paymentIntent: { id, status: "canceled" }, canceled: true }),
}));
/** The one budget a wait for `lock(1)` runs on, so a test can let it run out in a moment. */
const wait = vi.hoisted(() => ({ budget: { maxWait: 10_000, timeout: 30_000 } }));
vi.mock("@/lib/db-transaction", async (actual) => ({ ...((await actual()) as object), LOCK1_HOLDER_TRANSACTION_BUDGET: wait.budget }));

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const INTENT = "pi_race1294";
let h: ReturnType<typeof unansweredCreatesHarness>;

(RUN ? describe : describe.skip)("a booking cancelled before it had its Xero invoice - real PostgreSQL (ALP-1294)", { timeout: 90_000 }, () => {
  h = unansweredCreatesHarness("race-1294", process.env.CONCURRENCY_RACE_DATABASE_URL ?? "");

  afterEach(async () => {
    mail.asked = [];
    mail.beforeSend = null;
    wait.budget.timeout = 30_000;
    const payment = { payment: { bookingId: h.BOOKING } };
    await h.prisma.paymentRefund.deleteMany({ where: payment });
    await h.prisma.paymentRecoveryOperation.deleteMany({ where: { bookingId: h.BOOKING } });
    await h.prisma.cancellationPolicy.deleteMany({ where: { lodgeId: h.LODGE } });
  });

  /** Runs `hook` before each create of an invoice reaches Xero (`before`), or once Xero has made it. */
  async function aroundInvoiceCreate(when: "before" | "after", hook: (nth: number) => Promise<unknown>) {
    const { setXeroClientForTests } = await import("@/lib/xero-test-client-override");
    const { xero, tenantId } = h.xero.session;
    let nth = 0;
    const accountingApi = new Proxy(xero.accountingApi, {
      get(api, name, receiver) {
        const method: unknown = Reflect.get(api, name, receiver);
        if (typeof method !== "function") return method;
        if (name === "getInvoice") {
          // Xero says of an invoice it was asked to email that it was sent.
          return async (...args: unknown[]) => {
            const answer = (await Reflect.apply(method, api, args)) as { body: { invoices?: Array<{ invoiceID?: string; sentToContact?: boolean }> } };
            for (const invoice of answer.body.invoices ?? []) invoice.sentToContact = mail.asked.includes(invoice.invoiceID!);
            return answer;
          };
        }
        if (name !== "createInvoices") return method;
        return async (...args: unknown[]) => {
          nth += 1;
          if (when === "before") await hook(nth);
          const answer: unknown = await Reflect.apply(method, api, args);
          if (when === "after") await hook(nth);
          return answer;
        };
      },
    });
    setXeroClientForTests({ xero: new Proxy(xero, { get: (client, name, receiver) => (name === "accountingApi" ? accountingApi : Reflect.get(client, name, receiver)) }), tenantId });
  }
  const firstOnly = (hook: () => Promise<unknown>) => async (nth: number) => (nth === 1 ? hook() : undefined);
  const xeroRefusesTheFirst = () => aroundInvoiceCreate("before", firstOnly(async () => { throw Object.assign(new Error("Xero refused: 400 account code"), { response: { statusCode: 400 } }); }));

  const queueInvoice = () => h.outbox.enqueueXeroBookingInvoiceOperation(h.BOOKING, { invoiceEmailDelivery: null });
  async function cancel(refundMethod: "card" | "credit" = "card") {
    const { cancelBooking } = await import("@/lib/booking-cancel");
    const answer = await cancelBooking(h.BOOKING, h.OFFICER, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, refundMethod);
    expect(answer).toMatchObject({ status: 200 });
  }
  /** The cancel starts the worker on what it queued and does not wait for it: this does. */
  const cancelWorkEnded = () => vi.waitFor(async () => expect(await h.prisma.xeroSyncOperation.count({ where: { ...h.ours(), status: "RUNNING" } })).toBe(0), { timeout: 10_000 });
  const invoiceRow = () => h.prisma.xeroSyncOperation.findFirstOrThrow({ where: { ...h.ours(), queueType: "BOOKING_INVOICE" } });
  const retryInvoice = async () => h.retry((await invoiceRow()).id);
  const noteRows = (queueType: string) => h.prisma.xeroSyncOperation.findMany({ where: { ...h.ours(), queueType }, orderBy: { createdAt: "asc" } });
  const tasks = () => h.prisma.xeroSyncOperation.findMany({ where: { ...h.ours(), entityType: "REVIEW" }, orderBy: { createdAt: "asc" } });
  const linkedInvoice = async () => (await h.prisma.payment.findUniqueOrThrow({ where: { id: h.PAYMENT } })).xeroInvoiceId;
  const invoices = () => h.fake.snapshot().invoices.map(({ totalCents, amountDueCents, status }) => ({ totalCents, amountDueCents, status }));

  /** What Xero's own books say: the bank, from its payments, and the income, from its live invoices and notes. */
  function books() {
    const { payments, invoices: raised, creditNotes } = h.fake.snapshot();
    const live = payments.filter((payment) => payment.status !== "DELETED");
    const sum = (cents: number[]) => cents.reduce((total, one) => total + one, 0);
    return {
      bank: sum(live.map((payment) => ("creditNoteID" in payment && payment.creditNoteID ? -payment.amountCents : payment.amountCents))),
      income: sum(raised.filter((invoice) => invoice.status !== "VOIDED").map((invoice) => invoice.totalCents)) - sum(creditNotes.filter((note) => note.status !== "VOIDED").map((note) => note.totalCents)),
    };
  }

  /** A two-night booking of 200 dollars, paid by card, whose policy gives back `refundPercentage`. */
  async function paidByCard(refundPercentage: number) {
    await h.prisma.cancellationPolicy.create({ data: { lodgeId: h.LODGE, daysBeforeStay: 0, refundPercentage } });
    await h.bookingOfTwoNights(h.BOOKING, 20_000, { status: "PAID" });
    await h.prisma.payment.create({
      data: {
        id: h.PAYMENT, bookingId: h.BOOKING, amountCents: 20_000, source: "STRIPE", status: "SUCCEEDED", stripePaymentIntentId: INTENT,
        transactions: { create: { kind: "PRIMARY", source: "STRIPE", amountCents: 20_000, status: "SUCCEEDED", stripePaymentIntentId: INTENT } },
      },
    });
  }
  /** The same, whose invoice failed before the booking was cancelled. */
  async function failedThenCancelled(refundPercentage: number, refundMethod: "card" | "credit" = "card") {
    await paidByCard(refundPercentage);
    await xeroRefusesTheFirst();
    await queueInvoice();
    await h.runWorkers();
    await cancel(refundMethod);
    await cancelWorkEnded();
    await h.runWorkers();
    expect(invoices()).toEqual([]);
  }
  /** The nightly self-heal, a day later, and what it queued. */
  async function nightly() {
    h.later(26 * 60);
    const { reconcileCreditBalances } = await import("@/lib/cron-credit-reconciliation");
    await reconcileCreditBalances();
    await h.runWorkers();
  }
  /** Every failed note's Retry, another ask for the invoice, and the night: nothing changes. */
  async function askingAgainAddsNothing() {
    const before = h.fake.snapshot();
    for (const row of [...(await noteRows("REFUND_CREDIT_NOTE")), ...(await noteRows("ACCOUNT_CREDIT_NOTE"))]) if (row.status === "FAILED" && !row.manuallyResolvedAt) await h.retry(row.id);
    await queueInvoice();
    await h.runWorkers();
    await nightly();
    const after = h.fake.snapshot();
    expect({ invoices: after.invoices, payments: after.payments, creditNotes: after.creditNotes }).toEqual({ invoices: before.invoices, payments: before.payments, creditNotes: before.creditNotes });
    await h.nothingWaiting();
  }

  describe("nothing was paid", () => {
    it("MUTATION: its invoice failed, then it was cancelled: Retry raises and emails nothing, closes the operation and says why", async () => {
      await h.internetBankingBooking(20_000);
      await xeroRefusesTheFirst();
      await queueInvoice();
      await h.runWorkers();
      expect(await invoiceRow()).toMatchObject({ status: "FAILED" });
      await cancel();
      await retryInvoice();
      expect(invoices()).toEqual([]);
      expect(mail.asked).toEqual([]);
      expect(await invoiceRow()).toMatchObject({ status: "CANCELLED", responsePayload: { refusal: "cancelled-booking-owes-no-invoice", reason: expect.stringMatching(/nothing is owed.*reference "Booking race-129".*void it/) } });
      const requeue = await h.prisma.xeroSyncOperation.findFirstOrThrow({ where: { ...h.ours(), operationType: "REQUEUE" } });
      expect(JSON.stringify(requeue.responsePayload)).toContain("nothing is owed");
      expect(JSON.stringify(requeue.responsePayload)).not.toContain("marked paid");
      expect(await tasks()).toEqual([]);
      await h.nothingWaiting();
    });

    it("MUTATION: cancelled while the invoice is being prepared, after the create has read the booking: none is sent", async () => {
      await h.internetBankingBooking(20_000);
      // The contact is made in Xero before the invoice is sent: the cancel commits there.
      const { setXeroClientForTests } = await import("@/lib/xero-test-client-override");
      const { xero, tenantId } = h.xero.session;
      let cancelled = false;
      const accountingApi = new Proxy(xero.accountingApi, {
        get(api, name, receiver) {
          const method: unknown = Reflect.get(api, name, receiver);
          if (name !== "createContacts" || typeof method !== "function") return method;
          return async (...args: unknown[]) => {
            if (!cancelled) { cancelled = true; await cancel(); }
            return Reflect.apply(method, api, args) as unknown;
          };
        },
      });
      setXeroClientForTests({ xero: new Proxy(xero, { get: (client, name, receiver) => (name === "accountingApi" ? accountingApi : Reflect.get(client, name, receiver)) }), tenantId });
      await queueInvoice();
      await h.runWorkers();
      expect(cancelled).toBe(true);
      expect(invoices()).toEqual([]);
      expect(await invoiceRow()).toMatchObject({ status: "CANCELLED" });
    });

    it("MUTATION: cancelled while Xero is making the invoice: it is not emailed, and all of it is one task for the treasurer", async () => {
      await h.internetBankingBooking(20_000);
      await aroundInvoiceCreate("before", firstOnly(() => cancel()));
      await queueInvoice();
      await h.runWorkers();
      expect(invoices()).toEqual([{ totalCents: 20_000, amountDueCents: 20_000, status: "AUTHORISED" }]);
      expect(mail.asked).toEqual([]);
      expect(await tasks()).toMatchObject([{ status: "FAILED", replayable: false, lastErrorCode: "PRIMARY_INVOICE_OVERBILLED", lastErrorMessage: expect.stringMatching(/cancelled while its primary Xero invoice was being raised.*\$200\.00 still due.*Void the invoice/), requestPayload: expect.objectContaining({ stillDueCents: 20_000, bookingCancelled: true }) }]);
      expect(await invoiceRow()).toMatchObject({ status: "SUCCEEDED" });
      await queueInvoice();
      await h.runWorkers();
      expect(await tasks()).toHaveLength(1);
      await h.nothingWaiting();
    });

    it("MUTATION: cancelled as the email is about to be asked for: it is not", async () => {
      await h.internetBankingBooking(20_000);
      await aroundInvoiceCreate("before", async () => undefined);
      mail.beforeSend = async () => {
        mail.beforeSend = null;
        await cancel();
      };
      await queueInvoice();
      await h.runWorkers();
      expect(mail.asked).toEqual([]);
      expect(await tasks()).toHaveLength(1);
    });

    it("an invoice that is linked before the cancel is cleared by the cancel itself, with no task", async () => {
      await h.internetBankingBooking(20_000);
      await aroundInvoiceCreate("before", async () => undefined);
      await queueInvoice();
      await h.runWorkers();
      expect(mail.asked).toHaveLength(1);
      await cancel();
      await cancelWorkEnded();
      await h.runWorkers();
      expect(invoices()).toMatchObject([{ totalCents: 20_000, amountDueCents: 0 }]);
      expect(await tasks()).toEqual([]);
    });
  });

  describe("the cancel settled card money: 200 dollars were paid", () => {
    it.each([
      { refundPercentage: 0, refundMethod: "card", kept: 20_000, notes: [] },
      { refundPercentage: 75, refundMethod: "card", kept: 5_000, notes: [15_000] },
      { refundPercentage: 100, refundMethod: "card", kept: 0, notes: [20_000] },
    ] as const)("MUTATION: $refundPercentage% back to the card, whose note failed for want of the invoice: paid in full, and the note takes the refund out", async ({ refundPercentage, refundMethod, kept, notes }) => {
      await failedThenCancelled(refundPercentage, refundMethod);
      await retryInvoice();
      expect(invoices()).toEqual([{ totalCents: 20_000, amountDueCents: 0, status: "PAID" }]);
      expect(h.noteCents()).toEqual(notes);
      expect(books()).toEqual({ bank: kept, income: kept });
      expect(mail.asked).toEqual([]);
      expect(await tasks()).toEqual([]);
      await askingAgainAddsNothing();
    });

    it("the card refund's note was never queued: it is queued once the invoice is there", async () => {
      await failedThenCancelled(75);
      await h.prisma.xeroSyncOperation.deleteMany({ where: { ...h.ours(), queueType: "REFUND_CREDIT_NOTE" } });
      await retryInvoice();
      expect(h.noteCents()).toEqual([15_000]);
      expect(books()).toEqual({ bank: 5_000, income: 5_000 });
      await askingAgainAddsNothing();
    });

    it("MUTATION: 75% back as account credit, its note already raised: the note is not raised again and pays nothing out", async () => {
      await failedThenCancelled(75, "credit");
      await retryInvoice();
      expect(invoices()).toEqual([{ totalCents: 20_000, amountDueCents: 0, status: "PAID" }]);
      expect(h.noteCents()).toEqual([15_000]);
      // The club holds all 200 dollars, and owes the member 150 of them as credit.
      expect(books()).toEqual({ bank: 20_000, income: 5_000 });
      await askingAgainAddsNothing();
    });

    it("MUTATION: 75% back as account credit whose note was never queued: it is queued", async () => {
      await failedThenCancelled(75, "credit");
      expect(h.noteCents()).toEqual([15_000]);
      h.fake.voidCreditNote(h.fake.snapshot().creditNotes[0]!.creditNoteID);
      await h.prisma.xeroObjectLink.deleteMany({ where: { localId: h.PAYMENT, xeroObjectType: "CREDIT_NOTE" } });
      await h.prisma.memberCredit.updateMany({ where: { sourceBookingId: h.BOOKING }, data: { xeroCreditNoteId: null } });
      await h.prisma.xeroSyncOperation.deleteMany({ where: { ...h.ours(), queueType: "ACCOUNT_CREDIT_NOTE" } });
      await retryInvoice();
      expect(await noteRows("ACCOUNT_CREDIT_NOTE")).toMatchObject([{ status: "SUCCEEDED" }]);
      expect(h.noteCents()).toEqual([15_000]);
      expect(books()).toEqual({ bank: 20_000, income: 5_000 });
      await askingAgainAddsNothing();
    });

    it("MUTATION: that credit's note was voided in Xero, so none will answer it: the 150 dollars stay off the invoice", async () => {
      await failedThenCancelled(75, "credit");
      h.fake.voidCreditNote(h.fake.snapshot().creditNotes[0]!.creditNoteID);
      await h.prisma.xeroObjectLink.updateMany({ where: { localId: h.PAYMENT, role: "ACCOUNT_CREDIT_NOTE" }, data: { metadata: { status: "VOIDED" } } });
      await retryInvoice();
      expect(invoices()).toEqual([{ totalCents: 20_000, amountDueCents: 15_000, status: "AUTHORISED" }]);
      expect(h.noteCents()).toEqual([]);
      expect(await tasks()).toMatchObject([{ lastErrorCode: "PRIMARY_INVOICE_OVERBILLED", lastErrorMessage: expect.stringMatching(/\$150\.00 still due.*kept \$50\.00.*do not void/) }]);
      await askingAgainAddsNothing();
    });

    it("MUTATION: an officer raised the refund's note by hand and resolved its operation: the invoice is paid in full and no second note is raised", async () => {
      await failedThenCancelled(75);
      const contact = h.contact();
      const note = h.fake.createCreditNote("by-hand", contact, 15_000).creditNoteID;
      h.fake.payCreditNote("by-hand-refund", note, 15_000);
      const [failed] = await noteRows("REFUND_CREDIT_NOTE");
      await h.prisma.xeroSyncOperation.update({ where: { id: failed!.id }, data: { manuallyResolvedAt: new Date(), manuallyResolvedById: h.OFFICER, manuallyResolvedReason: "Raised by hand." } });
      await retryInvoice();
      expect(invoices()).toMatchObject([{ totalCents: 20_000, amountDueCents: 0 }]);
      expect(h.noteCents()).toEqual([15_000]);
      expect(books()).toEqual({ bank: 5_000, income: 5_000 });
      await askingAgainAddsNothing();
    });

    it("MUTATION: one resolved by hand whose amount cannot be read: no note is queued beside it, and the treasurer is asked once", async () => {
      await failedThenCancelled(75);
      const [failed] = await noteRows("REFUND_CREDIT_NOTE");
      await h.prisma.xeroSyncOperation.update({ where: { id: failed!.id }, data: { requestPayload: { queueType: "REFUND_CREDIT_NOTE" }, manuallyResolvedAt: new Date(), manuallyResolvedById: h.OFFICER, manuallyResolvedReason: "Raised by hand." } });
      await retryInvoice();
      expect(h.noteCents()).toEqual([]);
      expect(await tasks()).toMatchObject([{ lastErrorCode: "PRIMARY_INVOICE_REFUND_NOTE_REFUSED", lastErrorMessage: expect.stringMatching(/\$150\.00 of which was refunded.*Check in Xero/) }]);
      await queueInvoice();
      await h.runWorkers();
      expect(await tasks()).toHaveLength(1);
    });

    it("MUTATION: a run that dies between the link and its notes: the Retry of the linked invoice queues them", async () => {
      await failedThenCancelled(75);
      await h.prisma.$executeRawUnsafe(`CREATE FUNCTION race_1294_no_note() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'race-1294: no note today'; END $$`);
      await h.prisma.$executeRawUnsafe(`CREATE TRIGGER race_1294_no_note BEFORE INSERT ON "XeroSyncOperation" FOR EACH ROW WHEN (NEW."queueType" = 'REFUND_CREDIT_NOTE') EXECUTE FUNCTION race_1294_no_note()`);
      try {
        await retryInvoice();
      } finally {
        await h.prisma.$executeRawUnsafe(`DROP TRIGGER race_1294_no_note ON "XeroSyncOperation"`);
        await h.prisma.$executeRawUnsafe(`DROP FUNCTION race_1294_no_note()`);
      }
      expect(await invoiceRow()).toMatchObject({ status: "FAILED" });
      expect(await linkedInvoice()).not.toBeNull();
      expect(h.noteCents()).toEqual([]);
      await retryInvoice();
      expect(h.noteCents()).toEqual([15_000]);
      expect(books()).toEqual({ bank: 5_000, income: 5_000 });
      await askingAgainAddsNothing();
    });

    it("cancelled while Xero is making the paid booking's invoice: the whole payment goes on it, the note follows, and there is no task", async () => {
      await paidByCard(75);
      await aroundInvoiceCreate("before", firstOnly(() => cancel()));
      await queueInvoice();
      await h.runWorkers();
      expect(invoices()).toEqual([{ totalCents: 20_000, amountDueCents: 0, status: "PAID" }]);
      expect(h.noteCents()).toEqual([15_000]);
      expect(books()).toEqual({ bank: 5_000, income: 5_000 });
      expect(await tasks()).toEqual([]);
      await askingAgainAddsNothing();
    });

    it("MUTATION: 150 dollars by card and 50 of applied credit, cancelled mid-create: the credit still pays its part, so nothing is due and there is no task", async () => {
      await paidByCard(100);
      await h.prisma.payment.update({ where: { id: h.PAYMENT }, data: { amountCents: 15_000, creditAppliedCents: 5_000, transactions: { updateMany: { where: {}, data: { amountCents: 15_000 } } } } });
      await aroundInvoiceCreate("before", firstOnly(async () => {
        // The member's credit has a floating note of its own in Xero, whose contact now exists.
        const note = h.fake.createCreditNote("lot", h.contact(), 5_000).creditNoteID;
        await h.prisma.memberCredit.create({ data: { memberId: h.MEMBER, amountCents: 5_000, type: "CANCELLATION_REFUND", description: "Refunded", xeroCreditNoteId: note, createdAt: new Date(Date.now() - 86_400_000) } });
        await h.prisma.memberCredit.create({ data: { memberId: h.MEMBER, amountCents: -5_000, type: "BOOKING_APPLIED", description: "Applied", appliedToBookingId: h.BOOKING } });
        await cancel();
      }));
      await queueInvoice();
      await h.runWorkers();
      expect(invoices()).toEqual([{ totalCents: 20_000, amountDueCents: 0, status: "PAID" }]);
      expect(books()).toEqual({ bank: 0, income: 0 });
      expect(await tasks()).toEqual([]);
    });

    it("MUTATION: a group organiser's cancel records no decision on a joiner's booking: one the organiser's card paid for still gets its invoice", async () => {
      await paidByCard(75);
      await xeroRefusesTheFirst();
      await queueInvoice();
      await h.runWorkers();
      await h.prisma.booking.update({ where: { id: h.BOOKING }, data: { status: "CANCELLED", organiserSettled: true } });
      await retryInvoice();
      expect(invoices()).toEqual([{ totalCents: 20_000, amountDueCents: 0, status: "PAID" }]);
      expect(mail.asked).toEqual([]);
    });
  });

  describe("money captured after the cancel", () => {
    /** A second 200 dollar capture, landed after the cancel and kept, with its record. */
    async function lateCaptureKept() {
      const intent = "pi_race1294_late";
      await h.prisma.paymentTransaction.create({ data: { paymentId: h.PAYMENT, kind: "PRIMARY", source: "STRIPE", amountCents: 20_000, status: "SUCCEEDED", stripePaymentIntentId: intent, reason: "cancelled_booking_late_capture" } });
      const { amountCents } = await h.prisma.payment.findUniqueOrThrow({ where: { id: h.PAYMENT } });
      await h.prisma.payment.update({ where: { id: h.PAYMENT }, data: { status: "SUCCEEDED", amountCents: amountCents + 20_000 } });
      await h.prisma.paymentRecoveryOperation.create({ data: { type: "CANCEL_PAYMENT_INTENT", status: "SUCCEEDED", bookingId: h.BOOKING, paymentId: h.PAYMENT, paymentIntentId: intent, amountCents: 20_000, idempotencyKey: `race-1294-cancel-${intent}` } });
    }

    it("MUTATION: an unpaid booking's: it is on an invoice of its own, so the booking's failed one is still refused", async () => {
      await h.bookingOfTwoNights(h.BOOKING, 20_000);
      await h.prisma.payment.create({ data: { id: h.PAYMENT, bookingId: h.BOOKING, amountCents: 0, source: "STRIPE", status: "PENDING" } });
      await xeroRefusesTheFirst();
      await queueInvoice();
      await h.runWorkers();
      await cancel();
      await lateCaptureKept();
      await retryInvoice();
      expect(invoices()).toEqual([]);
      expect(await invoiceRow()).toMatchObject({ status: "CANCELLED" });
    });

    it("MUTATION: beside a refund whose note an officer holds: neither the held refund nor the late money is put on the invoice", async () => {
      await failedThenCancelled(75);
      await lateCaptureKept();
      const gap = await import("@/lib/xero-refund-credit-note-gap");
      const real = await gap.readRefundCreditNoteGap({ id: h.PAYMENT, bookingId: h.BOOKING, refundedAmountCents: 15_000 });
      expect(real).toMatchObject({ cashRefundCents: 15_000, coveredCents: 0 });
      const { cardMoneyForCancelledBooking } = await import("@/lib/xero-cancelled-booking-invoice");
      const captures = [{ paymentIntentId: INTENT, netCents: 5_000, refundedCents: 15_000 }, { paymentIntentId: "pi_race1294_late", netCents: 20_000, refundedCents: 0 }];
      const payment = { id: h.PAYMENT, bookingId: h.BOOKING, amountCents: 40_000, refundedAmountCents: 15_000 };
      // Its note will be raised: the refund is on the invoice, the late capture is not.
      expect(await cardMoneyForCancelledBooking(payment, captures)).toEqual({ netCapturedCents: 20_000, capturesAtBuild: [{ paymentIntentId: INTENT, netCents: 20_000, refundedCents: 0 }] });
    });
  });
});
