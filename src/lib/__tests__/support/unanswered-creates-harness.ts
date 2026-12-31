/**
 * ALP-1198: the shared ground of the suites that follow a create Xero never
 * answered to its end. One member, one officer and one lodge on a real
 * PostgreSQL, a fresh `XeroFake` for each test, both workers, and the officer's
 * Resolve and Retry. Every row is the suite's own (`prefix`).
 */
import { afterAll, beforeAll, beforeEach, expect, vi } from "vitest";
import { NextRequest } from "next/server";
import type { Prisma, XeroSyncOperation } from "@prisma/client";
import { assertSafeRaceDbUrl } from "@/lib/__tests__/support/race-db-url";
import { assertNoForeignPendingXeroOperations } from "@/lib/__tests__/support/race-harness-outbox-guard";
import { raceSession } from "@/lib/__tests__/support/race-session-double";
import { afterResponseWorkEnded } from "@/lib/__tests__/support/after-response-double";
import { releaseBookingJournalForTeardown } from "@/lib/__tests__/support/booking-financial-history-teardown";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import type { SuiteEnvironmentRoleDeclaration } from "@/lib/__tests__/helpers/environment-role";
import { frozenTestNow } from "@/lib/__tests__/helpers/clock";
import type { Ending } from "@/lib/__tests__/support/unanswered-xero-session";
import { XeroFake } from "@/test/providers/xero-fake";

/** The nights the suites' booking holds. */
export const NIGHT_1 = new Date("2026-09-10T00:00:00.000Z");
export const NIGHT_2 = new Date("2026-09-11T00:00:00.000Z");
export const CHECK_OUT = new Date("2026-09-12T00:00:00.000Z");

/** Call inside the suite's `describe`: it registers the hooks. */
export function unansweredCreatesHarness(P: string, raceDbUrl: string) {
  const MEMBER = `${P}-member`;
  const OFFICER = `${P}-officer`;
  const LODGE = `${P}-lodge`;
  const BOOKING = `${P}-booking`;
  const PAYMENT = `${P}-payment`;
  let prisma: (typeof import("@/lib/prisma"))["prisma"];
  let xeroOverride: typeof import("@/lib/xero-test-client-override");
  let outbox: typeof import("@/lib/xero-operation-outbox");
  let retryQueue: typeof import("@/lib/xero-operation-queue");
  let resolveRoute: typeof import("@/app/api/admin/xero/operations/[id]/resolve/route");
  let xeroTransport: (typeof import("@/test/providers/xero-transport"))["xeroTransport"];
  let withLostAnswers: (typeof import("./unanswered-xero-session"))["withLostAnswers"];
  let role: SuiteEnvironmentRoleDeclaration | undefined;
  let fake: XeroFake;
  let xero: ReturnType<typeof withLostAnswers>;
  /** Operations another suite left finished on this database: never this one's to delete. */
  let notOurs: string[] = [];
  /** The club's modules as the suite found them. Subscription invoicing asks whether Xero is on. */
  let priorModules: { xeroIntegration: boolean } | null | undefined;

  const bookingIds = async () => (await prisma.booking.findMany({ where: { memberId: MEMBER }, select: { id: true } })).map((row) => row.id);

  const alertKeys = { OR: [{ key: { startsWith: "xero-write-unanswered:" } }, { key: { startsWith: "once-ever-owed:xero-write-unanswered:" } }] };
  /** The documents the officers were told of, each once: the alert's claim, or its stored copy where nobody could be sent it yet. */
  const toldOf = async () => [...new Set((await prisma.alertCooldown.findMany({ where: alertKeys })).map((row) => row.key.split("xero-write-unanswered:")[1]!))];

  async function clean() {
    await prisma.alertCooldown.deleteMany({ where: alertKeys });
    await prisma.emailLog.deleteMany({ where: { to: { startsWith: P } } });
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
    await prisma.memberSubscriptionAgeUpAdjustment.deleteMany({ where: { memberId: MEMBER } });
    await prisma.membershipSubscriptionChargeCoverage.deleteMany({ where: { charge: { recipientMemberId: MEMBER } } });
    await prisma.membershipSubscriptionCharge.deleteMany({ where: { recipientMemberId: MEMBER } });
    await prisma.memberSubscription.deleteMany({ where: { memberId: MEMBER } });
    await prisma.membershipCancellationRequest.deleteMany({ where: { requestedByMemberId: MEMBER } });
    await prisma.memberCredit.deleteMany({ where: { memberId: MEMBER } });
    await prisma.paymentTransaction.deleteMany({ where: { payment: { bookingId: { in: bookings } } } });
    await prisma.payment.deleteMany({ where: { bookingId: { in: bookings } } });
    await prisma.bookingModification.deleteMany({ where: { bookingId: { in: bookings } } });
    await prisma.bookingGuestNight.deleteMany({ where: { bookingGuest: { bookingId: { in: bookings } } } });
    await prisma.bookingGuest.deleteMany({ where: { bookingId: { in: bookings } } });
    await prisma.groupBookingSettlement.deleteMany({ where: { groupBooking: { organiserMemberId: MEMBER } } });
    await prisma.groupBooking.deleteMany({ where: { organiserMemberId: MEMBER } });
    await prisma.booking.deleteMany({ where: { id: { in: bookings }, parentBookingId: { not: null } } });
    await prisma.booking.deleteMany({ where: { id: { in: bookings } } });
    // Each test's Xero is new, so the member has no contact in it yet.
    await prisma.member.updateMany({ where: { id: MEMBER }, data: { xeroContactId: null } });
  }

  beforeAll(async () => {
    assertSafeRaceDbUrl(raceDbUrl, "Unanswered Xero creates (ALP-1198)");
    process.env.DATABASE_URL = raceDbUrl;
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
    ({ withLostAnswers } = await import("./unanswered-xero-session"));
    await clean();
    await prisma.member.deleteMany({ where: { id: { in: [MEMBER, OFFICER] } } });
    await prisma.lodgeSettings.deleteMany({ where: { lodgeId: LODGE } });
    await prisma.lodge.deleteMany({ where: { id: LODGE } });
    await prisma.member.create({ data: { id: MEMBER, email: `${MEMBER}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Una", lastName: "Swered", ageTier: "ADULT", canLogin: true } });
    await prisma.member.create({ data: { id: OFFICER, email: `${OFFICER}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Finn", lastName: "Ance", ageTier: "ADULT", role: "ADMIN", canLogin: true } });
    await prisma.memberAccessRole.create({ data: { memberId: OFFICER, role: "ADMIN" } });
    await prisma.lodge.create({ data: { id: LODGE, name: "Race 1198 Lodge", slug: P } });
    await prisma.lodgeSettings.create({ data: { id: LODGE, lodgeId: LODGE, capacity: 10 } });
    priorModules = await prisma.clubModuleSettings.findUnique({ where: { id: "default" }, select: { xeroIntegration: true } });
    await prisma.clubModuleSettings.upsert({ where: { id: "default" }, create: { id: "default", xeroIntegration: true }, update: { xeroIntegration: true }, select: { id: true } });
  }, 90_000);

  beforeEach(async () => {
    vi.setSystemTime(frozenTestNow());
    await clean();
    // One test's 5xx answers arm the app's own cooldown, which would refuse the next test's calls.
    (await import("@/lib/xero-api-client")).resetXeroRateLimitStateForTests();
    fake = new XeroFake(`${P}-`);
    xero = withLostAnswers(xeroTransport(fake, { numberCreditNotes: true }));
    xeroOverride.setXeroClientForTests(xero.session);
    raceSession.current = { user: { id: OFFICER, role: "ADMIN", accessRoles: [{ role: "ADMIN" }], canLogin: true } };
  });

  afterAll(async () => {
    try {
      vi.setSystemTime(frozenTestNow());
      raceSession.current = null;
      if (!prisma) return;
      if (priorModules) await prisma.clubModuleSettings.update({ where: { id: "default" }, data: priorModules, select: { id: true } });
      else if (priorModules === null) await prisma.clubModuleSettings.deleteMany({ where: { id: "default" } });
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

  let stalled: Promise<unknown> = Promise.resolve();
  /** The worker `workerDies` left was only stalled: it hears Xero's answer now, and finishes what it was doing. */
  async function workerComesBack() {
    xero.answerLate();
    await stalled;
    later(1);
  }

  /** The outbox's worker dies in the send `loseNext` left hanging, and an officer resets the stale rows. */
  async function workerDies() {
    later(6);
    stalled = outbox.processQueuedXeroOutboxOperations({ limit: 50 }).catch(() => undefined);
    await vi.waitFor(() => expect(xero.allLost(), "the worker never reached the send it dies in").toBe(true), { timeout: 20_000 });
    later(16);
    const { staleRunningXeroOperationFilter, STALE_RUNNING_XERO_OPERATION_BULK_RESET_MESSAGE, writeStaleRunningXeroOperationReset } = await import("@/lib/xero-stale-operations");
    const now = new Date();
    await writeStaleRunningXeroOperationReset(staleRunningXeroOperationFilter(now), now, STALE_RUNNING_XERO_OPERATION_BULK_RESET_MESSAGE, prisma);
    fake.expireIdempotencyKeys();
    later(1);
  }

  /** The queued work runs into the ending `loseNext` asked for; then Xero is well again and has forgotten every key. */
  async function runInto(ending: Ending) {
    if (ending === "dead worker") await workerDies();
    else await runWorkers();
    expect(xero.allLost(), "the cut never ran").toBe(true);
    (await import("@/lib/xero-api-client")).resetXeroRateLimitStateForTests();
  }

  const statuses = async (entityType: string, operationType = "CREATE") =>
    (await prisma.xeroSyncOperation.findMany({ where: { id: { notIn: notOurs }, entityType, operationType }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] })).map((row) => row.status);
  /** The row that failed on the lost answer. A step's own row says more than the PARTIAL job it is part of. */
  const unansweredRow = async (): Promise<XeroSyncOperation> => {
    const unsettled = (status: string) => ({ where: { id: { notIn: notOurs }, lastErrorCode: { in: ["XERO_WRITE_UNANSWERED", "ORPHANED_STALE_RUNNING"] }, manuallyResolvedAt: null, status }, orderBy: { createdAt: "asc" as const } });
    return (await prisma.xeroSyncOperation.findFirst(unsettled("FAILED"))) ?? prisma.xeroSyncOperation.findFirstOrThrow(unsettled("PARTIAL"));
  };

  const press = (id: string, button: string, body: Record<string, unknown>) =>
    [new NextRequest(`http://localhost/api/admin/xero/operations/${id}/${button}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), { params: Promise.resolve({ id }) }] as const;

  /** The officer's Mark non-replayable, so that no copy of the row can be sent beside what they raise by hand. */
  async function markNonReplayable(id: string) {
    const { POST } = await import("@/app/api/admin/xero/operations/[id]/mark-non-replayable/route");
    expect((await POST(...press(id, "mark-non-replayable", { reason: "Raising it by hand." }))).status).toBe(200);
    later(1);
  }

  /** The officer's Resolve, with what they answer: the number of the document they found where the row asks for one, or `other` fields. */
  async function resolve(id: string, number?: string, other: { billedAnotherWay?: true; invoiceNumber?: string } = {}) {
    const row = await prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id } });
    const { resolveInvoicePrompt } = await import("@/lib/xero-resolve-invoice");
    const asksForInvoice = resolveInvoicePrompt(row).resolveInvoiceAsk !== null;
    const numbered = row.entityType !== "INVOICE" ? { creditNoteNumber: number } : asksForInvoice ? { invoiceNumber: number } : { reversalInvoiceNumber: number, operationUpdatedAt: row.updatedAt.toISOString() };
    const given = number === undefined ? other : { ...numbered, ...other };
    const response = await resolveRoute.POST(...press(id, "resolve", { reason: "Found it in Xero.", ...given }));
    const body = (await response.json()) as { error?: string; message?: string };
    await afterResponseWorkEnded();
    later(1);
    return { status: response.status, said: body.error ?? body.message ?? "" };
  }
  const queueRetry = (id: string) => retryQueue.enqueueXeroSyncOperationRetry(id, { createdByMemberId: OFFICER });
  const retry = async (id: string) => {
    await queueRetry(id);
    await runWorkers();
  };

  /** A booking of two nights, whose night prices add up to `priceCents`. */
  async function bookingOfTwoNights(id: string, priceCents: number, data: Partial<Prisma.BookingUncheckedCreateInput> = {}) {
    await prisma.booking.create({ data: { id, memberId: MEMBER, lodgeId: LODGE, checkIn: NIGHT_1, checkOut: CHECK_OUT, status: "PAYMENT_PENDING", totalPriceCents: priceCents, finalPriceCents: priceCents, ...data } });
    await prisma.bookingGuest.create({
      data: {
        id: `${id}-guest`, bookingId: id, memberId: MEMBER, firstName: "Una", lastName: "Swered", ageTier: "ADULT", isMember: true, stayStart: NIGHT_1, stayEnd: CHECK_OUT, priceCents,
        nights: { create: [NIGHT_1, NIGHT_2].map((stayDate) => ({ stayDate, priceCents: priceCents / 2, priceSource: "SOLD" as const })) },
      },
    });
  }

  async function internetBankingBooking(priceCents: number) {
    await bookingOfTwoNights(BOOKING, priceCents);
    await prisma.payment.create({ data: { id: PAYMENT, bookingId: BOOKING, amountCents: priceCents, source: "INTERNET_BANKING", status: "PENDING" } });
  }

  /** The member pays an invoice in Xero, and the app hears of it as it hears of any payment. */
  async function memberPays(invoiceId: string, cents: number) {
    fake.payInvoice(`member-pays-${invoiceId}-${cents}`, invoiceId, cents);
    const { reconcileXeroInvoice } = await import("@/lib/xero-inbound/invoice");
    await reconcileXeroInvoice(invoiceId, CLUB_FORMAT_TEST);
    await runWorkers();
  }

  /** Credit of the member's, which holds a floating note of its own, is put on the booking. Returns that note's id. */
  async function creditIsApplied(cents: number) {
    const note = fake.createCreditNote(`lot-${cents}`, contact(), cents).creditNoteID;
    await prisma.memberCredit.create({ data: { memberId: MEMBER, amountCents: cents, type: "CANCELLATION_REFUND", description: "Refunded", xeroCreditNoteId: note, createdAt: new Date(Date.now() - 86_400_000) } });
    await prisma.memberCredit.create({ data: { memberId: MEMBER, amountCents: -cents, type: "BOOKING_APPLIED", description: "Applied", appliedToBookingId: BOOKING } });
    await outbox.enqueueXeroAppliedCreditAllocationOperation(BOOKING);
    await runWorkers();
    return note;
  }

  /** The booking's nights are re-priced to `toCents`, with nothing sent to Xero. */
  async function reprice(toCents: number) {
    await prisma.bookingGuestNight.updateMany({ where: { bookingGuest: { bookingId: BOOKING } }, data: { priceCents: toCents / 2 } });
    await prisma.bookingGuest.updateMany({ where: { bookingId: BOOKING }, data: { priceCents: toCents } });
    await prisma.booking.update({ where: { id: BOOKING }, data: { totalPriceCents: toCents, finalPriceCents: toCents } });
  }

  /** An officer's edit changes the price, billed as every edit of a booking is. Returns the edit's id. */
  async function priceChanges(toCents: number) {
    const booking = await prisma.booking.findUniqueOrThrow({ where: { id: BOOKING }, include: { payment: true } });
    const priceDiffCents = toCents - booking.finalPriceCents;
    await reprice(toCents);
    const { primaryInvoiceSettlementHistory, settlesAgainstPrimaryInvoice } = await import("@/lib/booking-primary-invoice-claim");
    const newData = primaryInvoiceSettlementHistory({ settledAgainstPrimaryInvoice: settlesAgainstPrimaryInvoice(booking.payment) });
    const { id } = await prisma.bookingModification.create({ data: { bookingId: BOOKING, memberId: MEMBER, modificationType: "BATCH_MODIFY", previousData: {}, newData, priceDiffCents } });
    const { queueXeroBookingEditSettlement } = await import("@/lib/xero-booking-edit-settlement");
    const hasIssuedXeroInvoice = Boolean(booking.payment?.xeroInvoiceId);
    await queueXeroBookingEditSettlement({ bookingId: BOOKING, bookingModificationId: id, paymentId: booking.payment?.id, hasIssuedXeroInvoice, originalPaymentStatus: booking.payment?.status, priceDiffCents, primaryInvoiceBillsIncrease: !hasIssuedXeroInvoice && priceDiffCents > 0 });
    await runWorkers();
    return id;
  }

  /** A group whose organiser pays for one joiner by bank transfer, its combined invoice not asked for yet. */
  async function groupSettlement(joinerCents: number) {
    const id = `${P}-settlement`;
    const { enqueueXeroGroupSettlementInvoiceOperation } = await import("@/lib/xero-group-settlement-invoice-outbox");
    const joiner = (suffix: string, cents: number) => bookingOfTwoNights(`${P}-joiner-${suffix}`, cents, { status: "CONFIRMED", parentBookingId: BOOKING, organiserSettled: true });
    await bookingOfTwoNights(BOOKING, 10_000, { status: "PAID" });
    await joiner("a", joinerCents);
    await prisma.groupBooking.create({ data: { id: `${P}-group`, organiserBookingId: BOOKING, organiserMemberId: MEMBER, joinCode: P.toUpperCase(), paymentMode: "ORGANISER_PAYS" } });
    await prisma.groupBookingSettlement.create({ data: { id, groupBookingId: `${P}-group`, source: "INTERNET_BANKING", status: "PENDING", amountCents: joinerCents } });
    return {
      queue: (options: { newAttempt: boolean }) => enqueueXeroGroupSettlementInvoiceOperation(id, options),
      async addJoiner(cents: number) {
        await joiner("b", cents);
        await prisma.groupBookingSettlement.update({ where: { id }, data: { amountCents: { increment: cents } } });
      },
      invoiceId: async () => (await prisma.groupBookingSettlement.findUniqueOrThrow({ where: { id } })).xeroInvoiceId,
    };
  }

  /** Nothing of this suite's is queued, running or still unanswered. */
  async function nothingWaiting() {
    expect(await prisma.xeroSyncOperation.findMany({ where: { id: { notIn: notOurs }, status: { in: ["PENDING", "RUNNING"] } }, select: { queueType: true, entityType: true, operationType: true, lastErrorMessage: true } })).toEqual([]);
  }
  const noteNumber = async () => (await xero.session.xero.accountingApi.getCreditNote("", fake.snapshot().creditNotes.at(-1)!.creditNoteID)).body.creditNotes![0]!.creditNoteNumber!;

  const invoiceNumber = async () => (await xero.session.xero.accountingApi.getInvoice("", fake.snapshot().invoices.at(-1)!.invoiceID)).body.invoices![0]!.invoiceNumber!;

  const contact = () => fake.snapshot().contacts[0]!.contactID;
  const allocationCents = () => fake.snapshot().allocations.map((allocation) => allocation.amountCents);
  const noteCents = () => fake.snapshot().creditNotes.filter((note) => note.status !== "VOIDED").map((note) => note.totalCents);
  const invoiceCents = () => fake.snapshot().invoices.filter((invoice) => invoice.status !== "VOIDED").map((invoice) => invoice.totalCents);

  const paymentCents = () => fake.snapshot().payments.filter((payment) => payment.status !== "DELETED").map((payment) => payment.amountCents);

  return {
    toldOf,
    MEMBER, OFFICER, LODGE, BOOKING, PAYMENT,
    get prisma() { return prisma; },
    get outbox() { return outbox; },
    get fake() { return fake; },
    get xero() { return xero; },
    get role() { return role; },
    ours: () => ({ id: { notIn: notOurs } }),
    later, runWorkers, runInto, workerComesBack, statuses, unansweredRow, markNonReplayable, resolve, queueRetry, retry, memberPays, creditIsApplied, reprice, priceChanges, bookingOfTwoNights, internetBankingBooking, groupSettlement, nothingWaiting, noteNumber, invoiceNumber, contact, allocationCents, noteCents, invoiceCents, paymentCents,
  };
}
