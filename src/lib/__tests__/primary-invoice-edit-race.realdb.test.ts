/**
 * Real-PostgreSQL proof for #3980 (`INV-PAY-136`; owner decision 21 Oct 2026,
 * "refuse, and bill the gap"): an ordinary edit racing the booking's primary
 * Xero invoice create either is refused, or lands in what the create measures
 * at its link and is billed (a price increase) or handed to the treasurer (a
 * reduction).
 *
 * THE EDIT IS THE REAL DOOR: `modifyBookingBatch`, under its real `lock(1)`,
 * lodge key and post-lock re-read, through `applyPaymentAdjustments` and its
 * claim on the Payment row (`claimPrimaryInvoiceStillUnlinked`). THE LINK'S
 * SIDE IS THE REAL CODE TOO: `persistPrimaryInvoiceLink` and
 * `queuePrimaryInvoiceWorthGap`, then the real create's "invoice already
 * exists" exit (`createXeroInvoiceForBooking`). Only the create's provider leg
 * is stood in for: {@link inFlightCreate} reads the booking and builds its
 * lines exactly as the create does (`buildInvoiceLineItems`,
 * `bookingWorthCents`, `invoiceLineItemsTotalCents`), then waits where the
 * create waits on Xero.
 *
 *  1. A price increase that commits while the create is in flight: the edit's
 *     claim wins, its history row is marked, and the link's save reads the new
 *     worth back - the gap goes on ONE supplementary invoice anchored on that
 *     edit, unpaid, and the create's replay queues nothing more.
 *  2. A reduction in the same window: the invoice bills more than the booking
 *     is worth, so ONE Xero Operations task is raised for the treasurer, FAILED
 *     and not replayable; no credit note, nothing queued, and the replay raises
 *     no second task.
 *  3. An edit arriving while the link's save holds the Payment row: it queues
 *     on the row, finds the link and is refused (409, try again) with nothing
 *     applied; its retry reads the link and adjusts the invoice like any edit.
 *  4. Sekreton ALP-1257: the gap's invoice was refused by Xero and the create
 *     is driven again. While it may still be retried it is the only one. Once
 *     an officer has marked it, or its retry, the treasurer is told; once it is
 *     withdrawn, the gap is queued afresh. Never two invoices for one gap.
 *     While the treasurer's task is open the app sends the invoice as soon as
 *     it can and closes the task; once a person resolved it, it sends nothing
 *     (owner decision, 29 Dec 2026), whichever of the two commits first.
 *
 * Ordinary Vitest runs skip the whole file. It reuses the guarded, disposable
 * loopback PostgreSQL the shard provisions (#1881); it cleans its own
 * uniquely-namespaced `race-3980-` fixtures.
 */
import { NextRequest } from "next/server";
import { type Prisma, Role, type PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { releaseBookingJournalForTeardown } from "./support/booking-financial-history-teardown";
import { raceSession } from "./support/race-session-double";
import { releaseOnDisconnect } from "./support/release-on-disconnect";
import { fakeXero, officerRetry, runOutboxRow, xeroRefusal, type SentDocument } from "./support/xero-queued-request-fixtures";

import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { XERO_WRITE_UNANSWERED_ERROR_CODE } from "@/lib/xero-operation-error-codes";
import { PRIMARY_INVOICE_FEE_AT_LINK_KEY } from "@/lib/xero-primary-invoice-fee-at-link";
import { CREATE_SENDING_KEY } from "@/lib/xero-supplementary-invoice-attempts";
import { assertSafeRaceDbUrl } from "@/lib/__tests__/support/race-db-url";
import { realElapsedMs } from "@/lib/__tests__/helpers/clock";

// The harness's one `@/lib/auth` double: the mark routes read the officer's session from it.
vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const OWNER_ID = "race-3980-owner";
const OFFICER_ID = "race-3980-officer";
const LODGE_ID = "race-3980-lodge";
const SEASON_ID = "race-3980-season";
const BOOKING_ID = "race-3980-booking";
const GUEST_ID = "race-3980-guest";
const GUEST_2_ID = "race-3980-guest-2";
const PAYMENT_ID = "race-3980-payment";
const INVOICE_ID = "race-3980-xero-invoice";
// Future against the frozen suite clock (1 July 2026), beyond every fee tier.
const CHECK_IN = new Date("2026-09-10T00:00:00.000Z");
const NIGHT_2 = new Date("2026-09-11T00:00:00.000Z");
const CHECK_OUT = new Date("2026-09-12T00:00:00.000Z");
const NIGHT_CENTS = 5_000;
/** Two guests, two nights each. */
const PRICE_CENTS = 4 * NIGHT_CENTS;
/** One guest's two nights: what an add raises the price by, or a removal lowers it. */
const GUEST_CENTS = 2 * NIGHT_CENTS;

let prisma: PrismaClient;
let batchService: typeof import("@/lib/booking-batch-modification-service");
let clubTimeServer: typeof import("@/lib/club-time/server");
let gap: typeof import("@/lib/xero-primary-invoice-fee-gap");
let invoices: typeof import("@/lib/xero-booking-invoices");
let xeroSync: typeof import("@/lib/xero-sync");
let invoiceKey: typeof import("@/lib/xero-booking-invoice-key");
let lineItems: typeof import("@/lib/xero-modification-line-items");
let paymentState: typeof import("@/lib/booking-payment-state");
let claim: typeof import("@/lib/booking-primary-invoice-claim");
let snapshot: typeof import("@/lib/xero-primary-invoice-read");
const pendingXeroWork: Promise<unknown>[] = [];
let restoreXeroQueue: (() => void) | undefined;
let restoreClaim: (() => void) | undefined;
/** Review C1/C2: a connection of its own, to see who waits on whom. */
let observerClient: PrismaClient;
/** Review C2: when set, the edit pauses inside its transaction right after its claim. */
let pauseAfterClaim: { claimed: ReturnType<typeof deferred>; release: ReturnType<typeof deferred>; pid: number } | null = null;
const LOCK_POLL_TIMEOUT_MS = 5_000;

/** How many sessions are queued behind this backend (`pg_blocking_pids`). */
async function queuedBehind(blockerPid: number): Promise<number> {
  const rows = await observerClient.$queryRaw<Array<{ count: number }>>`
    SELECT COUNT(*)::int AS "count"
    FROM pg_stat_activity
    WHERE datname = current_database()
      AND ${blockerPid}::int = ANY(pg_blocking_pids(pid))
  `;
  return rows[0]?.count ?? 0;
}

/** Waits (real clock) until a session queues behind `blockerPid`; returns how many did. */
async function untilQueuedBehind(blockerPid: number): Promise<number> {
  const startedAt = process.hrtime.bigint();
  let queued = 0;
  while (realElapsedMs(startedAt) < LOCK_POLL_TIMEOUT_MS) {
    queued = await queuedBehind(blockerPid);
    if (queued >= 1) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return queued;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function modificationIds(): Promise<string[]> {
  const rows = await prisma.bookingModification.findMany({ where: { bookingId: BOOKING_ID }, select: { id: true } });
  return rows.map((row) => row.id);
}

async function drainXeroWork(): Promise<unknown[]> {
  const errors: unknown[] = [];
  while (pendingXeroWork.length > 0) {
    for (const result of await Promise.allSettled(pendingXeroWork.splice(0))) {
      if (result.status === "rejected") errors.push(result.reason);
    }
  }
  return errors;
}

async function clean(): Promise<void> {
  // The batch's post-commit Xero leg is not awaited by the service; let it
  // finish before deleting the operations and modifications that name it.
  const enqueueErrors = await drainXeroWork();
  const localIds = [BOOKING_ID, PAYMENT_ID, ...(await modificationIds())];
  await prisma.xeroSyncOperation.deleteMany({ where: { localId: { in: localIds } } });
  await prisma.xeroObjectLink.deleteMany({ where: { localId: { in: localIds } } });
  await prisma.auditLog.deleteMany({
    where: {
      OR: [
        { targetId: BOOKING_ID },
        { memberId: { in: [OWNER_ID, OFFICER_ID] } },
        { actorMemberId: { in: [OWNER_ID, OFFICER_ID] } },
        { subjectMemberId: OWNER_ID },
      ],
    },
  });
  await prisma.paymentRecoveryOperation.deleteMany({ where: { bookingId: BOOKING_ID } });
  // #4627: the doors post journal batches bridged to these lines; release them first.
  await releaseBookingJournalForTeardown(prisma, [BOOKING_ID]);
  await prisma.bookingLedgerLine.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.bookingEvent.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.manualRefundTask.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.memberCredit.deleteMany({ where: { memberId: OWNER_ID } });
  await prisma.bookingModification.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.hostingCoverageReevaluation.deleteMany({ where: { memberId: OWNER_ID } });
  await prisma.hostingCoverageIncident.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.bedAllocation.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.paymentTransaction.deleteMany({ where: { paymentId: PAYMENT_ID } });
  await prisma.payment.deleteMany({ where: { id: PAYMENT_ID } });
  await prisma.bookingGuestNight.deleteMany({ where: { bookingGuest: { bookingId: BOOKING_ID } } });
  await prisma.bookingGuest.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.booking.deleteMany({ where: { id: BOOKING_ID } });
  if (enqueueErrors.length > 0) {
    throw new AggregateError(enqueueErrors, "#3980: a fixture's Xero enqueue failed; all work drained and owned fixtures cleaned");
  }
}

/**
 * A PAYMENT_PENDING card booking with nothing captured yet, two guests for two
 * nights at the season's rate, and no primary invoice: the moment the invoice
 * create is raising it.
 */
async function seed(): Promise<void> {
  await prisma.booking.create({
    data: {
      id: BOOKING_ID,
      memberId: OWNER_ID,
      lodgeId: LODGE_ID,
      checkIn: CHECK_IN,
      checkOut: CHECK_OUT,
      status: "PAYMENT_PENDING",
      totalPriceCents: PRICE_CENTS,
      finalPriceCents: PRICE_CENTS,
    },
  });
  for (const [id, firstName] of [
    [GUEST_ID, "Original"],
    [GUEST_2_ID, "Second"],
  ] as const) {
    await prisma.bookingGuest.create({
      data: {
        id,
        bookingId: BOOKING_ID,
        firstName,
        lastName: "Guest",
        ageTier: "ADULT",
        isMember: false,
        stayStart: CHECK_IN,
        stayEnd: CHECK_OUT,
        priceCents: GUEST_CENTS,
        nights: {
          create: [
            { stayDate: CHECK_IN, priceCents: NIGHT_CENTS, priceSource: "SOLD" },
            { stayDate: NIGHT_2, priceCents: NIGHT_CENTS, priceSource: "SOLD" },
          ],
        },
      },
    });
  }
  await prisma.payment.create({
    data: { id: PAYMENT_ID, bookingId: BOOKING_ID, amountCents: 0, source: "STRIPE", status: "PENDING" },
  });
}

/** The officer's edit through the real batch door. */
async function edit(input: Record<string, unknown>) {
  return batchService.modifyBookingBatch({
    bookingId: BOOKING_ID,
    actor: { id: OFFICER_ID, role: Role.ADMIN },
    input: input as never,
    ipAddress: "127.0.0.1",
    todayAtClub: (await clubTimeServer.clubTime()).today(),
    format: CLUB_FORMAT_TEST,
  });
}

const ADD_GUEST = { addGuests: [{ firstName: "Late", lastName: "Friend", ageTier: "ADULT", isMember: false }] };
const REMOVE_GUEST = { removeGuestIds: [GUEST_2_ID] };

/**
 * The create, up to Xero and back: one read of the booking, its lines built
 * from that read as `createXeroInvoiceForBooking` builds them, its operation
 * started, then a wait where the create waits on Xero - released by the test -
 * and the real link save and gap check with the invoice Xero hands back, which
 * bills the lines the create sent.
 */
async function inFlightCreate(release: Promise<void>, reached: () => void) {
  // The create's own snapshot read (review M1).
  const { booking: read, markedModificationIdsAtBuild } = await snapshot.readBookingForPrimaryInvoice(BOOKING_ID);
  const booking = read!;
  const nights = 2;
  const lines = invoices.buildInvoiceLineItems(
    booking.guests.map((guest) => ({
      firstName: guest.firstName,
      lastName: guest.lastName,
      ageTier: guest.ageTier,
      isMember: guest.isMember,
      priceCents: guest.priceCents,
      nights: guest.nights.map((night) => ({ stayDate: night.stayDate, priceCents: night.priceCents })),
    })),
    booking.checkIn,
    booking.checkOut,
    nights,
  );
  const built = {
    worthCents: paymentState.bookingWorthCents({
      finalPriceCents: booking.finalPriceCents,
      changeFeeCents: booking.payment!.changeFeeCents,
    }),
    lineTotalCents: lineItems.invoiceLineItemsTotalCents(lines),
    markedModificationIdsAtBuild,
  };
  const key = invoiceKey.buildXeroBookingInvoiceCorrelationKey(BOOKING_ID);
  const operation = await xeroSync.startXeroSyncOperation({
    direction: "OUTBOUND",
    entityType: "INVOICE",
    operationType: "CREATE",
    localModel: "Payment",
    localId: PAYMENT_ID,
    idempotencyKey: key,
    correlationKey: key,
    requestPayload: { invoices: [{ lineItems: lines }] },
  });
  reached();
  await release;
  const atLink = await gap.persistPrimaryInvoiceLink({
    operationId: operation.id,
    paymentId: PAYMENT_ID,
    xeroInvoiceNumber: "INV-3980",
    billed: gap.primaryInvoiceBilledFee(INVOICE_ID, lines),
    built,
    primaryInvoiceCashCents: 0,
    primaryInvoiceAttemptedCashCents: 0,
  });
  if (!atLink) throw new Error("expected the first save of this link");
  const worthGap = await gap.queuePrimaryInvoiceWorthGap({ bookingId: BOOKING_ID, atLink });
  await xeroSync.completeXeroSyncOperation(operation, { status: "SUCCEEDED", responsePayload: { invoice: INVOICE_ID } });
  return { atLink, worthGap, operationId: operation.id };
}

/** Runs `during` while the create waits on Xero, then lets the create finish. */
async function raceTheCreate<T>(during: () => Promise<T>) {
  const release = deferred();
  const reached = deferred();
  const create = inFlightCreate(release.promise, reached.resolve);
  await reached.promise;
  const edited = await during();
  release.resolve();
  const created = await create;
  return { edited, created };
}

async function supplementaryInvoices() {
  return prisma.xeroSyncOperation.findMany({
    where: { localModel: "BookingModification", localId: { in: await modificationIds() }, queueType: "SUPPLEMENTARY_INVOICE" },
    select: { localId: true, status: true, requestPayload: true },
  });
}

async function reviewTasks() {
  return prisma.xeroSyncOperation.findMany({
    where: { localModel: "Booking", localId: BOOKING_ID, entityType: "REVIEW" },
    select: { id: true, status: true, replayable: true, manuallyResolvedAt: true, manuallyResolvedById: true, manuallyResolvedReason: true, lastErrorCode: true, lastErrorMessage: true, requestPayload: true },
  });
}

(RUN ? describe : describe.skip)("an edit racing the primary invoice create, on PostgreSQL (#3980)", () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "Primary invoice edit race");
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = (await import("@/lib/prisma")) as unknown as { prisma: PrismaClient });
    batchService = await import("@/lib/booking-batch-modification-service");
    clubTimeServer = await import("@/lib/club-time/server");
    gap = await import("@/lib/xero-primary-invoice-fee-gap");
    invoices = await import("@/lib/xero-booking-invoices");
    xeroSync = await import("@/lib/xero-sync");
    invoiceKey = await import("@/lib/xero-booking-invoice-key");
    lineItems = await import("@/lib/xero-modification-line-items");
    paymentState = await import("@/lib/booking-payment-state");
    claim = await import("@/lib/booking-primary-invoice-claim");
    snapshot = await import("@/lib/xero-primary-invoice-read");
    const xeroQueue = await import("@/lib/xero-booking-edit-settlement");
    const queue = xeroQueue.queueXeroBookingEditSettlement;
    const spy = vi.spyOn(xeroQueue, "queueXeroBookingEditSettlement").mockImplementation((input) => {
      const pending = queue(input);
      if (input.bookingId === BOOKING_ID) pendingXeroWork.push(pending);
      return pending;
    });
    restoreXeroQueue = () => spy.mockRestore();
    // Review C2: pass-through unless a case sets `pauseAfterClaim`.
    const writeEditOnPayment = claim.writeEditOnPayment;
    const claimSpy = vi.spyOn(claim, "writeEditOnPayment").mockImplementation(async (tx, input) => {
      const settled = await writeEditOnPayment(tx, input);
      const pause = pauseAfterClaim;
      if (pause && settled) {
        const rows = await (tx as unknown as PrismaClient).$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid()::int AS pid`;
        pause.pid = rows[0]?.pid ?? 0;
        pause.claimed.resolve();
        await pause.release.promise;
      }
      return settled;
    });
    restoreClaim = () => claimSpy.mockRestore();
    const [{ PrismaClient: SeparatePrismaClient }, { createPrismaPgAdapter }] = await Promise.all([
      import("@prisma/client"),
      import("@/lib/prisma-adapter"),
    ]);
    const observerUrl = new URL(RACE_DB_URL);
    observerUrl.searchParams.set("connection_limit", "1");
    observerUrl.searchParams.set("application_name", "race-3980-observer");
    observerClient = releaseOnDisconnect(new SeparatePrismaClient<Prisma.PrismaClientOptions>({ adapter: createPrismaPgAdapter(observerUrl.toString()) }));
    await observerClient.$connect();

    await clean();
    await prisma.membershipTypeSeasonRate.deleteMany({ where: { seasonId: SEASON_ID } });
    await prisma.season.deleteMany({ where: { id: SEASON_ID } });
    await prisma.cancellationPolicy.deleteMany({ where: { lodgeId: LODGE_ID } });
    await prisma.lodgeSettings.deleteMany({ where: { id: LODGE_ID } });
    await prisma.lodge.deleteMany({ where: { id: LODGE_ID } });
    await prisma.memberAccessRole.deleteMany({ where: { memberId: OFFICER_ID } });
    await prisma.member.deleteMany({ where: { id: { in: [OWNER_ID, OFFICER_ID] } } });

    for (const [id, firstName, role] of [
      [OWNER_ID, "Owner", Role.USER],
      [OFFICER_ID, "Officer", Role.ADMIN],
    ] as const) {
      await prisma.member.create({
        data: {
          id,
          email: `${id}@example.invalid`,
          passwordHash: "not-a-real-password",
          firstName,
          lastName: "Proof",
          ageTier: "ADULT",
          canLogin: true,
          role,
        },
      });
    }
    await prisma.memberAccessRole.create({ data: { memberId: OFFICER_ID, role: "ADMIN" } });
    await prisma.lodge.create({ data: { id: LODGE_ID, name: "Race 3980 Lodge", slug: "race-3980" } });
    await prisma.lodgeSettings.create({ data: { id: LODGE_ID, lodgeId: LODGE_ID, capacity: 10 } });
    await prisma.cancellationPolicy.createMany({
      data: [
        { lodgeId: LODGE_ID, daysBeforeStay: 14, refundPercentage: 100, creditRefundPercentage: 100 },
        { lodgeId: LODGE_ID, daysBeforeStay: 0, refundPercentage: 50, creditRefundPercentage: 80 },
      ],
    });
    const nonMember = await prisma.membershipType.findUniqueOrThrow({ where: { key: "NON_MEMBER" } });
    await prisma.season.create({
      data: {
        id: SEASON_ID,
        name: "Race 3980 spring",
        type: "WINTER",
        startDate: new Date("2026-09-01T00:00:00.000Z"),
        endDate: new Date("2026-09-30T00:00:00.000Z"),
        active: true,
        lodgeId: LODGE_ID,
        membershipTypeRates: {
          create: [
            { membershipTypeId: nonMember.id, ageTier: "ADULT", pricePerNightCents: NIGHT_CENTS },
            { membershipTypeId: nonMember.id, ageTier: null, pricePerNightCents: NIGHT_CENTS },
          ],
        },
      },
    });
  }, 120_000);

  beforeEach(async () => {
    await clean();
    await seed();
  });

  afterAll(async () => {
    try {
      if (!prisma) return;
      await clean();
      await prisma.membershipTypeSeasonRate.deleteMany({ where: { seasonId: SEASON_ID } });
      await prisma.season.deleteMany({ where: { id: SEASON_ID } });
      await prisma.cancellationPolicy.deleteMany({ where: { lodgeId: LODGE_ID } });
      await prisma.lodgeSettings.deleteMany({ where: { id: LODGE_ID } });
      await prisma.lodge.deleteMany({ where: { id: LODGE_ID } });
      await prisma.memberAccessRole.deleteMany({ where: { memberId: OFFICER_ID } });
      await prisma.member.deleteMany({ where: { id: { in: [OWNER_ID, OFFICER_ID] } } });
    } finally {
      restoreXeroQueue?.();
      restoreClaim?.();
      pauseAfterClaim = null;
      await observerClient?.$disconnect();
    }
  });

  it("a price increase committed mid-create is billed once, on a supplementary invoice anchored on the edit", async () => {
    const { created } = await raceTheCreate(() => edit(ADD_GUEST));

    // The edit won its claim before the link: applied, and marked.
    const [modification] = await prisma.bookingModification.findMany({ where: { bookingId: BOOKING_ID } });
    expect(modification.newData).toMatchObject({ primaryInvoiceSettlement: { settledAgainstPrimaryInvoice: true } });
    expect(await prisma.bookingGuest.count({ where: { bookingId: BOOKING_ID } })).toBe(3);

    // The link read back the edited worth; the invoice billed the old one.
    expect(created.atLink).toMatchObject({
      xeroInvoiceId: INVOICE_ID,
      billedTotalCents: PRICE_CENTS,
      worth: { atBuildCents: PRICE_CENTS, builtTotalCents: PRICE_CENTS, atLinkCents: PRICE_CENTS + GUEST_CENTS },
    });
    expect(created.worthGap).toMatchObject({ gapCents: GUEST_CENTS, alreadyQueued: false, reviewOperationId: null });

    await drainXeroWork();
    const queued = await supplementaryInvoices();
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({
      localId: modification.id,
      status: "PENDING",
      requestPayload: expect.objectContaining({
        bookingId: BOOKING_ID,
        bookingModificationId: modification.id,
        priceDiffCents: GUEST_CENTS,
        changeFeeCents: 0,
        recordPayment: false,
      }),
    });
    expect(await reviewTasks()).toHaveLength(0);

    // The create's retry takes its "invoice already exists" exit and re-checks
    // from the stored figures: nothing more is queued.
    await expect(invoices.createXeroInvoiceForBooking(BOOKING_ID)).resolves.toBe(INVOICE_ID);
    expect(await supplementaryInvoices()).toHaveLength(1);
    expect(await reviewTasks()).toHaveLength(0);
  }, 60_000);

  it("a reduction committed mid-create raises one Xero Operations task for the treasurer, and no credit note", async () => {
    const { created } = await raceTheCreate(() => edit(REMOVE_GUEST));

    const [modification] = await prisma.bookingModification.findMany({ where: { bookingId: BOOKING_ID } });
    expect(modification.newData).toMatchObject({ primaryInvoiceSettlement: { settledAgainstPrimaryInvoice: true } });
    expect(created.atLink.worth).toEqual({
      atBuildCents: PRICE_CENTS,
      builtTotalCents: PRICE_CENTS,
      atLinkCents: PRICE_CENTS - GUEST_CENTS,
      // The create's snapshot held no marked edit: this one landed mid-create.
      markedModificationIdsAtBuild: [],
    });
    expect(created.worthGap).toMatchObject({ gapCents: -GUEST_CENTS, queueOperationId: null });

    const tasks = await reviewTasks();
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      status: "FAILED",
      replayable: false,
      lastErrorCode: "PRIMARY_INVOICE_OVERBILLED",
      requestPayload: expect.objectContaining({ kind: "OVERBILLED", gapCents: -GUEST_CENTS, xeroInvoiceId: INVOICE_ID }),
    });
    expect(tasks[0].lastErrorMessage).toContain("bills $100.00 more than the booking is worth");
    // Review M5: how the reduction settled - nothing was paid, so nothing came back.
    expect(tasks[0].lastErrorMessage).toContain("The change returned no money.");
    expect(tasks[0].requestPayload).toMatchObject({ reductionModificationIds: [modification.id] });

    await drainXeroWork();
    expect(await supplementaryInvoices()).toHaveLength(0);
    expect(
      await prisma.xeroSyncOperation.count({
        where: { localId: { in: [BOOKING_ID, PAYMENT_ID, modification.id] }, entityType: "CREDIT_NOTE" },
      }),
    ).toBe(0);

    // The replay re-checks and finds the task already raised.
    await expect(invoices.createXeroInvoiceForBooking(BOOKING_ID)).resolves.toBe(INVOICE_ID);
    expect(await reviewTasks()).toHaveLength(1);
  }, 60_000);

  it("review C2: the link's save queues behind an edit that has claimed, and reads its worth back once it commits", async () => {
    // The create reads the booking (before the edit) and waits on Xero.
    const xeroAnswered = deferred();
    const createReached = deferred();
    const create = inFlightCreate(xeroAnswered.promise, createReached.resolve);
    await createReached.promise;

    // The edit claims the unlinked payment row and pauses inside its transaction.
    const pause = { claimed: deferred(), release: deferred(), pid: 0 };
    pauseAfterClaim = pause;
    const edited = edit(ADD_GUEST).then(
      () => "applied",
      (error: unknown) => error,
    );
    let queued = 0;
    try {
      await pause.claimed.promise;
      // Xero answers: the create's REAL link save now runs, and must queue on
      // the row the edit's claim holds.
      xeroAnswered.resolve();
      queued = await untilQueuedBehind(pause.pid);
    } finally {
      pauseAfterClaim = null;
      pause.release.resolve();
      xeroAnswered.resolve();
    }
    expect(queued).toBe(1);
    expect(await edited).toBe("applied");
    const { atLink, worthGap } = await create;

    // The save waited for the edit, so the worth it read back holds it.
    expect(atLink.worth).toMatchObject({ atBuildCents: PRICE_CENTS, atLinkCents: PRICE_CENTS + GUEST_CENTS });
    const [modification] = await prisma.bookingModification.findMany({ where: { bookingId: BOOKING_ID } });
    expect(worthGap).toMatchObject({ gapCents: GUEST_CENTS, alreadyQueued: false });
    await drainXeroWork();
    const queuedInvoices = await supplementaryInvoices();
    expect(queuedInvoices).toHaveLength(1);
    expect(queuedInvoices[0]).toMatchObject({
      localId: modification.id,
      requestPayload: expect.objectContaining({ priceDiffCents: GUEST_CENTS, changeFeeCents: 0 }),
    });
  }, 60_000);

  it("an edit arriving while the link's save holds the Payment row is refused whole, and its retry adjusts the invoice", async () => {
    // The link's save: its first statement is the Payment row's update, held
    // uncommitted while the edit reads "no invoice" and reaches its claim.
    const holding = deferred();
    const release = deferred();
    let holderPid = 0;
    const persist = prisma.$transaction(
      async (tx) => {
        const rows = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid()::int AS pid`;
        holderPid = rows[0]?.pid ?? 0;
        await tx.payment.update({
          where: { id: PAYMENT_ID },
          data: { xeroInvoiceId: INVOICE_ID, xeroInvoiceNumber: "INV-3980" },
        });
        holding.resolve();
        await release.promise;
      },
      { timeout: 30_000 },
    );
    await holding.promise;
    const outcome = edit(ADD_GUEST).then(
      () => "applied",
      (error: unknown) => error,
    );
    // Review C1: wait until the edit's claim is QUEUED on the row the save
    // holds, as PostgreSQL reports it, not for a guessed length of time.
    let queuedOnRow = 0;
    try {
      queuedOnRow = await untilQueuedBehind(holderPid);
    } finally {
      release.resolve();
      await persist;
    }
    expect(queuedOnRow).toBe(1);

    const refusal = await outcome;
    expect(refusal).toBeInstanceOf(claim.PrimaryInvoiceRaisedDuringEditError);
    expect(refusal).toMatchObject({ status: 409, message: claim.PRIMARY_INVOICE_RAISED_DURING_EDIT_MESSAGE });
    // Nothing applied: no guest, no history row, no price change.
    expect(await prisma.bookingGuest.count({ where: { bookingId: BOOKING_ID } })).toBe(2);
    expect(await prisma.bookingModification.count({ where: { bookingId: BOOKING_ID } })).toBe(0);
    expect(await prisma.booking.findUniqueOrThrow({ where: { id: BOOKING_ID }, select: { finalPriceCents: true } })).toEqual({
      finalPriceCents: PRICE_CENTS,
    });

    // The member's retry reads the link and settles against the invoice like
    // any edit: its own supplementary invoice, no claim, no marker.
    await edit(ADD_GUEST);
    const [modification] = await prisma.bookingModification.findMany({ where: { bookingId: BOOKING_ID } });
    expect(modification.newData).not.toHaveProperty("primaryInvoiceSettlement");
    await drainXeroWork();
    const queued = await supplementaryInvoices();
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({
      localId: modification.id,
      requestPayload: expect.objectContaining({ priceDiffCents: GUEST_CENTS }),
    });
  }, 60_000);

  describe("the gap's invoice is not going out, and the create is driven again (ALP-1257)", () => {
    const sent: SentDocument[] = [];
    const refuse = new Map<string, () => Error>();
    let undoFakeXero: () => void;

    beforeEach(async () => {
      sent.length = 0;
      refuse.clear();
      undoFakeXero = await fakeXero("race-3980-", sent, refuse);
      raceSession.current = { user: { id: OFFICER_ID, role: "ADMIN", accessRoles: [{ role: "ADMIN" }], canLogin: true } };
    });

    afterEach(() => {
      raceSession.current = null;
      undoFakeXero();
    });

    const REFUSED = () => xeroRefusal("Xero refused the invoice");
    /** What each supplementary invoice Xero took bills. */
    const billedCents = () => sent.map((document) => document.cents);

    /** Every attempt at the change's invoice, an officer's Retry included. */
    const attempts = async () =>
      prisma.xeroSyncOperation.findMany({
        where: { localModel: "BookingModification", localId: { in: await modificationIds() }, entityType: "INVOICE", operationType: "CREATE" },
      });

    /** The racing edit's $100.00 gap, queued by the create and refused by Xero. */
    async function refusedGap() {
      await raceTheCreate(() => edit(ADD_GUEST));
      await drainXeroWork();
      const [queued] = await attempts();
      expect(queued).toMatchObject({ status: "PENDING", requestPayload: expect.objectContaining({ primaryInvoiceGap: true, priceDiffCents: GUEST_CENTS }) });
      refuse.set("createInvoices", REFUSED);
      // The row is anchored on the change, so that is the name this suite's queued row goes by.
      expect(await runOutboxRow(prisma, queued.id, queued.localId!)).toMatchObject({ processed: 1, failed: 1 });
      expect(await prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: queued.id } })).toMatchObject({ status: "FAILED", replayable: true, manuallyResolvedAt: null });
      expect(sent).toEqual([]);
      return queued.id;
    }

    /** The create's own retry: its "invoice already exists" exit, which checks the gap again. */
    const driveAgain = () => expect(invoices.createXeroInvoiceForBooking(BOOKING_ID)).resolves.toBe(INVOICE_ID);

    const mark = {
      "Mark non-replayable": async (id: string) => (await import("@/app/api/admin/xero/operations/[id]/mark-non-replayable/route")).POST(asked(), { params: Promise.resolve({ id }) }),
      Resolve: async (id: string, answer?: object) => (await import("@/app/api/admin/xero/operations/[id]/resolve/route")).POST(asked(answer), { params: Promise.resolve({ id }) }),
    };
    const asked = (answer?: object) => new NextRequest("http://localhost/api/admin/xero/operations/mark", { method: "POST", body: JSON.stringify({ reason: "Raising it by hand", ...answer }) });
    const buttons = Object.keys(mark) as Array<keyof typeof mark>;

    async function theTreasurerIsToldOnce() {
      const tasks = await reviewTasks();
      expect(tasks).toHaveLength(1);
      expect(tasks[0]).toMatchObject({
        status: "FAILED",
        replayable: false,
        lastErrorCode: "PRIMARY_INVOICE_UNDERBILLED",
        requestPayload: expect.objectContaining({ kind: "UNDERBILLED", gapCents: GUEST_CENTS, xeroInvoiceId: INVOICE_ID }),
      });
      expect(tasks[0].lastErrorMessage).toContain("$100.00");
    }

    it.each(buttons)("MUTATION: %s of the refused gap invoice: the treasurer is told of the $100.00, once, and nothing is queued beside it", async (button) => {
      const gapRow = await refusedGap();
      expect((await mark[button](gapRow)).status).toBe(200);

      await driveAgain();
      await theTreasurerIsToldOnce();
      await driveAgain();
      await theTreasurerIsToldOnce();
      expect(await attempts()).toHaveLength(1);
      expect(billedCents()).toEqual([]);
    }, 60_000);

    it.each(buttons)("MUTATION: %s of its refused Retry, a row of its own: the treasurer is told", async (button) => {
      const gapRow = await refusedGap();
      refuse.set("createInvoices", REFUSED);
      expect(await officerRetry(gapRow, OFFICER_ID)).toMatchObject({ succeeded: 0 });
      const retry = (await attempts()).find((row) => row.id !== gapRow)!;
      expect(retry).toMatchObject({ status: "FAILED", queueType: null });
      expect((await mark[button](retry.id)).status).toBe(200);

      await driveAgain();
      await theTreasurerIsToldOnce();
      expect(await attempts()).toHaveLength(2);
      expect(billedCents()).toEqual([]);
    }, 60_000);

    it("MUTATION: refused and still open to a Retry: nothing goes beside it, no task is raised, and its Retry bills the $100.00 once", async () => {
      const gapRow = await refusedGap();

      await driveAgain();
      expect(await attempts()).toHaveLength(1);
      expect(await reviewTasks()).toHaveLength(0);

      expect(await officerRetry(gapRow, OFFICER_ID)).toMatchObject({ succeeded: 1 });
      expect(billedCents()).toEqual([GUEST_CENTS]);
      await driveAgain();
      expect(await attempts()).toHaveLength(2);
      expect(await reviewTasks()).toHaveLength(0);
      expect(billedCents()).toEqual([GUEST_CENTS]);
    }, 60_000);

    it("MUTATION: the enqueue itself, asked by a run that saw no invoice, queues none beside a refused one", async () => {
      const gapRow = await refusedGap();
      const [{ localId }] = await attempts();
      const { enqueueXeroSupplementaryInvoiceOperation } = await import("@/lib/xero-supplementary-invoice-enqueue");
      const ask = { bookingId: BOOKING_ID, bookingModificationId: localId!, priceDiffCents: GUEST_CENTS, changeFeeCents: 0 };
      const answer = await enqueueXeroSupplementaryInvoiceOperation(ask, { recordPayment: false, primaryInvoiceGap: { coveredCaptures: [], billedChangeIds: [localId!], shortfallOfInvoiceId: INVOICE_ID } });
      expect(answer).toMatchObject({ outcome: "short-in-flight", queueOperationId: null });
      expect((await attempts()).map((row) => row.id)).toEqual([gapRow]);
    }, 60_000);

    it("MUTATION: withdrawn before it was sent: the $100.00 is queued again, and billed once", async () => {
      await raceTheCreate(() => edit(ADD_GUEST));
      await drainXeroWork();
      const [withdrawn] = await attempts();
      await prisma.xeroSyncOperation.update({ where: { id: withdrawn.id }, data: { status: "CANCELLED", completedAt: new Date() } });

      await driveAgain();
      const [fresh, ...others] = (await attempts()).filter((row) => row.id !== withdrawn.id);
      expect(others).toEqual([]);
      expect(fresh).toMatchObject({ status: "PENDING", localId: withdrawn.localId, requestPayload: expect.objectContaining({ primaryInvoiceGap: true, priceDiffCents: GUEST_CENTS, changeFeeCents: 0 }) });
      expect(await reviewTasks()).toHaveLength(0);

      expect(await runOutboxRow(prisma, fresh.id, fresh.localId!)).toMatchObject({ processed: 1, failed: 0 });
      await driveAgain();
      expect(await attempts()).toHaveLength(2);
      expect(billedCents()).toEqual([GUEST_CENTS]);
    }, 60_000);

    it.each([
      ["skipped", { status: "SKIPPED" }],
      ["finished with no invoice in Xero", { status: "SUCCEEDED", xeroObjectId: null }],
    ] as const)("MUTATION: %s: it billed nothing, so the $100.00 is queued again", async (_case, over) => {
      await raceTheCreate(() => edit(ADD_GUEST));
      await drainXeroWork();
      const [ended] = await attempts();
      await prisma.xeroSyncOperation.update({ where: { id: ended.id }, data: { ...over, completedAt: new Date() } });

      await driveAgain();
      const [fresh, ...others] = (await attempts()).filter((row) => row.id !== ended.id);
      expect(others).toEqual([]);
      expect(fresh).toMatchObject({ status: "PENDING", requestPayload: expect.objectContaining({ primaryInvoiceGap: true, priceDiffCents: GUEST_CENTS }) });
      expect(await reviewTasks()).toHaveLength(0);
    }, 60_000);

    const withdraw = (id: string) => prisma.xeroSyncOperation.update({ where: { id }, data: { status: "CANCELLED", completedAt: new Date() } });
    /** What the scheduled outbox run asks before it sends anything. */
    const scheduledRun = async () => (await import("@/lib/xero-primary-invoice-shortfall-sweep")).queueShortfallInvoicesNowPossible();

    /** An ordinary $30.00 invoice waits on the racing edit in place of the gap's own, so the treasurer is told of the gap. */
    async function toldWhileAnotherWaits() {
      await raceTheCreate(() => edit(ADD_GUEST));
      await drainXeroWork();
      const [gapRow] = await attempts();
      await withdraw(gapRow.id);
      const { enqueueXeroSupplementaryInvoiceOperation } = await import("@/lib/xero-supplementary-invoice-enqueue");
      const ordinary = await enqueueXeroSupplementaryInvoiceOperation({ bookingId: BOOKING_ID, bookingModificationId: gapRow.localId!, priceDiffCents: 3_000, changeFeeCents: 0 }, { recordPayment: false });
      expect(ordinary).toMatchObject({ outcome: "covers-total" });
      await driveAgain();
      await theTreasurerIsToldOnce();
      const [task] = await reviewTasks();
      return { task: task.id, ordinary: ordinary.queueOperationId!, changeId: gapRow.localId! };
    }

    describe("the treasurer's task is still open (owner decision, 29 Dec 2026)", () => {
      /** The gap's own invoices that may still bill it. */
      const standing = async () => (await attempts()).filter((row) => row.status !== "CANCELLED" && (row.requestPayload as Prisma.JsonObject).primaryInvoiceGap === true);

      async function theAppClosedTheTask(task: string, invoiceOperation: string) {
        const tasks = await reviewTasks();
        expect(tasks).toMatchObject([{ id: task, status: "FAILED", manuallyResolvedAt: expect.any(Date), manuallyResolvedById: null }]);
        expect(tasks[0].manuallyResolvedReason).toMatch(/^The app sends this invoice itself/);
        expect(tasks[0].lastErrorMessage).toContain(`the app sends the invoice for that shortfall itself, as Xero operation ${invoiceOperation}. Do not bill it by hand.`);
      }
      const theTaskIsOpen = async (task: string) => expect(await reviewTasks()).toMatchObject([{ id: task, status: "FAILED", manuallyResolvedAt: null }]);

      /** Told, the other invoice withdrawn, and the app's own queued: the task is closed for it. */
      async function theAppSendsIt() {
        const { task, ordinary } = await toldWhileAnotherWaits();
        await withdraw(ordinary);
        await scheduledRun();
        const [own, ...others] = await standing();
        expect(others).toEqual([]);
        expect(own).toMatchObject({ status: "PENDING", requestPayload: expect.objectContaining({ priceDiffCents: GUEST_CENTS, changeFeeCents: 0 }) });
        await theAppClosedTheTask(task, own.id);
        return { task, own };
      }

      /** Runs `beside` while the app's transaction has closed the task and not committed; `beside` starts what must wait for it. */
      async function whileTheAppIsClosing<T>(check: () => Promise<unknown>, beside: () => Promise<T>) {
        const tasksModule = await import("@/lib/xero-primary-invoice-review-task");
        const close = tasksModule.closeShortfallTasksForInvoice;
        const closed = deferred();
        const release = deferred();
        let pid = 0;
        const spy = vi.spyOn(tasksModule, "closeShortfallTasksForInvoice").mockImplementationOnce(async (store, ...rest) => {
          const answer = await close(store, ...rest);
          [{ pid }] = await (store as unknown as PrismaClient).$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid()::int AS pid`;
          closed.resolve();
          await release.promise;
          return answer;
        });
        try {
          const first = check();
          await closed.promise;
          const second = beside();
          let waiting = 0;
          try {
            waiting = await untilQueuedBehind(pid);
          } finally {
            release.resolve();
          }
          const answer = await second;
          await first;
          expect(waiting).toBe(1);
          return answer;
        } finally {
          spy.mockRestore();
        }
      }

      it.each([
        ["the first invoice's create, driven again,", () => driveAgain()],
        ["the scheduled run", () => scheduledRun()],
      ] as const)("MUTATION: the obstacle clears: %s queues the $100.00 once, closes the task, and it is billed once", async (_who, asksAgain) => {
        const { task, ordinary } = await toldWhileAnotherWaits();
        await withdraw(ordinary);

        await asksAgain();
        const [own, ...others] = await standing();
        expect(others).toEqual([]);
        expect(own).toMatchObject({ status: "PENDING", requestPayload: expect.objectContaining({ priceDiffCents: GUEST_CENTS, changeFeeCents: 0 }) });
        await theAppClosedTheTask(task, own.id);

        expect(await runOutboxRow(prisma, own.id, own.localId!)).toMatchObject({ processed: 1, failed: 0 });
        await scheduledRun();
        await driveAgain();
        expect(billedCents()).toEqual([GUEST_CENTS]);
        expect(await standing()).toHaveLength(1);
        await theAppClosedTheTask(task, own.id);
      }, 60_000);

      it("the other invoice is still waiting: nothing is queued beside it and the task stays open", async () => {
        const { task } = await toldWhileAnotherWaits();
        await scheduledRun();
        expect(await standing()).toEqual([]);
        await theTaskIsOpen(task);
        expect((await reviewTasks())[0].lastErrorMessage).toContain("choose Resolve (fixed in Xero) FIRST and bill it after that");
      }, 60_000);

      it("MUTATION: another invoice billed $30.00 of it: the app cannot tell what is left, sends nothing, and the task stays open", async () => {
        const { task, ordinary, changeId } = await toldWhileAnotherWaits();
        expect(await runOutboxRow(prisma, ordinary, changeId)).toMatchObject({ processed: 1, failed: 0 });
        await scheduledRun();
        await driveAgain();
        expect(await standing()).toEqual([]);
        expect(billedCents()).toEqual([3_000]);
        await theTaskIsOpen(task);
      }, 60_000);

      it.each(buttons)("%s of the other invoice, refused: that part is the officer's to bill, so nothing is queued and the task stays open", async (button) => {
        const { task, ordinary, changeId } = await toldWhileAnotherWaits();
        refuse.set("createInvoices", REFUSED);
        expect(await runOutboxRow(prisma, ordinary, changeId)).toMatchObject({ processed: 1, failed: 1 });
        expect((await mark[button](ordinary)).status).toBe(200);
        await scheduledRun();
        await driveAgain();
        expect(await standing()).toEqual([]);
        await theTaskIsOpen(task);
      }, 60_000);

      it("MUTATION: a person's Resolve commits while the check is queuing: the check waits, loses and queues nothing", async () => {
        const { task, ordinary } = await toldWhileAnotherWaits();
        await withdraw(ordinary);
        const { claimResolvedInXeroMark } = await import("@/lib/xero-operation-resolve-guards");
        const marked = deferred();
        const release = deferred();
        let pid = 0;
        // The officer's own write, held uncommitted.
        const resolve = prisma.$transaction(async (tx) => {
          expect(await claimResolvedInXeroMark({ id: task, resolvedAt: new Date(), reason: "Billed by hand", resolvedById: OFFICER_ID }, tx)).toBe(true);
          [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid()::int AS pid`;
          marked.resolve();
          await release.promise;
        }, { timeout: 20_000 });
        await marked.promise;
        const check = driveAgain();
        let waiting = 0;
        try {
          waiting = await untilQueuedBehind(pid);
        } finally {
          release.resolve();
        }
        await resolve;
        await check;
        expect(waiting).toBe(1);

        await scheduledRun();
        expect((await attempts()).map((row) => row.status)).toEqual(["CANCELLED", "CANCELLED"]);
        expect(await reviewTasks()).toMatchObject([{ id: task, manuallyResolvedById: OFFICER_ID, manuallyResolvedReason: "Billed by hand" }]);
      }, 60_000);

      it("MUTATION: the check commits while a person's Resolve waits: one invoice, and the officer is refused and told not to bill it", async () => {
        const { task, ordinary } = await toldWhileAnotherWaits();
        await withdraw(ordinary);
        const answer = await whileTheAppIsClosing(driveAgain, () => mark.Resolve(task));
        const [own, ...others] = await standing();
        expect(others).toEqual([]);
        expect(answer.status).toBe(409);
        expect((await answer.json()).error).toBe(`This was not marked resolved. The app sends this invoice itself, as Xero operation ${own.id}. Do not bill it by hand.`);
        await theAppClosedTheTask(task, own.id);
        // Pressed again from a page not reloaded since: the same answer.
        expect((await mark.Resolve(task)).status).toBe(409);
      }, 60_000);

      it("MUTATION: two checks at once queue one invoice between them", async () => {
        const { task, ordinary } = await toldWhileAnotherWaits();
        await withdraw(ordinary);
        await whileTheAppIsClosing(driveAgain, scheduledRun);
        const [own, ...others] = await standing();
        expect(others).toEqual([]);
        await theAppClosedTheTask(task, own.id);
      }, 60_000);

      it("MUTATION: a check refused because of the other invoice raises no task once a second check has queued the gap's own", async () => {
        const { task, ordinary } = await toldWhileAnotherWaits();
        const enqueueModule = await import("@/lib/xero-supplementary-invoice-enqueue");
        const lock = enqueueModule.lockSupplementaryInvoiceAnchors;
        const spy = vi.spyOn(enqueueModule, "lockSupplementaryInvoiceAnchors").mockImplementationOnce(async (...args) => {
          await withdraw(ordinary);
          await scheduledRun();
          return lock(...args);
        });
        try {
          await driveAgain();
          expect(spy).toHaveBeenCalledOnce();
        } finally {
          spy.mockRestore();
        }
        const [own, ...others] = await standing();
        expect(others).toEqual([]);
        await theAppClosedTheTask(task, own.id);
      }, 60_000);

      it("MUTATION: the app's invoice is refused by Xero: it waits for its Retry, the task stays closed, and the Retry bills it once", async () => {
        const { task, own } = await theAppSendsIt();
        refuse.set("createInvoices", REFUSED);
        expect(await runOutboxRow(prisma, own.id, own.localId!)).toMatchObject({ processed: 1, failed: 1 });
        await scheduledRun();
        expect(await standing()).toHaveLength(1);
        await theAppClosedTheTask(task, own.id);

        expect(await officerRetry(own.id, OFFICER_ID)).toMatchObject({ succeeded: 1 });
        await scheduledRun();
        expect(billedCents()).toEqual([GUEST_CENTS]);
        await theAppClosedTheTask(task, own.id);
      }, 60_000);

      it.each(buttons)("MUTATION: the app's invoice is refused and an officer presses %s on it: the task opens again and nothing more is queued", async (button) => {
        const { task, own } = await theAppSendsIt();
        refuse.set("createInvoices", REFUSED);
        await runOutboxRow(prisma, own.id, own.localId!);
        expect((await mark[button](own.id)).status).toBe(200);

        await scheduledRun();
        await theTreasurerIsToldOnce();
        await theTaskIsOpen(task);
        await scheduledRun();
        expect(await standing()).toHaveLength(1);
        expect(billedCents()).toEqual([]);

        // Theirs now: resolved by a person, it is never opened or sent for again.
        expect((await mark.Resolve(task)).status).toBe(200);
        await scheduledRun();
        expect(await reviewTasks()).toMatchObject([{ id: task, manuallyResolvedById: OFFICER_ID }]);
        expect(await standing()).toHaveLength(1);
      }, 60_000);

      it("MUTATION: the app's invoice and its Retry are both refused and the Retry's own row is marked: the task opens again", async () => {
        const { task, own } = await theAppSendsIt();
        refuse.set("createInvoices", REFUSED);
        await runOutboxRow(prisma, own.id, own.localId!);
        refuse.set("createInvoices", REFUSED);
        expect(await officerRetry(own.id, OFFICER_ID)).toMatchObject({ succeeded: 0 });
        const retry = (await attempts()).find((row) => row.status === "FAILED" && row.id !== own.id)!;
        expect((await mark.Resolve(retry.id)).status).toBe(200);
        await scheduledRun();
        await theTaskIsOpen(task);
        expect(billedCents()).toEqual([]);
      }, 60_000);

      it("MUTATION: the app's invoice is withdrawn before it is sent: the next run queues it afresh and the task names the new one", async () => {
        const { task, own } = await theAppSendsIt();
        await withdraw(own.id);
        await scheduledRun();
        const [fresh, ...others] = await standing();
        expect(others).toEqual([]);
        expect(fresh.id).not.toBe(own.id);
        await theAppClosedTheTask(task, fresh.id);
      }, 60_000);

      /** The invoice `id` goes to Xero and is never answered, so it is held for an officer (ALP-1198). */
      async function xeroNeverAnswers(id: string, changeId: string) {
        const { XeroRequestTimedOutError, XERO_REQUEST_TIME_LIMIT_MS } = await import("@/lib/xero-request-time-limit");
        refuse.set("createInvoices", () => new XeroRequestTimedOutError(XERO_REQUEST_TIME_LIMIT_MS, true));
        expect(await runOutboxRow(prisma, id, changeId)).toMatchObject({ processed: 1, failed: 1 });
        // Held, and not only refused: it carries the time it was sent, and no answer.
        expect(await prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id } })).toMatchObject({
          status: "FAILED",
          lastErrorCode: XERO_WRITE_UNANSWERED_ERROR_CODE,
          manuallyResolvedAt: null,
          requestPayload: expect.objectContaining({ [CREATE_SENDING_KEY]: expect.objectContaining({ firstSentAt: expect.any(String) }) }),
        });
        expect(sent).toEqual([]);
      }

      it("MUTATION ALP-1198: Xero never answered for the other invoice: it may be there, so nothing goes to Xero and the task stays open", async () => {
        const { task, ordinary, changeId } = await toldWhileAnotherWaits();
        await xeroNeverAnswers(ordinary, changeId);
        await scheduledRun();
        await driveAgain();
        expect(await standing()).toEqual([]);
        await theTaskIsOpen(task);

        // The queue's own run after it finds nothing of this change to send.
        const waiting = await prisma.xeroSyncOperation.findMany({ where: { localModel: "BookingModification", localId: changeId, status: { in: ["PENDING", "RUNNING"] } } });
        expect(waiting).toEqual([]);
        expect(billedCents()).toEqual([]);

        // An officer says it was billed another way: that part is theirs, so still nothing goes.
        const answered = await mark.Resolve(ordinary, { billedAnotherWay: true });
        expect(answered.status).toBe(200);
        await scheduledRun();
        await driveAgain();
        expect(await standing()).toEqual([]);
        await theTaskIsOpen(task);
        expect(billedCents()).toEqual([]);
      }, 60_000);

      it("MUTATION ALP-1198: Xero never answered for the app's own invoice: nothing more is sent, held or once an officer gives its number, and the task stays closed", async () => {
        const { task, own } = await theAppSendsIt();
        await xeroNeverAnswers(own.id, own.localId!);
        await scheduledRun();
        await driveAgain();
        expect(await standing()).toHaveLength(1);
        await theAppClosedTheTask(task, own.id);

        // What the officer's Resolve writes once it has checked the number with Xero (`xero-resolve-extra-invoice.ts`).
        await prisma.xeroSyncOperation.update({
          where: { id: own.id },
          data: { manuallyResolvedAt: new Date(), manuallyResolvedById: OFFICER_ID, manuallyResolvedReason: "It is there", xeroObjectType: "INVOICE", xeroObjectId: "race-3980-found" },
        });
        await xeroSync.upsertXeroObjectLink({ localModel: "BookingModification", localId: own.localId!, xeroObjectType: "INVOICE", xeroObjectId: "race-3980-found", role: "SUPPLEMENTARY_INVOICE" });
        await scheduledRun();
        await driveAgain();
        expect(await standing()).toHaveLength(1);
        await theAppClosedTheTask(task, own.id);
        expect(billedCents()).toEqual([]);
      }, 60_000);

      it("MUTATION: the booking is cancelled: nothing new is billed on it and the task stays open", async () => {
        const { task, ordinary } = await toldWhileAnotherWaits();
        await withdraw(ordinary);
        await prisma.booking.update({ where: { id: BOOKING_ID }, data: { status: "CANCELLED" } });
        await driveAgain();
        await scheduledRun();
        expect(await standing()).toEqual([]);
        await theTaskIsOpen(task);
      }, 60_000);
    });

    describe("the treasurer was told of the $100.00, billed it by hand and resolved the task", () => {
      async function billedByHand() {
        const { task, ordinary } = await toldWhileAnotherWaits();
        expect((await mark.Resolve(task)).status).toBe(200);
        await withdraw(ordinary);
        return task;
      }

      it("MUTATION: the first invoice driven again queues nothing: $200.00 is never asked for", async () => {
        const task = await billedByHand();
        await driveAgain();
        await scheduledRun();
        await driveAgain();
        expect((await attempts()).map((row) => row.status)).toEqual(["CANCELLED", "CANCELLED"]);
        expect(await reviewTasks()).toMatchObject([{ id: task, manuallyResolvedAt: expect.any(Date), manuallyResolvedById: OFFICER_ID }]);
        expect(billedCents()).toEqual([]);
      }, 60_000);

      it("MUTATION: a second check that measures $50.00 more finds that same task, raises no second and queues nothing", async () => {
        const task = await billedByHand();
        const { readPrimaryInvoiceFeeAtLink } = await import("@/lib/xero-primary-invoice-gap-anchors");
        const { atLink, operationId } = (await readPrimaryInvoiceFeeAtLink(BOOKING_ID, INVOICE_ID))!;
        const { requestPayload } = await prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: operationId } });
        const larger = { ...atLink, worth: { ...atLink.worth!, atLinkCents: atLink.worth!.atLinkCents + 5_000 } };
        await prisma.xeroSyncOperation.update({
          where: { id: operationId },
          data: { requestPayload: { ...(requestPayload as Prisma.JsonObject), [PRIMARY_INVOICE_FEE_AT_LINK_KEY]: larger as unknown as Prisma.JsonObject } },
        });

        await driveAgain();
        await driveAgain();
        expect(await reviewTasks()).toMatchObject([{ id: task, manuallyResolvedAt: expect.any(Date), requestPayload: { gapCents: GUEST_CENTS } }]);
        expect((await attempts()).map((row) => row.status)).toEqual(["CANCELLED", "CANCELLED"]);
        expect(billedCents()).toEqual([]);
      }, 60_000);
    });
  });

  it.each([
    { invoice: "an invoice an officer named (ALP-1198)", namedBy: "officer" as const, stillDue: 0, tasksRaised: ["PRIMARY_INVOICE_OVERBILLED", "PRIMARY_INVOICE_UNMATCHED_CASH"] },
    { invoice: "an invoice the app has just made (ALP-1294)", namedBy: null, stillDue: 20_000, tasksRaised: ["PRIMARY_INVOICE_OVERBILLED"] },
    { invoice: "one just made that its card payment pays in full (ALP-1294)", namedBy: null, stillDue: 0, tasksRaised: [] },
  ])("MUTATION: the save of $invoice waits for a cancel that read no invoice, and then records the booking as cancelled", async ({ namedBy, stillDue, tasksRaised }) => {
    const operation = await xeroSync.startXeroSyncOperation({
      direction: "OUTBOUND", entityType: "INVOICE", operationType: "CREATE", localModel: "Payment", localId: PAYMENT_ID,
      idempotencyKey: `${PAYMENT_ID}:named`, correlationKey: `${PAYMENT_ID}:named`, requestPayload: { invoices: [] },
    });
    // The cancel: lock(1), its read of the invoice, and (paused here) its status flip.
    const holding = deferred();
    const release = deferred();
    let holderPid = 0;
    let invoiceTheCancelSaw: string | null | undefined;
    const cancel = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
        const rows = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid()::int AS pid`;
        holderPid = rows[0]?.pid ?? 0;
        holding.resolve();
        await release.promise;
        invoiceTheCancelSaw = (await tx.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID }, select: { xeroInvoiceId: true } })).xeroInvoiceId;
        await tx.booking.update({ where: { id: BOOKING_ID }, data: { status: "CANCELLED" } });
      },
      { timeout: 30_000 },
    );
    await holding.promise;
    // Read while the booking still stood, as the worker's own read was.
    const { savedWithInvoiceLink } = await import("@/lib/xero-named-invoice");
    const savedWithLink = await savedWithInvoiceLink(
      { namedBy, operationId: operation.id, invoiceId: INVOICE_ID, invoiceNumber: "INV-3980", askedCents: PRICE_CENTS },
      { id: BOOKING_ID, status: "CONFIRMED" }, { invoice: { amountPaid: 40 }, paidByCard: true, countedAsCardMoney: true, cardPaymentReference: "Stripe pi_1", cardMoneyLeftOffCents: async () => 0, stillDueCents: async () => stillDue },
    );
    const save = gap.persistPrimaryInvoiceLink({
      operationId: operation.id, paymentId: PAYMENT_ID, xeroInvoiceNumber: "INV-3980", billed: gap.primaryInvoiceBilledFee(INVOICE_ID, []),
      built: { worthCents: PRICE_CENTS, lineTotalCents: PRICE_CENTS }, primaryInvoiceCashCents: 0, primaryInvoiceAttemptedCashCents: 0, savedWithLink,
    });
    let queued = 0;
    try {
      // MUTATION: without lock(1) the save commits here, behind the cancel's back.
      queued = await untilQueuedBehind(holderPid);
    } finally {
      release.resolve();
      await cancel;
    }
    expect(queued).toBe(1);
    expect(invoiceTheCancelSaw).toBeNull();
    expect(await save).toMatchObject({ bookingCancelledAtLink: true });
    // Money the app could not match is kept with the link, not in an answer a later failure replaces.
    expect((await prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: operation.id } })).requestPayload).toMatchObject(namedBy ? { unmatchedCashOnNamedInvoiceCents: 4_000 } : { primaryInvoiceBilledFee: { bookingCancelledAtLink: true } });
    // The tasks finance needs committed with that link.
    const tasks = await prisma.xeroSyncOperation.findMany({ where: { entityType: "REVIEW", localId: BOOKING_ID }, orderBy: { lastErrorCode: "asc" }, select: { lastErrorCode: true } });
    expect(tasks.map((task) => task.lastErrorCode)).toEqual(tasksRaised);
  }, 60_000);

  it("ALP-1294: the other order: a cancel that asks while the link is being saved waits for it, and reads the invoice", async () => {
    const operation = await xeroSync.startXeroSyncOperation({
      direction: "OUTBOUND", entityType: "INVOICE", operationType: "CREATE", localModel: "Payment", localId: PAYMENT_ID,
      idempotencyKey: `${PAYMENT_ID}:first`, correlationKey: `${PAYMENT_ID}:first`, requestPayload: { invoices: [] },
    });
    const holding = deferred();
    const release = deferred();
    let holderPid = 0;
    const save = gap.persistPrimaryInvoiceLink({
      operationId: operation.id, paymentId: PAYMENT_ID, xeroInvoiceNumber: "INV-1294", billed: gap.primaryInvoiceBilledFee(INVOICE_ID, []),
      built: { worthCents: PRICE_CENTS, lineTotalCents: PRICE_CENTS }, primaryInvoiceCashCents: 0, primaryInvoiceAttemptedCashCents: 0,
      savedWithLink: {
        stored: {}, foundCancelled: false,
        async raiseTasks(tx) {
          const rows = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid()::int AS pid`;
          holderPid = rows[0]?.pid ?? 0;
          holding.resolve();
          await release.promise;
        },
      },
    });
    await holding.promise;
    const cancel = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
        return (await tx.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID }, select: { xeroInvoiceId: true } })).xeroInvoiceId;
      },
      { timeout: 30_000 },
    );
    try {
      expect(await untilQueuedBehind(holderPid)).toBe(1);
    } finally {
      release.resolve();
    }
    expect(await save).not.toHaveProperty("bookingCancelledAtLink");
    expect(await cancel).toBe(INVOICE_ID);
  }, 60_000);
});
