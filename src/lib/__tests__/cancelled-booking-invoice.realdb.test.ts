/**
 * ALP-1294 (`INV-INT-058`, `INV-PAY-018`, `INV-PAY-110`): a booking cancelled
 * before it had its Xero invoice, on a real PostgreSQL.
 *
 *  1. Its invoice failed, or was being raised, when it was cancelled: Retry
 *     raises none where nothing was paid, and nobody is emailed.
 *  2. Where the cancel settled card money, the invoice and the refund's note end
 *     with Xero's bank and income both at what the club kept, however the note
 *     stands, and asking again adds nothing.
 *  3. The same where a paid change left the first invoice short, and that
 *     shortfall's invoice (`INV-PAY-191`) is in Xero, was refused, or never was.
 *  4. A link's save that loses its wait for `lock(1)` never makes a second
 *     invoice, payment or email.
 *
 * REAL: the member's cancel, the enqueues, both workers, the officer's Retry and
 * the nightly self-heal. FAKED: Xero (`XeroFake`), Stripe, and the email Xero is
 * asked to send. Ordinary Vitest runs skip the file. It owns its `race-1294-` rows.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { unansweredCreatesHarness } from "./support/unanswered-creates-harness";

/** The officers' Xero alert email. Who holds a claim to send it, and what is owed, are the app's own. */
const syncAlert = vi.hoisted(() => vi.fn());
vi.mock("@/lib/email", async (actual) => ({ ...((await actual()) as object), sendAdminXeroSyncErrorAlert: syncAlert }));
const SENT = { deliveryAllowed: true, recipients: 1, sent: 1, queuedForRetry: 0, notDelivered: 0, failedBeforeLogged: 0 };
const NOBODY = { ...SENT, recipients: 0, sent: 0 };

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
/** The refunds Stripe made, which it lists when it is asked. */
const stripe = vi.hoisted(() => ({ refunds: [] as Array<{ payment_intent: string }> }));
vi.mock("@/lib/stripe", async (actual) => ({
  ...((await actual()) as object),
  processRefund: async (asked: { amountCents: number; paymentIntentId: string; metadata?: object }) => {
    const refund = { id: `re_race1294_${stripe.refunds.length + 1}`, object: "refund", status: "succeeded", amount: asked.amountCents, payment_intent: asked.paymentIntentId, charge: "ch_1294", currency: "nzd", reason: null, created: Math.floor(Date.now() / 1000), metadata: asked.metadata ?? {} };
    stripe.refunds.push(refund);
    return refund;
  },
  listRefundsForPaymentIntent: async (intent: string) => stripe.refunds.filter((refund) => refund.payment_intent === intent),
  cancelPaymentIntentIfCancellable: async (id: string) => ({ paymentIntent: { id, status: "canceled" }, canceled: true }),
}));
/** The one budget a wait for `lock(1)` runs on, so a test can let it run out in a moment. */
const wait = vi.hoisted(() => ({ budget: { maxWait: 10_000, timeout: 30_000 } }));
/** What runs the moment the invoice's link has committed, as a cancel that waited for its `lock(1)` does. */
const link = vi.hoisted(() => ({ saved: null as null | (() => Promise<unknown>) }));
vi.mock("@/lib/db-transaction", async (actual) => {
  const real = (await actual()) as typeof import("@/lib/db-transaction");
  const retryOnContention: typeof real.retryOnContention = async (run, lost) => {
    const answer = await real.retryOnContention(run, lost);
    const saved = link.saved;
    link.saved = null;
    await saved?.();
    return answer;
  };
  return { ...real, LOCK1_HOLDER_TRANSACTION_BUDGET: wait.budget, retryOnContention };
});

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const INTENT = "pi_race1294";
let h: ReturnType<typeof unansweredCreatesHarness>;

(RUN ? describe : describe.skip)("a booking cancelled before it had its Xero invoice - real PostgreSQL (ALP-1294)", { timeout: 90_000 }, () => {
  h = unansweredCreatesHarness("race-1294", process.env.CONCURRENCY_RACE_DATABASE_URL ?? "");

  beforeEach(() => {
    syncAlert.mockReset();
    syncAlert.mockResolvedValue(SENT);
  });

  afterEach(async () => {
    await h.prisma.alertCooldown.deleteMany({ where: { OR: [{ key: { contains: h.BOOKING } }, { key: "xero-sync-error" }] } });
    mail.asked = [];
    mail.beforeSend = null;
    link.saved = null;
    stripe.refunds = [];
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

  /** Runs `hook` as the member's contact is made in Xero, after the create has read the booking and before its invoice is sent. */
  async function beforeContactIsMade(hook: () => Promise<unknown>) {
    const { setXeroClientForTests } = await import("@/lib/xero-test-client-override");
    const { xero, tenantId } = h.xero.session;
    let asked = false;
    const accountingApi = new Proxy(xero.accountingApi, {
      get(api, name, receiver) {
        const method: unknown = Reflect.get(api, name, receiver);
        if (name !== "createContacts" || typeof method !== "function") return method;
        return async (...args: unknown[]) => {
          if (!asked) {
            asked = true;
            await hook();
          }
          return Reflect.apply(method, api, args) as unknown;
        };
      },
    });
    setXeroClientForTests({ xero: new Proxy(xero, { get: (client, name, receiver) => (name === "accountingApi" ? accountingApi : Reflect.get(client, name, receiver)) }), tenantId });
  }

  const queueInvoice = () => h.outbox.enqueueXeroBookingInvoiceOperation(h.BOOKING, { invoiceEmailDelivery: null });
  async function cancel(refundMethod: "card" | "credit" = "card") {
    const { cancelBooking } = await import("@/lib/booking-cancel");
    const answer = await cancelBooking(h.BOOKING, h.OFFICER, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, refundMethod);
    expect(answer).toMatchObject({ status: 200 });
  }
  /**
   * The cancel starts the worker on the credit note it queued and does not wait
   * for it: this does. PENDING counts too, for the worker may not have claimed
   * the note yet when the cancel returns.
   */
  const cancelWorkEnded = () => vi.waitFor(async () => expect(await h.prisma.xeroSyncOperation.findMany({
    where: { ...h.ours(), OR: [{ status: "RUNNING" }, { status: "PENDING", entityType: "CREDIT_NOTE" }] }, select: { queueType: true, status: true },
  })).toEqual([]), { timeout: 10_000 });
  const invoiceRow = () => h.prisma.xeroSyncOperation.findFirstOrThrow({ where: { ...h.ours(), queueType: "BOOKING_INVOICE" }, orderBy: { createdAt: "asc" } });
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
  /**
   * From the moment Xero has made the invoice, somebody else holds `lock(1)` for
   * longer than the save's budget. The wait is a statement PostgreSQL does not
   * give up, so a try is told it lost only once the key is free again. With
   * `every`, the budget stays too short for any try to finish.
   */
  async function lockHeldOnceMade({ every }: { every: boolean }) {
    let holder: Promise<unknown> = Promise.resolve();
    await aroundInvoiceCreate("after", firstOnly(async () => {
      await new Promise<void>((held) => {
        holder = h.prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
          held();
          await new Promise((release) => setTimeout(release, 500));
        }, { timeout: 60_000 });
      });
      wait.budget.timeout = every ? 1 : 250;
    }));
    return { ended: async () => { await holder; wait.budget.timeout = 30_000; } };
  }
  /** The invoice is in Xero, with its payment or its email, and the booking does not say so. */
  async function madeAndNotLinked(how: "card" | "bank transfer", refundPercentage = 75) {
    if (how === "card") await paidByCard(refundPercentage);
    else await h.internetBankingBooking(20_000);
    const lock = await lockHeldOnceMade({ every: true });
    await queueInvoice();
    await h.runWorkers();
    await lock.ended();
    expect(await linkedInvoice()).toBeNull();
    expect(await invoiceRow()).toMatchObject({ status: "FAILED", xeroObjectId: h.fake.snapshot().invoices[0]!.invoiceID, requestPayload: expect.objectContaining({ invoiceNamedByApp: true }), lastErrorCode: null, lastErrorMessage: expect.stringMatching(/Invoice \S+ .*is in Xero for this booking, but the database was busy.*Press Retry in background.*makes no second invoice/) });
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

  /** What the late bank transfer rules say only this payment's refund notes record (ALP-1245, `INV-PAY-192`). */
  const noteOnly = async () => {
    const { readNoteOnlyRefunds } = await import("@/lib/xero-inbound/note-only-refunds");
    return h.prisma.$transaction((tx) => readNoteOnlyRefunds(tx, h.PAYMENT));
  };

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

    it("MUTATION: queued, then cancelled before the worker came to it: Xero is not asked for anything, not even the member's contact", async () => {
      await h.internetBankingBooking(20_000);
      await queueInvoice();
      await cancel();
      await cancelWorkEnded();
      await h.runWorkers();
      expect(await invoiceRow()).toMatchObject({ status: "CANCELLED", responsePayload: { refusal: "cancelled-booking-owes-no-invoice" } });
      expect(h.fake.snapshot()).toMatchObject({ contacts: [], invoices: [] });
    });

    it("MUTATION: cancelled while the invoice is being prepared, after the create has read the booking: none is sent", async () => {
      await h.internetBankingBooking(20_000);
      let cancelled = false;
      await beforeContactIsMade(async () => {
        await cancel();
        cancelled = true;
      });
      await queueInvoice();
      await h.runWorkers();
      expect(cancelled).toBe(true);
      expect(invoices()).toEqual([]);
      expect(await invoiceRow()).toMatchObject({ status: "CANCELLED" });
    });

    it("MUTATION: another run links the invoice while this one, whose row was reset, is still preparing: no second is sent", async () => {
      await h.internetBankingBooking(20_000);
      let made = "";
      await beforeContactIsMade(async () => {
        made = h.fake.createInvoice("another-run", h.fake.createContact("another-run-contact", "Una Swered").contactID, 20_000).invoiceID;
        await h.prisma.payment.update({ where: { id: h.PAYMENT }, data: { xeroInvoiceId: made, xeroInvoiceNumber: "INV-0001" } });
      });
      await queueInvoice();
      await h.runWorkers();
      expect(h.invoiceCents()).toEqual([20_000]);
      expect(await linkedInvoice()).toBe(made);
      expect(await invoiceRow()).toMatchObject({ status: "SUCCEEDED", xeroObjectId: made });
    });

    it("MUTATION: cancelled while Xero is making the invoice: it is not emailed, and all of it is one task for the treasurer", async () => {
      await h.internetBankingBooking(20_000);
      await aroundInvoiceCreate("before", firstOnly(() => cancel()));
      await queueInvoice();
      await h.runWorkers();
      expect(invoices()).toEqual([{ totalCents: 20_000, amountDueCents: 20_000, status: "AUTHORISED" }]);
      expect(mail.asked).toEqual([]);
      expect(await tasks()).toMatchObject([{ status: "FAILED", replayable: false, lastErrorCode: "PRIMARY_INVOICE_OVERBILLED", lastErrorMessage: expect.stringMatching(/cancelled before the app had finished raising its primary Xero invoice.*\$200\.00 still due.*Void the invoice/), requestPayload: expect.objectContaining({ stillDueCents: 20_000, bookingCancelled: true }) }]);
      expect(await invoiceRow()).toMatchObject({ status: "SUCCEEDED" });
      await queueInvoice();
      await h.runWorkers();
      expect(await tasks()).toHaveLength(1);
      await h.nothingWaiting();
    });

    it("MUTATION: re-priced and then cancelled while Xero is making the invoice: no difference is billed or asked about, only what is due", async () => {
      await h.internetBankingBooking(20_000);
      await aroundInvoiceCreate("before", firstOnly(async () => {
        await h.reprice(30_000);
        await cancel();
      }));
      await queueInvoice();
      await h.runWorkers();
      expect((await tasks()).map((task) => task.lastErrorCode)).toEqual(["PRIMARY_INVOICE_OVERBILLED"]);
      expect(h.invoiceCents()).toEqual([20_000]);
      // The way back in for an invoice already linked asks nothing more either.
      await h.prisma.xeroSyncOperation.update({ where: { id: (await invoiceRow()).id }, data: { status: "FAILED" } });
      await retryInvoice();
      expect(await tasks()).toHaveLength(1);
      expect(h.invoiceCents()).toEqual([20_000]);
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
      // The card's own refund is on the invoice through its refund record, so the note-only reading must not hold it as well.
      expect(await noteOnly()).toMatchObject({ cents: 0 });
      // The link says the invoice received the whole capture, so a refund of it is one a note may answer.
      expect((await invoiceRow()).requestPayload).toMatchObject({ primaryInvoiceBilledFee: { primaryInvoiceCashCents: 20_000, paymentIntentIdsRecordedAtLink: [INTENT], paymentIntentIdsRefundedAtBuild: [] } });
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
      expect(await noteOnly()).toMatchObject({ cents: 0 });
      expect(books()).toEqual({ bank: 5_000, income: 5_000 });
      await askingAgainAddsNothing();
    });

    it("beside what only a note records (ALP-1245): 50 dollars given back with a hand-made note and no card refund are on the invoice once, and the 150 kept is what Xero shows", async () => {
      await failedThenCancelled(0);
      const note = h.fake.createCreditNote("note-only", h.contact(), 5_000).creditNoteID;
      h.fake.payCreditNote("note-only-refund", note, 5_000);
      await h.prisma.xeroObjectLink.create({ data: { localModel: "Payment", localId: h.PAYMENT, xeroObjectType: "CREDIT_NOTE", xeroObjectId: note, xeroObjectNumber: "CN-HAND", role: "REFUND_CREDIT_NOTE", active: true, metadata: { status: "PAID", amountCents: 5_000 } } });
      await h.prisma.payment.update({ where: { id: h.PAYMENT }, data: { status: "PARTIALLY_REFUNDED", refundedAmountCents: 5_000 } });
      expect(await noteOnly()).toEqual({ cents: 5_000, doubt: null });
      await retryInvoice();
      expect(invoices()).toEqual([{ totalCents: 20_000, amountDueCents: 0, status: "PAID" }]);
      expect(h.paymentCents()).toEqual([5_000, 20_000]);
      expect(books()).toEqual({ bank: 15_000, income: 15_000 });
      expect(await noteOnly()).toEqual({ cents: 5_000, doubt: null });
      expect(await tasks()).toEqual([]);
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

    it("MUTATION: a cancelled bank-transfer booking whose cancel settled money, with its \"No emails\" switch on: nothing is sent, and no email is listed as withheld", async () => {
      await h.internetBankingBooking(20_000);
      await h.prisma.booking.update({ where: { id: h.BOOKING }, data: { status: "CANCELLED", noEmails: true } });
      await h.prisma.bookingEvent.create({ data: { bookingId: h.BOOKING, type: "CANCELLED", snapshot: { refundMethod: "manual", refundPercentage: 0, settledAmountCents: 0 } } });
      await queueInvoice();
      await h.runWorkers();
      expect(h.invoiceCents()).toEqual([20_000]);
      expect(mail.asked).toEqual([]);
      expect(await h.prisma.emailLog.count({ where: { to: { startsWith: "race-1294" } } })).toBe(0);
    });

    it("MUTATION: 50 dollars were refunded for a price cut before the invoice existed: the invoice cannot hold all the card money, and the treasurer is told of the 50", async () => {
      await paidByCard(50);
      await xeroRefusesTheFirst();
      await queueInvoice();
      await h.runWorkers();
      // The price is cut to 150 and 50 goes back to the card; the invoice will bill the 150.
      await h.reprice(15_000);
      const [capture] = await h.prisma.paymentTransaction.findMany({ where: { paymentId: h.PAYMENT } });
      await h.prisma.paymentRefund.create({ data: { paymentId: h.PAYMENT, paymentTransactionId: capture!.id, stripeRefundId: "re_race1294_cut", stripePaymentIntentId: INTENT, amountCents: 5_000, currency: "nzd", status: "succeeded" } });
      await h.prisma.paymentTransaction.update({ where: { id: capture!.id }, data: { refundedAmountCents: 5_000, status: "PARTIALLY_REFUNDED" } });
      await h.prisma.payment.update({ where: { id: h.PAYMENT }, data: { refundedAmountCents: 5_000, status: "PARTIALLY_REFUNDED" } });
      await cancel();
      await cancelWorkEnded();
      await h.runWorkers();
      await retryInvoice();
      expect(invoices()).toEqual([{ totalCents: 15_000, amountDueCents: 0, status: "PAID" }]);
      expect(await tasks()).toMatchObject([{ lastErrorCode: "PRIMARY_INVOICE_CARD_MONEY_LEFT_OFF", lastErrorMessage: expect.stringContaining("$50.00 is not on it"), requestPayload: expect.objectContaining({ cardMoneyLeftOffCents: 5_000 }) }]);
      await queueInvoice();
      await h.runWorkers();
      expect(await tasks()).toHaveLength(1);
    });

    it("MUTATION: a change was paid for by card after the invoice was built, then the booking was cancelled: the treasurer is told of that money", async () => {
      await paidByCard(0);
      await aroundInvoiceCreate("before", firstOnly(async () => {
        const change = await h.prisma.bookingModification.create({ data: { bookingId: h.BOOKING, memberId: h.MEMBER, modificationType: "BATCH_MODIFY", previousData: {}, newData: { primaryInvoiceSettlement: { settledAgainstPrimaryInvoice: true } }, priceDiffCents: 5_000 } });
        await h.reprice(25_000);
        await h.prisma.paymentTransaction.create({ data: { paymentId: h.PAYMENT, kind: "ADDITIONAL", source: "STRIPE", amountCents: 5_000, status: "SUCCEEDED", stripePaymentIntentId: "pi_race1294_change", bookingModificationId: change.id } });
        await h.prisma.payment.update({ where: { id: h.PAYMENT }, data: { amountCents: 25_000 } });
        await cancel();
      }));
      await queueInvoice();
      await h.runWorkers();
      expect(h.invoiceCents()[0]).toBe(20_000);
      expect(await tasks()).toMatchObject([{ lastErrorCode: "PRIMARY_INVOICE_CARD_MONEY_LEFT_OFF", requestPayload: expect.objectContaining({ cardMoneyLeftOffCents: 5_000 }) }]);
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
      await cancelWorkEnded();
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
      await cancelWorkEnded();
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

  describe("account credit paid for all of it: 200 dollars, and no card", () => {
    async function paidByCredit(refundPercentage: number, lots = [20_000]) {
      await h.prisma.cancellationPolicy.create({ data: { lodgeId: h.LODGE, daysBeforeStay: 0, refundPercentage, creditRefundPercentage: refundPercentage } });
      await h.bookingOfTwoNights(h.BOOKING, 20_000, { status: "PAID" });
      await h.prisma.payment.create({ data: { id: h.PAYMENT, bookingId: h.BOOKING, amountCents: 0, creditAppliedCents: 20_000, source: "STRIPE", status: "SUCCEEDED" } });
      const contact = h.fake.createContact("race-1294-credit", "Una Swered").contactID;
      await h.prisma.member.update({ where: { id: h.MEMBER }, data: { xeroContactId: contact } });
      for (const [index, amountCents] of lots.entries()) {
        const note = h.fake.createCreditNote(`race-1294-lot-${index}`, contact, amountCents).creditNoteID;
        await h.prisma.memberCredit.create({ data: { memberId: h.MEMBER, amountCents, type: "CANCELLATION_REFUND", description: "Refunded", xeroCreditNoteId: note, createdAt: new Date(Date.now() - 86_400_000) } });
      }
      await h.prisma.memberCredit.create({ data: { memberId: h.MEMBER, amountCents: -20_000, type: "BOOKING_APPLIED", description: "Applied", appliedToBookingId: h.BOOKING } });
    }
    const balance = async () => (await h.prisma.memberCredit.aggregate({ where: { memberId: h.MEMBER }, _sum: { amountCents: true } }))._sum.amountCents;
    /** The one task: all 200 dollars are due on the invoice, and what the treasurer does with them. */
    const taskSays = (words: RegExp) => [{ status: "FAILED", replayable: false, lastErrorCode: "PRIMARY_INVOICE_OVERBILLED", lastErrorMessage: expect.stringMatching(words), requestPayload: expect.objectContaining({ stillDueCents: 20_000, bookingCancelled: true }) }];
    const VOID = /Void the invoice if nothing is paid on it/;
    const HALF = /\$200\.00 still due.*kept \$100\.00 of the account credit.*do not void it.*allocate \$100\.00.*own credit note.*credit the other \$100\.00/;
    const ALL = /\$200\.00 still due.*kept \$200\.00 of the account credit.*do not void it.*allocate \$200\.00.*own credit note/;

    async function creditInvoiceFailedThenCancelled(refundPercentage: number, lots?: number[]) {
      await paidByCredit(refundPercentage, lots);
      await xeroRefusesTheFirst();
      await queueInvoice();
      await h.runWorkers();
      await cancel();
      await cancelWorkEnded();
      await h.runWorkers();
      expect(invoices()).toEqual([]);
      expect(await balance()).toBe(200 * refundPercentage);
    }

    const openCredit = () => h.fake.snapshot().creditNotes.reduce((sum, note) => sum + note.remainingCreditCents, 0);

    it.each([
      { name: "$120 and $80", back: 0, lots: [12_000, 8_000], amounts: [12_000, 8_000], alerts: 0 },
      { name: "$80 and then $120", back: 0, lots: [8_000, 12_000], amounts: [8_000, 12_000], alerts: 0 },
      { name: "one $200 note", back: 0, lots: [20_000], amounts: [20_000], alerts: 0 },
      { name: "$100 kept", back: 50, lots: [20_000], amounts: [10_000], alerts: 0 },
      { name: "$100 kept across two notes", back: 50, lots: [8_000, 12_000], amounts: [8_000, 2_000], alerts: 0 },
      { name: "$1 over across two notes", back: 50, lots: [8_000, 12_000], amounts: [8_000, 2_100], alerts: 1 },
    ])("treasurer allocates $name after Retry", async ({ back, lots, amounts, alerts }) => {
      await creditInvoiceFailedThenCancelled(back, lots);
      await retryInvoice();
      const { repairAccountCreditAllocationBusinessState } = await import("@/lib/xero-inbound/credit-note-repairs");
      const { invoices: raised, creditNotes } = h.fake.snapshot();
      const invoiceId = raised[0]!.invoiceID;
      syncAlert.mockClear();
      for (const [index, amountCents] of amounts.entries()) {
        const note = creditNotes[index]!.creditNoteID;
        h.fake.allocate(`manual-${index}`, note, invoiceId, amountCents);
        await repairAccountCreditAllocationBusinessState(note, [{ invoiceId, amountCents }]);
        expect(await balance()).toBe(back * 200);
      }
      expect(openCredit()).toBe(20_000 - amounts.reduce((sum, cents) => sum + cents, 0));
      if (alerts) expect(syncAlert).toHaveBeenCalledWith(expect.objectContaining({ errorMessage: expect.stringContaining("was increased in Xero by $1.00") }));
      // A replay of either note's sync changes nothing and tells nobody.
      for (const [index, amountCents] of amounts.entries()) await repairAccountCreditAllocationBusinessState(creditNotes[index]!.creditNoteID, [{ invoiceId, amountCents }]);
      expect(await balance()).toBe(back * 200);
      expect((await h.prisma.payment.findUniqueOrThrow({ where: { id: h.PAYMENT } })).creditAppliedCents).toBe(20_000);
      expect(await h.prisma.memberCredit.count({ where: { appliedToBookingId: h.BOOKING, type: "BOOKING_APPLIED" } })).toBe(1);
      expect(syncAlert).toHaveBeenCalledTimes(alerts);
    });

    /** What the daily Xero credit check would warn of for the booking. */
    async function dailyCheck() {
      const { reconcileXeroCreditSync } = await import("@/lib/xero-credit-sync-checker");
      const drifts: string[] = [];
      await reconcileXeroCreditSync(CLUB_FORMAT_TEST, {
        minRecheckIntervalMs: 0,
        readInvoiceCreditAllocation: async (invoiceId) => {
          const notes = h.fake.snapshot().allocations.filter((one) => one.invoiceID === invoiceId).map(({ creditNoteID, amountCents }) => ({ creditNoteId: creditNoteID, creditNoteNumber: null, appliedCents: amountCents }));
          return { found: true, amountCreditedCents: notes.reduce((sum, one) => sum + one.appliedCents, 0), invoiceNumber: null, notes };
        },
        sendAlert: async (report) => void drifts.push(...report.drifts.filter((one) => one.bookingId === h.BOOKING).map((one) => `${one.kind} ${one.deltaCents}`)),
      });
      return drifts;
    }

    /** The payments cron's sweep of alerts still owed. */
    async function sweep() {
      const { sweepOnceEverAlerts } = await import("@/lib/admin-alert-once-sweep");
      return sweepOnceEverAlerts(new Date());
    }
    const stillOwed = () => h.prisma.alertCooldown.count({ where: { key: { startsWith: `once-ever-owed:cancelled-booking-credit-change:${h.BOOKING}:` } } });
    /** Xero's answer for the note, read and synced by the app's own inbound sync. */
    async function appSync(note: string) {
      const { reconcileXeroCreditNote } = await import("@/lib/xero-inbound/credit-note");
      h.later(1);
      await reconcileXeroCreditNote(note);
    }
    /** The note's credit came back from an earlier booking, so the sync finds the note by that and not only by what it holds now. */
    async function cameFromABooking(note: string) {
      const earlier = `${h.BOOKING}-earlier`;
      await h.bookingOfTwoNights(earlier, 15_000, { status: "CANCELLED" });
      await h.prisma.payment.create({ data: { bookingId: earlier, amountCents: 15_000, source: "STRIPE", status: "REFUNDED" } });
      await h.prisma.memberCredit.updateMany({ where: { xeroCreditNoteId: note, type: "CANCELLATION_REFUND" }, data: { sourceBookingId: earlier } });
    }
    const toldSoFar = () => syncAlert.mock.calls.map(([alert]) => /was (reduced|increased) in Xero by (\$[\d.]+)/.exec((alert as { errorMessage: string }).errorMessage)!.slice(1).join(" "));
    /** Two daily passes, a day apart, say the same. */
    async function twoDailyPassesSay(drifts: string[]) {
      expect(await dailyCheck()).toEqual(drifts);
      h.later(24 * 60);
      expect(await dailyCheck()).toEqual(drifts);
    }

    // `INV-PAY-194`: officers are told what CHANGED in Xero after the cancel, and nothing else.
    describe("the booking was invoiced and allocated, then cancelled, and its notes are synced", () => {
      const allocationsOf = (invoiceID: string) => h.fake.snapshot().allocations.filter((allocation) => allocation.invoiceID === invoiceID);
      async function allocatedThenCancelled(refundPercentage: number, lots?: number[]) {
        await paidByCredit(refundPercentage, lots);
        await queueInvoice();
        await h.runWorkers();
        await cancel();
        await cancelWorkEnded();
        await h.runWorkers();
        return (await linkedInvoice())!;
      }
      /** Xero's answer for one note, synced as the app hears it, and what officers are told: the alert, and its lasting record. */
      async function sync(note: string) {
        syncAlert.mockClear();
        const records = () => h.prisma.auditLog.findMany({ where: { action: "xero.allocation.restored-booking-change-refused", entityId: h.BOOKING }, select: { metadata: true } });
        const before = (await records()).length;
        const targets = new Map<string, number>();
        for (const { creditNoteID, invoiceID, amountCents } of h.fake.snapshot().allocations) if (creditNoteID === note) targets.set(invoiceID, (targets.get(invoiceID) ?? 0) + amountCents);
        const { repairAccountCreditAllocationBusinessState } = await import("@/lib/xero-inbound/credit-note-repairs");
        await repairAccountCreditAllocationBusinessState(note, [...targets].map(([invoiceId, amountCents]) => ({ invoiceId, amountCents })));
        const told = toldSoFar();
        expect((await records()).length - before).toBe(told.length);
        return told;
      }
      const applied = async () => (await h.prisma.payment.findUniqueOrThrow({ where: { id: h.PAYMENT } })).creditAppliedCents;
      /** Neither the member's balance nor the credit the payment says was applied has moved. */
      const nothingMoved = async (balanceCents: number, appliedCents = 20_000) => expect({ balance: await balance(), applied: await applied() }).toEqual({ balance: balanceCents, applied: appliedCents });
      /** An officer changes the note's allocation in Xero to `cents`: Xero has no edit, so it is removed and made again. */
      function reallocate(note: string, invoiceId: string, cents: number) {
        for (const allocation of allocationsOf(invoiceId).filter((one) => one.creditNoteID === note)) h.fake.removeAllocation(allocation.allocationID);
        if (cents > 0) h.fake.allocate(`race-1294-again-${note}-${cents}`, note, invoiceId, cents);
      }

      /**
       * A 200 dollar booking, 150 paid by `how` and 50 with account credit from a 150 dollar note, which
       * leaves the member 100: invoiced, with the 50 allocated. The policy gives back `back` percent. Returns the note.
       */
      async function partCreditAllocated(how: "card" | "bank transfer", back: number) {
        if (how === "card") await paidByCard(back);
        else {
          await h.prisma.cancellationPolicy.create({ data: { lodgeId: h.LODGE, daysBeforeStay: 0, refundPercentage: back } });
          await h.internetBankingBooking(20_000);
        }
        await h.prisma.cancellationPolicy.updateMany({ where: { lodgeId: h.LODGE }, data: { creditRefundPercentage: back } });
        await h.prisma.payment.update({ where: { id: h.PAYMENT }, data: { amountCents: 15_000, creditAppliedCents: 5_000, transactions: { updateMany: { where: {}, data: { amountCents: 15_000 } } } } });
        const contact = h.fake.createContact("race-1294-credit", "Una Swered").contactID;
        await h.prisma.member.update({ where: { id: h.MEMBER }, data: { xeroContactId: contact } });
        const note = h.fake.createCreditNote("race-1294-lot", contact, 15_000).creditNoteID;
        await h.prisma.memberCredit.create({ data: { memberId: h.MEMBER, amountCents: 15_000, type: "CANCELLATION_REFUND", description: "Refunded", xeroCreditNoteId: note, createdAt: new Date(Date.now() - 86_400_000) } });
        await h.prisma.memberCredit.create({ data: { memberId: h.MEMBER, amountCents: -5_000, type: "BOOKING_APPLIED", description: "Applied", appliedToBookingId: h.BOOKING } });
        await queueInvoice();
        await h.runWorkers();
        const invoice = (await linkedInvoice())!;
        if (how === "bank transfer") {
          await h.outbox.enqueueXeroAppliedCreditAllocationOperation(h.BOOKING);
          await h.runWorkers();
          await h.memberPays(invoice, 15_000);
        }
        expect(invoices()).toEqual([{ totalCents: 20_000, amountDueCents: 0, status: "PAID" }]);
        expect(allocationsOf(invoice)).toMatchObject([{ creditNoteID: note, amountCents: 5_000 }]);
        expect(await h.prisma.payment.findUniqueOrThrow({ where: { id: h.PAYMENT } })).toMatchObject({ status: "SUCCEEDED", creditAppliedCents: 5_000 });
        return note;
      }
      async function cancelledAndSettled() {
        await cancel();
        await cancelWorkEnded();
        await h.runWorkers();
      }

      /** The shared transport has no removal of an allocation, which only the app's own give-back asks for. */
      async function xeroRemovesAllocations() {
        const { setXeroClientForTests } = await import("@/lib/xero-test-client-override");
        const { xero, tenantId } = h.xero.session;
        const deleteCreditNoteAllocations = async (_tenant: string, _note: string, allocationId: string) => { h.fake.removeAllocation(allocationId); return { body: {} }; };
        const accountingApi = new Proxy(xero.accountingApi, { get: (api, name, receiver): unknown => (name === "deleteCreditNoteAllocations" ? deleteCreditNoteAllocations : Reflect.get(api, name, receiver)) });
        setXeroClientForTests({ xero: new Proxy(xero, { get: (client, name, receiver): unknown => (name === "accountingApi" ? accountingApi : Reflect.get(client, name, receiver)) }), tenantId });
      }

      it.each([0, 50, 100])("MUTATION: nothing changed in Xero, synced twice, %i percent back: nobody is told anything", async (back) => {
        const invoice = await allocatedThenCancelled(back);
        const note = allocationsOf(invoice)[0]!.creditNoteID;
        expect(await sync(note)).toEqual([]);
        expect(await sync(note)).toEqual([]);
        await nothingMoved(back * 200);
      });

      it("nothing changed for a booking paid by card and credit, 50% back, nor once the rest of the same note pays for another booking", async () => {
        const note = await partCreditAllocated("card", 50);
        await cancelledAndSettled();
        const afterCancel = (await balance())!;
        expect(await sync(note)).toEqual([]);
        expect(await sync(note)).toEqual([]);
        await nothingMoved(afterCancel, 5_000);

        const other = `${h.BOOKING}-other`;
        await h.bookingOfTwoNights(other, 10_000, { status: "PAID" });
        await h.prisma.payment.create({ data: { bookingId: other, amountCents: 0, creditAppliedCents: 10_000, source: "STRIPE", status: "SUCCEEDED" } });
        await h.prisma.memberCredit.create({ data: { memberId: h.MEMBER, amountCents: -10_000, type: "BOOKING_APPLIED", description: "Applied", appliedToBookingId: other } });
        await h.outbox.enqueueXeroBookingInvoiceOperation(other, { invoiceEmailDelivery: null });
        await h.runWorkers();
        const second = (await h.prisma.payment.findUniqueOrThrow({ where: { bookingId: other } })).xeroInvoiceId!;
        expect(allocationsOf(second).reduce((sum, allocation) => sum + allocation.amountCents, 0)).toBe(10_000);
        expect(allocationsOf(second).map((allocation) => allocation.creditNoteID)).toContain(note);
        expect(await sync(note)).toEqual([]);
        expect(await sync(note)).toEqual([]);
        await nothingMoved(afterCancel - 10_000, 5_000);
      });

      it.each([0, 50])("MUTATION: 200 dollars cut to 150 in Xero, %i percent back: told once as a 50 dollar cut, and a second such cut is told and recorded too", async (back) => {
        const invoice = await allocatedThenCancelled(back);
        const note = allocationsOf(invoice)[0]!.creditNoteID;
        reallocate(note, invoice, 15_000);
        expect(await sync(note)).toEqual(["reduced $50.00"]);
        expect(await sync(note)).toEqual([]);
        reallocate(note, invoice, 10_000);
        expect(await sync(note)).toEqual(["reduced $50.00"]);
        await nothingMoved(back * 200);
      });

      it("MUTATION: two notes, 120 and 80 dollars, removed one after the other: each is told at its own amount", async () => {
        const invoice = await allocatedThenCancelled(0, [12_000, 8_000]);
        const [first, second] = [12_000, 8_000].map((cents) => allocationsOf(invoice).find((allocation) => allocation.amountCents === cents)!.creditNoteID);
        reallocate(first!, invoice, 0);
        expect(await sync(first!)).toEqual(["reduced $120.00"]);
        reallocate(second!, invoice, 0);
        expect(await sync(second!)).toEqual(["reduced $80.00"]);
        expect(await sync(second!)).toEqual([]);
        await nothingMoved(0);
      });

      it("the app's own removal in Xero, queued by a give-back before the cancel and run after it, is not told as an officer's", async () => {
        await paidByCredit(50);
        await queueInvoice();
        await h.runWorkers();
        const { giveBackAppliedCredit, restoreCreditFromBooking } = await import("@/lib/member-credit");
        await h.prisma.$transaction(async (tx) => {
          await giveBackAppliedCredit({ memberId: h.MEMBER, bookingId: h.BOOKING, giveBackCentsOf: () => 5_000, description: "Price cut", format: CLUB_FORMAT_TEST }, tx);
          await tx.payment.update({ where: { id: h.PAYMENT }, data: { creditAppliedCents: 15_000 } });
        });
        // A cancel is refused while that removal waits, so this order is forced here.
        await h.prisma.$transaction(async (tx) => {
          await tx.booking.update({ where: { id: h.BOOKING }, data: { status: "CANCELLED" } });
          await restoreCreditFromBooking(h.MEMBER, h.BOOKING, tx, 7_500);
        });
        const invoice = (await linkedInvoice())!;
        const note = allocationsOf(invoice)[0]!.creditNoteID;
        const before = (await balance())!;
        await xeroRemovesAllocations();
        await h.runWorkers();
        expect(allocationsOf(invoice)).toMatchObject([{ creditNoteID: note, amountCents: 15_000 }]);
        expect(await sync(note)).toEqual([]);
        expect(await sync(note)).toEqual([]);
        await nothingMoved(before, 15_000);
      });

      // ALP-1408: what else paid for the booking does not change who decided its credit.
      describe.each(["card", "bank transfer"] as const)("150 dollars were paid by %s and 50 with credit", (how) => {
        const RESTORED = { 0: 0, 50: 2_500, 100: 5_000 } as const;
        const changes = [
          { change: "unchanged", cents: 5_000, told: [] },
          { change: "cut to 30 dollars", cents: 3_000, told: ["reduced $20.00"] },
          { change: "removed", cents: 0, told: ["reduced $50.00"] },
          { change: "raised to 80 dollars", cents: 8_000, told: ["increased $30.00"] },
        ];
        it.each(([0, 50, 100] as const).flatMap((back) => changes.map((one) => ({ back, ...one }))))("$back percent back, the allocation $change in Xero: no balance moves, and only a change is told, once", async ({ back, cents, told }) => {
          const note = await partCreditAllocated(how, back);
          await cancelledAndSettled();
          const restored = await h.prisma.memberCredit.aggregate({ where: { restoredFromBookingId: h.BOOKING }, _sum: { amountCents: true } });
          expect(restored._sum.amountCents ?? 0).toBe(RESTORED[back]);
          const afterCancel = (await balance())!;
          const invoice = (await linkedInvoice())!;
          if (cents !== 5_000) {
            // Xero takes a larger allocation only once the invoice has room for it.
            if (cents > 5_000) for (const { paymentID, invoiceID } of h.fake.snapshot().payments) if (invoiceID === invoice) h.fake.deletePayment(paymentID);
            reallocate(note, invoice, cents);
          }
          expect(await sync(note)).toEqual(told);
          expect(await sync(note)).toEqual([]);
          await nothingMoved(afterCancel, 5_000);
          // The daily check does not repeat what officers were told, and still tells of what they were not.
          await twoDailyPassesSay([]);
          reallocate(note, invoice, 1_000);
          expect(await dailyCheck()).toEqual(["missing_in_xero 4000"]);
        });

        it("not cancelled: the 50 dollars go back to the member when Xero removes the allocation, and nobody is told", async () => {
          const note = await partCreditAllocated(how, 0);
          reallocate(note, (await linkedInvoice())!, 0);
          expect(await sync(note)).toEqual([]);
          await nothingMoved(15_000, 0);
        });
      });

      it("MUTATION: a group organiser's cancel, which records no decision on the joiner's booking: the allocation's removal moves no balance and is told", async () => {
        const note = await partCreditAllocated("card", 0);
        await h.prisma.booking.update({ where: { id: h.BOOKING }, data: { status: "CANCELLED", organiserSettled: true } });
        reallocate(note, (await linkedInvoice())!, 0);
        expect(await sync(note)).toEqual(["reduced $50.00"]);
        await nothingMoved(10_000, 5_000);
      });

      // ALP-1408: the daily check goes quiet when officers have been TOLD of a change, not when the app has recorded it.
      describe("the daily check, and whether officers were told", () => {
        async function fiftyApplied() {
          const note = await partCreditAllocated("card", 0);
          await cancelledAndSettled();
          syncAlert.mockClear();
          return { note, invoice: (await linkedInvoice())! };
        }

        it("MUTATION: another Xero error has used the hour's one email: the removal is told all the same, once, and then the check is quiet", async () => {
          const { note, invoice } = await fiftyApplied();
          const { notifyXeroSyncError } = await import("@/lib/xero-error-alert");
          await notifyXeroSyncError({ errorType: "another", operation: "another", errorMessage: "another" });
          expect(syncAlert).toHaveBeenCalledTimes(1);
          syncAlert.mockClear();
          reallocate(note, invoice, 0);
          await appSync(note);
          await appSync(note);
          expect(toldSoFar()).toEqual(["reduced $50.00"]);
          await twoDailyPassesSay([]);
          await nothingMoved(10_000, 5_000);
        });

        it("MUTATION: the send fails: the check speaks until the sweep has sent it, once", async () => {
          const { note, invoice } = await fiftyApplied();
          reallocate(note, invoice, 0);
          syncAlert.mockRejectedValueOnce(new Error("mail is down"));
          await appSync(note);
          expect(await dailyCheck()).toEqual(["missing_in_xero 5000"]);
          syncAlert.mockClear();
          await sweep();
          await sweep();
          expect(toldSoFar()).toEqual(["reduced $50.00"]);
          await twoDailyPassesSay([]);
        });

        it("MUTATION: nobody can receive the alert, and the sweep gives up after seven days: the check speaks throughout", async () => {
          const { note, invoice } = await fiftyApplied();
          syncAlert.mockResolvedValue(NOBODY);
          reallocate(note, invoice, 0);
          await appSync(note);
          expect(await dailyCheck()).toEqual(["missing_in_xero 5000"]);
          expect(await stillOwed()).toBe(1);
          h.later(8 * 24 * 60);
          await sweep();
          expect(await stillOwed()).toBe(0);
          syncAlert.mockResolvedValue(SENT);
          await twoDailyPassesSay(["missing_in_xero 5000"]);
        });

        it("MUTATION: credit allocated before note slices were kept, cut to 30 dollars and then removed: a told 30 never hides the 20 nobody was told of", async () => {
          const { note, invoice } = await fiftyApplied();
          await cameFromABooking(note);
          const slices = await h.prisma.memberCreditNoteAllocation.findMany({ where: { appliedToBookingId: h.BOOKING } });
          await h.prisma.xeroObjectLink.deleteMany({ where: { localId: { in: slices.map((slice) => slice.id) } } });
          await h.prisma.memberCreditNoteAllocation.deleteMany({ where: { appliedToBookingId: h.BOOKING } });
          reallocate(note, invoice, 3_000);
          await appSync(note);
          expect(toldSoFar()).toEqual([]);
          await twoDailyPassesSay(["missing_in_xero 2000"]);
          reallocate(note, invoice, 0);
          await appSync(note);
          expect(toldSoFar()).toEqual(["reduced $30.00"]);
          await twoDailyPassesSay(["missing_in_xero 5000"]);
        });

        it("MUTATION: 80 dollars applied and 50 in Xero: the missing 30 is reported while the booking is live, and still once it is cancelled", async () => {
          const note = await partCreditAllocated("card", 0);
          await h.prisma.memberCredit.updateMany({ where: { appliedToBookingId: h.BOOKING, type: "BOOKING_APPLIED" }, data: { amountCents: -8_000 } });
          expect(await dailyCheck()).toEqual(["missing_in_xero 3000"]);
          await h.prisma.booking.update({ where: { id: h.BOOKING }, data: { status: "CANCELLED" } });
          await twoDailyPassesSay(["missing_in_xero 3000"]);
          // Told of the 50 dollars alone, officers do not know of the 30.
          reallocate(note, (await linkedInvoice())!, 0);
          await appSync(note);
          expect(toldSoFar()).toEqual(["reduced $50.00"]);
          await twoDailyPassesSay(["missing_in_xero 8000"]);
        });

        it("MUTATION: removed and told, then put back, on a note whose credit has no source booking: nothing is out of step", async () => {
          const { note, invoice } = await fiftyApplied();
          reallocate(note, invoice, 0);
          await appSync(note);
          await twoDailyPassesSay([]);
          reallocate(note, invoice, 5_000);
          await appSync(note);
          await twoDailyPassesSay([]);
          expect(toldSoFar()).toEqual(["reduced $50.00"]);
        });

        it("MUTATION: removed and told, put back, then removed again with that alert lost: the first alert does not hide the second", async () => {
          const { note, invoice } = await fiftyApplied();
          await cameFromABooking(note);
          reallocate(note, invoice, 0);
          await appSync(note);
          reallocate(note, invoice, 5_000);
          await appSync(note);
          await twoDailyPassesSay([]);
          expect(toldSoFar()).toEqual(["reduced $50.00"]);
          syncAlert.mockResolvedValue(NOBODY);
          reallocate(note, invoice, 0);
          await appSync(note);
          await twoDailyPassesSay(["missing_in_xero 5000"]);
        });

        it("MUTATION: removed and told, put back, then removed again and never synced: a told removal hides it only while the app has recorded it", async () => {
          const { note, invoice } = await fiftyApplied();
          await cameFromABooking(note);
          reallocate(note, invoice, 0);
          await appSync(note);
          reallocate(note, invoice, 5_000);
          await appSync(note);
          await twoDailyPassesSay([]);
          reallocate(note, invoice, 0);
          await twoDailyPassesSay(["missing_in_xero 5000"]);
          await appSync(note);
          expect(toldSoFar()).toEqual(["reduced $50.00", "reduced $50.00"]);
          await twoDailyPassesSay([]);
          await nothingMoved(10_000, 5_000);
        });

        it("MUTATION: the same on a note whose credit has no source booking: the sync finds the cancelled booking again by its ended allocation, so the second removal is told", async () => {
          const { note, invoice } = await fiftyApplied();
          for (const cents of [0, 5_000, 0]) {
            reallocate(note, invoice, cents);
            await appSync(note);
            await appSync(note);
            await twoDailyPassesSay([]);
          }
          expect(toldSoFar()).toEqual(["reduced $50.00", "reduced $50.00"]);
          await nothingMoved(10_000, 5_000);
        });

        it("MUTATION: an allocation put back on a live booking fails the sync, and its credit and the balance stay as the removal left them", async () => {
          const note = await partCreditAllocated("card", 0);
          const invoice = (await linkedInvoice())!;
          reallocate(note, invoice, 0);
          await appSync(note);
          await nothingMoved(15_000, 0);
          reallocate(note, invoice, 5_000);
          await expect(appSync(note)).rejects.toThrow(/was put back on invoice .* in Xero after the member got the credit back/);
          await nothingMoved(15_000, 0);
          expect(await h.prisma.memberCreditNoteAllocation.count({ where: { appliedToBookingId: h.BOOKING } })).toBe(0);
          expect(syncAlert).not.toHaveBeenCalled();
        });

        it("MUTATION: 200 dollars of credit, cancelled before it was invoiced, 100 returned: the 100 kept is what Xero is compared with, alert received or not", async () => {
          await creditInvoiceFailedThenCancelled(50);
          await retryInvoice();
          const invoice = (await linkedInvoice())!;
          const note = h.fake.snapshot().creditNotes[0]!.creditNoteID;
          await cameFromABooking(note);
          syncAlert.mockClear();
          syncAlert.mockResolvedValue(NOBODY);
          reallocate(note, invoice, 10_100);
          await appSync(note);
          expect(toldSoFar()).toEqual(["increased $1.00"]);
          await twoDailyPassesSay(["excess_in_xero 100"]);
          reallocate(note, invoice, 10_000);
          await appSync(note);
          await twoDailyPassesSay([]);
          h.later(8 * 24 * 60);
          await sweep();
          expect(await stillOwed()).toBe(0);
          await twoDailyPassesSay([]);
          reallocate(note, invoice, 6_000);
          await twoDailyPassesSay(["missing_in_xero 4000"]);
          await nothingMoved(10_000);
        });

        it("MUTATION: a second change after a told one: each told once, and quiet after both; not while the first is untold", async () => {
          const { note, invoice } = await fiftyApplied();
          syncAlert.mockRejectedValueOnce(new Error("mail is down"));
          reallocate(note, invoice, 3_000);
          await appSync(note);
          syncAlert.mockClear();
          reallocate(note, invoice, 0);
          await appSync(note);
          expect(toldSoFar()).toEqual(["reduced $30.00"]);
          expect(await dailyCheck()).toEqual(["missing_in_xero 5000"]);
          await sweep();
          expect(toldSoFar()).toEqual(["reduced $30.00", "reduced $20.00"]);
          await twoDailyPassesSay([]);
        });

        it("three syncs of one removal at once: told once, a sync that lost the race waits for its retry, and quiet", async () => {
          const { note, invoice } = await fiftyApplied();
          reallocate(note, invoice, 0);
          const syncs = await Promise.allSettled([appSync(note), appSync(note), appSync(note)]);
          // ALP-1430: a sync whose record ended while it waited for the member's key records nothing and is retried.
          const waiting = syncs.flatMap((sync) => sync.status === "rejected" ? [String(sync.reason)] : []);
          expect(waiting.length).toBeLessThan(syncs.length);
          for (const reason of waiting) expect(reason).toMatch(/changed before its removal could be recorded\. Retry the sync\./);
          await appSync(note);
          expect(toldSoFar()).toEqual(["reduced $50.00"]);
          await twoDailyPassesSay([]);
          await nothingMoved(10_000, 5_000);
        });

        it("MUTATION: two notes, 120 and 80 dollars, both changed before either is synced: each told once, and quiet after both", async () => {
          const invoice = await allocatedThenCancelled(0, [12_000, 8_000]);
          syncAlert.mockClear();
          const [first, second] = [12_000, 8_000].map((cents) => allocationsOf(invoice).find((allocation) => allocation.amountCents === cents)!.creditNoteID);
          reallocate(first!, invoice, 7_000);
          reallocate(second!, invoice, 0);
          await appSync(first!);
          await appSync(second!);
          expect(toldSoFar()).toEqual(["reduced $50.00", "reduced $80.00"]);
          await twoDailyPassesSay([]);
        });
      });
    });

    // ALP-1408: with no applied row on the cancelled booking, nothing on it says whose credit the note is.
    it("MUTATION: a cancelled booking that used no account credit, whose note was allocated in Xero before the cancel: told once, no balance moves, and the note's live booking is still synced", async () => {
      const contact = h.fake.createContact("race-1294-credit", "Una Swered").contactID;
      await h.prisma.member.update({ where: { id: h.MEMBER }, data: { xeroContactId: contact } });
      const note = h.fake.createCreditNote("race-1294-lot", contact, 15_000).creditNoteID;
      await h.prisma.memberCredit.create({ data: { memberId: h.MEMBER, amountCents: 15_000, type: "CANCELLATION_REFUND", description: "Refunded", xeroCreditNoteId: note, createdAt: new Date(Date.now() - 86_400_000) } });
      const live = `${h.BOOKING}-other`;
      await h.bookingOfTwoNights(live, 10_000, { status: "PAID" });
      await h.prisma.payment.create({ data: { bookingId: live, amountCents: 0, creditAppliedCents: 10_000, source: "STRIPE", status: "SUCCEEDED" } });
      await h.prisma.memberCredit.create({ data: { memberId: h.MEMBER, amountCents: -10_000, type: "BOOKING_APPLIED", description: "Applied", appliedToBookingId: live } });
      await h.outbox.enqueueXeroBookingInvoiceOperation(live, { invoiceEmailDelivery: null });
      await h.prisma.cancellationPolicy.create({ data: { lodgeId: h.LODGE, daysBeforeStay: 0, refundPercentage: 0, creditRefundPercentage: 0 } });
      await h.internetBankingBooking(20_000);
      await queueInvoice();
      await h.runWorkers();
      const invoice = (await linkedInvoice())!;
      h.fake.allocate("race-1294-by-hand", note, invoice, 5_000);
      await h.memberPays(invoice, 15_000);
      await cancel();
      await cancelWorkEnded();
      await h.runWorkers();
      const afterCancel = (await balance())!;
      expect(await h.prisma.memberCredit.count({ where: { appliedToBookingId: h.BOOKING } })).toBe(0);
      const paidWithCredit = async () => (await h.prisma.payment.findUniqueOrThrow({ where: { bookingId: live } })).creditAppliedCents;
      const liveInvoice = (await h.prisma.payment.findUniqueOrThrow({ where: { bookingId: live } })).xeroInvoiceId;
      const liveAllocation = h.fake.snapshot().allocations.find((one) => one.invoiceID === liveInvoice)!;
      expect(liveAllocation).toMatchObject({ creditNoteID: note, amountCents: 10_000 });
      h.fake.removeAllocation(liveAllocation.allocationID);

      const { repairAccountCreditAllocationBusinessState } = await import("@/lib/xero-inbound/credit-note-repairs");
      syncAlert.mockClear();
      for (let time = 0; time < 2; time += 1) {
        await repairAccountCreditAllocationBusinessState(note, [{ invoiceId: invoice, amountCents: 5_000 }]);
        expect(syncAlert.mock.calls.map(([alert]) => (alert as { errorMessage: string }).errorMessage)).toEqual([expect.stringContaining("was increased in Xero by $50.00")]);
        // Only the live booking's 100 dollars came back.
        expect({ balance: await balance(), paidWithCredit: await paidWithCredit() }).toEqual({ balance: afterCancel + 10_000, paidWithCredit: 0 });
        expect(await h.prisma.memberCredit.count({ where: { appliedToBookingId: h.BOOKING } })).toBe(0);
      }
      expect(await h.prisma.auditLog.count({ where: { action: "xero.allocation.restored-booking-change-refused", entityId: h.BOOKING } })).toBe(1);
      expect((syncAlert.mock.calls[0]![0] as { errorMessage: string }).errorMessage).toContain("is cancelled and had used no account credit. ");
      await twoDailyPassesSay([]);
    });

    describe("a cancelled booking that used no account credit has no applied row for the daily check to find it by", () => {
      async function fiftyByHand() {
        const contact = h.fake.createContact("race-1294-credit", "Una Swered").contactID;
        await h.prisma.member.update({ where: { id: h.MEMBER }, data: { xeroContactId: contact } });
        const note = h.fake.createCreditNote("race-1294-lot", contact, 15_000).creditNoteID;
        await h.prisma.memberCredit.create({ data: { memberId: h.MEMBER, amountCents: 15_000, type: "CANCELLATION_REFUND", description: "Refunded", xeroCreditNoteId: note, createdAt: new Date(Date.now() - 86_400_000) } });
        await cameFromABooking(note);
        await h.internetBankingBooking(20_000);
        await queueInvoice();
        await h.runWorkers();
        h.fake.allocate("race-1294-by-hand", note, (await linkedInvoice())!, 5_000);
        await h.prisma.booking.update({ where: { id: h.BOOKING }, data: { status: "CANCELLED" } });
        syncAlert.mockClear();
        return note;
      }

      it("MUTATION: the send fails: the check speaks until the sweep has sent it, once", async () => {
        const note = await fiftyByHand();
        syncAlert.mockRejectedValueOnce(new Error("mail is down"));
        await appSync(note);
        expect(await dailyCheck()).toEqual(["excess_in_xero 5000"]);
        syncAlert.mockClear();
        await sweep();
        await sweep();
        expect(toldSoFar()).toEqual(["increased $50.00"]);
        await twoDailyPassesSay([]);
      });

      it("MUTATION: the sweep gives up after seven days: the check still speaks", async () => {
        const note = await fiftyByHand();
        syncAlert.mockResolvedValue(NOBODY);
        await appSync(note);
        expect(await stillOwed()).toBe(1);
        h.later(8 * 24 * 60);
        await sweep();
        expect(await stillOwed()).toBe(0);
        await twoDailyPassesSay(["excess_in_xero 5000"]);
      });
    });

    it("a live booking returns $200 in both places when Xero removes its allocation", async () => {
      await paidByCredit(0);
      await queueInvoice();
      await h.runWorkers();
      const allocation = h.fake.snapshot().allocations[0]!;
      expect(openCredit()).toBe(0);
      expect(await balance()).toBe(0);
      h.fake.removeAllocation(allocation.allocationID);
      const { repairAccountCreditAllocationBusinessState } = await import("@/lib/xero-inbound/credit-note-repairs");
      await repairAccountCreditAllocationBusinessState(allocation.creditNoteID, []);
      expect(openCredit()).toBe(20_000);
      expect(await balance()).toBe(20_000);
    });

    it("MUTATION: its invoice failed, and the cancel gave all the credit back: Retry raises nothing, closes the operation and says why", async () => {
      await creditInvoiceFailedThenCancelled(100);
      await retryInvoice();
      expect(invoices()).toEqual([]);
      expect(await invoiceRow()).toMatchObject({ status: "CANCELLED", responsePayload: { refusal: "cancelled-booking-credit-given-back", reason: expect.stringMatching(/account credit.*all of it back.*nothing is owed/) } });
      expect(await tasks()).toEqual([]);
      await askingAgainAddsNothing();
      expect(invoices()).toEqual([]);
    });

    it.each([{ refundPercentage: 50, words: HALF }, { refundPercentage: 0, words: ALL }])("MUTATION: its invoice failed, and the cancel gave $refundPercentage% back: the invoice is raised, nobody is emailed, and the treasurer is told what the club kept", async ({ refundPercentage, words }) => {
      await creditInvoiceFailedThenCancelled(refundPercentage);
      await retryInvoice();
      expect(invoices()).toEqual([{ totalCents: 20_000, amountDueCents: 20_000, status: "AUTHORISED" }]);
      expect(mail.asked).toEqual([]);
      expect(await tasks()).toMatchObject(taskSays(words));
      expect(await balance()).toBe(200 * refundPercentage);
      await askingAgainAddsNothing();
      expect(await tasks()).toHaveLength(1);
    });

    it.each([{ refundPercentage: 100, words: VOID }, { refundPercentage: 50, words: HALF }, { refundPercentage: 0, words: ALL }])("MUTATION: cancelled while Xero is making the invoice, $refundPercentage% back: the treasurer is told", async ({ refundPercentage, words }) => {
      await paidByCredit(refundPercentage);
      await aroundInvoiceCreate("before", firstOnly(() => cancel()));
      await queueInvoice();
      await h.runWorkers();
      expect(invoices()).toEqual([{ totalCents: 20_000, amountDueCents: 20_000, status: "AUTHORISED" }]);
      expect(await tasks()).toMatchObject(taskSays(words));
      await askingAgainAddsNothing();
      expect(await tasks()).toHaveLength(1);
    });

    it.each([{ refundPercentage: 100, words: VOID }, { refundPercentage: 50, words: HALF }, { refundPercentage: 0, words: ALL }])("MUTATION: Xero made the invoice, its link was lost, then it was cancelled, $refundPercentage% back: the Retry links it and the treasurer is told", async ({ refundPercentage, words }) => {
      await paidByCredit(refundPercentage);
      const lock = await lockHeldOnceMade({ every: true });
      await queueInvoice();
      await h.runWorkers();
      await lock.ended();
      expect(await linkedInvoice()).toBeNull();
      await cancel();
      await cancelWorkEnded();
      await retryInvoice();
      expect(await linkedInvoice()).toBe(h.fake.snapshot().invoices[0]!.invoiceID);
      expect(invoices()).toEqual([{ totalCents: 20_000, amountDueCents: 20_000, status: "AUTHORISED" }]);
      expect(await tasks()).toMatchObject(taskSays(words));
      await askingAgainAddsNothing();
      expect(await tasks()).toHaveLength(1);
    });

    it("not cancelled: the credit still pays the invoice, with no task", async () => {
      await paidByCredit(100);
      await queueInvoice();
      await h.runWorkers();
      expect(invoices()).toEqual([{ totalCents: 20_000, amountDueCents: 0, status: "PAID" }]);
      expect(h.allocationCents()).toEqual([20_000]);
      expect(await tasks()).toEqual([]);
    });
  });

  describe("a change of 50 dollars, paid by card, made the first invoice bill less than the booking was worth", () => {
    const CHANGE = "pi_race1294_change";
    /** The booking goes from 200 dollars to 250, and the member pays the 50 by card. */
    async function changePaid() {
      const change = await h.prisma.bookingModification.create({ data: { bookingId: h.BOOKING, memberId: h.MEMBER, modificationType: "BATCH_MODIFY", previousData: {}, newData: { primaryInvoiceSettlement: { settledAgainstPrimaryInvoice: true } }, priceDiffCents: 5_000 } });
      await h.reprice(25_000);
      await h.prisma.paymentTransaction.create({ data: { paymentId: h.PAYMENT, kind: "ADDITIONAL", source: "STRIPE", amountCents: 5_000, status: "SUCCEEDED", stripePaymentIntentId: CHANGE, bookingModificationId: change.id } });
      await h.prisma.payment.update({ where: { id: h.PAYMENT }, data: { amountCents: 25_000 } });
    }
    const shortfallRows = () => noteRows("SUPPLEMENTARY_INVOICE");
    const receipts = () => noteRows("ADDITIONAL_CAPTURE_RECEIPT");
    /** The booking is cancelled, and half of the 250 dollars goes back to the card. */
    async function cancelHalfBack() {
      await cancel();
      await cancelWorkEnded();
      await h.runWorkers();
    }

    /**
     * The change lands while Xero makes the first invoice, which is linked with its
     * shortfall queued; the run then fails before it can finish its operation.
     */
    async function firstInvoiceFailedAfterItsShortfall({ refused }: { refused: boolean }) {
      await paidByCard(50);
      await aroundInvoiceCreate("before", async (nth) => {
        if (nth === 1) await changePaid();
        else if (refused && nth === 2) throw Object.assign(new Error("Xero refused: 400 account code"), { response: { statusCode: 400 } });
      });
      await h.prisma.$executeRawUnsafe(`CREATE FUNCTION race_1294_no_end() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'race-1294: no end today'; END $$`);
      await h.prisma.$executeRawUnsafe(`CREATE TRIGGER race_1294_no_end BEFORE UPDATE ON "XeroSyncOperation" FOR EACH ROW WHEN (NEW."queueType" = 'BOOKING_INVOICE' AND NEW."status" = 'SUCCEEDED') EXECUTE FUNCTION race_1294_no_end()`);
      try {
        await queueInvoice();
        await h.runWorkers();
      } finally {
        await h.prisma.$executeRawUnsafe(`DROP TRIGGER race_1294_no_end ON "XeroSyncOperation"`);
        await h.prisma.$executeRawUnsafe(`DROP FUNCTION race_1294_no_end()`);
      }
      expect(await invoiceRow()).toMatchObject({ status: "FAILED" });
      expect(await linkedInvoice()).not.toBeNull();
    }

    it("the shortfall's invoice is in Xero with its own payment: the first invoice's Retry adds nothing, and Xero ends at the 125 dollars the club kept", async () => {
      await firstInvoiceFailedAfterItsShortfall({ refused: false });
      await cancelHalfBack();
      await retryInvoice();
      expect(await invoiceRow()).toMatchObject({ status: "SUCCEEDED" });
      expect(invoices()).toEqual([{ totalCents: 20_000, amountDueCents: 0, status: "PAID" }, { totalCents: 5_000, amountDueCents: 0, status: "PAID" }]);
      expect(h.noteCents()).toEqual([12_500]);
      expect(books()).toEqual({ bank: 12_500, income: 12_500 });
      expect(await tasks()).toEqual([]);
      await askingAgainAddsNothing();
    });

    it("Xero refused the shortfall's invoice: the first invoice's Retry raises no other, and the change's 50 dollars stay on a failed operation an officer sees", async () => {
      await firstInvoiceFailedAfterItsShortfall({ refused: true });
      await cancelHalfBack();
      await retryInvoice();
      expect(await invoiceRow()).toMatchObject({ status: "SUCCEEDED" });
      expect(invoices()).toEqual([{ totalCents: 20_000, amountDueCents: 0, status: "PAID" }]);
      expect(h.noteCents()).toEqual([12_500]);
      // 75 here, and the 50 that neither the refused invoice nor its payment brought in: the 125 the club kept.
      expect(books()).toEqual({ bank: 7_500, income: 7_500 });
      expect(await shortfallRows()).toMatchObject([{ status: "FAILED", requestPayload: expect.objectContaining({ primaryInvoiceGap: true, priceDiffCents: 5_000 }) }]);
      expect(await receipts()).toMatchObject([{ status: "FAILED", responsePayload: { refused: "gap-invoice-not-in-xero" } }]);
      await askingAgainAddsNothing();
    });

    it("MUTATION: the shortfall's invoice was withdrawn unsent: a Retry after the cancel does not queue it again, and the failed payment operation still asks for the 50 dollars", async () => {
      await firstInvoiceFailedAfterItsShortfall({ refused: true });
      const [row] = await shortfallRows();
      await h.prisma.xeroSyncOperation.update({ where: { id: row!.id }, data: { status: "CANCELLED" } });
      await cancelHalfBack();
      await retryInvoice();
      expect(await shortfallRows()).toMatchObject([{ status: "CANCELLED" }]);
      expect(invoices()).toEqual([{ totalCents: 20_000, amountDueCents: 0, status: "PAID" }]);
      expect(books()).toEqual({ bank: 7_500, income: 7_500 });
      expect(await receipts()).toMatchObject([{ status: "FAILED" }]);
      expect(await tasks()).toEqual([]);
      await askingAgainAddsNothing();
    });

    it.each([
      { paid: true, told: "the treasurer is told of the 50 dollars, once" },
      { paid: false, told: "nothing is owed for it, so nobody is told" },
    ])("MUTATION: the run died before it queued the shortfall's invoice, whose change was paid ($paid): a Retry after the cancel bills nothing, and $told", async ({ paid }) => {
      await firstInvoiceFailedAfterItsShortfall({ refused: true });
      // What that run leaves where it dies just after the link: neither the shortfall's invoice nor the payment's receipt.
      await h.prisma.xeroSyncOperation.deleteMany({ where: { ...h.ours(), queueType: { in: ["SUPPLEMENTARY_INVOICE", "ADDITIONAL_CAPTURE_RECEIPT"] } } });
      if (!paid) {
        await h.prisma.paymentTransaction.updateMany({ where: { stripePaymentIntentId: CHANGE }, data: { status: "FAILED" } });
        await h.prisma.payment.update({ where: { id: h.PAYMENT }, data: { amountCents: 20_000 } });
      }
      await cancelHalfBack();
      await retryInvoice();
      expect(await invoiceRow()).toMatchObject({ status: "SUCCEEDED" });
      expect(await shortfallRows()).toEqual([]);
      expect(invoices()).toEqual([{ totalCents: 20_000, amountDueCents: 0, status: "PAID" }]);
      // Paid: 75 here and the 50 told, the 125 the club kept. Unpaid: half of the 200.
      expect(books()).toEqual(paid ? { bank: 7_500, income: 7_500 } : { bank: 10_000, income: 10_000 });
      expect(await tasks()).toMatchObject(paid ? [{ lastErrorCode: "PRIMARY_INVOICE_CARD_MONEY_LEFT_OFF", requestPayload: expect.objectContaining({ cardMoneyLeftOffCents: 5_000 }) }] : []);
      await askingAgainAddsNothing();
      expect(await tasks()).toHaveLength(paid ? 1 : 0);
    });

    it.each([
      { name: "none of the change's payment is recorded", gapCents: 5_000, told: 5_000 },
      { name: "the shortfall was smaller than that payment", gapCents: 3_000, told: 3_000 },
      { name: "the first invoice took 20 dollars of it", gapCents: 5_000, partCents: 2_000, told: 3_000 },
      { name: "it came after the cancel, so it has an invoice of its own", gapCents: 5_000, late: true, told: 0 },
      { name: "the shortfall has its invoice", gapCents: 5_000, queueOperationId: "gap", told: 0 },
      { name: "the shortfall has its task", gapCents: 5_000, reviewOperationId: "task", told: 0 },
      { name: "the booking is not cancelled", gapCents: 5_000, bookingStatus: "PAID" as const, told: 0 },
      { name: "the invoice did not fall short", gapCents: 0, told: 0 },
    ])("MUTATION: what the treasurer is told of a shortfall never billed: $name", async ({ gapCents, partCents, late, bookingStatus = "CANCELLED" as const, queueOperationId = null, reviewOperationId = null, told }) => {
      const { persistPrimaryInvoiceLink } = await import("@/lib/xero-primary-invoice-fee-gap");
      await paidByCard(50);
      const { queueOperationId: operationId } = await queueInvoice();
      await changePaid();
      const xeroInvoiceId = "race-1294-shortfall";
      const billedTotalCents = 20_000 + (partCents ?? 0);
      await persistPrimaryInvoiceLink({
        operationId: operationId!, paymentId: h.PAYMENT, xeroInvoiceNumber: null,
        billed: { xeroInvoiceId, billedTotalCents, billedChangeFeeCents: 0 },
        built: {
          worthCents: 25_000, lineTotalCents: billedTotalCents,
          capturesAtBuild: [{ paymentIntentId: INTENT, netCents: 20_000 }, { paymentIntentId: CHANGE, netCents: 5_000 }],
        },
        primaryInvoiceCashCents: billedTotalCents, primaryInvoiceAttemptedCashCents: billedTotalCents,
      });
      await h.prisma.booking.update({ where: { id: h.BOOKING }, data: { status: bookingStatus } });
      if (late) await h.prisma.paymentRecoveryOperation.create({ data: { type: "CANCEL_PAYMENT_INTENT", status: "SUCCEEDED", bookingId: h.BOOKING, paymentId: h.PAYMENT, paymentIntentId: CHANGE, amountCents: 5_000, idempotencyKey: `race-1294-cancel-${CHANGE}` } });
      const { tellOfShortfallNotBilled } = await import("@/lib/xero-cancelled-booking-invoice");
      await tellOfShortfallNotBilled({ gapCents, queueOperationId, reviewOperationId }, { bookingId: h.BOOKING, paymentId: h.PAYMENT, xeroInvoiceId });
      expect((await tasks()).map((task) => (task.requestPayload as { cardMoneyLeftOffCents?: number }).cardMoneyLeftOffCents)).toEqual(told ? [told] : []);
    });

    it("MUTATION: the cancel commits between the link and the shortfall's check: no shortfall is billed, and the treasurer is told of the 50 dollars", async () => {
      await paidByCard(50);
      await aroundInvoiceCreate("before", firstOnly(changePaid));
      link.saved = cancel;
      await queueInvoice();
      await h.runWorkers();
      await cancelWorkEnded();
      await h.runWorkers();
      expect(await invoiceRow()).toMatchObject({ status: "SUCCEEDED" });
      expect(invoices()).toEqual([{ totalCents: 20_000, amountDueCents: 0, status: "PAID" }]);
      expect(h.noteCents()).toEqual([12_500]);
      expect(books()).toEqual({ bank: 7_500, income: 7_500 });
      expect([...(await shortfallRows()), ...(await receipts())]).toEqual([]);
      expect(await tasks()).toMatchObject([{ lastErrorCode: "PRIMARY_INVOICE_CARD_MONEY_LEFT_OFF", requestPayload: expect.objectContaining({ cardMoneyLeftOffCents: 5_000 }) }]);
      await askingAgainAddsNothing();
      expect(await tasks()).toHaveLength(1);
    });

    it("MUTATION: Xero never had the first invoice: the Retry bills all 250 dollars on it, both payments are on it, and there is no shortfall", async () => {
      await paidByCard(50);
      await xeroRefusesTheFirst();
      await queueInvoice();
      await h.runWorkers();
      await changePaid();
      await cancelHalfBack();
      await retryInvoice();
      expect(invoices()).toEqual([{ totalCents: 25_000, amountDueCents: 0, status: "PAID" }]);
      expect(h.noteCents()).toEqual([12_500]);
      expect(books()).toEqual({ bank: 12_500, income: 12_500 });
      expect((await invoiceRow()).requestPayload).toMatchObject({ primaryInvoiceBilledFee: { primaryInvoiceCashCents: 25_000, paymentIntentIdsRecordedAtLink: [INTENT, CHANGE] } });
      expect([...(await shortfallRows()), ...(await receipts()), ...(await tasks())]).toEqual([]);
      await askingAgainAddsNothing();
    });

    it("MUTATION: Xero made the first invoice and its link was lost: the Retry after the cancel links it, no shortfall is billed, and the treasurer is told of the 50 dollars", async () => {
      await madeAndNotLinked("card", 50);
      await changePaid();
      await cancelHalfBack();
      await retryInvoice();
      expect(invoices()).toEqual([{ totalCents: 20_000, amountDueCents: 0, status: "PAID" }]);
      expect(h.noteCents()).toEqual([12_500]);
      // 75 here and the 50 the treasurer is asked to put right: the 125 the club kept.
      expect(books()).toEqual({ bank: 7_500, income: 7_500 });
      expect(await tasks()).toMatchObject([{ lastErrorCode: "PRIMARY_INVOICE_CARD_MONEY_LEFT_OFF", requestPayload: expect.objectContaining({ cardMoneyLeftOffCents: 5_000 }) }]);
      expect([...(await shortfallRows()), ...(await receipts())]).toEqual([]);
      await askingAgainAddsNothing();
    });
  });

  describe("money captured after the cancel", () => {
    /** The refund's note, voided in Xero with no officer's answer yet, as an inbound sync leaves it. */
    const voidedNote = () => h.prisma.xeroObjectLink.create({ data: { localModel: "Payment", localId: h.PAYMENT, xeroObjectType: "CREDIT_NOTE", xeroObjectId: "race-1294-voided", xeroObjectNumber: "CN-1294", role: "REFUND_CREDIT_NOTE", active: false, metadata: { status: "VOIDED", amountCents: 15_000, watermarkCents: 15_000 } } });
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

    it("MUTATION: an older duplicate's refund stays off the invoice when the winning capture has its own refund", async () => {
      const { buildDuplicateCaptureRefundRecoveryIdempotencyKey } = await import("@/lib/payment-recovery-keys");
      const { resolveRefundNoteEligibleCash } = await import("@/lib/refund-note-eligible-cash");
      await failedThenCancelled(75);
      const intent = "pi_race1294_duplicate";
      const original = await h.prisma.paymentTransaction.findFirstOrThrow({ where: { stripePaymentIntentId: INTENT } });
      const duplicate = await h.prisma.paymentTransaction.create({ data: { paymentId: h.PAYMENT, kind: "PRIMARY", source: "STRIPE", status: "REFUNDED", stripePaymentIntentId: intent, amountCents: 20_000, refundedAmountCents: 20_000, createdAt: new Date(original.createdAt.getTime() - 1000) } });
      await h.prisma.paymentRecoveryOperation.create({ data: { type: "REFUND_SUPERSEDED_PAYMENT", status: "SUCCEEDED", bookingId: h.BOOKING, paymentId: h.PAYMENT, paymentIntentId: intent, amountCents: 20_000, idempotencyKey: buildDuplicateCaptureRefundRecoveryIdempotencyKey(h.BOOKING, intent) } });
      await h.prisma.paymentRefund.create({ data: { paymentId: h.PAYMENT, paymentTransactionId: duplicate.id, stripeRefundId: "re_race1294_duplicate", stripePaymentIntentId: intent, amountCents: 20_000, currency: "nzd" } });
      const payment = await h.prisma.payment.update({ where: { id: h.PAYMENT }, data: { amountCents: 40_000, refundedAmountCents: 35_000 } });
      expect(await resolveRefundNoteEligibleCash(payment)).toMatchObject({ eligibleCashCents: 15_000, neverReceivedPaymentIntentIds: [intent] });
      await retryInvoice();
      expect(await resolveRefundNoteEligibleCash(payment)).toMatchObject({ eligibleCashCents: 15_000, neverReceivedPaymentIntentIds: [intent] });
      expect(h.noteCents()).toEqual([15_000]);
      expect(books()).toEqual({ bank: 5_000, income: 5_000 });
    });

    it("MUTATION: a refund of a separately recorded late capture adds no money to the first invoice", async () => {
      const { KEPT_LATE_CAPTURE_INVOICE_ROLE } = await import("@/lib/late-capture-kept-xero-rules");
      const { cardMoneyForCancelledBooking } = await import("@/lib/xero-cancelled-booking-invoice");
      const { readRefundCreditNoteGap } = await import("@/lib/xero-refund-credit-note-gap");
      await failedThenCancelled(75);
      await lateCaptureKept();
      const intent = "pi_race1294_late";
      const task = await h.prisma.manualRefundTask.create({ data: { bookingId: h.BOOKING, paymentId: h.PAYMENT, amountCents: 20_000, kind: "DELETED_BOOKING_LATE_CAPTURE", status: "DISMISSED", reason: "Late capture kept", lateCaptureApprovalIntentId: intent } });
      await h.prisma.xeroObjectLink.create({ data: { localModel: "ManualRefundTask", localId: task.id, xeroObjectType: "INVOICE", role: KEPT_LATE_CAPTURE_INVOICE_ROLE, xeroObjectId: "race-1294-kept", active: true, metadata: { amountCents: 20_000 } } });
      const capture = await h.prisma.paymentTransaction.update({ where: { stripePaymentIntentId: intent }, data: { status: "PARTIALLY_REFUNDED", refundedAmountCents: 10_000 } });
      await h.prisma.paymentRefund.create({ data: { paymentId: h.PAYMENT, paymentTransactionId: capture.id, stripeRefundId: "re_race1294_late", stripePaymentIntentId: intent, amountCents: 10_000, currency: "nzd" } });
      const payment = await h.prisma.payment.update({ where: { id: h.PAYMENT }, data: { refundedAmountCents: 25_000, status: "PARTIALLY_REFUNDED" } });
      expect(await readRefundCreditNoteGap(payment)).toMatchObject({ cashRefundCents: 25_000 });
      expect(await cardMoneyForCancelledBooking(payment, [{ paymentIntentId: INTENT, netCents: 5_000, refundedCents: 15_000 }, { paymentIntentId: intent, netCents: 10_000, refundedCents: 10_000 }])).toMatchObject({ netCapturedCents: 20_000 });
    });

    it("MUTATION: beside a refund whose note was voided: neither that refund nor the late money is put on the invoice", async () => {
      await failedThenCancelled(75);
      await lateCaptureKept();
      const { cardMoneyForCancelledBooking } = await import("@/lib/xero-cancelled-booking-invoice");
      const captures = [{ paymentIntentId: INTENT, netCents: 5_000, refundedCents: 15_000 }, { paymentIntentId: "pi_race1294_late", netCents: 20_000, refundedCents: 0 }];
      const payment = { id: h.PAYMENT, bookingId: h.BOOKING, amountCents: 40_000, refundedAmountCents: 15_000 };
      // Its note will be raised: the refund is on the invoice, the late capture is not.
      expect(await cardMoneyForCancelledBooking(payment, captures)).toEqual({ netCapturedCents: 20_000, capturesAtBuild: [{ paymentIntentId: INTENT, netCents: 20_000, refundedCents: 0 }] });
      await voidedNote();
      expect(await cardMoneyForCancelledBooking(payment, captures)).toEqual({ netCapturedCents: 5_000, capturesAtBuild: [{ paymentIntentId: INTENT, netCents: 5_000, refundedCents: 15_000 }] });
      // The same once an officer has closed that refund with no note.
      const answered = { status: "VOIDED", amountCents: 15_000, watermarkCents: 15_000, bankRefundVoid: { outcome: "none-needed", at: new Date().toISOString(), note: "Paid outside Xero" } };
      await h.prisma.xeroObjectLink.updateMany({ where: { xeroObjectId: "race-1294-voided" }, data: { metadata: answered } });
      const { readRefundCreditNoteGap } = await import("@/lib/xero-refund-credit-note-gap");
      expect(await readRefundCreditNoteGap(payment)).toMatchObject({ noneNeededCents: 15_000, awaitingOfficerCents: 0 });
      expect(await cardMoneyForCancelledBooking(payment, captures)).toMatchObject({ netCapturedCents: 5_000 });
      await retryInvoice();
      expect(h.paymentCents()).toEqual([5_000]);
      expect(h.noteCents()).toEqual([]);
      expect(await tasks()).toMatchObject([{ lastErrorCode: "PRIMARY_INVOICE_OVERBILLED", requestPayload: expect.objectContaining({ stillDueCents: 15_000 }) }]);
      await nightly();
      expect(h.noteCents()).toEqual([]);
    });
  });

  describe("the save of the link loses its wait for lock(1)", () => {
    /** One invoice, linked, with one card payment or one email, and nothing left on the row that names it. */
    async function madeOnce(how: "card" | "bank transfer") {
      expect(h.invoiceCents()).toEqual([20_000]);
      expect(h.paymentCents()).toEqual(how === "card" ? [20_000] : []);
      expect(mail.asked).toHaveLength(how === "card" ? 0 : 1);
      expect(await linkedInvoice()).toBe(h.fake.snapshot().invoices[0]!.invoiceID);
      const row = await invoiceRow();
      expect(row).toMatchObject({ status: "SUCCEEDED" });
      expect(row.requestPayload).not.toHaveProperty("invoiceNamedByApp");
    }

    it.each(["card", "bank transfer"] as const)("MUTATION: every try is lost and Xero has forgotten the request (%s): the Retry links the invoice already made, with one payment and one email", async (how) => {
      await madeAndNotLinked(how);
      await retryInvoice();
      await madeOnce(how);
      expect(await tasks()).toEqual([]);
      await h.nothingWaiting();
    });

    it("MUTATION: only the first try is lost: the save alone is tried again, and nobody has to press anything", async () => {
      await paidByCard(75);
      const { default: logger } = await import("@/lib/logger");
      const said = vi.spyOn(logger, "warn");
      const lock = await lockHeldOnceMade({ every: false });
      await queueInvoice();
      await h.runWorkers();
      await lock.ended();
      expect(said.mock.calls.filter(([, message]) => String(message).includes("lost its wait for a lock"))).toHaveLength(1);
      said.mockRestore();
      await madeOnce("card");
    });

    it("MUTATION: the booking is cancelled before that Retry: the invoice is linked, not sent again, and all of it is one task", async () => {
      await madeAndNotLinked("bank transfer");
      await cancel();
      await cancelWorkEnded();
      await retryInvoice();
      await madeOnce("bank transfer");
      expect(await tasks()).toMatchObject([{ lastErrorCode: "PRIMARY_INVOICE_OVERBILLED", requestPayload: expect.objectContaining({ stillDueCents: 20_000 }) }]);
      await queueInvoice();
      await h.runWorkers();
      expect(await tasks()).toHaveLength(1);
      await h.nothingWaiting();
    });

    it("the outbox takes the row back to its queue: its next run links the invoice already made", async () => {
      await madeAndNotLinked("card");
      const { id } = await invoiceRow();
      const { returnOutboxRowToPending } = await import("@/lib/xero-outbox-pending-request");
      const returned = await returnOutboxRowToPending({
        operationId: id, where: { status: "FAILED" }, data: { startedAt: null, completedAt: null, lastErrorCode: null, lastErrorMessage: null },
        request: { keep: true, fallback: { queueType: "BOOKING_INVOICE", bookingId: h.BOOKING } },
      });
      expect(returned.outcome).toBe("pending");
      await h.runWorkers();
      await madeOnce("card");
    });

    it("the worker dies before the link and the row is reset as stale: its Retry links the invoice already made", async () => {
      await madeAndNotLinked("card");
      const { id } = await invoiceRow();
      await h.prisma.xeroSyncOperation.update({ where: { id }, data: { status: "RUNNING", startedAt: new Date(Date.now() - 60 * 60_000), completedAt: null, lastErrorCode: null, lastErrorMessage: null } });
      const { markStaleRunningXeroOperationFailed } = await import("@/lib/xero-stale-operations");
      await markStaleRunningXeroOperationFailed(id, async () => undefined);
      expect(await invoiceRow()).toMatchObject({ status: "FAILED", lastErrorCode: "ORPHANED_STALE_RUNNING" });
      await h.retry(id);
      await madeOnce("card");
    });

    it("a second operation for the same booking links it too, and the first no longer names it", async () => {
      await madeAndNotLinked("card");
      const first = await invoiceRow();
      await queueInvoice();
      await h.runWorkers();
      expect(h.invoiceCents()).toEqual([20_000]);
      expect(h.paymentCents()).toEqual([20_000]);
      expect(await linkedInvoice()).toBe(first.xeroObjectId);
      expect((await h.prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: first.id } })).requestPayload).not.toHaveProperty("invoiceNamedByApp");
    });

    it.each(["card", "bank transfer"] as const)("MUTATION: even the invoice's id cannot be written (%s): the run stops before the payment and the email, nothing sends it again unasked, and its number finishes it", async (how) => {
      if (how === "card") await paidByCard(75);
      else await h.internetBankingBooking(20_000);
      await aroundInvoiceCreate("before", async () => undefined);
      await h.prisma.$executeRawUnsafe(`CREATE FUNCTION race_1294_no_id() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'race-1294: no id today'; END $$`);
      await h.prisma.$executeRawUnsafe(`CREATE TRIGGER race_1294_no_id BEFORE UPDATE ON "XeroSyncOperation" FOR EACH ROW WHEN (NEW."entityType" = 'INVOICE' AND OLD."xeroObjectId" IS NULL AND NEW."xeroObjectId" IS NOT NULL) EXECUTE FUNCTION race_1294_no_id()`);
      try {
        await queueInvoice();
        await h.runWorkers();
      } finally {
        await h.prisma.$executeRawUnsafe(`DROP TRIGGER race_1294_no_id ON "XeroSyncOperation"`);
        await h.prisma.$executeRawUnsafe(`DROP FUNCTION race_1294_no_id()`);
      }
      const number = await h.invoiceNumber();
      const row = await invoiceRow();
      expect(row).toMatchObject({ status: "FAILED", lastErrorCode: "XERO_WRITE_UNANSWERED", xeroObjectId: null, lastErrorMessage: expect.stringContaining(number) });
      expect(h.paymentCents()).toEqual([]);
      expect(mail.asked).toEqual([]);
      expect(await h.toldOf()).toHaveLength(1);
      // Another ask by the app itself sends nothing.
      await queueInvoice();
      await h.runWorkers();
      expect(h.invoiceCents()).toEqual([20_000]);
      expect(await h.resolve(row.id, number)).toMatchObject({ status: 200 });
      await h.runWorkers();
      await madeOnce(how);
    });
  });
});
