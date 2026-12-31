/**
 * Real-PostgreSQL proof that a document is not sent twice after ANY ending that
 * leaves the app not knowing whether Xero has it (ALP-1270, `INV-INT-058`): the
 * app's own time limit, a dropped connection, Xero's own error (5xx) on both
 * tries, and a worker that dies mid-send and is reset as stale. Each is followed
 * by the three things that used to send a second one: a copy queued again, the
 * nightly refund-note check, and Retry all. A connection that never opened sent
 * nothing, so it holds nothing.
 *
 * Also here: how much an hour's outage of Xero leaves for an officer; the booking
 * invoice whose row already names what Xero made; and a held invoice whose
 * booking is cancelled before anybody has looked.
 *
 * REAL: the enqueues, both workers, the nightly check, the Retry all route, the
 * cancel, Resolve and Retry. FAKED: Xero (`XeroFake`), which forgets its
 * idempotency keys before each later step.
 *
 * Every kind of document, for both answers, is
 * `xero-held-documents-both-answers.realdb.test.ts`. Ordinary Vitest runs skip
 * the whole file. It owns its `race-1270` rows.
 */
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ENVIRONMENT_ROLE_ENV_VAR } from "@/lib/environment-role-declaration";
import { afterResponseWorkEnded } from "./support/after-response-double";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { unansweredCreatesHarness } from "./support/unanswered-creates-harness";
import { UNCLEAR_ENDINGS, type Ending } from "./support/unanswered-xero-session";
import { xeroRejection, xeroRequestGoesOut } from "./support/unanswered-xero-request";

vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());
vi.mock("@/lib/schedule-after-response", async () => (await import("./support/after-response-double")).afterResponseDouble());
// Stripe is not in the proof: the charge's day is known.
vi.mock("@/lib/stripe-capture-date", async (actual) => ({ ...((await actual()) as typeof import("@/lib/stripe-capture-date")), readStripeCaptureDocumentDate: async () => "2026-06-20" }));

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const P = "race-1270";
const INTENT = `${P}-intent`;
let h: ReturnType<typeof unansweredCreatesHarness>;

const queueInvoice = (bookingId = h.BOOKING) => h.outbox.enqueueXeroBookingInvoiceOperation(bookingId, { invoiceEmailDelivery: null });
const invoiceRows = () => h.prisma.xeroSyncOperation.findMany({ where: { ...h.ours(), entityType: "INVOICE", operationType: "CREATE" }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
const heldCode = (ending: Ending) => (ending === "dead worker" ? "ORPHANED_STALE_RUNNING" : "XERO_WRITE_UNANSWERED");

async function linkedContact(): Promise<string> {
  const contact = h.fake.createContact("contact", "Una Swered").contactID;
  await h.prisma.member.update({ where: { id: h.MEMBER }, data: { xeroContactId: contact } });
  return contact;
}

/** The officer's Retry all, and everything it starts. */
async function retryAll() {
  const { POST } = await import("@/app/api/admin/xero/operations/retry-all/route");
  const response = await POST(new NextRequest("http://localhost/api/admin/xero/operations/retry-all", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }));
  const body = (await response.json()) as { queued: number; skippedOperations: Array<{ reason: string }> };
  await afterResponseWorkEnded();
  await h.runWorkers();
  return body;
}

/** A paid 200 dollar card booking with its invoice in Xero, and 50 dollars of it refunded. */
async function refundedCardBooking() {
  const invoiceId = h.fake.createInvoice("booking", await linkedContact(), 20_000).invoiceID;
  await h.bookingOfTwoNights(h.BOOKING, 20_000, { status: "PAID" });
  await h.prisma.payment.create({
    data: {
      id: h.PAYMENT, bookingId: h.BOOKING, amountCents: 20_000, refundedAmountCents: 5_000, source: "STRIPE", status: "PARTIALLY_REFUNDED", xeroInvoiceId: invoiceId, stripePaymentIntentId: INTENT,
      transactions: { create: { kind: "PRIMARY", source: "STRIPE", status: "PARTIALLY_REFUNDED", amountCents: 20_000, refundedAmountCents: 5_000, stripePaymentIntentId: INTENT } },
    },
  });
}
/** The nightly check, three days on, and what it queued. */
async function nightlyCheck() {
  h.later(3 * 24 * 60);
  await h.prisma.$executeRaw`UPDATE "Payment" SET "updatedAt" = '2026-06-20' WHERE id = ${h.PAYMENT}`;
  const { reconcileCreditBalances } = await import("@/lib/cron-credit-reconciliation");
  await reconcileCreditBalances();
  // The check starts the worker itself and does not wait for it.
  await vi.waitFor(async () => {
    await h.runWorkers();
    await h.nothingWaiting();
  }, { timeout: 20_000 });
}

(RUN ? describe : describe.skip)("a document whose send ended unclearly is not sent twice - real PostgreSQL (ALP-1270)", { timeout: 90_000 }, () => {
  h = unansweredCreatesHarness(P, RACE_DB_URL);

  async function invoiceEnds(ending: Ending) {
    await h.internetBankingBooking(20_000);
    h.xero.loseNext("createInvoices", "made", 0, ending);
    await queueInvoice();
    await h.runInto(ending);
  }

  describe.each(UNCLEAR_ENDINGS)("%s", (ending) => {
    it("MUTATION: a copy of the invoice queued again is closed unsent", async () => {
      await invoiceEnds(ending);
      expect(await invoiceRows()).toMatchObject([{ status: "FAILED", lastErrorCode: heldCode(ending) }]);
      await queueInvoice();
      await h.runWorkers();
      expect(h.invoiceCents()).toEqual([20_000]);
      expect(await invoiceRows()).toMatchObject([{ status: "FAILED" }, { status: "CANCELLED", responsePayload: { skipped: "earlier-send-unanswered" } }]);
    });

    it("MUTATION: Retry all leaves the invoice to an officer", async () => {
      await invoiceEnds(ending);
      expect(await retryAll()).toMatchObject({ queued: 0, skippedOperations: [{ reason: expect.stringContaining("Retry all never sends it again") }] });
      expect(h.invoiceCents()).toEqual([20_000]);
    });

    it("MUTATION: the nightly check raises no second refund note", async () => {
      await refundedCardBooking();
      h.xero.loseNext("createCreditNotes", "made", 0, ending);
      await h.outbox.enqueueXeroRefundCreditNoteOperation(h.PAYMENT, 5_000, {});
      await h.runInto(ending);
      expect(h.noteCents()).toEqual([5_000]);
      await nightlyCheck();
      expect(h.noteCents()).toEqual([5_000]);
    });

    it.each(["a queued copy", "Retry all"] as const)("MUTATION: a joining fee is not held: %s finds the first by its reference", async (then) => {
      await linkedContact();
      h.xero.loseNext("createInvoices", "made", 0, ending);
      const queue = () => h.outbox.enqueueXeroEntranceFeeInvoiceOperation(h.MEMBER, { amountCents: 5_000, description: "Joining fee" });
      await queue();
      await h.runInto(ending);
      h.xero.forget();
      if (then === "Retry all") {
        expect(await retryAll()).toMatchObject({ queued: 1, skippedOperations: [] });
      } else {
        await queue();
        await h.runWorkers();
      }
      expect(h.xero.sent).toEqual([]);
      expect((await invoiceRows()).at(-1)).toMatchObject({ status: "SUCCEEDED", xeroObjectId: h.fake.snapshot().invoices[0]!.invoiceID });
      expect(h.invoiceCents()).toEqual([5_000]);
    });
  });

  it.each(["queued copy", "Retry all", "nightly check"] as const)("MUTATION: a connection that never opened holds nothing: the %s sends the document, once", async (then) => {
    if (then === "nightly check") {
      await refundedCardBooking();
      h.xero.loseNext("createCreditNotes", "never-arrived", 0, "never opened");
      await h.outbox.enqueueXeroRefundCreditNoteOperation(h.PAYMENT, 5_000, {});
      await h.runInto("never opened");
      expect(h.noteCents()).toEqual([]);
      await nightlyCheck();
      expect(h.noteCents()).toEqual([5_000]);
      return;
    }
    await invoiceEnds("never opened");
    expect(await invoiceRows()).toMatchObject([{ status: "FAILED", lastErrorCode: null }]);
    if (then === "queued copy") {
      await queueInvoice();
      await h.runWorkers();
    } else {
      expect(await retryAll()).toMatchObject({ queued: 1 });
    }
    expect(h.invoiceCents()).toEqual([20_000]);
  });

  describe("an hour's outage of Xero, with 40 invoices queued", () => {
    /** Xero answers 503 to every write, or to everything, for 60 minutes; the cron runs every 15. Returns each invoice row's outcome, counted. */
    async function outage(down: "writes" | "reads") {
      await linkedContact();
      if (down === "reads") await h.prisma.member.update({ where: { id: h.MEMBER }, data: { xeroContactId: null } });
      const { xero, tenantId } = h.xero.session;
      const accountingApi = new Proxy(xero.accountingApi, {
        get(api, name, receiver) {
          const method: unknown = Reflect.get(api, name, receiver);
          if (typeof method !== "function" || typeof name !== "string") return method;
          return async (...args: unknown[]) => {
            const writes = /^(create|update|delete)/.test(name);
            if (writes !== (down === "writes")) return Reflect.apply(method, api, args);
            xeroRequestGoesOut(writes ? "POST" : "GET");
            throw xeroRejection(503, { Title: "Service unavailable", Status: 503 });
          };
        },
      });
      const { setXeroClientForTests } = await import("@/lib/xero-test-client-override");
      setXeroClientForTests({ xero: new Proxy(xero, { get: (client, name, receiver) => (name === "accountingApi" ? accountingApi : Reflect.get(client, name, receiver)) }), tenantId });
      for (let index = 0; index < 40; index += 1) {
        const id = `${h.BOOKING}-${index}`;
        await h.bookingOfTwoNights(id, 20_000);
        await h.prisma.payment.create({ data: { id: `${id}-payment`, bookingId: id, amountCents: 20_000, source: "INTERNET_BANKING", status: "PENDING" } });
        await queueInvoice(id);
      }
      for (let run = 0; run < 4; run += 1) {
        h.later(15);
        await h.outbox.processQueuedXeroOutboxOperations({ limit: 10 });
      }
      const counted: Record<string, number> = {};
      for (const row of await invoiceRows()) counted[`${row.status} ${row.lastErrorCode}`] = (counted[`${row.status} ${row.lastErrorCode}`] ?? 0) + 1;
      return counted;
    }

    it("writes fail: the first of each run is held, and the app's own cooldown returns the rest to the queue", async () => {
      expect(await outage("writes")).toEqual({ "FAILED XERO_WRITE_UNANSWERED": 4, "PENDING null": 36 });
    });

    it("MUTATION: reads fail: nothing went out, so none is held", async () => {
      const counted = await outage("reads");
      expect(Object.keys(counted).filter((outcome) => outcome.includes("XERO_WRITE_UNANSWERED"))).toEqual([]);
      expect(Object.values(counted).reduce((sum, rows) => sum + rows, 0)).toBe(40);
    });
  });

  describe("the worker dies once the invoice's id is on its row (ALP-1294)", () => {
    beforeEach(cardPaymentDies);

    it("MUTATION: a queued copy is not held: it links that invoice, and there is one invoice and one payment", async () => {
      await queueInvoice();
      await h.runWorkers();
      await oneLinkedInvoice();
    });

    it("MUTATION: Retry all may run it, and links that invoice", async () => {
      expect(await retryAll()).toMatchObject({ queued: 1, skippedOperations: [] });
      await oneLinkedInvoice();
    });

    async function oneLinkedInvoice() {
      expect([h.invoiceCents(), h.paymentCents()]).toEqual([[20_000], [20_000]]);
      expect((await h.prisma.payment.findUniqueOrThrow({ where: { id: h.PAYMENT } })).xeroInvoiceId).toBe(h.fake.snapshot().invoices[0]!.invoiceID);
    }
  });

  describe("a held invoice whose booking is then cancelled, with nothing paid (ALP-1294)", () => {
    async function heldThenCancelled(ending: Ending, answer: "made" | "never-arrived") {
      await h.internetBankingBooking(20_000);
      h.xero.loseNext("createInvoices", answer, 0, ending);
      await queueInvoice();
      await h.runInto(ending);
      const { cancelBooking } = await import("@/lib/booking-cancel");
      expect(await cancelBooking(h.BOOKING, h.OFFICER, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "card")).toMatchObject({ status: 200 });
      await h.runWorkers();
      h.xero.forget();
      return (await invoiceRows())[0]!.id;
    }
    const row = async () => (await invoiceRows())[0]!;

    it.each(UNCLEAR_ENDINGS)("MUTATION: %s, and it IS in Xero: Retry does not close it, but asks for its number, which links it and tells the treasurer", async (ending) => {
      const id = await heldThenCancelled(ending, "made");
      await h.retry(id);
      const number = await h.invoiceNumber();
      expect(await row()).toMatchObject({ status: "FAILED", lastErrorCode: "XERO_WRITE_UNANSWERED", xeroObjectId: null, lastErrorMessage: expect.stringContaining(number) });
      expect(h.xero.sent).toEqual([]);
      expect(await h.resolve(id, number)).toMatchObject({ status: 200 });
      await h.runWorkers();
      expect((await h.prisma.payment.findUniqueOrThrow({ where: { id: h.PAYMENT } })).xeroInvoiceId).toBe(h.fake.snapshot().invoices[0]!.invoiceID);
      expect(await h.prisma.xeroSyncOperation.count({ where: { ...h.ours(), entityType: "REVIEW", status: "FAILED" } })).toBe(1);
      expect(h.invoiceCents()).toEqual([20_000]);
    });

    it.each(UNCLEAR_ENDINGS)("%s, and it is NOT in Xero: Retry looks, finds none, and closes it with nothing sent", async (ending) => {
      await h.retry(await heldThenCancelled(ending, "never-arrived"));
      expect(await row()).toMatchObject({ status: "CANCELLED", responsePayload: { refusal: "cancelled-booking-owes-no-invoice" } });
      expect(h.xero.sent).toEqual([]);
      expect(h.invoiceCents()).toEqual([]);
    });

    it("MUTATION: Xero cannot be asked: it stays held, and the next Retry looks again", async () => {
      const id = await heldThenCancelled("dropped", "made");
      h.xero.loseNext("getInvoices", "never-arrived", 0, "503");
      await h.retry(id);
      expect(await row()).toMatchObject({ status: "FAILED", lastErrorCode: "XERO_WRITE_UNANSWERED", lastErrorMessage: expect.stringContaining("could not ask Xero") });
      (await import("@/lib/xero-api-client")).resetXeroRateLimitStateForTests();
      h.fake.voidInvoice(h.fake.snapshot().invoices[0]!.invoiceID);
      await h.retry(id);
      expect(await row()).toMatchObject({ status: "CANCELLED" });
    });
  });
});

/** A paid card booking whose worker dies sending the card payment: its invoice is made and named on the row, and not linked. */
async function cardPaymentDies() {
  await linkedContact();
  await h.bookingOfTwoNights(h.BOOKING, 20_000, { status: "PAID" });
  await h.prisma.payment.create({
    data: {
      id: h.PAYMENT, bookingId: h.BOOKING, amountCents: 20_000, source: "STRIPE", status: "SUCCEEDED", stripePaymentIntentId: INTENT,
      transactions: { create: { kind: "PRIMARY", source: "STRIPE", status: "SUCCEEDED", amountCents: 20_000, stripePaymentIntentId: INTENT } },
    },
  });
  h.xero.loseNext("createPayment", "made", 0, "dead worker");
  await queueInvoice();
  await h.runInto("dead worker");
  expect(await invoiceRows()).toMatchObject([{ status: "FAILED", lastErrorCode: "ORPHANED_STALE_RUNNING", xeroObjectId: h.fake.snapshot().invoices[0]!.invoiceID }]);
  expect((await h.prisma.payment.findUniqueOrThrow({ where: { id: h.PAYMENT } })).xeroInvoiceId).toBeNull();
}

// The role declared above is put back, so no later suite inherits it.
(RUN ? describe : describe.skip)("ALP-1270: the unclear-endings suite puts the environment role back", () => {
  it("leaves APP_ENVIRONMENT_ROLE as it found it", () => {
    expect(h.role, "the suite declared its environment role").toBeDefined();
    expect(process.env[ENVIRONMENT_ROLE_ENV_VAR]).toBe(h.role!.before);
  });
});
