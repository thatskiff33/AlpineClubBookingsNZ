/**
 * Real-PostgreSQL proof of ALP-1119 (`INV-PAY-183`): every retry
 * of a failed supplementary invoice bills what it was QUEUED to bill, however
 * many times it has failed.
 *
 * Two booking changes, $50 and $40, are billed on one combined invoice anchored
 * on the first. An officer's Retry runs on a new row that holds only the Xero
 * body, and retrying THAT row used to bill the first change alone: $50 went out
 * and nothing asked for the $40.
 *
 * REAL: the combined invoice's enqueue, the outbox worker, the failures list
 * that decides which row an officer may retry, the Retry button's enqueue, the
 * Retry all route, the retry worker and the invoice sender. SEEDED: the paid
 * booking and its changes. FAKE: Xero (no provider call).
 */
import type { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { FROZEN_TEST_CLOCK_BASE_ISO } from "./helpers/clock";
import { cleanHistories, createHistoryBooking, historyNames, seedHistoryFixtures } from "./support/booking-ledger-history";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { drainOfficerRetries, fakeXero, officerRetry, paidCardBooking, runOutboxRow, xeroRefusal, type SentDocument, type SentPayment } from "./support/xero-queued-request-fixtures";

// The Retry all route's guard: an officer who may edit finance. Its real module needs a Next.js request.
vi.mock("@/lib/session-guards", () => ({
  requireAdmin: async () => ({ ok: true, session: { user: { id: "race-alp1119-officer" } } }),
}));

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const PREFIX = "race-alp1119-";
const names = historyNames(PREFIX);

type Paid = "card" | "bank transfer";
type Press = "Retry" | "Retry all";

let prisma: PrismaClient;
let sequence = 0;

(RUN ? describe : describe.skip)(
  "a supplementary invoice bills what it was queued to bill, however often its retry fails - real PostgreSQL (ALP-1119)",
  { timeout: 180_000 },
  () => {
    const sent: SentDocument[] = [];
    const paid: SentPayment[] = [];
    const refuse = new Map<string, () => Error>();

    beforeAll(async () => {
      assertSafeRaceDbUrl(RACE_DB_URL, "Supplementary invoice retries (ALP-1119)");
      process.env.DATABASE_URL = RACE_DB_URL;
      ({ prisma } = await import("@/lib/prisma"));
      await cleanHistories(prisma, PREFIX);
      await seedHistoryFixtures(prisma, PREFIX);
    }, 120_000);

    beforeEach(async () => {
      vi.setSystemTime(new Date(FROZEN_TEST_CLOCK_BASE_ISO));
      sent.length = 0;
      paid.length = 0;
      refuse.clear();
      await fakeXero(PREFIX, sent, refuse, paid);
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      vi.setSystemTime(new Date(FROZEN_TEST_CLOCK_BASE_ISO));
      await prisma.xeroObjectLink.deleteMany({ where: { localId: { startsWith: PREFIX } } });
      const rows = await prisma.xeroSyncOperation.findMany({ where: { localId: { startsWith: PREFIX } }, select: { id: true } });
      await prisma.xeroSyncOperation.deleteMany({ where: { OR: rows.map((row) => ({ correlationKey: { contains: row.id } })) } });
      await prisma.xeroSyncOperation.deleteMany({ where: { OR: [{ localId: { startsWith: PREFIX } }, { correlationKey: { contains: PREFIX } }] } });
    });

    afterAll(async () => {
      if (prisma) await cleanHistories(prisma, PREFIX);
    }, 120_000);

    const tick = () => vi.setSystemTime(new Date(Date.now() + 60_000));

    /** A booking whose primary Xero invoice is raised, paid by card or by bank transfer. */
    async function invoicedBooking(by: Paid): Promise<string> {
      const bookingId = `${PREFIX}b${++sequence}`;
      if (by === "card") {
        const { invoiceRow } = await paidCardBooking(prisma, names, bookingId, 20_000);
        expect(await runOutboxRow(prisma, invoiceRow, PREFIX)).toMatchObject({ succeeded: 1 });
      } else {
        await createHistoryBooking(prisma, names, bookingId, { payment: { amountCents: 20_000, source: "INTERNET_BANKING", xeroInvoiceId: `${bookingId}-invoice` } });
      }
      sent.length = 0;
      paid.length = 0;
      return bookingId;
    }

    async function change(bookingId: string, name: string, priceDiffCents: number, changeFeeCents = 0): Promise<string> {
      const id = `${bookingId}-${name}`;
      await prisma.bookingModification.create({
        data: { id, bookingId, memberId: names.officerId, modificationType: "BATCH_MODIFY", previousData: {}, newData: {}, priceDiffCents, changeFeeCents },
      });
      return id;
    }

    /** The card payment the member made for `cents` of changes, captured after them. */
    async function capture(bookingId: string, cents: number): Promise<string> {
      tick();
      const intent = `pi_${bookingId}-extra-${cents}`;
      await prisma.paymentTransaction.create({
        data: { paymentId: `${bookingId}-payment`, kind: "ADDITIONAL", status: "SUCCEEDED", amountCents: cents, stripePaymentIntentId: intent },
      });
      return intent;
    }

    async function queueInvoice(input: { bookingId: string; anchor: string; cents: number; by: Paid; bills?: string[]; feeCents?: number }): Promise<string> {
      const feeCents = input.feeCents ?? 0;
      const intent = input.by === "card" ? await capture(input.bookingId, input.cents) : null;
      const { enqueueXeroSupplementaryInvoiceOperation } = await import("@/lib/xero-supplementary-invoice-enqueue");
      const queued = await enqueueXeroSupplementaryInvoiceOperation(
        { bookingId: input.bookingId, priceDiffCents: input.cents - feeCents, changeFeeCents: feeCents, bookingModificationId: input.anchor },
        {
          recordPayment: Boolean(intent),
          ...(input.bills
            ? { primaryInvoiceGap: { coveredCaptures: intent ? [{ paymentIntentId: intent, cents: input.cents }] : [], billedChangeIds: input.bills, shortfallOfInvoiceId: "inv-first" } }
            : { paymentIntentId: intent }),
        },
      );
      expect(queued.outcome).toBe("covers-total");
      return queued.queueOperationId!;
    }

    /** The combined invoice for two changes, queued on the first and refused by Xero once. */
    async function failedCombined(input: { by: Paid; first?: number; second?: number }) {
      const { first = 5_000, second = 4_000 } = input;
      const bookingId = await invoicedBooking(input.by);
      const anchor = await change(bookingId, "first", first);
      const other = await change(bookingId, "second", second);
      const queuedRow = await queueInvoice({ bookingId, anchor, cents: first + second, by: input.by, bills: [anchor, other] });
      await failTheSend(queuedRow);
      return { bookingId, anchor, other, queuedRow };
    }

    async function failTheSend(operationId: string) {
      refuse.set("createInvoices", () => xeroRefusal("Xero refused the invoice"));
      expect(await runOutboxRow(prisma, operationId, PREFIX)).toMatchObject({ failed: 1 });
      expect(sent).toEqual([]);
    }

    /** The failed rows an officer is offered a Retry on, as the failures list and Retry all read them. */
    async function offered() {
      const { getFailedXeroOperationOverview } = await import("@/lib/xero-admin-failures");
      const overview = await getFailedXeroOperationOverview({ limit: 1_000 });
      return overview.activeOperations.filter((row) => row.localId?.startsWith(PREFIX));
    }

    /** Press the button, then run the retry worker. Returns the reasons Retry all gave for what it skipped. */
    async function press(button: Press): Promise<string[]> {
      tick();
      const rows = await offered();
      expect(rows).toHaveLength(1);
      if (button === "Retry") {
        const { enqueueXeroSyncOperationRetry } = await import("@/lib/xero-operation-queue");
        await enqueueXeroSyncOperationRetry(rows[0]!.id, { createdByMemberId: names.officerId });
        await drainOfficerRetries();
        return [];
      }
      const failures = await import("@/lib/xero-admin-failures");
      const schedule = await import("@/lib/schedule-after-response");
      const audit = await import("@/lib/audit");
      const overview = await failures.getFailedXeroOperationOverview({ limit: 1_000 });
      const stubs = [
        // The database is shared: this suite's rows only.
        vi.spyOn(failures, "getFailedXeroOperationOverview").mockResolvedValue({ ...overview, activeOperations: rows }),
        vi.spyOn(schedule, "scheduleAfterResponse").mockImplementation(() => undefined),
        vi.spyOn(audit, "logAudit").mockImplementation(() => undefined),
      ];
      const { POST } = await import("@/app/api/admin/xero/operations/retry-all/route");
      const response = await POST(new Request("http://localhost/api/admin/xero/operations/retry-all", { method: "POST" }));
      const body = (await response.json()) as { skippedOperations?: Array<{ reason: string }> };
      stubs.forEach((stub) => stub.mockRestore());
      await drainOfficerRetries();
      return (body.skippedOperations ?? []).map((row) => row.reason);
    }

    async function pressAndFail(button: Press) {
      refuse.set("createInvoices", () => xeroRefusal("Xero refused the invoice again"));
      await press(button);
      expect(refuse.size, "the retry never reached Xero").toBe(0);
      expect(sent).toEqual([]);
    }

    const invoicesCents = () => sent.filter((document) => document.operation === "createInvoices").map((document) => document.cents);

    for (const by of ["card", "bank transfer"] as const) {
      for (const [shape, first, second] of [
        ["a $50 rise", 5_000, 4_000],
        ["a $10 fall", -1_000, 10_000],
        ["no change in price", 0, 9_000],
      ] as const) {
        for (const [failures, button] of [
          [2, "Retry"],
          [2, "Retry all"],
          [3, "Retry"],
          [3, "Retry all"],
        ] as const) {
          it(`paid by ${by}, linked to ${shape}: after ${failures} failures, ${button} bills the whole $90.00 once`, async () => {
            await failedCombined({ by, first, second });
            for (let failure = 1; failure < failures; failure += 1) await pressAndFail(button);

            expect(await press(button)).toEqual([]);

            expect(invoicesCents()).toEqual([9_000]);
            expect(paid.map((payment) => payment.cents)).toEqual(by === "card" ? [9_000] : []);
            expect(await offered(), "the failures list still offers a retry of a sent invoice").toEqual([]);
          });
        }
      }

      it(`paid by ${by}: one change's own $50.00 invoice is billed as before, after three failures`, async () => {
        const bookingId = await invoicedBooking(by);
        const anchor = await change(bookingId, "only", 5_000);
        await failTheSend(await queueInvoice({ bookingId, anchor, cents: 5_000, by }));
        await pressAndFail("Retry");
        await pressAndFail("Retry");

        await press("Retry");

        expect(invoicesCents()).toEqual([5_000]);
        expect(paid.map((payment) => payment.cents)).toEqual(by === "card" ? [5_000] : []);
      });
    }

    /** Every attempt to send the invoice, oldest first (an officer's Retry also leaves a row of its own). */
    const attemptsOn = (anchor: string) => prisma.xeroSyncOperation.findMany({ where: { localId: anchor, operationType: "CREATE" }, orderBy: { createdAt: "asc" } });
    /** The void, as an inbound read of the invoice stamps it. */
    const voidInvoices = (anchor: string) => prisma.xeroObjectLink.updateMany({ where: { localId: anchor, role: "SUPPLEMENTARY_INVOICE" }, data: { metadata: { status: "VOIDED" } } });
    async function billed(bookingId: string) {
      const { supplementaryBilledCents } = await import("@/lib/xero-inbound/supplementary-billed");
      return prisma.$transaction((tx) => supplementaryBilledCents(tx, bookingId, { exceptModificationIds: [], notYetLinked: true }));
    }

    it("every attempt asks Xero under the one key, so an invoice Xero made without the app hearing back is not made twice", async () => {
      const { anchor } = await failedCombined({ by: "card" });
      await pressAndFail("Retry");
      await pressAndFail("Retry all");
      await press("Retry");
      const attempts = await attemptsOn(anchor);
      expect(attempts.map((row) => row.status)).toEqual(["FAILED", "FAILED", "FAILED", "SUCCEEDED"]);
      expect(new Set(attempts.map((row) => row.idempotencyKey)).size).toBe(1);
    });

    it.each(["Retry", "Retry all"] as const)("MUTATION: five minutes after a send Xero never answered, %s sends nothing and says to check Xero first (ALP-1154)", async (button) => {
      const { anchor, queuedRow } = await failedCombined({ by: "card" });
      const { returnOutboxRowToPending, UNCLAIMED } = await import("@/lib/xero-outbox-pending-request");
      await returnOutboxRowToPending({ operationId: queuedRow, where: { status: "FAILED" }, data: UNCLAIMED, request: { keep: true } });
      refuse.set("createInvoices", () => new Error("socket hang up"));
      expect(await runOutboxRow(prisma, queuedRow, PREFIX)).toMatchObject({ failed: 1 });
      for (let minute = 0; minute < 5; minute += 1) tick();

      const pressed = await press(button).catch((error: Error) => [error.message]);

      expect(pressed).toEqual([expect.stringContaining("may already be in Xero")]);
      // The booking is paid by card, and the invoice bills two changes: the officer is told of both.
      expect(pressed[0]).toMatch(/raise by hand only what is missing for this booking change\..*resolved\. This operation bills more than one booking change.* If the member has already paid this charge by card/);
      expect(await attemptsOn(anchor)).toHaveLength(1);
      expect(sent).toEqual([]);
    });

    it("a $50.00 invoice the fault already sent: Retry all says why it stops, and once that invoice is voided the $90.00 is billed", async () => {
      const { bookingId, anchor } = await failedCombined({ by: "bank transfer" });
      await pressAndFail("Retry");
      const { createXeroSupplementaryInvoice } = await import("@/lib/xero-supplementary-invoices");
      const { CLUB_FORMAT_TEST } = await import("./support/club-format-fixture");
      tick();
      await createXeroSupplementaryInvoice({ bookingId, bookingModificationId: anchor, priceDiffCents: 5_000, changeFeeCents: 0, recordPayment: false, repairExistingLink: true, format: CLUB_FORMAT_TEST });
      expect(invoicesCents()).toEqual([5_000]);
      expect(await billed(bookingId)).toBe(9_000);

      expect(await press("Retry all")).toEqual([expect.stringContaining("An invoice for this booking change is already in Xero")]);
      expect(invoicesCents()).toEqual([5_000]);

      await voidInvoices(anchor);
      expect(await billed(bookingId), "the $90.00 is still to be billed").toBe(9_000);

      expect(await press("Retry all")).toEqual([]);
      expect(invoicesCents()).toEqual([5_000, 9_000]);
      expect(await billed(bookingId)).toBe(9_000);
      expect(await offered()).toEqual([]);
    });

    it("a retry already queued when the other change's own invoice goes out sends nothing, and says why", async () => {
      const { other } = await failedCombined({ by: "bank transfer" });
      const { enqueueXeroSyncOperationRetry } = await import("@/lib/xero-operation-queue");
      const requeued = await enqueueXeroSyncOperationRetry((await offered())[0]!.id, { createdByMemberId: names.officerId });
      await prisma.xeroObjectLink.create({
        data: { localModel: "BookingModification", localId: other, xeroObjectType: "INVOICE", xeroObjectId: `${other}-invoice`, role: "SUPPLEMENTARY_INVOICE", active: true },
      });

      await drainOfficerRetries();

      expect(sent).toEqual([]);
      const asked = await prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: requeued.queueOperationId } });
      expect(asked).toMatchObject({ status: "FAILED", lastErrorMessage: expect.stringContaining("already in Xero") });
    });

    for (const [shape, cents] of [["a combined $90.00", 9_000], ["one change's own $50.00", 5_000]] as const) {
      it(`${shape} invoice that a retry raised but whose card payment Xero refused is repaired with the payment first queued, once`, async () => {
        const own = cents === 5_000;
        const bookingId = await invoicedBooking("card");
        const anchor = await change(bookingId, "first", 5_000);
        const bills = own ? undefined : [anchor, await change(bookingId, "second", 4_000)];
        await failTheSend(await queueInvoice({ bookingId, anchor, cents, by: "card", bills }));
        refuse.set("createPayments", () => new Error("Xero refused the payment"));
        await press("Retry");
        expect(invoicesCents()).toEqual([cents]);
        expect(paid).toEqual([]);
        const partial = (await attemptsOn(anchor)).at(-1)!;
        expect(partial.status).toBe("PARTIAL");

        const { enqueueXeroSyncOperationRetry } = await import("@/lib/xero-operation-queue");
        tick();
        await enqueueXeroSyncOperationRetry(partial.id, { createdByMemberId: names.officerId });
        await drainOfficerRetries();

        expect(invoicesCents()).toEqual([cents]);
        expect(paid.map((payment) => payment.cents)).toEqual([cents]);
        expect((await attemptsOn(anchor)).at(-1)!.status).toBe("SUCCEEDED");
        // The receipt names the one card payment a change's own request names; a combined one names its captures on its row.
        const receipts = await prisma.memberMoneyExportManifest.findMany({ where: { bookingId, documentRole: "CAPTURE_RECEIPT", providerInvoiceId: { in: paid.map((payment) => payment.paymentID) } } });
        expect(receipts).toHaveLength(own ? 1 : 0);
      });
    }

    describe("beside another request for the same change", () => {
      /** Two requests on one change's anchor, refused by Xero once each unless sent: the smaller, then the larger. */
      async function twoRequests(first: number, second: number, over: { feeCents?: number } = {}) {
        const bookingId = await invoicedBooking("bank transfer");
        const anchor = await change(bookingId, "only", 5_000);
        const firstRow = await queueInvoice({ bookingId, anchor, cents: first, by: "bank transfer" });
        await failTheSend(firstRow);
        const secondRow = await queueInvoice({ bookingId, anchor, cents: second, by: "bank transfer", ...over });
        return { bookingId, anchor, firstRow, secondRow };
      }
      const send = async (id: string) => expect(await runOutboxRow(prisma, id, PREFIX)).toMatchObject({ succeeded: 1 });
      /** Dates a row the newest on its change: the outbox run here made it the oldest. */
      const makeNewest = async (id: string) => {
        tick();
        await prisma.xeroSyncOperation.update({ where: { id }, data: { createdAt: new Date() } });
      };
      async function retry(id: string) {
        tick();
        await officerRetry(id, names.officerId);
      }
      /** The click is refused with these words, and nothing more reaches Xero. */
      async function refused(id: string, ...words: string[]) {
        const before = sent.length;
        const refusal = await retry(id).then(() => "", (error: Error) => error.message);
        for (const each of words) expect(refusal).toContain(each);
        expect(sent).toHaveLength(before);
      }

      it("MUTATION: the larger $90.00 went out on its own queued row and was voided: the $50.00 is not sent", async () => {
        const { anchor, firstRow, secondRow } = await twoRequests(5_000, 9_000);
        await send(secondRow);
        await voidInvoices(anchor);
        await refused(firstRow, "A larger Xero invoice for this booking change was already sent", secondRow);
        expect(await press("Retry all")).toEqual([expect.stringContaining(secondRow)]);
        expect(invoicesCents()).toEqual([9_000]);
      });

      it("MUTATION: the $90.00 went out on an officer's Retry, its queued row still FAILED, and was voided: the $50.00 is not sent", async () => {
        const { anchor, firstRow, secondRow } = await twoRequests(5_000, 9_000);
        await failTheSend(secondRow);
        await refused(firstRow, `Retry operation ${secondRow} instead, which bills more`);
        await retry(secondRow);
        expect(invoicesCents()).toEqual([9_000]);
        const sentOn = (await attemptsOn(anchor)).at(-1)!;
        expect(sentOn).toMatchObject({ status: "SUCCEEDED", queueType: null });
        expect((await attemptsOn(anchor)).find((row) => row.id === secondRow)!.status).toBe("FAILED");
        await voidInvoices(anchor);
        await refused(firstRow, "A larger Xero invoice for this booking change was already sent", sentOn.id);
      });

      it("MUTATION: a stale $50.00 that failed after the $90.00 is refused for it, and does not stop it", async () => {
        const { firstRow, secondRow } = await twoRequests(9_000, 5_000);
        await failTheSend(secondRow);
        await makeNewest(secondRow);
        await refused(secondRow, `Retry operation ${firstRow} instead, which bills more`);
        await retry(firstRow);
        expect(invoicesCents()).toEqual([9_000]);
      });

      it("MUTATION: an equal $90.00 under another price and fee split does not stop the other", async () => {
        const { anchor, firstRow, secondRow } = await twoRequests(9_000, 9_000, { feeCents: 1_000 });
        await failTheSend(secondRow);
        const keys = (await attemptsOn(anchor)).map((row) => row.correlationKey);
        expect(new Set(keys).size).toBe(2);
        await retry(firstRow);
        expect(invoicesCents()).toEqual([9_000]);
        await refused(secondRow, "An invoice for this booking change is already in Xero");
      });

      it("MUTATION: a $90.00 made by hand before the $50.00 was queued still stops it", async () => {
        const bookingId = await invoicedBooking("bank transfer");
        const anchor = await change(bookingId, "only", 5_000);
        const larger = await queueInvoice({ bookingId, anchor, cents: 9_000, by: "bank transfer" });
        await failTheSend(larger);
        const madeByHandAt = new Date();
        tick();
        const smaller = await queueInvoice({ bookingId, anchor, cents: 5_000, by: "bank transfer" });
        // Since ALP-1225 nothing is queued beside a mark, but the release before did queue it: so the mark is written last, with its own earlier time.
        await prisma.xeroSyncOperation.update({ where: { id: larger }, data: { manuallyResolvedAt: madeByHandAt } });
        await failTheSend(smaller);
        await makeNewest(smaller);
        await refused(smaller, "already marked as made by hand in Xero", larger);
      });

      it("MUTATION: a $90.00 withdrawn before it was sent does not stop the $50.00", async () => {
        const { firstRow, secondRow } = await twoRequests(5_000, 9_000);
        await prisma.xeroSyncOperation.update({ where: { id: secondRow }, data: { status: "CANCELLED" } });
        await retry(firstRow);
        expect(invoicesCents()).toEqual([5_000]);
      });

      it("the reverse: the $50.00 went out and was voided, and the $90.00 goes out in full", async () => {
        const { anchor, firstRow, secondRow } = await twoRequests(9_000, 5_000);
        await send(secondRow);
        await voidInvoices(anchor);
        await retry(firstRow);
        expect(invoicesCents()).toEqual([5_000, 9_000]);
      });
    });

    it("MUTATION: a live $50.00 invoice with its card payment recorded: the $90.00 is refused, and no invoice or payment is sent", async () => {
      const bookingId = await invoicedBooking("card");
      const anchor = await change(bookingId, "first", 5_000);
      const second = await change(bookingId, "second", 4_000);
      const larger = await queueInvoice({ bookingId, anchor, cents: 9_000, by: "card", bills: [anchor, second] });
      await failTheSend(larger);
      const smaller = await queueInvoice({ bookingId, anchor, cents: 5_000, by: "card" });
      expect(await runOutboxRow(prisma, smaller, PREFIX)).toMatchObject({ succeeded: 1 });
      expect(paid.map((payment) => payment.cents)).toEqual([5_000]);

      const refusal = await officerRetry(larger, names.officerId).then(() => "", (error: Error) => error.message);

      expect(refusal).toContain("If it bills less and a payment is recorded on it, leave it, invoice the rest by hand in Xero");
      expect(refusal).toContain("do not ask them to pay it again");
      expect(invoicesCents()).toEqual([5_000]);
      expect(paid.map((payment) => payment.cents)).toEqual([5_000]);
    });

    it("one $90.00 card payment and an unpaid $50.00 invoice since voided: Retry bills $90.00 and records $90.00, once", async () => {
      const { bookingId, anchor, queuedRow } = await failedCombined({ by: "card" });
      const { createXeroSupplementaryInvoice } = await import("@/lib/xero-supplementary-invoices");
      const { CLUB_FORMAT_TEST } = await import("./support/club-format-fixture");
      await createXeroSupplementaryInvoice({ bookingId, bookingModificationId: anchor, priceDiffCents: 5_000, changeFeeCents: 0, recordPayment: false, repairExistingLink: true, format: CLUB_FORMAT_TEST });
      expect(paid).toEqual([]);
      await voidInvoices(anchor);

      tick();
      await officerRetry(queuedRow, names.officerId);

      expect(invoicesCents()).toEqual([5_000, 9_000]);
      expect(paid.map((payment) => payment.cents)).toEqual([9_000]);
      expect(await offered()).toEqual([]);
    });

    it("MUTATION: a combined invoice the primary invoice's own gap check queued is billed whole on its second retry", async () => {
      const bookingId = await invoicedBooking("bank transfer");
      const settled = { primaryInvoiceSettlement: { settledAgainstPrimaryInvoice: true } };
      const older = await change(bookingId, "first", 5_000);
      const newer = await change(bookingId, "second", 4_000);
      await prisma.bookingModification.updateMany({ where: { id: { in: [older, newer] } }, data: { newData: settled } });
      const { queuePrimaryInvoiceWorthGap } = await import("@/lib/xero-primary-invoice-fee-gap");
      const gap = await queuePrimaryInvoiceWorthGap({
        bookingId,
        atLink: {
          xeroInvoiceId: `${bookingId}-invoice`,
          billedChangeFeeCents: 0,
          billedTotalCents: 20_000,
          recordedChangeFeeCentsAtLink: 0,
          primaryInvoiceCashCents: 0,
          worth: { atBuildCents: 20_000, builtTotalCents: 20_000, atLinkCents: 29_000, markedModificationIdsAtBuild: [] },
          paymentIntentIdsRecordedAtLink: [],
        },
      });
      expect(gap).toMatchObject({ gapCents: 9_000, queueOperationId: expect.any(String) });
      await failTheSend(gap.queueOperationId!);
      await pressAndFail("Retry");

      expect(await press("Retry")).toEqual([]);

      expect(invoicesCents()).toEqual([9_000]);
      expect(await billed(bookingId)).toBe(9_000);
    });

    it("MUTATION: a late card payment's released change invoice goes back to the outbox itself, and bills and records its $50.00 once", async () => {
      const bookingId = await invoicedBooking("card");
      const anchor = await change(bookingId, "only", 5_000);
      const queued = await queueInvoice({ bookingId, anchor, cents: 5_000, by: "card" });
      const { requestPayload } = await prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: queued } });
      await prisma.manualRefundTask.create({
        data: {
          bookingId, paymentId: `${bookingId}-payment`, amountCents: 5_000, raisedAmountCents: 5_000, kind: "DELETED_BOOKING_LATE_CAPTURE",
          lateCaptureApprovalIntentId: (requestPayload as { paymentIntentId: string }).paymentIntentId, reason: `${PREFIX} late capture`, status: "DISMISSED",
        },
      });
      await failTheSend(queued);

      tick();
      await officerRetry(queued, names.officerId);
      expect(sent).toEqual([]);
      expect(await attemptsOn(anchor)).toEqual([expect.objectContaining({ id: queued, status: "PENDING" })]);

      expect(await runOutboxRow(prisma, queued, PREFIX)).toMatchObject({ succeeded: 1 });
      expect(invoicesCents()).toEqual([5_000]);
      expect(paid.map((payment) => payment.cents)).toEqual([5_000]);
    });
  },
);
