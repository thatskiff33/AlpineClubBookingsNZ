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
import type { Prisma } from "@prisma/client";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ENVIRONMENT_ROLE_ENV_VAR } from "@/lib/environment-role-declaration";
import { afterResponseWorkEnded } from "./support/after-response-double";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { unansweredCreatesHarness } from "./support/unanswered-creates-harness";
import { memberBilling } from "./support/unanswered-member-billing";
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

const { linkedContact, confirmedCharge, queueSubscriptionInvoice, ageUpCredit, queueAgeUpCredit, ageUpCreditOnInvoice } = memberBilling(P, () => h);

/** The officer's Retry all, and everything it starts. */
async function retryAll() {
  const { POST } = await import("@/app/api/admin/xero/operations/retry-all/route");
  const response = await POST(new NextRequest("http://localhost/api/admin/xero/operations/retry-all", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }));
  const body = (await response.json()) as { queued: number; skippedOperations: Array<{ reason: string }> };
  await afterResponseWorkEnded();
  await h.runWorkers();
  return body;
}

/** A paid 200 dollar card booking with its invoice in Xero, and 50 dollars of it refunded, or as much as is said. */
async function refundedCardBooking(refundedAmountCents = 5_000) {
  const invoiceId = h.fake.createInvoice("booking", await linkedContact(), 20_000).invoiceID;
  await h.bookingOfTwoNights(h.BOOKING, 20_000, { status: "PAID" });
  await h.prisma.payment.create({
    data: {
      id: h.PAYMENT, bookingId: h.BOOKING, amountCents: 20_000, refundedAmountCents, source: "STRIPE", status: "PARTIALLY_REFUNDED", xeroInvoiceId: invoiceId, stripePaymentIntentId: INTENT,
      transactions: { create: { kind: "PRIMARY", source: "STRIPE", status: "PARTIALLY_REFUNDED", amountCents: 20_000, refundedAmountCents, stripePaymentIntentId: INTENT } },
    },
  });
}
/** A paid 200 dollar booking whose invoice is in Xero, and a change of `cents` on it, given back as account credit where `credit` says so. */
async function invoicedBooking(cents: number, credit: "CANCELLATION_REFUND" | "BOOKING_MODIFICATION_REFUND" | null) {
  const invoiceId = h.fake.createInvoice("booking", await linkedContact(), 20_000).invoiceID;
  await h.bookingOfTwoNights(h.BOOKING, 20_000, { status: "PAID" });
  await h.prisma.payment.create({ data: { id: h.PAYMENT, bookingId: h.BOOKING, amountCents: 20_000, source: "INTERNET_BANKING", status: "SUCCEEDED", xeroInvoiceId: invoiceId } });
  if (credit !== "CANCELLATION_REFUND") await h.prisma.bookingModification.create({ data: { id: `${P}-edit`, bookingId: h.BOOKING, memberId: h.MEMBER, modificationType: "GUEST_REMOVE", previousData: {}, newData: {}, priceDiffCents: -cents } });
  if (credit) {
    await h.prisma.memberCredit.create({
      data: { id: `${P}-credit`, memberId: h.MEMBER, amountCents: cents, description: "Held note", type: credit, sourceBookingId: h.BOOKING, ...(credit === "BOOKING_MODIFICATION_REFUND" ? { sourceBookingModificationId: `${P}-edit` } : {}) },
    });
  }
}
/** The row as the version before this one left it: no code of its own, and Xero's answer beside it. What it sent stays as its writer stored it. */
const asFailedBefore = (id: string) => h.prisma.xeroSyncOperation.update({ where: { id }, data: { lastErrorCode: "503", responsePayload: { response: { statusCode: 503, body: {} } } } });
/** A Retry's own row as the version before this one left it: an account credit note's said neither which kind of note it is nor which row it ran again. */
async function asRetriedBefore(id: string) {
  const { requestPayload } = await h.prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id } });
  const payload = requestPayload as Record<string, Prisma.InputJsonValue>;
  const { queueType } = payload;
  const before = Object.fromEntries(Object.entries(payload).filter(([key]) => !["queueType", "bookingId", "paymentId", "bookingModificationId", "retryOfOperationId"].includes(key)));
  if (queueType === "ACCOUNT_CREDIT_NOTE" || queueType === "MODIFICATION_ACCOUNT_CREDIT_NOTE") await h.prisma.xeroSyncOperation.update({ where: { id }, data: { queueType: null, requestPayload: before } });
}
/** The nightly check, three days on, and what it queued. */
async function nightlyCheck() {
  h.later(3 * 24 * 60);
  await h.prisma.$executeRaw`UPDATE "Payment" SET "updatedAt" = '2026-06-20' WHERE id = ${h.PAYMENT}`;
  const { reconcileCreditBalances } = await import("@/lib/cron-credit-reconciliation");
  // The check starts a worker and does not wait for it. That run writes the
  // journal's records after it closes the operation, so only its own end says
  // that nothing is still writing when the next test clears up (ALP-1467).
  const started: Promise<unknown>[] = [];
  const { kickQueuedXeroOutboxOperationsIfConnected: startWorker } = h.outbox;
  const kick = vi.spyOn(h.outbox, "kickQueuedXeroOutboxOperationsIfConnected").mockImplementation((options) => {
    const run = startWorker(options);
    started.push(run);
    return run;
  });
  try {
    await reconcileCreditBalances();
  } finally {
    kick.mockRestore();
  }
  await Promise.all(started);
  await h.runWorkers();
  await h.nothingWaiting();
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

  it("MUTATION: a connection that timed out as it opened holds nothing either", async () => {
    await invoiceEnds("timed out opening");
    await queueInvoice();
    await h.runWorkers();
    expect(h.invoiceCents()).toEqual([20_000]);
  });

  describe("a credit note sent again by an officer's Retry, on a row of its own", () => {
    /** Each note the app sends on a new row when it is retried, and what it needs first. */
    const NOTES: Array<{ name: string; cents: number; backsCredit: boolean; seed(): Promise<void>; queue(): Promise<unknown> }> = [
      { name: "a card refund's note", cents: 5_000, backsCredit: false, seed: () => refundedCardBooking(), queue: () => h.outbox.enqueueXeroRefundCreditNoteOperation(h.PAYMENT, 5_000, {}) },
      { name: "a cancelled booking's account credit note", cents: 5_000, backsCredit: true, seed: () => invoicedBooking(5_000, "CANCELLATION_REFUND"), queue: () => h.outbox.enqueueXeroAccountCreditNoteOperation(h.PAYMENT, 5_000, { memberCreditId: `${P}-credit` }) },
      { name: "a change's credit note", cents: 3_000, backsCredit: false, seed: () => invoicedBooking(3_000, null), queue: () => h.outbox.enqueueXeroModificationCreditNoteOperation({ bookingId: h.BOOKING, refundAmountCents: 3_000, bookingModificationId: `${P}-edit` }) },
      { name: "a change's account credit note", cents: 3_000, backsCredit: true, seed: () => invoicedBooking(3_000, "BOOKING_MODIFICATION_REFUND"), queue: () => h.outbox.enqueueXeroModificationAccountCreditNoteOperation({ bookingId: h.BOOKING, refundAmountCents: 3_000, bookingModificationId: `${P}-edit` }) },
    ];
    /** Not sized from the payment, and answered by its own note alone. */
    const refundRequest: (typeof NOTES)[number] = { name: "an approved refund request's own note", cents: 5_000, backsCredit: false, seed: () => refundedCardBooking(), queue: async () => (await import("@/lib/xero-refund-request-credit-note-outbox")).enqueueXeroRefundRequestCreditNoteOperation({ paymentId: h.PAYMENT, refundRequestId: `${P}-request`, amountCents: 5_000 }) };
    const cases = NOTES.flatMap((note) => (["429", "400", "503"] as const).map((first) => ({ note, name: note.name, first })));
    const noteRows = () => h.prisma.xeroSyncOperation.findMany({ where: { ...h.ours(), entityType: "CREDIT_NOTE", operationType: "CREATE" }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
    const stillToDo = async () => {
      const { getFailedXeroOperationOverview } = await import("@/lib/xero-admin-failures");
      return (await getFailedXeroOperationOverview()).activeOperations.filter((row) => row.entityType === "CREDIT_NOTE").map((row) => row.id);
    };

    /** The first send ends as `first` says, with nothing in Xero; the officer's Retry of it is then cut off. */
    async function retryCutOff(note: (typeof NOTES)[number], first: Ending, answer: "made" | "never-arrived") {
      await note.seed();
      h.xero.loseNext("createCreditNotes", "never-arrived", 0, first);
      await note.queue();
      await h.runInto(first);
      const [original] = await noteRows();
      expect(original).toMatchObject({ status: "FAILED" });
      h.xero.loseNext("createCreditNotes", answer, 0, "dropped");
      await h.queueRetry(original!.id);
      await h.runInto("dropped");
      const last = (await noteRows()).at(-1)!;
      expect(last.id).not.toBe(original!.id);
      expect(last).toMatchObject({ status: "FAILED", lastErrorCode: "XERO_WRITE_UNANSWERED" });
      expect(h.noteCents()).toEqual(answer === "made" ? [note.cents] : []);
      return { original: original!, last };
    }

    it.each([["a cancelled booking's account credit note", "ACCOUNT_CREDIT_NOTE"], ["a change's account credit note", "MODIFICATION_ACCOUNT_CREDIT_NOTE"]])("MUTATION: %s: the Retry's own row says which kind of note it is, as the first row does", async (name, queueType) => {
      const { original, last } = await retryCutOff(NOTES.find((note) => note.name === name)!, "400", "made");
      expect(original.requestPayload).toMatchObject({ queueType });
      expect(last.requestPayload).toMatchObject({ queueType, retryOfOperationId: original.id });
    });

    it.each(cases)("MUTATION: $name, first $first, then made and cut off: only the last row may be acted on, and its Resolve settles the first", async ({ note, first }) => {
      const { original, last } = await retryCutOff(note, first, "made");
      await expect(h.queueRetry(original.id)).rejects.toThrow(`operation ${last.id}`);
      expect(await stillToDo()).toEqual([last.id]);
      expect(await retryAll()).toMatchObject({ queued: 0 });
      const asksNumber = note.backsCredit || note.name.includes("refund");
      expect(await h.resolve(last.id, asksNumber ? await h.noteNumber() : undefined)).toMatchObject({ status: 200 });
      expect(await stillToDo()).toEqual([]);
      await expect(h.queueRetry(original.id)).rejects.toThrow(/An officer has resolved the last send/);
      await note.queue();
      await h.runWorkers();
      expect(h.noteCents()).toEqual([note.cents]);
      if (note.backsCredit) expect((await h.prisma.memberCredit.findUniqueOrThrow({ where: { id: `${P}-credit` } })).xeroCreditNoteId).toBe(h.fake.snapshot().creditNotes[0]!.creditNoteID);
    });

    it.each(cases)("$name, first $first, then cut off and not there: the last row's Retry makes one, and nothing is left to retry", async ({ note, first }) => {
      const { original, last } = await retryCutOff(note, first, "never-arrived");
      await h.retry(last.id);
      expect(h.noteCents()).toEqual([note.cents]);
      expect(await stillToDo()).toEqual([]);
      await h.queueRetry(original.id).catch(() => undefined);
      await h.runWorkers();
      expect(h.noteCents()).toEqual([note.cents]);
      if (note.backsCredit) {
        expect(h.allocationCents()).toEqual([]);
        expect((await h.prisma.memberCredit.findUniqueOrThrow({ where: { id: `${P}-credit` } })).xeroCreditNoteId).toBe(h.fake.snapshot().creditNotes[0]!.creditNoteID);
      }
    });

    it.each(NOTES)("MUTATION: $name: a Retry queued before the last send was cut off is refused as it runs", async (note) => {
      const { original, last } = await retryCutOff(note, "400", "made");
      const { retryXeroSyncOperation } = await import("@/lib/xero-operation-retry");
      await expect(retryXeroSyncOperation(original.id, CLUB_FORMAT_TEST, { createdByMemberId: h.OFFICER })).rejects.toThrow(`operation ${last.id}`);
      expect(h.noteCents()).toEqual([note.cents]);
    });

    it.each(NOTES.flatMap((note) => (["400", "503"] as const).map((first) => ({ note, name: note.name, first }))))("MUTATION: $name, first $first: where the Retry's worker died and only the Retry's row was marked failed, the first is not sent again", async ({ note, first }) => {
      const { original, last } = await retryCutOff(note, first, "made");
      await h.prisma.xeroSyncOperation.update({ where: { id: last.id }, data: { status: "RUNNING", lastErrorCode: null, completedAt: null, startedAt: new Date(Date.now() - 60 * 60_000) } });
      await expect(h.queueRetry(original.id)).rejects.toThrow(`Operation ${last.id} is sending this same document`);
      expect(await retryAll()).toMatchObject({ queued: 0 });
      expect(h.noteCents()).toEqual([note.cents]);
    });

    it("MUTATION: a Retry that made the note but not its allocation can still be finished once the first row is resolved", async () => {
      const note = NOTES.find(({ name }) => name === "a change's credit note")!;
      await note.seed();
      h.xero.loseNext("createCreditNotes", "never-arrived", 0, "503");
      await note.queue();
      await h.runInto("503");
      const [original] = await noteRows();
      h.xero.loseNext("createCreditNoteAllocation", "never-arrived", 0, "400");
      await h.queueRetry(original!.id);
      await h.runInto("400");
      const last = (await noteRows()).at(-1)!;
      expect(last).toMatchObject({ status: "PARTIAL", xeroObjectId: expect.any(String) });
      expect(await h.resolve(original!.id)).toMatchObject({ status: 200 });
      await h.retry(last.id);
      expect(h.noteCents()).toEqual([note.cents]);
      expect(h.allocationCents()).toEqual([note.cents]);
    });

    const fails = async (send: () => Promise<unknown>, ending: Ending, answer: "made" | "never-arrived" = "never-arrived") => {
      h.xero.loseNext("createCreditNotes", answer, 0, ending);
      await send();
      await h.runInto(ending);
      return (await noteRows()).at(-1)!;
    };

    describe("two $50 refunds of one payment, both refused, then the second's Retry cut off with its note made", () => {
      async function secondsRetryResolved(namesOfA: object, namesOfB: object) {
        await refundedCardBooking(10_000);
        const queue = (names: object) => h.outbox.enqueueXeroRefundCreditNoteOperation(h.PAYMENT, 5_000, { refundMethod: "card", ...names });
        const a = await fails(() => queue(namesOfA), "400");
        const b = await fails(() => queue(namesOfB), "400");
        const retryOfA = await fails(() => h.queueRetry(a.id), "400");
        const retryOfB = await fails(() => h.queueRetry(b.id), "dropped", "made");
        expect(new Set([a.id, b.id, retryOfA.id, retryOfB.id]).size).toBe(4);
        expect(retryOfA.correlationKey).toBe(retryOfB.correlationKey); // The mix-up's cause: the running total was the same.
        expect(h.noteCents()).toEqual([5_000]);
        // While B's is unanswered, nothing of the payment's goes.
        await expect(h.queueRetry(a.id)).rejects.toThrow(retryOfB.id);
        expect(await h.resolve(retryOfB.id, await h.noteNumber())).toMatchObject({ status: 200 });
        return { a, b, retryOfA, retryOfB };
      }

      it.each(["its first row", "its Retry's row"] as const)("MUTATION: hand-backs of two review tasks: the first's note is still raised, from %s, and the second's stays settled", async (from) => {
        const { a, b, retryOfA } = await secondsRetryResolved({ reviewTaskId: `${P}-task-a` }, { reviewTaskId: `${P}-task-b` });
        expect(await stillToDo()).toEqual([retryOfA.id]);
        await expect(h.queueRetry(b.id)).rejects.toThrow(/An officer has resolved the last send/);
        await h.retry(from === "its first row" ? a.id : retryOfA.id);
        expect(h.noteCents()).toEqual([5_000, 5_000]);
        expect(await stillToDo()).toEqual([]);
        for (const { id } of [a, b, retryOfA]) await h.queueRetry(id).catch(() => undefined);
        await h.runWorkers();
        expect(h.noteCents()).toEqual([5_000, 5_000]);
      });

      it("card refunds with no refund of their own are one row to the app: the Retry is refused, says so, and the nightly check raises the other's", async () => {
        const { a } = await secondsRetryResolved({}, {});
        await expect(h.queueRetry(a.id)).rejects.toThrow("the nightly check raises it");
        await nightlyCheck();
        expect(h.noteCents()).toEqual([5_000, 5_000]);
      });
    });

    describe("an officer resolves the last send, whose row says nothing of the missing answer", () => {
      const NOT_SIZED = [...NOTES.filter(({ name }) => name !== "a card refund's note"), refundRequest];
      const settle = async (note: (typeof NOTES)[number], id: string) => expect(await h.resolve(id, note.backsCredit ? await h.noteNumber() : undefined)).toMatchObject({ status: 200 });

      it.each(NOT_SIZED)("MUTATION: $name: the Retry failed with a 503 before the deploy, and made it: neither Retry nor Retry all makes a second", async (note) => {
        await note.seed();
        const original = await fails(note.queue, "400");
        const last = await fails(() => h.queueRetry(original.id), "503", "made");
        await asFailedBefore(last.id);
        await asRetriedBefore(last.id);
        await settle(note, last.id);
        if (note.backsCredit) expect((await h.prisma.memberCredit.findUniqueOrThrow({ where: { id: `${P}-credit` } })).xeroCreditNoteId).toBe(h.fake.snapshot().creditNotes[0]!.creditNoteID);
        expect(await stillToDo()).toEqual([]);
        await expect(h.queueRetry(original.id)).rejects.toThrow(/An officer has resolved the last send/);
        expect(await retryAll()).toMatchObject({ queued: 0 });
        expect(h.noteCents()).toEqual([note.cents]);
      });

      it.each(["400", "503"] as const)("a card refund's note, first %s, then made with a 503 before the deploy and resolved: the first stays listed, and a Retry of it makes nothing more", async (first) => {
        await refundedCardBooking();
        const original = await fails(() => h.outbox.enqueueXeroRefundCreditNoteOperation(h.PAYMENT, 5_000, {}), first);
        if (first === "503") await asFailedBefore(original.id);
        const last = await fails(() => h.queueRetry(original.id), "503", "made");
        await asFailedBefore(last.id);
        expect(await h.resolve(last.id, await h.noteNumber())).toMatchObject({ status: 200 });
        expect(await stillToDo()).toEqual([original.id]);
        await h.retry(original.id);
        expect(h.noteCents()).toEqual([5_000]);
        expect(await stillToDo()).toEqual([original.id]);
      });

      it.each(NOT_SIZED)("MUTATION: $name: an unanswered Retry that made it, then a refused one, which is resolved: neither row before it makes a second", async (note) => {
        await note.seed();
        const original = await fails(note.queue, "400");
        const unanswered = await fails(() => h.queueRetry(original.id), "dropped", "made");
        const last = await fails(() => h.queueRetry(unanswered.id), "400");
        await settle(note, last.id);
        for (const { id } of [original, unanswered]) await expect(h.queueRetry(id)).rejects.toThrow(/An officer has resolved the last send/);
        expect(await stillToDo()).toEqual([]);
        expect(await retryAll()).toMatchObject({ queued: 0 });
        expect(h.noteCents()).toEqual([note.cents]);
      });

      it("MUTATION: a change's credit note refused twice, then made by hand and resolved: the first row makes no second, and another change's still goes", async () => {
        const note = NOTES.find(({ name }) => name === "a change's credit note")!;
        await note.seed();
        const original = await fails(note.queue, "400");
        const last = await fails(() => h.queueRetry(original.id), "400");
        await h.prisma.bookingModification.create({ data: { id: `${P}-other`, bookingId: h.BOOKING, memberId: h.MEMBER, modificationType: "GUEST_REMOVE", previousData: {}, newData: {}, priceDiffCents: -2_000 } });
        const other = await fails(() => h.outbox.enqueueXeroModificationCreditNoteOperation({ bookingId: h.BOOKING, refundAmountCents: 2_000, bookingModificationId: `${P}-other` }), "400");
        h.fake.createCreditNote("by-hand", h.contact(), note.cents);
        await settle(note, last.id);
        await expect(h.queueRetry(original.id)).rejects.toThrow(/An officer has resolved the last send/);
        expect(await stillToDo()).toEqual([other.id]);
        expect(await retryAll()).toMatchObject({ queued: 1 });
        expect(h.noteCents()).toEqual([note.cents, 2_000]);
      });
    });

    describe("sends that ended before the deploy (the deploy note)", () => {
      const all = [...NOTES, refundRequest];
      const cases = all.flatMap((note) => (["429", "400"] as const).map((then) => ({ note, name: note.name, then })));
      /** As an officer finds it with All under Failure: a send that failed with a 503, and its Retry, refused, in front of it. */
      async function hiddenByItsRetry(note: (typeof NOTES)[number], then: Ending, answer: "made" | "never-arrived") {
        await note.seed();
        const hidden = await fails(note.queue, "503", answer);
        await asFailedBefore(hidden.id);
        const shown = await fails(() => h.queueRetry(hidden.id), then);
        await asRetriedBefore(shown.id);
        expect(shown.id).not.toBe(hidden.id);
        expect(await stillToDo()).toEqual([shown.id]); // Active only lists just this one, and it says 429 or 400.
        return { hidden, shown };
      }

      it.each(cases)("MUTATION: $name, made with a 503, its Retry then refused with $then: Retry all leaves it, and resolving the older row leaves one", async ({ note, then }) => {
        const { hidden, shown } = await hiddenByItsRetry(note, then, "made");
        expect(await retryAll()).toMatchObject({ queued: 0, skippedOperations: [{ id: shown.id, reason: expect.stringContaining(`operation ${hidden.id}`) }] });
        expect(h.noteCents()).toEqual([note.cents]);
        const asksNumber = note.backsCredit || note.name === "a card refund's note";
        expect(await h.resolve(hidden.id, asksNumber ? await h.noteNumber() : undefined)).toMatchObject({ status: 200 });
        await retryAll();
        for (const { id } of [shown, hidden]) await h.queueRetry(id).catch(() => undefined);
        await h.runWorkers();
        expect(h.noteCents()).toEqual([note.cents]);
      });

      it.each(cases)("$name, not made, its Retry then refused with $then: the officer's own Retry still makes the one there should be", async ({ note, then }) => {
        const { shown } = await hiddenByItsRetry(note, then, "never-arrived");
        await h.retry(shown.id);
        expect(h.noteCents()).toEqual([note.cents]);
        expect(await retryAll()).toMatchObject({ queued: 0 });
        for (const row of await noteRows()) await h.queueRetry(row.id).catch(() => undefined);
        await h.runWorkers();
        expect(h.noteCents()).toEqual([note.cents]);
        if (!note.backsCredit) return;
        // The kind of note it was from the first: the member's to spend, on no invoice.
        expect(h.allocationCents()).toEqual([]);
        expect((await h.prisma.memberCredit.findUniqueOrThrow({ where: { id: `${P}-credit` } })).xeroCreditNoteId).toBe(h.fake.snapshot().creditNotes[0]!.creditNoteID);
      });

      it("MUTATION: a change's own account credit note and a review task's share of it are two notes, though the old version's Retry of each says neither", async () => {
        await invoicedBooking(3_000, "BOOKING_MODIFICATION_REFUND");
        const queue = (names: object) => h.outbox.enqueueXeroModificationAccountCreditNoteOperation({ bookingId: h.BOOKING, refundAmountCents: 3_000, bookingModificationId: `${P}-edit`, ...names });
        const own = await fails(() => queue({}), "400");
        const share = await fails(() => queue({ reviewTaskId: `${P}-task` }), "400");
        const sharesRetry = await fails(() => h.queueRetry(share.id), "400");
        const ownsRetry = await fails(() => h.queueRetry(own.id), "503", "made");
        await asFailedBefore(ownsRetry.id);
        for (const { id } of [ownsRetry, sharesRetry]) await asRetriedBefore(id);
        expect((await stillToDo()).sort()).toEqual([ownsRetry.id, sharesRetry.id].sort());
        expect(await h.resolve(ownsRetry.id, await h.noteNumber())).toMatchObject({ status: 200 });
        await expect(h.queueRetry(own.id)).rejects.toThrow(/An officer has resolved the last send/);
        expect(await stillToDo()).toEqual([sharesRetry.id]);
        await h.retry(sharesRetry.id);
        expect(h.noteCents()).toEqual([3_000, 3_000]);
        expect(await stillToDo()).toEqual([]);
      });

      it("MUTATION: a change's account credit note queued again is not sent once an officer has resolved the old version's Retry of it, which carries the note's other name", async () => {
        const note = NOTES.find(({ name }) => name === "a change's account credit note")!;
        await note.seed();
        const original = await fails(note.queue, "400");
        const last = await fails(() => h.queueRetry(original.id), "503", "made");
        await asFailedBefore(last.id);
        await asRetriedBefore(last.id);
        await note.queue(); // Queued before the mark, so its own look for a recorded note finds none.
        const copy = (await noteRows()).at(-1)!;
        expect(copy).toMatchObject({ status: "PENDING" });
        expect(await h.resolve(last.id, await h.noteNumber())).toMatchObject({ status: 409, said: expect.stringContaining("A new copy of this Xero document is queued") });
      });

      it.each(all)("MUTATION: $name refused both times leaves no doubt: Retry all sends it, once", async (note) => {
        await note.seed();
        const first = await fails(note.queue, "400");
        await fails(() => h.queueRetry(first.id), "429");
        expect(await retryAll()).toMatchObject({ queued: 1, skippedOperations: [] });
        expect(h.noteCents()).toEqual([note.cents]);
      });

      it.each((["429", "400"] as const).flatMap((then) => (["made", "never-arrived"] as const).map((answer) => ({ then, answer }))))("a booking's own invoice, $answer with a 503, then $then on that same row: looked for first, as the note says, there is one and the booking names it", async ({ then, answer }) => {
        await h.internetBankingBooking(20_000);
        h.xero.loseNext("createInvoices", answer, 0, "503");
        await queueInvoice();
        await h.runInto("503");
        const { id } = (await invoiceRows()).at(-1)!;
        await asFailedBefore(id);
        h.xero.loseNext("createInvoices", "never-arrived", 0, then);
        await h.queueRetry(id);
        await h.runInto(then);
        // Nothing on the row tells of the first send any more, so only the officer's look can.
        expect(await invoiceRows()).toMatchObject([{ id, status: "FAILED", lastErrorCode: then }]);
        if (answer === "made") h.fake.voidInvoice(h.fake.snapshot().invoices[0]!.invoiceID);
        await h.retry(id);
        expect(h.invoiceCents()).toEqual([20_000]);
        expect((await h.prisma.payment.findUniqueOrThrow({ where: { id: h.PAYMENT } })).xeroInvoiceId).toBe(h.fake.snapshot().invoices.at(-1)!.invoiceID);
      });
    });

    it.each([...NOTES, refundRequest])("MUTATION: $name: the first send comes back with its note after its Retry was refused: the Retry's row makes no second", async (note) => {
      await note.seed();
      const original = await fails(note.queue, "dead worker", "made");
      const last = await fails(() => h.queueRetry(original.id), "400");
      await h.workerComesBack();
      expect(await h.prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: original.id } })).toMatchObject({ status: "SUCCEEDED", xeroObjectId: expect.any(String) });
      expect(await stillToDo()).toEqual([]);
      // One sized from the payment may run again: it finds nothing left to raise.
      if (note.name === "a card refund's note") await h.retry(last.id);
      else await expect(h.queueRetry(last.id)).rejects.toThrow(`made by another send, operation ${original.id}`);
      expect(h.noteCents()).toEqual([note.cents]);
    });

    it.each([...NOTES, refundRequest])("MUTATION: $name: the first send came back with its note just before its Retry's row was made, and that Retry was refused: its row makes no second", async (note) => {
      await note.seed();
      const original = await fails(note.queue, "dead worker", "made");
      const last = await fails(() => h.queueRetry(original.id), "400");
      await h.workerComesBack();
      const justBefore = new Date(last.createdAt.getTime() - 1_000);
      await h.prisma.xeroSyncOperation.update({ where: { id: original.id }, data: { completedAt: justBefore } });
      if (note.name === "a card refund's note") await h.retry(last.id); // Sized from the payment: it finds nothing left to raise.
      else await expect(h.queueRetry(last.id)).rejects.toThrow(`operation ${original.id}`);
      expect(h.noteCents()).toEqual([note.cents]);
    });

    it("MUTATION: a change's Retry that made the note but not its allocation: the first row makes no second", async () => {
      const note = NOTES.find(({ name }) => name === "a change's credit note")!;
      await note.seed();
      const original = await fails(note.queue, "400");
      h.xero.loseNext("createCreditNoteAllocation", "never-arrived", 0, "400");
      await h.queueRetry(original.id);
      await h.runInto("400");
      const last = (await noteRows()).at(-1)!;
      expect(last).toMatchObject({ status: "PARTIAL", xeroObjectId: expect.any(String) });
      await expect(h.queueRetry(original.id)).rejects.toThrow(`operation ${last.id}`);
      expect(await retryAll()).toMatchObject({ queued: 0 });
      await h.retry(last.id);
      expect([h.noteCents(), h.allocationCents()]).toEqual([[note.cents], [note.cents]]);
    });

    it.each(["429", "400", "503"] as const)("a booking's invoice and a joining fee, first %s, use their own row again: the Retry of it is never refused", async (first) => {
      const fee = () => h.outbox.enqueueXeroEntranceFeeInvoiceOperation(h.MEMBER, { amountCents: 5_000, description: "Joining fee" });
      await h.internetBankingBooking(20_000);
      const cents: number[] = [];
      for (const [queue, amount] of [[() => queueInvoice(), 20_000], [fee, 5_000]] as const) {
        h.xero.loseNext("createInvoices", "never-arrived", 0, first);
        await queue();
        await h.runInto(first);
        const { id } = (await invoiceRows()).at(-1)!;
        h.xero.loseNext("createInvoices", "never-arrived", 0, "dropped");
        await h.queueRetry(id);
        await h.runInto("dropped");
        await h.retry(id);
        cents.push(amount);
        expect(h.invoiceCents()).toEqual(cents);
      }
    });
  });

  it("MUTATION: an invoice that failed with a 503 before this release is left out of Retry all, though its row keeps the old code", async () => {
    await invoiceEnds("503");
    const [held] = await invoiceRows();
    await h.prisma.xeroSyncOperation.update({ where: { id: held!.id }, data: { lastErrorCode: "503", responsePayload: { response: { statusCode: 503, body: {} }, earlierTryUnanswered: true } } });
    expect(await retryAll()).toMatchObject({ queued: 0, skippedOperations: [{ reason: expect.stringContaining("may already be in Xero") }] });
    expect(h.invoiceCents()).toEqual([20_000]);
  });

  describe("an invoice whose Retry settles it, failed with a 503 before this release though Xero made it", () => {
    const failedBefore = async (rows = invoiceRows) => (await asFailedBefore((await rows()).at(-1)!.id)).id;
    const creditRows = () => h.prisma.xeroSyncOperation.findMany({ where: { ...h.ours(), entityType: "CREDIT_NOTE", operationType: "CREATE" } });

    it("MUTATION: a subscription, whose row never stores the invoice it sent: Resolve is refused, and Retry links the one that is there", async () => {
      await confirmedCharge();
      h.xero.loseNext("createInvoices", "made", 0, "503");
      await queueSubscriptionInvoice();
      await h.runInto("503");
      const id = await failedBefore();
      expect(Object.keys((await invoiceRows()).at(-1)!.requestPayload as object)).toEqual(["queueType"]);
      expect(await h.resolve(id)).toMatchObject({ status: 409, said: expect.stringContaining("Press Retry in background instead") });
      await h.retry(id);
      expect(h.invoiceCents()).toEqual([12_000]);
      expect(await h.prisma.memberSubscription.findFirstOrThrow({ where: { memberId: h.MEMBER, seasonYear: 2026 } })).toMatchObject({ status: "UNPAID", xeroInvoiceId: h.fake.snapshot().invoices[0]!.invoiceID });
    });

    it("MUTATION: a subscription that is NOT in Xero: Resolve is refused, so the member is still invoiced", async () => {
      await confirmedCharge();
      h.xero.loseNext("createInvoices", "never-arrived", 0, "503");
      await queueSubscriptionInvoice();
      await h.runInto("503");
      const id = await failedBefore();
      expect(await h.resolve(id)).toMatchObject({ status: 409 });
      await h.retry(id);
      expect(h.invoiceCents()).toEqual([12_000]);
    });

    it("MUTATION: an age-group change's credit: Resolve is refused, and Retry finishes the one that is there", async () => {
      await ageUpCredit();
      h.xero.loseNext("createCreditNotes", "made", 0, "503");
      await queueAgeUpCredit();
      await h.runInto("503");
      const id = await failedBefore(creditRows);
      expect(await h.resolve(id)).toMatchObject({ status: 409, said: expect.stringContaining("Press Retry in background instead") });
      await h.retry(id);
      await ageUpCreditOnInvoice();
    });

    it.each(["made", "never-arrived"] as const)("an age-group change's credit, %s with a 503, then refused with a 429 on that same row: Retry, as the deploy note says, finishes it with one note", async (answer) => {
      await ageUpCredit();
      h.xero.loseNext("createCreditNotes", answer, 0, "503");
      await queueAgeUpCredit();
      await h.runInto("503");
      const id = await failedBefore(creditRows);
      await h.prisma.xeroSyncOperation.update({ where: { id }, data: { lastErrorCode: "429", responsePayload: { response: { statusCode: 429, body: {} } } } });
      await h.retry(id);
      await ageUpCreditOnInvoice();
    });

    it("MUTATION: a joining fee: Resolve is refused, and Retry links the one that is there", async () => {
      h.xero.loseNext("createInvoices", "made", 0, "503");
      await h.outbox.enqueueXeroEntranceFeeInvoiceOperation(h.MEMBER, { amountCents: 5_000, description: "Joining fee" });
      await h.runInto("503");
      const id = await failedBefore();
      expect(await h.resolve(id)).toMatchObject({ status: 409, said: expect.stringContaining("Press Retry in background instead") });
      await h.retry(id);
      expect(h.invoiceCents()).toEqual([5_000]);
      expect((await invoiceRows()).at(-1)).toMatchObject({ id, status: "SUCCEEDED", xeroObjectId: h.fake.snapshot().invoices[0]!.invoiceID });
    });

    it("MUTATION: a group's invoice: Resolve is refused, and once it is voided Retry makes the one the settlement names", async () => {
      const group = await h.groupSettlement(12_000);
      h.xero.loseNext("createInvoices", "made", 0, "503");
      await group.queue({ newAttempt: false });
      await h.runInto("503");
      const id = await failedBefore();
      expect(await h.resolve(id)).toMatchObject({ status: 409, said: expect.stringContaining("void it") });
      expect(await group.invoiceId()).toBeNull();
      h.fake.voidInvoice(h.fake.snapshot().invoices[0]!.invoiceID);
      h.later(10);
      await h.retry(id);
      expect(h.invoiceCents()).toEqual([12_000]);
      expect(await group.invoiceId()).toBe(h.fake.snapshot().invoices.at(-1)!.invoiceID);
    });
  });

  describe("an hour's outage of Xero, with 40 invoices queued", () => {
    /** Xero answers 503 to every write, or to every read, or drops every write's connection, for 60 minutes; the cron runs every 15. Returns each invoice row's outcome, counted. */
    async function outage(down: "writes" | "reads" | "dropped writes") {
      // The app remembers a contact it has checked in Xero, so each outage gets one it has not met.
      h.fake.createContact(`before-${down}`, "Somebody Else");
      if (down === "reads") h.fake.createContact("before-reads-too", "Another Person");
      await linkedContact();
      const { xero, tenantId } = h.xero.session;
      const accountingApi = new Proxy(xero.accountingApi, {
        get(api, name, receiver) {
          const method: unknown = Reflect.get(api, name, receiver);
          if (typeof method !== "function" || typeof name !== "string") return method;
          return async (...args: unknown[]) => {
            const writes = /^(create|update|delete)/.test(name);
            if (writes !== (down !== "reads")) return Reflect.apply(method, api, args);
            xeroRequestGoesOut(writes ? "POST" : "GET");
            throw down === "dropped writes" ? xeroRejection(0, "read ECONNRESET") : xeroRejection(503, { Title: "Service unavailable", Status: 503 });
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

    it("MUTATION: connections drop: the same, and not one more document is told to the officers", async () => {
      expect(await outage("dropped writes")).toEqual({ "FAILED XERO_WRITE_UNANSWERED": 4, "PENDING null": 36 });
      expect(await h.toldOf()).toHaveLength(4);
    });

    it("reads fail: nothing went out, so none is held", async () => {
      expect(await outage("reads")).toEqual({ "FAILED 503": 4, "PENDING null": 36 });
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
