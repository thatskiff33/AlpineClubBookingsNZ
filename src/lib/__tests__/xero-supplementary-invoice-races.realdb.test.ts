/**
 * Real-PostgreSQL proof of ALP-1125 (`INV-PAY-183`): a booking change is billed
 * once however its settlement, an officer's Retry and a slow send overlap.
 *
 * A $90.00 retry was invisible while it ran, so a $30.00 share settling
 * meanwhile queued $120.00 beside it: $210.00 for $120.00. Two retries of equal
 * requests, or a send held up past the stale reset, billed the money twice too.
 *
 * REAL: the review share's invoice queue and its officer record, the enqueue,
 * the Retry button, the retry worker, the outbox worker, the stale reset and the
 * invoice sender, each run on its own connection. SEEDED: the paid booking, its
 * changes and its settled shares. FAKE: Xero, held at a latch where a case needs
 * a call to still be running (no provider call).
 */
import { Prisma, type PrismaClient } from "@prisma/client";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { XERO_SUPPLEMENTARY_INVOICE_STOPPED_CODE } from "@/lib/xero-operation-error-codes";
import { RETRY_BESIDE_OFFICER_MARKED_REASON } from "@/lib/xero-supplementary-invoice-refusals";

import { FROZEN_TEST_CLOCK_BASE_ISO } from "./helpers/clock";
import { cleanHistories, createHistoryBooking, historyNames, seedHistoryFixtures } from "./support/booking-ledger-history";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { raceSession } from "./support/race-session-double";
import { asSentToXero, breakerRefusal, fakeXero, officerRetry, runOutboxRow, xeroRefusal, type SentDocument } from "./support/xero-queued-request-fixtures";

vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const PREFIX = "race-alp1125-";
const names = historyNames(PREFIX);
const MINUTE = 60_000;

let prisma: PrismaClient;
let sequence = 0;

/** A point one run stops at until the case lets it go. */
function latch() {
  let arrive = () => {};
  let open = () => {};
  const arrived = new Promise<void>((resolve) => (arrive = resolve));
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { arrived, open: () => open(), wait: () => (arrive(), opened) };
}

(RUN ? describe : describe.skip)(
  "a booking change is billed once however its settlement, a retry and a slow send overlap - real PostgreSQL (ALP-1125)",
  { timeout: 60_000 },
  () => {
    const sent: SentDocument[] = [];
    const refuse = new Map<string, () => Error>();
    /** Run once, as the next create is sent: the request is out, Xero has not answered. */
    let atXero: (() => Promise<void>) | null = null;
    let onTheWire: (() => Promise<void>) | null = null;
    /** Run once, as the next run looks its Xero contact up: its row is claimed, nothing is sent. */
    let atLookup: (() => Promise<void>) | null = null;
    /** Run once, as the next run connects to Xero: the same, and the only stop before the gate for a stored body, which looks nothing up (ALP-1179). */
    let atConnect: (() => Promise<void>) | null = null;
    /** Once: Xero raises the next invoice it is sent, and its answer never arrives (ALP-1154). */
    let loseTheReply = false;
    const opened: Array<() => void> = [];

    beforeAll(async () => {
      assertSafeRaceDbUrl(RACE_DB_URL, "Supplementary invoice races (ALP-1125)");
      process.env.DATABASE_URL = RACE_DB_URL;
      ({ prisma } = await import("@/lib/prisma"));
      await cleanHistories(prisma, PREFIX);
      await seedHistoryFixtures(prisma, PREFIX);
    }, 120_000);

    beforeEach(async () => {
      vi.setSystemTime(new Date(FROZEN_TEST_CLOCK_BASE_ISO));
      sent.length = 0;
      refuse.clear();
      atXero = null;
      onTheWire = null;
      atLookup = null;
      atConnect = null;
      loseTheReply = false;
      await fakeXero(PREFIX, sent, refuse, [], true);
      const apiClient = await import("@/lib/xero-api-client");
      const invoicedParty = await import("@/lib/organisation-xero-contacts");
      const call = vi.mocked(apiClient.callXeroApi);
      const send = call.getMockImplementation()!;
      call.mockImplementation((async (run: () => unknown, options?: { operation?: string }) => {
        const hold = options?.operation === "createInvoices" ? atXero : null;
        if (hold) {
          atXero = null;
          await hold();
        }
        const answer = await send(run as never, options as never);
        if (options?.operation === "createInvoices" && loseTheReply) {
          loseTheReply = false;
          throw new Error("socket hang up");
        }
        return answer;
      }) as never);
      const contact = vi.mocked(invoicedParty.findOrCreateXeroContactForInvoicedParty);
      const find = contact.getMockImplementation()!;
      contact.mockImplementation(async (...args) => {
        const hold = atLookup;
        atLookup = null;
        await hold?.();
        return find(...args);
      });
      const client = vi.mocked(apiClient.getAuthenticatedXeroClient);
      const connect = client.getMockImplementation()!;
      const { accountingApi } = (await connect()).xero;
      const raise = accountingApi.createInvoices;
      accountingApi.createInvoices = async (...args) => {
        const hold = onTheWire;
        onTheWire = null;
        await hold?.();
        return raise(...args);
      };
      client.mockImplementation(async (...args) => {
        const hold = atConnect;
        atConnect = null;
        await hold?.();
        return connect(...args);
      });
      const outbox = await import("@/lib/xero-operation-outbox");
      vi.spyOn(outbox, "kickQueuedXeroOutboxOperationsIfConnected").mockResolvedValue(undefined as never);
    });

    afterEach(async () => {
      opened.splice(0).forEach((open) => open());
      vi.restoreAllMocks();
      vi.setSystemTime(new Date(FROZEN_TEST_CLOCK_BASE_ISO));
      await prisma.xeroObjectLink.deleteMany({ where: { localId: { startsWith: PREFIX } } });
      const rows = await prisma.xeroSyncOperation.findMany({ where: { localId: { startsWith: PREFIX } }, select: { id: true } });
      await prisma.xeroSyncOperation.deleteMany({ where: { OR: rows.map((row) => ({ correlationKey: { contains: row.id } })) } });
      await prisma.auditLog.deleteMany({ where: { targetId: { in: rows.map((row) => row.id) } } });
      await prisma.xeroSyncOperation.deleteMany({ where: { OR: [{ localId: { startsWith: PREFIX } }, { correlationKey: { contains: PREFIX } }] } });
    });

    afterAll(async () => {
      if (prisma) await cleanHistories(prisma, PREFIX);
    }, 120_000);

    const pass = (minutes: number) => vi.setSystemTime(new Date(Date.now() + minutes * MINUTE));
    const invoicesCents = () => sent.filter((document) => document.operation === "createInvoices").map((document) => document.cents);
    const attemptsOn = (anchor: string) => prisma.xeroSyncOperation.findMany({ where: { localId: anchor, operationType: "CREATE" }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
    /** Whether an officer was told of a share no invoice took. */
    const recordedForAnOfficer = (bookingId: string) => prisma.auditLog.count({ where: { targetId: bookingId, action: "booking.editFinancialReview.chargeShareUncollected" } });

    /** A latch one run is held at, let go at the end of the case whatever happens. */
    function held(set: (wait: () => Promise<void>) => void) {
      const point = latch();
      opened.push(point.open);
      set(point.wait);
      return point;
    }
    /** Let through its gate, and waiting for its first try, as one does for our own rate limit. */
    const holdAtXero = () => held((wait) => (atXero = wait));
    /** On its way to Xero: nothing here can stop it any more. */
    const holdOnTheWire = () => held((wait) => (onTheWire = wait));
    const holdAtLookup = () => held((wait) => (atLookup = wait));
    const holdAtConnect = () => held((wait) => (atConnect = wait));

    /** Runs `meanwhile` as the next run reaches for the change's keys: it has planned, and has written nothing. */
    async function beforeTheKeys(meanwhile: () => Promise<unknown>) {
      const enqueue = await import("@/lib/xero-supplementary-invoice-enqueue");
      const lock = enqueue.lockSupplementaryInvoiceAnchors;
      const ran = vi.fn(meanwhile);
      vi.spyOn(enqueue, "lockSupplementaryInvoiceAnchors").mockImplementationOnce(async (...args) => {
        await ran();
        return lock(...args);
      });
      return ran;
    }

    const waitingForAKey = (count: number) =>
      vi.waitFor(async () => {
        const [locks] = await prisma.$queryRaw<Array<{ waiting: number }>>`SELECT COUNT(*)::int AS waiting FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`;
        expect(locks!.waiting).toBe(count);
      }, 10_000);

    /** A booking paid by bank transfer whose primary Xero invoice is raised. */
    async function invoicedBooking(): Promise<string> {
      const bookingId = `${PREFIX}b${++sequence}`;
      await createHistoryBooking(prisma, names, bookingId, { payment: { amountCents: 20_000, source: "INTERNET_BANKING", xeroInvoiceId: `${bookingId}-invoice` } });
      return bookingId;
    }

    async function change(bookingId: string, name: string, priceDiffCents: number): Promise<string> {
      const id = `${bookingId}-${name}`;
      await prisma.bookingModification.create({
        data: { id, bookingId, memberId: names.officerId, modificationType: "BATCH_MODIFY", previousData: {}, newData: {}, priceDiffCents, changeFeeCents: 0 },
      });
      return id;
    }

    async function queueInvoice(input: { bookingId: string; anchor: string; cents: number; feeCents?: number; bills?: string[]; paymentIntentId?: string }) {
      const { enqueueXeroSupplementaryInvoiceOperation } = await import("@/lib/xero-supplementary-invoice-enqueue");
      return enqueueXeroSupplementaryInvoiceOperation(
        { bookingId: input.bookingId, priceDiffCents: input.cents - (input.feeCents ?? 0), changeFeeCents: input.feeCents ?? 0, bookingModificationId: input.anchor },
        { recordPayment: false, ...(input.bills ? { primaryInvoiceGap: { coveredCaptures: [], billedChangeIds: input.bills, shortfallOfInvoiceId: "inv-first" } } : {}), ...(input.paymentIntentId ? { paymentIntentId: input.paymentIntentId } : {}) },
      );
    }

    /** An officer settles one share of the change's review as money owed: its invoice is queued with it, and a short answer is recorded. */
    async function settleShare(bookingId: string, anchor: string, cents: number) {
      const taskId = `${anchor}-share-${++sequence}`;
      await prisma.manualRefundTask.create({
        data: {
          id: taskId, bookingId, kind: "EDIT_FINANCIAL_REVIEW", status: "COMPLETED", settlementDirection: "CHARGE_TO_MEMBER", amountCents: cents, occurrenceKey: taskId,
          reason: `${PREFIX} settled share`, completedAt: new Date(),
          reviewContext: {
            version: 1, guestMemberId: names.memberId, bookingCheckIn: "2026-08-01", bookingCheckOut: "2026-08-03", bookingModificationId: anchor,
            occurrence: { bookingId, bookingGuestId: `${taskId}-guest`, cause: "NO_STORED_NIGHT_PRICES", surrenderedNightDates: [], addedNightDates: ["2026-08-02"], storedEvidence: { guestTotalCents: null, nightPrices: [] } },
          },
        },
      });
      const { finishEditReviewChargeInvoice, queueEditReviewChargeInvoiceInTransaction } = await import("@/lib/edit-financial-review-charge");
      const queued = await prisma.$transaction((tx) =>
        queueEditReviewChargeInvoiceInTransaction({
          bookingId, hasIssuedXeroInvoice: true, createdByMemberId: names.officerId, store: tx,
          route: { kind: "additional-charge", collectVia: "invoice", bookingModificationId: anchor, paymentId: `${bookingId}-payment`, member: null },
        }),
      );
      await finishEditReviewChargeInvoice({ queued: queued!, bookingId, taskId, bookingModificationId: anchor, shareCents: cents, memberId: names.memberId, actingMemberId: names.officerId, format: CLUB_FORMAT_TEST });
      return { ...queued!, taskId };
    }

    async function failTheSend(operationId: string): Promise<string> {
      refuse.set("createInvoices", () => xeroRefusal("Xero refused the invoice"));
      expect(await runOutboxRow(prisma, operationId, PREFIX)).toMatchObject({ failed: 1 });
      expect(sent).toEqual([]);
      return operationId;
    }

    /** A change whose $90.00 share's invoice Xero refused once. */
    async function refusedNinety() {
      const bookingId = await invoicedBooking();
      const anchor = await change(bookingId, "only", 0);
      const queued = await settleShare(bookingId, anchor, 9_000);
      expect(queued.outcome).toBe("covers-total");
      return { bookingId, anchor, row: await failTheSend(queued.queueOperationId!) };
    }

    const retry = (id: string) => {
      pass(1);
      return officerRetry(id, names.officerId);
    };
    /** The Retry is refused or fails, and its row says why. */
    async function refusedRetry(id: string): Promise<string> {
      const click = await retry(id).catch((error: Error) => error.message);
      if (typeof click === "string") return click;
      expect(click).toMatchObject({ succeeded: 0 });
      const { buildXeroOperationRequeueCorrelationKey } = await import("@/lib/xero-operation-queue");
      const asked = await prisma.xeroSyncOperation.findFirstOrThrow({ where: { correlationKey: buildXeroOperationRequeueCorrelationKey(id) }, orderBy: { createdAt: "desc" } });
      return asked.lastErrorMessage ?? "";
    }

    async function markStaleFailed(id: string) {
      const { markStaleRunningXeroOperationFailed } = await import("@/lib/xero-stale-operations");
      expect(await markStaleRunningXeroOperationFailed(id, async () => {})).toMatchObject({ outcome: "marked", returnedTo: "FAILED" });
    }

    /** A failed row waiting in the queue again, through the one writer that puts rows back. */
    async function putBack(id: string) {
      const { returnOutboxRowToPending, UNCLAIMED } = await import("@/lib/xero-outbox-pending-request");
      expect(await returnOutboxRowToPending({ operationId: id, where: { status: "FAILED" }, data: UNCLAIMED, request: { keep: true } })).toMatchObject({ outcome: "pending" });
    }

    /** Sends whatever is still queued on the anchor (a second ask's is its share), as the outbox's next pass would. */
    async function sendWhatIsQueued(anchor: string) {
      for (const row of await attemptsOn(anchor)) {
        if (row.status === "PENDING" && row.queueType) await runOutboxRow(prisma, row.id, PREFIX);
      }
    }

    describe("a share settles beside an officer's retry", () => {
      it("MUTATION: share settles while the retry is held at Xero: $90.00 is billed and the $30.00 is recorded for an officer", async () => {
        const { bookingId, anchor, row } = await refusedNinety();
        const xero = holdAtXero();
        const running = retry(row);
        await xero.arrived;

        expect(await settleShare(bookingId, anchor, 3_000)).toMatchObject({ outcome: "short-in-flight", totalCents: 12_000 });

        xero.open();
        expect(await running).toMatchObject({ succeeded: 1 });
        await sendWhatIsQueued(anchor);
        expect(invoicesCents()).toEqual([9_000]);
        expect(await recordedForAnOfficer(bookingId)).toBe(1);
      });

      it("MUTATION: share settles while the retry is still looking its contact up: the same", async () => {
        const { bookingId, anchor, row } = await refusedNinety();
        const lookup = holdAtLookup();
        const running = retry(row);
        await lookup.arrived;

        expect(await settleShare(bookingId, anchor, 3_000)).toMatchObject({ outcome: "short-in-flight" });

        lookup.open();
        expect(await running).toMatchObject({ succeeded: 1 });
        await sendWhatIsQueued(anchor);
        expect(invoicesCents()).toEqual([9_000]);
        expect(await recordedForAnOfficer(bookingId)).toBe(1);
      });

      it("MUTATION: share settles while a combined invoice's retry is held at Xero: the other change's $30.00 is recorded for an officer", async () => {
        const bookingId = await invoicedBooking();
        const first = await change(bookingId, "first", 5_000);
        const second = await change(bookingId, "second", 4_000);
        const row = await failTheSend((await queueInvoice({ bookingId, anchor: first, cents: 9_000, bills: [first, second] })).queueOperationId!);
        const xero = holdAtXero();
        const running = retry(row);
        await xero.arrived;

        const queued = await settleShare(bookingId, second, 7_000);
        expect(queued).toMatchObject({ outcome: "short-in-flight", totalCents: 7_000 });

        xero.open();
        expect(await running).toMatchObject({ succeeded: 1 });
        await sendWhatIsQueued(second);
        expect(invoicesCents()).toEqual([9_000]);
        expect(await recordedForAnOfficer(bookingId)).toBe(1);
      });

      it("MUTATION: share settles between the plan and the retry's row: the retry stops, and $120.00 is billed once", async () => {
        const { bookingId, anchor, row } = await refusedNinety();
        const settled = await beforeTheKeys(() => settleShare(bookingId, anchor, 3_000));

        const reason = await refusedRetry(row);

        expect(settled).toHaveBeenCalledTimes(1);
        expect(reason).toContain("already on its way");
        expect(invoicesCents()).toEqual([]);
        await sendWhatIsQueued(anchor);
        expect(invoicesCents()).toEqual([12_000]);
        expect(await recordedForAnOfficer(bookingId)).toBe(0);
      });

      it("MUTATION: both wait for the change's key at once: whichever has it first, never $210.00 and never an unrecorded $30.00", async () => {
        const { lockSupplementaryInvoiceAnchor } = await import("@/lib/xero-supplementary-invoice-enqueue");
        for (const settlesFirst of [true, false]) {
          sent.length = 0;
          const { bookingId, anchor, row } = await refusedNinety();
          const holding = latch();
          opened.push(holding.open);
          const blocker = prisma.$transaction(async (tx) => {
            await lockSupplementaryInvoiceAnchor(tx, anchor);
            await holding.wait();
          });
          await holding.arrived;
          const start = { share: () => settleShare(bookingId, anchor, 3_000), retry: () => retry(row).catch(() => null) };
          const one = settlesFirst ? start.share() : start.retry();
          await waitingForAKey(1);
          const two = settlesFirst ? start.retry() : start.share();
          await waitingForAKey(2);
          holding.open();
          await Promise.all([blocker, one, two]);

          await sendWhatIsQueued(anchor);
          expect(invoicesCents()).toEqual([settlesFirst ? 12_000 : 9_000]);
          expect(await recordedForAnOfficer(bookingId)).toBe(settlesFirst ? 0 : 1);
        }
      });
    });

    describe("two equal requests by two overlapping drains", () => {
      /** Two failed $90.00 requests for one change, split differently between price and fee, so under two keys. */
      async function twoEqualRequests() {
        const bookingId = await invoicedBooking();
        const anchor = await change(bookingId, "only", 9_000);
        const first = await failTheSend((await queueInvoice({ bookingId, anchor, cents: 9_000 })).queueOperationId!);
        const second = await failTheSend((await queueInvoice({ bookingId, anchor, cents: 9_000, feeCents: 1_000 })).queueOperationId!);
        const { enqueueXeroSyncOperationRetry, processQueuedXeroOperationRetries } = await import("@/lib/xero-operation-queue");
        pass(1);
        await enqueueXeroSyncOperationRetry(first, { createdByMemberId: names.officerId });
        await enqueueXeroSyncOperationRetry(second, { createdByMemberId: names.officerId });
        return { anchor, drain: () => processQueuedXeroOperationRetries({ limit: 1 }, CLUB_FORMAT_TEST) };
      }

      it("MUTATION: the second drain runs while the first is held at Xero: one invoice", async () => {
        const { anchor, drain } = await twoEqualRequests();
        const xero = holdAtXero();
        const first = drain();
        await xero.arrived;

        expect(await drain()).toMatchObject({ succeeded: 0, failed: 1 });

        xero.open();
        expect(await first).toMatchObject({ succeeded: 1 });
        expect(invoicesCents()).toEqual([9_000]);
        expect((await attemptsOn(anchor)).filter((row) => row.queueType === null)).toEqual([expect.objectContaining({ status: "SUCCEEDED" })]);
      });

      it("MUTATION: both have planned before either has its row: one invoice", async () => {
        const { drain } = await twoEqualRequests();
        const planned = latch();
        opened.push(planned.open);
        await beforeTheKeys(() => planned.wait());
        const first = drain();
        await planned.arrived;
        const xero = holdAtXero();
        const second = drain();
        await xero.arrived;

        planned.open();
        expect(await first).toMatchObject({ succeeded: 0, failed: 1 });
        xero.open();
        expect(await second).toMatchObject({ succeeded: 1 });
        expect(invoicesCents()).toEqual([9_000]);
      });
    });

    it("MUTATION: the clicked row is marked as made by hand between the plan and the retry's row: nothing is sent, and the mark stays", async () => {
      const { anchor, row } = await refusedNinety();
      await beforeTheKeys(() => prisma.xeroSyncOperation.update({ where: { id: row }, data: { manuallyResolvedAt: new Date() } }));

      await refusedRetry(row);

      expect(invoicesCents()).toEqual([]);
      expect(await attemptsOn(anchor)).toEqual([expect.objectContaining({ id: row, status: "FAILED", manuallyResolvedAt: expect.any(Date) })]);
    });

    describe("late-capture requeue", () => {
      /** A refused $90.00 change invoice of a late card capture an officer kept, which a Retry puts back on the outbox. */
      async function keptLateCapture() {
        const bookingId = await invoicedBooking();
        const anchor = await change(bookingId, "only", 9_000);
        const paymentIntentId = ["pi", bookingId, "late"].join("_");
        const row = await failTheSend((await queueInvoice({ bookingId, anchor, cents: 9_000, paymentIntentId })).queueOperationId!);
        await prisma.manualRefundTask.create({
          data: { bookingId, paymentId: `${bookingId}-payment`, amountCents: 9_000, raisedAmountCents: 9_000, kind: "DELETED_BOOKING_LATE_CAPTURE", lateCaptureApprovalIntentId: paymentIntentId, reason: `${PREFIX} late capture`, status: "DISMISSED" },
        });
        return { bookingId, anchor, row };
      }

      it("MUTATION: late-capture requeue loses to a larger share: $120.00 is billed once", async () => {
        const { bookingId, anchor, row } = await keptLateCapture();
        const settled = await beforeTheKeys(() => queueInvoice({ bookingId, anchor, cents: 12_000 }));

        await refusedRetry(row);

        expect(settled).toHaveBeenCalledTimes(1);
        expect((await attemptsOn(anchor)).filter((each) => each.status === "PENDING")).toHaveLength(1);
        await sendWhatIsQueued(anchor);
        expect(invoicesCents()).toEqual([12_000]);
      });

      it.each([true, false])("MUTATION: a late capture beside an attempt marked non-replayable (%s): its retired invoice is not issued, only alerted about (ALP-1225)", async (marked) => {
        const bookingId = await invoicedBooking();
        const anchor = await change(bookingId, "only", 9_000);
        const refused = await failTheSend((await queueInvoice({ bookingId, anchor, cents: 9_000 })).queueOperationId!);
        const paymentIntentId = ["pi", bookingId, "late"].join("_");
        const retired = (await queueInvoice({ bookingId, anchor, cents: 9_000, paymentIntentId })).queueOperationId!;
        await prisma.xeroSyncOperation.update({ where: { id: retired }, data: { status: "CANCELLED", lastErrorCode: "STALE_WAITING_PAYMENT" } });
        if (marked) await prisma.xeroSyncOperation.update({ where: { id: refused }, data: { replayable: false } });
        const { reviveRetiredSupplementaryInvoice } = await import("@/lib/xero-supplementary-invoice-revive");
        const { lockSupplementaryInvoiceAnchor } = await import("@/lib/xero-supplementary-invoice-enqueue");

        const answer = await prisma.$transaction(async (tx) => {
          await lockSupplementaryInvoiceAnchor(tx, anchor);
          const operation = await tx.xeroSyncOperation.findUniqueOrThrow({ where: { id: retired } });
          return reviveRetiredSupplementaryInvoice(tx, {
            operation: { ...operation, localModel: "BookingModification" }, anchorId: anchor, supersededIds: [], paymentIntentId, bookingId,
            transaction: { status: "SUCCEEDED", amountCents: 9_000, refundedAmountCents: 0 } as never,
          });
        });

        expect(answer).toEqual(marked ? { outcome: "refused", reason: "officer-marked" } : { outcome: "requeued" });
        await sendWhatIsQueued(anchor);
        expect(invoicesCents()).toEqual(marked ? [] : [9_000]);
      });

      it("MUTATION: with nothing beside it, the row goes back in the transaction that holds it", async () => {
        const { anchor, row } = await keptLateCapture();
        expect(await retry(row)).toMatchObject({ succeeded: 1 });
        expect(await attemptsOn(anchor)).toEqual([expect.objectContaining({ id: row, status: "PENDING" })]);
      });
    });

    describe("stale reset during a slow send", () => {
      /** A retry of the $90.00 held at `point`, 16 minutes gone, its row marked failed as stale. */
      async function resetWhileHeld(point: "lookup" | "Xero" | "the wire") {
        const { bookingId, anchor, row } = await refusedNinety();
        const hold = point === "lookup" ? holdAtLookup() : point === "Xero" ? holdAtXero() : holdOnTheWire();
        const running = retry(row);
        await hold.arrived;
        const slow = (await attemptsOn(anchor)).find((each) => each.status === "RUNNING")!;
        pass(16);
        await markStaleFailed(slow.id);
        return { bookingId, anchor, row, slow: slow.id, hold, running };
      }

      it("MUTATION: reset before the gate: the slow run sends nothing, and the retry that replaced it bills $90.00 once", async () => {
        const { row, hold, running } = await resetWhileHeld("lookup");
        // The first run's Retry row is still running, so the officer's second one is its own.
        await prisma.xeroSyncOperation.updateMany({ where: { correlationKey: { contains: row }, status: "RUNNING" }, data: { status: "FAILED" } });
        const xero = holdAtXero();
        const second = retry(row);
        await xero.arrived;

        hold.open();
        await running;
        expect(invoicesCents()).toEqual([]);

        xero.open();
        expect(await second).toMatchObject({ succeeded: 1 });
        expect(invoicesCents()).toEqual([9_000]);
      });

      it("MUTATION: reset before the gate and resolved by an officer who raised it by hand: the slow run sends nothing", async () => {
        const { anchor, row, slow, hold, running } = await resetWhileHeld("lookup");
        await prisma.xeroSyncOperation.updateMany({ where: { id: { in: [row, slow] } }, data: { manuallyResolvedAt: new Date() } });

        hold.open();
        await running;
        expect(invoicesCents()).toEqual([]);
        expect((await attemptsOn(anchor)).map((each) => each.status)).toEqual(["FAILED", "FAILED"]);
      });

      it("MUTATION: reset after the gate: no retry and no larger share is sent beside it, and the $90.00 lands once", async () => {
        const { bookingId, anchor, row, slow, hold, running } = await resetWhileHeld("the wire");
        await prisma.xeroSyncOperation.updateMany({ where: { correlationKey: { contains: row }, status: "RUNNING" }, data: { status: "FAILED" } });

        expect(await refusedRetry(row)).toContain(slow);
        expect(await settleShare(bookingId, anchor, 3_000)).toMatchObject({ outcome: "short-in-flight" });
        await sendWhatIsQueued(anchor);
        expect(invoicesCents()).toEqual([]);

        hold.open();
        await running;
        expect(invoicesCents()).toEqual([9_000]);
        expect(await recordedForAnOfficer(bookingId)).toBe(1);
      });

      it("MUTATION: reset while its try still waits to go, then raised by hand: the try sends nothing, and the row says nothing went (ALP-1179)", async () => {
        const { anchor, row, slow, hold, running } = await resetWhileHeld("Xero");
        await prisma.xeroSyncOperation.updateMany({ where: { id: { in: [row, slow] } }, data: { replayable: false } });

        hold.open();
        await running;
        expect(invoicesCents()).toEqual([]);
        const attempts = await attemptsOn(anchor);
        const { unansweredSend } = await import("@/lib/xero-supplementary-invoice-attempts");
        expect(attempts.map((each) => [each.status, unansweredSend(each, attempts)])).toEqual([["FAILED", "none"], ["FAILED", "none"]]);
      });

      it("MUTATION: reset after the gate and then a late timeout: nothing is sent beside what Xero may hold", async () => {
        const { bookingId, anchor, row, slow, hold, running } = await resetWhileHeld("Xero");
        refuse.set("createInvoices", () => new Error("The request to Xero timed out"));
        hold.open();
        await running;

        expect((await attemptsOn(anchor)).find((each) => each.id === slow)!.status).toBe("FAILED");
        expect(await refusedRetry(row)).toContain(slow);
        expect(await settleShare(bookingId, anchor, 3_000)).toMatchObject({ outcome: "short-in-flight" });
        await sendWhatIsQueued(anchor);
        expect(invoicesCents()).toEqual([]);
        expect(await recordedForAnOfficer(bookingId)).toBe(1);
      });
    });

    describe("the last question before the send", () => {
      it("MUTATION: an invoice for the change reached Xero while the retry looked its contact up: nothing is sent, and the row stays failed", async () => {
        const { anchor, row } = await refusedNinety();
        const lookup = holdAtLookup();
        const running = retry(row);
        await lookup.arrived;
        await prisma.xeroObjectLink.create({
          data: { localModel: "BookingModification", localId: anchor, xeroObjectType: "INVOICE", xeroObjectId: `${anchor}-by-hand`, role: "SUPPLEMENTARY_INVOICE", active: true },
        });

        lookup.open();
        expect(await running).toMatchObject({ succeeded: 0, failed: 1 });

        expect(invoicesCents()).toEqual([]);
        expect((await attemptsOn(anchor)).map((each) => each.status)).toEqual(["FAILED", "FAILED"]);
        // Both the retry's own row and the officer's request carry the app's own code and its whole words.
        const { XERO_SUPPLEMENTARY_INVOICE_STOPPED_CODE } = await import("@/lib/xero-operation-error-codes");
        const { explainXeroFailure } = await import("@/lib/xero-failure-explanation");
        const { ALREADY_IN_XERO_REASON } = await import("@/lib/xero-supplementary-invoice-refusals");
        const stopped = await prisma.xeroSyncOperation.findMany({ where: { localId: anchor, lastErrorCode: XERO_SUPPLEMENTARY_INVOICE_STOPPED_CODE } });
        expect(stopped.map((each) => each.operationType).sort()).toEqual(["CREATE", "REQUEUE"]);
        for (const each of stopped) {
          const shown = explainXeroFailure({ code: each.lastErrorCode, message: each.lastErrorMessage });
          expect(shown).toMatchObject({ kind: "INVOICE_STOPPED" });
          expect(shown!.whatItMeans).toContain(ALREADY_IN_XERO_REASON);
        }
      });

      it("MUTATION: another writer holds the change's key: the send waits for it, and then finds the invoice it recorded", async () => {
        const { anchor, row } = await refusedNinety();
        const { lockSupplementaryInvoiceAnchor } = await import("@/lib/xero-supplementary-invoice-enqueue");
        const lookup = holdAtLookup();
        const running = retry(row);
        await lookup.arrived;
        const holding = latch();
        opened.push(holding.open);
        const writer = prisma.$transaction(async (tx) => {
          await lockSupplementaryInvoiceAnchor(tx, anchor);
          await tx.xeroObjectLink.create({
            data: { localModel: "BookingModification", localId: anchor, xeroObjectType: "INVOICE", xeroObjectId: `${anchor}-by-hand`, role: "SUPPLEMENTARY_INVOICE", active: true },
          });
          await holding.wait();
        });
        await holding.arrived;

        lookup.open();
        await waitingForAKey(1);
        holding.open();
        await writer;
        expect(await running).toMatchObject({ succeeded: 0, failed: 1 });
        expect(invoicesCents()).toEqual([]);
      });

      it("MUTATION: the change's key is held for longer than the gate may wait: nothing is sent, and the row says so in plain words", async () => {
        const { anchor, row } = await refusedNinety();
        const { lockSupplementaryInvoiceAnchor } = await import("@/lib/xero-supplementary-invoice-enqueue");
        const { GATE_NOT_PASSED_REASON } = await import("@/lib/xero-supplementary-invoice-refusals");
        const lookup = holdAtLookup();
        const running = retry(row);
        await lookup.arrived;
        const holding = latch();
        opened.push(holding.open);
        const writer = prisma.$transaction(
          async (tx) => {
            await lockSupplementaryInvoiceAnchor(tx, anchor);
            await holding.wait();
          },
          { timeout: 30_000 },
        );
        await holding.arrived;

        lookup.open();
        await waitingForAKey(1);
        // Past the gate transaction's own limit, on the database's clock.
        await prisma.$queryRaw`SELECT pg_sleep(6)::text AS slept`;
        holding.open();
        await writer;
        expect(await running).toMatchObject({ succeeded: 0, failed: 1 });
        expect(invoicesCents()).toEqual([]);
        const retried = (await attemptsOn(anchor)).find((each) => each.id !== row)!;
        expect(retried).toMatchObject({ status: "FAILED", lastErrorMessage: GATE_NOT_PASSED_REASON });
      });

      it("MUTATION: the previous version is sending the same change's invoice: nothing is sent beside it", async () => {
        const { anchor, row } = await refusedNinety();
        const lookup = holdAtLookup();
        const running = retry(row);
        await lookup.arrived;
        // What the version before this one leaves while it sends: the Xero body, and no stamp.
        await prisma.xeroSyncOperation.create({
          data: { direction: "OUTBOUND", entityType: "INVOICE", operationType: "CREATE", localModel: "BookingModification", localId: anchor, status: "RUNNING", startedAt: new Date(), requestPayload: { invoices: [{}] } },
        });

        lookup.open();
        expect(await running).toMatchObject({ succeeded: 0, failed: 1 });
        expect(invoicesCents()).toEqual([]);
      });
    });

    describe("a cooldown refuses the send before it leaves", () => {
      /** The change's $90.00 invoice, let through its gate and then refused by our own breaker: back in the queue, never sent. */
      async function keptBack() {
        const bookingId = await invoicedBooking();
        const anchor = await change(bookingId, "only", 0);
        const row = (await settleShare(bookingId, anchor, 9_000)).queueOperationId!;
        refuse.set("createInvoices", await breakerRefusal());
        expect(await runOutboxRow(prisma, row, PREFIX)).toMatchObject({ skipped: 1, cooldownDeferred: 1 });
        expect(sent).toEqual([]);
        return { bookingId, anchor, row };
      }
      const readRow = (id: string) => prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id } });
      const claimAsAnotherRun = async (id: string) => {
        pass(1);
        expect(await prisma.xeroSyncOperation.updateMany({ where: { id, status: "PENDING" }, data: { status: "RUNNING", startedAt: new Date() } })).toEqual({ count: 1 });
      };

      it("MUTATION: the previous version then claims the row, sends it and dies: no retry, larger share or other send goes out beside it", async () => {
        const { bookingId, anchor, row } = await keptBack();
        const other = (await queueInvoice({ bookingId, anchor: await change(bookingId, "other", 3_000), cents: 3_000 })).queueOperationId!;
        await claimAsAnotherRun(row);
        // The merge base's own write just before its send: every key the row held, and the body.
        const held = (await readRow(row)).requestPayload as Record<string, never>;
        await prisma.xeroSyncOperation.update({ where: { id: row }, data: { requestPayload: { ...held, invoices: [{ type: "ACCREC" }], priceLines: { source: "fallback" } } } });

        // While it is there, a second invoice for the change is stopped at its gate.
        const { passSupplementaryInvoiceSendGate, SupplementaryInvoiceSendStoppedError } = await import("@/lib/xero-supplementary-invoice-send-gate");
        await claimAsAnotherRun(other);
        const claim = await readRow(other);
        const askGate = async () =>
          passSupplementaryInvoiceSendGate({ claim, key: claim.correlationKey!, bookingId, localModel: "BookingModification", billedChangeIds: [anchor], recordPayment: false, organiserExtraChangeId: null });
        await expect(askGate()).rejects.toThrow(SupplementaryInvoiceSendStoppedError);

        pass(16);
        await markStaleFailed(row);
        await expect(askGate()).rejects.toThrow("may already be in Xero");
        expect(await refusedRetry(row)).toContain("may already be in Xero");
        expect(await settleShare(bookingId, anchor, 3_000)).toMatchObject({ outcome: "short-in-flight" });
        await sendWhatIsQueued(anchor);
        expect(invoicesCents()).toEqual([]);
        expect(await recordedForAnOfficer(bookingId)).toBe(1);
      });

      it("MUTATION: this version claims it again and dies before it stores its body: never sent, so the larger share bills $120.00 once", async () => {
        const { bookingId, anchor, row } = await keptBack();
        await claimAsAnotherRun(row);
        pass(16);
        await markStaleFailed(row);

        expect(await settleShare(bookingId, anchor, 3_000)).toMatchObject({ outcome: "covers-total", totalCents: 12_000 });
        await sendWhatIsQueued(anchor);
        expect(invoicesCents()).toEqual([12_000]);
      });

      it("MUTATION: an officer's Retry takes the key before the row goes back: the row stays failed and listed, and the rest of the batch is sent", async () => {
        const { anchor, row } = await refusedNinety();
        pass(1);
        await putBack(row);
        const nextBooking = await invoicedBooking();
        const next = (await queueInvoice({ bookingId: nextBooking, anchor: await change(nextBooking, "next", 3_000), cents: 3_000 })).queueOperationId!;
        await prisma.xeroSyncOperation.update({ where: { id: row }, data: { createdAt: new Date("2015-01-01T00:00:00.000Z") } });
        await prisma.xeroSyncOperation.update({ where: { id: next }, data: { createdAt: new Date("2015-01-02T00:00:00.000Z") } });

        const pending = await import("@/lib/xero-outbox-pending-request");
        const giveBack = pending.returnOutboxRowToPending;
        const lookup = latch();
        opened.push(lookup.open);
        let retrying: ReturnType<typeof retry> | null = null;
        vi.spyOn(pending, "returnOutboxRowToPending").mockImplementationOnce(async (params) => {
          expect(await readRow(row)).toMatchObject({ status: "FAILED" });
          atLookup = lookup.wait;
          retrying = retry(row);
          await lookup.arrived;
          return giveBack(params);
        });
        refuse.set("createInvoices", await breakerRefusal());
        const { processQueuedXeroOutboxOperations } = await import("@/lib/xero-operation-outbox");

        expect(await processQueuedXeroOutboxOperations({ limit: 2 })).toMatchObject({ processed: 2, failed: 1, succeeded: 1 });
        expect(await readRow(row)).toMatchObject({ status: "FAILED", manuallyResolvedAt: null, replayable: true });
        expect(await readRow(next)).toMatchObject({ status: "SUCCEEDED" });
        expect(invoicesCents()).toEqual([3_000]);

        lookup.open();
        expect(await retrying!).toMatchObject({ succeeded: 1 });
        await sendWhatIsQueued(anchor);
        expect(invoicesCents()).toEqual([3_000, 9_000]);
      });
    });

    it("MUTATION: a re-issued ask meets a smaller invoice that may be in Xero: nothing is queued, and its amount is recorded once however often it is asked", async () => {
      const { bookingId, anchor, row } = await refusedNinety();
      await prisma.xeroSyncOperation.update({ where: { id: row }, data: { lastErrorCode: "ORPHANED_STALE_RUNNING", responsePayload: Prisma.DbNull, requestPayload: { queueType: "SUPPLEMENTARY_INVOICE", bookingId, bookingModificationId: anchor, priceDiffCents: 9_000, changeFeeCents: 0, invoices: [{}] } } });
      await prisma.bookingModification.update({ where: { id: anchor }, data: { newData: { reissuedAskInvoiceCents: 12_000 } } });
      const { queueReissuedAskSupplementaryInvoice } = await import("@/lib/reissued-ask-invoice");
      const ask = () => queueReissuedAskSupplementaryInvoice({ bookingId, bookingModificationId: anchor, paymentIntentId: `${anchor}-intent` });
      expect([await ask(), await ask()]).toEqual([true, true]);
      expect(await attemptsOn(anchor)).toHaveLength(1);
      const records = await prisma.auditLog.findMany({ where: { targetId: bookingId, action: "booking.reissuedAsk.invoiceNotQueued" } });
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ category: "payment", severity: "important", metadata: { bookingModificationId: anchor, invoiceCents: 12_000, enqueueOutcome: "short-in-flight" } });
    });

    describe("Xero raised the invoice and its answer never came (ALP-1154)", () => {
      const readRow = (id: string) => prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id } });

      /** A change whose settled $90.00 is in Xero, while its queued row is only failed. */
      async function lostNinety() {
        const bookingId = await invoicedBooking();
        const anchor = await change(bookingId, "only", 0);
        const row = (await settleShare(bookingId, anchor, 9_000)).queueOperationId!;
        loseTheReply = true;
        expect(await runOutboxRow(prisma, row, PREFIX)).toMatchObject({ failed: 1 });
        expect(await readRow(row)).toMatchObject({ status: "FAILED" });
        expect(invoicesCents()).toEqual([9_000]);
        return { bookingId, anchor, row };
      }
      const supplementaryLinks = (anchor: string) => prisma.xeroObjectLink.count({ where: { localId: anchor, role: "SUPPLEMENTARY_INVOICE", active: true } });
      const drain = async (id: string) => expect(await runOutboxRow(prisma, id, PREFIX)).toMatchObject({ failed: 1 });

      it("MUTATION: a larger share settles inside five minutes: the $90.00 is confirmed and linked, and only the $30.00 is billed (ALP-1179)", async () => {
        const { bookingId, anchor } = await lostNinety();
        pass(1);

        const share = await settleShare(bookingId, anchor, 3_000);

        expect(share).toMatchObject({ outcome: "short-in-flight", totalCents: 12_000 });
        expect(await supplementaryLinks(anchor)).toBe(1);
        await sendWhatIsQueued(share.taskId);
        expect(invoicesCents()).toEqual([9_000, 3_000]);
        expect(await recordedForAnOfficer(bookingId)).toBe(0);

        // A later $20.00 finds both sent, and is billed beside them: $140.00 in all.
        const later = await settleShare(bookingId, anchor, 2_000);
        expect(later).toMatchObject({ outcome: "short-sent", totalCents: 14_000 });
        await sendWhatIsQueued(later.taskId);
        expect(invoicesCents()).toEqual([9_000, 3_000, 2_000]);
        expect(await recordedForAnOfficer(bookingId)).toBe(0);
      });

      it("MUTATION: a larger share settles seven minutes later: nothing is sent, and the $30.00 is recorded", async () => {
        const { bookingId, anchor } = await lostNinety();
        pass(7);

        const share = await settleShare(bookingId, anchor, 3_000);

        expect(share).toMatchObject({ outcome: "short-in-flight", totalCents: 12_000 });
        await sendWhatIsQueued(anchor);
        await sendWhatIsQueued(share.taskId);
        expect(await attemptsOn(anchor)).toHaveLength(1);
        expect(invoicesCents()).toEqual([9_000]);
        expect(await recordedForAnOfficer(bookingId)).toBe(1);
      });

      it("MUTATION: the $90.00 was voided in Xero before the share settles: its answer confirms nothing, and the $30.00 is recorded, not billed (ALP-1179)", async () => {
        const { bookingId, anchor } = await lostNinety();
        pass(1);
        const call = vi.mocked((await import("@/lib/xero-api-client")).callXeroApi);
        const send = call.getMockImplementation()!;
        call.mockImplementation((async (...args: Parameters<typeof send>) => {
          const answer = structuredClone(await send(...args)) as { body: { invoices?: Array<{ status: string }> } };
          for (const invoice of answer.body.invoices ?? []) invoice.status = "VOIDED";
          return answer;
        }) as never);

        const share = await settleShare(bookingId, anchor, 3_000);

        await sendWhatIsQueued(share.taskId);
        expect(await attemptsOn(anchor)).toHaveLength(2);
        expect(invoicesCents()).toEqual([9_000]);
        expect(await recordedForAnOfficer(bookingId)).toBe(1);
      });

      it("MUTATION: the process stops while the $90.00 is asked for again: its row names the $30.00 to the officer who resets it, before and after (ALP-1179)", async () => {
        const { bookingId, anchor } = await lostNinety();
        pass(1);
        const stopped = holdOnTheWire();
        const settling = settleShare(bookingId, anchor, 3_000);
        await stopped.arrived;
        const { waitingShareCentsOf } = await import("@/lib/xero-supplementary-invoice-attempts");
        const repeat = (await attemptsOn(anchor)).at(-1)!;
        expect(repeat.status).toBe("RUNNING");
        expect(waitingShareCentsOf({ ...repeat, staleRunning: true })).toBe(3_000);
        // Nothing else says the $30.00 is still to bill.
        expect(await recordedForAnOfficer(bookingId)).toBe(0);
        pass(16);
        await markStaleFailed(repeat.id);
        expect(waitingShareCentsOf(await readRow(repeat.id))).toBe(3_000);
        expect(invoicesCents()).toEqual([9_000]);
        expect(await recordedForAnOfficer(bookingId)).toBe(0);
        // Only so that nothing runs on into the next test: a stopped process never comes back.
        stopped.open();
        await settling;
      });

      it("MUTATION: storing put the $90.00's body another way (\"Lodge [1.0]\" is stored \"Lodge [1]\"): it is not repeated, and the $30.00 is recorded (ALP-1179)", async () => {
        const { findOrCreateXeroContactForInvoicedParty } = await import("@/lib/organisation-xero-contacts");
        vi.mocked(findOrCreateXeroContactForInvoicedParty).mockResolvedValue("Lodge [1.0]");
        const { bookingId, anchor, row } = await lostNinety();
        expect((await readRow(row)).requestPayload).toMatchObject({ invoices: [{ contact: { contactID: "Lodge [1]" } }], invoicesStoredAsSent: false });
        pass(1);

        const share = await settleShare(bookingId, anchor, 3_000);

        await sendWhatIsQueued(share.taskId);
        expect(await attemptsOn(anchor)).toHaveLength(1);
        expect(invoicesCents()).toEqual([9_000]);
        expect(await recordedForAnOfficer(bookingId)).toBe(1);
      });

      it("MUTATION: two shares settle at once inside five minutes: the $90.00 is asked for once, and no share is billed twice or lost (ALP-1179)", async () => {
        const { bookingId, anchor } = await lostNinety();
        pass(1);
        const shares = await Promise.all([settleShare(bookingId, anchor, 3_000), settleShare(bookingId, anchor, 2_000)]);
        for (const { taskId } of shares) await sendWhatIsQueued(taskId);
        const [ninety, ...billed] = invoicesCents();
        expect(ninety).toBe(9_000);
        expect(new Set(billed).size).toBe(billed.length);
        expect(billed.length + (await recordedForAnOfficer(bookingId))).toBe(2);
      });

      it("MUTATION: the day turns and the contact changes before a Retry: the first body goes again, and Xero answers its own invoice (ALP-1179)", async () => {
        // 11:58 pm in New Zealand: an invoice built after midnight is dated the next day.
        vi.setSystemTime(new Date("2026-07-01T11:58:00.000Z"));
        const { anchor, row } = await lostNinety();
        const { findOrCreateXeroContactForInvoicedParty } = await import("@/lib/organisation-xero-contacts");
        vi.mocked(findOrCreateXeroContactForInvoicedParty).mockResolvedValue(`${PREFIX}merged-contact`);
        pass(2);
        expect(await retry(row)).toMatchObject({ succeeded: 1 });
        const bodies = (await attemptsOn(anchor)).map((attempt) => asSentToXero({ invoices: (attempt.requestPayload as unknown as { invoices: unknown[] }).invoices }));
        expect(bodies).toHaveLength(2);
        expect(bodies[1]).toBe(bodies[0]);
        expect(invoicesCents()).toEqual([9_000]);
        expect(await supplementaryLinks(anchor)).toBe(1);
      });

      it("MUTATION: Xero calls the contact archived after a lost reply: it is not repaired, so the first body stays and still finds its invoice (ALP-1179)", async () => {
        const { anchor, row } = await lostNinety();
        const contacts = await import("@/lib/xero-contacts");
        vi.mocked(contacts.retryXeroWriteWithContactRepair).mockImplementation((async (options: { run: (input: { contactId: string }) => Promise<unknown>; currentContactId: string; repairExistingLink?: boolean }) =>
          options.run({ contactId: options.currentContactId }).catch((error: unknown) => {
            if (options.repairExistingLink) throw error;
            return options.run({ contactId: `${PREFIX}repaired-contact` });
          })) as never);
        await putBack(row);
        const before = await readRow(row);
        refuse.set("createInvoices", () => xeroRefusal("The contact is archived"));
        await drain(row);
        expect((await readRow(row)).requestPayload).toMatchObject({ invoices: (before.requestPayload as { invoices: never }).invoices });
        expect(await retry(row)).toMatchObject({ succeeded: 1 });
        expect(invoicesCents()).toEqual([9_000]);
        expect(await supplementaryLinks(anchor)).toBe(1);
      });

      it("MUTATION: the same $90.00 is asked for again: nothing is queued, and the answer says all three steps", async () => {
        const { bookingId, anchor } = await lostNinety();
        const asked = await queueInvoice({ bookingId, anchor, cents: 9_000 });
        expect(asked).toMatchObject({ outcome: "short-in-flight", queueOperationId: null });
        expect(asked.message).toMatch(/press Mark non-replayable on every failed operation for this booking change.* Then check Xero and raise by hand only what is missing for this booking change\. .*mark every failed operation for this booking change resolved\./);
        expect(await attemptsOn(anchor)).toHaveLength(1);
      });

      it("a Retry while Xero still remembers the key gets the same invoice back", async () => {
        const { anchor, row } = await lostNinety();
        expect(await retry(row)).toMatchObject({ succeeded: 1 });
        expect(invoicesCents()).toEqual([9_000]);
        expect(await supplementaryLinks(anchor)).toBe(1);
      });

      /** What the panels say of the one row the failures list shows an officer: the Retry's own create, not the queued click behind it. */
      const shownOfRetry = async (anchor: string, original: string) => {
        const { extraInvoiceFailureOf, holdsUnansweredSend, unansweredSend } = await import("@/lib/xero-supplementary-invoice-attempts");
        const { explainXeroFailure } = await import("@/lib/xero-failure-explanation");
        const rows = await prisma.xeroSyncOperation.findMany({ where: { localId: anchor } });
        const own = rows.find((row) => row.id !== original && row.operationType === "CREATE")!;
        expect(own).toMatchObject({ status: "FAILED", xeroObjectId: null });
        return { own, rows, inStamp: holdsUnansweredSend(own.requestPayload), readsAs: unansweredSend(own, rows), ...explainXeroFailure({ code: own.lastErrorCode, message: own.lastErrorMessage, entityType: own.entityType, ...extraInvoiceFailureOf(own) }) };
      };
      const STEPS = /Retry is refused where this invoice may already be in Xero.*do not raise anything by hand while an operation for it is queued.*raise by hand only what is missing for this booking change\./;

      it("MUTATION: a Retry that fails before it sends says on its own row that the $90.00 may be in Xero, and its send stamp still says nothing", async () => {
        const { anchor, row } = await lostNinety();
        pass(2);
        atConnect = async () => { throw new Error("Xero is disconnected"); };
        expect(await retry(row)).toMatchObject({ succeeded: 0, failed: 1 });

        const shown = await shownOfRetry(anchor, row);
        expect(shown.nextStep).toContain("Xero never answered an earlier try of this invoice, so it may already be in Xero.");
        expect(shown.nextStep).toMatch(STEPS);
        // For the panels only: the gate, the enqueue and the next Retry read the original's own stamp.
        expect([shown.inStamp, shown.readsAs]).toEqual([false, "none"]);
        expect(await retry(shown.own.id)).toMatchObject({ succeeded: 1 });
        expect(invoicesCents()).toEqual([9_000]);
      });

      it("MUTATION: a $30.00 share settles and Xero refuses the repeat: its row never says to resolve, and the $30.00 is recorded", async () => {
        const { bookingId, anchor, row } = await lostNinety();
        refuse.set("createInvoices", () => xeroRefusal("The Idempotency-Key was already used for a different request"));
        expect(await settleShare(bookingId, anchor, 3_000)).toMatchObject({ outcome: "short-in-flight" });

        const shown = await shownOfRetry(anchor, row);
        expect(shown.kind).toBe("REQUEST_KEY_REUSED");
        expect(shown.nextStep).toMatch(STEPS);
        expect(shown.nextStep).not.toContain("Resolve (fixed in Xero)");
        expect(invoicesCents()).toEqual([9_000]);
        expect(await recordedForAnOfficer(bookingId)).toBe(1);
      });

      it("MUTATION: a Retry once Xero may have forgotten the key is refused, with a way out", async () => {
        const { anchor, row } = await lostNinety();
        pass(6);
        const reason = await refusedRetry(row);
        expect(reason).toContain("may already be in Xero");
        expect(reason).toMatch(/raise by hand only what is missing for this booking change\..*resolved\./);
        expect(await attemptsOn(anchor)).toHaveLength(1);
        expect(invoicesCents()).toEqual([9_000]);
      });

      it("MUTATION: a Retry planned in time that reaches the gate after the key has aged is stopped there", async () => {
        const { row } = await lostNinety();
        const connecting = holdAtConnect();
        const running = retry(row);
        await connecting.arrived;
        pass(6);
        connecting.open();
        expect(await running).toMatchObject({ succeeded: 0, failed: 1 });
        expect(invoicesCents()).toEqual([9_000]);
      });

      it("MUTATION: another request for the change is stopped at the gate even while Xero remembers the first one's key", async () => {
        const { bookingId, anchor, row } = await lostNinety();
        const other = (await queueInvoice({ bookingId, anchor: await change(bookingId, "other", 3_000), cents: 3_000 })).queueOperationId!;
        await prisma.xeroSyncOperation.updateMany({ where: { id: other }, data: { status: "RUNNING", startedAt: new Date() } });
        const { passSupplementaryInvoiceSendGate } = await import("@/lib/xero-supplementary-invoice-send-gate");
        const claim = await readRow(other);
        await expect(
          passSupplementaryInvoiceSendGate({ claim, key: claim.correlationKey!, bookingId, localModel: "BookingModification", billedChangeIds: [anchor], recordPayment: false, organiserExtraChangeId: null }),
        ).rejects.toThrow(row);
      });

      it("MUTATION: restate against a row that may have been sent: given back to the queue, it is not raised to $120.00, and the $30.00 is recorded", async () => {
        const { bookingId, anchor, row } = await lostNinety();
        await putBack(row);
        const before = await readRow(row);

        expect(await settleShare(bookingId, anchor, 3_000)).toMatchObject({ outcome: "short-in-flight" });

        expect(await readRow(row)).toMatchObject({ requestPayload: before.requestPayload, correlationKey: before.correlationKey });
        await sendWhatIsQueued(anchor);
        expect(invoicesCents()).toEqual([9_000]);
        // The second share changed the invoice's wording, but the row sends the body it stored (ALP-1179), so Xero answers its $90.00.
        // The share left the waiting row alone: only a failed one is asked for again as it settles.
        expect(await readRow(row)).toMatchObject({ status: "SUCCEEDED", xeroObjectId: expect.any(String) });
        expect(await recordedForAnOfficer(bookingId)).toBe(1);
      });

      it("a row only our own cooldown refused is still raised once, to $120.00", async () => {
        const bookingId = await invoicedBooking();
        const anchor = await change(bookingId, "only", 0);
        const row = (await settleShare(bookingId, anchor, 9_000)).queueOperationId!;
        refuse.set("createInvoices", await breakerRefusal());
        expect(await runOutboxRow(prisma, row, PREFIX)).toMatchObject({ cooldownDeferred: 1 });

        expect(await settleShare(bookingId, anchor, 3_000)).toMatchObject({ outcome: "covers-total", totalCents: 12_000 });
        await sendWhatIsQueued(anchor);
        expect(invoicesCents()).toEqual([12_000]);
        expect(await recordedForAnOfficer(bookingId)).toBe(0);
      });

      it("MUTATION: an unlocked restate meets a claim, a lost reply and a give-back between its read and its write: the row is not raised", async () => {
        const bookingId = await invoicedBooking();
        const anchor = await change(bookingId, "only", 9_000);
        const row = (await queueInvoice({ bookingId, anchor, cents: 9_000 })).queueOperationId!;
        const attempts = await import("@/lib/xero-supplementary-invoice-attempts");
        const read = attempts.readSupplementaryInvoiceAttempts;
        const meanwhile = vi.fn(async () => {
          loseTheReply = true;
          await drain(row);
          await putBack(row);
        });
        vi.spyOn(attempts, "readSupplementaryInvoiceAttempts").mockImplementationOnce(async (...args) => {
          const before = await read(...args);
          await meanwhile();
          return before;
        });
        const { restateQueuedSupplementaryInvoiceAmount } = await import("@/lib/xero-supplementary-invoice-restate");
        expect(await restateQueuedSupplementaryInvoiceAmount(prisma, { bookingModificationId: anchor, priceDiffCents: 12_000, changeFeeCents: 0 })).toMatchObject({ restated: 0 });
        expect(meanwhile).toHaveBeenCalledTimes(1);
        await sendWhatIsQueued(anchor);
        expect(invoicesCents()).toEqual([9_000]);
      });

      it("MUTATION: a given-back row claimed too late sends nothing, and keeps the request that says it was sent", async () => {
        const { anchor, row } = await lostNinety();
        await putBack(row);
        const before = await readRow(row);
        pass(6);
        await drain(row);
        const after = await readRow(row);
        expect(after).toMatchObject({ status: "FAILED", requestPayload: before.requestPayload });
        expect(after.lastErrorMessage).toContain("may already be in Xero");
        expect(await attemptsOn(anchor)).toHaveLength(1);
        expect(invoicesCents()).toEqual([9_000]);
      });

      it("MUTATION: put back in time, it fails before it sends: that is not Xero's answer to the $90.00, so no larger share or late Retry goes out", async () => {
        const { bookingId, anchor, row } = await lostNinety();
        await putBack(row);
        pass(2);
        atConnect = async () => { throw xeroRefusal("Not Xero's answer to the invoice"); };
        await drain(row);

        pass(4);
        expect(await settleShare(bookingId, anchor, 3_000)).toMatchObject({ outcome: "short-in-flight" });
        expect(await recordedForAnOfficer(bookingId)).toBe(1);
        pass(20);
        expect(await refusedRetry(row)).toContain("may already be in Xero");
        await putBack(row);
        await drain(row);
        expect(invoicesCents()).toEqual([9_000]);
      });

      it("MUTATION: a queued row holding the previous version's body and no send time is not sent, however new it is", async () => {
        const bookingId = await invoicedBooking();
        const anchor = await change(bookingId, "only", 0);
        const row = (await settleShare(bookingId, anchor, 9_000)).queueOperationId!;
        const queued = (await readRow(row)).requestPayload as Record<string, never>;
        await prisma.xeroSyncOperation.update({ where: { id: row }, data: { requestPayload: { ...queued, invoices: [{ type: "ACCREC" }] } } });
        // Its contact lookup would be refused, which would read as Xero's answer to that send: it is not reached.
        atLookup = async () => { throw xeroRefusal("Contact name is required"); };
        await drain(row);
        const after = await readRow(row);
        expect(after).toMatchObject({ status: "FAILED", requestPayload: { ...queued, invoices: [{ type: "ACCREC" }] } });
        expect(after.lastErrorMessage).toContain("may already be in Xero");
        expect(invoicesCents()).toEqual([]);
        // And so nothing goes out beside it.
        expect(await settleShare(bookingId, anchor, 3_000)).toMatchObject({ outcome: "short-in-flight" });
        expect(await recordedForAnOfficer(bookingId)).toBe(1);
      });

      it("MUTATION: a booking change's own invoice meets it: the amount is recorded once however often it is asked", async () => {
        const bookingId = await invoicedBooking();
        const anchor = await change(bookingId, "only", 9_000);
        loseTheReply = true;
        await drain((await queueInvoice({ bookingId, anchor, cents: 9_000 })).queueOperationId!);
        const { recordReissuedAskInvoiceNotQueued } = await import("@/lib/reissued-ask-invoice-shortfall");
        const ask = { kind: "booking-change-added", outcome: (await queueInvoice({ bookingId, anchor, cents: 12_000 })).outcome, bookingId, bookingModificationId: anchor, paymentIntentId: `${anchor}-intent`, invoiceCents: 12_000 } as const;
        expect([await recordReissuedAskInvoiceNotQueued(ask), await recordReissuedAskInvoiceNotQueued(ask)]).toEqual([true, false]);
        expect(await prisma.auditLog.count({ where: { targetId: bookingId, action: "booking.reissuedAsk.invoiceNotQueued" } })).toBe(1);
      });
    });

    describe("an officer's mark beside a Retry of the same invoice (ALP-1179)", () => {
      beforeAll(async () => {
        await prisma.member.update({ where: { id: names.officerId }, data: { role: "ADMIN", canLogin: true } });
        await prisma.memberAccessRole.create({ data: { memberId: names.officerId, role: "ADMIN" } });
      });
      beforeEach(() => {
        raceSession.current = { user: { id: names.officerId, role: "ADMIN", accessRoles: [{ role: "ADMIN" }], canLogin: true } };
      });
      afterEach(() => {
        raceSession.current = null;
      });

      /** The two buttons, through their routes. */
      const press = {
        "Mark non-replayable": async (id: string) => {
          const { POST } = await import("@/app/api/admin/xero/operations/[id]/mark-non-replayable/route");
          return answerOf(await POST(asked(), { params: Promise.resolve({ id }) }));
        },
        Resolve: async (id: string) => {
          const { POST } = await import("@/app/api/admin/xero/operations/[id]/resolve/route");
          return answerOf(await POST(asked({ billedAnotherWay: true }), { params: Promise.resolve({ id }) }));
        },
      };
      type Button = keyof typeof press;
      const buttons = Object.keys(press) as Button[];
      const asked = (answer?: { billedAnotherWay: true }) => new NextRequest("http://localhost/api/admin/xero/operations/mark", { method: "POST", body: JSON.stringify({ reason: "Raising it by hand", ...answer }) });
      const answerOf = async (response: Response) => ({ status: response.status, error: ((await response.json()) as { error?: string }).error ?? null });
      const MARKED = { status: 200, error: null };

      /** Whether either mark, or the audit row of one that stands, is on the row. A refused Resolve is audited as refused. */
      async function markOn(id: string) {
        const row = await prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id } });
        const audits = await prisma.auditLog.count({ where: { targetId: id, outcome: "success", action: { in: ["xero.operation.marked_non_replayable", "xero.operation.manually_resolved"] } } });
        return { marked: !row.replayable || row.manuallyResolvedAt !== null, audits };
      }

      /** A refused $90.00, retried once and refused again: its queued row and the retry's own share the key. */
      async function twiceRefusedNinety() {
        const ninety = await refusedNinety();
        refuse.set("createInvoices", () => xeroRefusal("Xero refused the invoice"));
        expect(await retry(ninety.row)).toMatchObject({ succeeded: 0 });
        const sibling = (await attemptsOn(ninety.anchor)).find((row) => row.id !== ninety.row)!.id;
        expect(sent).toEqual([]);
        return { ...ninety, sibling };
      }

      /** Holds the next transaction open after everything in it has run, so what it wrote is not committed. */
      function holdBeforeCommit() {
        const point = latch();
        opened.push(point.open);
        const transaction = prisma.$transaction.bind(prisma) as (run: (tx: Prisma.TransactionClient) => Promise<unknown>, options?: object) => Promise<unknown>;
        vi.spyOn(prisma, "$transaction").mockImplementationOnce(((run: (tx: Prisma.TransactionClient) => Promise<unknown>, options?: object) =>
          transaction(async (tx) => {
            const answer = await run(tx);
            await point.wait();
            return answer;
          }, options)) as never);
        return point;
      }

      /** Holds a retry once its own RUNNING row is written, with the keys taken and nothing committed. */
      async function holdBeforeTheClaimCommits() {
        const claim = latch();
        opened.push(claim.open);
        const xeroSync = await import("@/lib/xero-sync");
        const start = xeroSync.startXeroSyncOperation;
        vi.spyOn(xeroSync, "startXeroSyncOperation").mockImplementation(async (input) => {
          const written = await start(input);
          if (input.store) await claim.wait();
          return written;
        });
        return claim;
      }

      it.each(buttons)("MUTATION: %s of a sibling is written but not committed as a Retry starts: the Retry waits for it, and sends nothing", async (button) => {
        const { row, sibling } = await twiceRefusedNinety();
        const commit = holdBeforeCommit();
        const marking = press[button](sibling);
        await commit.arrived;
        const running = refusedRetry(row);
        await waitingForAKey(1);
        commit.open();

        expect(await marking).toEqual(MARKED);
        expect(await running).toContain(button === "Resolve" ? "already marked as made by hand" : "marked non-replayable");
        expect(invoicesCents()).toEqual([]);
      });

      it.each(buttons)("MUTATION: a Retry's own row is written but not committed as an officer presses %s on a sibling: the mark waits for it, and is refused", async (button) => {
        const { row, sibling } = await twiceRefusedNinety();
        const claim = await holdBeforeTheClaimCommits();
        const running = retry(row);
        await claim.arrived;
        const marking = press[button](sibling);
        await waitingForAKey(1);
        claim.open();

        expect((await marking).status).toBe(409);
        expect(await running).toMatchObject({ succeeded: 1 });
        expect(await markOn(sibling)).toEqual({ marked: false, audits: 0 });
        expect(invoicesCents()).toEqual([9_000]);
      });

      it.each(buttons)("MUTATION: %s of the clicked row while its Retry looks its contact up is refused, and the $90.00 is billed once", async (button) => {
        const { row } = await refusedNinety();
        const lookup = holdAtLookup();
        const running = retry(row);
        await lookup.arrived;

        expect((await press[button](row)).status).toBe(409);

        lookup.open();
        expect(await running).toMatchObject({ succeeded: 1 });
        expect(await markOn(row)).toEqual({ marked: false, audits: 0 });
        expect(invoicesCents()).toEqual([9_000]);
      });

      it.each(buttons)("MUTATION: a queued Retry that has no row of its own yet refuses %s", async (button) => {
        const { row } = await refusedNinety();
        let answer: Awaited<ReturnType<(typeof press)[Button]>> | null = null;
        await beforeTheKeys(async () => (answer = await press[button](row)));

        expect(await retry(row)).toMatchObject({ succeeded: 1 });

        expect(answer).toMatchObject({ status: 409 });
        expect(await markOn(row)).toEqual({ marked: false, audits: 0 });
        expect(invoicesCents()).toEqual([9_000]);
      });

      it.each(buttons.flatMap((button) => [true, false].map((bills) => [button, bills] as const)))("MUTATION: a whole Retry runs while %s waits for the key (it bills: %s): the mark is refused, as what the officer saw has changed", async (button, bills) => {
        const { row, sibling } = await twiceRefusedNinety();
        await beforeTheKeys(async () => {
          if (!bills) refuse.set("createInvoices", () => xeroRefusal("Xero refused the invoice"));
          expect(await retry(row)).toMatchObject({ succeeded: bills ? 1 : 0 });
        });

        expect((await press[button](sibling)).status).toBe(409);

        expect(await markOn(sibling)).toEqual({ marked: false, audits: 0 });
        expect(invoicesCents()).toEqual(bills ? [9_000] : []);
        // Nothing runs now, so where nothing was billed the officer can mark it.
        if (!bills) expect(await press[button](sibling)).toEqual(MARKED);
      });

      it.each(buttons.flatMap((button) => [true, false].map((bills) => [button, bills] as const)))("MUTATION: a sibling's whole Retry runs after %s has read the row and before its mark begins (it bills: %s): the mark is refused", async (button, bills) => {
        const { row, sibling } = await twiceRefusedNinety();
        const transaction = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
        const ran = vi.fn(async () => {
          if (!bills) refuse.set("createInvoices", () => xeroRefusal("Xero refused the invoice"));
          expect(await retry(row)).toMatchObject({ succeeded: bills ? 1 : 0 });
        });
        vi.spyOn(prisma, "$transaction").mockImplementationOnce((async (...args: unknown[]) => {
          await ran();
          return transaction(...args);
        }) as never);

        expect((await press[button](sibling)).status).toBe(409);

        expect(ran).toHaveBeenCalledTimes(1);
        expect(await markOn(sibling)).toEqual({ marked: false, audits: 0 });
        expect(invoicesCents()).toEqual(bills ? [9_000] : []);
        if (!bills) expect(await press[button](sibling)).toEqual(MARKED);
      });

      it.each(buttons)("MUTATION: %s lands between a share's repeat and the row it would send on: nothing goes to Xero beside it, and the share is recorded", async (button) => {
        const bookingId = await invoicedBooking();
        const anchor = await change(bookingId, "only", 0);
        const row = (await settleShare(bookingId, anchor, 9_000)).queueOperationId!;
        loseTheReply = true;
        expect(await runOutboxRow(prisma, row, PREFIX)).toMatchObject({ failed: 1 });
        pass(1);
        let answer: Awaited<ReturnType<(typeof press)[Button]>> | null = null;
        await beforeTheKeys(async () => (answer = await press[button](row)));

        await settleShare(bookingId, anchor, 3_000);

        expect(answer).toEqual(MARKED);
        await sendWhatIsQueued(anchor);
        expect(invoicesCents()).toEqual([9_000]);
        expect(await attemptsOn(anchor)).toHaveLength(1);
        expect(await recordedForAnOfficer(bookingId)).toBe(1);
      });

      it("MUTATION: an invoice raised by hand, its attempt marked first: no Retry of any row with its key bills it again", async () => {
        const { row, sibling } = await twiceRefusedNinety();
        expect(await press["Mark non-replayable"](sibling)).toEqual(MARKED);
        expect(await refusedRetry(row)).toContain("marked non-replayable");
        expect(await refusedRetry(sibling)).not.toBe("");
        expect(invoicesCents()).toEqual([]);
      });

      /** Our own cooldown refuses the send of a queued row, and `meanwhile` runs before the row goes back on the queue. */
      async function refusedByOurCooldown(row: string, meanwhile: () => Promise<unknown>) {
        const pending = await import("@/lib/xero-outbox-pending-request");
        const giveBack = pending.returnOutboxRowToPending;
        const ran = vi.fn(meanwhile);
        vi.spyOn(pending, "returnOutboxRowToPending").mockImplementationOnce(async (params) => {
          await ran();
          return giveBack(params);
        });
        refuse.set("createInvoices", await breakerRefusal());
        await runOutboxRow(prisma, row, PREFIX);
        expect(ran).toHaveBeenCalledTimes(1);
      }

      it("MUTATION: a queued $90.00 our own cooldown refused is marked non-replayable before it goes back on the queue: it stays off it, and is never sent", async () => {
        const { anchor, row } = await refusedNinety();
        await putBack(row);
        let answer: Awaited<ReturnType<(typeof press)[Button]>> | null = null;
        await refusedByOurCooldown(row, async () => (answer = await press["Mark non-replayable"](row)));

        expect(answer).toEqual(MARKED);
        expect(await prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: row } })).toMatchObject({ status: "FAILED", replayable: false });
        await sendWhatIsQueued(anchor);
        expect(invoicesCents()).toEqual([]);
      });

      it.each(buttons)("MUTATION: %s of a sibling lands in that window: the queued row goes back on the queue, and is never sent", async (button) => {
        const { anchor, row, sibling } = await twiceRefusedNinety();
        await putBack(row);
        let answer: Awaited<ReturnType<(typeof press)[Button]>> | null = null;
        await refusedByOurCooldown(row, async () => (answer = await press[button](sibling)));

        expect(answer).toEqual(MARKED);
        await sendWhatIsQueued(anchor);
        expect(invoicesCents()).toEqual([]);
        // A resolve of its twin closes the queued row before it is claimed (`INV-INT-025`); the other mark is found at the gate.
        expect(await prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: row } })).toMatchObject(
          button === "Resolve" ? { status: "CANCELLED" } : { status: "FAILED", lastErrorMessage: expect.stringContaining("marked non-replayable") },
        );
      });

      it.each(buttons)("MUTATION: %s of a failed $90.00 lands in that window beside a queued $120.00: only a resolve, which says the money is billed, stops the $120.00", async (button) => {
        const { bookingId, anchor, row } = await refusedNinety();
        const larger = (await queueInvoice({ bookingId, anchor, cents: 12_000 })).queueOperationId!;
        let answer: Awaited<ReturnType<(typeof press)[Button]>> | null = null;
        await refusedByOurCooldown(larger, async () => (answer = await press[button](row)));

        expect(answer).toEqual(MARKED);
        await sendWhatIsQueued(anchor);
        expect(invoicesCents()).toEqual(button === "Resolve" ? [] : [12_000]);
      });

      it("MUTATION: another officer's mark is no Retry: both rows are marked at once", async () => {
        const { anchor, row, sibling } = await twiceRefusedNinety();
        const { lockSupplementaryInvoiceAnchor } = await import("@/lib/xero-supplementary-invoice-enqueue");
        const holding = latch();
        opened.push(holding.open);
        const blocker = prisma.$transaction(async (tx) => {
          await lockSupplementaryInvoiceAnchor(tx, anchor);
          await holding.wait();
        });
        await holding.arrived;
        const marks = [press["Mark non-replayable"](row), press["Mark non-replayable"](sibling)];
        await waitingForAKey(2);
        holding.open();
        await blocker;
        expect(await Promise.all(marks)).toEqual([MARKED, MARKED]);
      });

      it("MUTATION: a larger $120.00 for the change is queued, waiting for a card payment or running: the $90.00 cannot be resolved beside it, only marked non-replayable", async () => {
        const { bookingId, anchor, row } = await refusedNinety();
        const larger = (await queueInvoice({ bookingId, anchor, cents: 12_000 })).queueOperationId!;
        for (const status of ["PENDING", "WAITING_PAYMENT", "RUNNING"] as const) {
          await prisma.xeroSyncOperation.update({ where: { id: larger }, data: { status, startedAt: status === "RUNNING" ? new Date() : null } });
          expect(await press.Resolve(row)).toEqual({ status: 409, error: expect.stringContaining(`(operation ${larger})`) });
          expect(await markOn(row)).toEqual({ marked: false, audits: 0 });
        }
        expect(await press["Mark non-replayable"](row)).toEqual(MARKED);
        await prisma.xeroSyncOperation.update({ where: { id: larger }, data: { status: "PENDING", startedAt: null } });
        await sendWhatIsQueued(anchor);
        expect(invoicesCents()).toEqual([12_000]);
        expect(await press.Resolve(row)).toEqual(MARKED);
      });

      it("MUTATION: the invoice's own queued row waits for a card payment, for up to 14 days: a sibling is marked non-replayable, not resolved", async () => {
        const { row, sibling } = await twiceRefusedNinety();
        await prisma.xeroSyncOperation.update({ where: { id: row }, data: { status: "WAITING_PAYMENT" } });
        expect(await press.Resolve(sibling)).toMatchObject({ status: 409 });
        expect(await press["Mark non-replayable"](sibling)).toEqual(MARKED);
      });

      // The combined invoice is queued first here and below: none is queued beside a refused one (ALP-1257).
      it("MUTATION: a combined invoice's Retry bills two changes: the other change's $40.00 cannot be resolved while it runs", async () => {
        const bookingId = await invoicedBooking();
        const first = await change(bookingId, "first", 5_000);
        const second = await change(bookingId, "second", 4_000);
        const row = await failTheSend((await queueInvoice({ bookingId, anchor: first, cents: 9_000, bills: [first, second] })).queueOperationId!);
        const forty = await failTheSend((await queueInvoice({ bookingId, anchor: second, cents: 4_000 })).queueOperationId!);
        const lookup = holdAtLookup();
        const running = retry(row);
        await lookup.arrived;
        expect((await press.Resolve(forty)).status).toBe(409);
        lookup.open();
        expect(await running).toMatchObject({ succeeded: 1 });
        expect(invoicesCents()).toEqual([9_000]);
      });

      it.each(["the combined $90.00", "the other change's $40.00"])("MUTATION: %s is resolved first: a Retry of the other one, which bills the same money, sends nothing", async (resolved) => {
        const bookingId = await invoicedBooking();
        const first = await change(bookingId, "first", 5_000);
        const second = await change(bookingId, "second", 4_000);
        const combined = await failTheSend((await queueInvoice({ bookingId, anchor: first, cents: 9_000, bills: [first, second] })).queueOperationId!);
        const forty = await failTheSend((await queueInvoice({ bookingId, anchor: second, cents: 4_000 })).queueOperationId!);
        const [marked, retried] = resolved === "the combined $90.00" ? [combined, forty] : [forty, combined];
        expect(await press.Resolve(marked)).toEqual(MARKED);
        expect(await refusedRetry(retried)).toContain(`already marked as made by hand in Xero (operation ${marked})`);
        expect(invoicesCents()).toEqual([]);
      });

      it("MUTATION: a combined invoice is resolved as the other change's $40.00 is being claimed: the mark waits for that change's key too, and is refused", async () => {
        const bookingId = await invoicedBooking();
        const first = await change(bookingId, "first", 5_000);
        const second = await change(bookingId, "second", 4_000);
        const combined = await failTheSend((await queueInvoice({ bookingId, anchor: first, cents: 9_000, bills: [first, second] })).queueOperationId!);
        const forty = await failTheSend((await queueInvoice({ bookingId, anchor: second, cents: 4_000 })).queueOperationId!);
        const claim = await holdBeforeTheClaimCommits();
        const running = retry(forty);
        await claim.arrived;
        const marking = press.Resolve(combined);
        await waitingForAKey(1);
        claim.open();

        expect((await marking).status).toBe(409);
        expect(await running).toMatchObject({ succeeded: 1 });
        expect(await markOn(combined)).toEqual({ marked: false, audits: 0 });
        expect(invoicesCents()).toEqual([4_000]);
      });

      describe("a share settles beside money an officer marked (ALP-1225)", () => {
        /** Sends whatever each settled share queued, on the change and on the share's own review. */
        async function billedAfter(anchor: string, ...shares: Array<{ taskId: string }>) {
          await sendWhatIsQueued(anchor);
          for (const share of shares) await sendWhatIsQueued(share.taskId);
          return invoicesCents();
        }
        /** What the booking's history says of its shares: how many were left to an officer, and how many went out alone. */
        async function recordsOf(bookingId: string) {
          const records = await prisma.auditLog.findMany({ where: { targetId: bookingId, action: { startsWith: "booking.editFinancialReview.chargeShare" } }, orderBy: { createdAt: "asc" } });
          const by = (action: string) => records.filter((record) => record.action === `booking.editFinancialReview.${action}`);
          return { uncollected: by("chargeShareUncollected"), alone: by("chargeShareReinvoiced") };
        }
        /** An officer is told of the share, that a mark is why, and to look in Xero first; nothing was billed for it. */
        async function expectLeftToAnOfficer(bookingId: string) {
          const { uncollected, alone } = await recordsOf(bookingId);
          expect(alone).toEqual([]);
          expect(uncollected).toEqual([expect.objectContaining({ details: expect.stringMatching(/an officer marked .*Look in Xero first/i), metadata: expect.objectContaining({ secondAsk: "officer-marked" }) })]);
        }
        const refuseNext = () => refuse.set("createInvoices", () => xeroRefusal("Xero refused the invoice"));
        /** The share's own second invoice, refused once. */
        async function refuseTheShare(taskId: string) {
          const [row] = await attemptsOn(taskId);
          refuseNext();
          expect(await runOutboxRow(prisma, row!.id, PREFIX)).toMatchObject({ failed: 1 });
          return row!.id;
        }

        it.each(buttons)("MUTATION: the refused $90.00 was marked by %s: the $30.00 is billed alone", async (button) => {
          const { bookingId, anchor, row } = await refusedNinety();
          expect(await press[button](row)).toEqual(MARKED);

          const share = await settleShare(bookingId, anchor, 3_000);

          expect(share).toMatchObject({ outcome: "officer-marked", queueOperationId: null, totalCents: 12_000 });
          expect(await billedAfter(anchor, share)).toEqual([3_000]);
          expect(await attemptsOn(anchor)).toHaveLength(1);
          const { uncollected, alone } = await recordsOf(bookingId);
          expect(uncollected).toEqual([]);
          expect(alone).toEqual([expect.objectContaining({ details: expect.stringMatching(/an officer marked .*Look in Xero first/i) })]);
        });

        it("MUTATION: the $30.00 waits on an invoice of its own: the $90.00 cannot be resolved until it is sent", async () => {
          const { bookingId, anchor, row } = await refusedNinety();
          expect(await press["Mark non-replayable"](row)).toEqual(MARKED);
          const share = await settleShare(bookingId, anchor, 3_000);
          const [queued] = await attemptsOn(share.taskId);

          expect(await press.Resolve(row)).toEqual({ status: 409, error: expect.stringContaining(`(operation ${queued!.id})`) });
          expect(await prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: row } })).toMatchObject({ manuallyResolvedAt: null });

          expect(await billedAfter(anchor, share)).toEqual([3_000]);
          expect(await press.Resolve(row)).toEqual(MARKED);
        });

        it("the same with no mark: the $120.00 is billed on the change's one invoice", async () => {
          const { bookingId, anchor } = await refusedNinety();
          const share = await settleShare(bookingId, anchor, 3_000);
          expect(share).toMatchObject({ outcome: "covers-total" });
          expect(await billedAfter(anchor, share)).toEqual([12_000]);
          expect(await recordsOf(bookingId)).toEqual({ uncollected: [], alone: [] });
        });

        it.each(buttons)("MUTATION: a Retry of the $90.00 was refused too, and one of the two rows marked by %s: it is one $90.00, so the $30.00 is billed alone", async (button) => {
          const { bookingId, anchor, sibling } = await twiceRefusedNinety();
          expect(await press[button](sibling)).toEqual(MARKED);
          const share = await settleShare(bookingId, anchor, 3_000);
          expect(await billedAfter(anchor, share)).toEqual([3_000]);
        });

        it.each(buttons)("MUTATION: the $90.00 and a later $120.00 for the same change were both refused and marked by %s: $210.00 is not the $120.00 owed before, so the $20.00 is recorded", async (button) => {
          const { bookingId, anchor, row } = await refusedNinety();
          const larger = await failTheSend((await settleShare(bookingId, anchor, 3_000)).queueOperationId!);
          for (const id of [row, larger]) expect(await press[button](id)).toEqual(MARKED);

          const share = await settleShare(bookingId, anchor, 2_000);

          expect(share).toMatchObject({ outcome: "officer-marked" });
          expect(await billedAfter(anchor, share)).toEqual([]);
          await expectLeftToAnOfficer(bookingId);
        });

        it.each(buttons)("MUTATION: the $90.00 and the $30.00 billed alone after it were each refused and marked by %s: they come to the $120.00 owed before, so the $20.00 is billed alone", async (button) => {
          const { bookingId, anchor, row } = await refusedNinety();
          expect(await press[button](row)).toEqual(MARKED);
          const thirty = await settleShare(bookingId, anchor, 3_000);
          expect(await press[button](await refuseTheShare(thirty.taskId))).toEqual(MARKED);

          const share = await settleShare(bookingId, anchor, 2_000);

          expect(await billedAfter(anchor, thirty, share)).toEqual([2_000]);
        });

        it.each(buttons)("MUTATION: how much the attempt marked by %s billed is not known: the $30.00 is recorded", async (button) => {
          const { bookingId, anchor, row } = await refusedNinety();
          const payload = (await prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: row } })).requestPayload as Prisma.JsonObject;
          await prisma.xeroSyncOperation.update({ where: { id: row }, data: { requestPayload: { queueType: payload.queueType!, bookingId } } });
          expect(await press[button](row)).toEqual(MARKED);

          const share = await settleShare(bookingId, anchor, 3_000);

          expect(share).toMatchObject({ outcome: "officer-marked" });
          expect(await billedAfter(anchor, share)).toEqual([]);
          await expectLeftToAnOfficer(bookingId);
        });

        it.each(buttons)("MUTATION: the $90.00 went to Xero, and the $30.00 beside it was refused and marked by %s: the $20.00 is billed alone", async (button) => {
          const bookingId = await invoicedBooking();
          const anchor = await change(bookingId, "only", 0);
          await settleShare(bookingId, anchor, 9_000);
          await sendWhatIsQueued(anchor);
          const thirty = await settleShare(bookingId, anchor, 3_000);
          expect(await press[button](await refuseTheShare(thirty.taskId))).toEqual(MARKED);

          const share = await settleShare(bookingId, anchor, 2_000);

          expect(share).toMatchObject({ outcome: "officer-marked" });
          expect(await billedAfter(anchor, thirty, share)).toEqual([9_000, 2_000]);
        });

        it.each(buttons)("MUTATION: the refused $90.00 was marked by %s after the $120.00 that holds it was billed: what was billed by hand is not known, so the $20.00 is recorded", async (button) => {
          const { bookingId, anchor, row } = await refusedNinety();
          const larger = await settleShare(bookingId, anchor, 3_000);
          await sendWhatIsQueued(anchor);
          expect(await press[button](row)).toEqual(MARKED);

          const share = await settleShare(bookingId, anchor, 2_000);

          expect(await billedAfter(anchor, larger, share)).toEqual([12_000]);
          await expectLeftToAnOfficer(bookingId);
        });

        it.each(buttons.flatMap((button) => [true, false].map((markFirst) => [button, markFirst] as const)))("MUTATION: %s and the share's enqueue wait for the change's key at once (the mark has it first: %s): never $210.00, and never an unrecorded $30.00", async (button, markFirst) => {
          const { lockSupplementaryInvoiceAnchor } = await import("@/lib/xero-supplementary-invoice-enqueue");
          const { bookingId, anchor, row } = await refusedNinety();
          const holding = latch();
          opened.push(holding.open);
          const blocker = prisma.$transaction(async (tx) => {
            await lockSupplementaryInvoiceAnchor(tx, anchor);
            await holding.wait();
          });
          await holding.arrived;
          let answer: Awaited<ReturnType<(typeof press)[Button]>> | null = null;
          let share: Awaited<ReturnType<typeof settleShare>> | null = null;
          const start = [async () => (answer = await press[button](row)), async () => (share = await settleShare(bookingId, anchor, 3_000))];
          if (!markFirst) start.reverse();
          const one = start[0]!();
          await waitingForAKey(1);
          const two = start[1]!();
          await waitingForAKey(2);
          holding.open();
          await Promise.all([blocker, one, two]);

          // A mark that comes second finds the $120.00 queued: a resolve is refused, and the other mark stops only its own $90.00.
          expect(answer).toMatchObject(markFirst || button === "Mark non-replayable" ? MARKED : { status: 409 });
          expect(await billedAfter(anchor, share!)).toEqual([markFirst ? 3_000 : 12_000]);
          expect((await recordsOf(bookingId)).uncollected).toEqual([]);
        });

        it.each(buttons)("MUTATION: %s of a share's own refused invoice waits for the change's key, as the change's enqueue holds it", async (button) => {
          const { lockSupplementaryInvoiceAnchor } = await import("@/lib/xero-supplementary-invoice-enqueue");
          const bookingId = await invoicedBooking();
          const anchor = await change(bookingId, "only", 0);
          await settleShare(bookingId, anchor, 9_000);
          await sendWhatIsQueued(anchor);
          const thirty = await refuseTheShare((await settleShare(bookingId, anchor, 3_000)).taskId);
          const holding = latch();
          opened.push(holding.open);
          const blocker = prisma.$transaction(async (tx) => {
            await lockSupplementaryInvoiceAnchor(tx, anchor);
            await holding.wait();
          });
          await holding.arrived;
          const marking = press[button](thirty);
          await waitingForAKey(1);
          expect(await markOn(thirty)).toEqual({ marked: false, audits: 0 });
          holding.open();
          await blocker;
          expect(await marking).toEqual(MARKED);
        });

        it("MUTATION: a Retry of a share's own refused invoice waits for the change's key, so a resolve that holds it finds no Retry it cannot see", async () => {
          const { lockSupplementaryInvoiceAnchor } = await import("@/lib/xero-supplementary-invoice-enqueue");
          const { bookingId, anchor, row } = await refusedNinety();
          expect(await press["Mark non-replayable"](row)).toEqual(MARKED);
          const share = await settleShare(bookingId, anchor, 3_000);
          const thirty = await refuseTheShare(share.taskId);
          const holding = latch();
          opened.push(holding.open);
          const blocker = prisma.$transaction(async (tx) => {
            await lockSupplementaryInvoiceAnchor(tx, anchor);
            await holding.wait();
          });
          await holding.arrived;
          const retrying = retry(thirty);
          await waitingForAKey(1);
          expect(await attemptsOn(share.taskId)).toHaveLength(1);
          holding.open();
          await blocker;
          expect(await retrying).toMatchObject({ succeeded: 1 });
          expect(await invoicesCents()).toEqual([3_000]);
        });

        it("MUTATION: Xero refused the $30.00 billed alone, and the officer raised the whole $120.00 by hand and resolved the $90.00: a Retry of the $30.00 sends nothing", async () => {
          const { bookingId, anchor, row } = await refusedNinety();
          expect(await press["Mark non-replayable"](row)).toEqual(MARKED);
          const share = await settleShare(bookingId, anchor, 3_000);
          const thirty = await refuseTheShare(share.taskId);
          expect(await press.Resolve(row)).toEqual(MARKED);

          expect(await refusedRetry(thirty)).toContain(`already marked as made by hand in Xero (operation ${row})`);

          expect(await attemptsOn(share.taskId)).toHaveLength(1);
          expect(invoicesCents()).toEqual([]);
        });

        it("MUTATION: the $90.00 and a later $120.00 were both refused, and only the $90.00 was marked non-replayable: a Retry of the $120.00 sends nothing (ALP-1258)", async () => {
          const { bookingId, anchor, row } = await refusedNinety();
          const larger = await failTheSend((await settleShare(bookingId, anchor, 3_000)).queueOperationId!);
          expect(await press["Mark non-replayable"](row)).toEqual(MARKED);

          const reason = await refusedRetry(larger);

          expect(reason).toMatch(/an officer marked .*Look in Xero first/i);
          expect(reason).toContain(`(operation ${row})`);
          expect(await attemptsOn(anchor)).toHaveLength(2);
          expect(invoicesCents()).toEqual([]);

          // The way out, whether or not the $90.00 was ever raised: every failed one marked, the rest raised by hand, then each resolved.
          expect(await press["Mark non-replayable"](larger)).toEqual(MARKED);
          for (const id of [row, larger]) expect(await press.Resolve(id)).toEqual(MARKED);
        });

        it("the same with no mark on the $90.00: the Retry of the $120.00 bills it once (ALP-1258)", async () => {
          const { bookingId, anchor } = await refusedNinety();
          const larger = await failTheSend((await settleShare(bookingId, anchor, 3_000)).queueOperationId!);
          expect(await retry(larger)).toMatchObject({ succeeded: 1 });
          expect(invoicesCents()).toEqual([12_000]);
        });

        it("MUTATION: the mark on the $90.00 is written but not committed as the $120.00's Retry starts: the Retry waits for it, and sends nothing (ALP-1258)", async () => {
          const { bookingId, anchor, row } = await refusedNinety();
          const larger = await failTheSend((await settleShare(bookingId, anchor, 3_000)).queueOperationId!);
          const commit = holdBeforeCommit();
          const marking = press["Mark non-replayable"](row);
          await commit.arrived;
          const running = refusedRetry(larger);
          await waitingForAKey(1);
          commit.open();

          expect(await marking).toEqual(MARKED);
          expect(await running).toMatch(/an officer marked .*Look in Xero first/i);
          expect(await attemptsOn(anchor)).toHaveLength(2);
          expect(invoicesCents()).toEqual([]);
        });

        it("MUTATION: the $90.00 is marked non-replayable while the $120.00's claimed Retry looks its contact up: the mark stands, the Retry sends nothing, and its row says why (ALP-1258)", async () => {
          const { bookingId, anchor, row } = await refusedNinety();
          const larger = await failTheSend((await settleShare(bookingId, anchor, 3_000)).queueOperationId!);
          const lookup = holdAtLookup();
          const running = retry(larger);
          await lookup.arrived;
          const claimed = (await attemptsOn(anchor)).find((each) => each.id !== row && each.id !== larger)!;
          expect(claimed).toMatchObject({ status: "RUNNING" });
          expect(await press["Mark non-replayable"](row)).toEqual(MARKED);
          lookup.open();
          const ran = await running;

          expect(invoicesCents()).toEqual([]);
          expect(ran).toMatchObject({ succeeded: 0 });
          // The stopped row is an ordinary failed one, in the words a Retry pressed after the mark is refused in.
          const stopped = await prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: claimed.id } });
          expect(stopped).toMatchObject({ status: "FAILED", replayable: true, manuallyResolvedAt: null, lastErrorCode: XERO_SUPPLEMENTARY_INVOICE_STOPPED_CODE });
          expect(stopped.lastErrorMessage).toContain(RETRY_BESIDE_OFFICER_MARKED_REASON(row));
          for (const id of [larger, claimed.id]) expect(await refusedRetry(id)).toContain(RETRY_BESIDE_OFFICER_MARKED_REASON(row));
          // The way out that sentence gives is open: each marked, then each resolved.
          for (const id of [larger, claimed.id]) expect(await press["Mark non-replayable"](id)).toEqual(MARKED);
          for (const id of [row, larger, claimed.id]) expect(await press.Resolve(id)).toEqual(MARKED);
          expect(invoicesCents()).toEqual([]);
        });

        it("a share's own $30.00 is being retried as another failed invoice of its change is marked non-replayable: the $30.00 still goes (ALP-1258)", async () => {
          const { bookingId, anchor, row, sibling } = await twiceRefusedNinety();
          expect(await press["Mark non-replayable"](row)).toEqual(MARKED);
          const share = await settleShare(bookingId, anchor, 3_000);
          const alone = await refuseTheShare(share.taskId);
          const lookup = holdAtLookup();
          const running = retry(alone);
          await lookup.arrived;
          expect(await press["Mark non-replayable"](sibling)).toEqual(MARKED);
          lookup.open();

          expect(await running).toMatchObject({ succeeded: 1 });
          expect(invoicesCents()).toEqual([3_000]);
        });

        it("MUTATION: a queued $100.00 beside a marked $90.00 is not raised to $130.00, by the settlement or by the restate before it", async () => {
          const { bookingId, anchor, row } = await refusedNinety();
          await queueInvoice({ bookingId, anchor, cents: 10_000 });
          expect(await press["Mark non-replayable"](row)).toEqual(MARKED);
          const { restatePendingSupplementaryInvoiceAmount } = await import("@/lib/xero-supplementary-invoice-enqueue");
          expect(await restatePendingSupplementaryInvoiceAmount({ bookingModificationId: anchor, priceDiffCents: 13_000, changeFeeCents: 0 })).toEqual({ restated: 0, alreadyCovering: 0 });

          const share = await settleShare(bookingId, anchor, 3_000);

          expect(share).toMatchObject({ outcome: "officer-marked" });
          expect(await billedAfter(anchor, share)).toEqual([10_000]);
          await expectLeftToAnOfficer(bookingId);
        });

        it("MUTATION: the restate before a card settlement waits for the change's key", async () => {
          const { restatePendingSupplementaryInvoiceAmount, lockSupplementaryInvoiceAnchor } = await import("@/lib/xero-supplementary-invoice-enqueue");
          const bookingId = await invoicedBooking();
          const anchor = await change(bookingId, "only", 0);
          await queueInvoice({ bookingId, anchor, cents: 9_000 });
          const holding = latch();
          opened.push(holding.open);
          const blocker = prisma.$transaction(async (tx) => {
            await lockSupplementaryInvoiceAnchor(tx, anchor);
            await holding.wait();
          });
          await holding.arrived;
          const restating = restatePendingSupplementaryInvoiceAmount({ bookingModificationId: anchor, priceDiffCents: 12_000, changeFeeCents: 0 });
          await waitingForAKey(1);
          holding.open();
          await blocker;
          expect(await restating).toEqual({ restated: 1, alreadyCovering: 0 });
        });

        it.each(buttons)("MUTATION: the member pays by card, and the $90.00 was marked by %s: the card request already asks for the $30.00, so it is only recorded", async (button) => {
          const { bookingId, anchor, row } = await refusedNinety();
          expect(await press[button](row)).toEqual(MARKED);
          const queued = await queueInvoice({ bookingId, anchor, cents: 12_000 });
          expect(queued).toMatchObject({ outcome: "officer-marked", queueOperationId: null, message: expect.stringMatching(/an officer marked .*Look in Xero first/i) });
          const { recordShortEditReviewChargeInvoice } = await import("@/lib/edit-financial-review-charge-request");
          const taskId = `${anchor}-card-share`;

          await recordShortEditReviewChargeInvoice({ outcome: queued.outcome, invoiceIsTheAsk: false, bookingId, bookingModificationId: anchor, reviewTaskId: taskId, shareCents: 3_000, memberId: names.memberId, totalCents: 12_000, format: CLUB_FORMAT_TEST });

          expect(await billedAfter(anchor, { taskId })).toEqual([]);
          await expectLeftToAnOfficer(bookingId);
        });
      });
    });

    it("a change's key is free while Xero is being called", async () => {
      const { anchor, row } = await refusedNinety();
      const { lockSupplementaryInvoiceAnchor } = await import("@/lib/xero-supplementary-invoice-enqueue");
      const taken = vi.fn(() =>
        prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SET LOCAL lock_timeout = '1s'`;
          await lockSupplementaryInvoiceAnchor(tx, anchor);
        }),
      );
      atLookup = taken;
      atXero = taken;
      expect(await retry(row)).toMatchObject({ succeeded: 1 });
      expect(taken).toHaveBeenCalledTimes(2);
      expect(invoicesCents()).toEqual([9_000]);
    });
  },
);
