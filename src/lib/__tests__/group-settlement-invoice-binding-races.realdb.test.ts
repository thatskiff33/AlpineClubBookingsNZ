/**
 * Real-PostgreSQL proof of the bound group-settlement invoice (#3642,
 * `INV-PAY-105`).
 *
 * Every writer of a group settlement serialises on the global `lock(1)`, and
 * the rule's safety rests on three properties a mock can only imitate:
 *
 *  1. A settle that is refused under the lock REALLY rolls back the beds it
 *     claimed in the same transaction — a joiner never ends up CONFIRMED (bed
 *     held) on no bill.
 *  2. The reaper's release and the create worker's post-create fence decide
 *     the same invoice exactly once, in either order: the settlement never ends
 *     pointing at an invoice it has abandoned, and an abandoned invoice always
 *     has its VOID queued.
 *  3. Two observers abandoning one invoice converge on ONE replayable VOID row
 *     (the partial unique index on active correlation keys is only real here).
 *
 * None of the cases hopes for the interleaving: a third connection holds
 * `lock(1)` until every writer is queued behind it (read from
 * `pg_blocking_pids` on a fourth), the method the sibling race suites use.
 *
 * Ordinary Vitest runs skip the whole file. It reuses the guarded, disposable
 * loopback PostgreSQL the shard provisions (#1881); it owns and cleans its own
 * `race-3642-` fixtures, and restores the club module settings it switches on.
 *
 * #4710 (PR #4708): a stalled CREATE that bound its invoice, was reset and then
 * queued again in place by Retry, whose late PARTIAL (the email failed) is
 * refused and traced: the queued run finds the invoice bound and closes its row
 * SUCCEEDED on it, never left RUNNING for the stale reset to loop on. PR #4708
 * round 2: in the two other orders - the queued run closes first, or holds the
 * row RUNNING behind `lock(1)` - the failed email is still audited and alerted.
 *
 * #4919: the invoice email fence holds `lock(1)` while Xero answers. An
 * organiser's cancel that arrives meanwhile waits and commits only after the
 * fence ends; one that commits first means no email is asked for at all.
 *
 * ALP-1108: a bank-transfer settle over a card payment that moves after Stripe
 * was read. ALP-1113: the same for a card settle, with two real settle calls for
 * two tabs (one held while Stripe makes its payment), and the key each new card
 * payment is asked for under. Each case says what the organiser is charged and
 * invoiced.
 *
 * ALP-1126 (`INV-PAY-032`): beds held by a group nobody is paying for (refunded,
 * never started, or a press Stripe failed) against the clean-up, the undo and a
 * payment that starts as either runs, and a payment that moves before it is
 * handed back. The clean-up's clock is the frozen one, moved on by hand.
 *
 * ALP-1144: someone who joins a group whose payment failed long ago, a payment
 * handed back just before its deadline, and a joiner claimed as the worker builds
 * an invoice that does not name them; and that Stuck States counts a group exactly
 * when a clean-up run then acts on it, or keeps it for a person.
 *
 * ALP-1164: a save that does not move a joiner on (an arrival time) leaves the
 * clean-up's waits alone, and a claim, a give-back, an officer's approval or hold, or
 * a free place's first charge restarts them, by the trigger that stamps `groupPlaceSince`, which only a real database runs.
 */
import type { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { FROZEN_TEST_CLOCK_BASE_ISO, realElapsedMs } from "@/lib/__tests__/helpers/clock";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { storedXeroInvoiceSendOutcome } from "@/lib/xero-booking-invoice-outcome";
import { releaseBookingJournalForTeardown } from "./support/booking-financial-history-teardown";
import { releaseOnDisconnect } from "./support/release-on-disconnect";

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const ORGANISER_ID = "race-3642-organiser";
const LODGE_ID = "race-3642-lodge";
const ORGANISER_BOOKING_ID = "race-3642-organiser-booking";
const GROUP_ID = "race-3642-group";
const JOIN_CODE = "RACE3642";
const SETTLEMENT_ID = "race-3642-settlement";
const CHILD_A = "race-3642-child-a";
const CHILD_B = "race-3642-child-b";
const CHILD_C = "race-3642-child-c";
// Far enough out that the Internet Banking lead time never refuses.
const CHECK_IN = new Date("2027-08-01T00:00:00.000Z");
const CHECK_OUT = new Date("2027-08-03T00:00:00.000Z");

/** #4710: the invoice a stalled CREATE bound before its email failed. */
const BOUND_INVOICE = "race-3642-bound-invoice";

/** ALP-1108, ALP-1113: the card payment a new settle would replace. */
const CARD_INTENT = "pi_race_3642_card";
/** ALP-1126: that payment's capture, as Stripe delivers it. */
const CAPTURE_EVENT = "evt_race_3642_capture";

const LOCK_POLL_TIMEOUT_MS = 20_000;
const RACE_TEST_TIMEOUT_MS = 60_000;

/** Standalone fail-closed copy: importing this file must not register another suite. */
export function assertSafeGroupSettlementRaceDbUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("Group-settlement race proofs need a valid CONCURRENCY_RACE_DATABASE_URL.");
  }
  const port = Number.parseInt(parsed.port, 10);
  if (!Number.isFinite(port) || port === 5432 || port < 55442) {
    throw new Error(
      `Refusing to run group-settlement race proofs against port ${parsed.port || "(none)"}: use a throwaway PostgreSQL on 55442+ (never 5432).`,
    );
  }
  const host = parsed.hostname.toLowerCase();
  if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) {
    throw new Error("Group-settlement race proof DB must be loopback-only.");
  }
  const databaseName = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
  if (!databaseName.includes("concurrency_race_1881")) {
    throw new Error("Group-settlement race proof DB name must contain 'concurrency_race_1881'.");
  }
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

let prisma: (typeof import("@/lib/prisma"))["prisma"];
let createGroupSettlementIntent: (typeof import("@/lib/group-settlement"))["createGroupSettlementIntent"];
let applyGroupSettlementSucceeded: (typeof import("@/lib/group-settlement"))["applyGroupSettlementSucceeded"];
let applyGroupSettlementSucceededFromInvoice: (typeof import("@/lib/group-settlement"))["applyGroupSettlementSucceededFromInvoice"];
let markGroupSettlementIntentFailed: (typeof import("@/lib/group-settlement"))["markGroupSettlementIntentFailed"];
let markGroupSettlementIntentRefunded: (typeof import("@/lib/group-settlement"))["markGroupSettlementIntentRefunded"];
let processStripeWebhookEvent: (typeof import("@/lib/stripe-webhook-service"))["processStripeWebhookEvent"];
let reapStaleGroupSettlements: (typeof import("@/lib/cron-group-settlement-reaper"))["reapStaleGroupSettlements"];
let bindCreatedGroupSettlementInvoice: (typeof import("@/lib/xero-group-settlement-invoices"))["bindCreatedGroupSettlementInvoice"];
let abandonGroupSettlementInvoiceInTx: (typeof import("@/lib/xero-group-settlement-void-outbox"))["abandonGroupSettlementInvoiceInTx"];
let groupSettlementInvoiceCreateKey: (typeof import("@/lib/xero-group-settlement-invoice-outbox"))["groupSettlementInvoiceCreateKey"];
let groupSettlementInvoiceVoidKey: (typeof import("@/lib/xero-group-settlement-invoice-outbox"))["groupSettlementInvoiceVoidKey"];
let lockHolderClient: PrismaClient;
let observerClient: PrismaClient;
/** The club module settings row before this suite switched Internet Banking on. */
let savedModuleSettings: { xeroIntegration: boolean; internetBankingPayments: boolean } | null = null;

(RUN ? describe : describe.skip)(
  "the bound group-settlement invoice under real concurrency — real PostgreSQL (#3642, INV-PAY-105)",
  { timeout: RACE_TEST_TIMEOUT_MS },
  () => {
    const bookingIds = [CHILD_A, CHILD_B, CHILD_C, ORGANISER_BOOKING_ID];

    /** ALP-1108: what a settled child leaves behind, which its booking cannot be deleted under. */
    async function deleteSettledMoney() {
      const payments = await prisma.payment.findMany({ where: { bookingId: { in: bookingIds } }, select: { id: true } });
      await prisma.xeroSyncOperation.deleteMany({ where: { localId: { in: [...payments.map((payment) => payment.id), ...bookingIds] } } });
      await releaseBookingJournalForTeardown(prisma, bookingIds);
      await prisma.bookingLedgerLine.deleteMany({ where: { bookingId: { in: bookingIds } } });
      await prisma.payment.deleteMany({ where: { bookingId: { in: bookingIds } } });
    }

    /** A settle that started with no settlement gave its row an id of its own. */
    async function deleteSettlementOperations() {
      const own = await prisma.groupBookingSettlement.findMany({ where: { groupBookingId: GROUP_ID }, select: { id: true } });
      await prisma.xeroSyncOperation.deleteMany({ where: { localId: { in: [SETTLEMENT_ID, ...own.map((row) => row.id)] } } });
    }

    /** ALP-1126: a capture delivered to the webhook, and the once-ever alerts about this group or its payment. */
    async function deleteDeliveryAndAlerts() {
      await prisma.processedWebhookEvent.deleteMany({ where: { eventId: CAPTURE_EVENT } });
      await prisma.webhookLog.deleteMany({ where: { eventId: CAPTURE_EVENT } });
      await prisma.auditLog.deleteMany({ where: { entityId: GROUP_ID } });
      await prisma.alertCooldown.deleteMany({ where: { OR: [GROUP_ID, CARD_INTENT].map((id) => ({ key: { contains: id } })) } });
    }

    async function deleteFixtures() {
      await deleteDeliveryAndAlerts();
      await deleteSettledMoney();
      await prisma.xeroObjectLink.deleteMany({ where: { localId: SETTLEMENT_ID } });
      await deleteSettlementOperations();
      await prisma.groupBookingSettlement.deleteMany({ where: { groupBookingId: GROUP_ID } });
      await prisma.groupBooking.deleteMany({ where: { id: GROUP_ID } });
      await prisma.hostingCoverageReevaluation.deleteMany({ where: { memberId: ORGANISER_ID } });
      await prisma.bookingEvent.deleteMany({ where: { bookingId: { in: bookingIds } } });
      await prisma.bedAllocation.deleteMany({ where: { bookingId: { in: bookingIds } } });
      await prisma.booking.deleteMany({ where: { id: { in: [CHILD_A, CHILD_B, CHILD_C] } } });
      await prisma.booking.deleteMany({ where: { id: ORGANISER_BOOKING_ID } });
      await prisma.lodge.deleteMany({ where: { id: LODGE_ID } });
      await prisma.member.deleteMany({ where: { id: ORGANISER_ID } });
    }

    /** Sessions queued behind `blockerPid`, directly or transitively. */
    async function blockedByHolder(blockerPid: number): Promise<number> {
      const rows = await observerClient.$queryRaw<Array<{ count: number }>>`
        WITH RECURSIVE waits AS (
          SELECT activity.pid AS waiter, blocker.pid AS blocker
          FROM pg_stat_activity AS activity
          CROSS JOIN LATERAL unnest(pg_blocking_pids(activity.pid)) AS blocker(pid)
          WHERE activity.datname = current_database()
            AND activity.pid <> pg_backend_pid()
        ),
        chain AS (
          SELECT waiter, blocker FROM waits
          UNION
          SELECT chain.waiter, waits.blocker
          FROM chain
          JOIN waits ON waits.waiter = chain.blocker
        )
        SELECT COUNT(DISTINCT waiter)::int AS "count"
        FROM chain
        WHERE blocker = ${blockerPid}::int
      `;
      return rows[0]?.count ?? 0;
    }

    /**
     * Run the writers while a third connection holds `lock(1)`, release it only
     * once `expected` of them are queued behind it, and run `whileHeld` inside
     * the holder's transaction first (committed as the lock is released).
     */
    async function raceBehindLockOne(
      writers: Array<() => Promise<unknown>>,
      expected: number,
      diagnostic: string,
      whileHeld?: (tx: Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0]) => Promise<void>,
    ): Promise<PromiseSettledResult<unknown>[]> {
      const lockHeld = deferred();
      const writersQueued = deferred();
      let holderPid = 0;
      let holderError: unknown;
      const holder = lockHolderClient
        .$transaction(
          async (tx) => {
            const rows = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid()::int AS pid`;
            holderPid = rows[0]?.pid ?? 0;
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
            lockHeld.resolve();
            await writersQueued.promise;
            if (whileHeld) await whileHeld(tx);
          },
          { maxWait: 10_000, timeout: 30_000 },
        )
        .catch((error: unknown) => {
          holderError = error;
          lockHeld.resolve();
        });
      await lockHeld.promise;
      if (holderError) {
        throw new Error(`The lock-holder connection could not hold lock(1): ${String(holderError)}`);
      }

      // Writers start one at a time, each only once the one before it is
      // queued: PostgreSQL grants a contended lock in queue order, so the order
      // they are listed in is the order they run in.
      const pending: Array<Promise<unknown>> = [];
      let seen = 0;
      let settled: PromiseSettledResult<unknown>[] = [];
      try {
        for (const [index, write] of writers.entries()) {
          pending.push(write());
          const want = Math.min(index + 1, expected);
          const startedAt = process.hrtime.bigint();
          while (realElapsedMs(startedAt) < LOCK_POLL_TIMEOUT_MS) {
            seen = await blockedByHolder(holderPid);
            if (seen >= want) break;
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          if (seen < want) break;
        }
      } finally {
        writersQueued.resolve();
        settled = await Promise.allSettled(pending);
        await holder;
      }
      if (holderError) throw holderError;
      if (seen < expected) {
        throw new Error(`Timed out waiting for ${expected} writer(s) to queue behind pid ${holderPid} — saw ${seen}. ${diagnostic}`);
      }
      return settled;
    }

    async function child(id: string, status: "CONFIRMED" | "PAYMENT_PENDING", cents: number) {
      await prisma.booking.create({
        data: {
          id,
          memberId: ORGANISER_ID,
          lodgeId: LODGE_ID,
          checkIn: CHECK_IN,
          checkOut: CHECK_OUT,
          status,
          parentBookingId: ORGANISER_BOOKING_ID,
          organiserSettled: true,
          totalPriceCents: cents,
          finalPriceCents: cents,
        },
      });
    }

    /** Backdates a joiner. The trigger keeps `groupPlaceSince` to itself, so it is off for this one write. */
    async function placedInTheGroup(id: string, data: { createdAt?: Date; updatedAt: Date; groupPlaceSince: Date | null }) {
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
        await tx.booking.update({ where: { id }, data });
      });
    }

    async function boundSettlement(fields: { xeroInvoiceId: string | null; amountCents: number }) {
      await prisma.groupBookingSettlement.create({
        data: {
          id: SETTLEMENT_ID,
          groupBookingId: GROUP_ID,
          source: "INTERNET_BANKING",
          status: "PENDING",
          amountCents: fields.amountCents,
          xeroInvoiceId: fields.xeroInvoiceId,
        },
      });
      // Its first invoice attempt is on record, as the settle that bound it left it.
      await prisma.xeroSyncOperation.create({
        data: {
          direction: "OUTBOUND",
          entityType: "INVOICE",
          operationType: "CREATE",
          localModel: "GroupBookingSettlement",
          localId: SETTLEMENT_ID,
          status: "SUCCEEDED",
          correlationKey: groupSettlementInvoiceCreateKey(SETTLEMENT_ID, 0),
          idempotencyKey: groupSettlementInvoiceCreateKey(SETTLEMENT_ID, 0),
          requestPayload: { queueType: "GROUP_SETTLEMENT_INVOICE", settlementId: SETTLEMENT_ID },
          queueType: "GROUP_SETTLEMENT_INVOICE",
        },
      });
    }

    async function abandonVoidRows(invoiceId: string) {
      return prisma.xeroSyncOperation.findMany({
        where: {
          localId: SETTLEMENT_ID,
          correlationKey: groupSettlementInvoiceVoidKey(SETTLEMENT_ID, invoiceId, "abandon"),
        },
        select: { id: true, status: true },
      });
    }

    beforeAll(async () => {
      assertSafeGroupSettlementRaceDbUrl(RACE_DB_URL);
      process.env.DATABASE_URL = RACE_DB_URL;
      ({ prisma } = await import("@/lib/prisma"));
      ({
        createGroupSettlementIntent,
        applyGroupSettlementSucceeded,
        applyGroupSettlementSucceededFromInvoice,
        markGroupSettlementIntentFailed,
        markGroupSettlementIntentRefunded,
      } = await import("@/lib/group-settlement"));
      ({ processStripeWebhookEvent } = await import("@/lib/stripe-webhook-service"));
      ({ reapStaleGroupSettlements } = await import("@/lib/cron-group-settlement-reaper"));
      ({ bindCreatedGroupSettlementInvoice } = await import("@/lib/xero-group-settlement-invoices"));
      ({ abandonGroupSettlementInvoiceInTx } = await import("@/lib/xero-group-settlement-void-outbox"));
      ({ groupSettlementInvoiceCreateKey, groupSettlementInvoiceVoidKey } = await import(
        "@/lib/xero-group-settlement-invoice-outbox"
      ));

      const [{ PrismaClient: SeparatePrismaClient }, { createPrismaPgAdapter }] = await Promise.all([
        import("@prisma/client"),
        import("@/lib/prisma-adapter"),
      ]);
      const createSeparateClient = (applicationName: string) => {
        const url = new URL(RACE_DB_URL);
        url.searchParams.set("connection_limit", "1");
        url.searchParams.set("application_name", applicationName);
        return releaseOnDisconnect(new SeparatePrismaClient<Prisma.PrismaClientOptions>({ adapter: createPrismaPgAdapter(url.toString()) }));
      };
      lockHolderClient = createSeparateClient("race-3642-lock-holder");
      observerClient = createSeparateClient("race-3642-observer");
      await Promise.all([lockHolderClient.$connect(), observerClient.$connect()]);

      // The Internet Banking settle is gated on both modules; switch them on for
      // this suite and put the row back afterwards.
      savedModuleSettings = await prisma.clubModuleSettings.findUnique({
        where: { id: "default" },
        select: { xeroIntegration: true, internetBankingPayments: true },
      });
      await prisma.clubModuleSettings.upsert({
        where: { id: "default" },
        create: { id: "default", xeroIntegration: true, internetBankingPayments: true },
        update: { xeroIntegration: true, internetBankingPayments: true },
        select: { id: true },
      });

      await deleteFixtures();
      await prisma.member.create({
        data: {
          id: ORGANISER_ID,
          email: `${ORGANISER_ID}@example.invalid`,
          passwordHash: "not-a-real-password",
          firstName: "Group",
          lastName: "Organiser",
          ageTier: "ADULT",
        },
      });
      await prisma.lodge.create({ data: { id: LODGE_ID, name: "Race 3642 Lodge", slug: "race-3642" } });
      // The settle, reaper and worker module graphs are large; loading them is
      // not what this suite measures.
    }, RACE_TEST_TIMEOUT_MS);

    beforeEach(async () => {
      // #4710: the late part-success's audit rows and once-ever alert claim.
      const ops = (await prisma.xeroSyncOperation.findMany({ where: { localId: SETTLEMENT_ID }, select: { id: true } })).map((op) => op.id);
      await prisma.auditLog.deleteMany({ where: { entityId: { in: ops } } });
      await prisma.alertCooldown.deleteMany({ where: { key: { in: ops.map((op) => `xero-success-after-resolution:${op}:${BOUND_INVOICE}`) } } });
      await deleteDeliveryAndAlerts();
      await deleteSettledMoney();
      await prisma.xeroObjectLink.deleteMany({ where: { localId: SETTLEMENT_ID } });
      await deleteSettlementOperations();
      await prisma.groupBookingSettlement.deleteMany({ where: { groupBookingId: GROUP_ID } });
      await prisma.groupBooking.deleteMany({ where: { id: GROUP_ID } });
      await prisma.hostingCoverageReevaluation.deleteMany({ where: { memberId: ORGANISER_ID } });
      await prisma.bookingEvent.deleteMany({ where: { bookingId: { in: bookingIds } } });
      await prisma.bedAllocation.deleteMany({ where: { bookingId: { in: bookingIds } } });
      await prisma.booking.deleteMany({ where: { id: { in: [CHILD_A, CHILD_B, CHILD_C] } } });
      await prisma.booking.deleteMany({ where: { id: ORGANISER_BOOKING_ID } });
      await prisma.booking.create({
        data: {
          id: ORGANISER_BOOKING_ID,
          memberId: ORGANISER_ID,
          lodgeId: LODGE_ID,
          checkIn: CHECK_IN,
          checkOut: CHECK_OUT,
          status: "CONFIRMED",
          totalPriceCents: 0,
          finalPriceCents: 0,
        },
      });
      await prisma.groupBooking.create({
        data: {
          id: GROUP_ID,
          organiserBookingId: ORGANISER_BOOKING_ID,
          organiserMemberId: ORGANISER_ID,
          joinCode: JOIN_CODE,
          paymentMode: "ORGANISER_PAYS",
        },
      });
    });

    afterEach(() => {
      vi.restoreAllMocks();
      vi.setSystemTime(new Date(FROZEN_TEST_CLOCK_BASE_ISO));
    });

    afterAll(async () => {
      if (!prisma) return;
      const ops = (await prisma.xeroSyncOperation.findMany({ where: { localId: SETTLEMENT_ID }, select: { id: true } })).map((op) => op.id);
      await prisma.auditLog.deleteMany({ where: { entityId: { in: ops } } });
      await prisma.alertCooldown.deleteMany({ where: { key: { in: ops.map((op) => `xero-success-after-resolution:${op}:${BOUND_INVOICE}`) } } });
      await deleteFixtures();
      if (savedModuleSettings) {
        // Only the two switches this suite turned on are put back.
        await prisma.clubModuleSettings.update({
          where: { id: "default" },
          data: {
            xeroIntegration: savedModuleSettings.xeroIntegration,
            internetBankingPayments: savedModuleSettings.internetBankingPayments,
          },
          select: { id: true },
        });
      } else {
        await prisma.clubModuleSettings.deleteMany({ where: { id: "default" } });
      }
      await Promise.all([lockHolderClient?.$disconnect(), observerClient?.$disconnect()]);
    });

    /** #4710: the bound settlement, and its CREATE stalled, reset and queued again in place by Retry. */
    async function stalledBoundCreateRequeued() {
      await child(CHILD_A, "CONFIRMED", 4_500);
      await prisma.groupBookingSettlement.create({
        data: {
          id: SETTLEMENT_ID, groupBookingId: GROUP_ID, source: "INTERNET_BANKING", status: "PENDING", amountCents: 4_500,
          xeroInvoiceId: BOUND_INVOICE, xeroInvoiceNumber: "INV-BOUND",
        },
      });
      // The stalled run's claimed CREATE: it bound the invoice, then stalled emailing it.
      const stalledClaimAt = new Date();
      const created = await prisma.xeroSyncOperation.create({
        data: {
          direction: "OUTBOUND", entityType: "INVOICE", operationType: "CREATE", localModel: "GroupBookingSettlement", localId: SETTLEMENT_ID,
          status: "RUNNING", startedAt: stalledClaimAt, createdAt: new Date("2000-01-01T00:00:00.000Z"),
          correlationKey: groupSettlementInvoiceCreateKey(SETTLEMENT_ID, 0), idempotencyKey: groupSettlementInvoiceCreateKey(SETTLEMENT_ID, 0),
          requestPayload: { queueType: "GROUP_SETTLEMENT_INVOICE", settlementId: SETTLEMENT_ID }, queueType: "GROUP_SETTLEMENT_INVOICE",
        },
      });
      const operationId = created.id;
      const { markStaleRunningXeroOperationFailed } = await import("@/lib/xero-stale-operations");
      await expect(
        markStaleRunningXeroOperationFailed(operationId, async () => undefined, new Date(stalledClaimAt.getTime() + 16 * 60_000)),
      ).resolves.toMatchObject({ outcome: "marked", returnedTo: "FAILED" });
      const { retryXeroSyncOperation } = await import("@/lib/xero-operation-retry");
      await expect(retryXeroSyncOperation(operationId, CLUB_FORMAT_TEST)).resolves.toMatchObject({ message: "Queued the group settlement invoice operation for retry." });
      expect(await operation(operationId)).toMatchObject({ status: "PENDING", startedAt: null });

      const email = await import("@/lib/email");
      const send = vi.fn(async () => ({ deliveryAllowed: true, recipients: 1, sent: 1, queuedForRetry: 0, notDelivered: 0 }));
      vi.spyOn(email, "sendAdminXeroSyncErrorAlert").mockImplementation(send as never);
      // The queued run makes no Xero call: the invoice is bound. Its claim is a later instant than the stalled one's.
      const apiClient = await import("@/lib/xero-api-client");
      vi.spyOn(apiClient, "getAuthenticatedXeroClient").mockRejectedValue(new Error("the queued run must make no Xero call"));
      vi.setSystemTime(new Date(stalledClaimAt.getTime() + 40 * 60_000));
      return { operationId, stalledClaimAt, send };
    }

    const operation = (operationId: string) => prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: operationId } });

    /** The stalled run's email fails, and it completes PARTIAL under its old claim. */
    async function lateEmailFailedPartial(operationId: string, stalledClaimAt: Date) {
      const { completeXeroSyncOperation } = await import("@/lib/xero-sync");
      return completeXeroSyncOperation(
        { id: operationId, startedAt: stalledClaimAt },
        {
          status: "PARTIAL", responsePayload: { invoice: { invoiceID: BOUND_INVOICE }, ...storedXeroInvoiceSendOutcome({ accepted: false, response: null, error: new Error("Xero 500: the email failed"), withheldByNoEmails: false, withheldForEnvironment: false }) },
          xeroObjectType: "INVOICE", xeroObjectId: BOUND_INVOICE, xeroObjectNumber: "INV-BOUND",
        },
      );
    }

    async function queuedRun() {
      const { processQueuedXeroOutboxOperations } = await import("@/lib/xero-operation-outbox");
      return processQueuedXeroOutboxOperations({ limit: 1 });
    }

    /** The email failure reached officers: one audit row naming it, and one alert. */
    async function emailFailureTraced(operationId: string, send: ReturnType<typeof vi.fn>) {
      const audits = await prisma.auditLog.findMany({ where: { entityId: operationId, action: "xero.operation.late_partial_not_recorded" } });
      expect(audits).toHaveLength(1);
      expect(audits[0]!.metadata).toMatchObject({ fault: "invoice email: Xero 500: the email failed" });
      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ errorMessage: expect.stringContaining("invoice email: Xero 500: the email failed") }));
    }

    /** The queued run closed its own claim SUCCEEDED on the bound invoice, never left RUNNING. */
    async function closedOnBoundInvoice(operationId: string, stalledClaimAt: Date) {
      const closed = await operation(operationId);
      expect(closed).toMatchObject({ status: "SUCCEEDED", xeroObjectId: BOUND_INVOICE, xeroObjectNumber: "INV-BOUND" });
      expect(closed.startedAt!.getTime()).toBeGreaterThan(stalledClaimAt.getTime());
      expect(closed.completedAt).not.toBeNull();
    }

    it("#4710: stall, reset, Retry, then a late PARTIAL whose email failed - refused and traced, and the queued run closes SUCCEEDED on the bound invoice", async () => {
      const { operationId, stalledClaimAt, send } = await stalledBoundCreateRequeued();
      await expect(lateEmailFailedPartial(operationId, stalledClaimAt)).resolves.toBeNull();
      expect(await operation(operationId)).toMatchObject({ status: "PENDING", startedAt: null, xeroObjectId: null });
      await emailFailureTraced(operationId, send);

      await expect(queuedRun()).resolves.toMatchObject({ succeeded: 1, failed: 0 });
      await closedOnBoundInvoice(operationId, stalledClaimAt);
    });

    it("#4708 round 2 (a): the queued run closes SUCCEEDED on the bound invoice first, then the late PARTIAL's failed email arrives - still audited and alerted", async () => {
      const { operationId, stalledClaimAt, send } = await stalledBoundCreateRequeued();
      await expect(queuedRun()).resolves.toMatchObject({ succeeded: 1, failed: 0 });
      await closedOnBoundInvoice(operationId, stalledClaimAt);

      await expect(lateEmailFailedPartial(operationId, stalledClaimAt)).resolves.toBeNull();
      await closedOnBoundInvoice(operationId, stalledClaimAt);
      await emailFailureTraced(operationId, send);
    });

    it("#4708 round 2 (b): the queued run holds the row RUNNING behind lock(1) when the late PARTIAL's failed email arrives - still audited and alerted", async () => {
      const { operationId, stalledClaimAt, send } = await stalledBoundCreateRequeued();
      const [queued] = await raceBehindLockOne([queuedRun], 1, "the queued run behind lock(1)", async () => {
        const held = await operation(operationId);
        expect(held.status).toBe("RUNNING");
        expect(held.startedAt!.getTime()).toBeGreaterThan(stalledClaimAt.getTime());
        await expect(lateEmailFailedPartial(operationId, stalledClaimAt)).resolves.toBeNull();
        expect(await operation(operationId)).toMatchObject({ status: "RUNNING", startedAt: held.startedAt });
      });
      expect(queued).toMatchObject({ status: "fulfilled", value: expect.objectContaining({ succeeded: 1, failed: 0 }) });
      await closedOnBoundInvoice(operationId, stalledClaimAt);
      await emailFailureTraced(operationId, send);
    });

    /**
     * #4919: a bound invoice whose email is owed, its CREATE claimed for the
     * re-drive. Xero is faked whole: the client, the email (the deadline and
     * zero retries are unit-proven), and the VOID the cancel queues.
     */
    async function owedEmailRedrive(queued = false) {
      await child(CHILD_A, "CONFIRMED", 4_500);
      await prisma.groupBookingSettlement.create({
        data: {
          id: SETTLEMENT_ID, groupBookingId: GROUP_ID, source: "INTERNET_BANKING", status: "PENDING", amountCents: 4_500,
          xeroInvoiceId: BOUND_INVOICE, xeroInvoiceNumber: "INV-BOUND",
        },
      });
      const { deferredGroupInvoiceEmailPayload } = await import("@/lib/xero-group-settlement-invoice-outbox");
      const { sanitizeForJson } = await import("@/lib/xero-sync");
      const startedAt = new Date();
      const claimed = await prisma.xeroSyncOperation.create({
        data: {
          direction: "OUTBOUND", entityType: "INVOICE", operationType: "CREATE", localModel: "GroupBookingSettlement", localId: SETTLEMENT_ID,
          status: queued ? "PENDING" : "RUNNING", startedAt: queued ? null : startedAt, createdAt: new Date("2000-01-01T00:00:00.000Z"),
          correlationKey: groupSettlementInvoiceCreateKey(SETTLEMENT_ID, 0), idempotencyKey: groupSettlementInvoiceCreateKey(SETTLEMENT_ID, 0),
          requestPayload: { queueType: "GROUP_SETTLEMENT_INVOICE", settlementId: SETTLEMENT_ID }, queueType: "GROUP_SETTLEMENT_INVOICE",
          // Stored as the fence stores it: through the payload redactor.
          responsePayload: sanitizeForJson(deferredGroupInvoiceEmailPayload({ invoiceID: BOUND_INVOICE }, new Error("Xero 429: rate limited"))),
        },
      });
      const allow = { kind: "allow", clearance: {} } as never;
      const invoiceEmail = await import("@/lib/xero-invoice-email");
      vi.spyOn(invoiceEmail, "resolveXeroInvoiceEmailPolicy").mockResolvedValue(allow);
      vi.spyOn(invoiceEmail, "reassertXeroInvoiceEmailPolicy").mockResolvedValue(allow);
      const voids = await import("@/lib/xero-group-settlement-invoice-voids");
      const voided = vi.spyOn(voids, "voidCancelledGroupSettlementInvoice").mockResolvedValue(undefined as never);
      const outbox = await import("@/lib/xero-operation-outbox");
      vi.spyOn(outbox, "kickQueuedXeroOutboxOperationsIfConnected").mockResolvedValue(undefined as never);
      const apiClient = await import("@/lib/xero-api-client");
      const client = vi.spyOn(apiClient, "getAuthenticatedXeroClient").mockResolvedValue({ xero: {}, tenantId: "race-tenant" } as never);
      const { createXeroInvoiceForGroupSettlement } = await import("@/lib/xero-group-settlement-invoices");
      const redrive = () => createXeroInvoiceForGroupSettlement(SETTLEMENT_ID, { syncOperation: { id: claimed.id, startedAt } });
      return { invoiceEmail, voided, client, redrive, operationId: claimed.id };
    }

    async function organiserCancel() {
      const { settleGroupBookingOnOrganiserCancel } = await import("@/lib/group-cancel");
      await settleGroupBookingOnOrganiserCancel(ORGANISER_BOOKING_ID, ORGANISER_ID, "127.0.0.1", CLUB_FORMAT_TEST);
    }

    const groupStatus = async () =>
      (await observerClient.groupBooking.findUniqueOrThrow({ where: { id: GROUP_ID }, select: { status: true } })).status;

    /** Sessions in this database waiting for an advisory lock. */
    async function advisoryWaiters(): Promise<number> {
      const rows = await observerClient.$queryRaw<Array<{ count: number }>>`
        SELECT COUNT(*)::int AS "count" FROM pg_locks
        WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
      `;
      return rows[0]?.count ?? 0;
    }

    it("#4919: a slow email holds the fence while the organiser's cancel waits - the cancel commits only after the fence ends", async () => {
      const { invoiceEmail, voided, redrive, operationId } = await owedEmailRedrive();
      const events: string[] = [];
      let cancel: Promise<void> | undefined;
      const send = vi.spyOn(invoiceEmail, "sendXeroInvoiceEmail").mockImplementation(async () => {
        events.push("email asked");
        cancel = organiserCancel().then(() => void events.push("cancel returned"));
        const startedAt = process.hrtime.bigint();
        while ((await advisoryWaiters()) < 1) {
          if (realElapsedMs(startedAt) > LOCK_POLL_TIMEOUT_MS) throw new Error("The cancel never queued on lock(1) behind the email fence.");
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        // Xero is slow; the cancel stays queued, not committed.
        await new Promise((resolve) => setTimeout(resolve, 250));
        expect(await groupStatus()).toBe("OPEN");
        events.push("email accepted");
        return { body: { emailed: true } };
      });

      await expect(redrive()).resolves.toBe(BOUND_INVOICE);
      await cancel;
      expect(events).toEqual(["email asked", "email accepted", "cancel returned"]);
      expect(send).toHaveBeenCalledTimes(1);
      expect(await groupStatus()).toBe("CANCELLED");
      // The email won, so the cancel commits its own durable VOID debt.
      expect(await abandonVoidRows(BOUND_INVOICE)).toHaveLength(0);
      const cancelVoids = await prisma.xeroSyncOperation.findMany({
        where: { localId: SETTLEMENT_ID, correlationKey: groupSettlementInvoiceVoidKey(SETTLEMENT_ID, BOUND_INVOICE, "cancel") },
        select: { status: true },
      });
      expect(cancelVoids).toEqual([{ status: "PENDING" }]);
      expect(voided).not.toHaveBeenCalled();
      expect(await operation(operationId)).toMatchObject({
        status: "SUCCEEDED",
        xeroObjectId: BOUND_INVOICE,
        responsePayload: expect.objectContaining({ invoiceSendAccepted: true, deferredInvoiceSend: null }),
      });
    });

    it("#4919: a cancel that commits before the email fence takes lock(1) - no email is asked for, and the invoice is voided", async () => {
      const { invoiceEmail, voided, client, redrive } = await owedEmailRedrive();
      const send = vi.spyOn(invoiceEmail, "sendXeroInvoiceEmail");
      // Between the re-drive's first fence and its email fence: the cancel commits.
      client.mockImplementationOnce(async () => {
        await organiserCancel();
        return { xero: {}, tenantId: "race-tenant" } as never;
      });

      await expect(redrive()).resolves.toBeNull();
      expect(await groupStatus()).toBe("CANCELLED");
      expect(send).not.toHaveBeenCalled();
      expect(voided).toHaveBeenCalledWith(expect.objectContaining({ settlementId: SETTLEMENT_ID, invoiceId: BOUND_INVOICE }));
    });

    it("#4919: an email Xero did not answer in time stays owed through the real outbox - back to PENDING, spaced out, then asked again with the same key", async () => {
      const { invoiceEmail, operationId } = await owedEmailRedrive(true);
      const { XeroCallDeadlineError } = invoiceEmail;
      const send = vi
        .spyOn(invoiceEmail, "sendXeroInvoiceEmail")
        .mockRejectedValueOnce(new XeroCallDeadlineError(3_000))
        .mockResolvedValueOnce({ body: { emailed: true } });

      await expect(queuedRun()).resolves.toMatchObject({ succeeded: 0, failed: 0 });
      const owed = await operation(operationId);
      expect(owed).toMatchObject({ status: "PENDING", startedAt: null, lastErrorCode: "GROUP_SETTLEMENT_INVOICE_EMAIL_DEFERRED" });
      const { readDeferredGroupInvoiceEmail } = await import("@/lib/xero-group-settlement-invoice-outbox");
      expect(readDeferredGroupInvoiceEmail(owed.responsePayload)).toEqual({ invoice: { invoiceID: BOUND_INVOICE } });

      // Not asked again at once: the scan spaces the wait code out.
      await expect(queuedRun()).resolves.toMatchObject({ succeeded: 0, failed: 0 });
      expect(send).toHaveBeenCalledTimes(1);

      vi.setSystemTime(new Date(Date.now() + 61_000));
      await expect(queuedRun()).resolves.toMatchObject({ succeeded: 1, failed: 0 });
      expect(send).toHaveBeenCalledTimes(2);
      const key = `group-settlement:${SETTLEMENT_ID}:invoice-email:${BOUND_INVOICE}:v1`;
      expect(send.mock.calls.map(([params]) => params.idempotencyKey)).toEqual([key, key]);
      expect(await operation(operationId)).toMatchObject({
        status: "SUCCEEDED",
        responsePayload: expect.objectContaining({ invoiceSendAccepted: true, deferredInvoiceSend: null }),
      });
    });

    it("a refused change to a bound settlement rolls back the bed it claimed for a late joiner", async () => {
      // A and B are on an invoice still being prepared; C joined afterwards.
      await child(CHILD_A, "CONFIRMED", 4_500);
      await child(CHILD_B, "CONFIRMED", 4_500);
      await child(CHILD_C, "PAYMENT_PENDING", 2_000);
      await boundSettlement({ xeroInvoiceId: null, amountCents: 9_000 });

      // The organiser asks for an updated invoice. While their claim waits on
      // lock(1), the create worker binds the invoice that was being prepared —
      // so the replacement they were cleared for (no invoice yet) is stale.
      const settled = await raceBehindLockOne(
        [() => createGroupSettlementIntent(JOIN_CODE, ORGANISER_ID, "internet_banking")],
        1,
        "The settle's claim transaction never queued on lock(1).",
        async (tx) => {
          await tx.groupBookingSettlement.update({
            where: { id: SETTLEMENT_ID },
            data: { xeroInvoiceId: "race-3642-inv-bound", xeroInvoiceNumber: "INV-RACE" },
          });
        },
      );

      expect(settled[0]).toMatchObject({
        status: "rejected",
        reason: expect.objectContaining({ code: "GROUP_SETTLEMENT_INVOICE_RETRY" }),
      });
      // The claim of C's bed rolled back with the refusal.
      const c = await prisma.booking.findUniqueOrThrow({ where: { id: CHILD_C }, select: { status: true } });
      expect(c.status).toBe("PAYMENT_PENDING");
      expect(await prisma.bedAllocation.count({ where: { bookingId: CHILD_C } })).toBe(0);
      const settlement = await prisma.groupBookingSettlement.findUniqueOrThrow({
        where: { id: SETTLEMENT_ID },
        select: { amountCents: true, xeroInvoiceId: true },
      });
      expect(settlement).toEqual({ amountCents: 9_000, xeroInvoiceId: "race-3642-inv-bound" });
      expect(
        await prisma.xeroSyncOperation.count({
          where: { localId: SETTLEMENT_ID, operationType: "CREATE" },
        }),
      ).toBe(1);
      expect(await prisma.hostingCoverageReevaluation.count({ where: { memberId: ORGANISER_ID } })).toBe(0);
    });

    it.each([
      ["the create worker's fence first", "fence-first"],
      ["the reaper's release first", "reaper-first"],
    ] as const)("the reaper's release and the create worker's fence decide one invoice exactly once — %s", async (_label, order) => {
      await child(CHILD_A, "CONFIRMED", 9_000);
      await boundSettlement({ xeroInvoiceId: null, amountCents: 9_000 });
      const invoiceId = "race-3642-inv-late";
      // Past the reaper's first window; the release writes the (frozen) current
      // time back, so the second window, measured from it, has not run out.
      const reapAt = new Date();
      const threeDaysAgo = new Date(reapAt.getTime() - 3 * 24 * 60 * 60 * 1000);
      await prisma.$executeRaw`UPDATE "GroupBookingSettlement" SET "updatedAt" = ${threeDaysAgo} WHERE id = ${SETTLEMENT_ID}`;
      await placedInTheGroup(CHILD_A, { updatedAt: threeDaysAgo, groupPlaceSince: threeDaysAgo });

      const fence = () =>
        prisma.$transaction((tx) =>
          bindCreatedGroupSettlementInvoice(tx, {
            settlementId: SETTLEMENT_ID,
            attempt: 0,
            invoice: { id: invoiceId, number: "INV-LATE", totalCents: 9_000 },
          }),
        );
      // The reaper scans every settlement in the shared database: the forced
      // order only means "this settlement first" when no other suite's
      // settlement is waiting to be reaped ahead of it.
      expect(
        await prisma.groupBookingSettlement.count({
          where: { id: { not: SETTLEMENT_ID }, status: { in: ["PENDING", "FAILED"] } },
        }),
      ).toBe(0);
      const reap = () => reapStaleGroupSettlements(reapAt);
      const settled = await raceBehindLockOne(
        order === "fence-first" ? [fence, reap] : [reap, fence],
        2,
        "The worker's fence and the reaper's release should both queue on lock(1).",
      );
      for (const outcome of settled) {
        if (outcome.status === "rejected") throw outcome.reason;
      }
      const fenceResult = settled[order === "fence-first" ? 0 : 1] as PromiseFulfilledResult<{
        abandoned: boolean;
      }>;
      // Fence first: it binds, which restarts the settlement's clock, so the
      // reaper leaves the invoice the organiser is about to be sent (ALP-1126).
      // Reaper first: the fence finds the settlement released and abandons.
      expect(fenceResult.value.abandoned).toBe(order === "reaper-first");

      const settlement = await prisma.groupBookingSettlement.findUniqueOrThrow({
        where: { id: SETTLEMENT_ID },
        select: { status: true, xeroInvoiceId: true },
      });
      const a = await prisma.booking.findUniqueOrThrow({ where: { id: CHILD_A }, select: { status: true } });
      if (order === "fence-first") {
        expect(settlement).toEqual({ status: "PENDING", xeroInvoiceId: invoiceId });
        expect(await abandonVoidRows(invoiceId)).toHaveLength(0);
        expect(a.status).toBe("CONFIRMED");
        return;
      }
      // Released, and never left pointing at the invoice it abandoned...
      expect(settlement).toEqual({ status: "FAILED", xeroInvoiceId: null });
      // ...whose VOID is queued exactly once, and whose link is kept inactive.
      expect(await abandonVoidRows(invoiceId)).toHaveLength(1);
      const link = await prisma.xeroObjectLink.findFirstOrThrow({
        where: { localId: SETTLEMENT_ID, xeroObjectId: invoiceId },
        select: { active: true },
      });
      expect(link.active).toBe(false);
      expect(a.status).toBe("PAYMENT_PENDING");
    });

    it("two observers abandoning one invoice converge on one VOID row", async () => {
      await child(CHILD_A, "CONFIRMED", 9_000);
      const invoiceId = "race-3642-inv-shared";
      await boundSettlement({ xeroInvoiceId: invoiceId, amountCents: 9_000 });
      await prisma.xeroObjectLink.create({
        data: {
          localModel: "GroupBookingSettlement",
          localId: SETTLEMENT_ID,
          xeroObjectType: "INVOICE",
          xeroObjectId: invoiceId,
          role: "GROUP_SETTLEMENT_INVOICE",
          active: true,
        },
      });

      const abandon = () =>
        prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
          await abandonGroupSettlementInvoiceInTx(tx, {
            settlementId: SETTLEMENT_ID,
            xeroInvoiceId: invoiceId,
          });
        });
      const settled = await raceBehindLockOne(
        [abandon, abandon],
        2,
        "Both observers should queue on lock(1).",
      );
      for (const outcome of settled) {
        if (outcome.status === "rejected") throw outcome.reason;
      }

      const rows = await abandonVoidRows(invoiceId);
      expect(rows).toHaveLength(1);
      expect(rows[0].status).toBe("PENDING");
      const settlement = await prisma.groupBookingSettlement.findUniqueOrThrow({
        where: { id: SETTLEMENT_ID },
        select: { xeroInvoiceId: true },
      });
      expect(settlement.xeroInvoiceId).toBeNull();
    });

    /**
     * A and B, $45.00 each, on an open $90.00 card payment Stripe reports as
     * waiting on the cardholder, its charge not refunded; C joined later for
     * $20.00 unless told not to.
     */
    async function cardPaymentStillOpen({ lateJoiner }: { lateJoiner: boolean }) {
      await child(CHILD_A, "CONFIRMED", 4_500);
      await child(CHILD_B, "CONFIRMED", 4_500);
      if (lateJoiner) await child(CHILD_C, "PAYMENT_PENDING", 2_000);
      await prisma.groupBookingSettlement.create({
        data: { id: SETTLEMENT_ID, groupBookingId: GROUP_ID, source: "STRIPE", status: "PENDING", amountCents: 9_000, stripePaymentIntentId: CARD_INTENT },
      });
      const stripe = await import("@/lib/stripe");
      vi.spyOn(stripe, "getPaymentIntent").mockResolvedValue({ id: CARD_INTENT, status: "requires_action", amount: 9_000, latest_charge: { refunded: false } } as never);
      return vi.spyOn(stripe, "cancelPaymentIntentIfCancellable").mockResolvedValue(undefined as never);
    }
    const settleByBankTransfer = () => createGroupSettlementIntent(JOIN_CODE, ORGANISER_ID, "internet_banking");
    /** The webhook's door for the captured $90.00; anything but "settled" is refunded there. */
    const captureApplied = () => applyGroupSettlementSucceeded({ id: CARD_INTENT, amount: 9_000 }, CLUB_FORMAT_TEST);

    async function groupMoney() {
      const [settlement, invoicesQueued, children] = await Promise.all([
        prisma.groupBookingSettlement.findUniqueOrThrow({
          where: { groupBookingId: GROUP_ID },
          select: { source: true, status: true, amountCents: true, stripePaymentIntentId: true },
        }),
        prisma.xeroSyncOperation.count({ where: { localId: SETTLEMENT_ID, operationType: "CREATE" } }),
        prisma.booking.findMany({
          where: { id: { in: [CHILD_A, CHILD_B, CHILD_C] } },
          orderBy: { id: "asc" },
          select: { status: true, organiserSettled: true },
        }),
      ]);
      return { settlement, invoicesQueued, children: children.map((row) => `${row.status}${row.organiserSettled ? "" : " (own bill)"}`) };
    }
    const settledByCard = { source: "STRIPE", status: "SUCCEEDED", amountCents: 9_000, stripePaymentIntentId: CARD_INTENT };

    describe("ALP-1108: a bank-transfer settle over a card payment that moves after Stripe was read", () => {
      it("the capture is applied before the claim: $90.00 charged, $0.00 invoiced, and the joiner it released is not claimed", async () => {
        await cardPaymentStillOpen({ lateJoiner: true });

        const settled = await raceBehindLockOne(
          [captureApplied, settleByBankTransfer],
          2,
          "The capture's apply and the settle's claim should both queue on lock(1).",
        );

        expect(settled).toEqual([
          { status: "fulfilled", value: expect.objectContaining({ outcome: "settled" }) },
          { status: "fulfilled", value: { outcome: "already_settled", amountCents: 9_000, childCount: 0 } },
        ]);
        expect(await groupMoney()).toEqual({
          settlement: settledByCard,
          invoicesQueued: 0,
          children: ["PAID", "PAID", "PAYMENT_PENDING (own bill)"],
        });
      });

      it("the capture is applied between the claim and the invoice: $90.00 charged, $0.00 invoiced", async () => {
        await cardPaymentStillOpen({ lateJoiner: false });

        // Lock order: the settle's claim, the queued apply, the settle's invoice.
        const settled = await raceBehindLockOne(
          [settleByBankTransfer, captureApplied],
          2,
          "The settle's claim and the capture's apply should both queue on lock(1).",
        );

        expect(settled).toEqual([
          { status: "fulfilled", value: { outcome: "already_settled", amountCents: 9_000, childCount: 0 } },
          { status: "fulfilled", value: expect.objectContaining({ outcome: "settled" }) },
        ]);
        expect(await groupMoney()).toEqual({ settlement: settledByCard, invoicesQueued: 0, children: ["PAID", "PAID"] });
      });

      it("the same, once the claim has added a joiner: the $90.00 charged no longer fits and is left to the webhook's refund, $110.00 invoiced", async () => {
        await cardPaymentStillOpen({ lateJoiner: true });

        const settled = await raceBehindLockOne(
          [settleByBankTransfer, captureApplied],
          2,
          "The settle's claim and the capture's apply should both queue on lock(1).",
        );

        expect(settled).toEqual([
          { status: "fulfilled", value: expect.objectContaining({ outcome: "invoice_sent", amountCents: 11_000 }) },
          { status: "fulfilled", value: expect.objectContaining({ outcome: "amount_mismatch" }) },
        ]);
        expect(await groupMoney()).toEqual({
          settlement: { source: "INTERNET_BANKING", status: "PENDING", amountCents: 11_000, stripePaymentIntentId: null },
          invoicesQueued: 1,
          children: ["CONFIRMED", "CONFIRMED", "CONFIRMED"],
        });
      });

      it("the capture arrives after the invoice: the $90.00 charged settles nothing and is left to the webhook's refund, $90.00 invoiced", async () => {
        const cancelled = await cardPaymentStillOpen({ lateJoiner: false });

        await expect(settleByBankTransfer()).resolves.toMatchObject({ outcome: "invoice_sent", amountCents: 9_000 });
        expect(cancelled).toHaveBeenCalledWith(CARD_INTENT);
        await expect(captureApplied()).resolves.toMatchObject({ outcome: "not_found" });

        expect(await groupMoney()).toEqual({
          settlement: { source: "INTERNET_BANKING", status: "PENDING", amountCents: 9_000, stripePaymentIntentId: null },
          invoicesQueued: 1,
          children: ["CONFIRMED", "CONFIRMED"],
        });
      });

      it.each([
        ["before the claim", true],
        ["between the claim and the invoice", false],
      ])("another tab starts a new card payment %s: refused with $0.00 invoiced, and the new payment is kept", async (_label, beforeClaim) => {
        const cancelled = await cardPaymentStillOpen({ lateJoiner: beforeClaim });
        const startOtherTab = (tx: Pick<PrismaClient, "groupBookingSettlement">) =>
          tx.groupBookingSettlement.update({ where: { id: SETTLEMENT_ID }, data: { stripePaymentIntentId: "pi_race_3642_other_tab" } });
        const otherTabQueued = () =>
          prisma.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
            await startOtherTab(tx);
          });

        const settled = await raceBehindLockOne(
          beforeClaim ? [settleByBankTransfer] : [settleByBankTransfer, otherTabQueued],
          beforeClaim ? 1 : 2,
          "The settle's claim, and the other tab's attach after it, should queue on lock(1).",
          async (tx) => {
            if (beforeClaim) await startOtherTab(tx);
          },
        );

        expect(settled[0]).toMatchObject({ status: "rejected", reason: expect.objectContaining({ code: "GROUP_SETTLEMENT_CARD_PAYMENT_STARTED" }) });
        expect(await groupMoney()).toEqual({
          settlement: { source: "STRIPE", status: "PENDING", amountCents: 9_000, stripePaymentIntentId: "pi_race_3642_other_tab" },
          invoicesQueued: 0,
          children: beforeClaim ? ["CONFIRMED", "CONFIRMED", "PAYMENT_PENDING"] : ["CONFIRMED", "CONFIRMED"],
        });
        expect(cancelled).not.toHaveBeenCalled();
      });

      it("another tab starts a $90.00 card payment once the claim has added a joiner: refused with $0.00 invoiced, and settling again invoices all three for $110.00", async () => {
        await cardPaymentStillOpen({ lateJoiner: true });
        const otherTabQueued = () =>
          prisma.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
            await tx.groupBookingSettlement.update({ where: { id: SETTLEMENT_ID }, data: { stripePaymentIntentId: "pi_race_3642_other_tab" } });
          });

        const settled = await raceBehindLockOne(
          [settleByBankTransfer, otherTabQueued],
          2,
          "The settle's claim and the other tab's attach should both queue on lock(1).",
        );

        // The claim committed before the refusal: the joiner holds a bed on no
        // bill yet, so the organiser is told to settle again, not to finish the
        // $90.00 payment, which no longer covers the group.
        expect(settled[0]).toMatchObject({
          status: "rejected",
          reason: expect.objectContaining({
            code: "GROUP_SETTLEMENT_CARD_PAYMENT_STARTED",
            message: expect.stringContaining("choose how to pay again"),
          }),
        });
        expect(await groupMoney()).toMatchObject({ invoicesQueued: 0, children: ["CONFIRMED", "CONFIRMED", "CONFIRMED"] });

        await expect(settleByBankTransfer()).resolves.toMatchObject({ outcome: "invoice_sent", amountCents: 11_000 });
        expect(await groupMoney()).toEqual({
          settlement: { source: "INTERNET_BANKING", status: "PENDING", amountCents: 11_000, stripePaymentIntentId: null },
          invoicesQueued: 1,
          children: ["CONFIRMED", "CONFIRMED", "CONFIRMED"],
        });
      });
    });

    describe("ALP-1113: a card settle over a card payment that moves after Stripe was read", () => {
      const NEW_INTENT = "pi_race_3642_new";
      const settleByCard = () => createGroupSettlementIntent(JOIN_CODE, ORGANISER_ID, "stripe");

      /**
       * Stripe's side of a new card payment, with its idempotency: a key it has
       * seen is answered with the payment made for it, and only a new key makes
       * another. `keys` holds every key asked for, `made` every payment made, and
       * `holds` the presses to keep waiting on Stripe (`pressHeldAtStripe`).
       */
      async function stripeMakesCardPayments() {
        const stripe = await import("@/lib/stripe");
        const keys: string[] = [];
        const made = new Map<string, { id: string; client_secret: string }>();
        const holds: Array<{ reached: ReturnType<typeof deferred>; answer: ReturnType<typeof deferred> }> = [];
        vi.spyOn(stripe, "findOrCreateCustomer").mockResolvedValue({ id: "cus_race_3642" } as never);
        vi.spyOn(stripe, "createPaymentIntent").mockImplementation((async ({ idempotencyKey }: { idempotencyKey: string }) => {
          keys.push(idempotencyKey);
          let intent = made.get(idempotencyKey);
          if (!intent) {
            const id = made.size === 0 ? NEW_INTENT : `${NEW_INTENT}_${made.size + 1}`;
            intent = { id, client_secret: ["secret", id].join("_") };
            made.set(idempotencyKey, intent);
          }
          const hold = holds.shift();
          hold?.reached.resolve();
          await hold?.answer.promise;
          return intent;
        }) as never);
        return { keys, made, holds };
      }

      /**
       * A real press of Pay that has claimed its joiners and is waiting for Stripe
       * to make its payment. The answer lets it go on to its attach.
       */
      async function pressHeldAtStripe({ holds }: Awaited<ReturnType<typeof stripeMakesCardPayments>>) {
        const hold = { reached: deferred(), answer: deferred() };
        holds.push(hold);
        const press = settleByCard();
        await Promise.race([hold.reached.promise, press]);
        return () => {
          hold.answer.resolve();
          return press;
        };
      }

      async function everyPaymentReadsAsUnpaid() {
        const stripe = await import("@/lib/stripe");
        vi.spyOn(stripe, "getPaymentIntent").mockImplementation((async (id: string) => ({
          id, status: "requires_payment_method", currency: "nzd", client_secret: ["secret", id].join("_"), latest_charge: { refunded: false },
        })) as never);
        return stripe;
      }

      /**
       * A and B at $45.00 each. `earlier` is a $45.00 card payment from before B
       * joined, still open, which any new one replaces; without it the group has no
       * settlement and no bed is held yet. Every payment reads as unpaid.
       */
      async function twoJoinersToSettle({ earlier }: { earlier: boolean }) {
        const status = earlier ? "CONFIRMED" : "PAYMENT_PENDING";
        await child(CHILD_A, status, 4_500);
        await child(CHILD_B, status, 4_500);
        if (earlier) {
          await prisma.groupBookingSettlement.create({
            data: { id: SETTLEMENT_ID, groupBookingId: GROUP_ID, source: "STRIPE", status: "PENDING", amountCents: 4_500, stripePaymentIntentId: CARD_INTENT },
          });
        }
        const stripe = await everyPaymentReadsAsUnpaid();
        return vi.spyOn(stripe, "cancelPaymentIntentIfCancellable").mockResolvedValue(undefined as never);
      }
      const lateJoinerArrives = () => child(CHILD_C, "PAYMENT_PENDING", 2_000);
      const FROM_THE_START = [
        ["over an earlier card payment", true],
        ["with no settlement at the start", false],
      ] as const;
      const refusedWith = (code: string) => ({
        status: "rejected",
        reason: expect.objectContaining({ status: 409, code, message: expect.stringContaining("choose how to pay again") }),
      });
      const readyToPay = (amountCents: number, paymentIntentId: string) => ({
        status: "fulfilled",
        value: expect.objectContaining({ outcome: "ready", amountCents, paymentIntentId, clientSecret: ["secret", paymentIntentId].join("_") }),
      });
      const openPayment = (amountCents: number, stripePaymentIntentId: string) => ({ source: "STRIPE", status: "PENDING", amountCents, stripePaymentIntentId });

      it("the capture is applied before the claim: $90.00 charged once, no second payment started, and the joiner it released is not claimed", async () => {
        await cardPaymentStillOpen({ lateJoiner: true });
        const { keys } = await stripeMakesCardPayments();

        const settled = await raceBehindLockOne(
          [captureApplied, settleByCard],
          2,
          "The capture's apply and the settle's claim should both queue on lock(1).",
        );

        expect(settled).toEqual([
          { status: "fulfilled", value: expect.objectContaining({ outcome: "settled" }) },
          { status: "fulfilled", value: { outcome: "already_settled", amountCents: 9_000, childCount: 0 } },
        ]);
        expect(keys).toEqual([]);
        expect(await groupMoney()).toEqual({
          settlement: settledByCard,
          invoicesQueued: 0,
          children: ["PAID", "PAID", "PAYMENT_PENDING (own bill)"],
        });
      });

      it("the capture is applied between the claim and the attach: $90.00 charged once, the paid settlement is kept and the new payment is cancelled", async () => {
        const cancelled = await cardPaymentStillOpen({ lateJoiner: false });
        // The old payment is in another currency, so the settle starts a new one for the same total.
        const stripe = await import("@/lib/stripe");
        vi.mocked(stripe.getPaymentIntent).mockResolvedValue({
          id: CARD_INTENT, status: "requires_action", amount: 9_000, currency: "aud", client_secret: "old", latest_charge: { refunded: false },
        } as never);
        const { keys } = await stripeMakesCardPayments();

        // Lock order: the settle's claim, the queued apply, the settle's attach.
        const settled = await raceBehindLockOne(
          [settleByCard, captureApplied],
          2,
          "The settle's claim and the capture's apply should both queue on lock(1).",
        );

        expect(settled).toEqual([
          { status: "fulfilled", value: { outcome: "already_settled", amountCents: 9_000, childCount: 0 } },
          { status: "fulfilled", value: expect.objectContaining({ outcome: "settled" }) },
        ]);
        expect(keys).toHaveLength(1);
        expect(cancelled.mock.calls).toEqual([[NEW_INTENT]]);
        expect(await groupMoney()).toEqual({ settlement: settledByCard, invoicesQueued: 0, children: ["PAID", "PAID"] });
      });

      it("two presses of one attempt ask under one key: one $110.00 payment, attached for both", async () => {
        const cancelled = await cardPaymentStillOpen({ lateJoiner: true });
        const { keys, made } = await stripeMakesCardPayments();

        const settled = await raceBehindLockOne(
          [settleByCard, settleByCard],
          2,
          "Both presses' claims should queue on lock(1).",
        );

        const ready = { status: "fulfilled", value: expect.objectContaining({ outcome: "ready", amountCents: 11_000, paymentIntentId: NEW_INTENT }) };
        expect(settled).toEqual([ready, ready]);
        expect(keys).toHaveLength(2);
        expect(made.size).toBe(1);
        expect(new Set(cancelled.mock.calls.flat())).toEqual(new Set([CARD_INTENT]));
        expect(await groupMoney()).toEqual({
          settlement: { source: "STRIPE", status: "PENDING", amountCents: 11_000, stripePaymentIntentId: NEW_INTENT },
          invoicesQueued: 0,
          children: ["CONFIRMED", "CONFIRMED", "CONFIRMED"],
        });
      });

      it.each(FROM_THE_START)("another tab attaches its $90.00 payment before this one claims a joiner, %s: refused, the joiner's bed is not claimed, and the $90.00 still settles the other two", async (_label, earlier) => {
        const cancelled = await twoJoinersToSettle({ earlier });
        const stripeSide = await stripeMakesCardPayments();
        const otherTab = await pressHeldAtStripe(stripeSide);
        await lateJoinerArrives();

        // Lock order: the other tab's attach, then this press's claim, which read
        // the settlement before that attach committed.
        const settled = await raceBehindLockOne(
          [otherTab, settleByCard],
          2,
          "The other tab's attach and this press's claim should both queue on lock(1).",
        );

        expect(settled).toEqual([readyToPay(9_000, NEW_INTENT), refusedWith("GROUP_SETTLEMENT_CARD_PAYMENT_STARTED")]);
        expect(stripeSide.keys).toHaveLength(1);
        expect(cancelled.mock.calls).toEqual(earlier ? [[CARD_INTENT]] : []);
        expect(await groupMoney()).toEqual({
          settlement: openPayment(9_000, NEW_INTENT),
          invoicesQueued: 0,
          children: ["CONFIRMED", "CONFIRMED", "PAYMENT_PENDING"],
        });

        await expect(applyGroupSettlementSucceeded({ id: NEW_INTENT, amount: 9_000 }, CLUB_FORMAT_TEST)).resolves.toMatchObject({ outcome: "settled" });
        expect(await groupMoney()).toEqual({
          settlement: { ...openPayment(9_000, NEW_INTENT), status: "SUCCEEDED" },
          invoicesQueued: 0,
          children: ["PAID", "PAID", "PAYMENT_PENDING (own bill)"],
        });
      });

      it.each(FROM_THE_START)("another tab attaches its $90.00 payment after this one claimed a joiner, %s: neither tab is given a payment, and one more press gives one $110.00 payment", async (_label, earlier) => {
        const cancelled = await twoJoinersToSettle({ earlier });
        const stripeSide = await stripeMakesCardPayments();
        const otherTab = await pressHeldAtStripe(stripeSide);
        await lateJoinerArrives();
        const thisTab = await pressHeldAtStripe(stripeSide);

        // The other tab's $90.00 no longer covers the three, so nobody is given it.
        const [other] = await Promise.allSettled([otherTab()]);
        expect(other).toEqual(refusedWith("GROUP_SETTLEMENT_TOTAL_CHANGED"));
        const [mine] = await Promise.allSettled([thisTab()]);
        expect(mine).toEqual(refusedWith("GROUP_SETTLEMENT_CARD_PAYMENT_STARTED"));
        expect(await groupMoney()).toEqual({
          settlement: openPayment(9_000, NEW_INTENT),
          invoicesQueued: 0,
          children: ["CONFIRMED", "CONFIRMED", "CONFIRMED"],
        });

        const [again] = await Promise.allSettled([settleByCard()]);
        expect(again).toEqual(readyToPay(11_000, `${NEW_INTENT}_3`));
        expect((await groupMoney()).settlement).toEqual(openPayment(11_000, `${NEW_INTENT}_3`));
        // Every other payment is cancelled: only the $110.00 one can be paid.
        expect(cancelled.mock.calls.flat()).toEqual([...(earlier ? [CARD_INTENT] : []), `${NEW_INTENT}_2`, NEW_INTENT]);
        expect(new Set(stripeSide.keys).size).toBe(3);
      });

      it.each(FROM_THE_START)("the second of two presses claims after the first has attached, %s: not refused, one $110.00 payment for both", async (_label, earlier) => {
        await twoJoinersToSettle({ earlier });
        await lateJoinerArrives();
        const stripeSide = await stripeMakesCardPayments();
        const firstPress = await pressHeldAtStripe(stripeSide);

        const settled = await raceBehindLockOne(
          [firstPress, settleByCard],
          2,
          "The first press's attach and the second's claim should both queue on lock(1).",
        );

        expect(settled).toEqual([readyToPay(11_000, NEW_INTENT), readyToPay(11_000, NEW_INTENT)]);
        expect(stripeSide.made.size).toBe(1);
        expect(await groupMoney()).toEqual({
          settlement: openPayment(11_000, NEW_INTENT),
          invoicesQueued: 0,
          children: ["CONFIRMED", "CONFIRMED", "CONFIRMED"],
        });
      });

      it.each(FROM_THE_START)("a joiner leaves between the claim and the attach, %s: the $110.00 payment is recorded but given to nobody, and the next press asks under a new key for $90.00", async (_label, earlier) => {
        const cancelled = await twoJoinersToSettle({ earlier });
        await lateJoinerArrives();
        const stripeSide = await stripeMakesCardPayments();
        const finish = await pressHeldAtStripe(stripeSide);
        await prisma.booking.update({ where: { id: CHILD_C }, data: { status: "CANCELLED" } });

        const [press] = await Promise.allSettled([finish()]);

        expect(press).toEqual(refusedWith("GROUP_SETTLEMENT_TOTAL_CHANGED"));
        // Recorded, so the clean-up can release A's and B's beds if nobody pays.
        expect((await groupMoney()).settlement).toEqual(openPayment(11_000, NEW_INTENT));
        expect(cancelled.mock.calls).toEqual(earlier ? [[CARD_INTENT]] : []);

        const [again] = await Promise.allSettled([settleByCard()]);
        expect(again).toEqual(readyToPay(9_000, `${NEW_INTENT}_2`));
        expect(new Set(stripeSide.keys).size).toBe(2);
        expect(cancelled).toHaveBeenLastCalledWith(NEW_INTENT);
      });

      it("the clean-up releases the beds between the claim and the attach: the $110.00 payment is given to nobody, and the next press claims them again for one $110.00 payment", async () => {
        await twoJoinersToSettle({ earlier: true });
        await lateJoinerArrives();
        const stripeSide = await stripeMakesCardPayments();
        vi.setSystemTime(new Date(Date.parse(FROZEN_TEST_CLOCK_BASE_ISO) + 72 * 3_600_000));
        const finish = await pressHeldAtStripe(stripeSide);

        // ALP-1126: beds claimed moments ago are left alone, whatever the row's age.
        await reapStaleGroupSettlements(new Date());
        expect((await groupMoney()).children).toEqual(["CONFIRMED", "CONFIRMED", "CONFIRMED"]);
        vi.setSystemTime(new Date(Date.now() + 2 * 3_600_000));
        await reapStaleGroupSettlements(new Date());
        expect(await groupMoney()).toMatchObject({
          settlement: { status: "FAILED", stripePaymentIntentId: CARD_INTENT },
          children: ["PAYMENT_PENDING", "PAYMENT_PENDING", "PAYMENT_PENDING"],
        });
        const [press] = await Promise.allSettled([finish()]);

        expect(press).toEqual(refusedWith("GROUP_SETTLEMENT_TOTAL_CHANGED"));
        expect((await groupMoney()).settlement).toEqual(openPayment(11_000, NEW_INTENT));

        const [again] = await Promise.allSettled([settleByCard()]);
        expect(again).toMatchObject({ status: "fulfilled", value: { outcome: "ready", amountCents: 11_000 } });
        expect((await groupMoney()).children).toEqual(["CONFIRMED", "CONFIRMED", "CONFIRMED"]);
      });

      it("the card is declined between two presses of one attempt: both are given the one $90.00 payment, open again", async () => {
        await twoJoinersToSettle({ earlier: false });
        const stripeSide = await stripeMakesCardPayments();
        const second = await pressHeldAtStripe(stripeSide);
        const first = await settleByCard();
        expect(first).toMatchObject({ outcome: "ready", amountCents: 9_000, paymentIntentId: NEW_INTENT });
        await markGroupSettlementIntentFailed(NEW_INTENT);
        expect((await groupMoney()).settlement).toMatchObject({ status: "FAILED", stripePaymentIntentId: NEW_INTENT });

        const [press] = await Promise.allSettled([second()]);

        expect(press).toEqual(readyToPay(9_000, NEW_INTENT));
        expect(stripeSide.made.size).toBe(1);
        expect(await groupMoney()).toEqual({
          settlement: openPayment(9_000, NEW_INTENT),
          invoicesQueued: 0,
          children: ["CONFIRMED", "CONFIRMED"],
        });
      });

      it("the one payment is taken and refunded before the second press attaches: refused, and the settlement stays refunded", async () => {
        await twoJoinersToSettle({ earlier: false });
        const stripeSide = await stripeMakesCardPayments();
        const second = await pressHeldAtStripe(stripeSide);
        await settleByCard();
        await expect(markGroupSettlementIntentRefunded(NEW_INTENT)).resolves.toEqual({ outcome: "recorded" });
        // A replay changes nothing, so it reports nothing.
        await expect(markGroupSettlementIntentRefunded(NEW_INTENT)).resolves.toEqual({ outcome: "unchanged" });

        const [press] = await Promise.allSettled([second()]);

        expect(press).toEqual(refusedWith("GROUP_SETTLEMENT_CARD_PAYMENT_STARTED"));
        expect((await groupMoney()).settlement).toEqual({ ...openPayment(9_000, NEW_INTENT), status: "REFUNDED" });
      });

      it("card, bank transfer, the invoice released, card again for the same $90.00, twice round: a key of its own each time, so a live payment and not the cancelled one", async () => {
        await child(CHILD_A, "CONFIRMED", 4_500);
        await child(CHILD_B, "CONFIRMED", 4_500);
        const stripe = await import("@/lib/stripe");
        const cancelled = vi.spyOn(stripe, "cancelPaymentIntentIfCancellable").mockResolvedValue(undefined as never);
        vi.spyOn(stripe, "getPaymentIntent").mockImplementation((async (id: string) => ({ id, status: "requires_payment_method", amount: 9_000 })) as never);
        const { keys, made } = await stripeMakesCardPayments();
        const hoursLater = (hours: number) => vi.setSystemTime(new Date(Date.parse(FROZEN_TEST_CLOCK_BASE_ISO) + hours * 3_600_000));

        await expect(settleByCard()).resolves.toMatchObject({ outcome: "ready", paymentIntentId: NEW_INTENT });
        // The first card payment created the row under an id of its own; the fixtures clean up by this one.
        await prisma.groupBookingSettlement.update({ where: { groupBookingId: GROUP_ID }, data: { id: SETTLEMENT_ID } });
        // Twice round: each release leaves a row with no payment on it, so only when it changed tells the two apart.
        for (const [round, dropped, next] of [[0, NEW_INTENT, `${NEW_INTENT}_2`], [1, `${NEW_INTENT}_2`, `${NEW_INTENT}_3`]] as const) {
          hoursLater(round * 100 + 1);
          await expect(settleByBankTransfer()).resolves.toMatchObject({ outcome: "invoice_sent", amountCents: 9_000 });
          expect(cancelled).toHaveBeenCalledWith(dropped);
          hoursLater(round * 100 + 72);
          await reapStaleGroupSettlements(new Date());
          expect((await groupMoney()).settlement).toMatchObject({ status: "FAILED", stripePaymentIntentId: null });
          await expect(settleByCard()).resolves.toMatchObject({ outcome: "ready", paymentIntentId: next });
        }

        expect(new Set(keys).size).toBe(3);
        expect(made.size).toBe(3);
        expect((await groupMoney()).settlement).toEqual({
          source: "STRIPE", status: "PENDING", amountCents: 9_000, stripePaymentIntentId: `${NEW_INTENT}_3`,
        });
      });

      describe("ALP-1126: beds nobody is paying for are always released, and never from under a payment just started", () => {
        const hoursLater = (hours: number) => vi.setSystemTime(new Date(Date.parse(FROZEN_TEST_CLOCK_BASE_ISO) + hours * 3_600_000));
        const cleanUp = () => reapStaleGroupSettlements(new Date());
        const childStatuses = async () =>
          (await prisma.booking.findMany({ where: { id: { in: [CHILD_A, CHILD_B, CHILD_C] } }, orderBy: { id: "asc" }, select: { status: true } })).map((row) => row.status);
        const settlementRows = () => prisma.groupBookingSettlement.count({ where: { groupBookingId: GROUP_ID } });
        /** Joined before the club took any money: `@default(now())` is the machine's clock, not the frozen one. */
        const joinedAt = (id: string, at: Date) => placedInTheGroup(id, { createdAt: at, updatedAt: at, groupPlaceSince: at });
        /** Given back, then claimed by a press, as the settle writes it: a joiner already CONFIRMED is never claimed again. */
        const claimed = async (db: Pick<PrismaClient, "booking">, id: string) => {
          for (const status of ["PAYMENT_PENDING", "CONFIRMED"] as const) await db.booking.update({ where: { id }, data: { status, updatedAt: new Date() } });
        };
        const LONG_AGO = new Date(Date.parse(FROZEN_TEST_CLOCK_BASE_ISO) - 30 * 86_400_000);

        /** Stripe fails the next press once it has claimed its joiners; `fail` lets the failure through. */
        async function pressAboutToFailAtStripe() {
          const stripe = await import("@/lib/stripe");
          const reached = deferred();
          const answer = deferred();
          vi.mocked(stripe.createPaymentIntent).mockImplementationOnce((async () => {
            reached.resolve();
            await answer.promise;
            throw new Error("Stripe is out of reach");
          }) as never);
          const press = settleByCard();
          press.catch(() => undefined);
          await Promise.race([reached.promise, press]);
          return () => {
            answer.resolve();
            return press;
          };
        }
        const stripeFailed = { status: "rejected", reason: expect.objectContaining({ message: "Stripe is out of reach" }) };

        /** A and B on a $90.00 card payment the club has refunded; the row is REFUNDED and both still hold beds. */
        async function refundedPayment() {
          await cardPaymentStillOpen({ lateJoiner: false });
          await joinedAt(CHILD_A, LONG_AGO);
          await joinedAt(CHILD_B, LONG_AGO);
          await expect(markGroupSettlementIntentRefunded(CARD_INTENT)).resolves.toEqual({ outcome: "recorded" });
        }
        const refundedRow = { ...settledByCard, status: "REFUNDED" };

        /** A and B on an open $90.00 payment Stripe would still let the organiser finish. */
        async function paymentToHandBack() {
          await cardPaymentStillOpen({ lateJoiner: false });
          await everyPaymentReadsAsUnpaid();
          return stripeMakesCardPayments();
        }

        it("a refunded payment's beds are released on the usual deadline, the joiners then expire on the next, and the refunded payment never settles anyone", async () => {
          await refundedPayment();

          hoursLater(47);
          await cleanUp();
          expect(await groupMoney()).toMatchObject({ settlement: refundedRow, children: ["CONFIRMED", "CONFIRMED"] });

          hoursLater(49);
          await cleanUp();
          expect(await groupMoney()).toMatchObject({ settlement: refundedRow, children: ["PAYMENT_PENDING", "PAYMENT_PENDING"] });
          await expect(captureApplied()).resolves.toMatchObject({ outcome: "refunded" });

          // Someone joins after the beds went: the old clock is not theirs.
          await child(CHILD_C, "PAYMENT_PENDING", 2_000);
          await joinedAt(CHILD_C, new Date());
          hoursLater(49 + 47);
          await cleanUp();
          expect(await childStatuses()).toEqual(["PAYMENT_PENDING", "PAYMENT_PENDING", "PAYMENT_PENDING"]);

          hoursLater(49 + 49);
          await cleanUp();
          expect(await groupMoney()).toMatchObject({ settlement: refundedRow, children: ["CANCELLED", "CANCELLED", "PAYMENT_PENDING"] });
          await expect(captureApplied()).resolves.toMatchObject({ outcome: "refunded" });
        });

        it("the organiser pays again after a refund and a release: a new payment settles the group, and the refunded one still settles nobody", async () => {
          await refundedPayment();
          const { keys } = await stripeMakesCardPayments();
          hoursLater(49);
          await cleanUp();

          const [again] = await Promise.allSettled([settleByCard()]);
          expect(again).toEqual(readyToPay(9_000, NEW_INTENT));
          expect(keys).toHaveLength(1);
          await expect(captureApplied()).resolves.toMatchObject({ outcome: "not_found" });
          expect(await groupMoney()).toMatchObject({ settlement: openPayment(9_000, NEW_INTENT), children: ["CONFIRMED", "CONFIRMED"] });
          await expect(applyGroupSettlementSucceeded({ id: NEW_INTENT, amount: 9_000 }, CLUB_FORMAT_TEST)).resolves.toMatchObject({ outcome: "settled" });
        });

        it("the organiser cancels a refunded group as the clean-up runs: its joiners are left to the cancellation", async () => {
          await refundedPayment();
          hoursLater(49);
          await raceBehindLockOne([cleanUp], 1, "The clean-up should queue on lock(1).", async (tx) => {
            await tx.groupBooking.update({ where: { id: GROUP_ID }, data: { status: "CANCELLED" } });
          });
          expect(await childStatuses()).toEqual(["CONFIRMED", "CONFIRMED"]);
        });

        it("Stripe fails on a group's first card attempt: the beds it claimed are given back, and the next press claims them again", async () => {
          await twoJoinersToSettle({ earlier: false });
          await stripeMakesCardPayments();
          const fail = await pressAboutToFailAtStripe();
          expect(await childStatuses()).toEqual(["CONFIRMED", "CONFIRMED"]);

          expect(await Promise.allSettled([fail()])).toEqual([stripeFailed]);
          expect(await settlementRows()).toBe(0);
          expect(await childStatuses()).toEqual(["PAYMENT_PENDING", "PAYMENT_PENDING"]);

          expect(await Promise.allSettled([settleByCard()])).toEqual([readyToPay(9_000, NEW_INTENT)]);
          expect(await childStatuses()).toEqual(["CONFIRMED", "CONFIRMED"]);
        });

        it("Stripe fails for a tab that claimed a $20.00 joiner beside a live $90.00 payment: only that joiner is given back, and the $90.00 still settles the other two", async () => {
          await cardPaymentStillOpen({ lateJoiner: true });
          await stripeMakesCardPayments();
          const fail = await pressAboutToFailAtStripe();
          expect(await childStatuses()).toEqual(["CONFIRMED", "CONFIRMED", "CONFIRMED"]);

          expect(await Promise.allSettled([fail()])).toEqual([stripeFailed]);
          expect(await childStatuses()).toEqual(["CONFIRMED", "CONFIRMED", "PAYMENT_PENDING"]);
          await expect(captureApplied()).resolves.toMatchObject({ outcome: "settled" });
          expect(await groupMoney()).toMatchObject({ settlement: settledByCard, children: ["PAID", "PAID", "PAYMENT_PENDING (own bill)"] });
        });

        it.each([
          ["the capture first: $90.00 no longer fits, so the webhook refunds it, and the joiner is still given back", true],
          ["the undo first: the $90.00 settles the two it was for", false],
        ])("the $90.00 is paid as a failed press gives its $20.00 joiner back, %s", async (_label, captureFirst) => {
          await cardPaymentStillOpen({ lateJoiner: true });
          await stripeMakesCardPayments();
          const fail = await pressAboutToFailAtStripe();

          const settled = await raceBehindLockOne(captureFirst ? [captureApplied, fail] : [fail, captureApplied], 2, "The apply and the undo should both queue on lock(1).");

          expect(settled[captureFirst ? 0 : 1]).toEqual({ status: "fulfilled", value: expect.objectContaining({ outcome: captureFirst ? "amount_mismatch" : "settled" }) });
          expect(await childStatuses()).toEqual(captureFirst ? ["CONFIRMED", "CONFIRMED", "PAYMENT_PENDING"] : ["PAID", "PAID", "PAYMENT_PENDING"]);
          if (!captureFirst) return;
          // The webhook asks again just before it refunds: the $90.00 fits once more, so there is nothing to hand back.
          await expect(captureApplied()).resolves.toMatchObject({ outcome: "settled" });
          expect(await groupMoney()).toMatchObject({ settlement: settledByCard, children: ["PAID", "PAID", "PAYMENT_PENDING (own bill)"] });
        });

        it.each([
          ["the undo and the organiser's other window land while Stripe is asked about earlier refunds: the group is paid and nothing is refunded", "before the refund"],
          ["they land while Stripe is making the refund: the refund stands and the admins are told the group reads as paid", "during the refund"],
        ])("the webhook is refunding a $90.00 capture that no longer fits, %s", async (_label, when) => {
          await cardPaymentStillOpen({ lateJoiner: true });
          await stripeMakesCardPayments();
          const fail = await pressAboutToFailAtStripe();
          const undoneThenPaid = async () => {
            await Promise.allSettled([fail()]);
            await expect(captureApplied()).resolves.toMatchObject({ outcome: "settled" });
          };
          const stripe = await import("@/lib/stripe");
          const listRefunds = vi.spyOn(stripe, "listRefundsForPaymentIntent").mockResolvedValue([]);
          if (when === "before the refund") {
            listRefunds.mockImplementationOnce(async () => {
              await undoneThenPaid();
              return [];
            });
          }
          const refunded = vi.spyOn(stripe, "processRefund").mockImplementation((async () => {
            if (when === "during the refund") await undoneThenPaid();
            return { id: "re_race_3642", status: "succeeded" };
          }) as never);
          const email = await import("@/lib/email");
          const alerted = vi.spyOn(email, "sendAdminPaymentFailureAlert").mockResolvedValue({ deliveryAllowed: true, recipients: 1, sent: 1, queuedForRetry: 0, notDelivered: 0, failedBeforeLogged: 0 });

          const capture = { id: CARD_INTENT, amount: 9_000, latest_charge: null, metadata: { type: "group_settlement", groupBookingId: GROUP_ID } };
          await expect(processStripeWebhookEvent({ id: CAPTURE_EVENT, type: "payment_intent.succeeded", data: { object: capture } } as never)).resolves.toEqual({ body: { received: true }, init: undefined });

          expect(refunded).toHaveBeenCalledTimes(when === "before the refund" ? 0 : 1);
          expect(await groupMoney()).toMatchObject({ settlement: settledByCard, children: ["PAID", "PAID", "PAYMENT_PENDING (own bill)"] });
          const told = alerted.mock.calls.map(([alert]) => alert.errorMessage);
          expect(told).toEqual(when === "before the refund" ? [] : [expect.stringContaining("marked paid")]);
        });

        it.each(FROM_THE_START)("another press of the attempt attaches before the failed one gives its beds back, %s: the beds stay with the payment", async (_label, earlier) => {
          await twoJoinersToSettle({ earlier });
          await lateJoinerArrives();
          const stripeSide = await stripeMakesCardPayments();
          const fail = await pressAboutToFailAtStripe();
          const other = await pressHeldAtStripe(stripeSide);

          const settled = await raceBehindLockOne([other, fail], 2, "The attach and the undo should both queue on lock(1).");

          expect(settled).toEqual([readyToPay(11_000, NEW_INTENT), stripeFailed]);
          expect(await groupMoney()).toMatchObject({ settlement: openPayment(11_000, NEW_INTENT), children: ["CONFIRMED", "CONFIRMED", "CONFIRMED"] });
        });

        it.each(FROM_THE_START)("another press of the attempt attaches after the failed one gave its beds back, %s: it is given no payment, and one more press gets one $110.00 payment", async (_label, earlier) => {
          await twoJoinersToSettle({ earlier });
          await lateJoinerArrives();
          const stripeSide = await stripeMakesCardPayments();
          const fail = await pressAboutToFailAtStripe();
          const other = await pressHeldAtStripe(stripeSide);

          const settled = await raceBehindLockOne([fail, other], 2, "The undo and the attach should both queue on lock(1).");

          expect(settled).toEqual([stripeFailed, refusedWith("GROUP_SETTLEMENT_TOTAL_CHANGED")]);
          // The $110.00 payment the refused press recorded is good again once all three are claimed.
          expect(await Promise.allSettled([settleByCard()])).toEqual([readyToPay(11_000, NEW_INTENT)]);
          expect(stripeSide.made.size).toBe(1);
          expect(await childStatuses()).toEqual(["CONFIRMED", "CONFIRMED", "CONFIRMED"]);
        });

        it.each([
          ["before the failed card press gives its beds back: the beds stay with the $90.00 invoice", true],
          ["after the failed card press gave its beds back: nothing is invoiced, and settling again invoices $90.00", false],
        ])("a bank-transfer settle records its invoice %s", async (_label, invoiceFirst) => {
          await twoJoinersToSettle({ earlier: false });
          await stripeMakesCardPayments();
          const fail = await pressAboutToFailAtStripe();

          // Lock order: the invoice's own claim, then its write and the undo in the order the case names.
          const settled = invoiceFirst
            ? [await Promise.allSettled([settleByBankTransfer()]).then(([row]) => row), ...(await Promise.allSettled([fail()]))]
            : await raceBehindLockOne([settleByBankTransfer, fail], 2, "The invoice's claim and the undo should both queue on lock(1).");

          expect(settled[1]).toEqual(stripeFailed);
          if (invoiceFirst) {
            expect(settled[0]).toMatchObject({ status: "fulfilled", value: { outcome: "invoice_sent", amountCents: 9_000 } });
            expect(await childStatuses()).toEqual(["CONFIRMED", "CONFIRMED"]);
            return;
          }
          expect(settled[0]).toEqual(refusedWith("GROUP_SETTLEMENT_TOTAL_CHANGED"));
          expect(await settlementRows()).toBe(0);
          await expect(settleByBankTransfer()).resolves.toMatchObject({ outcome: "invoice_sent", amountCents: 9_000 });
          expect(await childStatuses()).toEqual(["CONFIRMED", "CONFIRMED"]);
        });

        /**
         * A bank transfer for `billed` ($45.00 each) whose invoice the worker has
         * asked Xero for; it binds it once every press in `claims` has claimed
         * what joined since, an hour later, and before any of them records its
         * own. The clock moves, as the row's own does.
         */
        async function invoiceBoundBetweenTheClaimAndTheRecord(billed: string[], claims: Array<() => Promise<unknown>>) {
          const billedCents = billed.length * 4_500;
          for (const id of billed) await child(id, "CONFIRMED", 4_500);
          await boundSettlement({ xeroInvoiceId: null, amountCents: billedCents });
          await prisma.xeroSyncOperation.updateMany({ where: { localId: SETTLEMENT_ID }, data: { requestPayload: { invoices: [], childBookingIds: billed } } });
          const bind = () => {
            hoursLater(1);
            return prisma.$transaction((tx) => bindCreatedGroupSettlementInvoice(tx, { settlementId: SETTLEMENT_ID, attempt: 0, invoice: { id: BOUND_INVOICE, number: "INV-RACE", totalCents: billedCents } }));
          };
          const settlementClock = async () => (await prisma.groupBookingSettlement.findUniqueOrThrow({ where: { id: SETTLEMENT_ID }, select: { updatedAt: true } })).updatedAt.getTime();
          const claimedOn = await settlementClock();
          const settled = await raceBehindLockOne([...claims, bind], claims.length + 1, "The claims and the worker's bind should queue on lock(1).");
          expect(settled.at(-1)).toMatchObject({ status: "fulfilled", value: { abandoned: false } });
          // Unmoved, the row would read as untouched since the claim and the names on the bill would never be asked.
          expect(await settlementClock()).toBeGreaterThan(claimedOn);
          return settled.slice(0, -1);
        }
        const settleWithNewJoiner = (id: string, cents: number) => async () => {
          await child(id, "PAYMENT_PENDING", cents);
          return settleByBankTransfer();
        };
        const invoiceRetry = { status: "rejected", reason: expect.objectContaining({ code: "GROUP_SETTLEMENT_INVOICE_RETRY" }) };
        const onTheInvoice = { source: "INTERNET_BANKING", status: "PENDING", amountCents: 9_000, stripePaymentIntentId: null };

        it("the worker binds the $90.00 invoice after a second bank-transfer press claimed a $20.00 joiner: only that joiner is given back, and paying the invoice settles the other two", async () => {
          expect(await invoiceBoundBetweenTheClaimAndTheRecord([CHILD_A, CHILD_B], [settleWithNewJoiner(CHILD_C, 2_000)])).toEqual([invoiceRetry]);

          expect(await groupMoney()).toMatchObject({ settlement: onTheInvoice, children: ["CONFIRMED", "CONFIRMED", "PAYMENT_PENDING"] });
          await expect(applyGroupSettlementSucceededFromInvoice(BOUND_INVOICE, CLUB_FORMAT_TEST, { collectedCents: 9_000 })).resolves.toMatchObject({ outcome: "settled" });
          expect(await childStatuses()).toEqual(["PAID", "PAID", "PAYMENT_PENDING"]);
        });

        it("the worker binds a $45.00 invoice after two windows have each claimed a joiner of their own: both are given back, and paying the invoice settles the one it bills", async () => {
          expect(await invoiceBoundBetweenTheClaimAndTheRecord([CHILD_A], [settleWithNewJoiner(CHILD_B, 3_000), settleWithNewJoiner(CHILD_C, 2_000)])).toEqual([invoiceRetry, invoiceRetry]);

          expect(await childStatuses()).toEqual(["CONFIRMED", "PAYMENT_PENDING", "PAYMENT_PENDING"]);
          await expect(applyGroupSettlementSucceededFromInvoice(BOUND_INVOICE, CLUB_FORMAT_TEST, { collectedCents: 4_500 })).resolves.toMatchObject({ outcome: "settled" });
          expect(await childStatuses()).toEqual(["PAID", "PAYMENT_PENDING", "PAYMENT_PENDING"]);
        });

        it("the organiser cancels the group before a failed press gives its beds back: its joiners are left to the cancellation", async () => {
          await twoJoinersToSettle({ earlier: false });
          await stripeMakesCardPayments();
          const fail = await pressAboutToFailAtStripe();

          const settled = await raceBehindLockOne([fail], 1, "The undo should queue on lock(1).", async (tx) => {
            await tx.groupBooking.update({ where: { id: GROUP_ID }, data: { status: "CANCELLED" } });
          });

          expect(settled).toEqual([stripeFailed]);
          expect(await childStatuses()).toEqual(["CONFIRMED", "CONFIRMED"]);
        });

        it("the clean-up closes the $90.00 payment a press has read, and Stripe then fails that press: the beds it claimed are given back", async () => {
          await paymentToHandBack();
          await joinedAt(CHILD_A, LONG_AGO);
          await joinedAt(CHILD_B, LONG_AGO);
          hoursLater(49);
          const stripe = await import("@/lib/stripe");
          vi.mocked(stripe.createPaymentIntent).mockRejectedValueOnce(new Error("Stripe is out of reach"));

          const [, press] = await raceBehindLockOne([cleanUp, settleByCard], 2, "The clean-up and the press's claim should both queue on lock(1).");

          expect(press).toEqual(stripeFailed);
          expect(await groupMoney()).toMatchObject({ settlement: { status: "FAILED" }, children: ["PAYMENT_PENDING", "PAYMENT_PENDING"] });
        });

        it.each([
          ["the first press's undo first", true],
          ["the second press's undo first", false],
        ])("two presses fail at Stripe on a lapsed settlement with nothing on it to pay, %s: every bed is given back", async (_label, firstPressFirst) => {
          await twoJoinersToSettle({ earlier: false });
          await prisma.groupBookingSettlement.create({
            data: { id: SETTLEMENT_ID, groupBookingId: GROUP_ID, source: "INTERNET_BANKING", amountCents: 9_000, status: "FAILED", updatedAt: LONG_AGO },
          });
          await stripeMakesCardPayments();
          const failFirst = await pressAboutToFailAtStripe();
          await lateJoinerArrives();
          const failSecond = await pressAboutToFailAtStripe();
          expect(await childStatuses()).toEqual(["CONFIRMED", "CONFIRMED", "CONFIRMED"]);

          const settled = await raceBehindLockOne(firstPressFirst ? [failFirst, failSecond] : [failSecond, failFirst], 2, "Both undos should queue on lock(1).");

          expect(settled).toEqual([stripeFailed, stripeFailed]);
          expect(await childStatuses()).toEqual(["PAYMENT_PENDING", "PAYMENT_PENDING", "PAYMENT_PENDING"]);
        });

        it.each([
          ["the hand-back first", true],
          ["the undo first", false],
        ])("another press is handed the live $90.00 payment as a failed one gives its beds back, %s: the beds stay with the payment, and it settles them", async (_label, handBackFirst) => {
          await paymentToHandBack();
          await prisma.booking.updateMany({ where: { id: { in: [CHILD_A, CHILD_B] } }, data: { status: "PAYMENT_PENDING" } });
          await lateJoinerArrives();
          const fail = await pressAboutToFailAtStripe();
          // The $20.00 joiner leaves, so the $90.00 payment fits again.
          await prisma.booking.update({ where: { id: CHILD_C }, data: { status: "CANCELLED" } });

          const settled = await raceBehindLockOne(handBackFirst ? [settleByCard, fail] : [fail, settleByCard], 2, "The press's claim and the undo should both queue on lock(1).");

          expect(settled[handBackFirst ? 0 : 1]).toEqual(readyToPay(9_000, CARD_INTENT));
          expect(await childStatuses()).toEqual(["CONFIRMED", "CONFIRMED", "CANCELLED"]);
          await expect(captureApplied()).resolves.toMatchObject({ outcome: "settled" });
        });

        it.each([
          ["the undo first", true],
          ["the clean-up first", false],
        ])("a retry fails at Stripe as the clean-up reaches its joiners' second deadline, %s: they are not cancelled, and their clock starts again", async (_label, undoFirst) => {
          await twoJoinersToSettle({ earlier: false });
          await prisma.groupBookingSettlement.create({
            data: { id: SETTLEMENT_ID, groupBookingId: GROUP_ID, source: "STRIPE", status: "FAILED", amountCents: 9_000, stripePaymentIntentId: CARD_INTENT },
          });
          await stripeMakesCardPayments();
          hoursLater(49);
          const fail = await pressAboutToFailAtStripe();

          await raceBehindLockOne(undoFirst ? [fail, cleanUp] : [cleanUp, fail], 2, "The undo and the clean-up should both queue on lock(1).");
          expect(await childStatuses()).toEqual(["PAYMENT_PENDING", "PAYMENT_PENDING"]);

          hoursLater(49 + 47);
          await cleanUp();
          expect(await childStatuses()).toEqual(["PAYMENT_PENDING", "PAYMENT_PENDING"]);
          hoursLater(49 + 49);
          await cleanUp();
          expect(await childStatuses()).toEqual(["CANCELLED", "CANCELLED"]);
        });

        /** A press that stopped dead after claiming A ($45.00) and B ($0.00): beds held, and no settlement at all. */
        async function claimedThenStopped() {
          await child(CHILD_A, "CONFIRMED", 4_500);
          await child(CHILD_B, "CONFIRMED", 0);
          const claimedAt = new Date(FROZEN_TEST_CLOCK_BASE_ISO);
          await joinedAt(CHILD_A, claimedAt);
          await joinedAt(CHILD_B, claimedAt);
        }

        it("the app stops dead between the claim and the payment: the clean-up releases the beds owed for on the usual deadline, and leaves a $0.00 joiner alone", async () => {
          await claimedThenStopped();

          hoursLater(47);
          await cleanUp();
          expect(await childStatuses()).toEqual(["CONFIRMED", "CONFIRMED"]);

          hoursLater(49);
          await expect(cleanUp()).resolves.toMatchObject({ reaped: 1, releasedChildBookings: 1 });
          expect(await childStatuses()).toEqual(["PAYMENT_PENDING", "CONFIRMED"]);
          expect(await settlementRows()).toBe(0);
          await expect(cleanUp()).resolves.toMatchObject({ reaped: 0, releasedChildBookings: 0 });
        });

        /** Midday at the club on the day before, the day of, and the day after its stay's check-in. */
        const DAY_BEFORE = "2027-07-31T00:00:00.000Z";
        const ARRIVAL_DAY = "2027-08-01T00:00:00.000Z";
        const DAY_AFTER = "2027-08-02T00:00:00.000Z";
        const at = (iso: string) => vi.setSystemTime(new Date(iso));

        it.each([
          ["a refunded payment", "the day before arrival", refundedPayment, DAY_BEFORE, false],
          ["a refunded payment", "arrival day", refundedPayment, ARRIVAL_DAY, false],
          ["a refunded payment", "the day after arrival", refundedPayment, DAY_AFTER, true],
          ["no settlement", "the day before arrival", claimedThenStopped, DAY_BEFORE, false],
          ["no settlement", "arrival day", claimedThenStopped, ARRIVAL_DAY, false],
          ["no settlement", "the day after arrival", claimedThenStopped, DAY_AFTER, true],
        ] as const)("the clean-up first reaches a group with %s on %s", async (_population, _day, group, day, kept) => {
          await group();
          const before = await groupMoney().catch(() => null);
          at(day);

          await expect(cleanUp()).resolves.toMatchObject(kept ? { reaped: 0, heldForStartedStay: 1 } : { reaped: 1, heldForStartedStay: 0 });

          expect((await childStatuses())[0]).toBe(kept ? "CONFIRMED" : "PAYMENT_PENDING");
          if (kept) expect(await groupMoney().catch(() => null)).toEqual(before);
        });

        it.each([
          ["arrival day", ARRIVAL_DAY, "CANCELLED"],
          ["the day after arrival", DAY_AFTER, "PAYMENT_PENDING"],
        ])("a refunded group's released joiners reach their own deadline on %s", async (_day, day, status) => {
          await refundedPayment();
          at(DAY_BEFORE);
          await cleanUp();
          expect(await childStatuses()).toEqual(["PAYMENT_PENDING", "PAYMENT_PENDING"]);

          at(day);
          const result = await cleanUp();

          expect(await childStatuses()).toEqual([status, status]);
          expect(result.heldForStartedStay).toBe(status === "CANCELLED" ? 0 : 1);
        });

        it.each([
          ["an abandoned payment", "PENDING"],
          ["a failed one", "FAILED"],
          ["a refunded one", "REFUNDED"],
        ] as const)("a press claims the beds behind %s (%s) once the clean-up is already waiting for the lock: they are kept, and the payment it then starts is not cancelled", async (_label, status) => {
          const cancelled = await twoJoinersToSettle({ earlier: true });
          await prisma.groupBookingSettlement.update({ where: { id: SETTLEMENT_ID }, data: { status } });
          await joinedAt(CHILD_A, LONG_AGO);
          await joinedAt(CHILD_B, LONG_AGO);
          await stripeMakesCardPayments();
          hoursLater(72);

          const [run] = await raceBehindLockOne([cleanUp], 1, "The clean-up should queue on lock(1).", async (tx) => {
            await claimed(tx, CHILD_B);
          });

          expect(run).toMatchObject({ status: "fulfilled", value: { reaped: 0 } });
          expect(await childStatuses()).toEqual(["CONFIRMED", "CONFIRMED"]);
          expect(await Promise.allSettled([settleByCard()])).toEqual([readyToPay(9_000, NEW_INTENT)]);
          expect(cancelled).not.toHaveBeenCalledWith(NEW_INTENT);
        });

        it("a press is waiting for Stripe over an abandoned payment when the clean-up runs: it leaves the group alone", async () => {
          await twoJoinersToSettle({ earlier: false });
          await prisma.groupBookingSettlement.create({
            data: { id: SETTLEMENT_ID, groupBookingId: GROUP_ID, source: "STRIPE", status: "PENDING", amountCents: 4_500, stripePaymentIntentId: CARD_INTENT },
          });
          const stripeSide = await stripeMakesCardPayments();
          hoursLater(72);
          const press = await pressHeldAtStripe(stripeSide);

          await expect(cleanUp()).resolves.toMatchObject({ reaped: 0 });

          expect(await Promise.allSettled([press()])).toEqual([readyToPay(9_000, NEW_INTENT)]);
          expect(await childStatuses()).toEqual(["CONFIRMED", "CONFIRMED"]);
        });

        it("a payment is recorded as the clean-up reaches a group with none: the beds stay with the payment", async () => {
          await claimedThenStopped();
          const stripeSide = await stripeMakesCardPayments();
          hoursLater(49);
          const press = await pressHeldAtStripe(stripeSide);

          const settled = await raceBehindLockOne([press, cleanUp], 2, "The attach and the clean-up should both queue on lock(1).");

          expect(settled[0]).toEqual(readyToPay(4_500, NEW_INTENT));
          expect(await groupMoney()).toMatchObject({ settlement: openPayment(4_500, NEW_INTENT), children: ["CONFIRMED", "CONFIRMED"] });
        });

        it("the clean-up reaches a group with no settlement before a payment is recorded: the beds go, the press is given no payment, and the next one claims them again", async () => {
          await claimedThenStopped();
          await everyPaymentReadsAsUnpaid();
          const stripeSide = await stripeMakesCardPayments();
          hoursLater(49);
          const press = await pressHeldAtStripe(stripeSide);

          const settled = await raceBehindLockOne([cleanUp, press], 2, "The clean-up and the attach should both queue on lock(1).");

          expect(settled[1]).toEqual(refusedWith("GROUP_SETTLEMENT_TOTAL_CHANGED"));
          expect(await childStatuses()).toEqual(["PAYMENT_PENDING", "CONFIRMED"]);
          expect(await Promise.allSettled([settleByCard()])).toEqual([readyToPay(4_500, NEW_INTENT)]);
          expect(await childStatuses()).toEqual(["CONFIRMED", "CONFIRMED"]);
        });

        it("a bed is claimed again as the clean-up reaches a group with no payment: its clock has restarted, so it is kept", async () => {
          await claimedThenStopped();
          hoursLater(49);
          await raceBehindLockOne([cleanUp], 1, "The clean-up should queue on lock(1).", async (tx) => {
            await claimed(tx, CHILD_A);
          });
          expect(await childStatuses()).toEqual(["CONFIRMED", "CONFIRMED"]);
        });

        it.each([
          ["a failed one", "FAILED", "the payment first", true],
          ["a failed one", "FAILED", "the clean-up first", false],
          ["a refunded one", "REFUNDED", "the payment first", true],
          ["a refunded one", "REFUNDED", "the clean-up first", false],
        ] as const)("a new payment replaces %s (%s) as the clean-up reaches it, %s: the beds are kept and the new payment is not cancelled", async (_label, status, _order, paymentFirst) => {
          await twoJoinersToSettle({ earlier: false });
          const cancelled = vi.mocked((await import("@/lib/stripe")).cancelPaymentIntentIfCancellable);
          await prisma.groupBookingSettlement.create({
            data: { id: SETTLEMENT_ID, groupBookingId: GROUP_ID, source: "STRIPE", status, amountCents: 4_500, stripePaymentIntentId: CARD_INTENT },
          });
          const stripeSide = await stripeMakesCardPayments();
          hoursLater(72);
          const press = await pressHeldAtStripe(stripeSide);

          const settled = await raceBehindLockOne(paymentFirst ? [press, cleanUp] : [cleanUp, press], 2, "The attach and the clean-up should both queue on lock(1).");

          expect(settled[paymentFirst ? 0 : 1]).toEqual(readyToPay(9_000, NEW_INTENT));
          expect(settled[paymentFirst ? 1 : 0]).toMatchObject({ status: "fulfilled", value: { reaped: 0 } });
          expect(await groupMoney()).toMatchObject({ settlement: openPayment(9_000, NEW_INTENT), children: ["CONFIRMED", "CONFIRMED"] });
          expect(cancelled).not.toHaveBeenCalledWith(NEW_INTENT);
        });

        it("the clean-up releases the group as a press waits to be handed its outstanding $90.00 payment: a new payment is started, never the one being cancelled", async () => {
          await paymentToHandBack();
          await joinedAt(CHILD_A, LONG_AGO);
          await joinedAt(CHILD_B, LONG_AGO);
          const cancelled = vi.mocked((await import("@/lib/stripe")).cancelPaymentIntentIfCancellable);
          hoursLater(49);

          const settled = await raceBehindLockOne([cleanUp, settleByCard], 2, "The clean-up and the press's claim should both queue on lock(1).");

          expect(settled[0]).toMatchObject({ status: "fulfilled", value: { reaped: 1 } });
          expect(settled[1]).toEqual(readyToPay(9_000, NEW_INTENT));
          expect(cancelled).toHaveBeenCalledWith(CARD_INTENT);
          expect(cancelled).not.toHaveBeenCalledWith(NEW_INTENT);
          expect(await groupMoney()).toMatchObject({ settlement: openPayment(9_000, NEW_INTENT), children: ["CONFIRMED", "CONFIRMED"] });
        });

        it("another tab replaces the outstanding $90.00 payment after this press read it: the dropped payment is not handed back", async () => {
          await paymentToHandBack();
          const settled = await raceBehindLockOne([settleByCard], 1, "The press's claim should queue on lock(1).", async (tx) => {
            await tx.groupBookingSettlement.update({ where: { id: SETTLEMENT_ID }, data: { stripePaymentIntentId: "pi_race_3642_other_tab" } });
          });
          expect(settled).toEqual([refusedWith("GROUP_SETTLEMENT_CARD_PAYMENT_STARTED")]);
          expect((await groupMoney()).settlement).toEqual(openPayment(9_000, "pi_race_3642_other_tab"));
        });

        it("the outstanding $90.00 payment is taken and refunded after this press read it: a new payment is started instead", async () => {
          await paymentToHandBack();
          const settled = await raceBehindLockOne(
            [() => markGroupSettlementIntentRefunded(CARD_INTENT), settleByCard],
            2,
            "The refund and the press's claim should both queue on lock(1).",
          );
          expect(settled[1]).toEqual(readyToPay(9_000, NEW_INTENT));
          expect((await groupMoney()).settlement).toEqual(openPayment(9_000, NEW_INTENT));
        });

        it("another tab has claimed a $20.00 joiner this press never listed: the $90.00 payment is not handed back, and it is left alone for when the joiner is given back", async () => {
          const { keys } = await paymentToHandBack();
          const settled = await raceBehindLockOne([settleByCard], 1, "The press's claim should queue on lock(1).", async (tx) => {
            await tx.booking.create({
              data: {
                id: CHILD_C, memberId: ORGANISER_ID, lodgeId: LODGE_ID, checkIn: CHECK_IN, checkOut: CHECK_OUT, status: "CONFIRMED",
                parentBookingId: ORGANISER_BOOKING_ID, organiserSettled: true, totalPriceCents: 2_000, finalPriceCents: 2_000,
              },
            });
          });
          expect(settled).toEqual([refusedWith("GROUP_SETTLEMENT_TOTAL_CHANGED")]);
          expect(keys).toEqual([]);
          expect(await groupMoney()).toMatchObject({ settlement: openPayment(9_000, CARD_INTENT), children: ["CONFIRMED", "CONFIRMED", "CONFIRMED"] });
        });

        describe("ALP-1144: someone who joins late, a payment handed back near the deadline, a bill about to be raised, and the groups Stuck States counts", () => {
          const settlementClock = async () => (await prisma.groupBookingSettlement.findUniqueOrThrow({ where: { groupBookingId: GROUP_ID }, select: { updatedAt: true } })).updatedAt.getTime();
          const joins = (db: Pick<PrismaClient, "booking">, id: string, cents: number) =>
            db.booking.create({
              data: {
                id, memberId: ORGANISER_ID, lodgeId: LODGE_ID, checkIn: CHECK_IN, checkOut: CHECK_OUT, status: "PAYMENT_PENDING",
                parentBookingId: ORGANISER_BOOKING_ID, organiserSettled: true, totalPriceCents: cents, finalPriceCents: cents,
                createdAt: new Date(), updatedAt: new Date(),
              },
            });

          /** A and B released long ago, on a $90.00 payment that failed. */
          async function paymentFailedLongAgo() {
            await child(CHILD_A, "PAYMENT_PENDING", 4_500);
            await child(CHILD_B, "PAYMENT_PENDING", 4_500);
            await joinedAt(CHILD_A, LONG_AGO);
            await joinedAt(CHILD_B, LONG_AGO);
            await prisma.groupBookingSettlement.create({
              data: { id: SETTLEMENT_ID, groupBookingId: GROUP_ID, source: "STRIPE", status: "FAILED", amountCents: 9_000, stripePaymentIntentId: CARD_INTENT, updatedAt: LONG_AGO },
            });
          }

          it("someone joins a group whose payment failed long ago as the clean-up waits to expire it: the older joiners are cancelled, and the new one has the usual time of their own", async () => {
            await paymentFailedLongAgo();

            const [run] = await raceBehindLockOne([cleanUp], 1, "The clean-up should queue on lock(1).", async (tx) => {
              await joins(tx, CHILD_C, 2_000);
            });
            expect(run).toMatchObject({ status: "fulfilled", value: { cancelledChildBookings: 2 } });
            expect(await childStatuses()).toEqual(["CANCELLED", "CANCELLED", "PAYMENT_PENDING"]);

            hoursLater(47);
            await cleanUp();
            expect(await childStatuses()).toEqual(["CANCELLED", "CANCELLED", "PAYMENT_PENDING"]);
            hoursLater(49);
            await cleanUp();
            expect(await childStatuses()).toEqual(["CANCELLED", "CANCELLED", "CANCELLED"]);
          });

          /** A and B on a $90.00 payment an hour from its deadline, their beds claimed when it was started. */
          async function anHourBeforeTheDeadline() {
            const stripeSide = await paymentToHandBack();
            await joinedAt(CHILD_A, LONG_AGO);
            await joinedAt(CHILD_B, LONG_AGO);
            hoursLater(47);
            return stripeSide;
          }

          it("the organiser is handed the $90.00 payment an hour before the deadline: the beds stay two hours more, the payment is not cancelled, and it settles the group", async () => {
            const { keys } = await anHourBeforeTheDeadline();
            const cancelled = vi.mocked((await import("@/lib/stripe")).cancelPaymentIntentIfCancellable);
            const startedOn = await settlementClock();
            expect(await Promise.allSettled([settleByCard()])).toEqual([readyToPay(9_000, CARD_INTENT)]);

            hoursLater(48.5);
            await expect(cleanUp()).resolves.toMatchObject({ reaped: 0 });

            expect(cancelled).not.toHaveBeenCalled();
            expect(keys).toEqual([]);
            // The same attempt: a new payment's key would not move with a hand-back.
            expect(await settlementClock()).toBe(startedOn);
            await expect(captureApplied()).resolves.toMatchObject({ outcome: "settled" });
            expect(await childStatuses()).toEqual(["PAID", "PAID"]);
          });

          it("the organiser asks for the payment again every half hour: the beds are still released two hours after the deadline", async () => {
            await anHourBeforeTheDeadline();
            for (const hours of [47, 47.5, 48, 48.5, 49, 49.5]) {
              hoursLater(hours);
              expect(await Promise.allSettled([settleByCard()])).toEqual([readyToPay(9_000, CARD_INTENT)]);
              await expect(cleanUp()).resolves.toMatchObject({ reaped: 0 });
            }

            hoursLater(50);
            await expect(cleanUp()).resolves.toMatchObject({ reaped: 1, releasedChildBookings: 2 });
            expect(await childStatuses()).toEqual(["PAYMENT_PENDING", "PAYMENT_PENDING"]);
          });

          it("the payment is handed back a day before the deadline: the deadline is not moved", async () => {
            await anHourBeforeTheDeadline();
            hoursLater(24);
            expect(await Promise.allSettled([settleByCard()])).toEqual([readyToPay(9_000, CARD_INTENT)]);
            hoursLater(48.5);
            await expect(cleanUp()).resolves.toMatchObject({ reaped: 1 });
          });

          it("the press is handed the payment just before the clean-up reaches the group: the beds and the payment are left alone", async () => {
            await anHourBeforeTheDeadline();
            const cancelled = vi.mocked((await import("@/lib/stripe")).cancelPaymentIntentIfCancellable);
            hoursLater(49);

            const settled = await raceBehindLockOne([settleByCard, cleanUp], 2, "The press's claim and the clean-up should both queue on lock(1).");

            expect(settled[0]).toEqual(readyToPay(9_000, CARD_INTENT));
            expect(settled[1]).toMatchObject({ status: "fulfilled", value: { reaped: 0 } });
            expect(cancelled).not.toHaveBeenCalled();
            expect(await groupMoney()).toMatchObject({ settlement: openPayment(9_000, CARD_INTENT), children: ["CONFIRMED", "CONFIRMED"] });
          });

          /** A guest at the joiner's whole price, so the worker's lines add up to it. */
          const billable = (bookingId: string, cents: number, db: Pick<PrismaClient, "bookingGuest"> = prisma) =>
            db.bookingGuest.create({
              data: { bookingId, firstName: "Group", lastName: "Joiner", ageTier: "ADULT", isMember: false, stayStart: CHECK_IN, stayEnd: CHECK_OUT, priceCents: cents },
            });

          /** The group's settlement: the fixture's, or the one a press made. */
          const settlementId = async () => (await prisma.groupBookingSettlement.findUniqueOrThrow({ where: { groupBookingId: GROUP_ID }, select: { id: true } })).id;
          const createRow = async () => prisma.xeroSyncOperation.findFirstOrThrow({ where: { correlationKey: groupSettlementInvoiceCreateKey(await settlementId(), 0) } });

          /** A on a $45.00 invoice the outbox has yet to raise. */
          async function invoiceQueuedForTheFirstJoiner() {
            await child(CHILD_A, "CONFIRMED", 4_500);
            await billable(CHILD_A, 4_500);
            await boundSettlement({ xeroInvoiceId: null, amountCents: 4_500 });
            await prisma.xeroSyncOperation.update({ where: { id: (await createRow()).id }, data: { status: "PENDING" } });
          }

          /** The real worker on the claimed CREATE row, with `beforeContact` run once it has built the invoice's lines. */
          async function workerReadyToRun(beforeContact: () => Promise<void> = async () => undefined) {
            const claimed = await prisma.xeroSyncOperation.update({ where: { id: (await createRow()).id }, data: { status: "RUNNING", startedAt: new Date() } });
            const billFor = await settlementId();
            const [client, contacts, worker] = await Promise.all([import("@/lib/xero-api-client"), import("@/lib/xero-contacts"), import("@/lib/xero-group-settlement-invoices")]);
            const createInvoices = vi.fn().mockResolvedValue({ body: { invoices: [{ invoiceID: BOUND_INVOICE, invoiceNumber: "INV-RACE", total: 45 }] } });
            vi.spyOn(client, "getAuthenticatedXeroClient").mockResolvedValue({ xero: { accountingApi: { createInvoices } }, tenantId: "tenant-race" } as never);
            // The write gate asks which Xero organisation this is, and the race database has none.
            vi.spyOn(client, "callXeroApi").mockImplementation((async (call: () => Promise<unknown>) => call()) as never);
            vi.spyOn(contacts, "findOrCreateXeroContact").mockImplementation((async () => {
              await beforeContact();
              return "contact-race-3642";
            }) as never);
            const start = () => worker.createXeroInvoiceForGroupSettlement(billFor, { syncOperation: { id: claimed.id, startedAt: claimed.startedAt } as never });
            return { createInvoices, start };
          }

          /** The same worker, held there before it asks Xero for anything. */
          async function workerHeldWithItsLinesBuilt() {
            const reached = deferred();
            const answer = deferred();
            const { createInvoices, start } = await workerReadyToRun(async () => {
              reached.resolve();
              await answer.promise;
            });
            const run = start();
            run.catch(() => undefined);
            await Promise.race([reached.promise, run]);
            return async () => {
              answer.resolve();
              await run.catch(() => undefined);
              return createInvoices;
            };
          }

          const leaves = (id: string, alongside?: (tx: Pick<PrismaClient, "bookingGuest">) => Promise<unknown>) => () =>
            prisma.$transaction(async (tx) => {
              await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
              await alongside?.(tx);
              await tx.booking.update({ where: { id }, data: { status: "CANCELLED" } });
            });

          /**
           * A has left the group. A bank-transfer press claims B at $45.00 and C at
           * $20.00, and C leaves before the press asks for its invoice, so it is
           * refused with B's $45.00 confirmed: the very total A's invoice is for.
           */
          async function pressRefusedAtTheInvoicesOwnTotal() {
            await leaves(CHILD_A)();
            await child(CHILD_B, "PAYMENT_PENDING", 4_500);
            const [press, left] = await raceBehindLockOne([settleWithNewJoiner(CHILD_C, 2_000), leaves(CHILD_C)], 2, "The press's claim and the departure should both queue on lock(1).");
            expect(press).toEqual(refusedWith("GROUP_SETTLEMENT_TOTAL_CHANGED"));
            expect(left).toMatchObject({ status: "fulfilled" });
          }

          it("a bank-transfer press fails once the worker has built an invoice of the same total for someone else: its joiner is not on that invoice, so they are given back", async () => {
            await invoiceQueuedForTheFirstJoiner();
            const letItRaise = await workerHeldWithItsLinesBuilt();
            await pressRefusedAtTheInvoicesOwnTotal();

            expect(await childStatuses()).toEqual(["CANCELLED", "PAYMENT_PENDING", "CANCELLED"]);
            expect(await letItRaise()).toHaveBeenCalledTimes(1);
            expect((await createRow()).requestPayload).toMatchObject({ childBookingIds: [CHILD_A] });
          });

          it("the same press while the invoice is only queued: it will bill whoever is confirmed, so the joiner keeps their bed and is the one it bills", async () => {
            await invoiceQueuedForTheFirstJoiner();
            await pressRefusedAtTheInvoicesOwnTotal();
            expect(await childStatuses()).toEqual(["CANCELLED", "CONFIRMED", "CANCELLED"]);

            await billable(CHILD_B, 4_500);
            const letItRaise = await workerHeldWithItsLinesBuilt();
            expect(await letItRaise()).toHaveBeenCalledTimes(1);
            expect((await createRow()).requestPayload).toMatchObject({ childBookingIds: [CHILD_B] });
          });

          it("the worker starts between that press's claim and its refusal, on a row an earlier run named A on: the joiner is given back, and is not billed", async () => {
            await invoiceQueuedForTheFirstJoiner();
            const queued = await createRow();
            await prisma.xeroSyncOperation.update({ where: { id: queued.id }, data: { requestPayload: { ...(queued.requestPayload as object), namedChildBookingIds: [CHILD_A], namedByRunStartedAt: "2026-06-30T00:00:00.000Z", childBookingIds: [CHILD_A] } } });
            await leaves(CHILD_A)();
            await child(CHILD_B, "PAYMENT_PENDING", 4_500);
            const { createInvoices, start } = await workerReadyToRun();
            // The worker reads the joiners for its lines once C has left, so they total its $45.00 again.
            const tax = await import("@/lib/xero-tax-anchors");
            const taxOf = tax.resolveXeroTaxRendering;
            vi.spyOn(tax, "resolveXeroTaxRendering").mockImplementation(async (anchor) => {
              await vi.waitFor(async () => expect((await prisma.booking.findUniqueOrThrow({ where: { id: CHILD_C } })).status).toBe("CANCELLED"), { timeout: 10_000, interval: 2 });
              return taxOf(anchor);
            });

            const [press, raised] = await raceBehindLockOne([settleWithNewJoiner(CHILD_C, 2_000), start, leaves(CHILD_C, (tx) => billable(CHILD_B, 4_500, tx))], 3, "The press's claim, the worker's fence and the departure should queue on lock(1) in turn.");
            expect(press).toEqual(refusedWith("GROUP_SETTLEMENT_TOTAL_CHANGED"));
            expect(raised).toMatchObject({ status: "rejected" });
            expect(createInvoices).not.toHaveBeenCalled();
            expect(await childStatuses()).toEqual(["CANCELLED", "PAYMENT_PENDING", "CANCELLED"]);
          });

          /** The run on that row stalled. An officer marked it failed and retried it, B took A's place at the same total, and a later run is about to bill B. */
          async function laterRunAboutToBillB(queued: Awaited<ReturnType<typeof createRow>>) {
            vi.setSystemTime(new Date(Date.now() + 16 * 60_000));
            await prisma.xeroSyncOperation.update({ where: { id: queued.id }, data: { status: "PENDING", startedAt: null, requestPayload: queued.requestPayload as object } });
            await leaves(CHILD_A)();
            await child(CHILD_B, "CONFIRMED", 4_500);
            await billable(CHILD_B, 4_500);
            const raises = await workerHeldWithItsLinesBuilt();
            const named = (await createRow()).requestPayload;
            expect(named).toMatchObject({ namedChildBookingIds: [CHILD_B] });
            return { raises, named };
          }

          it("a run that stalled with A's lines built, on a row a later run now bills B from: it writes nothing over B and asks Xero for nothing", async () => {
            await invoiceQueuedForTheFirstJoiner();
            const queued = await createRow();
            const stalledRunWakes = await workerHeldWithItsLinesBuilt();
            const { raises, named } = await laterRunAboutToBillB(queued);

            expect(await stalledRunWakes()).not.toHaveBeenCalled();
            expect((await createRow()).requestPayload).toEqual(named);
            expect(await raises()).toHaveBeenCalledTimes(1);
            expect((await createRow()).requestPayload).toMatchObject({ childBookingIds: [CHILD_B] });
          });

          it("the same when it stalled replacing a contact Xero had refused: it does not ask again", async () => {
            await invoiceQueuedForTheFirstJoiner();
            const queued = await createRow();
            const contacts = await import("@/lib/xero-contacts");
            const [replacing, replaced] = [deferred(), deferred()];
            const repair = contacts.retryXeroWriteWithContactRepair;
            const held = vi.spyOn(contacts, "retryXeroWriteWithContactRepair").mockImplementation(((options: Parameters<typeof repair>[0]) =>
              repair({ ...options, repairContactLink: async () => { replacing.resolve(); await replaced.promise; return "contact-replaced"; } })) as never);
            const { createInvoices, start } = await workerReadyToRun();
            createInvoices.mockRejectedValueOnce(Object.assign(new Error("The contact could not be found"), { response: { statusCode: 400 } }));
            const stalled = start();
            stalled.catch(() => undefined);
            await Promise.race([replacing.promise, stalled]);
            expect((await createRow()).requestPayload).toMatchObject({ childBookingIds: [CHILD_A] });
            held.mockRestore();
            const { raises, named } = await laterRunAboutToBillB(queued);

            replaced.resolve();
            await expect(stalled).rejects.toThrow("no longer holds its invoice request");
            expect(createInvoices).toHaveBeenCalledTimes(1);
            expect((await createRow()).requestPayload).toEqual(named);
            expect(await raises()).toHaveBeenCalledTimes(1);
            expect((await createRow()).requestPayload).toMatchObject({ childBookingIds: [CHILD_B] });
          });

          /** A and B claimed by a card press now waiting for Stripe to fail it, then asked for by bank transfer in a second window. */
          async function cardPressAboutToFailBesideABankTransfer() {
            await twoJoinersToSettle({ earlier: false });
            await stripeMakesCardPayments();
            const fail = await pressAboutToFailAtStripe();
            await expect(settleByBankTransfer()).resolves.toMatchObject({ outcome: "invoice_sent", amountCents: 9_000 });
            return fail;
          }

          it("a card press fails once the worker has started another window's $90.00 bank transfer, and a third window's new $20.00 joiner means it names nobody: all three keep their beds, and the third is invoiced $110.00", async () => {
            const fail = await cardPressAboutToFailBesideABankTransfer();
            const { createInvoices, start } = await workerReadyToRun();

            const [third, raised, failed] = await raceBehindLockOne([settleWithNewJoiner(CHILD_C, 2_000), start, fail], 3, "The third window's claim, the worker's fence and the undo should queue on lock(1) in turn.");

            expect(failed).toEqual(stripeFailed);
            expect(await childStatuses()).toEqual(["CONFIRMED", "CONFIRMED", "CONFIRMED"]);
            expect(third).toMatchObject({ status: "fulfilled", value: { outcome: "invoice_sent", amountCents: 11_000 } });
            expect(raised).toMatchObject({ status: "rejected" });
            expect(createInvoices).not.toHaveBeenCalled();
          });

          it("the same with two windows, when a joiner leaves before the worker starts: the other keeps their bed, and asking again invoices $45.00", async () => {
            const fail = await cardPressAboutToFailBesideABankTransfer();
            const { createInvoices, start } = await workerReadyToRun();

            const [, raised, failed] = await raceBehindLockOne([leaves(CHILD_B), start, fail], 3, "The departure, the worker's fence and the undo should queue on lock(1) in turn.");

            expect(failed).toEqual(stripeFailed);
            expect(raised).toMatchObject({ status: "rejected" });
            expect(createInvoices).not.toHaveBeenCalled();
            expect(await childStatuses()).toEqual(["CONFIRMED", "CANCELLED"]);
            await expect(settleByBankTransfer()).resolves.toMatchObject({ outcome: "invoice_sent", amountCents: 4_500 });
          });

          it.each([
            ["lists as billed", {}],
            ["named", { namedChildBookingIds: [CHILD_A], namedByRunStartedAt: "2026-06-30T00:00:00.000Z" }],
          ])("an old worker is starting again on a row whose earlier run %s a joiner who has left: the press's own joiner of the same total keeps their bed", async (_label, names) => {
            await invoiceQueuedForTheFirstJoiner();
            // As a run that Xero made to wait leaves it, claimed again by main's worker, which names nobody before it writes its request.
            const queued = await createRow();
            const requestPayload = { ...(queued.requestPayload as object), ...names, childBookingIds: [CHILD_A] };
            await prisma.xeroSyncOperation.update({ where: { id: queued.id }, data: { status: "RUNNING", startedAt: new Date(), requestPayload } });

            await pressRefusedAtTheInvoicesOwnTotal();

            expect(await childStatuses()).toEqual(["CANCELLED", "CONFIRMED", "CANCELLED"]);
          });

          /** What Stuck States counts, read by the dashboard's own query on this database. */
          async function countedOverdue() {
            const [{ getPaymentSignals }, { clubTodayForStartedStay }] = await Promise.all([import("@/lib/stuck-state-payment-signals"), import("@/lib/club-today-for-started-stay")]);
            const { counts } = await getPaymentSignals(
              { db: prisma, loadClubToday: clubTodayForStartedStay, listDeadCardRefundOperationIds: async () => new Set<string>(), loadDetailFormat: () => Promise.reject(new Error("no rows were asked for")) } as never,
              new Date(),
              false,
            );
            return counts.staleSettlements;
          }

          const handedBackNearTheDeadline = async () => {
            await anHourBeforeTheDeadline();
            await settleByCard();
          };
          const claimedAgainMomentsAgo = async () => {
            await twoJoinersToSettle({ earlier: true });
            await prisma.groupBookingSettlement.update({ where: { id: SETTLEMENT_ID }, data: { status: "FAILED" } });
            await joinedAt(CHILD_A, LONG_AGO);
            hoursLater(71);
            await claimed(prisma, CHILD_B);
          };
          const joinedAFailedGroup = async () => {
            await joins(prisma, CHILD_C, 2_000);
            await prisma.groupBookingSettlement.create({
              data: { id: SETTLEMENT_ID, groupBookingId: GROUP_ID, source: "STRIPE", status: "FAILED", amountCents: 9_000, stripePaymentIntentId: CARD_INTENT, updatedAt: LONG_AGO },
            });
          };
          const failedWithNobodyLeft = async () => {
            await paymentFailedLongAgo();
            await prisma.booking.updateMany({ where: { id: { in: [CHILD_A, CHILD_B] } }, data: { status: "CANCELLED" } });
          };
          const failedWithBedsHeld = async () => {
            await paymentFailedLongAgo();
            await prisma.booking.updateMany({ where: { id: { in: [CHILD_A, CHILD_B] } }, data: { status: "CONFIRMED", updatedAt: LONG_AGO } });
          };
          /** Released before #3642, which left its invoice in place for the clean-up to retire. */
          const oldInvoiceLeftBehind = async () => {
            await boundSettlement({ xeroInvoiceId: BOUND_INVOICE, amountCents: 9_000 });
            await prisma.groupBookingSettlement.update({ where: { id: SETTLEMENT_ID }, data: { status: "FAILED", updatedAt: LONG_AGO } });
          };
          const openPaymentWithNobodyLeft = async () => {
            await cardPaymentStillOpen({ lateJoiner: false });
            await prisma.booking.updateMany({ where: { id: { in: [CHILD_A, CHILD_B] } }, data: { status: "CANCELLED" } });
          };
          const refundedAndReleased = async () => {
            await refundedPayment();
            hoursLater(49);
            await cleanUp();
          };
          /** ALP-1350: A's time is up and their review waits for an officer; nobody else is left. */
          const failedWithAReviewOpen = async () => {
            await paymentFailedLongAgo();
            await prisma.booking.update({ where: { id: CHILD_B }, data: { status: "CANCELLED" } });
            await prisma.booking.update({ where: { id: CHILD_A }, data: { adminReviewStatus: "PENDING" } });
          };
          const hoursIn = (hours: number) => () => hoursLater(hours);
          /** Everything a run can act on: the joiners, and the settlement's payment and invoice. */
          const bedsAndBill = async () =>
            JSON.stringify([
              await childStatuses(),
              await prisma.groupBookingSettlement.findUnique({ where: { groupBookingId: GROUP_ID }, select: { status: true, stripePaymentIntentId: true, xeroInvoiceId: true } }),
            ]);

          it.each([
            ["beds claimed with no settlement, before the deadline", claimedThenStopped, hoursIn(47), "nothing"],
            ["beds claimed with no settlement, past the deadline", claimedThenStopped, hoursIn(49), "work"],
            ["beds claimed with no settlement, the day after arrival", claimedThenStopped, () => at(DAY_AFTER), "kept"],
            ["a failed payment with nobody left on it", failedWithNobodyLeft, hoursIn(49), "nothing"],
            ["a failed payment with joiners whose time is up", paymentFailedLongAgo, hoursIn(0), "work"],
            ["a failed payment whose joiners hold beds, the day after arrival", failedWithBedsHeld, () => at(DAY_AFTER), "work"],
            ["a failed payment whose released joiners' time is up, the day after arrival", paymentFailedLongAgo, () => at(DAY_AFTER), "work"],
            ["a failed payment whose joiner's time is up while their review waits for an officer", failedWithAReviewOpen, hoursIn(0), "nothing"],
            ["the same joiner the day after arrival, their review still not answered", failedWithAReviewOpen, () => at(DAY_AFTER), "work"],
            ["a failed bank transfer with nobody left and an old invoice to retire", oldInvoiceLeftBehind, hoursIn(0), "work"],
            ["an open payment with nobody left, before the deadline", openPaymentWithNobodyLeft, hoursIn(47), "nothing"],
            ["an open payment with nobody left, past the deadline", openPaymentWithNobodyLeft, hoursIn(49), "work"],
            ["a failed payment someone has just joined", joinedAFailedGroup, hoursIn(47), "nothing"],
            ["a failed payment someone joined two days ago", joinedAFailedGroup, hoursIn(49), "work"],
            ["a failed payment whose joiner was claimed again moments ago", claimedAgainMomentsAgo, hoursIn(72), "nothing"],
            ["a payment handed back near its deadline", handedBackNearTheDeadline, hoursIn(48.5), "nothing"],
            ["the same payment two hours past its deadline", handedBackNearTheDeadline, hoursIn(50), "work"],
            ["a refunded payment whose joiners hold beds", refundedPayment, hoursIn(49), "work"],
            ["a refunded payment whose joiners hold beds, the day after arrival", refundedPayment, () => at(DAY_AFTER), "kept"],
            ["a refunded payment whose released joiners still have time", refundedAndReleased, hoursIn(72), "nothing"],
            ["a refunded payment whose released joiners' time is up", refundedAndReleased, hoursIn(120), "work"],
          ] as const)("Stuck States counts what the clean-up then acts on, or keeps for a person: %s", async (_group, group, when, expected) => {
            await group();
            when();
            const counted = await countedOverdue();
            const before = await bedsAndBill();
            const run = await cleanUp();

            expect(counted).toBe(expected === "nothing" ? 0 : 1);
            expect(run.heldForStartedStay).toBe(expected === "kept" ? 1 : 0);
            expect((await bedsAndBill()) !== before).toBe(expected === "work");
            expect(await countedOverdue()).toBe(expected === "kept" ? 1 : 0);
          });

          describe("ALP-1164: a joiner's booking is saved, and the clean-up's waits run on from the last thing that moved the joiner on", () => {
            type Step = () => Promise<unknown>;
            /** What happens, the group it happens in and at which hour, and the hour the clean-up then acts and what it leaves. */
            type WaitCase = [what: string, group: Step, happensAt: number, happens: Step, dueAt: number, after: string[]];
            const savesArrivalTime = (id: string): Step => () => prisma.booking.update({ where: { id }, data: { expectedArrivalTime: "18:30", updatedAt: new Date() } });
            /** As a joiner stood before the column was added. */
            const notStampedYet = (id: string, updatedAt: Date) => placedInTheGroup(id, { updatedAt, groupPlaceSince: null });
            const claimedBeforeTheRelease = async () => {
              await claimedThenStopped();
              await notStampedYet(CHILD_A, new Date(FROZEN_TEST_CLOCK_BASE_ISO));
            };
            const releasedBeforeTheRelease = async () => {
              await paymentFailedLongAgo();
              await notStampedYet(CHILD_A, LONG_AGO);
              await notStampedYet(CHILD_B, LONG_AGO);
            };
            const costs = (id: string, finalPriceCents: number): Step => () => prisma.booking.update({ where: { id }, data: { finalPriceCents, updatedAt: new Date() } });
            const namesTheTime: Step = () => prisma.booking.update({ where: { id: CHILD_A }, data: { groupPlaceSince: new Date(), updatedAt: new Date() } });
            const onlyAFreeJoinerClaimed = async () => {
              await child(CHILD_A, "CONFIRMED", 0);
              await joinedAt(CHILD_A, new Date(FROZEN_TEST_CLOCK_BASE_ISO));
            };
            const freeJoinerBehindAFailedPayment = async () => {
              await onlyAFreeJoinerClaimed();
              await prisma.groupBookingSettlement.create({
                data: { id: SETTLEMENT_ID, groupBookingId: GROUP_ID, source: "STRIPE", status: "FAILED", amountCents: 9_000, stripePaymentIntentId: CARD_INTENT, updatedAt: LONG_AGO },
              });
            };
            const anotherJoinerClaimed = async () => {
              await joins(prisma, CHILD_C, 2_000);
              await claimed(prisma, CHILD_C);
            };
            /** A given back long ago, with nobody else left waiting. */
            const oneJoinerWaiting = async () => {
              await paymentFailedLongAgo();
              await prisma.booking.update({ where: { id: CHILD_B }, data: { status: "CANCELLED" } });
            };
            const waitingForAnOfficer = async () => {
              await oneJoinerWaiting();
              await prisma.booking.update({ where: { id: CHILD_A }, data: { status: "AWAITING_REVIEW", adminReviewStatus: "PENDING", updatedAt: LONG_AGO } });
            };
            const flagged = () => prisma.booking.update({ where: { id: CHILD_A }, data: { adminReviewStatus: "PENDING" } });
            /** Flagged for an officer by an edit while confirmed, then given back before the answer. */
            const flaggedThenGivenBack = async () => {
              await oneJoinerWaiting();
              await flagged();
            };
            const flaggedWhileConfirmed = async () => {
              await claimedThenStopped();
              await flagged();
            };
            /** The approval of a booking that was not parked for review: it keeps its status. */
            const approvedWhereTheyStand: Step = () => prisma.booking.update({ where: { id: CHILD_A }, data: { adminReviewStatus: "APPROVED", updatedAt: new Date() } });
            /** An officer's capacity hold, as its route places and releases it. */
            const holds = (adminCapacityHoldAt: () => Date | null): Step => () =>
              prisma.booking.update({
                where: { id: CHILD_A },
                data: { adminCapacityHoldAt: adminCapacityHoldAt(), adminCapacityHoldByMemberId: adminCapacityHoldAt() && ORGANISER_ID, updatedAt: new Date() },
              });
            const placesAHold = holds(() => new Date());
            const releasesTheHold = holds(() => null);
            const heldByAnOfficer = async () => {
              await oneJoinerWaiting();
              await placesAHold();
            };
            const waitingForAFreePlace = async () => {
              await oneJoinerWaiting();
              await prisma.booking.update({ where: { id: CHILD_A }, data: { finalPriceCents: 0 } });
            };
            const changesDates: Step = () => prisma.booking.update({ where: { id: CHILD_A }, data: { checkOut: new Date(CHECK_OUT.getTime() + 86_400_000), finalPriceCents: 9_000, updatedAt: new Date() } });
            const approved: Step = () => prisma.booking.update({ where: { id: CHILD_A }, data: { status: "PAYMENT_PENDING", adminReviewStatus: "APPROVED", updatedAt: new Date() } });

            it.each<WaitCase>([
              ["an arrival time saved an hour before the deadline, on beds claimed with no settlement", claimedThenStopped, 47, savesArrivalTime(CHILD_A), 48, ["PAYMENT_PENDING", "CONFIRMED"]],
              ["an arrival time saved an hour before the deadline, on beds behind an open payment", anHourBeforeTheDeadline, 47, savesArrivalTime(CHILD_A), 48, ["PAYMENT_PENDING", "PAYMENT_PENDING"]],
              ["an arrival time saved an hour before the clean-up, on beds behind a refunded payment", refundedPayment, 71, savesArrivalTime(CHILD_A), 72, ["PAYMENT_PENDING", "PAYMENT_PENDING"]],
              ["an arrival time saved by a joiner whose own time is up", paymentFailedLongAgo, 0, savesArrivalTime(CHILD_A), 1, ["CANCELLED", "CANCELLED"]],
              ["the first save since the release by a joiner whose bed was claimed before it", claimedBeforeTheRelease, 47, savesArrivalTime(CHILD_A), 48, ["PAYMENT_PENDING", "CONFIRMED"]],
              ["the first save since the release by a joiner given back before it", releasedBeforeTheRelease, 0, savesArrivalTime(CHILD_A), 1, ["CANCELLED", "CANCELLED"]],
              ["a dearer edit by a joiner who already owed for their bed", claimedThenStopped, 47, costs(CHILD_A, 6_000), 48, ["PAYMENT_PENDING", "CONFIRMED"]],
              ["a dearer edit by a joiner who already owed and is waiting for payment", paymentFailedLongAgo, 0, costs(CHILD_A, 6_000), 1, ["CANCELLED", "CANCELLED"]],
              ["new dates, at a higher price, for a joiner who already owed and is waiting for payment", paymentFailedLongAgo, 0, changesDates, 1, ["CANCELLED", "CANCELLED"]],
              ["an officer approving a flagged joiner who still holds their bed", flaggedWhileConfirmed, 47, approvedWhereTheyStand, 48, ["PAYMENT_PENDING", "CONFIRMED"]],
              ["an officer releasing the joiner's capacity hold", heldByAnOfficer, 47, releasesTheHold, 48, ["CANCELLED", "CANCELLED"]],
              ["a save that names the time itself", claimedThenStopped, 47, namesTheTime, 48, ["PAYMENT_PENDING", "CONFIRMED"]],
              ["no save at all since the release", claimedBeforeTheRelease, 47, async () => undefined, 48, ["PAYMENT_PENDING", "CONFIRMED"]],
            ])("the wait is not restarted by %s", async (_save, group, savedAt, save, dueAt, after) => {
              await group();
              hoursLater(savedAt);
              await save();
              hoursLater(dueAt);

              expect(await countedOverdue()).toBe(1);
              await cleanUp();
              expect(await childStatuses()).toEqual(after);
              expect(await countedOverdue()).toBe(0);
            });

            it.each<WaitCase>([
              ["a bed claimed again, with no settlement", claimedThenStopped, 47, () => claimed(prisma, CHILD_A), 95, ["PAYMENT_PENDING", "CONFIRMED"]],
              ["another joiner's bed claimed, with no settlement", claimedThenStopped, 47, anotherJoinerClaimed, 95, ["PAYMENT_PENDING", "CONFIRMED", "PAYMENT_PENDING"]],
              ["a bed claimed again, behind an open payment", anHourBeforeTheDeadline, 47, () => claimed(prisma, CHILD_A), 49, ["PAYMENT_PENDING", "PAYMENT_PENDING"]],
              ["an edit that gives a joiner confirmed free of charge something to pay", onlyAFreeJoinerClaimed, 100, costs(CHILD_A, 4_500), 148, ["PAYMENT_PENDING"]],
              ["the same edit behind a payment that failed long ago, for the two hours of a new claim", freeJoinerBehindAFailedPayment, 100, costs(CHILD_A, 4_500), 102, ["PAYMENT_PENDING"]],
              ["an officer approving the joiner's booking", waitingForAnOfficer, 47, approved, 95, ["CANCELLED", "CANCELLED"]],
              ["an officer approving a booking flagged before its bed was given back", flaggedThenGivenBack, 0, approvedWhereTheyStand, 48, ["CANCELLED", "CANCELLED"]],
              ["an officer placing a capacity hold for a joiner waiting for payment", oneJoinerWaiting, 0, placesAHold, 48, ["CANCELLED", "CANCELLED"]],
              ["an edit that gives a joiner waiting for a free place something to pay", waitingForAFreePlace, 0, costs(CHILD_A, 4_500), 48, ["CANCELLED", "CANCELLED"]],
            ])("the wait is restarted by %s", async (_move, group, movedAt, move, dueAt, after) => {
              await group();
              hoursLater(movedAt);
              await move();
              const before = await childStatuses();
              // An arrival time saved a quarter of an hour later changes neither deadline.
              hoursLater(movedAt + 0.25);
              await savesArrivalTime(CHILD_A)();

              hoursLater(dueAt - 0.5);
              expect(await countedOverdue()).toBe(0);
              await cleanUp();
              expect(await childStatuses()).toEqual(before);

              hoursLater(dueAt);
              expect(await countedOverdue()).toBe(1);
              await cleanUp();
              expect(await childStatuses()).toEqual(after);
            });

            const placeSince = async (id: string) => (await prisma.booking.findUniqueOrThrow({ where: { id }, select: { groupPlaceSince: true } })).groupPlaceSince;

            // PAID stands for the other statuses a joiner can be edited in: it is what a
            // free joiner becomes when the group is paid. The clean-up reads none of them,
            // so only the column can show it.
            it("a first charge on a joiner whose free place the group's payment settled is not timed", async () => {
              await child(CHILD_A, "CONFIRMED", 0);
              await prisma.booking.update({ where: { id: CHILD_A }, data: { status: "PAID", updatedAt: new Date() } });
              const settledAt = await placeSince(CHILD_A);
              hoursLater(1);
              await costs(CHILD_A, 4_500)();

              expect(settledAt).not.toBeNull();
              expect(await placeSince(CHILD_A)).toEqual(settledAt);
            });

            it("a booking its member pays for is never timed, whether it is saved or its status changes", async () => {
              expect(await placeSince(ORGANISER_BOOKING_ID)).toBeNull();
              await savesArrivalTime(ORGANISER_BOOKING_ID)();
              expect(await placeSince(ORGANISER_BOOKING_ID)).toBeNull();
              await prisma.booking.update({ where: { id: ORGANISER_BOOKING_ID }, data: { status: "PAYMENT_PENDING", updatedAt: new Date() } });
              expect(await placeSince(ORGANISER_BOOKING_ID)).toBeNull();
            });
          });
        });
      });
    });
  },
);
