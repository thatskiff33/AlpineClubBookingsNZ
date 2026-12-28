/**
 * Real-PostgreSQL proof of `INV-INT-058` to its end (ALP-1198): a create Xero
 * never answered, followed through BOTH answers an officer can give (it is
 * there, it is not). Each case proves one document of the right amount, nothing
 * waiting for ever, and true words at each step. The table over every held kind
 * is `xero-held-documents-both-answers.realdb.test.ts`; here are the cases a
 * table cannot say.
 *
 * REAL: the enqueues, the outbox worker, the officer's Retry and its worker, the
 * Resolve route. FAKED: Xero itself (`XeroFake`), whose answer to one write is
 * lost at the app's time limit, and which then forgets its idempotency keys.
 *
 * Ordinary Vitest runs skip the whole file. It owns its `race-1198-` rows.
 */
import { describe, expect, it, vi } from "vitest";
import { ENVIRONMENT_ROLE_ENV_VAR } from "@/lib/environment-role-declaration";
import { GROUP_INVOICE_RESOLVE_REFUSAL } from "@/lib/xero-unanswered-exit";
import { unansweredCreatesHarness } from "./support/unanswered-creates-harness";

vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const BOTH_ANSWERS = ["made", "never-arrived"] as const;
let h: ReturnType<typeof unansweredCreatesHarness>;

(RUN ? describe : describe.skip)("a create Xero never answered, followed to its end - real PostgreSQL (ALP-1198)", { timeout: 90_000 }, () => {
  h = unansweredCreatesHarness("race-1198", RACE_DB_URL);

  /** The booking's $200 invoice, raised; then credit applied to it from a lot, which holds a floating note of its own when `noted`. */
  async function appliedCredit(lotCents: number, appliedCents: number, noted: boolean) {
    await h.internetBankingBooking(20_000);
    await queueBookingInvoice();
    await h.runWorkers();
    const note = noted ? h.fake.createCreditNote("lot-note", h.contact(), lotCents).creditNoteID : null;
    await h.prisma.memberCredit.create({ data: { memberId: h.MEMBER, amountCents: lotCents, type: "CANCELLATION_REFUND", description: "Refunded", xeroCreditNoteId: note, createdAt: new Date(Date.now() - 86_400_000) } });
    await h.prisma.memberCredit.create({ data: { memberId: h.MEMBER, amountCents: -appliedCents, type: "BOOKING_APPLIED", description: "Applied", appliedToBookingId: h.BOOKING } });
    await queueAppliedCredit();
  }
  const queueAppliedCredit = () => h.outbox.enqueueXeroAppliedCreditAllocationOperation(h.BOOKING);
  const parentRow = () => h.prisma.xeroSyncOperation.findFirstOrThrow({ where: { ...h.ours(), queueType: "APPLIED_CREDIT_ALLOCATION" }, orderBy: { createdAt: "desc" } });
  const stamped = async () => (await h.prisma.memberCredit.findFirstOrThrow({ where: { memberId: h.MEMBER, type: "BOOKING_APPLIED" } })).xeroCreditNoteId;
  const queueBookingInvoice = () => h.outbox.enqueueXeroBookingInvoiceOperation(h.BOOKING, { invoiceEmailDelivery: null });

  describe("a booking's invoice", () => {
    it("point 1: a copy closed after the unanswered send does not hide the officer's resolve", async () => {
      await h.internetBankingBooking(20_000);
      h.xero.loseNext("createInvoices", "made");
      await queueBookingInvoice();
      await h.runWorkers();
      expect(h.invoiceCents()).toEqual([20_000]);
      const unanswered = await h.unansweredRow();

      await queueBookingInvoice();
      await h.runWorkers();
      expect(await h.statuses("INVOICE")).toEqual(["FAILED", "CANCELLED"]);

      // Point 5: the page still says nobody knows, and never that no invoice was raised.
      const { getBookingInvoiceSyncFault } = await import("@/lib/booking-invoice-sync-status");
      expect(await getBookingInvoiceSyncFault(h.BOOKING)).toMatchObject({ kind: "INVOICE_STATE_UNKNOWN", operationId: unanswered.id, action: { type: "RESOLVE" } });

      expect(await h.resolve(unanswered.id)).toMatchObject({ status: 200 });
      expect(await queueBookingInvoice()).toMatchObject({ queueOperationId: null, resolvedInXeroOperationId: unanswered.id });
      await h.runWorkers();
      expect(h.invoiceCents()).toEqual([20_000]);
      expect(await getBookingInvoiceSyncFault(h.BOOKING)).toBeNull();
    });
  });

  describe("a group's combined invoice", () => {
    it.each(BOTH_ANSWERS)("point 6: a 240 dollar invoice a 300 dollar one replaced never leaves both live when it was %s", async (answer) => {
      const settlement = await h.groupSettlement(24_000);
      h.xero.loseNext("createInvoices", answer);
      await settlement.queue({ newAttempt: false });
      await h.runWorkers();
      const old = await h.unansweredRow();
      expect(h.invoiceCents()).toEqual(answer === "made" ? [24_000] : []);

      await settlement.addJoiner(6_000);
      await settlement.queue({ newAttempt: true });
      await h.runWorkers();
      expect(await h.statuses("INVOICE")).toEqual(["FAILED", "PENDING"]);

      // Resolve would let the 300 dollar invoice go while the 240 dollar one is live, so it is refused, saying what to do.
      expect(await h.resolve(old.id)).toEqual({ status: 409, said: GROUP_INVOICE_RESOLVE_REFUSAL });
      await h.runWorkers();
      expect(h.invoiceCents()).toEqual(answer === "made" ? [24_000] : []);

      if (answer === "made") h.fake.voidInvoice(h.fake.snapshot().invoices[0]!.invoiceID);
      await h.retry(old.id);
      expect(h.invoiceCents()).toEqual([30_000]);
      expect(await settlement.invoiceId()).toBe(h.fake.snapshot().invoices.at(-1)!.invoiceID);
      await h.nothingWaiting();
    });

    it("point 6: a voided invoice Xero still remembers is not taken for the new one", async () => {
      const settlement = await h.groupSettlement(24_000);
      h.xero.loseNext("createInvoices", "made");
      await settlement.queue({ newAttempt: false });
      expect(await h.outbox.processQueuedXeroOutboxOperations({ limit: 50 })).toMatchObject({ found: 1 });
      const old = await h.unansweredRow();
      h.fake.voidInvoice(h.fake.snapshot().invoices[0]!.invoiceID);

      h.later(4);
      await expect(h.queueRetry(old.id)).rejects.toThrow(/too soon to retry this group invoice/);
      h.later(7);
      h.fake.expireIdempotencyKeys();
      await h.retry(old.id);
      expect(h.invoiceCents()).toEqual([24_000]);
      expect(await settlement.invoiceId()).toBe(h.fake.snapshot().invoices.at(-1)!.invoiceID);
      await h.nothingWaiting();
    });
  });

  describe("credit applied to a booking's invoice", () => {
    it.each(BOTH_ANSWERS)("point 3: the note for a 40 dollar credit with none of its own is one note when it was %s", async (answer) => {
      h.xero.loseNext("createCreditNotes", answer);
      await appliedCredit(4_000, 4_000, false);
      await h.runWorkers();
      expect(h.xero.allLost()).toBe(true);
      const made = answer === "made" ? [4_000] : [];
      expect(h.noteCents()).toEqual(made);

      // The booking's allocation waits, naming the credit note's own operation. Nothing the app does makes another.
      const note = await h.unansweredRow();
      expect(note).toMatchObject({ entityType: "CREDIT_NOTE", operationType: "CREATE", localModel: "Payment" });
      expect(await parentRow()).toMatchObject({ status: "PENDING", lastErrorMessage: expect.stringMatching(new RegExp(`credit note.*${note.id}`)) });
      await queueAppliedCredit();
      await h.runWorkers();
      expect(h.noteCents()).toEqual(made);

      if (answer === "made") {
        expect(await h.resolve(note.id)).toMatchObject({ status: 400, said: expect.stringMatching(/credit note number/) });
        expect(await h.resolve(note.id, await h.noteNumber())).toMatchObject({ status: 200 });
      } else {
        await h.retry(note.id);
      }
      await h.runWorkers();
      expect(h.noteCents()).toEqual([4_000]);
      expect(h.allocationCents()).toEqual([4_000]);
      expect(await stamped()).toBe(h.fake.snapshot().creditNotes[0]!.creditNoteID);
      expect((await parentRow()).status).toBe("SUCCEEDED");
      await h.nothingWaiting();
    });

    it.each(BOTH_ANSWERS)("point 2: 40 dollars of a 100 dollar note is on the invoice once when the allocation was %s", async (answer) => {
      h.xero.loseNext("createCreditNoteAllocation", answer);
      await appliedCredit(10_000, 4_000, true);
      await h.runWorkers();
      expect(h.xero.allLost()).toBe(true);
      expect(h.allocationCents()).toEqual(answer === "made" ? [4_000] : []);

      // Nothing the app queues by itself sends it again, and Resolve is not the way out.
      await queueAppliedCredit();
      await h.runWorkers();
      expect(h.allocationCents()).toEqual(answer === "made" ? [4_000] : []);
      const parent = await h.prisma.xeroSyncOperation.findFirstOrThrow({ where: { queueType: "APPLIED_CREDIT_ALLOCATION", status: "FAILED" } });
      expect(await h.resolve(parent.id)).toMatchObject({ status: 409 });

      // Either answer: Retry looks in Xero first.
      await h.retry(parent.id);
      expect(h.allocationCents()).toEqual([4_000]);
      expect(await stamped()).not.toBeNull();
      expect(await h.statuses("ALLOCATION", "ALLOCATE")).not.toContain("PENDING");
      expect((await h.prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: parent.id } })).status).toBe("SUCCEEDED");
    });
  });
});

// The role declared above is put back, so no later suite inherits it.
(RUN ? describe : describe.skip)("ALP-1198: the unanswered-create suite puts the environment role back", () => {
  it("leaves APP_ENVIRONMENT_ROLE as it found it", () => {
    expect(h.role, "the suite declared its environment role").toBeDefined();
    expect(process.env[ENVIRONMENT_ROLE_ENV_VAR]).toBe(h.role!.before);
  });
});
