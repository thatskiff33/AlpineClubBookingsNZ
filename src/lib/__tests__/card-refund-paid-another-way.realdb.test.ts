/**
 * Real-PostgreSQL proof of the "Paid another way" close (#3372, owner 7 Oct
 * 2026: "Count + add close action").
 *
 * `closeCardRefundPaidAnotherWay` takes `lock(1)`, re-reads the operation, and
 * claims it with a status-guarded `updateMany` before it records any money. A
 * double click is two closes of one dead card refund at once: the global key
 * queues the second behind the first, and the second must then read the
 * operation closed and write NOTHING - no second allocation on the payment, no
 * second audit row. A mock can only imitate that queueing; this runs it.
 *
 * Ordinary Vitest runs skip the whole file. It reuses the guarded, disposable
 * loopback PostgreSQL `concurrency-lock-races.realdb.test.ts` provisions
 * (#1881), which imports this file so CI reaches it; it owns and cleans its own
 * `race-3372-paw-` fixtures.
 *
 * #3924 round 4 (C1): the close takes the Payment row BEFORE it reads the
 * payment. The `charge.refunded` sync records a refund under that row lock and
 * no advisory key; a refund it records while the close waits for the row must
 * be read by the close, which then refuses an amount the refund already
 * covered - never pays the member a second time.
 *
 * #3924 round 6 (owner, 8 Oct 2026: "Record receipt, then credit"): a late
 * capture's refund takes its approval task's row BEFORE it reads whether Xero
 * has the capture's receipt. The receipt's worker writes that receipt's link
 * under the same row; a close that waited behind it must read the receipt
 * recorded and queue its own note - never a second receipt and no note. And
 * with no receipt, the close queues the receipt and no note, and nothing may
 * size a note until the receipt's link and the note are written together.
 *
 * #3924 round 8: both proofs drive the REAL receipt worker
 * (`createXeroKeptLateCaptureInvoice`) through its provider seam, so a dropped
 * task-row lock in the worker fails them. The gap's close share
 * (`readRefundCreditNoteGap`) is read over real coverage - a PARTIAL bank note,
 * a second row its own note covers - and a close's note is sized by its record
 * over real eligible cash, never the payment-wide gap.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { releaseBookingJournalForTeardown } from "./support/booking-financial-history-teardown";
import { releaseOnDisconnect } from "./support/release-on-disconnect";
import { currentXeroClaim } from "@/lib/__tests__/helpers/xero-claim";
import { CARD_REFUND_REVERSAL_INVOICE_ROLE } from "@/lib/xero-card-refund-reversal-outbox";

/** A plain test label for the skipped outbox row (not a credential). */
const SKIPPED_ROW_LABEL = ["race", "3372", "paw", "skipped"].join("-");

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const MEMBER_ID = "race-3372-paw-member";
const OFFICER_ID = "race-3372-paw-officer";
const LODGE_ID = "race-3372-paw-lodge";
const BOOKING_ID = "race-3372-paw-booking";
const PAYMENT_ID = "race-3372-paw-payment";
const TRANSACTION_ID = "race-3372-paw-txn";
const OPERATION_ID = "race-3372-paw-op";
const APPROVAL_TASK_ID = "race-3372-paw-approval";
const LATE_INTENT = "pi_race_3372_paw";
const NIGHT = new Date("2026-08-01T00:00:00.000Z");
const CHECK_OUT = new Date("2026-08-02T00:00:00.000Z");

const PAID_CENTS = 20_000;
// Small beside the payment, so a second allocation would still fit its headroom:
// only the claim can stop it.
const REFUND_CENTS = 5_000;

/** Standalone fail-closed copy: importing this file must not register another suite. */
function assertSafeRaceDbUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("Paid-another-way race proofs need a valid CONCURRENCY_RACE_DATABASE_URL.");
  }
  const port = Number.parseInt(parsed.port, 10);
  if (!Number.isFinite(port) || port === 5432 || port < 55442) {
    throw new Error(
      `Refusing to run paid-another-way race proofs against port ${parsed.port || "(none)"}: use a throwaway PostgreSQL on 55442+ (never 5432).`,
    );
  }
  const host = parsed.hostname.toLowerCase();
  if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) {
    throw new Error("Paid-another-way race proof DB must be loopback-only.");
  }
  const databaseName = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
  if (!databaseName.includes("concurrency_race_1881")) {
    throw new Error("Paid-another-way race proof DB name must contain 'concurrency_race_1881'.");
  }
}

let prisma: (typeof import("@/lib/prisma"))["prisma"];
let closeCardRefundPaidAnotherWay: (typeof import("@/lib/card-refund-paid-another-way"))["closeCardRefundPaidAnotherWay"];
let CardRefundPaidAnotherWayError: (typeof import("@/lib/card-refund-paid-another-way"))["CardRefundPaidAnotherWayError"];
let openCardRefundOwedCents: (typeof import("@/lib/open-card-refund-owed"))["openCardRefundOwedCents"];
let netCollectedCardRefundSelect: (typeof import("@/lib/additional-ledger-gap"))["netCollectedCardRefundSelect"];
let recordStripeRefundsAgainstTransaction: (typeof import("@/lib/payment-transactions"))["recordStripeRefundsAgainstTransaction"];
let realElapsedMs: (typeof import("@/lib/__tests__/helpers/clock"))["realElapsedMs"];
let resolveRefundNoteEligibleCash: (typeof import("@/lib/refund-note-eligible-cash"))["resolveRefundNoteEligibleCash"];
let readRefundCreditNoteGap: (typeof import("@/lib/xero-refund-credit-note-gap"))["readRefundCreditNoteGap"];
let failedLaterCardNoteCoverCents: (typeof import("@/lib/card-refund-paid-another-way-xero"))["failedLaterCardNoteCoverCents"];
let readRefundNoteCoverageAboveCashCents: (typeof import("@/lib/refund-note-coverage-above-cash"))["readRefundNoteCoverageAboveCashCents"];
let readFailedCardRefundRecountCentsByPayment: (typeof import("@/lib/xero-inbound/failed-card-refund-recount"))["readFailedCardRefundRecountCentsByPayment"];
let readPendingCardRefundReversalCents: (typeof import("@/lib/xero-card-refund-reversal-outbox"))["readPendingCardRefundReversalCents"];
let getRefundsMissingXeroCreditNotes: (typeof import("@/lib/xero-admin-health"))["getRefundsMissingXeroCreditNotes"];
let enqueueXeroRefundCreditNoteOperation: (typeof import("@/lib/xero-operation-outbox"))["enqueueXeroRefundCreditNoteOperation"];
let createXeroKeptLateCaptureInvoice: (typeof import("@/lib/xero-kept-late-capture-invoice"))["createXeroKeptLateCaptureInvoice"];
let resolveCardRefundPaidTwice: (typeof import("@/lib/card-refund-paid-twice"))["resolveCardRefundPaidTwice"];
let listCardRefundsPaidTwice: (typeof import("@/lib/card-refund-paid-twice"))["listCardRefundsPaidTwice"];
let lockHolderClient: import("@prisma/client").PrismaClient;
let observerClient: import("@prisma/client").PrismaClient;

const LOCK_POLL_TIMEOUT_MS = 5_000;

(RUN ? describe : describe.skip)(
  "a dead card refund closes as paid another way exactly once — real PostgreSQL (#3372)",
  { timeout: 20_000 },
  () => {
    async function deleteCloseRecords() {
      await prisma.auditLog.deleteMany({ where: { entityId: OPERATION_ID } });
      await prisma.auditLog.deleteMany({ where: { targetId: BOOKING_ID } });
      await prisma.xeroSyncOperation.deleteMany({ where: { localModel: "Payment", localId: PAYMENT_ID } });
      await prisma.xeroObjectLink.deleteMany({ where: { localModel: "Payment", localId: PAYMENT_ID } });
      await prisma.xeroSyncOperation.deleteMany({ where: { localModel: "ManualRefundTask", localId: APPROVAL_TASK_ID } });
      await prisma.xeroObjectLink.deleteMany({ where: { localModel: "ManualRefundTask", localId: APPROVAL_TASK_ID } });
      // #4383: the capture's own receipt row and its payment link.
      await prisma.xeroSyncOperation.deleteMany({ where: { localModel: "PaymentTransaction", localId: TRANSACTION_ID } });
      await prisma.xeroObjectLink.deleteMany({ where: { localModel: "PaymentTransaction", localId: TRANSACTION_ID } });
      // #4627: the doors post journal batches bridged to these lines; release them first.
      await releaseBookingJournalForTeardown(prisma, [BOOKING_ID]);
      await prisma.bookingLedgerLine.deleteMany({ where: { bookingId: BOOKING_ID } });
      await prisma.manualRefundTask.deleteMany({ where: { bookingId: BOOKING_ID } });
      await prisma.paymentRefund.deleteMany({ where: { paymentId: PAYMENT_ID } });
      await prisma.refundRequest.deleteMany({ where: { bookingId: BOOKING_ID } });
      // #4516: a still-owed rest's own row.
      await prisma.paymentRecoveryOperation.deleteMany({ where: { paymentId: PAYMENT_ID, idempotencyKey: { startsWith: "card_refund_still_owed_" } } });
      // #4383 delta review and re-review: the closed card refund rows those proofs add.
      await prisma.paymentRecoveryOperation.deleteMany({
        where: { paymentId: PAYMENT_ID, OR: [{ id: { startsWith: "race-4383-delta-" } }, { id: { startsWith: "race-4383-rereview-" } }] },
      });
    }

    async function deleteFixtures() {
      await deleteCloseRecords();
      await prisma.paymentRecoveryOperation.deleteMany({ where: { id: OPERATION_ID } });
      // #4627: the doors post journal batches bridged to these lines; release them first.
      await releaseBookingJournalForTeardown(prisma, [BOOKING_ID]);
      await prisma.bookingLedgerLine.deleteMany({ where: { bookingId: BOOKING_ID } });
      await prisma.paymentRefund.deleteMany({ where: { paymentId: PAYMENT_ID } });
      await prisma.paymentTransaction.deleteMany({ where: { paymentId: PAYMENT_ID } });
      await prisma.payment.deleteMany({ where: { id: PAYMENT_ID } });
      await prisma.booking.deleteMany({ where: { id: BOOKING_ID } });
      await prisma.lodge.deleteMany({ where: { id: LODGE_ID } });
      await prisma.member.deleteMany({ where: { id: { in: [MEMBER_ID, OFFICER_ID] } } });
    }

    async function owedNow(): Promise<number> {
      const payment = await prisma.payment.findUniqueOrThrow({
        where: { id: PAYMENT_ID },
        select: { status: true, amountCents: true, refundedAmountCents: true, ...netCollectedCardRefundSelect },
      });
      return openCardRefundOwedCents(payment);
    }

    beforeAll(async () => {
      assertSafeRaceDbUrl(RACE_DB_URL);
      process.env.DATABASE_URL = RACE_DB_URL;
      ({ prisma } = await import("@/lib/prisma"));
      ({ closeCardRefundPaidAnotherWay, CardRefundPaidAnotherWayError } = await import(
        "@/lib/card-refund-paid-another-way"
      ));
      ({ openCardRefundOwedCents } = await import("@/lib/open-card-refund-owed"));
      ({ netCollectedCardRefundSelect } = await import("@/lib/additional-ledger-gap"));
      ({ recordStripeRefundsAgainstTransaction } = await import("@/lib/payment-transactions"));
      ({ realElapsedMs } = await import("@/lib/__tests__/helpers/clock"));
      ({ resolveRefundNoteEligibleCash } = await import("@/lib/refund-note-eligible-cash"));
      ({ getRefundsMissingXeroCreditNotes } = await import("@/lib/xero-admin-health"));
      ({ readRefundCreditNoteGap } = await import("@/lib/xero-refund-credit-note-gap"));
      ({ enqueueXeroRefundCreditNoteOperation } = await import("@/lib/xero-operation-outbox"));
      ({ createXeroKeptLateCaptureInvoice } = await import("@/lib/xero-kept-late-capture-invoice"));
      ({ resolveCardRefundPaidTwice, listCardRefundsPaidTwice } = await import("@/lib/card-refund-paid-twice"));
      ({ failedLaterCardNoteCoverCents } = await import("@/lib/card-refund-paid-another-way-xero"));
      ({ readPendingCardRefundReversalCents } = await import("@/lib/xero-card-refund-reversal-outbox"));
      ({ readRefundNoteCoverageAboveCashCents } = await import("@/lib/refund-note-coverage-above-cash"));
      ({ readFailedCardRefundRecountCentsByPayment } = await import("@/lib/xero-inbound/failed-card-refund-recount"));
      const [{ PrismaClient: SeparatePrismaClient }, { createPrismaPgAdapter }] = await Promise.all([
        import("@prisma/client"),
        import("@/lib/prisma-adapter"),
      ]);
      const separate = (applicationName: string) => {
        const url = new URL(RACE_DB_URL);
        url.searchParams.set("connection_limit", "1");
        url.searchParams.set("application_name", applicationName);
        return releaseOnDisconnect(new SeparatePrismaClient<import("@prisma/client").Prisma.PrismaClientOptions>({ adapter: createPrismaPgAdapter(url.toString()) }));
      };
      lockHolderClient = separate("race-3372-paw-webhook");
      observerClient = separate("race-3372-paw-observer");
      await Promise.all([lockHolderClient.$connect(), observerClient.$connect()]);

      await deleteFixtures();
      for (const id of [MEMBER_ID, OFFICER_ID]) {
        await prisma.member.create({
          data: {
            id,
            email: `${id}@example.invalid`,
            passwordHash: "not-a-real-password",
            firstName: "Refund",
            lastName: "Proof",
            ageTier: "ADULT",
          },
        });
      }
      await prisma.lodge.create({ data: { id: LODGE_ID, name: "Race 3372 PAW Lodge", slug: "race-3372-paw" } });
      await prisma.booking.create({
        data: {
          id: BOOKING_ID,
          memberId: MEMBER_ID,
          lodgeId: LODGE_ID,
          checkIn: NIGHT,
          checkOut: CHECK_OUT,
          status: "CANCELLED",
          totalPriceCents: PAID_CENTS,
          finalPriceCents: PAID_CENTS,
        },
      });
    });

    beforeEach(async () => {
      await deleteCloseRecords();
      await prisma.paymentRecoveryOperation.deleteMany({ where: { id: OPERATION_ID } });
      await prisma.paymentTransaction.deleteMany({ where: { paymentId: PAYMENT_ID } });
      await prisma.payment.deleteMany({ where: { id: PAYMENT_ID } });
      // An invoiced payment (#3924 round 5, F4: a note needs an invoice to
      // credit). The close queues its own note (an outbox row, cleaned up
      // above); Xero is not connected, so nothing runs it.
      await prisma.payment.create({
        data: {
          id: PAYMENT_ID,
          bookingId: BOOKING_ID,
          amountCents: PAID_CENTS,
          source: "STRIPE",
          status: "SUCCEEDED",
          xeroInvoiceId: "inv_race_3372_paw",
        },
      });
      await prisma.paymentTransaction.create({
        data: {
          id: TRANSACTION_ID,
          paymentId: PAYMENT_ID,
          kind: "PRIMARY",
          source: "STRIPE",
          stripePaymentIntentId: "pi_race_3372_paw",
          amountCents: PAID_CENTS,
          status: "SUCCEEDED",
        },
      });
      // The cancellation's card refund, its five attempts spent.
      await prisma.paymentRecoveryOperation.create({
        data: {
          id: OPERATION_ID,
          type: "REFUND_BOOKING_MODIFICATION",
          status: "FAILED",
          bookingId: BOOKING_ID,
          paymentId: PAYMENT_ID,
          paymentIntentId: "pi_race_3372_paw",
          amountCents: REFUND_CENTS,
          allocationPlan: [{ paymentTransactionId: TRANSACTION_ID, amountCents: REFUND_CENTS }],
          idempotencyKey: `booking_cancel_refund_recovery_${BOOKING_ID}`,
          attempts: 5,
          nextRetryAt: null,
        },
      });
      expect(await owedNow()).toBe(REFUND_CENTS);
    });

    afterAll(async () => {
      await Promise.all(
        [lockHolderClient, observerClient].map((client) => (client ? client.$disconnect().catch(() => {}) : Promise.resolve())),
      );
      if (!prisma) return;
      await deleteFixtures();
    });

    /** The backends `blockerPid` holds up right now. */
    async function pidsBlockedBy(blockerPid: number): Promise<number[]> {
      const rows = await observerClient.$queryRaw<Array<{ pid: number }>>`
        SELECT pid FROM pg_stat_activity
        WHERE datname = current_database() AND ${blockerPid}::int = ANY(pg_blocking_pids(pid))
      `;
      return rows.map((row) => row.pid);
    }

    async function waitForBlockedBy(blockerPid: number) {
      const startedAt = process.hrtime.bigint();
      while (realElapsedMs(startedAt) < LOCK_POLL_TIMEOUT_MS) {
        const rows = await observerClient.$queryRaw<Array<{ count: number }>>`
          SELECT COUNT(*)::int AS "count" FROM pg_stat_activity
          WHERE datname = current_database() AND ${blockerPid}::int = ANY(pg_blocking_pids(pid))
        `;
        if ((rows[0]?.count ?? 0) >= 1) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`Timed out waiting for the close to queue behind the payment row held by pid ${blockerPid}.`);
    }

    const close = () =>
      closeCardRefundPaidAnotherWay({
        operationId: OPERATION_ID,
        amountCents: REFUND_CENTS,
        paidBack: "full",
        expectedOwedCents: REFUND_CENTS,
        note: "Bank transfer, ref RACE",
        actingMemberId: OFFICER_ID,
      });

    it("a double click closes once: one allocation, one audit row, the other refused", async () => {
      const settled = await Promise.allSettled([close(), close()]);

      const fulfilled = settled.filter((outcome) => outcome.status === "fulfilled");
      const rejected = settled.filter((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0]?.reason).toBeInstanceOf(CardRefundPaidAnotherWayError);
      expect((rejected[0]?.reason as { status: number }).status).toBe(409);

      const payment = await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID } });
      expect(payment.refundedAmountCents).toBe(REFUND_CENTS);
      const operation = await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: OPERATION_ID } });
      expect(operation.status).toBe("SUCCEEDED");
      expect(operation.nextRetryAt).toBeNull();
      expect(await prisma.auditLog.count({ where: { entityId: OPERATION_ID } })).toBe(1);
      // It has left "Refunds owed": nothing is owed by card any more.
      expect(await owedNow()).toBe(0);
      // M2: one record, born COMPLETED, and one bank-refund line on it.
      const records = await prisma.manualRefundTask.findMany({ where: { bookingId: BOOKING_ID } });
      expect(records).toEqual([
        expect.objectContaining({
          status: "COMPLETED",
          kind: "CANCELLED_BOOKING_HAND_BACK",
          occurrenceKey: `card-refund-paid-another-way:${OPERATION_ID}`,
          amountCents: REFUND_CENTS,
          paymentId: PAYMENT_ID,
        }),
      ]);
      const lines = await prisma.bookingLedgerLine.findMany({ where: { bookingId: BOOKING_ID, kind: "BANK_REFUND" } });
      expect(lines).toEqual([
        expect.objectContaining({ anchorKind: "REVIEW_TASK", anchorId: records[0]!.id, amountCents: -REFUND_CENTS }),
      ]);
      // M3: the cancellation's note, keyed on the record, for exactly the amount.
      const notes = await prisma.xeroSyncOperation.findMany({ where: { localModel: "Payment", localId: PAYMENT_ID } });
      expect(notes).toHaveLength(1);
      expect(notes[0]!.correlationKey).toContain(records[0]!.id);
      expect(notes[0]!.requestPayload).toMatchObject({ refundAmountCents: REFUND_CENTS, refundMethod: "internet-banking" });
    });

    it("#4120: an appeal's dead card refund closed in part reads its unpaid rest through the appeal's outcome", async () => {
      // The same dead row, as an approved refund appeal's own card refund.
      const request = await prisma.refundRequest.create({
        data: { bookingId: BOOKING_ID, memberId: MEMBER_ID, reason: "race 3372 paw appeal", requestedAmountCents: REFUND_CENTS, status: "APPROVED", approvedAmountCents: REFUND_CENTS, reviewedBy: OFFICER_ID, reviewedAt: new Date("2026-06-20T00:00:00.000Z") },
        select: { id: true },
      });
      const { buildRefundRequestRefundRecoveryIdempotencyKey } = await import("@/lib/payment-recovery-keys");
      await prisma.paymentRecoveryOperation.update({ where: { id: OPERATION_ID }, data: { idempotencyKey: buildRefundRequestRefundRecoveryIdempotencyKey(request.id) } });
      const { readApprovedAppealOutcomes } = await import("@/lib/refund-appeal-outcome");
      const { approvedAppealRefundedCents } = await import("@/lib/refund-request-card-refund-copy");
      const read = async () =>
        (await readApprovedAppealOutcomes(prisma, [{ id: request.id, status: "APPROVED", booking: { payment: { id: PAYMENT_ID } } }])).get(request.id);
      expect(await read()).toMatchObject({ cardRefundState: "dead", cardRefundOwedCents: REFUND_CENTS });

      const paidCents = 2_000;
      await closeCardRefundPaidAnotherWay({
        operationId: OPERATION_ID,
        amountCents: paidCents,
        paidBack: "partial",
        rest: "club-keeps", // #4516: the old rule, now the treasurer's explicit choice
        expectedOwedCents: REFUND_CENTS,
        note: "Bank transfer, part, ref RACE",
        actingMemberId: OFFICER_ID,
      });
      const outcome = await read();
      expect(outcome).toMatchObject({ cardRefundState: "made", cardRefundOwedCents: 0, cardRefundClosedUnpaidCents: REFUND_CENTS - paidCents });
      expect(approvedAppealRefundedCents(REFUND_CENTS, outcome ?? {})).toBe(paidCents);
    });

    it("#4516 (owner, 2 Nov 2026): a part close whose rest is still owed keeps the rest in Refunds owed and on the dead list, and a later close pays it", async () => {
      const { listDeadCardRefunds } = await import("@/lib/card-refund-paid-another-way");
      const { buildCardRefundStillOwedRecoveryKey } = await import("@/lib/payment-recovery-keys");
      const paidCents = 2_000;
      const first = await closeCardRefundPaidAnotherWay({ operationId: OPERATION_ID, amountCents: paidCents, paidBack: "partial", rest: "still-owed",
        expectedOwedCents: REFUND_CENTS, note: "Bank transfer, part, ref RACE", actingMemberId: OFFICER_ID });
      expect(first).toMatchObject({ rest: "still-owed", stillOwedOperationId: expect.any(String) });
      const record = await prisma.manualRefundTask.findFirstOrThrow({ where: { bookingId: BOOKING_ID, occurrenceKey: `card-refund-paid-another-way:${OPERATION_ID}` } });
      // The record closes exactly what it paid: nothing reads as written off.
      expect(record).toMatchObject({ amountCents: paidCents, raisedAmountCents: paidCents });
      const rest = await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { idempotencyKey: buildCardRefundStillOwedRecoveryKey(record.id) } });
      expect(rest).toMatchObject({ id: first.stillOwedOperationId, status: "PENDING", attempts: 5, nextRetryAt: null, amountCents: REFUND_CENTS - paidCents });
      // Refunds owed keeps the rest; the dead list offers it for a close.
      expect(await owedNow()).toBe(REFUND_CENTS - paidCents);
      expect((await listDeadCardRefunds()).find((row) => row.operationId === rest.id)).toMatchObject({ owedCents: REFUND_CENTS - paidCents, wholeAmountOnly: false });
      await closeCardRefundPaidAnotherWay({ operationId: rest.id, amountCents: REFUND_CENTS - paidCents, paidBack: "full",
        expectedOwedCents: REFUND_CENTS - paidCents, note: "Bank transfer, the rest, ref RACE", actingMemberId: OFFICER_ID });
      expect(await owedNow()).toBe(0);
      expect((await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID } })).refundedAmountCents).toBe(REFUND_CENTS);
    });

    it("#4312 F2: a re-send's mark committed between the close's owed read and its claim fails the claim - a 409, nothing recorded", async () => {
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let holderPid = 0;
      let wrote!: () => void;
      const markWritten = new Promise<void>((resolve) => {
        wrote = resolve;
      });
      // The mark (`pairResendRecordedFirst`, `markResentSlices`): one write of the row's plan, no lock. Held open, so
      // the close reads the plan before it, and its claim queues behind the row and re-checks after it commits.
      const mark = lockHolderClient.$transaction(
        async (tx) => {
          const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
          holderPid = pid;
          await tx.paymentRecoveryOperation.update({
            where: { id: OPERATION_ID },
            data: { allocationPlan: [{ paymentTransactionId: TRANSACTION_ID, amountCents: REFUND_CENTS, madeRefundId: "re_race_4312_resend" }] },
          });
          wrote();
          await released;
        },
        { timeout: 15_000 },
      );
      await markWritten;

      // Settled into a value at once: released, the close can refuse before `await mark` returns, and a rejection
      // with no handler yet is reported unhandled.
      const closing = close().then(
        () => null,
        (error: unknown) => error,
      );
      await waitForBlockedBy(holderPid);
      release();
      await mark;
      const refused = await closing;
      expect(refused).toBeInstanceOf(CardRefundPaidAnotherWayError);
      expect(refused).toMatchObject({ status: 409, message: expect.stringContaining("changed while you were closing it") });

      const operation = await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: OPERATION_ID } });
      expect(operation.status).toBe("FAILED");
      expect(operation.allocationPlan).toEqual([{ paymentTransactionId: TRANSACTION_ID, amountCents: REFUND_CENTS, madeRefundId: "re_race_4312_resend" }]);
      expect((await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID } })).refundedAmountCents).toBe(0);
      expect(await prisma.manualRefundTask.count({ where: { bookingId: BOOKING_ID } })).toBe(0);
      expect(await prisma.auditLog.count({ where: { entityId: OPERATION_ID } })).toBe(0);
    });

    it("C1: a card refund recorded while the close waits for the payment row is read by the close, which refuses - the member is not paid twice", async () => {
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let holderPid = 0;
      let recorded!: () => void;
      const recordedInHolder = new Promise<void>((resolve) => {
        recorded = resolve;
      });
      // The charge.refunded sync: no advisory key, the Payment row first. Stripe
      // did send the refund after all, for exactly the slice.
      const webhook = lockHolderClient.$transaction(
        async (tx) => {
          const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
          holderPid = pid;
          await recordStripeRefundsAgainstTransaction({
            paymentId: PAYMENT_ID,
            paymentTransactionId: TRANSACTION_ID,
            refunds: [
              {
                id: "re_race_3372_paw",
                amount: REFUND_CENTS,
                currency: "nzd",
                status: "succeeded",
                reason: null,
                created: Math.floor(Date.UTC(2030, 0, 1) / 1000),
                charge: "ch_race_3372_paw",
                payment_intent: "pi_race_3372_paw",
              },
            ] as never,
            fallbackPaymentIntentId: "pi_race_3372_paw",
            store: tx as never,
          });
          recorded();
          await released;
        },
        { timeout: 15_000 },
      );
      await recordedInHolder;

      const closing = close();
      // Handled at once: released, the close can refuse before `await webhook` returns. Asserted below.
      closing.catch(() => undefined);
      await waitForBlockedBy(holderPid);
      release();
      await webhook;

      await expect(closing).rejects.toMatchObject({ status: 409 });
      const payment = await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID } });
      // Only Stripe's refund: no second, by-hand allocation on top.
      expect(payment.refundedAmountCents).toBe(REFUND_CENTS);
      const operation = await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: OPERATION_ID } });
      expect(operation.status).toBe("FAILED");
      expect(await prisma.manualRefundTask.count({ where: { bookingId: BOOKING_ID } })).toBe(0);
      expect(await prisma.auditLog.count({ where: { entityId: OPERATION_ID } })).toBe(0);
      // And it owes nothing more: the refund Stripe made filled its slice.
      expect(await owedNow()).toBe(0);
    });

    it("#4369: a card note covering the close queues a Stripe reversal and a bank note for the whole amount", async () => {
      await prisma.paymentRecoveryOperation.update({
        where: { id: OPERATION_ID },
        data: {
          allocationPlan: [{ paymentTransactionId: TRANSACTION_ID, amountCents: REFUND_CENTS, failedRefundIds: ["re_race_4369"] }],
        },
      });
      await prisma.xeroObjectLink.create({
        data: {
          localModel: "Payment",
          localId: PAYMENT_ID,
          xeroObjectType: "CREDIT_NOTE",
          xeroObjectId: "cn_race_4369_card",
          role: "REFUND_CREDIT_NOTE",
          active: true,
          metadata: { amountCents: REFUND_CENTS },
        },
      });

      const result = await close();
      expect(result.xeroQueued).toBe("stripe-reversal-and-bank-note");
      const record = await prisma.manualRefundTask.findFirstOrThrow({ where: { bookingId: BOOKING_ID } });
      expect(record.reviewContext).toBeNull();
      const rows = await prisma.xeroSyncOperation.findMany({ where: { localModel: "Payment", localId: PAYMENT_ID } });
      const reversal = rows.find((row) => row.queueType === "CARD_REFUND_REVERSAL_INVOICE");
      const note = rows.find((row) => row.queueType === "REFUND_CREDIT_NOTE");
      expect(reversal?.idempotencyKey).toBe(`payment:${PAYMENT_ID}:card-refund-reversal:${record.id}`);
      expect(reversal?.requestPayload).toMatchObject({
        amountCents: REFUND_CENTS,
        closedOn: "2026-07-01",
        closeTaskId: record.id,
      });
      expect(note?.requestPayload).toMatchObject({
        refundAmountCents: REFUND_CENTS,
        refundMethod: "internet-banking",
        paidAnotherWayTaskId: record.id,
      });

      await prisma.xeroObjectLink.create({
        data: {
          localModel: "Payment",
          localId: PAYMENT_ID,
          xeroObjectType: "INVOICE",
          xeroObjectId: "inv_race_4369_reversal",
          role: CARD_REFUND_REVERSAL_INVOICE_ROLE,
          active: true,
          metadata: { closeTaskId: record.id, amountCents: REFUND_CENTS, bookingId: BOOKING_ID },
        },
      });
      const payment = await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID } });
      const gap = await readRefundCreditNoteGap(payment);
      expect(gap.uncoveredCents).toBe(REFUND_CENTS);
      expect(gap.paidAnotherWayUncoveredCents).toBe(REFUND_CENTS);
      expect(gap.uncoveredCents - gap.paidAnotherWayUncoveredCents).toBe(0);
    });

    it("MUTATION (#5017 review M1): a later close's cover does not depend on which of the first close's documents reached Xero", async () => {
      await prisma.paymentRecoveryOperation.update({
        where: { id: OPERATION_ID },
        data: {
          allocationPlan: [{ paymentTransactionId: TRANSACTION_ID, amountCents: REFUND_CENTS, failedRefundIds: ["re_race_5017"] }],
        },
      });
      await prisma.xeroObjectLink.create({
        data: {
          localModel: "Payment",
          localId: PAYMENT_ID,
          xeroObjectType: "CREDIT_NOTE",
          xeroObjectId: "cn_race_5017_card",
          role: "REFUND_CREDIT_NOTE",
          active: true,
          metadata: { amountCents: REFUND_CENTS },
        },
      });
      expect((await close()).xeroQueued).toBe("stripe-reversal-and-bank-note");
      const record = await prisma.manualRefundTask.findFirstOrThrow({ where: { bookingId: BOOKING_ID } });
      const rows = await prisma.xeroSyncOperation.findMany({ where: { localModel: "Payment", localId: PAYMENT_ID } });
      const reversal = rows.find((row) => row.queueType === "CARD_REFUND_REVERSAL_INVOICE")!;
      const note = rows.find((row) => row.queueType === "REFUND_CREDIT_NOTE")!;

      // Another failed-later row on the same payment, its card note long since
      // answered: once the first close's documents all post, the card note is
      // reversed in full and nothing is left over for it.
      const another = { idempotencyKey: "card_refund_failed_later_re_race_5017_other", amountCents: REFUND_CENTS };
      const cover = () => failedLaterCardNoteCoverCents(prisma as never, another, PAYMENT_ID);

      // Both queued, neither in Xero.
      expect(await readPendingCardRefundReversalCents(prisma, PAYMENT_ID)).toBe(REFUND_CENTS);
      expect(await cover()).toBe(0);

      // The bank note reached Xero; the reversal FAILED. Before the fix this
      // read coverage 2x against 1x cash and reversed the card note twice.
      await prisma.xeroSyncOperation.update({ where: { id: reversal.id }, data: { status: "FAILED" } });
      await prisma.xeroSyncOperation.update({ where: { id: note.id }, data: { status: "SUCCEEDED", xeroObjectId: "cn_race_5017_bank" } });
      await prisma.xeroObjectLink.create({
        data: {
          localModel: "Payment",
          localId: PAYMENT_ID,
          xeroObjectType: "CREDIT_NOTE",
          xeroObjectId: "cn_race_5017_bank",
          role: "REFUND_CREDIT_NOTE",
          active: true,
          metadata: { amountCents: REFUND_CENTS },
        },
      });
      expect(await cover()).toBe(0);

      // The reverse: the reversal reached Xero and the bank note did not.
      await prisma.xeroObjectLink.updateMany({ where: { localId: PAYMENT_ID, xeroObjectId: "cn_race_5017_bank" }, data: { active: false } });
      await prisma.xeroSyncOperation.update({ where: { id: note.id }, data: { status: "FAILED", xeroObjectId: null } });
      await prisma.xeroSyncOperation.update({ where: { id: reversal.id }, data: { status: "SUCCEEDED" } });
      await prisma.xeroObjectLink.create({
        data: {
          localModel: "Payment",
          localId: PAYMENT_ID,
          xeroObjectType: "INVOICE",
          xeroObjectId: "inv_race_5017_reversal",
          role: CARD_REFUND_REVERSAL_INVOICE_ROLE,
          active: true,
          metadata: { closeTaskId: record.id, amountCents: REFUND_CENTS, bookingId: BOOKING_ID },
        },
      });
      expect(await readPendingCardRefundReversalCents(prisma, PAYMENT_ID)).toBe(0);
      expect(await cover()).toBe(0);

      // Cancelled, the reversal is no longer pending: the card note stands again.
      await prisma.xeroObjectLink.deleteMany({ where: { localId: PAYMENT_ID, xeroObjectId: "inv_race_5017_reversal" } });
      await prisma.xeroSyncOperation.update({ where: { id: reversal.id }, data: { status: "CANCELLED" } });
      expect(await readPendingCardRefundReversalCents(prisma, PAYMENT_ID)).toBe(0);
    });

    it("MUTATION (#5017 review): the reversal filter drops only the reversal, never a create with no queue type", async () => {
      const { NOT_CARD_REFUND_REVERSAL_INVOICE } = await import("@/lib/xero-card-refund-reversal-outbox");
      const { findResolvedBookingInvoiceCreate } = await import("@/lib/xero-resolved-in-xero-fences");
      const create = (key: string, queueType: string | null, createdAt: string, manuallyResolvedAt: Date | null) =>
        prisma.xeroSyncOperation.create({
          data: {
            direction: "OUTBOUND",
            entityType: "INVOICE",
            operationType: "CREATE",
            localModel: "Payment",
            localId: PAYMENT_ID,
            status: "SUCCEEDED",
            idempotencyKey: `race-5017-${key}`,
            queueType,
            createdAt: new Date(createdAt),
            manuallyResolvedAt,
          },
        });
      // An older booking-invoice create with no queue type, resolved by hand in
      // Xero; one with a queue type; and a later reversal on the same payment.
      await create("legacy", null, "2026-06-01T00:00:00.000Z", new Date("2026-06-02T00:00:00.000Z"));
      await create("booking", "BOOKING_INVOICE", "2026-05-01T00:00:00.000Z", null);
      await create("reversal", "CARD_REFUND_REVERSAL_INVOICE", "2026-06-20T00:00:00.000Z", null);

      const kept = await prisma.xeroSyncOperation.findMany({
        where: { localModel: "Payment", localId: PAYMENT_ID, ...NOT_CARD_REFUND_REVERSAL_INVOICE },
        select: { idempotencyKey: true },
      });
      expect(kept.map((row) => row.idempotencyKey).sort()).toEqual(["race-5017-booking", "race-5017-legacy"]);
      // The latest booking-invoice create is the hand-resolved one, not the reversal after it.
      expect(await findResolvedBookingInvoiceCreate(PAYMENT_ID, prisma)).not.toBeNull();
    });

    it("a refund still being retried is refused and nothing is written", async () => {
      await prisma.paymentRecoveryOperation.update({ where: { id: OPERATION_ID }, data: { attempts: 4 } });

      await expect(close()).rejects.toMatchObject({ status: 409 });

      const payment = await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID } });
      expect(payment.refundedAmountCents).toBe(0);
      const operation = await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: OPERATION_ID } });
      expect(operation.status).toBe("FAILED");
      expect(await prisma.auditLog.count({ where: { entityId: OPERATION_ID } })).toBe(0);
    });

    // Rounds 7 and 8 (money M1): the self-heal's card ask is the gap less the
    // close's share its own notes do not cover - by the gap's own coverage,
    // read here over the real JSON payloads and links.
    describe("M1: the gap's close share agrees with coverage", () => {
      const CARD_CENTS = 3_000;
      const gapNow = async () => {
        const payment = await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID } });
        const gap = await readRefundCreditNoteGap(payment);
        return { ...gap, cardAskCents: gap.uncoveredCents - gap.paidAnotherWayUncoveredCents };
      };
      const closeNote = async () =>
        (await prisma.xeroSyncOperation.findMany({ where: { localModel: "Payment", localId: PAYMENT_ID } }))[0]!;
      const linkNote = (xeroObjectId: string, amountCents: number) =>
        prisma.xeroObjectLink.create({
          data: {
            localModel: "Payment",
            localId: PAYMENT_ID,
            xeroObjectType: "CREDIT_NOTE",
            xeroObjectId,
            role: "REFUND_CREDIT_NOTE",
            active: true,
            metadata: { amountCents, watermarkCents: amountCents, perDelta: true },
          },
        });

      beforeEach(async () => {
        await close();
        // A genuine card refund on the same payment, with no note yet.
        await prisma.paymentRefund.create({
          data: {
            paymentId: PAYMENT_ID,
            paymentTransactionId: TRANSACTION_ID,
            stripeRefundId: "re_race_3372_paw_card",
            stripePaymentIntentId: "pi_race_3372_paw",
            amountCents: CARD_CENTS,
            currency: "nzd",
            status: "succeeded",
            stripeCreatedAt: new Date("2026-06-01T00:00:00.000Z"),
          },
        });
        await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { refundedAmountCents: REFUND_CENTS + CARD_CENTS } });
      });

      it("queued, then FAILED: the close's whole amount is its own, and the card ask is the card refund", async () => {
        expect(await gapNow()).toMatchObject({ paidAnotherWayUncoveredCents: REFUND_CENTS, cardAskCents: CARD_CENTS });
        await prisma.xeroSyncOperation.update({ where: { id: (await closeNote()).id }, data: { status: "FAILED" } });
        expect(await gapNow()).toMatchObject({ paidAnotherWayUncoveredCents: REFUND_CENTS, cardAskCents: CARD_CENTS });
      });

      it("MUTATION: PARTIAL - its note raised and linked, its refund payment failed - covers the close once, so the card refund is asked for in full", async () => {
        await prisma.xeroSyncOperation.update({
          where: { id: (await closeNote()).id },
          data: { status: "PARTIAL", xeroObjectId: "cn_race_3372_paw_bank" },
        });
        await linkNote("cn_race_3372_paw_bank", REFUND_CENTS);
        expect(await gapNow()).toMatchObject({
          uncoveredCents: CARD_CENTS,
          paidAnotherWayUncoveredCents: 0,
          cardAskCents: CARD_CENTS,
        });
      });

      it("MUTATION: a second row for the close, skipped because its own note covers it, takes nothing off the card ask", async () => {
        const first = await closeNote();
        await prisma.xeroSyncOperation.update({
          where: { id: first.id },
          data: { status: "SUCCEEDED", xeroObjectId: "cn_race_3372_paw_bank" },
        });
        await linkNote("cn_race_3372_paw_bank", REFUND_CENTS);
        await prisma.xeroSyncOperation.create({
          data: {
            direction: "OUTBOUND",
            entityType: "CREDIT_NOTE",
            operationType: "CREATE",
            localModel: "Payment",
            localId: PAYMENT_ID,
            status: "SUCCEEDED",
            queueType: "REFUND_CREDIT_NOTE",
            idempotencyKey: SKIPPED_ROW_LABEL,
            correlationKey: SKIPPED_ROW_LABEL,
            requestPayload: first.requestPayload as object,
            responsePayload: { skippedNothingUncovered: true },
          },
        });
        expect(await gapNow()).toMatchObject({ paidAnotherWayUncoveredCents: 0, cardAskCents: CARD_CENTS });
      });

      // #4104 delta review (A-F1): a close a failed refund's card note, still in
      // Xero, partly answers keeps that cover on its record. Its own note is for
      // the rest, so the close is fully covered, and the self-heal (by the
      // missing-notes snapshot) and the repair tool (by the gap) ask a later
      // card refund's note in full - never short by the card note's share.
      it("MUTATION (A-F1): after a close its card note partly answers, the self-heal and the repair tool ask a later card refund in full", async () => {
        const COVER_CENTS = 2_000;
        const record = await prisma.manualRefundTask.findFirstOrThrow({
          where: { bookingId: BOOKING_ID, occurrenceKey: { startsWith: "card-refund-paid-another-way:" } },
        });
        await prisma.manualRefundTask.update({
          where: { id: record.id },
          data: { reviewContext: { paidAnotherWayCardNoteCover: COVER_CENTS } },
        });
        await prisma.xeroSyncOperation.update({
          where: { id: (await closeNote()).id },
          data: { status: "SUCCEEDED", xeroObjectId: "cn_race_3372_paw_bank" },
        });
        await linkNote("cn_race_3372_paw_bank", REFUND_CENTS - COVER_CENTS);
        await linkNote("cn_race_3372_paw_failed_card", COVER_CENTS);

        // The repair tool's ask (`xero-booking-repair-load.ts`).
        expect(await gapNow()).toMatchObject({ uncoveredCents: CARD_CENTS, paidAnotherWayUncoveredCents: 0, cardAskCents: CARD_CENTS });
        // The self-heal's (`cron-credit-reconciliation.ts`), and what it queues.
        const missing = (await getRefundsMissingXeroCreditNotes({ now: new Date("2100-01-01T00:00:00.000Z") })).payments.find(
          (payment) => payment.paymentId === PAYMENT_ID,
        );
        expect(missing).toBeDefined();
        const cardAskCents = missing!.uncoveredCents - missing!.paidAnotherWayUncoveredCents;
        expect(cardAskCents).toBe(CARD_CENTS);
        await expect(enqueueXeroRefundCreditNoteOperation(PAYMENT_ID, cardAskCents)).resolves.toMatchObject({
          queueOperationId: expect.any(String),
        });
        const cardNote = (await prisma.xeroSyncOperation.findMany({ where: { localModel: "Payment", localId: PAYMENT_ID } })).find(
          (operation) => (operation.requestPayload as { paidAnotherWayTaskId?: string } | null)?.paidAnotherWayTaskId === undefined,
        );
        expect(cardNote?.requestPayload).toMatchObject({ refundAmountCents: CARD_CENTS });
      });

      // Round 8 (M3): sized by its record, over real eligible cash - never by a
      // payment-wide gap other notes have emptied.
      it("MUTATION: a close's note is the record's amount though earlier notes cover more than the payment's eligible cash", async () => {
        const first = await closeNote();
        await prisma.xeroSyncOperation.delete({ where: { id: first.id } });
        await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { source: "INTERNET_BANKING" } });
        await linkNote("cn_race_3372_paw_hand_back", 50_000);
        const record = await prisma.manualRefundTask.findFirstOrThrow({
          where: { bookingId: BOOKING_ID, occurrenceKey: { startsWith: "card-refund-paid-another-way:" } },
        });
        await expect(
          enqueueXeroRefundCreditNoteOperation(PAYMENT_ID, REFUND_CENTS, {
            refundMethod: "internet-banking",
            paidAnotherWayTaskId: record.id,
          }),
        ).resolves.toMatchObject({ queueOperationId: expect.any(String) });
        expect((await closeNote()).requestPayload).toMatchObject({
          refundAmountCents: REFUND_CENTS,
          paidAnotherWayTaskId: record.id,
        });
      });
    });

    it("C7: a close against an owed figure that moved is refused, and nothing is written", async () => {
      await expect(
        closeCardRefundPaidAnotherWay({
          operationId: OPERATION_ID,
          amountCents: REFUND_CENTS,
          paidBack: "full",
          expectedOwedCents: REFUND_CENTS + 1,
          note: "Bank transfer, ref RACE",
          actingMemberId: OFFICER_ID,
        }),
      ).rejects.toMatchObject({ status: 409 });
      const operation = await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: OPERATION_ID } });
      expect(operation.status).toBe("FAILED");
      expect(await prisma.manualRefundTask.count({ where: { bookingId: BOOKING_ID } })).toBe(0);
    });

    // #3372 (owner, 9 Oct 2026: "Add a 'Resolved' button").
    it("Resolved: a double click on a paid-twice row writes one resolution and one audit row, and the row leaves the list", async () => {
      await prisma.paymentRecoveryOperation.update({
        where: { id: OPERATION_ID },
        data: { createdAt: new Date("2026-06-01T00:00:00.000Z") },
      });
      await close();
      const closed = await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: OPERATION_ID } });
      // Stripe made the refund a second before the close; the sync recorded it after.
      await prisma.paymentRefund.create({
        data: {
          paymentId: PAYMENT_ID,
          paymentTransactionId: TRANSACTION_ID,
          stripeRefundId: "re_race_3372_paw_twice",
          stripePaymentIntentId: "pi_race_3372_paw",
          amountCents: REFUND_CENTS,
          currency: "nzd",
          status: "succeeded",
          stripeCreatedAt: new Date(closed.succeededAt!.getTime() - 1_000),
          createdAt: new Date(closed.succeededAt!.getTime() + 1_000),
        },
      });
      expect(await listCardRefundsPaidTwice()).toEqual([
        expect.objectContaining({ operationId: OPERATION_ID, refundedByCardCents: REFUND_CENTS }),
      ]);

      // Round 8 (concurrency): against a card figure the treasurer never saw, refused.
      await expect(
        resolveCardRefundPaidTwice({
          operationId: OPERATION_ID,
          note: "Member paid it back",
          expectedRefundedByCardCents: REFUND_CENTS - 1,
          actingMemberId: OFFICER_ID,
        }),
      ).rejects.toMatchObject({ status: 409 });

      const resolve = () =>
        resolveCardRefundPaidTwice({
          operationId: OPERATION_ID,
          note: "Member paid it back",
          expectedRefundedByCardCents: REFUND_CENTS,
          actingMemberId: OFFICER_ID,
        });
      const settled = await Promise.allSettled([resolve(), resolve()]);
      expect(settled.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
      const [refused] = settled.filter((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
      expect(refused?.reason).toMatchObject({ status: 409 });

      expect(
        await prisma.auditLog.count({ where: { action: "booking-payment.card-refund.paid-twice-resolved", targetId: BOOKING_ID } }),
      ).toBe(1);
      const record = await prisma.manualRefundTask.findFirstOrThrow({
        where: { bookingId: BOOKING_ID, occurrenceKey: { startsWith: "card-refund-paid-another-way:" } },
      });
      expect(record.reviewContext).toMatchObject({
        paidTwiceResolved: { note: "Member paid it back", resolvedByMemberId: OFFICER_ID, refundedByCardCents: REFUND_CENTS },
      });
      expect(await listCardRefundsPaidTwice()).toEqual([]);
      // It moved no money.
      const payment = await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID } });
      expect(payment.refundedAmountCents).toBe(REFUND_CENTS);
    });

    describe("round 6: a late card charge's refund - record the receipt, then credit it", () => {
      const KEPT_ROW = {
        direction: "OUTBOUND",
        entityType: "INVOICE",
        operationType: "CREATE",
        localModel: "ManualRefundTask",
        localId: APPROVAL_TASK_ID,
        queueType: "KEPT_LATE_CAPTURE_INVOICE",
      } as const;
      const RECEIPT_LINK = {
        localModel: "ManualRefundTask",
        localId: APPROVAL_TASK_ID,
        xeroObjectType: "INVOICE",
        xeroObjectId: "inv_race_3372_paw_receipt",
        role: "KEPT_LATE_CAPTURE_INVOICE",
        active: true,
      };

      beforeEach(async () => {
        // The cancelled booking's charge was a late capture the treasurer
        // approved refunding; its card refund row is the approval's.
        await prisma.paymentRecoveryOperation.update({
          where: { id: OPERATION_ID },
          data: { idempotencyKey: `late_capture_approval_refund_recovery_${LATE_INTENT}` },
        });
        await prisma.manualRefundTask.create({
          data: {
            id: APPROVAL_TASK_ID,
            bookingId: BOOKING_ID,
            paymentId: PAYMENT_ID,
            kind: "DELETED_BOOKING_LATE_CAPTURE",
            status: "COMPLETED",
            lateCaptureApprovalIntentId: LATE_INTENT,
            amountCents: PAID_CENTS,
            completedAt: NIGHT,
            completedByMemberId: OFFICER_ID,
            reason: "Late capture approved for refund (race proof)",
          },
        });
      });

      const noteRows = () =>
        prisma.xeroSyncOperation.findMany({
          where: { localModel: "Payment", localId: PAYMENT_ID, queueType: "REFUND_CREDIT_NOTE" },
        });

      /**
       * Round 8 (concurrency C10): Xero and Stripe behind the worker's provider
       * seam. `createInvoices` answers the receipt's invoice, after `paused`
       * resolves when a test holds it.
       */
      function providers(paused: Promise<void> = Promise.resolve(), invoicesCalled?: () => void) {
        return {
          getAuthenticatedXeroClient: async () => ({
            tenantId: "race-3372-paw-tenant",
            xero: {
              accountingApi: {
                createInvoices: async () => {
                  invoicesCalled?.();
                  await paused;
                  return { body: { invoices: [{ invoiceID: RECEIPT_LINK.xeroObjectId, invoiceNumber: "INV-RACE" }] } };
                },
              },
            },
          }),
          callXeroApi: (async (fn: () => Promise<unknown>) => fn()) as never,
          findOrCreateXeroContactForInvoicedParty: async () => "contact_race_3372_paw",
          createXeroPaymentForInvoice: async () => "pay_race_3372_paw",
          readStripeCaptureDocumentDate: async () => "2026-08-01",
        } as never;
      }
      const runWorker = async (operationId: string, paused?: Promise<void>, invoicesCalled?: () => void) =>
        createXeroKeptLateCaptureInvoice({ syncOperation: await currentXeroClaim(prisma, operationId) }, providers(paused, invoicesCalled));

      /**
       * #4383: the capture's own receipt, capped at its invoice's room
       * (`INV-PAY-139`): it recorded `recordedCents` of the $200 capture.
       */
      async function recordCappedReceipt(recordedCents: number) {
        await prisma.xeroSyncOperation.create({
          data: {
            direction: "OUTBOUND",
            entityType: "PAYMENT",
            operationType: "CREATE",
            localModel: "PaymentTransaction",
            localId: TRANSACTION_ID,
            queueType: "ADDITIONAL_CAPTURE_RECEIPT",
            status: "SUCCEEDED",
            requestPayload: {
              queueType: "ADDITIONAL_CAPTURE_RECEIPT",
              bookingId: BOOKING_ID,
              paymentId: PAYMENT_ID,
              paymentTransactionId: TRANSACTION_ID,
              paymentIntentId: LATE_INTENT,
              plan: {
                target: "PRIMARY_INVOICE",
                invoiceId: "inv_race_3372_paw",
                amountCents: recordedCents,
                capturedCents: PAID_CENTS,
                date: "2026-08-01",
                legs: [{ target: "PRIMARY_INVOICE", invoiceId: "inv_race_3372_paw", amountCents: recordedCents }],
              },
            },
          },
        });
        await prisma.xeroObjectLink.create({
          data: {
            localModel: "PaymentTransaction",
            localId: TRANSACTION_ID,
            xeroObjectType: "PAYMENT",
            xeroObjectId: "pay_race_4383_receipt",
            role: "ADDITIONAL_CAPTURE_PAYMENT",
            active: true,
            metadata: { invoiceId: "inv_race_3372_paw", leg: 0 },
          },
        });
      }

      // #4383 watchpoint (`INV-PAY-122`): the capture's own receipt recorded
      // $150 of its $200 (its invoice had room for no more), so its card note
      // stops at $150. A close of its refund that failed later is answered by
      // that card note for the $150 it credits - never the $200 refunded.
      it("MUTATION #4383: a capped capture's card note answers a failed-later close for what the receipt recorded", async () => {
        const RECORDED_CENTS = 15_000;
        await recordCappedReceipt(RECORDED_CENTS);
        const refund = await prisma.paymentRefund.create({
          data: {
            paymentId: PAYMENT_ID,
            paymentTransactionId: TRANSACTION_ID,
            stripeRefundId: "re_race_4383_full",
            stripePaymentIntentId: LATE_INTENT,
            amountCents: PAID_CENTS,
            currency: "nzd",
            status: "succeeded",
          },
        });
        await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { refundedAmountCents: PAID_CENTS } });
        // The capped card note, in Xero.
        await prisma.xeroObjectLink.create({
          data: {
            localModel: "Payment",
            localId: PAYMENT_ID,
            xeroObjectType: "CREDIT_NOTE",
            xeroObjectId: "cn_race_4383_card",
            role: "REFUND_CREDIT_NOTE",
            active: true,
            metadata: { amountCents: RECORDED_CENTS, paymentIntentId: LATE_INTENT },
          },
        });
        const payment = { id: PAYMENT_ID, bookingId: BOOKING_ID, refundedAmountCents: PAID_CENTS };
        await expect(resolveRefundNoteEligibleCash(payment)).resolves.toMatchObject({
          eligibleCashCents: RECORDED_CENTS,
          lateCaptureExcludedCents: PAID_CENTS - RECORDED_CENTS,
        });
        const failedLater = { idempotencyKey: `card_refund_failed_later_${refund.stripeRefundId}`, amountCents: PAID_CENTS };
        // While the refund stands, the note answers it exactly: nothing above the cash.
        expect(await failedLaterCardNoteCoverCents(prisma as never, failedLater, PAYMENT_ID)).toBe(0);

        // Stripe fails the refund later: the note now answers the close, for what it credited.
        await prisma.paymentRefund.update({ where: { id: refund.id }, data: { status: "failed" } });
        expect(await failedLaterCardNoteCoverCents(prisma as never, failedLater, PAYMENT_ID)).toBe(RECORDED_CENTS);
      });

      // #4383 review (money M1, `INV-PAY-128`): before #4383 a capped
      // capture's note answered its whole refund. Since then the eligible cash
      // counts only what the receipt recorded, so that old note's part above it
      // would read as coverage above cash - refunds that failed later - and a
      // close would reverse it and the recount take it off, while
      // `docs/MAINTENANCE.md` has the officer reduce the note in Xero too.
      it("MUTATION #4383 review M1: a pre-#4383 whole-refund note on a capped receipt is never cover for a refund that failed later", async () => {
        const RECORDED_CENTS = 10_000;
        const REFUNDED_CENTS = 15_000;
        await recordCappedReceipt(RECORDED_CENTS);
        await prisma.paymentRefund.create({
          data: {
            paymentId: PAYMENT_ID,
            paymentTransactionId: TRANSACTION_ID,
            stripeRefundId: "re_race_4383_m1_kept",
            stripePaymentIntentId: LATE_INTENT,
            amountCents: REFUNDED_CENTS,
            currency: "nzd",
            status: "succeeded",
          },
        });
        // A second refund Stripe failed after it counted, before any note was raised for it.
        const failed = await prisma.paymentRefund.create({
          data: {
            paymentId: PAYMENT_ID,
            paymentTransactionId: TRANSACTION_ID,
            stripeRefundId: "re_race_4383_m1_failed",
            stripePaymentIntentId: LATE_INTENT,
            amountCents: REFUND_CENTS,
            currency: "nzd",
            status: "failed",
          },
        });
        await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { refundedAmountCents: REFUNDED_CENTS } });
        await prisma.paymentRecoveryOperation.update({
          where: { id: OPERATION_ID },
          data: {
            allocationPlan: [{ paymentTransactionId: TRANSACTION_ID, amountCents: REFUND_CENTS, failedRefundIds: [failed.stripeRefundId] }],
          },
        });
        // The note raised before #4383, for the whole $150 refund: $50 above the $100 recorded.
        await prisma.xeroObjectLink.create({
          data: {
            localModel: "Payment",
            localId: PAYMENT_ID,
            xeroObjectType: "CREDIT_NOTE",
            xeroObjectId: "cn_race_4383_m1_whole",
            role: "REFUND_CREDIT_NOTE",
            active: true,
            metadata: { amountCents: REFUNDED_CENTS, paymentIntentId: LATE_INTENT },
          },
        });
        const payment = { id: PAYMENT_ID, bookingId: BOOKING_ID, refundedAmountCents: REFUNDED_CENTS };
        await expect(resolveRefundNoteEligibleCash(payment)).resolves.toMatchObject({ eligibleCashCents: RECORDED_CENTS });
        // Without the exclusion: $50 above cash, read as the failed refund's note.
        expect(await readRefundNoteCoverageAboveCashCents(payment)).toBe(0);

        // The inbound recount takes nothing off for the failure: no note answers it.
        const recount = await readFailedCardRefundRecountCentsByPayment([payment], async () => null);
        expect(recount.centsByPayment.has(PAYMENT_ID)).toBe(false);

        // The close of the failed refund: no card note answers it, so no Stripe reversal is queued.
        const failedLater = await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: OPERATION_ID } });
        expect(await failedLaterCardNoteCoverCents(prisma as never, failedLater, PAYMENT_ID)).toBe(0);
        const result = await close();
        expect(result.xeroQueued).not.toBe("stripe-reversal-and-bank-note");
        const reversals = await prisma.xeroSyncOperation.count({
          where: { localModel: "Payment", localId: PAYMENT_ID, queueType: "CARD_REFUND_REVERSAL_INVOICE" },
        });
        expect(reversals).toBe(0);
      });

      // #4383 delta review (money): coverage is net of live Stripe reversals,
      // so an over-note a reversal already undid is not taken off again. The
      // capture recorded $100 of $200; a pre-#4383 $150 note answered its
      // refund, which failed later, and an older close reversed the $150. A
      // later $50 refund on the primary charge, with its note, fails: that $50
      // note is genuine cover above cash, never hidden behind the old over-note.
      it("MUTATION #4383 delta review: an over-note a Stripe reversal already undid never hides a later failed refund's cover", async () => {
        const RECORDED_CENTS = 10_000;
        const OLD_REFUND_CENTS = 15_000;
        const OLD_OPERATION_ID = "race-4383-delta-old-op";
        const OLD_CLOSE_ID = "race-4383-delta-old-close";
        await recordCappedReceipt(RECORDED_CENTS);
        await prisma.paymentRefund.create({
          data: {
            paymentId: PAYMENT_ID,
            paymentTransactionId: TRANSACTION_ID,
            stripeRefundId: "re_race_4383_delta_old",
            stripePaymentIntentId: LATE_INTENT,
            amountCents: OLD_REFUND_CENTS,
            currency: "nzd",
            status: "failed",
          },
        });
        const later = await prisma.paymentRefund.create({
          data: {
            paymentId: PAYMENT_ID,
            paymentTransactionId: TRANSACTION_ID,
            stripeRefundId: "re_race_4383_delta_primary",
            stripePaymentIntentId: "pi_race_4383_delta_primary",
            amountCents: REFUND_CENTS,
            currency: "nzd",
            status: "failed",
          },
        });
        // The primary charge's failed $50 refund, still owed by card.
        const failedLater = await prisma.paymentRecoveryOperation.create({
          data: {
            id: "race-4383-delta-primary-op",
            type: "REFUND_BOOKING_MODIFICATION",
            status: "FAILED",
            bookingId: BOOKING_ID,
            paymentId: PAYMENT_ID,
            paymentIntentId: "pi_race_4383_delta_primary",
            amountCents: REFUND_CENTS,
            idempotencyKey: `card_refund_failed_later_${later.stripeRefundId}`,
            attempts: 5,
            nextRetryAt: null,
          },
        });
        // The older close of the capture's failed $150 refund, and the Stripe reversal it raised.
        await prisma.paymentRecoveryOperation.create({
          data: {
            id: OLD_OPERATION_ID,
            type: "REFUND_BOOKING_MODIFICATION",
            status: "SUCCEEDED",
            bookingId: BOOKING_ID,
            paymentId: PAYMENT_ID,
            paymentIntentId: LATE_INTENT,
            amountCents: OLD_REFUND_CENTS,
            allocationPlan: [{ paymentTransactionId: TRANSACTION_ID, amountCents: OLD_REFUND_CENTS }],
            idempotencyKey: "card_refund_failed_later_re_race_4383_delta_old",
            attempts: 0,
            nextRetryAt: null,
          },
        });
        await prisma.manualRefundTask.create({
          data: {
            id: OLD_CLOSE_ID,
            bookingId: BOOKING_ID,
            paymentId: PAYMENT_ID,
            kind: "CANCELLED_BOOKING_HAND_BACK",
            status: "COMPLETED",
            occurrenceKey: `card-refund-paid-another-way:${OLD_OPERATION_ID}`,
            amountCents: OLD_REFUND_CENTS,
            completedAt: NIGHT,
            completedByMemberId: OFFICER_ID,
            reason: "Older paid-another-way close (race proof)",
          },
        });
        await prisma.xeroObjectLink.createMany({
          data: [
            // The pre-#4383 note for the whole $150: $50 above the $100 recorded.
            {
              localModel: "Payment",
              localId: PAYMENT_ID,
              xeroObjectType: "CREDIT_NOTE",
              xeroObjectId: "cn_race_4383_delta_old",
              role: "REFUND_CREDIT_NOTE",
              active: true,
              metadata: { amountCents: OLD_REFUND_CENTS, paymentIntentId: LATE_INTENT },
            },
            {
              localModel: "Payment",
              localId: PAYMENT_ID,
              xeroObjectType: "INVOICE",
              xeroObjectId: "inv_race_4383_delta_reversal",
              role: CARD_REFUND_REVERSAL_INVOICE_ROLE,
              active: true,
              metadata: { closeTaskId: OLD_CLOSE_ID, amountCents: OLD_REFUND_CENTS, bookingId: BOOKING_ID },
            },
            // The older close's own bank-transfer note, for the $150 it paid back.
            {
              localModel: "Payment",
              localId: PAYMENT_ID,
              xeroObjectType: "CREDIT_NOTE",
              xeroObjectId: "cn_race_4383_delta_bank",
              role: "REFUND_CREDIT_NOTE",
              active: true,
              metadata: { amountCents: OLD_REFUND_CENTS },
            },
            // The primary charge's $50 refund note, raised before that refund failed.
            {
              localModel: "Payment",
              localId: PAYMENT_ID,
              xeroObjectType: "CREDIT_NOTE",
              xeroObjectId: "cn_race_4383_delta_primary",
              role: "REFUND_CREDIT_NOTE",
              active: true,
              metadata: { amountCents: REFUND_CENTS },
            },
          ],
        });
        await prisma.xeroSyncOperation.create({
          data: {
            direction: "OUTBOUND",
            entityType: "CREDIT_NOTE",
            operationType: "CREATE",
            localModel: "Payment",
            localId: PAYMENT_ID,
            queueType: "REFUND_CREDIT_NOTE",
            status: "SUCCEEDED",
            xeroObjectId: "cn_race_4383_delta_bank",
            idempotencyKey: "race-4383-delta-bank-note",
            correlationKey: "race-4383-delta-bank-note",
            requestPayload: {
              queueType: "REFUND_CREDIT_NOTE",
              refundAmountCents: OLD_REFUND_CENTS,
              refundMethod: "internet-banking",
              paidAnotherWayTaskId: OLD_CLOSE_ID,
            },
          },
        });
        await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { refundedAmountCents: OLD_REFUND_CENTS } });
        const payment = { id: PAYMENT_ID, bookingId: BOOKING_ID, refundedAmountCents: OLD_REFUND_CENTS };
        // Only the older close's bank cash stands: both card refunds failed.
        await expect(resolveRefundNoteEligibleCash(payment)).resolves.toMatchObject({ eligibleCashCents: OLD_REFUND_CENTS });
        // Without the reversal netted off the over-note: 0, the $50 cover hidden.
        expect(await readRefundNoteCoverageAboveCashCents(payment)).toBe(REFUND_CENTS);

        // The inbound recount takes off the reversed $150 and the $50 failure its note answered.
        const recount = await readFailedCardRefundRecountCentsByPayment([payment], async () => null);
        expect(recount.centsByPayment.get(PAYMENT_ID)).toBe(OLD_REFUND_CENTS + REFUND_CENTS);

        // A close of the $50 failed refund is answered by its card note: a Stripe reversal for $50.
        expect(await failedLaterCardNoteCoverCents(prisma as never, failedLater, PAYMENT_ID)).toBe(REFUND_CENTS);
      });

      // #4383 delta re-review (money): a close made since #4383 reverses only
      // what the receipt recorded, never the over-note above it. The capture
      // recorded $100 of $200; a pre-#4383 $150 note answered its refund, which
      // failed later and is closed "Paid another way" now: a $100 reversal and
      // a $150 bank note. The $50 over-note still stands for the officer to
      // reverse by hand (`docs/MAINTENANCE.md`), so it is never read as cover.
      it("MUTATION #4383 delta re-review: a close made since #4383 leaves the over-note standing, never cover above cash", async () => {
        const RECORDED_CENTS = 10_000;
        const OLD_REFUND_CENTS = 15_000;
        const FAILED_OPERATION_ID = "race-4383-rereview-op";
        const NEW_CLOSE_ID = "race-4383-rereview-close";
        await recordCappedReceipt(RECORDED_CENTS);
        const refund = await prisma.paymentRefund.create({
          data: {
            paymentId: PAYMENT_ID,
            paymentTransactionId: TRANSACTION_ID,
            stripeRefundId: "re_race_4383_rereview",
            stripePaymentIntentId: LATE_INTENT,
            amountCents: OLD_REFUND_CENTS,
            currency: "nzd",
            status: "failed",
          },
        });
        const failedLater = await prisma.paymentRecoveryOperation.create({
          data: {
            id: FAILED_OPERATION_ID,
            type: "REFUND_BOOKING_MODIFICATION",
            status: "FAILED",
            bookingId: BOOKING_ID,
            paymentId: PAYMENT_ID,
            paymentIntentId: LATE_INTENT,
            amountCents: OLD_REFUND_CENTS,
            allocationPlan: [{ paymentTransactionId: TRANSACTION_ID, amountCents: OLD_REFUND_CENTS }],
            idempotencyKey: `card_refund_failed_later_${refund.stripeRefundId}`,
            attempts: 5,
            nextRetryAt: null,
          },
        });
        // The pre-#4383 note for the whole $150: $50 above the $100 recorded.
        await prisma.xeroObjectLink.create({
          data: {
            localModel: "Payment",
            localId: PAYMENT_ID,
            xeroObjectType: "CREDIT_NOTE",
            xeroObjectId: "cn_race_4383_rereview_old",
            role: "REFUND_CREDIT_NOTE",
            active: true,
            metadata: { amountCents: OLD_REFUND_CENTS, paymentIntentId: LATE_INTENT },
          },
        });
        // A close made now reverses only what the receipt recorded.
        expect(await failedLaterCardNoteCoverCents(prisma as never, failedLater, PAYMENT_ID)).toBe(RECORDED_CENTS);

        // The close, its $100 Stripe reversal and its $150 bank note, linked.
        await prisma.paymentRecoveryOperation.update({ where: { id: FAILED_OPERATION_ID }, data: { status: "SUCCEEDED" } });
        await prisma.manualRefundTask.create({
          data: {
            id: NEW_CLOSE_ID,
            bookingId: BOOKING_ID,
            paymentId: PAYMENT_ID,
            kind: "CANCELLED_BOOKING_HAND_BACK",
            status: "COMPLETED",
            occurrenceKey: `card-refund-paid-another-way:${FAILED_OPERATION_ID}`,
            amountCents: OLD_REFUND_CENTS,
            completedAt: NIGHT,
            completedByMemberId: OFFICER_ID,
            reason: "Paid-another-way close since #4383 (race proof)",
          },
        });
        await prisma.xeroObjectLink.createMany({
          data: [
            {
              localModel: "Payment",
              localId: PAYMENT_ID,
              xeroObjectType: "INVOICE",
              xeroObjectId: "inv_race_4383_rereview_reversal",
              role: CARD_REFUND_REVERSAL_INVOICE_ROLE,
              active: true,
              metadata: { closeTaskId: NEW_CLOSE_ID, amountCents: RECORDED_CENTS, bookingId: BOOKING_ID },
            },
            {
              localModel: "Payment",
              localId: PAYMENT_ID,
              xeroObjectType: "CREDIT_NOTE",
              xeroObjectId: "cn_race_4383_rereview_bank",
              role: "REFUND_CREDIT_NOTE",
              active: true,
              metadata: { amountCents: OLD_REFUND_CENTS },
            },
          ],
        });
        await prisma.xeroSyncOperation.create({
          data: {
            direction: "OUTBOUND",
            entityType: "CREDIT_NOTE",
            operationType: "CREATE",
            localModel: "Payment",
            localId: PAYMENT_ID,
            queueType: "REFUND_CREDIT_NOTE",
            status: "SUCCEEDED",
            xeroObjectId: "cn_race_4383_rereview_bank",
            idempotencyKey: "race-4383-rereview-bank-note",
            correlationKey: "race-4383-rereview-bank-note",
            requestPayload: {
              queueType: "REFUND_CREDIT_NOTE",
              refundAmountCents: OLD_REFUND_CENTS,
              refundMethod: "internet-banking",
              paidAnotherWayTaskId: NEW_CLOSE_ID,
            },
          },
        });
        await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { refundedAmountCents: OLD_REFUND_CENTS } });
        const payment = { id: PAYMENT_ID, bookingId: BOOKING_ID, refundedAmountCents: OLD_REFUND_CENTS };
        await expect(resolveRefundNoteEligibleCash(payment)).resolves.toMatchObject({ eligibleCashCents: OLD_REFUND_CENTS });
        // Coverage $150 + $150 - $100 = $200 against $150 cash: the $50 is the
        // over-note. Netting the whole $100 reversal off it would read $50 here.
        expect(await readRefundNoteCoverageAboveCashCents(payment)).toBe(0);
      });

      it("a close that waits on the approval task's row behind the REAL receipt worker reads the receipt recorded and queues its own note", async () => {
        // The capture was kept and its receipt claimed while it was; the worker
        // is past its send-time check when the treasurer reopens and approves
        // it (an approval leaves a RUNNING row alone), Stripe gives up on the
        // refund, and the treasurer closes it as paid another way.
        await prisma.manualRefundTask.update({ where: { id: APPROVAL_TASK_ID }, data: { status: "DISMISSED" } });
        const kept = await prisma.xeroSyncOperation.create({
          data: {
            ...KEPT_ROW,
            status: "RUNNING",
            idempotencyKey: "race-3372-paw-kept",
            correlationKey: "race-3372-paw-kept",
            requestPayload: {
              queueType: "KEPT_LATE_CAPTURE_INVOICE",
              bookingId: BOOKING_ID,
              manualRefundTaskId: APPROVAL_TASK_ID,
              paymentIntentId: LATE_INTENT,
              capturedCents: PAID_CENTS,
              capturedOn: "2026-08-01",
              capturedOnFromStripe: true,
            },
          },
        });
        let resumeXero!: () => void;
        const xeroAnswers = new Promise<void>((resolve) => {
          resumeXero = resolve;
        });
        let invoicesCalled!: () => void;
        const atXero = new Promise<void>((resolve) => {
          invoicesCalled = resolve;
        });
        const worker = runWorker(kept.id, xeroAnswers, invoicesCalled);
        await atXero;
        await prisma.manualRefundTask.update({ where: { id: APPROVAL_TASK_ID }, data: { status: "COMPLETED" } });

        // Hold the worker inside its link transaction - on the task row - by
        // an uncommitted link it must wait to insert beside.
        let rollBack!: () => void;
        const rolledBack = new Promise<void>((resolve) => {
          rollBack = resolve;
        });
        let holderPid = 0;
        let inserted!: () => void;
        const holding = new Promise<void>((resolve) => {
          inserted = resolve;
        });
        const holder = lockHolderClient
          .$transaction(
            async (tx) => {
              const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
              holderPid = pid;
              await tx.xeroObjectLink.create({ data: RECEIPT_LINK });
              inserted();
              await rolledBack;
              throw new Error("roll back the held link");
            },
            { timeout: 15_000 },
          )
          .catch(() => undefined);
        await holding;
        resumeXero();
        await waitForBlockedBy(holderPid);
        const [workerPid] = await pidsBlockedBy(holderPid);

        // The close takes the task row the worker holds, BEFORE it reads the receipt.
        const closing = close();
        await waitForBlockedBy(workerPid!);
        rollBack();
        await holder;
        await expect(worker).resolves.toBe(RECEIPT_LINK.xeroObjectId);
        const result = await closing;

        expect(result.xeroQueued).toBe("refund-note");
        const record = await prisma.manualRefundTask.findFirstOrThrow({
          where: { bookingId: BOOKING_ID, occurrenceKey: { startsWith: "card-refund-paid-another-way:" } },
        });
        expect(record.occurrenceKey).toBe(`card-refund-paid-another-way:${OPERATION_ID}`);
        const notes = await noteRows();
        expect(notes).toHaveLength(1);
        expect(notes[0]?.requestPayload).toMatchObject({ refundAmountCents: REFUND_CENTS, refundMethod: "internet-banking" });
        // Round 7 (M5): it names the receipt's invoice, never the capture's intent.
        expect(notes[0]?.requestPayload).toMatchObject({ creditsInvoiceId: RECEIPT_LINK.xeroObjectId });
        expect(notes[0]?.requestPayload).not.toHaveProperty("paymentIntentId");
        // One receipt: the worker's, linked once.
        expect(await prisma.xeroSyncOperation.count({ where: KEPT_ROW })).toBe(1);
        expect(await prisma.xeroObjectLink.count({ where: { localModel: "ManualRefundTask", localId: APPROVAL_TASK_ID, role: "KEPT_LATE_CAPTURE_INVOICE" } })).toBe(1);
      });

      it("with no receipt in Xero the close queues the receipt and no note; the receipt's link, then the note, once", async () => {
        const result = await close();

        expect(result.xeroQueued).toBe("receipt-then-refund-note");
        const record = await prisma.manualRefundTask.findFirstOrThrow({
          where: { bookingId: BOOKING_ID, occurrenceKey: { startsWith: "card-refund-paid-another-way:" } },
        });
        expect(record.occurrenceKey).toBe(`card-refund-paid-another-way:${OPERATION_ID}:note-after-receipt`);
        const kept = await prisma.xeroSyncOperation.findMany({ where: KEPT_ROW });
        expect(kept).toEqual([
          expect.objectContaining({
            status: "PENDING",
            requestPayload: expect.objectContaining({ paymentIntentId: LATE_INTENT, capturedCents: PAID_CENTS }),
          }),
        ]);
        expect(await noteRows()).toHaveLength(0);
        // Until the receipt is in Xero, no note may be sized for the bank money.
        const payment = await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID } });
        expect((await resolveRefundNoteEligibleCash(payment)).eligibleCashCents).toBe(0);

        // Round 8 (C10): the REAL receipt worker, once the invoice is in Xero:
        // the link under the task row, then the note in a transaction of its own
        // (`recordKeptLateCaptureReceiptLink`, `queueWaitingPaidAnotherWayNote`).
        await expect(runWorker(kept[0]!.id)).resolves.toBe(RECEIPT_LINK.xeroObjectId);
        const first = (await noteRows())[0]?.id;

        const notes = await noteRows();
        expect(notes).toHaveLength(1);
        expect(notes[0]?.correlationKey).toContain(`paid-another-way:${record.id}`);
        expect(notes[0]?.requestPayload).toMatchObject({
          refundAmountCents: REFUND_CENTS,
          refundMethod: "internet-banking",
          paidAnotherWayTaskId: record.id,
          creditsInvoiceId: RECEIPT_LINK.xeroObjectId,
        });
        expect((await resolveRefundNoteEligibleCash(payment)).eligibleCashCents).toBe(REFUND_CENTS);
        expect(await prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: kept[0]!.id } })).toMatchObject({
          status: "SUCCEEDED",
          xeroObjectId: RECEIPT_LINK.xeroObjectId,
        });

        // Round 7 (C9): the row's retry after a failed note step runs it again;
        // the note it already asked for - even FAILED - is the one, never a second.
        await prisma.xeroSyncOperation.update({ where: { id: notes[0]!.id }, data: { status: "FAILED" } });
        await expect(runWorker(kept[0]!.id)).resolves.toBe(RECEIPT_LINK.xeroObjectId);
        expect((await noteRows()).map((row) => row.id)).toEqual([first]);
      });

      it("MUTATION (#4516 round-2 review A): a part close and its still-owed rest's close, both waiting for the receipt, each get their own note when it lands", async () => {
        const paidCents = 2_000;
        const part = await closeCardRefundPaidAnotherWay({ operationId: OPERATION_ID, amountCents: paidCents, paidBack: "partial", rest: "still-owed",
          expectedOwedCents: REFUND_CENTS, note: "Bank transfer, part, ref RACE", actingMemberId: OFFICER_ID });
        expect(part.xeroQueued).toBe("receipt-then-refund-note");
        // The rest, closed while the receipt is still on its way to Xero: its note waits for the receipt too.
        await closeCardRefundPaidAnotherWay({ operationId: part.stillOwedOperationId!, amountCents: REFUND_CENTS - paidCents, paidBack: "full",
          expectedOwedCents: REFUND_CENTS - paidCents, note: "Bank transfer, the rest, ref RACE", actingMemberId: OFFICER_ID });
        const records = await prisma.manualRefundTask.findMany({
          where: { bookingId: BOOKING_ID, occurrenceKey: { startsWith: "card-refund-paid-another-way:" } }, orderBy: { completedAt: "asc" },
        });
        expect(records.map((record) => record.occurrenceKey?.endsWith(":note-after-receipt"))).toEqual([true, true]);
        expect(await noteRows()).toHaveLength(0);
        const kept = await prisma.xeroSyncOperation.findMany({ where: KEPT_ROW });
        expect(kept).toHaveLength(1);

        await expect(runWorker(kept[0]!.id)).resolves.toBe(RECEIPT_LINK.xeroObjectId);
        const notes = await noteRows();
        expect(notes.map((row) => [(row.requestPayload as { paidAnotherWayTaskId: string }).paidAnotherWayTaskId,
          (row.requestPayload as { refundAmountCents: number }).refundAmountCents]).sort()).toEqual(
          records.map((record) => [record.id, record.amountCents]).sort(),
        );
        expect(notes.every((row) => (row.requestPayload as { creditsInvoiceId: string }).creditsInvoiceId === RECEIPT_LINK.xeroObjectId)).toBe(true);
        // At most once each: the row's retry queues nothing more.
        await expect(runWorker(kept[0]!.id)).resolves.toBe(RECEIPT_LINK.xeroObjectId);
        expect(await noteRows()).toHaveLength(2);
      });

      // #4516 round-4 review 3: the note step counts what each close says it queued now. A close with nothing paid
      // back answers nothing, even beside a note row asked for it before, so it never offsets a note queued now.
      it("MUTATION (#4516 round-4 review 3): a close with nothing paid back beside its old note row never offsets the note queued now - the step answers 1", async () => {
        const { queueWaitingPaidAnotherWayNote } = await import("@/lib/paid-another-way-receipt-note");
        const part = await closeCardRefundPaidAnotherWay({ operationId: OPERATION_ID, amountCents: 2_000, paidBack: "partial", rest: "still-owed",
          expectedOwedCents: REFUND_CENTS, note: "Bank transfer, part, ref RACE", actingMemberId: OFFICER_ID });
        await closeCardRefundPaidAnotherWay({ operationId: part.stillOwedOperationId!, amountCents: REFUND_CENTS - 2_000, paidBack: "full",
          expectedOwedCents: REFUND_CENTS - 2_000, note: "Bank transfer, the rest, ref RACE", actingMemberId: OFFICER_ID });
        const [first, second] = await prisma.manualRefundTask.findMany({
          where: { bookingId: BOOKING_ID, occurrenceKey: { startsWith: "card-refund-paid-another-way:" } }, orderBy: { completedAt: "asc" },
        });
        const kept = await prisma.xeroSyncOperation.findMany({ where: KEPT_ROW });
        await expect(runWorker(kept[0]!.id)).resolves.toBe(RECEIPT_LINK.xeroObjectId);
        const noteOf = async (recordId: string) =>
          (await noteRows()).find((row) => (row.requestPayload as { paidAnotherWayTaskId: string }).paidAnotherWayTaskId === recordId);
        // The first close now reads as paying back nothing, its note row still asked; the second's note was never asked.
        await prisma.manualRefundTask.update({ where: { id: first!.id }, data: { amountCents: 0 } });
        await prisma.xeroSyncOperation.delete({ where: { id: (await noteOf(second!.id))!.id } });

        await expect(queueWaitingPaidAnotherWayNote(LATE_INTENT)).resolves.toBe(1);
        expect(await noteOf(second!.id)).toBeDefined();
        expect(await noteRows()).toHaveLength(2);
        // Run again: nothing more is queued now.
        await expect(queueWaitingPaidAnotherWayNote(LATE_INTENT)).resolves.toBe(0);
      });
    });
  },
);
