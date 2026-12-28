/**
 * Real-PostgreSQL proof of `INV-INT-058` to its end (ALP-1198): a create Xero
 * never answered, followed through BOTH answers an officer can give (it is
 * there, it is not) for every held document. Each case proves one document of
 * the right amount, nothing waiting for ever, and true words at each step.
 *
 * REAL: the enqueues, the outbox worker, the officer's Retry and its worker, the
 * Resolve route. FAKED: Xero itself (`XeroFake`), whose answer to one write is
 * lost at the app's time limit, and which then forgets its idempotency keys.
 *
 * Ordinary Vitest runs skip the whole file. It owns its `race-1198-` rows.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { XeroSyncOperation } from "@prisma/client";
import { assertSafeRaceDbUrl } from "@/lib/__tests__/support/race-db-url";
import { assertNoForeignPendingXeroOperations } from "@/lib/__tests__/support/race-harness-outbox-guard";
import { raceSession } from "@/lib/__tests__/support/race-session-double";
import { releaseBookingJournalForTeardown } from "@/lib/__tests__/support/booking-financial-history-teardown";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import type { SuiteEnvironmentRoleDeclaration } from "@/lib/__tests__/helpers/environment-role";
import { ENVIRONMENT_ROLE_ENV_VAR } from "@/lib/environment-role-declaration";
import { frozenTestNow } from "@/lib/__tests__/helpers/clock";
import { XeroFake } from "@/test/providers/xero-fake";

vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const P = "race-1198";
const MEMBER = `${P}-member`;
const OFFICER = `${P}-officer`;
const LODGE = `${P}-lodge`;
const BOOKING = `${P}-booking`;
const PAYMENT = `${P}-payment`;
const NIGHT_1 = new Date("2026-09-10T00:00:00.000Z");
const NIGHT_2 = new Date("2026-09-11T00:00:00.000Z");
const CHECK_OUT = new Date("2026-09-12T00:00:00.000Z");

let prisma: (typeof import("@/lib/prisma"))["prisma"];
let xeroOverride: typeof import("@/lib/xero-test-client-override");
let outbox: typeof import("@/lib/xero-operation-outbox");
let retryQueue: typeof import("@/lib/xero-operation-queue");
let resolveRoute: typeof import("@/app/api/admin/xero/operations/[id]/resolve/route");
let xeroTransport: (typeof import("@/test/providers/xero-transport"))["xeroTransport"];
let withLostAnswers: (typeof import("./support/unanswered-xero-session"))["withLostAnswers"];
let role: SuiteEnvironmentRoleDeclaration | undefined;

(RUN ? describe : describe.skip)("a create Xero never answered, followed to its end - real PostgreSQL (ALP-1198)", { timeout: 90_000 }, () => {
  let fake: XeroFake;
  let xero: ReturnType<typeof withLostAnswers>;
  /** Operations another suite left finished on this database: never this one's to delete. */
  let notOurs: string[] = [];

  const bookingIds = async () => (await prisma.booking.findMany({ where: { memberId: MEMBER }, select: { id: true } })).map((row) => row.id);

  async function clean() {
    const bookings = await bookingIds();
    const own = { startsWith: P };
    await prisma.xeroSyncOperation.deleteMany({ where: { id: { notIn: notOurs } } });
    await prisma.xeroObjectLink.deleteMany({ where: { OR: [{ localId: own }, { xeroObjectId: { contains: P } }] } });
    await prisma.auditLog.deleteMany({ where: { OR: [{ memberId: { in: [MEMBER, OFFICER] } }, { subjectMemberId: MEMBER }, { targetId: own }] } });
    await prisma.bookingEvent.deleteMany({ where: { bookingId: { in: bookings } } });
    await releaseBookingJournalForTeardown(prisma, bookings);
    await prisma.bookingLedgerLine.deleteMany({ where: { bookingId: { in: bookings } } });
    await prisma.manualRefundTask.deleteMany({ where: { bookingId: { in: bookings } } });
    await prisma.memberCreditNoteAllocation.deleteMany({ where: { appliedToBookingId: { in: bookings } } });
    await prisma.memberCredit.deleteMany({ where: { memberId: MEMBER } });
    await prisma.paymentTransaction.deleteMany({ where: { payment: { bookingId: { in: bookings } } } });
    await prisma.payment.deleteMany({ where: { bookingId: { in: bookings } } });
    await prisma.bookingModification.deleteMany({ where: { bookingId: { in: bookings } } });
    await prisma.bookingGuestNight.deleteMany({ where: { bookingGuest: { bookingId: { in: bookings } } } });
    await prisma.bookingGuest.deleteMany({ where: { bookingId: { in: bookings } } });
    await prisma.booking.deleteMany({ where: { id: { in: bookings } } });
    // Each test's Xero is new, so the member has no contact in it yet.
    await prisma.member.updateMany({ where: { id: MEMBER }, data: { xeroContactId: null } });
  }

  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "Unanswered Xero creates (ALP-1198)");
    process.env.DATABASE_URL = RACE_DB_URL;
    const { declareEnvironmentRoleForSuite } = await import("@/lib/__tests__/helpers/environment-role");
    role = declareEnvironmentRoleForSuite("non-production");
    ({ prisma } = await import("@/lib/prisma"));
    await assertNoForeignPendingXeroOperations(prisma, []);
    notOurs = (await prisma.xeroSyncOperation.findMany({ select: { id: true } })).map((row) => row.id);
    xeroOverride = await import("@/lib/xero-test-client-override");
    outbox = await import("@/lib/xero-operation-outbox");
    retryQueue = await import("@/lib/xero-operation-queue");
    resolveRoute = await import("@/app/api/admin/xero/operations/[id]/resolve/route");
    ({ xeroTransport } = await import("@/test/providers/xero-transport"));
    ({ withLostAnswers } = await import("./support/unanswered-xero-session"));
    await clean();
    await prisma.member.deleteMany({ where: { id: { in: [MEMBER, OFFICER] } } });
    await prisma.lodgeSettings.deleteMany({ where: { lodgeId: LODGE } });
    await prisma.lodge.deleteMany({ where: { id: LODGE } });
    await prisma.member.create({ data: { id: MEMBER, email: `${MEMBER}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Una", lastName: "Swered", ageTier: "ADULT", canLogin: true } });
    await prisma.member.create({ data: { id: OFFICER, email: `${OFFICER}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Finn", lastName: "Ance", ageTier: "ADULT", role: "ADMIN", canLogin: true } });
    await prisma.memberAccessRole.create({ data: { memberId: OFFICER, role: "ADMIN" } });
    await prisma.lodge.create({ data: { id: LODGE, name: "Race 1198 Lodge", slug: P } });
    await prisma.lodgeSettings.create({ data: { id: LODGE, lodgeId: LODGE, capacity: 10 } });
  }, 90_000);

  beforeEach(async () => {
    vi.setSystemTime(frozenTestNow());
    await clean();
    fake = new XeroFake(`${P}-`);
    xero = withLostAnswers(xeroTransport(fake));
    xeroOverride.setXeroClientForTests(xero.session);
    raceSession.current = { user: { id: OFFICER, role: "ADMIN", accessRoles: [{ role: "ADMIN" }], canLogin: true } };
  });

  afterAll(async () => {
    try {
      vi.setSystemTime(frozenTestNow());
      raceSession.current = null;
      if (!prisma) return;
      await clean();
      await prisma.member.deleteMany({ where: { id: { in: [MEMBER, OFFICER] } } });
      await prisma.lodgeSettings.deleteMany({ where: { lodgeId: LODGE } });
      await prisma.lodge.deleteMany({ where: { id: LODGE } });
    } finally {
      xeroOverride?.resetXeroClientForTests();
      role?.restore();
    }
  }, 90_000);

  /** The rows are ordered by time: every step is a moment after the last. */
  const later = (minutes: number) => vi.setSystemTime(new Date(Date.now() + minutes * 60_000));

  /** Both workers, until neither finds anything to do, then Xero forgets every key it was given. */
  async function runWorkers() {
    for (let round = 0; round < 6; round += 1) {
      later(6);
      const retried = await retryQueue.processQueuedXeroOperationRetries({ limit: 50 }, CLUB_FORMAT_TEST);
      const sent = await outbox.processQueuedXeroOutboxOperations({ limit: 50 });
      if (retried.found + sent.found === 0) break;
    }
    fake.expireIdempotencyKeys();
    later(1);
  }

  const statuses = async (entityType: string, operationType = "CREATE") =>
    (await prisma.xeroSyncOperation.findMany({ where: { id: { notIn: notOurs }, entityType, operationType }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] })).map((row) => row.status);
  const unansweredRow = async (): Promise<XeroSyncOperation> => prisma.xeroSyncOperation.findFirstOrThrow({ where: { id: { notIn: notOurs }, lastErrorCode: "XERO_WRITE_UNANSWERED", manuallyResolvedAt: null, status: "FAILED" }, orderBy: { createdAt: "asc" } });

  async function resolve(id: string, creditNoteNumber?: string) {
    const response = await resolveRoute.POST(
      new NextRequest(`http://localhost/api/admin/xero/operations/${id}/resolve`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "Found it in Xero.", ...(creditNoteNumber ? { creditNoteNumber } : {}) }),
      }),
      { params: Promise.resolve({ id }) },
    );
    const body = (await response.json()) as { error?: string; message?: string };
    later(1);
    return { status: response.status, said: body.error ?? body.message ?? "" };
  }
  const retry = async (id: string) => {
    await retryQueue.enqueueXeroSyncOperationRetry(id, { createdByMemberId: OFFICER });
    await runWorkers();
  };

  async function internetBankingBooking(priceCents: number) {
    const nightCents = priceCents / 2;
    await prisma.booking.create({ data: { id: BOOKING, memberId: MEMBER, lodgeId: LODGE, checkIn: NIGHT_1, checkOut: CHECK_OUT, status: "PAYMENT_PENDING", totalPriceCents: priceCents, finalPriceCents: priceCents } });
    await prisma.bookingGuest.create({
      data: {
        id: `${P}-guest`, bookingId: BOOKING, memberId: MEMBER, firstName: "Una", lastName: "Swered", ageTier: "ADULT", isMember: true, stayStart: NIGHT_1, stayEnd: CHECK_OUT, priceCents,
        nights: { create: [NIGHT_1, NIGHT_2].map((stayDate) => ({ stayDate, priceCents: nightCents, priceSource: "SOLD" as const })) },
      },
    });
    await prisma.payment.create({ data: { id: PAYMENT, bookingId: BOOKING, amountCents: priceCents, source: "INTERNET_BANKING", status: "PENDING" } });
  }
  const contact = () => fake.snapshot().contacts[0]!.contactID;
  /** The booking's $200 invoice, raised; then credit applied to it from a lot, which holds a floating note of its own when `noted`. */
  async function appliedCredit(lotCents: number, appliedCents: number, noted: boolean) {
    await internetBankingBooking(20_000);
    await queueBookingInvoice();
    await runWorkers();
    const note = noted ? fake.createCreditNote("lot-note", contact(), lotCents).creditNoteID : null;
    await prisma.memberCredit.create({ data: { memberId: MEMBER, amountCents: lotCents, type: "CANCELLATION_REFUND", description: "Refunded", xeroCreditNoteId: note, createdAt: new Date(Date.now() - 86_400_000) } });
    await prisma.memberCredit.create({ data: { memberId: MEMBER, amountCents: -appliedCents, type: "BOOKING_APPLIED", description: "Applied", appliedToBookingId: BOOKING } });
    await queueAppliedCredit();
  }
  const queueAppliedCredit = () => outbox.enqueueXeroAppliedCreditAllocationOperation(BOOKING);
  const allocationCents = () => fake.snapshot().allocations.map((allocation) => allocation.amountCents);
  const noteCents = () => fake.snapshot().creditNotes.filter((note) => note.status !== "VOIDED").map((note) => note.totalCents);
  const parentRow = () => prisma.xeroSyncOperation.findFirstOrThrow({ where: { id: { notIn: notOurs }, queueType: "APPLIED_CREDIT_ALLOCATION" }, orderBy: { createdAt: "desc" } });
  const stamped = async () => (await prisma.memberCredit.findFirstOrThrow({ where: { memberId: MEMBER, type: "BOOKING_APPLIED" } })).xeroCreditNoteId;
  const invoiceCents = () => fake.snapshot().invoices.filter((invoice) => invoice.status !== "VOIDED").map((invoice) => invoice.totalCents);
  const queueBookingInvoice = () => outbox.enqueueXeroBookingInvoiceOperation(BOOKING, { invoiceEmailDelivery: null });

  describe("a booking's invoice", () => {
    it("point 1: a copy closed after the unanswered send does not hide the officer's resolve", async () => {
      await internetBankingBooking(20_000);
      xero.loseNext("createInvoices", "made");
      await queueBookingInvoice();
      await runWorkers();
      expect(invoiceCents()).toEqual([20_000]);
      const unanswered = await unansweredRow();

      await queueBookingInvoice();
      await runWorkers();
      expect(await statuses("INVOICE")).toEqual(["FAILED", "CANCELLED"]);

      // Point 5: the page still says nobody knows, and never that no invoice was raised.
      const { getBookingInvoiceSyncFault } = await import("@/lib/booking-invoice-sync-status");
      expect(await getBookingInvoiceSyncFault(BOOKING)).toMatchObject({ kind: "INVOICE_STATE_UNKNOWN", operationId: unanswered.id, action: { type: "RESOLVE" } });

      expect(await resolve(unanswered.id)).toMatchObject({ status: 200 });
      expect(await queueBookingInvoice()).toMatchObject({ queueOperationId: null, resolvedInXeroOperationId: unanswered.id });
      await runWorkers();
      expect(invoiceCents()).toEqual([20_000]);
      expect(await getBookingInvoiceSyncFault(BOOKING)).toBeNull();
    });
  });

  /** Nothing of this suite's is queued, running or still unanswered. */
  async function nothingWaiting() {
    expect(await prisma.xeroSyncOperation.findMany({ where: { id: { notIn: notOurs }, status: { in: ["PENDING", "RUNNING"] } }, select: { queueType: true, entityType: true, operationType: true, lastErrorMessage: true } })).toEqual([]);
  }
  const noteNumber = async () => (await xero.session.xero.accountingApi.getCreditNote("", fake.snapshot().creditNotes.at(-1)!.creditNoteID)).body.creditNotes![0]!.creditNoteNumber!;

  describe("credit applied to a booking's invoice", () => {
    it.each(["made", "never-arrived"] as const)("point 3: the note for a 40 dollar credit with none of its own is one note when it was %s", async (answer) => {
      xero.loseNext("createCreditNotes", answer);
      await appliedCredit(4_000, 4_000, false);
      await runWorkers();
      expect(xero.allLost()).toBe(true);
      const made = answer === "made" ? [4_000] : [];
      expect(noteCents()).toEqual(made);

      // The booking's allocation waits, naming the credit note's own operation. Nothing the app does makes another.
      const note = await unansweredRow();
      expect(note).toMatchObject({ entityType: "CREDIT_NOTE", operationType: "CREATE", localModel: "Payment" });
      expect(await parentRow()).toMatchObject({ status: "PENDING", lastErrorMessage: expect.stringMatching(new RegExp(`credit note.*${note.id}`)) });
      await queueAppliedCredit();
      await runWorkers();
      expect(noteCents()).toEqual(made);

      if (answer === "made") {
        expect(await resolve(note.id)).toMatchObject({ status: 400, said: expect.stringMatching(/credit note number/) });
        expect(await resolve(note.id, await noteNumber())).toMatchObject({ status: 200 });
      } else {
        await retry(note.id);
      }
      await runWorkers();
      expect(noteCents()).toEqual([4_000]);
      expect(allocationCents()).toEqual([4_000]);
      expect(await stamped()).toBe(fake.snapshot().creditNotes[0]!.creditNoteID);
      expect((await parentRow()).status).toBe("SUCCEEDED");
      await nothingWaiting();
    });

    it.each(["made", "never-arrived"] as const)("point 2: 40 dollars of a 100 dollar note is on the invoice once when the allocation was %s", async (answer) => {
      xero.loseNext("createCreditNoteAllocation", answer);
      await appliedCredit(10_000, 4_000, true);
      await runWorkers();
      expect(xero.allLost()).toBe(true);
      expect(allocationCents()).toEqual(answer === "made" ? [4_000] : []);

      // Nothing the app queues by itself sends it again, and Resolve is not the way out.
      await queueAppliedCredit();
      await runWorkers();
      expect(allocationCents()).toEqual(answer === "made" ? [4_000] : []);
      const parent = await prisma.xeroSyncOperation.findFirstOrThrow({ where: { queueType: "APPLIED_CREDIT_ALLOCATION", status: "FAILED" } });
      expect(await resolve(parent.id)).toMatchObject({ status: 409 });

      // Either answer: Retry looks in Xero first.
      await retry(parent.id);
      expect(allocationCents()).toEqual([4_000]);
      expect(await stamped()).not.toBeNull();
      expect(await statuses("ALLOCATION", "ALLOCATE")).not.toContain("PENDING");
      expect((await prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: parent.id } })).status).toBe("SUCCEEDED");
    });
  });
});

// The role declared above is put back, so no later suite inherits it.
(RUN ? describe : describe.skip)("ALP-1198: the unanswered-create suite puts the environment role back", () => {
  it("leaves APP_ENVIRONMENT_ROLE as it found it", () => {
    expect(role, "the suite declared its environment role").toBeDefined();
    expect(process.env[ENVIRONMENT_ROLE_ENV_VAR]).toBe(role!.before);
  });
});
