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
import type { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { ENVIRONMENT_ROLE_ENV_VAR } from "@/lib/environment-role-declaration";
import { invoiceUsedElsewhereMessage } from "@/lib/xero-resolve-invoice-copy";
import { GROUP_INVOICE_RESOLVE_REFUSAL } from "@/lib/xero-unanswered-exit";
import { XeroValidationError } from "@/test/providers/xero-fake";
import { unansweredCreatesHarness } from "./support/unanswered-creates-harness";

/** A retry that started beside the officer's mark, which only a race can make. */
const beside = vi.hoisted(() => ({ retry: null as null | { id: string; status: string; startedAt: Date | null } }));
vi.mock("@/lib/xero-operation-resolve-guards", async (actual) => {
  const guards = (await actual()) as typeof import("@/lib/xero-operation-resolve-guards");
  return { ...guards, findRetryOverlappingMark: async (...asked: Parameters<typeof guards.findRetryOverlappingMark>) => beside.retry ?? guards.findRetryOverlappingMark(...asked) };
});
/** What the claim's credit writes found: whether the member's credit ledger was locked under them (`INV-LOCK-002`). */
const ledger = vi.hoisted(() => ({ held: [] as boolean[] }));
vi.mock("@/lib/xero-account-credit-note-stamp", async (actual) => {
  const stamps = (await actual()) as typeof import("@/lib/xero-account-credit-note-stamp");
  const { assertMemberCreditLedgerLockHeld } = await import("@/lib/member-credit-ledger-lock");
  return {
    ...stamps,
    // The claim's last read before it writes, inside its transaction.
    accountCreditNoteHeld: async (...asked: Parameters<typeof stamps.accountCreditNoteHeld>) => {
      const tx = asked[1];
      if (tx) ledger.held.push(await assertMemberCreditLedgerLockHeld(tx as never, h.MEMBER, "recording a member's credit note").then(() => true, () => false));
      return stamps.accountCreditNoteHeld(...asked);
    },
  };
});
vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());
vi.mock("@/lib/schedule-after-response", async () => (await import("./support/after-response-double")).afterResponseDouble());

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
  /** Holds the transaction that names an invoice on this row open, once everything in it is written. */
  function holdOnceNamed(rowId: string) {
    const latch = () => {
      let open!: () => void;
      const opened = new Promise<void>((resolve) => (open = resolve));
      return { open, opened };
    };
    const [named, commit] = [latch(), latch()];
    type Run = (tx: Prisma.TransactionClient) => Promise<unknown>;
    const transaction = h.prisma.$transaction.bind(h.prisma) as unknown as (run: Run, options?: object) => Promise<unknown>;
    const spy = vi.spyOn(h.prisma, "$transaction").mockImplementation(((run: Run, options?: object) =>
      transaction(async (tx) => {
        const answer = await run(tx);
        if ((await tx.xeroSyncOperation.findUnique({ where: { id: rowId }, select: { xeroObjectId: true } }))?.xeroObjectId) {
          spy.mockRestore();
          named.open();
          await commit.opened;
        }
        return answer;
      }, options)) as never);
    return { arrived: named.opened, open: commit.open };
  }
  const queueBookingInvoice = () => h.outbox.enqueueXeroBookingInvoiceOperation(h.BOOKING, { invoiceEmailDelivery: null });

  const bookingPayment = () => h.prisma.payment.findUniqueOrThrow({ where: { id: h.PAYMENT }, include: { booking: true } });
  const reviewTasks = () => h.prisma.xeroSyncOperation.findMany({ where: { ...h.ours(), entityType: "REVIEW" } });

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

      expect(await h.resolve(unanswered.id, await h.invoiceNumber())).toMatchObject({ status: 200 });
      expect(await h.statuses("INVOICE")).toEqual(["SUCCEEDED", "CANCELLED"]);
      // The payment names its invoice now, which is what every release reads first: neither row can send another.
      expect((await bookingPayment()).xeroInvoiceId).toBe(h.fake.snapshot().invoices[0]!.invoiceID);
      expect(await queueBookingInvoice()).toMatchObject({ queueOperationId: null });
      await h.runWorkers();
      expect(h.invoiceCents()).toEqual([20_000]);
      expect(await getBookingInvoiceSyncFault(h.BOOKING)).toBeNull();
      expect(await reviewTasks()).toEqual([]);
    });

    /** The booking is edited to `cents` after its invoice went unanswered, and the invoice it queues is closed. */
    async function editedAfterUnanswered(answer: "made" | "never-arrived", cents: number) {
      await h.internetBankingBooking(20_000);
      h.xero.loseNext("createInvoices", answer);
      await queueBookingInvoice();
      await h.runWorkers();
      if (cents !== 20_000) await h.priceChanges(cents);
      await queueBookingInvoice();
      await h.runWorkers();
      return h.unansweredRow();
    }

    it("point 3: a booking raised to 300 dollars while its 200 dollar invoice was unanswered is billed the other 100 once the invoice is named", async () => {
      const unanswered = await editedAfterUnanswered("made", 30_000);
      expect(h.invoiceCents()).toEqual([20_000]);
      expect(await h.resolve(unanswered.id, await h.invoiceNumber())).toMatchObject({ status: 200 });
      await h.runWorkers();
      expect(h.invoiceCents()).toEqual([20_000, 10_000]);
      expect(await reviewTasks()).toEqual([]);
      await h.nothingWaiting();
    });

    it.each([
      { name: "lowered to 150 dollars", cents: 15_000, cancelled: false, gapCents: -5_000, says: /\$50\.00/ },
      { name: "cancelled", cents: 20_000, cancelled: true, gapCents: -20_000, says: /\$200\.00.*cancelled/ },
    ])("point 7: a booking $name while its 200 dollar invoice was unanswered leaves the treasurer one task once the invoice is named", async ({ cents, cancelled, gapCents, says }) => {
      const unanswered = await editedAfterUnanswered("made", cents);
      if (cancelled) await h.prisma.booking.update({ where: { id: h.BOOKING }, data: { status: "CANCELLED" } });
      expect(await reviewTasks()).toEqual([]);
      expect(await h.resolve(unanswered.id, await h.invoiceNumber())).toMatchObject({ status: 200 });
      await h.runWorkers();
      const [task, ...others] = await reviewTasks();
      expect(others).toEqual([]);
      expect(task).toMatchObject({ status: "FAILED", replayable: false, localModel: "Booking", localId: h.BOOKING, lastErrorCode: "PRIMARY_INVOICE_OVERBILLED", lastErrorMessage: expect.stringMatching(says), requestPayload: expect.objectContaining({ gapCents }) });

      // The task is closed by the officer who did it, and never sends anything.
      expect(await h.resolve(task!.id)).toMatchObject({ status: 200 });
      await h.runWorkers();
      expect(h.invoiceCents()).toEqual([20_000]);
      await h.nothingWaiting();
    });

    it("point 7: the same edit where the invoice was not there is billed whole by the Retry, with no task", async () => {
      const unanswered = await editedAfterUnanswered("never-arrived", 30_000);
      await h.retry(unanswered.id);
      expect(h.invoiceCents()).toEqual([30_000]);
      expect(await reviewTasks()).toEqual([]);
      await h.nothingWaiting();
    });

    it("point 1: a member who paid the unanswered invoice keeps the beds past the hold, and the booking is paid once it is named", async () => {
      await h.internetBankingBooking(20_000);
      await h.prisma.booking.update({ where: { id: h.BOOKING }, data: { status: "CONFIRMED" } });
      await h.prisma.payment.update({ where: { id: h.PAYMENT }, data: { internetBankingHoldSlots: true, internetBankingHoldUntil: new Date(Date.now() - 60_000) } });
      h.xero.loseNext("createInvoices", "made");
      await queueBookingInvoice();
      await h.runWorkers();
      const unanswered = await h.unansweredRow();
      h.fake.payInvoice("member", h.fake.snapshot().invoices[0]!.invoiceID, 20_000);

      const { releaseExpiredInternetBankingHolds } = await import("@/lib/internet-banking-payment-cron");
      expect(await releaseExpiredInternetBankingHolds()).toMatchObject({ scanned: 1, released: 0 });
      expect(await bookingPayment()).toMatchObject({ status: "PENDING", booking: { status: "CONFIRMED" } });

      expect(await h.resolve(unanswered.id, await h.invoiceNumber())).toMatchObject({ status: 200 });
      expect(await bookingPayment()).toMatchObject({ status: "SUCCEEDED", booking: { status: "PAID" } });
      expect(await releaseExpiredInternetBankingHolds()).toMatchObject({ released: 0 });
      expect(await bookingPayment()).toMatchObject({ status: "SUCCEEDED", booking: { status: "PAID" } });
      await h.nothingWaiting();
    });

    it("point 1: only this booking's live 200 dollar sales invoice is taken, and a refusal records nothing", async () => {
      await h.internetBankingBooking(20_000);
      h.xero.loseNext("createInvoices", "made");
      await queueBookingInvoice();
      await h.runWorkers();
      const unanswered = await h.unansweredRow();
      const right = await h.invoiceNumber();
      const numbered = async (invoiceId: string) => (await h.xero.session.xero.accountingApi.getInvoice("", invoiceId)).body.invoices![0]!.invoiceNumber!;
      const other = h.fake.createContact("other", "Someone Else").contactID;
      const voided = h.fake.createInvoice("voided", h.contact(), 20_000).invoiceID;
      h.fake.voidInvoice(voided);
      const elsewhere = h.fake.createInvoice("elsewhere", h.contact(), 20_000).invoiceID;
      await h.bookingOfTwoNights("race-1198-other", 20_000);
      await h.prisma.payment.create({ data: { id: "race-1198-other-payment", bookingId: "race-1198-other", amountCents: 20_000, source: "INTERNET_BANKING", status: "PENDING", xeroInvoiceId: elsewhere } });

      expect(await h.resolve(unanswered.id)).toMatchObject({ status: 400, said: expect.stringMatching(/type its number/) });
      for (const [number, says] of [
        ["INV-NOT-THERE", /no invoice numbered/],
        [await numbered(voided), /voided in Xero/],
        [await numbered(h.fake.createInvoice("cents", h.contact(), 20_001).invoiceID), /\$200\.01 in Xero, not \$200\.00/],
        [await numbered(h.fake.createInvoice("contact", other, 20_000).invoiceID), /different contact/],
        [await numbered(elsewhere), /already recorded here for something else/],
      ] as const) {
        expect(await h.resolve(unanswered.id, number), number).toMatchObject({ status: 409, said: expect.stringMatching(says) });
      }
      expect(await h.prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: unanswered.id } })).toMatchObject({ status: "FAILED", manuallyResolvedAt: null, xeroObjectId: null });
      expect((await bookingPayment()).xeroInvoiceId).toBeNull();
      expect(await h.resolve(unanswered.id, right)).toMatchObject({ status: 200 });
      expect((await bookingPayment()).xeroInvoiceNumber).toBe(right);
    });

    it("MUTATION: two 200 dollar bookings of one member are both unanswered: neither takes the other's invoice, and each is paid by its own money", async () => {
      const OTHER = "clxother1198b";
      await h.internetBankingBooking(20_000);
      h.xero.loseNext("createInvoices", "made");
      await queueBookingInvoice();
      await h.runWorkers();
      const [mine, myNumber] = [await h.unansweredRow(), await h.invoiceNumber()];
      await h.bookingOfTwoNights(OTHER, 20_000);
      await h.prisma.payment.create({ data: { id: "race-1198-other-payment", bookingId: OTHER, amountCents: 20_000, source: "INTERNET_BANKING", status: "PENDING" } });
      h.xero.loseNext("createInvoices", "made");
      await h.outbox.enqueueXeroBookingInvoiceOperation(OTHER, { invoiceEmailDelivery: null });
      await h.runWorkers();
      const theirs = await h.prisma.xeroSyncOperation.findFirstOrThrow({ where: { localId: "race-1198-other-payment", queueType: "BOOKING_INVOICE" } });
      const theirNumber = await h.invoiceNumber();
      const theirInvoice = h.fake.snapshot().invoices.at(-1)!.invoiceID;
      h.fake.payInvoice("their-transfer", theirInvoice, 20_000);

      expect(await h.resolve(mine.id, theirNumber)).toMatchObject({ status: 409, said: expect.stringMatching(/is for another booking: its reference in Xero is "Booking clxother"/) });
      expect(await h.prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: mine.id } })).toMatchObject({ status: "FAILED", xeroObjectId: null });
      expect(await h.resolve(theirs.id, theirNumber)).toMatchObject({ status: 200 });
      expect(await h.resolve(mine.id, myNumber)).toMatchObject({ status: 200 });
      expect(await h.prisma.payment.findUniqueOrThrow({ where: { bookingId: OTHER } })).toMatchObject({ status: "SUCCEEDED", amountCents: 20_000, xeroInvoiceNumber: theirNumber });
      expect(await bookingPayment()).toMatchObject({ status: "PENDING", xeroInvoiceNumber: myNumber });
      expect(h.invoiceCents()).toEqual([20_000, 20_000]);
      await h.nothingWaiting();
    });

    it("point 1: a named invoice voided before it was linked is forgotten, and the next Retry makes one", async () => {
      await h.internetBankingBooking(20_000);
      h.xero.loseNext("createInvoices", "made");
      await queueBookingInvoice();
      await h.runWorkers();
      const unanswered = await h.unansweredRow();
      const { nameInvoiceOnRowWhere } = await import("@/lib/xero-booking-invoice-mark");
      const [made] = h.fake.snapshot().invoices;
      expect(await nameInvoiceOnRowWhere(h.prisma, { id: unanswered.id }, { requestPayload: unanswered.requestPayload, invoice: { invoiceId: made!.invoiceID, invoiceNumber: null }, by: "officer" })).toBe(true);
      expect(await h.resolve(unanswered.id, undefined, { invoiceNumber: "INV-1" })).toMatchObject({ status: 409, said: expect.stringMatching(/already has the number/) });
      h.fake.voidInvoice(made!.invoiceID);

      await h.retry(unanswered.id);
      expect(h.invoiceCents()).toEqual([]);
      expect(await h.prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: unanswered.id } })).toMatchObject({ status: "FAILED", xeroObjectId: null, lastErrorMessage: expect.stringMatching(/voided in Xero after its number was given/) });
      await h.retry(unanswered.id);
      expect(h.invoiceCents()).toEqual([20_000]);
      expect((await bookingPayment()).xeroInvoiceId).toBe(h.fake.snapshot().invoices.at(-1)!.invoiceID);
      await h.nothingWaiting();
    });
  });

  describe("a card booking's invoice, named by an officer", () => {
    /** A booking of `cents` paid by card, whose invoice Xero made and never answered for. */
    async function cardBookingUnanswered(cents: number) {
      await h.bookingOfTwoNights(h.BOOKING, cents, { status: "PAID" });
      await h.prisma.payment.create({ data: { id: h.PAYMENT, bookingId: h.BOOKING, amountCents: cents, source: "STRIPE", status: "SUCCEEDED", stripePaymentIntentId: "race-1198-intent" } });
      h.xero.loseNext("createInvoices", "made");
      await queueBookingInvoice();
      await h.runWorkers();
      expect(h.invoiceCents()).toEqual([cents]);
      return h.unansweredRow();
    }
    /** Cancelled, with `refundedCents` of the card money given back and the rest kept. */
    async function cancelledKeeping(refundedCents: number) {
      await h.prisma.booking.update({ where: { id: h.BOOKING }, data: { status: "CANCELLED" } });
      await h.prisma.payment.update({ where: { id: h.PAYMENT }, data: { status: "PARTIALLY_REFUNDED", refundedAmountCents: refundedCents } });
    }
    /** The database refuses every treasurer's task written while `during` runs. */
    async function whileTasksCannotBeWritten(during: () => Promise<unknown>) {
      await h.prisma.$executeRawUnsafe(`CREATE FUNCTION race_1198_no_task() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'race-1198: no task today'; END $$`);
      await h.prisma.$executeRawUnsafe(`CREATE TRIGGER race_1198_no_task BEFORE INSERT ON "XeroSyncOperation" FOR EACH ROW WHEN (NEW."entityType" = 'REVIEW') EXECUTE FUNCTION race_1198_no_task()`);
      try {
        await during();
      } finally {
        await h.prisma.$executeRawUnsafe(`DROP TRIGGER race_1198_no_task ON "XeroSyncOperation"`);
        await h.prisma.$executeRawUnsafe(`DROP FUNCTION race_1198_no_task()`);
      }
    }
    const row = (id: string) => h.prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id } });

    it.each(BOTH_ANSWERS)("MUTATION: a 200 dollar booking cancelled with 100 dollars kept: where its card payment (%s) and then its task both fail, the Retry still puts the 100 dollars on the invoice", async (payment) => {
      const unanswered = await cardBookingUnanswered(20_000);
      await cancelledKeeping(10_000);
      await whileTasksCannotBeWritten(async () => {
        h.xero.loseNext("createPayment", payment);
        await h.resolve(unanswered.id, await h.invoiceNumber());
        await h.runWorkers();
      });
      // Nothing half done: the booking has no invoice yet, and the row still names the one it found.
      expect(await row(unanswered.id)).toMatchObject({ status: "FAILED", xeroObjectId: h.fake.snapshot().invoices[0]!.invoiceID });
      expect((await bookingPayment()).xeroInvoiceId).toBeNull();
      expect(await reviewTasks()).toEqual([]);

      await h.retry(unanswered.id);
      expect(h.paymentCents()).toEqual([10_000]);
      expect(await row(unanswered.id)).toMatchObject({ status: "SUCCEEDED" });
      expect((await reviewTasks()).map((task) => task.lastErrorCode)).toEqual(["PRIMARY_INVOICE_OVERBILLED"]);
      expect(h.invoiceCents()).toEqual([20_000]);
      await h.nothingWaiting();
    });

    it("the same booking where only its card payment fails: the row still offers it, and the task says not to void the invoice", async () => {
      const unanswered = await cardBookingUnanswered(20_000);
      await cancelledKeeping(10_000);
      h.xero.loseNext("createPayment", "never-arrived");
      await h.resolve(unanswered.id, await h.invoiceNumber());
      await h.runWorkers();
      expect(await row(unanswered.id)).toMatchObject({ status: "PARTIAL" });
      expect((await reviewTasks()).map((task) => task.lastErrorMessage)).toEqual([expect.stringMatching(/kept \$100\.00 of the card payment.*do not void the invoice.*press Retry.*credit only what is above \$100\.00/)]);

      await h.retry(unanswered.id);
      expect(h.paymentCents()).toEqual([10_000]);
      expect(await reviewTasks()).toHaveLength(1);
      await h.nothingWaiting();
    });

    it("MUTATION: a 100 dollar card booking whose named invoice already holds a 40 dollar bank transfer asks finance once to check the 40 dollars", async () => {
      const unanswered = await cardBookingUnanswered(10_000);
      const [made] = h.fake.snapshot().invoices;
      h.fake.payInvoice("bank transfer", made!.invoiceID, 4_000);
      await whileTasksCannotBeWritten(async () => {
        await h.resolve(unanswered.id, await h.invoiceNumber());
        await h.runWorkers();
      });
      expect(await reviewTasks()).toEqual([]);

      await h.retry(unanswered.id);
      expect(h.paymentCents()).toEqual([4_000, 6_000]);
      expect(await reviewTasks()).toMatchObject([{ status: "FAILED", replayable: false, localId: h.BOOKING, lastErrorCode: "PRIMARY_INVOICE_UNMATCHED_CASH", lastErrorMessage: expect.stringMatching(/^Please check .*already held \$40\.00 .*recorded only the rest.*typed in by hand.*on top of the card payment/), requestPayload: expect.objectContaining({ gapCents: 4_000 }) }]);
      expect(await row(unanswered.id)).toMatchObject({ status: "SUCCEEDED", requestPayload: expect.objectContaining({ unmatchedCashOnNamedInvoiceCents: 4_000 }) });
      await queueBookingInvoice();
      await h.runWorkers();
      expect(await reviewTasks()).toHaveLength(1);
      await h.nothingWaiting();
    });

    it("MUTATION: a 200 dollar card booking whose named invoice already holds a 100 dollar bank transfer, and whose card payment of the other 100 dollars fails: the Retry records it, and never takes the transfer for it", async () => {
      const unanswered = await cardBookingUnanswered(20_000);
      h.fake.payInvoice("bank transfer", h.fake.snapshot().invoices[0]!.invoiceID, 10_000);
      h.xero.loseNext("createPayment", "never-arrived");
      await h.resolve(unanswered.id, await h.invoiceNumber());
      await h.runWorkers();
      expect(h.paymentCents()).toEqual([10_000]);
      expect(await row(unanswered.id)).toMatchObject({ status: "PARTIAL" });
      expect(await reviewTasks()).toMatchObject([{ lastErrorMessage: expect.stringContaining("could not confirm whether Xero recorded the rest") }]);

      await h.retry(unanswered.id);
      expect(h.paymentCents()).toEqual([10_000, 10_000]);
      expect(await row(unanswered.id)).toMatchObject({ status: "SUCCEEDED" });
      await h.nothingWaiting();
    });

    it.each(["a second transfer arrives", "the transfer is deleted and entered again"])("MUTATION: ALP-1312: the same booking where %s before the Retry: the row closes on it, no card payment is sent, and finance is asked about that 100 dollars", async (what) => {
      const unanswered = await cardBookingUnanswered(20_000);
      const invoiceId = h.fake.snapshot().invoices[0]!.invoiceID;
      const { paymentID } = h.fake.payInvoice("bank transfer", invoiceId, 10_000);
      vi.spyOn(h.fake, "payInvoice").mockImplementationOnce(() => { throw new XeroValidationError("Payment refused"); });
      await h.resolve(unanswered.id, await h.invoiceNumber());
      await h.runWorkers();
      expect(await row(unanswered.id)).toMatchObject({ status: "PARTIAL" });
      if (what.includes("deleted")) h.fake.deletePayment(paymentID);
      await h.memberPays(invoiceId, 10_000);
      const arrived = h.fake.snapshot().payments.at(-1)!.paymentID;
      expect(arrived).not.toBe(paymentID);

      h.xero.forget();
      await h.retry(unanswered.id);
      expect(h.xero.sent).not.toContain("createPayments");
      expect(h.paymentCents()).toEqual(what.includes("deleted") ? [10_000] : [10_000, 10_000]);
      expect(await row(unanswered.id)).toMatchObject({ status: "SUCCEEDED" });
      // Its own task, though the one about the first transfer is there already.
      const tasks = (await reviewTasks()).filter((task) => task.lastErrorCode === "PRIMARY_INVOICE_UNPROVEN_CARD_PAYMENT");
      expect(tasks).toMatchObject([{ status: "FAILED", replayable: false, localId: h.BOOKING, lastErrorMessage: expect.stringMatching(/^Please check .*card payment of \$100\.00 had not been recorded/), requestPayload: expect.objectContaining({ gapCents: 10_000, xeroPaymentId: arrived }) }]);
    });

    it("the same booking where that card payment arrived and only its answer was lost: the Retry finds it and records no third", async () => {
      const unanswered = await cardBookingUnanswered(20_000);
      h.fake.payInvoice("bank transfer", h.fake.snapshot().invoices[0]!.invoiceID, 10_000);
      h.xero.loseNext("createPayment", "made");
      await h.resolve(unanswered.id, await h.invoiceNumber());
      await h.runWorkers();
      await h.retry(unanswered.id);
      expect(h.paymentCents()).toEqual([10_000, 10_000]);
      expect(await row(unanswered.id)).toMatchObject({ status: "SUCCEEDED" });
      await h.nothingWaiting();
    });

    it("a transfer covers all the kept card money: no card payment is recorded and neither task offers Retry", async () => {
      const unanswered = await cardBookingUnanswered(20_000);
      await cancelledKeeping(10_000);
      h.fake.payInvoice("bank transfer", h.fake.snapshot().invoices[0]!.invoiceID, 10_000);
      await h.resolve(unanswered.id, await h.invoiceNumber());
      await h.runWorkers();
      expect(h.paymentCents()).toEqual([10_000]);
      expect(await row(unanswered.id)).toMatchObject({ status: "SUCCEEDED" });
      const tasks = await reviewTasks();
      expect(tasks).toHaveLength(2);
      expect(tasks.find((task) => task.lastErrorCode === "PRIMARY_INVOICE_OVERBILLED")?.lastErrorMessage).toContain("do not void");
      expect(tasks.find((task) => task.lastErrorCode === "PRIMARY_INVOICE_UNMATCHED_CASH")?.lastErrorMessage).toContain("recorded no additional card payment");
      for (const task of tasks) expect(task.lastErrorMessage).not.toContain("Retry");
      await h.nothingWaiting();
    });

    it.each([false, true])("MUTATION: refunded in full, cancelled: %s, a bank transfer still needs a cash review", async (cancelled) => {
      const unanswered = await cardBookingUnanswered(10_000);
      if (cancelled) await h.prisma.booking.update({ where: { id: h.BOOKING }, data: { status: "CANCELLED" } });
      await h.prisma.payment.update({ where: { id: h.PAYMENT }, data: { status: "REFUNDED", refundedAmountCents: 10_000 } });
      h.fake.payInvoice("bank transfer", h.fake.snapshot().invoices[0]!.invoiceID, 4_000);
      await h.resolve(unanswered.id, await h.invoiceNumber());
      await h.runWorkers();
      expect(h.paymentCents()).toEqual([4_000]);
      const tasks = await reviewTasks();
      expect(tasks).toHaveLength(cancelled ? 2 : 1);
      expect(tasks.filter((task) => task.lastErrorCode === "PRIMARY_INVOICE_UNMATCHED_CASH")).toMatchObject([{ lastErrorMessage: expect.stringMatching(/already held \$40\.00 .*holds no card payment for this booking now, so it recorded none/) }]);
      await h.nothingWaiting();
    });

    it("refunded in full, the card payment itself on the invoice needs no cash review", async () => {
      const unanswered = await cardBookingUnanswered(10_000);
      const payment = await h.prisma.payment.update({ where: { id: h.PAYMENT }, data: { status: "REFUNDED", refundedAmountCents: 10_000 } });
      // Imported here, not at the top: it loads the Prisma client, which must not happen before the harness sets DATABASE_URL.
      const { primaryInvoiceStripePaymentReference } = await import("@/lib/xero-primary-invoice-fee-gap");
      h.fake.payInvoice("card", h.fake.snapshot().invoices[0]!.invoiceID, 10_000, primaryInvoiceStripePaymentReference(payment.stripePaymentIntentId));
      await h.resolve(unanswered.id, await h.invoiceNumber());
      await h.runWorkers();
      expect(await row(unanswered.id)).toMatchObject({ status: "SUCCEEDED" });
      expect(h.paymentCents()).toEqual([10_000]);
      expect(await reviewTasks()).toEqual([]);
      await h.nothingWaiting();
    });
  });

  describe("a booking change's extra invoice", () => {
    it("point 1: billed another way is recorded, links nothing, and the change is not billed again", async () => {
      await h.internetBankingBooking(20_000);
      await queueBookingInvoice();
      await h.runWorkers();
      h.xero.loseNext("createInvoices", "never-arrived");
      const editId = await h.priceChanges(30_000);
      const extra = await h.unansweredRow();
      expect(extra).toMatchObject({ localModel: "BookingModification", localId: editId });

      expect(await h.resolve(extra.id)).toMatchObject({ status: 400, said: expect.stringMatching(/type its number.*billed another way/) });
      expect(await h.resolve(extra.id, "INV-1", { billedAnotherWay: true })).toMatchObject({ status: 400, said: expect.stringMatching(/not both/) });
      expect(await h.resolve(extra.id, undefined, { billedAnotherWay: true })).toMatchObject({ status: 200 });
      await h.runWorkers();
      expect(h.invoiceCents()).toEqual([20_000]);
      expect(await h.prisma.xeroObjectLink.count({ where: { localModel: "BookingModification", localId: editId, active: true } })).toBe(0);
      await h.nothingWaiting();
    });

    it("MUTATION: another booking's 100 dollar extra invoice is refused by its reference, and one with a person's own words is taken", async () => {
      await h.internetBankingBooking(20_000);
      await queueBookingInvoice();
      await h.runWorkers();
      h.xero.loseNext("createInvoices", "never-arrived");
      const editId = await h.priceChanges(30_000);
      const extra = await h.unansweredRow();
      await h.bookingOfTwoNights("clxother1198b", 20_000);
      h.fake.createInvoice("their-extra", h.contact(), 10_000, "Supplementary for booking clxother (original: inv-9)");
      expect(await h.resolve(extra.id, await h.invoiceNumber())).toMatchObject({ status: 409, said: expect.stringMatching(/another booking.*does not bill this change/) });
      expect(await h.prisma.xeroObjectLink.count({ where: { localModel: "BookingModification", localId: editId, active: true } })).toBe(0);

      const byHand = h.fake.createInvoice("by-hand", h.contact(), 10_000, "Booking transfer").invoiceID;
      expect(await h.resolve(extra.id, await h.invoiceNumber())).toMatchObject({ status: 200 });
      expect(await h.prisma.xeroObjectLink.findFirstOrThrow({ where: { localModel: "BookingModification", localId: editId, active: true } })).toMatchObject({ xeroObjectId: byHand, role: "SUPPLEMENTARY_INVOICE" });
      await h.nothingWaiting();
    });

    it.each([["a booking", "an extra invoice"], ["an extra invoice", "a booking"]] as const)("MUTATION: one 200 dollar invoice named for %s and, before that commits, for %s: it is recorded once", async (...[first]) => {
      const OTHER = "clxother1198b";
      await h.internetBankingBooking(20_000);
      await queueBookingInvoice();
      await h.runWorkers();
      h.xero.loseNext("createInvoices", "never-arrived");
      const editId = await h.priceChanges(40_000);
      const extra = await h.unansweredRow();
      await h.bookingOfTwoNights(OTHER, 20_000);
      await h.prisma.payment.create({ data: { id: "race-1198-other-payment", bookingId: OTHER, amountCents: 20_000, source: "INTERNET_BANKING", status: "PENDING" } });
      h.xero.loseNext("createInvoices", "never-arrived");
      await h.outbox.enqueueXeroBookingInvoiceOperation(OTHER, { invoiceEmailDelivery: null });
      await h.runWorkers();
      const own = await h.prisma.xeroSyncOperation.findFirstOrThrow({ where: { localId: "race-1198-other-payment", queueType: "BOOKING_INVOICE" } });
      expect([extra, own].map((row) => [row.status, row.lastErrorCode])).toEqual([["FAILED", "XERO_WRITE_UNANSWERED"], ["FAILED", "XERO_WRITE_UNANSWERED"]]);
      const byHand = h.fake.createInvoice("by-hand", h.contact(), 20_000).invoiceID;
      const number = await h.invoiceNumber();
      const [one, two] = first === "a booking" ? [own, extra] : [extra, own];

      const commit = holdOnceNamed(one.id);
      const naming = h.resolve(one.id, number);
      await commit.arrived;
      const beside = h.resolve(two.id, number);
      try {
        await vi.waitFor(async () => {
          const [locks] = await h.prisma.$queryRaw<Array<{ waiting: number }>>`
            SELECT COUNT(*)::int AS waiting FROM pg_locks
            WHERE database = (SELECT oid FROM pg_database WHERE datname = current_database())
              AND locktype = 'advisory' AND NOT granted`;
          expect(locks!.waiting).toBe(1);
        }, 5_000);
      } finally {
        commit.open();
        await Promise.allSettled([naming, beside]);
      }

      expect(await naming).toMatchObject({ status: 200 });
      expect(await beside).toEqual({ status: 409, said: invoiceUsedElsewhereMessage(number) });
      expect(await h.prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: two.id } })).toMatchObject({ status: "FAILED", manuallyResolvedAt: null, xeroObjectId: null });
      await h.runWorkers();
      const links = await h.prisma.xeroObjectLink.findMany({ where: { xeroObjectId: byHand, active: true }, select: { localId: true } });
      expect(links).toEqual([{ localId: first === "a booking" ? "race-1198-other-payment" : editId }]);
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

    it("point 1: the organiser's page still reads the unanswered invoice after a copy of it is closed", async () => {
      const { loadBookingDetail } = await import("@/app/(authenticated)/bookings/[id]/_lib/load-booking-detail");
      const settlement = await h.groupSettlement(24_000);
      h.xero.loseNext("createInvoices", "made");
      await settlement.queue({ newAttempt: false });
      await h.runWorkers();
      await settlement.queue({ newAttempt: false });
      await h.runWorkers();
      expect(await h.statuses("INVOICE")).toEqual(["FAILED", "CANCELLED"]);
      expect((await loadBookingDetail(h.BOOKING))?.groupSettlementInvoiceCreate).toMatchObject({ status: "FAILED" });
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

    it("point 6: the officers are told once when the same 40 dollar note goes unanswered twice", async () => {
      h.xero.loseNext("createCreditNotes", "never-arrived");
      await appliedCredit(4_000, 4_000, false);
      await h.runWorkers();
      const first = await h.unansweredRow();
      h.xero.loseNext("createCreditNotes", "never-arrived");
      await h.retry(first.id);
      await h.runWorkers();
      expect(h.xero.allLost()).toBe(true);
      const second = await h.unansweredRow();
      expect(second.id).not.toBe(first.id);
      // The Retry that let the first go does not settle the one sent after it: the allocation still waits, for that one.
      expect(await parentRow()).toMatchObject({ status: "PENDING", lastErrorMessage: expect.stringContaining(second.id) });
      expect(await h.toldOf()).toEqual([first.correlationKey]);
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

    it("point 3: a found note the officer already put on the invoice is not allocated to it again", async () => {
      h.xero.loseNext("createCreditNotes", "made");
      await appliedCredit(10_000, 4_000, false);
      await h.runWorkers();
      const note = await h.unansweredRow();
      const { invoices, creditNotes } = h.fake.snapshot();
      h.fake.allocate("by-hand", creditNotes[0]!.creditNoteID, invoices[0]!.invoiceID, 4_000);
      h.xero.forget();
      expect(await h.resolve(note.id, await h.noteNumber())).toMatchObject({ status: 200 });
      await h.runWorkers();
      expect([h.noteCents(), h.allocationCents()]).toEqual([[4_000], [4_000]]);
      expect(h.xero.sent).toEqual([]);
      expect(await stamped()).toBe(creditNotes[0]!.creditNoteID);
      await h.nothingWaiting();
    });

    it("point 2: an allocation Xero holds for another slice of the same note, invoice and cents is not taken for this one", async () => {
      await appliedCredit(10_000, 4_000, true);
      await h.runWorkers();
      const { invoices, creditNotes, allocations } = h.fake.snapshot();
      expect(allocations.map((allocation) => allocation.amountCents)).toEqual([4_000]);
      const { creditNoteAllocationAlreadyInXero } = await import("@/lib/xero-unrecorded-allocation");
      const sought = { creditNoteId: creditNotes[0]!.creditNoteID, invoiceId: invoices[0]!.invoiceID, cents: 4_000 };
      expect(await creditNoteAllocationAlreadyInXero({ ...sought, localId: "another-slice" })).toBe(false);
      expect(await creditNoteAllocationAlreadyInXero({ ...sought, cents: 3_999, localId: null })).toBe(false);
      // Xero holds a second one that no slice has recorded: that one is this slice's.
      h.fake.allocate("second-slice", sought.creditNoteId, sought.invoiceId, 4_000);
      expect(await creditNoteAllocationAlreadyInXero({ ...sought, localId: "another-slice" })).toBe(true);
    });
  });

  describe("the note behind a member's credit", () => {
    /** An officer's 40 dollar grant, whose note Xero made and never answered for. */
    async function grantUnanswered() {
      const contact = h.fake.createContact("contact", "Una Swered").contactID;
      await h.prisma.member.update({ where: { id: h.MEMBER }, data: { xeroContactId: contact } });
      const credit = await h.prisma.memberCredit.create({ data: { memberId: h.MEMBER, amountCents: 4_000, type: "ADMIN_ADJUSTMENT", description: "Granted", createdAt: new Date(Date.now() - 86_400_000) } });
      const { enqueueAdminGrantCreditNote } = await import("@/lib/admin-grant-credit-note");
      await h.prisma.$transaction((tx) => enqueueAdminGrantCreditNote(tx, { id: credit.id, amountCents: 4_000, mappingKey: "hutFeeRefunds" }));
      h.xero.loseNext("createCreditNotes", "made");
      await h.runWorkers();
      expect(h.noteCents()).toEqual([4_000]);
      return { creditId: credit.id, contact, row: await h.unansweredRow() };
    }
    const backing = async (id: string) => (await h.prisma.memberCredit.findUniqueOrThrow({ where: { id } })).xeroCreditNoteId;
    const untouched = async (operationId: string, creditId: string) => {
      expect(await h.prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: operationId } })).toMatchObject({ status: "FAILED", manuallyResolvedAt: null, xeroObjectId: null, xeroObjectNumber: null });
      expect(await backing(creditId)).toBeNull();
      expect(await h.prisma.xeroObjectLink.count({ where: { localId: { in: [creditId, h.PAYMENT] }, xeroObjectType: "CREDIT_NOTE", active: true } })).toBe(0);
    };

    it("point 4: a grant's note resolved before the app asked its number still takes it, and the credit is spent from that one note", async () => {
      const { row, creditId } = await grantUnanswered();
      await h.prisma.xeroSyncOperation.update({ where: { id: row.id }, data: { manuallyResolvedAt: new Date(), manuallyResolvedReason: "In Xero", manuallyResolvedById: h.OFFICER } });
      await h.internetBankingBooking(20_000);
      await queueBookingInvoice();
      await h.runWorkers();
      await h.prisma.memberCredit.create({ data: { memberId: h.MEMBER, amountCents: -4_000, type: "BOOKING_APPLIED", description: "Applied", appliedToBookingId: h.BOOKING } });
      await queueAppliedCredit();
      await h.runWorkers();
      expect(await parentRow()).toMatchObject({ status: "PENDING", lastErrorMessage: expect.stringContaining(row.id) });

      expect(await h.resolve(row.id)).toMatchObject({ status: 400, said: expect.stringMatching(/type its credit note number.*make one there for the same amount/) });
      const { manuallyResolvedAt } = await h.prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: row.id } });
      expect(await h.resolve(row.id, await h.noteNumber())).toMatchObject({ status: 200 });
      expect(await h.prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ manuallyResolvedAt, manuallyResolvedReason: "In Xero" });
      await h.runWorkers();
      expect([h.noteCents(), h.allocationCents()]).toEqual([[4_000], [4_000]]);
      expect(await backing(creditId)).toBe(h.fake.snapshot().creditNotes[0]!.creditNoteID);
      await h.nothingWaiting();
    });

    it("point 9: the member's credit ledger is locked while the note is recorded on their credit", async () => {
      const { row } = await grantUnanswered();
      ledger.held = [];
      expect(await h.resolve(row.id, await h.noteNumber())).toMatchObject({ status: 200 });
      expect(ledger.held).toEqual([true]);
    });

    it("point 4: the member's other 40 dollar note, refunded in cash or part used, is refused, and the right number is then taken", async () => {
      const { row, creditId, contact } = await grantUnanswered();
      const right = await h.noteNumber();
      const spent = h.fake.createCreditNote("spent", contact, 4_000).creditNoteID;
      h.fake.payCreditNote("cash", spent, 4_000);
      expect(await h.resolve(row.id, await h.noteNumber())).toMatchObject({ status: 409, said: expect.stringMatching(/already been refunded or used in Xero/) });
      await untouched(row.id, creditId);

      const partRefunded = h.fake.createCreditNote("part", contact, 4_000).creditNoteID;
      h.fake.payCreditNote("part-cash", partRefunded, 1);
      expect(await h.resolve(row.id, await h.noteNumber())).toMatchObject({ status: 409, said: expect.stringMatching(/already been refunded or used in Xero/) });
      await untouched(row.id, creditId);

      expect(await h.resolve(row.id, right)).toMatchObject({ status: 200 });
      expect(await backing(creditId)).toBe(h.fake.snapshot().creditNotes[0]!.creditNoteID);
    });

    it("point 8: a grant whose credit already names its note asks for no number, and its Retry finishes it with no second note", async () => {
      const { row, creditId } = await grantUnanswered();
      const noteId = h.fake.snapshot().creditNotes[0]!.creditNoteID;
      const { resolveCreditNotePrompt } = await import("@/lib/xero-resolve-refund-note");
      const { findMemberCreditNotesOnRecord } = await import("@/lib/xero-resolve-member-credit-note");
      const prompt = async () => {
        const now = await h.prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: row.id } });
        return resolveCreditNotePrompt(now, false, (await findMemberCreditNotesOnRecord([now])).has(now.id));
      };
      expect(await prompt()).toMatchObject({ resolveAsksCreditNoteNumber: true, resolveCreditNoteAmountCents: 4_000 });

      await h.prisma.memberCredit.update({ where: { id: creditId }, data: { xeroCreditNoteId: noteId } });
      const says = /already has this credit note's number.*Press Retry to finish this operation/;
      expect(await prompt()).toEqual({ resolveAsksCreditNoteNumber: false, resolveCreditNoteAmountCents: null, resolveCreditNoteBacksCredit: true, resolveRefusal: expect.stringMatching(says) });
      expect(await h.resolve(row.id)).toMatchObject({ status: 409, said: expect.stringMatching(says) });
      expect(await h.resolve(row.id, await h.noteNumber())).toMatchObject({ status: 409, said: expect.stringMatching(says) });

      h.xero.forget();
      await h.retry(row.id);
      expect([h.noteCents(), h.xero.sent]).toEqual([[4_000], []]);
      expect(await backing(creditId)).toBe(noteId);
      await h.nothingWaiting();

      // Resolved instead, before the app asked for the number: nothing is left to say.
      await h.prisma.xeroSyncOperation.update({ where: { id: row.id }, data: { status: "FAILED", xeroObjectId: null, xeroObjectNumber: null, manuallyResolvedAt: new Date(), manuallyResolvedReason: "In Xero", manuallyResolvedById: h.OFFICER } });
      expect(await prompt()).toMatchObject({ resolveAsksCreditNoteNumber: false, resolveRefusal: null });
    });

    it("point 4: a note for other cents, or one that backs another credit, is refused and nothing is recorded", async () => {
      const { row, creditId, contact } = await grantUnanswered();
      const right = await h.noteNumber();
      h.fake.createCreditNote("other", contact, 4_001);
      expect(await h.resolve(row.id, await h.noteNumber())).toMatchObject({ status: 409, said: expect.stringMatching(/\$40\.01.*\$40\.00/) });
      await untouched(row.id, creditId);

      const other = await h.prisma.memberCredit.create({ data: { memberId: h.MEMBER, amountCents: 4_000, type: "ADMIN_ADJUSTMENT", description: "Another", xeroCreditNoteId: h.fake.snapshot().creditNotes[0]!.creditNoteID } });
      expect(await h.resolve(row.id, right)).toMatchObject({ status: 409, said: expect.stringMatching(/already recorded/) });
      await untouched(row.id, creditId);
      await h.prisma.memberCredit.delete({ where: { id: other.id } });
      expect(await h.resolve(row.id, right)).toMatchObject({ status: 200 });
    });

    it("point 4: a retry that ran while the officer was resolving refuses the number, and one beside the mark takes it back", async () => {
      const { row, creditId } = await grantUnanswered();
      const { buildXeroOperationRequeueCorrelationKey } = await import("@/lib/xero-requeue-key");
      const ran = await h.prisma.xeroSyncOperation.create({ data: { direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "REQUEUE", status: "FAILED", correlationKey: buildXeroOperationRequeueCorrelationKey(row.id), startedAt: new Date(Date.now() + 1_000), completedAt: new Date(Date.now() + 2_000) } });
      expect(await h.resolve(row.id, await h.noteNumber())).toMatchObject({ status: 409, said: expect.stringMatching(/A retry of this credit note ran while you were resolving it/) });
      await untouched(row.id, creditId);
      await h.prisma.xeroSyncOperation.delete({ where: { id: ran.id } });

      beside.retry = { id: "beside", status: "RUNNING", startedAt: new Date() };
      try {
        expect(await h.resolve(row.id, await h.noteNumber())).toMatchObject({ status: 409, said: expect.stringMatching(/retry/i) });
      } finally {
        beside.retry = null;
      }
      await untouched(row.id, creditId);
      // The mark taken back leaves nothing in the way of the next answer.
      expect(await h.resolve(row.id, await h.noteNumber())).toMatchObject({ status: 200 });
      expect(await backing(creditId)).toBe(h.fake.snapshot().creditNotes[0]!.creditNoteID);
    });

    it("point 4: a note the booking no longer needs is not recorded, and its Retry then makes none", async () => {
      h.xero.loseNext("createCreditNotes", "made");
      await appliedCredit(4_000, 4_000, false);
      await h.runWorkers();
      const note = await h.unansweredRow();
      await h.prisma.memberCredit.deleteMany({ where: { memberId: h.MEMBER, type: "BOOKING_APPLIED" } });
      expect(await h.resolve(note.id, await h.noteNumber())).toMatchObject({ status: 409, said: expect.stringMatching(/no longer needs this credit note.*Void it in Xero.*press Retry/) });
      h.fake.voidCreditNote(h.fake.snapshot().creditNotes[0]!.creditNoteID);
      await h.retry(note.id);
      expect([h.noteCents(), h.allocationCents()]).toEqual([[], []]);
      await h.nothingWaiting();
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
