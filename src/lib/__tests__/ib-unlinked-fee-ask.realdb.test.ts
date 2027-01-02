/**
 * Real-PostgreSQL proof for #5288 (owner decision, 20 Nov 2026): an edit that
 * raises what a PAID Internet Banking booking is worth, before its primary Xero
 * invoice is linked, emails the replacement balance and payment reference, and
 * bills it by raising the primary invoice now. That invoice bills the price plus
 * every recorded fee (`buildPrimaryInvoiceLines`), with the applied credit
 * allocated against it, so the increase is on one Xero document by
 * construction and no supplementary invoice is raised beside it.
 *
 * THE AMOUNT ASKED IS WHAT THAT INVOICE SHOWS AS DUE (owner decision, 28 Nov
 * 2026), not this edit's increase: its lines' total less the applied credit the
 * allocation will put against it. The two differ when an earlier fee was never
 * asked for and when an earlier reduction left credit with the club; both are
 * proved below against the create's own line builder and the allocation
 * engine's own credit read. Xero is not asked to email the invoice: the
 * booking-changed email is the ask.
 *
 * THE EDIT IS THE REAL DOOR: `modifyBookingDates` and `modifyBookingBatch`,
 * under their real locks and post-lock re-read. The invoice's provider leg is
 * stood in for as `primary-invoice-edit-race.realdb.test.ts` does: the create's
 * own snapshot read and line builder, then the real link save and gap check.
 *
 * #5528 (owner decision 27 Nov 2026, "invoice to follow"): once the primary
 * invoice is linked, an increase is billed on a supplementary invoice, so the
 * email says that invoice will follow and names none; the outbox's create of
 * it, against a fake Xero, sends the member its number.
 *
 * ALP-1069 (`INV-LOCKOUT-073`): the same edits saved "without emailing". The
 * member is sent one payment request for that same amount instead of the
 * booking-changed email, as soon as the edit commits. If that send fails, the
 * email retry job sends it, and its check (`replayStillWanted`) holds it to
 * what is still owed.
 *
 * Ordinary Vitest runs skip the whole file. It reuses the guarded, disposable
 * loopback PostgreSQL the shard provisions (#1881); it cleans its own
 * uniquely-namespaced `race-5288-` fixtures and restores the module settings it
 * changes.
 */
import { Role, type PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { releaseBookingJournalForTeardown } from "./support/booking-financial-history-teardown";

import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { assertSafeRaceDbUrl } from "@/lib/__tests__/support/race-db-url";
import { realElapsedMs } from "@/lib/__tests__/helpers/clock";
import { captureMail } from "@/lib/__tests__/support/captured-mail";
import { memberMoneyTestContext } from "@/lib/__tests__/support/member-money-fixtures";
import { fakeXero, runOutboxRow, type SentDocument } from "@/lib/__tests__/support/xero-queued-request-fixtures";

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const OWNER_ID = "race-5288-owner";
const OFFICER_ID = "race-5288-officer";
const LODGE_ID = "race-5288-lodge";
const SEASON_ID = "race-5288-season";
const BOOKING_ID = "race-5288-booking";
const GUEST_ID = "race-5288-guest";
const PAYMENT_ID = "race-5288-payment";
const PRIMARY_ID = "race-5288-primary";
const INVOICE_ID = "race-5288-xero-invoice";
const REFERENCE = "BOOKING-RACE5288";
// Nine days out against the frozen suite clock (1 July 2026): the 50% tier.
const CHECK_IN = new Date("2026-07-10T00:00:00.000Z");
const NIGHT_2 = new Date("2026-07-11T00:00:00.000Z");
const CHECK_OUT = new Date("2026-07-12T00:00:00.000Z");
// Nineteen days out, same length: the price is unchanged, so the fee alone is owed.
const MOVED = { checkIn: "2026-07-20", checkOut: "2026-07-22" };
// Eleven days out: past the ten-day tier one test adds, so that a move here and a move on to MOVED each cross one.
const NUDGED = { checkIn: "2026-07-12", checkOut: "2026-07-14" };
// The seeded stay, and its first night alone.
const SEEDED = { checkIn: "2026-07-10", checkOut: "2026-07-12" };
const SHORTENED = { checkIn: "2026-07-10", checkOut: "2026-07-11" };
// One night longer than MOVED, for a later edit of the moved stay.
const MOVED_LONGER = { checkIn: "2026-07-20", checkOut: "2026-07-23" };
/** Those moves saved "without emailing the member". */
const SILENT_MOVED = { ...MOVED, notifyMember: false };
const SILENT_MOVED_LONGER = { ...MOVED_LONGER, notifyMember: false };
const NIGHT_CENTS = 5_000;
const PRICE_CENTS = 2 * NIGHT_CENTS;
/** (100% - 50%) of the original price: the fee the policy sets for the move. */
const FEE_CENTS = PRICE_CENTS / 2;
const IB_ASK = /An additional Internet Banking payment of \$50\.00 is required\./;
const BALANCE_ASK = /The amount now due on this booking is \$(\d+)\.(\d\d) by Internet Banking\. This replaces any earlier amount we asked for\./;

let prisma: PrismaClient;
let batchService: typeof import("@/lib/booking-batch-modification-service");
let dateService: typeof import("@/lib/booking-date-modification-service");
let clubTimeServer: typeof import("@/lib/club-time/server");
let confirmationSync: typeof import("@/lib/booking-ledger-confirmation-sync");
let editSettlement: typeof import("@/lib/xero-booking-edit-settlement");
let outbox: typeof import("@/lib/xero-operation-outbox");
let ledgerAsk: typeof import("@/lib/additional-payment-ask");
let snapshot: typeof import("@/lib/xero-primary-invoice-read");
let primaryLines: typeof import("@/lib/xero-primary-invoice-lines");
let gap: typeof import("@/lib/xero-primary-invoice-fee-gap");
let invoices: typeof import("@/lib/xero-booking-invoices");
let paymentState: typeof import("@/lib/booking-payment-state");
let lineItems: typeof import("@/lib/xero-modification-line-items");
let mappings: typeof import("@/lib/xero-mappings");
let taxRendering: typeof import("@/lib/xero-tax-rendering");
let appliedCreditState: typeof import("@/lib/xero-applied-credit-ledger-state");
/** ALP-1069: the mail server of the tests that see an email go out. */
let mail: Awaited<ReturnType<typeof captureMail>>;
const pendingXeroWork: Promise<unknown>[] = [];
let restoreXeroQueue: (() => void) | undefined;
let priorModules: { xeroIntegration: boolean } | null | undefined;

async function modificationIds(): Promise<string[]> {
  const rows = await prisma.bookingModification.findMany({ where: { bookingId: BOOKING_ID }, select: { id: true } });
  return rows.map((row) => row.id);
}

async function drainXeroWork(): Promise<void> {
  while (pendingXeroWork.length > 0) await Promise.allSettled(pendingXeroWork.splice(0));
}

async function clean(): Promise<void> {
  await drainXeroWork();
  const localIds = [BOOKING_ID, PAYMENT_ID, ...(await modificationIds())];
  await prisma.xeroSyncOperation.deleteMany({ where: { localId: { in: localIds } } });
  await prisma.xeroObjectLink.deleteMany({ where: { OR: [{ localId: { in: localIds } }, { xeroObjectId: INVOICE_ID }] } });
  await prisma.emailLog.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.auditLog.deleteMany({
    where: {
      OR: [
        { targetId: BOOKING_ID },
        { entityId: { in: [BOOKING_ID, PAYMENT_ID] } },
        { memberId: { in: [OWNER_ID, OFFICER_ID] } },
        { actorMemberId: { in: [OWNER_ID, OFFICER_ID] } },
        { subjectMemberId: OWNER_ID },
      ],
    },
  });
  await prisma.paymentRecoveryOperation.deleteMany({ where: { bookingId: BOOKING_ID } });
  await releaseBookingJournalForTeardown(prisma, [BOOKING_ID]);
  await prisma.bookingLedgerLine.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.bookingEvent.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.manualRefundTask.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.memberCredit.deleteMany({ where: { memberId: OWNER_ID } });
  await prisma.bookingModification.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.hostingCoverageReevaluation.deleteMany({ where: { memberId: OWNER_ID } });
  await prisma.hostingCoverageIncident.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.bedAllocation.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.paymentTransaction.deleteMany({ where: { payment: { bookingId: BOOKING_ID } } });
  await prisma.payment.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.bookingGuestNight.deleteMany({ where: { bookingGuest: { bookingId: BOOKING_ID } } });
  await prisma.bookingGuest.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.booking.deleteMany({ where: { id: BOOKING_ID } });
}

async function setXeroModule(on: boolean): Promise<void> {
  await prisma.clubModuleSettings.upsert({
    where: { id: "default" },
    create: { id: "default", xeroIntegration: on },
    update: { xeroIntegration: on },
    select: { id: true },
  });
}

/**
 * The #5288 shape: a PAID Internet Banking booking whose whole price account
 * credit settled, nothing captured, no primary invoice linked yet - one guest,
 * two nights, the credit on the ledger as the settle posted it.
 */
async function seed(bankCashCents = 0): Promise<void> {
  const creditCents = PRICE_CENTS - bankCashCents;
  await prisma.booking.create({
    data: {
      id: BOOKING_ID,
      memberId: OWNER_ID,
      lodgeId: LODGE_ID,
      checkIn: CHECK_IN,
      checkOut: CHECK_OUT,
      status: "PAID",
      totalPriceCents: PRICE_CENTS,
      finalPriceCents: PRICE_CENTS,
    },
  });
  await prisma.bookingGuest.create({
    data: {
      id: GUEST_ID,
      bookingId: BOOKING_ID,
      firstName: "Credit",
      lastName: "Guest",
      ageTier: "ADULT",
      isMember: false,
      stayStart: CHECK_IN,
      stayEnd: CHECK_OUT,
      priceCents: PRICE_CENTS,
      nights: {
        create: [
          { stayDate: CHECK_IN, priceCents: NIGHT_CENTS, priceSource: "SOLD" },
          { stayDate: NIGHT_2, priceCents: NIGHT_CENTS, priceSource: "SOLD" },
        ],
      },
    },
  });
  await prisma.payment.create({
    data: {
      id: PAYMENT_ID,
      bookingId: BOOKING_ID,
      amountCents: bankCashCents,
      creditAppliedCents: creditCents,
      source: "INTERNET_BANKING",
      status: "SUCCEEDED",
      reference: REFERENCE,
      internetBankingHoldSlots: false,
      transactions: {
        create: {
          id: PRIMARY_ID,
          kind: "PRIMARY",
          source: "INTERNET_BANKING",
          amountCents: bankCashCents,
          status: "SUCCEEDED",
          reference: REFERENCE,
          reason: "internet_banking_booking_payment",
        },
      },
    },
  });
  await prisma.memberCredit.create({
    data: { memberId: OWNER_ID, amountCents: -creditCents, type: "BOOKING_APPLIED", appliedToBookingId: BOOKING_ID, description: "Applied at booking" },
  });
  await prisma.$transaction((tx) =>
    confirmationSync.postStoredBookingConfirmationLedgerLines(tx, BOOKING_ID, memberMoneyTestContext()),
  );
}

/** The invoice job's link, as the create saves it: on the payment, its PRIMARY row, and the active link. */
async function linkInvoice(): Promise<void> {
  await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { xeroInvoiceId: INVOICE_ID, xeroInvoiceNumber: "INV-5288" } });
  await prisma.paymentTransaction.update({ where: { id: PRIMARY_ID }, data: { xeroInvoiceId: INVOICE_ID, xeroInvoiceNumber: "INV-5288" } });
  await prisma.xeroObjectLink.create({
    data: { localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "INVOICE", xeroObjectId: INVOICE_ID, role: "PRIMARY_INVOICE", active: true },
  });
}

type Move = { checkIn: string; checkOut: string; notifyMember?: boolean };
type BatchEdit = Partial<Move> & { addGuests?: object[]; removeGuestIds?: string[] };

/** `run` with the season's non-member nights at these cents by age tier; the seeded guest's nights were sold and keep their price. */
async function withAddedGuestRates(rates: Partial<Record<"ADULT" | "CHILD", number>>, run: () => Promise<unknown>): Promise<void> {
  const { id: membershipTypeId } = await prisma.membershipType.findUniqueOrThrow({ where: { key: "NON_MEMBER" } });
  const where = { seasonId: SEASON_ID, membershipTypeId };
  const before = await prisma.membershipTypeSeasonRate.findMany({ where });
  await prisma.membershipTypeSeasonRate.deleteMany({ where });
  await prisma.membershipTypeSeasonRate.createMany({
    data: Object.entries(rates).map(([ageTier, pricePerNightCents]) => ({ ...where, ageTier: ageTier as "ADULT" | "CHILD", pricePerNightCents })),
  });
  try {
    await run();
  } finally {
    await prisma.membershipTypeSeasonRate.deleteMany({ where });
    await prisma.membershipTypeSeasonRate.createMany({ data: before });
  }
}

async function moveByDates(input: Move = MOVED) {
  return dateService.modifyBookingDates({
    bookingId: BOOKING_ID,
    actor: { id: OFFICER_ID, role: Role.ADMIN },
    input: input as never,
    ipAddress: "127.0.0.1",
  });
}

async function moveByBatch(input: BatchEdit = MOVED) {
  return batchService.modifyBookingBatch({
    bookingId: BOOKING_ID,
    actor: { id: OFFICER_ID, role: Role.ADMIN },
    input: input as never,
    ipAddress: "127.0.0.1",
    todayAtClub: (await clubTimeServer.clubTime()).today(),
    format: CLUB_FORMAT_TEST,
  });
}

async function primaryInvoiceOps() {
  return prisma.xeroSyncOperation.findMany({
    where: { localModel: "Payment", localId: PAYMENT_ID, entityType: "INVOICE", operationType: "CREATE" },
    select: { id: true, status: true, invoiceEmailDelivery: true },
  });
}

async function allocationOps() {
  return prisma.xeroSyncOperation.findMany({
    where: { localModel: "Payment", localId: PAYMENT_ID, entityType: "ALLOCATION" },
    select: { status: true },
  });
}

async function supplementaryInvoiceOps() {
  return prisma.xeroSyncOperation.findMany({
    where: { localModel: "BookingModification", localId: { in: await modificationIds() }, queueType: "SUPPLEMENTARY_INVOICE" },
    select: { localId: true, status: true, requestPayload: true },
  });
}

/**
 * A create queued before the edit with no instruction, as the missing-invoices
 * tool queues it, that failed while Xero was down; then the edit, whose own
 * create fails too. Returns the first create's id.
 */
async function createFailedBeforeTheEdit(move: Move = MOVED): Promise<string> {
  const queued = await outbox.enqueueXeroBookingInvoiceOperation(BOOKING_ID, { invoiceEmailDelivery: null });
  const failed = queued.queueOperationId!;
  await prisma.xeroSyncOperation.update({ where: { id: failed }, data: { status: "FAILED" } });
  await moveByDates(move);
  await drainXeroWork();
  // One create may be active per booking, so a Retry of the first waits on this one ending.
  await prisma.xeroSyncOperation.updateMany({ where: { localId: PAYMENT_ID, entityType: "INVOICE", status: "PENDING" }, data: { status: "FAILED" } });
  return failed;
}

/**
 * A fake Xero on an installation cleared to send invoice emails, for `run`:
 * what Xero was sent, and how many invoice emails it was asked for. No provider
 * is called. `duringCreate`, when given, happens once, as the worker's
 * `createInvoices` is in flight; throw there and that call fails.
 */
async function withFakeXero(run: () => Promise<unknown>, duringCreate?: () => Promise<void>): Promise<{ sent: SentDocument[]; invoiceEmails: number }> {
  const sent: SentDocument[] = [];
  const invoiceEmail = await import("@/lib/xero-invoice-email");
  const apiClient = await import("@/lib/xero-api-client");
  const restoreXero = await fakeXero("race-5288-", sent, new Map());
  let inFlight = duringCreate;
  vi.mocked(apiClient.callXeroApi).mockImplementation((async (call: () => unknown, options?: { operation?: string }) => {
    if (inFlight && options?.operation === "createInvoices") {
      const happens = inFlight;
      inFlight = undefined;
      await happens();
    }
    return call();
  }) as never);
  const policy = vi.spyOn(invoiceEmail, "resolveXeroInvoiceEmailPolicy").mockResolvedValue({ kind: "allow", clearance: {} } as never);
  const email = vi.spyOn(invoiceEmail, "sendXeroInvoiceEmail").mockResolvedValue({ body: { emailed: true } } as never);
  try {
    await run();
    await drainXeroWork();
    return { sent, invoiceEmails: email.mock.calls.length };
  } finally {
    for (const spy of [policy, email]) spy.mockRestore();
    restoreXero();
  }
}

/** An officer's Retry of a primary-invoice create (`retryXeroSyncOperation`). */
async function officerRetry(operationId: string): Promise<{ sent: SentDocument[]; invoiceEmails: number }> {
  const { retryXeroSyncOperation } = await import("@/lib/xero-operation-retry");
  return withFakeXero(() => retryXeroSyncOperation(operationId, CLUB_FORMAT_TEST, { createdByMemberId: OFFICER_ID }));
}

/**
 * #5603: the outbox worker claims a create queued before the edit, with no
 * instruction, and the booking is edited while its `createInvoices` is in
 * flight; `failing` then fails that call. The real claim, edit and outcome
 * writers throughout.
 */
async function editWhileTheCreateRuns({ failing, move = MOVED }: { failing: boolean; move?: Move }) {
  const queued = await outbox.enqueueXeroBookingInvoiceOperation(BOOKING_ID, { invoiceEmailDelivery: null });
  const id = queued.queueOperationId!;
  let statusAtEdit: string | undefined;
  const run = await withFakeXero(
    () => runOutboxRow(prisma, id, "race-5288-"),
    async () => {
      statusAtEdit = (await primaryInvoiceOps()).find((create) => create.id === id)?.status;
      await moveByDates(move);
      await drainXeroWork();
      if (failing) throw new Error("race-5288: Xero refused the invoice");
    },
  );
  expect(statusAtEdit).toBe("RUNNING");
  return { id, run };
}

/**
 * The member's "Booking Modified" email, once the door's unawaited send has
 * written it. Polled by hand, not with `vi.waitFor`: under the faked `Date` that
 * advances the frozen clock by each interval, and later cases run on that clock.
 */
async function modifiedEmailHtml(): Promise<string> {
  const started = process.hrtime.bigint();
  for (;;) {
    const row = await prisma.emailLog.findFirst({
      where: { bookingId: BOOKING_ID, templateName: "booking-modified" },
      orderBy: { createdAt: "desc" },
      select: { htmlBody: true, bookingRetryHtmlBody: true },
    });
    if (row) return row.bookingRetryHtmlBody ?? row.htmlBody ?? "";
    if (realElapsedMs(started) > 10_000) throw new Error("no booking-modified email yet");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** #5528: the member's "Invoice for your booking change" emails for this booking. */
async function changeInvoiceEmails(): Promise<Array<{ id: string; html: string }>> {
  const rows = await prisma.emailLog.findMany({
    where: { bookingId: BOOKING_ID, templateName: "booking-change-invoice" },
    select: { id: true, htmlBody: true, bookingRetryHtmlBody: true },
  });
  return rows.map((row) => ({ id: row.id, html: row.bookingRetryHtmlBody ?? row.htmlBody ?? "" }));
}

/**
 * #5528: the outbox worker running this change's queued supplementary invoice
 * against a fake Xero: what Xero was sent, and the invoice link it stored.
 */
async function raiseQueuedSupplementaryInvoice(modificationId: string) {
  const sent: SentDocument[] = [];
  const restoreXero = await fakeXero("race-5288-", sent, new Map());
  try {
    const [row] = await prisma.xeroSyncOperation.findMany({
      where: { localModel: "BookingModification", localId: modificationId, queueType: "SUPPLEMENTARY_INVOICE", status: "PENDING" },
      select: { id: true },
    });
    // The oldest row, so the scan takes it first, alone.
    const oldest = new Date(Date.UTC(2020, 0, 1));
    await prisma.$executeRaw`UPDATE "XeroSyncOperation" SET "createdAt" = ${oldest}, "updatedAt" = ${oldest} WHERE "id" = ${row!.id}`;
    await outbox.processQueuedXeroOutboxOperations({ limit: 1 });
    const invoice = await prisma.xeroObjectLink.findFirstOrThrow({
      where: { localModel: "BookingModification", localId: modificationId, role: "SUPPLEMENTARY_INVOICE" },
      select: { xeroObjectId: true, xeroObjectNumber: true },
    });
    return { sent, invoice: { xeroObjectId: invoice.xeroObjectId, xeroObjectNumber: invoice.xeroObjectNumber ?? "" } };
  } finally {
    restoreXero();
  }
}

/** ALP-1069: this booking's payment requests, oldest first. */
async function paymentRequests() {
  const rows = await prisma.emailLog.findMany({
    where: { bookingId: BOOKING_ID, templateName: "booking-change-payment-request" },
    orderBy: { createdAt: "asc" },
  });
  return rows.map((row) => ({ row, html: row.bookingRetryHtmlBody ?? row.htmlBody ?? "" }));
}

/** The audit rows of one action on this booking, once the unawaited writer has written one. */
async function auditRows(action: string) {
  const started = process.hrtime.bigint();
  for (;;) {
    const rows = await prisma.auditLog.findMany({ where: { targetId: BOOKING_ID, action } });
    if (rows.length > 0) return rows;
    if (realElapsedMs(started) > 10_000) throw new Error(`no ${action} audit row yet`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** How many "Booking Modified" emails this booking has, whatever became of them. */
async function modifiedEmails(): Promise<number> {
  return prisma.emailLog.count({ where: { bookingId: BOOKING_ID, templateName: "booking-modified" } });
}

/**
 * The silent edit's one request, once the door has written it: for `cents`, how
 * to pay it, and never the invoice's gross. The door sends no "Booking
 * Modified": its audit row follows the request's, so by now one would be there.
 */
async function expectOnePaymentRequest(cents = FEE_CENTS, firstSend: "sent" | "delayed" = "sent") {
  await drainXeroWork();
  await auditRows(`booking.paymentRequest.${firstSend}`);
  const requests = await paymentRequests();
  expect(requests).toHaveLength(1);
  const [{ row, html }] = requests as [(typeof requests)[number]];
  const asked = BALANCE_ASK.exec(html);
  expect(asked && Number(asked[1]) * 100 + Number(asked[2])).toBe(cents);
  expect(html).toContain(`Payment reference: ${REFERENCE}.`);
  expect(html).not.toContain(`$${((PRICE_CENTS + cents) / 100).toFixed(2)}`);
  expect(row).toMatchObject({ status: firstSend === "sent" ? "SENT" : "FAILED", attempts: 1, bookingRecipientMemberId: OWNER_ID });
  expect(await modifiedEmails()).toBe(0);
  return row;
}

/** An edit saved without emailing whose request the mail server refused: the row it left for the email retry job. */
async function requestThatFailedToSend(edit: () => Promise<unknown> = () => moveByDates(SILENT_MOVED), cents = FEE_CENTS) {
  mail.failNext();
  await edit();
  return expectOnePaymentRequest(cents, "delayed");
}

/** What the email retry job decides about a request before it claims it, and the row it leaves. */
async function retryJobDecision(id: string) {
  const { replayStillWanted } = await import("@/lib/email/retry-still-wanted");
  const send = await replayStillWanted(await prisma.emailLog.findUniqueOrThrow({ where: { id } }));
  const row = await prisma.emailLog.findUniqueOrThrow({ where: { id } });
  return { send, status: row.status, attempts: row.attempts, reason: row.errorMessage };
}

const SENDS = { send: true, status: "FAILED", attempts: 1 };
/** Retired: at the retry ceiling, so it is on the officers' Email Deliverability page, with the reason. */
const retiredBecause = (why: string) => ({ send: false, status: "FAILED", attempts: 3, reason: `Not retried: no longer wanted (${why}).` });

/** The arguments of every `sendSilentEditPaymentRequest` call for this booking during `run`, each let through and finished. */
async function withRequestHelper(run: () => Promise<unknown>) {
  const helper = await import("@/lib/silent-edit-payment-request");
  const send = helper.sendSilentEditPaymentRequest;
  const calls: Array<Parameters<typeof send>> = [];
  const sends: Promise<void>[] = [];
  const spy = vi.spyOn(helper, "sendSilentEditPaymentRequest").mockImplementation((...args) => {
    const sent = send(...args);
    if (args[0].edit.booking.id === BOOKING_ID) calls.push(args);
    sends.push(sent);
    return sent;
  });
  try {
    await run();
    await drainXeroWork();
    await Promise.all(sends);
    return calls;
  } finally {
    spy.mockRestore();
  }
}

/** The sentence that asks, and how to pay it: from the amount to the end of its paragraph. */
function paymentNote(html: string): string {
  return /The amount now due on this booking is[^<]*/.exec(html)?.[0].trim() ?? "";
}

/** The seeded booking before anything settled it: $100 owed by bank transfer, no credit applied. */
async function makeUnpaid(): Promise<void> {
  await prisma.memberCredit.deleteMany({ where: { memberId: OWNER_ID } });
  await prisma.booking.update({ where: { id: BOOKING_ID }, data: { status: "PAYMENT_PENDING" } });
  await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { amountCents: PRICE_CENTS, creditAppliedCents: 0, status: "PENDING" } });
  await prisma.paymentTransaction.update({ where: { id: PRIMARY_ID }, data: { amountCents: PRICE_CENTS, status: "PENDING" } });
}

/** `readHoldPaymentEvidence`'s live read of the linked invoice, answered by `invoice`; a function throws. Returns how often Xero was asked. */
async function withInvoiceInXero<T>(invoice: Record<string, unknown> | (() => never), run: () => Promise<T>): Promise<{ result: T; reads: number }> {
  const apiClient = await import("@/lib/xero-api-client");
  const client = vi.spyOn(apiClient, "getAuthenticatedXeroClient").mockResolvedValue({ xero: { accountingApi: {} }, tenantId: "race-5288" } as never);
  const read = vi.spyOn(apiClient, "callXeroApi").mockImplementation((async () =>
    typeof invoice === "function" ? invoice() : { body: { invoices: [{ invoiceID: INVOICE_ID, status: "AUTHORISED", ...invoice }] } }) as never);
  try {
    return { result: await run(), reads: read.mock.calls.length };
  } finally {
    client.mockRestore();
    read.mockRestore();
  }
}

/** The allocation job's stamp: the applied credit is now on the invoice, so none of it is unallocated. */
async function allocateCreditInXero(): Promise<void> {
  await prisma.memberCredit.updateMany({ where: { appliedToBookingId: BOOKING_ID, type: "BOOKING_APPLIED" }, data: { xeroCreditNoteId: "race-5288-xero-note" } });
}

/** `INV-PAY-047`'s typed census and its SQL twin, for this booking. */
async function censusVerdicts() {
  const census = await import("@/lib/booking-ledger-census");
  const typed = (await census.loadBookingLedgerCensus()).find((row) => row.bookingId === BOOKING_ID);
  const raw = (await prisma.$queryRawUnsafe<Array<{ bookingId: string; residualCents: number; billedInXero: boolean }>>(
    ledgerAsk.bookingLedgerCensusSql(),
  )).find((row) => row.bookingId === BOOKING_ID);
  return { typed, raw };
}

/** The primary invoice as the create builds it now: its own snapshot read and line builder. */
async function buildPrimaryInvoiceAsTheCreateDoes() {
  const { booking: read, markedModificationIdsAtBuild } = await snapshot.readBookingForPrimaryInvoice(BOOKING_ID);
  const booking = read!;
  const built = primaryLines.buildPrimaryInvoiceLines({
    guests: booking.guests.map((guest) => ({
      firstName: guest.firstName,
      lastName: guest.lastName,
      ageTier: guest.ageTier,
      isMember: guest.isMember,
      priceCents: guest.priceCents,
      nights: guest.nights.map((night) => ({ stayDate: night.stayDate, priceCents: night.priceCents })),
    })),
    checkIn: booking.checkIn,
    checkOut: booking.checkOut,
    nights: Math.round((booking.checkOut.getTime() - booking.checkIn.getTime()) / 86_400_000),
    hutFeeMapping: { code: "200", itemCode: null, codeExplicitlyConfigured: false },
    hutFeeItemCodeMap: await mappings.getHutFeeItemCodeMap(),
    seasonType: "WINTER",
    promo: { aggregateCents: 0, redemptions: [], adjustmentRows: [], firstGuest: null },
    changeFeeCents: paymentState.recordedChangeFeeCents(booking.payment),
    taxRendering: taxRendering.BASELINE_XERO_TAX_RENDERING,
  });
  return { booking, built, markedModificationIdsAtBuild, lineTotalCents: lineItems.invoiceLineItemsTotalCents(built.lines) };
}

/** What the latest booking-changed email asks the member to pay by bank transfer, in cents; null when it asks nothing. */
async function emailAskedCents(): Promise<number | null> {
  const html = await modifiedEmailHtml();
  expect(html).not.toContain("An additional Internet Banking payment");
  const asked = BALANCE_ASK.exec(html);
  return asked ? Number(asked[1]) * 100 + Number(asked[2]) : null;
}

/**
 * THE OWNER'S RULE (28 Nov 2026): the email asks for what the new primary
 * invoice shows as due - its lines as the create builds them, less the applied
 * credit the allocation engine will put against it. Returns that amount.
 */
async function expectEmailAsksInvoiceDue(): Promise<number> {
  await drainXeroWork();
  const { lineTotalCents } = await buildPrimaryInvoiceAsTheCreateDoes();
  const dueCents = lineTotalCents - (await appliedCreditState.unallocatedAppliedCents(BOOKING_ID));
  expect(await emailAskedCents()).toBe(dueCents);
  return dueCents;
}

/** The fee-only move's asks: the email, one primary invoice and its credit allocation, and the census. */
async function expectFeeAskedOnNewPrimaryInvoice(): Promise<void> {
  await drainXeroWork();
  const html = await modifiedEmailHtml();
  expect(html).toMatch(BALANCE_ASK);
  expect(html).toContain(`Payment reference: ${REFERENCE}.`);
  expect(await expectEmailAsksInvoiceDue()).toBe(FEE_CENTS);

  // Raised unemailed: Xero's email would go out before the credit is allocated.
  expect(await primaryInvoiceOps()).toEqual([expect.objectContaining({ status: "PENDING", invoiceEmailDelivery: "ASKED_BY_EDIT" })]);
  expect(await allocationOps()).toEqual([{ status: "PENDING" }]);
  expect(await supplementaryInvoiceOps()).toEqual([]);

  const { typed, raw } = await censusVerdicts();
  expect(typed).toMatchObject({ residualCents: FEE_CENTS, verdict: "billedInXero" });
  expect(raw).toMatchObject({ residualCents: FEE_CENTS, billedInXero: true });
}

(RUN ? describe : describe.skip)("#5288: an unlinked Internet Banking booking's edit increase is asked for, on PostgreSQL", () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "IB unlinked fee ask");
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = (await import("@/lib/prisma")) as unknown as { prisma: PrismaClient });
    batchService = await import("@/lib/booking-batch-modification-service");
    dateService = await import("@/lib/booking-date-modification-service");
    clubTimeServer = await import("@/lib/club-time/server");
    confirmationSync = await import("@/lib/booking-ledger-confirmation-sync");
    editSettlement = await import("@/lib/xero-booking-edit-settlement");
    outbox = await import("@/lib/xero-operation-outbox");
    ledgerAsk = await import("@/lib/additional-payment-ask");
    snapshot = await import("@/lib/xero-primary-invoice-read");
    primaryLines = await import("@/lib/xero-primary-invoice-lines");
    gap = await import("@/lib/xero-primary-invoice-fee-gap");
    invoices = await import("@/lib/xero-booking-invoices");
    paymentState = await import("@/lib/booking-payment-state");
    lineItems = await import("@/lib/xero-modification-line-items");
    mappings = await import("@/lib/xero-mappings");
    taxRendering = await import("@/lib/xero-tax-rendering");
    appliedCreditState = await import("@/lib/xero-applied-credit-ledger-state");
    const queue = editSettlement.queueXeroBookingEditSettlement;
    // Pass through calls unless the current case installs a double.
    const spy = vi.spyOn(editSettlement, "queueXeroBookingEditSettlement").mockImplementation((input) => {
      const pending = queue(input);
      if (input.bookingId === BOOKING_ID) pendingXeroWork.push(pending);
      return pending;
    });
    restoreXeroQueue = () => spy.mockRestore();

    priorModules = await prisma.clubModuleSettings.findUnique({ where: { id: "default" }, select: { xeroIntegration: true } });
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
    await prisma.lodge.create({ data: { id: LODGE_ID, name: "Race 5288 Lodge", slug: "race-5288" } });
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
        name: "Race 5288 winter",
        type: "WINTER",
        startDate: new Date("2026-07-01T00:00:00.000Z"),
        endDate: new Date("2026-08-31T00:00:00.000Z"),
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

  /** Until PostgreSQL has a statement of that kind on the operations table waiting for another transaction. */
  async function untilWaitingOnTheRow(kind: "UPDATE" | "INSERT") {
    const started = process.hrtime.bigint();
    for (;;) {
      const [{ waiting }] = await prisma.$queryRaw<Array<{ waiting: bigint }>>`
        SELECT count(*) AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE ${`${kind}%XeroSyncOperation%`}`;
      if (waiting > 0n) return;
      if (realElapsedMs(started) > 10_000) throw new Error(`no ${kind} waited on the run's write`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  beforeEach(async () => {
    await clean();
    await setXeroModule(true);
    await seed();
  });

  afterAll(async () => {
    try {
      if (!prisma) return;
      await clean();
      if (priorModules) await prisma.clubModuleSettings.update({ where: { id: "default" }, data: priorModules, select: { id: true } });
      else if (priorModules === null) await prisma.clubModuleSettings.deleteMany({ where: { id: "default" } });
      await prisma.membershipTypeSeasonRate.deleteMany({ where: { seasonId: SEASON_ID } });
      await prisma.season.deleteMany({ where: { id: SEASON_ID } });
      await prisma.cancellationPolicy.deleteMany({ where: { lodgeId: LODGE_ID } });
      await prisma.lodgeSettings.deleteMany({ where: { id: LODGE_ID } });
      await prisma.lodge.deleteMany({ where: { id: LODGE_ID } });
      await prisma.memberAccessRole.deleteMany({ where: { memberId: OFFICER_ID } });
      await prisma.member.deleteMany({ where: { id: { in: [OWNER_ID, OFFICER_ID] } } });
    } finally {
      restoreXeroQueue?.();
    }
  });

  it("a fee-only date move sends the Internet Banking ask and raises the primary invoice", async () => {
    await moveByDates();

    await expectFeeAskedOnNewPrimaryInvoice();
  }, 60_000);

  it("the batch door asks for the fee the same way", async () => {
    await moveByBatch();

    await expectFeeAskedOnNewPrimaryInvoice();
  }, 60_000);

  it("a primary invoice queued before the edit is not queued twice, and is raised unemailed (#5552)", async () => {
    // As the missing-invoices tool queues it while Xero is down: no instruction.
    const before = await outbox.enqueueXeroBookingInvoiceOperation(BOOKING_ID, { invoiceEmailDelivery: null });
    expect(before.queueOperationId).not.toBeNull();

    await moveByDates();
    await drainXeroWork();

    // The waiting create takes the edit's instruction, so Xero does not email
    // the gross before the allocation queued behind it runs.
    expect(await primaryInvoiceOps()).toEqual([{ id: before.queueOperationId, status: "PENDING", invoiceEmailDelivery: "ASKED_BY_EDIT" }]);
    expect(await allocationOps()).toEqual([{ status: "PENDING" }]);
    expect(await supplementaryInvoiceOps()).toEqual([]);
    expect(await expectEmailAsksInvoiceDue()).toBe(FEE_CENTS);
  }, 60_000);

  it("a create running at the edit, that then fails, is raised unemailed on an officer's Retry (#5603)", async () => {
    const { id, run } = await editWhileTheCreateRuns({ failing: true });

    // The run failed before Xero held an invoice, and its row kept the edit's instruction.
    expect(run).toEqual({ sent: [], invoiceEmails: 0 });
    const asked = { id, invoiceEmailDelivery: "ASKED_BY_EDIT" };
    expect(await primaryInvoiceOps()).toEqual([{ ...asked, status: "FAILED" }]);
    expect(await allocationOps()).toEqual([{ status: "PENDING" }]);
    // The member is asked for the net: the fee, the applied credit covering the nights.
    expect(await expectEmailAsksInvoiceDue()).toBe(FEE_CENTS);

    // Raised at the booking's whole worth, the credit not yet allocated: Xero is not asked to email it.
    expect(await officerRetry(id)).toEqual({ sent: [{ operation: "createInvoices", cents: PRICE_CENTS + FEE_CENTS }], invoiceEmails: 0 });
    expect(await primaryInvoiceOps()).toEqual([{ ...asked, status: "SUCCEEDED" }]);
    expect(await emailAskedCents()).toBe(FEE_CENTS);
  }, 60_000);

  it("a create running at the edit, that then succeeds, does not have Xero email it (#5603)", async () => {
    const { id, run } = await editWhileTheCreateRuns({ failing: false });

    // Built before the edit, so without its fee, which the link save bills after.
    expect(run).toEqual({ sent: [{ operation: "createInvoices", cents: PRICE_CENTS }], invoiceEmails: 0 });
    expect(await primaryInvoiceOps()).toEqual([{ id, status: "SUCCEEDED", invoiceEmailDelivery: "ASKED_BY_EDIT" }]);
    expect(await emailAskedCents()).toBe(FEE_CENTS);
  }, 60_000);

  it.each([
    { outcome: "failure", written: { status: "FAILED" } },
    { outcome: "give-back for a later try", written: { status: "PENDING", startedAt: null } },
  ] as const)("a running create whose $outcome is being written as the edit marks it is still marked (#5603)", async ({ written }) => {
    const queued = await outbox.enqueueXeroBookingInvoiceOperation(BOOKING_ID, { invoiceEmailDelivery: null });
    const id = queued.queueOperationId!;
    await prisma.xeroSyncOperation.update({ where: { id }, data: { status: "RUNNING", startedAt: new Date() } });

    // The run's own write holds the row, uncommitted, until the edit's marking waits on it.
    let edit: Promise<unknown> | undefined;
    await prisma.$transaction(async (tx) => {
      await tx.xeroSyncOperation.updateMany({ where: { id, status: "RUNNING" }, data: written });
      edit = moveByDates().then(drainXeroWork);
      await untilWaitingOnTheRow("UPDATE");
    }, { timeout: 30_000 });
    await edit;

    expect(await primaryInvoiceOps()).toEqual([{ id, status: written.status, invoiceEmailDelivery: "ASKED_BY_EDIT" }]);
  }, 60_000);

  it("an older failed create that a Retry claims as the edit looks is marked where it runs (#5603)", async () => {
    // Two creates from before the edit: the older failed, the newer still running.
    const older = (await outbox.enqueueXeroBookingInvoiceOperation(BOOKING_ID, { invoiceEmailDelivery: null })).queueOperationId!;
    await prisma.xeroSyncOperation.update({ where: { id: older }, data: { status: "FAILED" } });
    const newer = (await outbox.enqueueXeroBookingInvoiceOperation(BOOKING_ID, { invoiceEmailDelivery: null })).queueOperationId!;
    await prisma.xeroSyncOperation.update({ where: { id: newer }, data: { status: "RUNNING", startedAt: new Date() } });

    // Between the edit finding the newer create and its first mark, that create fails and the Retry claims the older.
    const mark = prisma.xeroSyncOperation.updateMany.bind(prisma.xeroSyncOperation);
    const spy = vi.spyOn(prisma.xeroSyncOperation, "updateMany").mockImplementationOnce((async (args: Parameters<typeof mark>[0]) => {
      expect(args).toMatchObject({ where: { status: "FAILED" }, data: { invoiceEmailDelivery: "ASKED_BY_EDIT" } });
      await mark({ where: { id: newer, status: "RUNNING" }, data: { status: "FAILED" } });
      await mark({ where: { id: older, status: "FAILED" }, data: { status: "RUNNING", startedAt: new Date() } });
      return mark(args);
    }) as never);
    try {
      await moveByDates();
      await drainXeroWork();
    } finally {
      spy.mockRestore();
    }

    const creates = await primaryInvoiceOps();
    expect(creates).toHaveLength(2);
    expect(creates).toEqual(expect.arrayContaining([
      { id: older, status: "RUNNING", invoiceEmailDelivery: "ASKED_BY_EDIT" },
      { id: newer, status: "FAILED", invoiceEmailDelivery: "ASKED_BY_EDIT" },
    ]));
  }, 60_000);

  it("a mark that fails beside a running create still queues the credit allocation (#5603)", async () => {
    const queued = await outbox.enqueueXeroBookingInvoiceOperation(BOOKING_ID, { invoiceEmailDelivery: null });
    const id = queued.queueOperationId!;
    await prisma.xeroSyncOperation.update({ where: { id }, data: { status: "RUNNING", startedAt: new Date() } });

    // Both of the marking's statements: the second would otherwise stand in for the first.
    const dropped = (async (args: unknown) => {
      expect(args).toMatchObject({ data: { invoiceEmailDelivery: "ASKED_BY_EDIT" } });
      throw new Error("race-5288: the connection dropped");
    }) as never;
    const spy = vi.spyOn(prisma.xeroSyncOperation, "updateMany").mockImplementationOnce(dropped).mockImplementationOnce(dropped);
    try {
      await moveByDates();
      await drainXeroWork();
    } finally {
      spy.mockRestore();
    }

    // Unmarked, so Xero may email the gross; the credit still goes against it.
    expect(await primaryInvoiceOps()).toEqual([{ id, status: "RUNNING", invoiceEmailDelivery: null }]);
    expect(await allocationOps()).toEqual([{ status: "PENDING" }]);
  }, 60_000);

  it("a create inserted on an instruction read before the edit is raised unemailed (#5603)", async () => {
    // The missing-invoices tool reads that no create records an instruction; before it inserts, the
    // booking is edited and the edit's own create runs and fails.
    const read = prisma.xeroSyncOperation.findFirst.bind(prisma.xeroSyncOperation);
    let editsCreate: string | undefined;
    const spy = vi.spyOn(prisma.xeroSyncOperation, "findFirst").mockImplementation((async (args: Parameters<typeof read>[0]) => {
      const answer = await read(args);
      if (args?.where?.invoiceEmailDelivery && !editsCreate) {
        expect(answer).toBeNull();
        editsCreate = "being queued";
        await moveByDates();
        await drainXeroWork();
        const [create] = await primaryInvoiceOps();
        editsCreate = create!.id;
        await withFakeXero(
          () => runOutboxRow(prisma, create!.id, "race-5288-"),
          async () => { throw new Error("race-5288: Xero refused the invoice"); },
        );
      }
      return answer;
    }) as never);
    let inserted: string;
    try {
      inserted = (await outbox.enqueueXeroBookingInvoiceOperation(BOOKING_ID, { invoiceEmailDelivery: null })).queueOperationId!;
    } finally {
      spy.mockRestore();
    }

    const asked = { invoiceEmailDelivery: "ASKED_BY_EDIT" };
    const creates = await primaryInvoiceOps();
    expect(creates).toHaveLength(2);
    expect(creates).toEqual(expect.arrayContaining([{ id: editsCreate, status: "FAILED", ...asked }, { id: inserted, status: "PENDING", ...asked }]));
    // Raised at the booking's whole worth, the credit not yet allocated: Xero is not asked to email it.
    expect(await withFakeXero(() => runOutboxRow(prisma, inserted, "race-5288-"))).toEqual({
      sent: [{ operation: "createInvoices", cents: PRICE_CENTS + FEE_CENTS }],
      invoiceEmails: 0,
    });
    expect(await emailAskedCents()).toBe(FEE_CENTS);
  }, 60_000);

  it("a create inserted as the edit's mark waits on the reused one's failure is raised unemailed (#5603)", async () => {
    const reused = (await outbox.enqueueXeroBookingInvoiceOperation(BOOKING_ID, { invoiceEmailDelivery: null })).queueOperationId!;
    await prisma.xeroSyncOperation.update({ where: { id: reused }, data: { status: "FAILED" } });

    const insert = prisma.xeroSyncOperation.create.bind(prisma.xeroSyncOperation);
    const mark = prisma.xeroSyncOperation.updateMany.bind(prisma.xeroSyncOperation);
    let edit: Promise<unknown> | undefined;
    // The missing-invoices tool has read that no create records an instruction, and is about to insert.
    const insertSpy = vi.spyOn(prisma.xeroSyncOperation, "create").mockImplementationOnce((async (args: Parameters<typeof insert>[0]) => {
      expect(args.data).toMatchObject({ invoiceEmailDelivery: null });
      await mark({ where: { id: reused, status: "FAILED" }, data: { status: "RUNNING", startedAt: new Date() } });
      let inserted: Promise<unknown> | undefined;
      // The Retry's failure holds the row, uncommitted, until the edit's marking and this insert both wait on it.
      await prisma.$transaction(async (tx) => {
        await tx.xeroSyncOperation.updateMany({ where: { id: reused, status: "RUNNING" }, data: { status: "FAILED" } });
        edit = moveByDates().then(drainXeroWork);
        await untilWaitingOnTheRow("UPDATE");
        inserted = insert(args).then((row) => row);
        await untilWaitingOnTheRow("INSERT");
      }, { timeout: 30_000 });
      return inserted;
    }) as never);
    // The order under test: the edit's mark on the reused create commits only once the tool has looked for it.
    let toolHasLooked = () => {};
    const looked = new Promise<void>((resolve) => { toolHasLooked = resolve; });
    let held = false;
    const markSpy = vi.spyOn(prisma.xeroSyncOperation, "updateMany").mockImplementation((async (args: Parameters<typeof mark>[0]) => {
      if (held || typeof args?.where?.status !== "object") return mark(args);
      held = true;
      return prisma.$transaction(async (tx) => {
        const marked = await tx.xeroSyncOperation.updateMany(args);
        await looked;
        return marked;
      }, { timeout: 30_000 });
    }) as never);
    let inserted: string;
    try {
      inserted = (await outbox.enqueueXeroBookingInvoiceOperation(BOOKING_ID, { invoiceEmailDelivery: null })).queueOperationId!;
      // The tool saw no edit's ask, so only the edit can mark its create.
      expect((await primaryInvoiceOps()).map((create) => create.invoiceEmailDelivery)).toEqual([null, null]);
      toolHasLooked();
      await edit;
    } finally {
      toolHasLooked();
      insertSpy.mockRestore();
      markSpy.mockRestore();
    }

    const creates = await primaryInvoiceOps();
    expect(creates).toHaveLength(2);
    expect(creates).toEqual(expect.arrayContaining([
      { id: reused, status: "FAILED", invoiceEmailDelivery: "ASKED_BY_EDIT" },
      { id: inserted, status: "PENDING", invoiceEmailDelivery: "ASKED_BY_EDIT" },
    ]));
    expect(await withFakeXero(() => runOutboxRow(prisma, inserted, "race-5288-"))).toMatchObject({ invoiceEmails: 0 });
  }, 60_000);

  it("a booking's first create, queued to be emailed after a quick edit's own failed, is raised unemailed (#5603)", async () => {
    await moveByDates();
    await drainXeroWork();
    const [edits] = await primaryInvoiceOps();
    await prisma.xeroSyncOperation.update({ where: { id: edits!.id }, data: { status: "FAILED" } });

    // As booking creation queues it, after its commit, when the officer chose to email the member.
    const first = (await outbox.enqueueXeroBookingInvoiceOperation(BOOKING_ID, { invoiceEmailDelivery: "SEND" })).queueOperationId!;

    expect((await primaryInvoiceOps()).find(({ id }) => id === first)).toEqual({ id: first, status: "PENDING", invoiceEmailDelivery: "ASKED_BY_EDIT" });
    expect(await withFakeXero(() => runOutboxRow(prisma, first, "race-5288-"))).toMatchObject({ invoiceEmails: 0 });
  }, 60_000);

  it("a create queued after the edit's own is raised unemailed, though a newer one hides the edit's instruction (#5603)", async () => {
    await moveByDates();
    await drainXeroWork();
    const [edits] = await primaryInvoiceOps();
    // Older than the next by more than the frozen clock would make it, so the next is the newest for certain.
    await prisma.xeroSyncOperation.update({ where: { id: edits!.id }, data: { status: "FAILED", createdAt: new Date("2026-06-30T00:00:00.000Z") } });
    // One a marking missed: newer than the edit's, and still recorded as to be sent.
    const missed = (await outbox.enqueueXeroBookingInvoiceOperation(BOOKING_ID, { invoiceEmailDelivery: "SEND" })).queueOperationId!;
    await prisma.xeroSyncOperation.update({ where: { id: missed }, data: { status: "FAILED", invoiceEmailDelivery: "SEND" } });

    const later = (await outbox.enqueueXeroBookingInvoiceOperation(BOOKING_ID, { invoiceEmailDelivery: null })).queueOperationId!;

    expect((await primaryInvoiceOps()).find(({ id }) => id === later)).toEqual({ id: later, status: "PENDING", invoiceEmailDelivery: "ASKED_BY_EDIT" });
    expect(await withFakeXero(() => runOutboxRow(prisma, later, "race-5288-"))).toMatchObject({ invoiceEmails: 0 });
  }, 60_000);

  it("a create the edit's first marking missed, that a Retry claims behind the edit's own, is marked where it runs (#5603)", async () => {
    // Between the edit's first marking and its insert, another caller's create is inserted and fails. The
    // edit's insert then wins, its create fails too, and a Retry claims the other before the second marking.
    const insert = prisma.xeroSyncOperation.create.bind(prisma.xeroSyncOperation);
    let missed: string | undefined;
    const spy = vi.spyOn(prisma.xeroSyncOperation, "create").mockImplementationOnce((async (args: Parameters<typeof insert>[0]) => {
      expect(args.data).toMatchObject({ invoiceEmailDelivery: "ASKED_BY_EDIT" });
      missed = (await outbox.enqueueXeroBookingInvoiceOperation(BOOKING_ID, { invoiceEmailDelivery: null })).queueOperationId!;
      expect(await primaryInvoiceOps()).toEqual([{ id: missed, status: "PENDING", invoiceEmailDelivery: null }]);
      await prisma.xeroSyncOperation.update({ where: { id: missed }, data: { status: "FAILED" } });
      const edits = await insert(args);
      await prisma.xeroSyncOperation.update({ where: { id: edits.id }, data: { status: "FAILED" } });
      await prisma.xeroSyncOperation.update({ where: { id: missed }, data: { status: "RUNNING", startedAt: new Date() } });
      return edits;
    }) as never);
    try {
      await moveByDates();
      await drainXeroWork();
    } finally {
      spy.mockRestore();
    }

    const creates = await primaryInvoiceOps();
    expect(creates).toHaveLength(2);
    expect(creates).toEqual(expect.arrayContaining([
      { id: missed, status: "RUNNING", invoiceEmailDelivery: "ASKED_BY_EDIT" },
      expect.objectContaining({ status: "FAILED", invoiceEmailDelivery: "ASKED_BY_EDIT" }),
    ]));
  }, 60_000);

  it("a running create withheld at creation keeps the officer's choice (#5603)", async () => {
    const queued = await outbox.enqueueXeroBookingInvoiceOperation(BOOKING_ID, { invoiceEmailDelivery: "WITHHELD_AT_CREATION" });
    const id = queued.queueOperationId!;
    await prisma.xeroSyncOperation.update({ where: { id }, data: { status: "RUNNING", startedAt: new Date() } });

    await moveByDates();
    await drainXeroWork();

    expect(await primaryInvoiceOps()).toEqual([{ id, status: "RUNNING", invoiceEmailDelivery: "WITHHELD_AT_CREATION" }]);
  }, 60_000);

  it("a create that failed before the edit is raised unemailed on an officer's Retry (#5552)", async () => {
    const failed = await createFailedBeforeTheEdit();

    // The edit minted its own create, and the failed one took its instruction too.
    const asked = { invoiceEmailDelivery: "ASKED_BY_EDIT" };
    const creates = await primaryInvoiceOps();
    expect(creates).toHaveLength(2);
    expect(creates).toEqual(expect.arrayContaining([{ id: failed, status: "FAILED", ...asked }, expect.objectContaining({ status: "FAILED", ...asked })]));

    // Raised at the booking's whole worth, the credit not yet allocated: Xero is not asked to email it.
    expect(await officerRetry(failed)).toEqual({ sent: [{ operation: "createInvoices", cents: PRICE_CENTS + FEE_CENTS }], invoiceEmails: 0 });
    expect((await primaryInvoiceOps()).find((create) => create.id === failed)).toEqual({ id: failed, status: "SUCCEEDED", ...asked });
  }, 60_000);

  it("MUTATION: left with no instruction, as before the fix, the retried create is emailed", async () => {
    const failed = await createFailedBeforeTheEdit();
    await prisma.xeroSyncOperation.update({ where: { id: failed }, data: { invoiceEmailDelivery: null } });

    expect(await officerRetry(failed)).toMatchObject({ invoiceEmails: 1 });
  }, 60_000);

  it("the primary invoice raised later bills the fee once, and its gap check queues nothing", async () => {
    await moveByDates();
    await drainXeroWork();
    const [operation] = await primaryInvoiceOps();

    // The create, up to Xero and back: its own read and line builder.
    const { booking, built, markedModificationIdsAtBuild } = await buildPrimaryInvoiceAsTheCreateDoes();
    expect(built.feeLines).toHaveLength(1);
    expect(lineItems.invoiceLineItemsTotalCents(built.feeLines)).toBe(FEE_CENTS);
    expect(lineItems.invoiceLineItemsTotalCents(built.lines)).toBe(PRICE_CENTS + FEE_CENTS);

    const atLink = await gap.persistPrimaryInvoiceLink({
      operationId: operation.id,
      paymentId: PAYMENT_ID,
      xeroInvoiceNumber: "INV-5288",
      billed: gap.primaryInvoiceBilledFee(INVOICE_ID, built.lines),
      built: {
        worthCents: paymentState.bookingWorthCents({ finalPriceCents: booking.finalPriceCents, changeFeeCents: booking.payment!.changeFeeCents }),
        lineTotalCents: lineItems.invoiceLineItemsTotalCents(built.lines),
        markedModificationIdsAtBuild,
      },
      primaryInvoiceCashCents: 0,
      primaryInvoiceAttemptedCashCents: 0,
    });
    if (!atLink) throw new Error("expected the first save of this link");
    const worthGap = await gap.queuePrimaryInvoiceWorthGap({ bookingId: BOOKING_ID, atLink });
    expect(worthGap).toMatchObject({ gapCents: 0, queueOperationId: null });
    await prisma.xeroSyncOperation.update({ where: { id: operation.id }, data: { status: "SUCCEEDED" } });

    // The create's replay takes its "invoice already exists" exit: nothing more.
    await expect(invoices.createXeroInvoiceForBooking(BOOKING_ID)).resolves.toBe(INVOICE_ID);
    await drainXeroWork();
    expect(await supplementaryInvoiceOps()).toEqual([]);
    expect(await primaryInvoiceOps()).toHaveLength(1);
    // Linked now: still billed in Xero, never unasked.
    expect((await censusVerdicts()).typed).toMatchObject({ verdict: "billedInXero" });
  }, 60_000);

  it("a later edit after the link bills only its own increase, on a supplementary invoice", async () => {
    await moveByDates();
    await drainXeroWork();
    const [first] = await modificationIds();
    await linkInvoice();

    await moveByDates(MOVED_LONGER);
    await drainXeroWork();

    // The frozen clock stamps both edits alike, so the later one is the other row.
    const later = await prisma.bookingModification.findFirstOrThrow({
      where: { bookingId: BOOKING_ID, id: { not: first } },
      select: { id: true, changeFeeCents: true },
    });
    const supplementary = await supplementaryInvoiceOps();
    expect(supplementary).toHaveLength(1);
    expect(supplementary[0]).toMatchObject({
      localId: later.id,
      requestPayload: expect.objectContaining({ priceDiffCents: NIGHT_CENTS, changeFeeCents: later.changeFeeCents }),
    });
    // The first edit's fee stays on the primary invoice alone.
    expect(later.changeFeeCents).not.toBe(FEE_CENTS);
    expect(await primaryInvoiceOps()).toHaveLength(1);
  }, 60_000);

  it("a booking whose primary invoice is linked is billed on a supplementary invoice, as before", async () => {
    await linkInvoice();

    await moveByDates();
    await drainXeroWork();

    const html = await modifiedEmailHtml();
    expect(html).toMatch(IB_ASK);
    expect(html).not.toContain("This replaces any earlier amount");
    expect(await primaryInvoiceOps()).toEqual([]);
    const supplementary = await supplementaryInvoiceOps();
    expect(supplementary).toHaveLength(1);
    expect(supplementary[0].requestPayload).toMatchObject({ priceDiffCents: 0, changeFeeCents: FEE_CENTS });
  }, 60_000);

  it("#5528: the linked booking's email says the change's invoice will follow, then sends its number once Xero raises it", async () => {
    await linkInvoice();

    await moveByDates();
    await drainXeroWork();

    // At commit the supplementary invoice does not exist, so the email names no
    // invoice: the primary's number pointed the member at a paid invoice.
    const html = await modifiedEmailHtml();
    expect(html).toMatch(IB_ASK);
    expect(html).toContain("A separate invoice for this change will follow.");
    expect(html).toContain(`Payment reference: ${REFERENCE}.`);
    expect(html).not.toContain("INV-5288");
    expect(await changeInvoiceEmails()).toEqual([]);

    // The outbox raises it in Xero, and the member is sent its number.
    const [queued] = await supplementaryInvoiceOps();
    const { sent, invoice } = await raiseQueuedSupplementaryInvoice(queued!.localId!);
    expect(sent).toEqual([{ operation: "createInvoices", cents: FEE_CENTS }]);
    const emails = await changeInvoiceEmails();
    expect(emails).toHaveLength(1);
    expect(emails[0]!.id).toBe(`email:booking-change-invoice:${invoice.xeroObjectId}`);
    expect(emails[0]!.html).toContain(invoice.xeroObjectNumber);
    expect(emails[0]!.html).toContain(REFERENCE);
    expect(emails[0]!.html).toContain("$50.00");
    expect(emails[0]!.html).not.toContain("INV-5288");
  }, 60_000);

  it("#5528: an unlinked booking's edit raises no supplementary invoice, so no invoice-number email (INV-PAY-163 unchanged)", async () => {
    await moveByDates();
    await drainXeroWork();

    expect(await modifiedEmailHtml()).toContain("A Xero invoice and payment reference will be used for payment.");
    expect(await supplementaryInvoiceOps()).toEqual([]);
    expect(await changeInvoiceEmails()).toEqual([]);
  }, 60_000);

  it("two edits before the primary link ask for $50, then a replacement balance of $100", async () => {
    await moveByDates();
    await drainXeroWork();
    expect(await emailAskedCents()).toBe(5_000);
    await prisma.emailLog.deleteMany({ where: { bookingId: BOOKING_ID } });

    await moveByDates(MOVED_LONGER);
    await drainXeroWork();
    expect(await expectEmailAsksInvoiceDue()).toBe(10_000);
    expect(await modifiedEmailHtml()).toContain(`Payment reference: ${REFERENCE}.`);
    expect(await primaryInvoiceOps()).toHaveLength(1);
    expect(await supplementaryInvoiceOps()).toEqual([]);
  }, 60_000);

  it("MUTATION: an earlier fee nobody asked for is in the ask, because the new invoice bills it", async () => {
    // A fee is charged only for a move into a more lenient tier, so two charged
    // moves need a tier between them: 50% under ten days, 75% from ten, 100%
    // from fourteen. Each move then costs a quarter of the price.
    const stepFeeCents = PRICE_CENTS / 4;
    const middleTier = { lodgeId: LODGE_ID, daysBeforeStay: 10 };
    await prisma.cancellationPolicy.create({ data: { ...middleTier, refundPercentage: 75, creditRefundPercentage: 90 } });
    try {
      // The state an edit left before #5288: its fee recorded, no invoice, no ask.
      await moveByDates(NUDGED);
      await drainXeroWork();
      await modifiedEmailHtml();
      await prisma.xeroSyncOperation.deleteMany({ where: { localModel: "Payment", localId: PAYMENT_ID } });
      await prisma.emailLog.deleteMany({ where: { bookingId: BOOKING_ID } });
      expect((await censusVerdicts()).typed).toMatchObject({ residualCents: stepFeeCents, verdict: "unasked" });

      await moveByDates();

      // $100 of nights and two $25 fees on the invoice, $100 of credit against
      // it: $50 is due, where this edit's own increase is $25.
      expect((await buildPrimaryInvoiceAsTheCreateDoes()).lineTotalCents).toBe(PRICE_CENTS + 2 * stepFeeCents);
      expect(await expectEmailAsksInvoiceDue()).toBe(2 * stepFeeCents);
      expect(await primaryInvoiceOps()).toEqual([expect.objectContaining({ status: "PENDING", invoiceEmailDelivery: "ASKED_BY_EDIT" })]);
      expect(await allocationOps()).toEqual([{ status: "PENDING" }]);
      expect(await supplementaryInvoiceOps()).toEqual([]);
      expect((await censusVerdicts()).typed).toMatchObject({ residualCents: 2 * stepFeeCents, verdict: "billedInXero" });
    } finally {
      await prisma.cancellationPolicy.deleteMany({ where: middleTier });
    }
  }, 60_000);

  it("MUTATION: credit the club kept on an earlier reduction is not asked for again when the stay is put back", async () => {
    await moveByDates(SHORTENED);
    await drainXeroWork();
    await modifiedEmailHtml();
    // The reduction asked for nothing and raised nothing.
    expect(await emailAskedCents()).toBeNull();
    expect(await primaryInvoiceOps()).toEqual([]);
    const keptCents = (await appliedCreditState.unallocatedAppliedCents(BOOKING_ID)) - NIGHT_CENTS;
    expect(keptCents).toBeGreaterThan(0);
    await prisma.emailLog.deleteMany({ where: { bookingId: BOOKING_ID } });

    await moveByDates(SEEDED);

    // Back at $100, with the kept credit still applied: only the rest is due.
    const { booking, lineTotalCents } = await buildPrimaryInvoiceAsTheCreateDoes();
    expect(booking.finalPriceCents).toBe(PRICE_CENTS);
    const dueCents = await expectEmailAsksInvoiceDue();
    expect(dueCents).toBe(lineTotalCents - NIGHT_CENTS - keptCents);
    expect(dueCents).toBeLessThan(NIGHT_CENTS);
    expect(await primaryInvoiceOps()).toEqual([expect.objectContaining({ status: "PENDING", invoiceEmailDelivery: "ASKED_BY_EDIT" })]);
    expect(await allocationOps()).toEqual([{ status: "PENDING" }]);
    expect(await supplementaryInvoiceOps()).toEqual([]);
  }, 60_000);

  it("MUTATION: a booking with bank cash recorded is left to the treasurer: no ask, no invoice, and the census still says unasked", async () => {
    // $60 of credit and $40 by bank transfer: a new primary invoice would bill
    // the whole $150 against $60 of credit, $90 where $50 is owed.
    await clean();
    await seed(4_000);

    await moveByDates();
    await drainXeroWork();

    expect(await emailAskedCents()).toBeNull();
    expect(await primaryInvoiceOps()).toEqual([]);
    expect(await allocationOps()).toEqual([]);
    expect(await supplementaryInvoiceOps()).toEqual([]);
    const { typed, raw } = await censusVerdicts();
    expect(typed).toMatchObject({ residualCents: FEE_CENTS, verdict: "unasked" });
    expect(raw).toMatchObject({ residualCents: FEE_CENTS, billedInXero: false });
  }, 60_000);

  it("with the Xero module off the member is still asked, and nothing is queued for Xero", async () => {
    await setXeroModule(false);

    await moveByDates();
    await drainXeroWork();

    const html = await modifiedEmailHtml();
    expect(html).toMatch(BALANCE_ASK);
    expect(html).toContain(`Payment reference: ${REFERENCE}.`);
    expect(await primaryInvoiceOps()).toEqual([]);
    expect(await allocationOps()).toEqual([]);
    expect(await supplementaryInvoiceOps()).toEqual([]);
  }, 60_000);

  describe("ALP-1069: saved without emailing the member (INV-LOCKOUT-073)", () => {
    beforeEach(async () => {
      mail = await captureMail();
    });
    afterEach(() => mail.restore());

    /** What reached the member, oldest first: each email's subject, and the amounts it names. */
    const received = () =>
      mail.sent.map(({ to, subject, html }) => {
        expect(to).toBe(`${OWNER_ID}@example.invalid`);
        return { subject: subject.split(" - ")[0], amounts: [...new Set(html.match(/\$\d+\.\d\d/g))] };
      });
    const REQUEST = "Payment needed for your booking change";

    it.each([
      ["date", moveByDates],
      ["batch", moveByBatch],
    ] as const)("the %s door sends one payment request for the net due, and Xero emails nothing", async (_door, move) => {
      await move(SILENT_MOVED);

      const request = await expectOnePaymentRequest();
      expect(request.to).toBe(`${OWNER_ID}@example.invalid`);
      // Sent with the save, not left for a job, and it names no other amount.
      expect(received()).toEqual([{ subject: REQUEST, amounts: ["$50.00"] }]);
      // Audited as sent, beside the edit's own row, which keeps the officer's choice.
      const [audit] = await auditRows("booking.paymentRequest.sent");
      expect(audit).toMatchObject({ category: "payment", severity: "info", outcome: "success", entityType: "BookingModification", entityId: (await modificationIds())[0], metadata: { bookingId: BOOKING_ID, amountCents: FEE_CENTS } });
      const edits = await prisma.auditLog.findMany({ where: { targetId: BOOKING_ID, action: { startsWith: "booking.modif" } } });
      expect(edits).toHaveLength(1);
      expect(JSON.stringify(edits[0])).toMatch(/notifyMember\W+false/);

      // The create the edit queued bills the gross: Xero is not asked to email it, and nobody is asked again.
      const [create] = await primaryInvoiceOps();
      expect(create).toMatchObject({ status: "PENDING", invoiceEmailDelivery: "ASKED_BY_EDIT" });
      expect(await withFakeXero(() => runOutboxRow(prisma, create!.id, "race-5288-"))).toEqual({
        sent: [{ operation: "createInvoices", cents: PRICE_CENTS + FEE_CENTS }],
        invoiceEmails: 0,
      });
      expect(await paymentRequests()).toHaveLength(1);
      expect(await modifiedEmails()).toBe(0);
    }, 60_000);

    it("a create that failed before the edit is retried without a second request", async () => {
      const failed = await createFailedBeforeTheEdit(SILENT_MOVED);
      await expectOnePaymentRequest();

      expect(await officerRetry(failed)).toEqual({ sent: [{ operation: "createInvoices", cents: PRICE_CENTS + FEE_CENTS }], invoiceEmails: 0 });
      expect(await paymentRequests()).toHaveLength(1);
    }, 60_000);

    it("a create running at the edit, that fails and is retried, sends no second request", async () => {
      const { id, run } = await editWhileTheCreateRuns({ failing: true, move: SILENT_MOVED });
      expect(run).toEqual({ sent: [], invoiceEmails: 0 });
      await expectOnePaymentRequest();

      expect(await officerRetry(id)).toEqual({ sent: [{ operation: "createInvoices", cents: PRICE_CENTS + FEE_CENTS }], invoiceEmails: 0 });
      expect(await paymentRequests()).toHaveLength(1);
    }, 60_000);

    it("an edit that leaves nothing owing sends nothing", async () => {
      const calls = await withRequestHelper(() => moveByDates({ ...NUDGED, notifyMember: false }));

      expect(calls).toHaveLength(1);
      expect(await paymentRequests()).toEqual([]);
      expect(await modifiedEmails()).toBe(0);
      expect(await primaryInvoiceOps()).toEqual([]);
    }, 60_000);

    it("an edit saved with the email sends Booking Modified and no request", async () => {
      const calls = await withRequestHelper(() => moveByDates());

      expect(await expectEmailAsksInvoiceDue()).toBe(FEE_CENTS);
      expect(await modifiedEmails()).toBe(1);
      expect(calls).toEqual([]);
      expect(await paymentRequests()).toEqual([]);
    }, 60_000);

    it("the No emails switch withholds it, on a record that names a payment request", async () => {
      await prisma.booking.update({ where: { id: BOOKING_ID }, data: { noEmails: true } });

      await moveByDates(SILENT_MOVED);

      const [audit] = await auditRows("booking.paymentRequest.notSent");
      expect(audit).toMatchObject({ category: "payment", severity: "important", outcome: "failure", metadata: { amountCents: FEE_CENTS } });
      const requests = await paymentRequests();
      expect(requests).toHaveLength(1);
      expect(requests[0]!.row).toMatchObject({ status: "SKIPPED_NO_EMAILS", subject: expect.stringContaining("Payment needed for your booking change") });
      expect(await prisma.auditLog.count({ where: { targetId: BOOKING_ID, action: "booking.paymentRequest.sent" } })).toBe(0);
      expect(await modifiedEmails()).toBe(0);
    }, 60_000);

    // With the switch on, the edit dialog offers no choice and sends none, so the held email is Booking Modified.
    it("the No emails switch with the edit dialog's own save holds Booking Modified, and makes no request", async () => {
      await prisma.booking.update({ where: { id: BOOKING_ID }, data: { noEmails: true } });

      const calls = await withRequestHelper(() => moveByDates());
      await mail.restore();

      expect(calls).toEqual([]);
      expect(mail.sent).toEqual([]);
      expect(await prisma.emailLog.findMany({ where: { bookingId: BOOKING_ID }, select: { templateName: true, status: true } }))
        .toEqual([{ templateName: "booking-modified", status: "SKIPPED_NO_EMAILS" }]);
    }, 60_000);

    it("the same change sent twice is one request and one audit row", async () => {
      const [call] = await withRequestHelper(() => moveByDates(SILENT_MOVED));
      await expectOnePaymentRequest();

      const { sendSilentEditPaymentRequest } = await import("@/lib/silent-edit-payment-request");
      await sendSilentEditPaymentRequest(...call!);

      await expectOnePaymentRequest();
      expect(mail.sent).toHaveLength(1);
      expect(await auditRows("booking.paymentRequest.sent")).toHaveLength(1);
    }, 60_000);

    // The lane's example A. MUTATION: put `deferDelivery` back and the $50 is asked for by nobody.
    it("MUTATION: a second silent edit billed on its own invoice leaves the member asked for both: $50, then $30", async () => {
      await moveByDates(SILENT_MOVED);
      await expectOnePaymentRequest();
      await linkInvoice();

      await withAddedGuestRates({ ADULT: 1_500 }, () =>
        moveByBatch({ notifyMember: false, addGuests: [{ firstName: "Added", lastName: "Adult", ageTier: "ADULT", isMember: false }] }));
      await drainXeroWork();
      const [queued] = await supplementaryInvoiceOps();
      expect((await raiseQueuedSupplementaryInvoice(queued!.localId!)).sent).toEqual([{ operation: "createInvoices", cents: 3_000 }]);

      // The notice of the new invoice is the retry job's to send, as it is for every such invoice.
      expect(received()).toEqual([{ subject: REQUEST, amounts: ["$50.00"] }]);
      const [notice, ...others] = await changeInvoiceEmails();
      expect(others).toEqual([]);
      expect([...new Set(notice!.html.match(/\$\d+\.\d\d/g))]).toEqual(["$30.00"]);
      expect(await paymentRequests()).toHaveLength(1);
    }, 60_000);

    // The lane's example B: $150 less $100 of credit is asked for; then $120 less $85 is owing.
    it("MUTATION: a later silent reduction that gives credit back leaves the member already asked, once, for $50", async () => {
      const lateTier = { lodgeId: LODGE_ID, daysBeforeStay: 0 };
      await prisma.cancellationPolicy.updateMany({ where: lateTier, data: { creditRefundPercentage: 50 } });
      try {
        await withAddedGuestRates({ ADULT: 1_500, CHILD: 1_000 }, async () => {
          await moveByBatch({
            notifyMember: false,
            addGuests: [
              { firstName: "Added", lastName: "Adult", ageTier: "ADULT", isMember: false },
              { firstName: "Added", lastName: "Child", ageTier: "CHILD", isMember: false },
            ],
          });
          await expectOnePaymentRequest(5_000);

          const adult = await prisma.bookingGuest.findFirstOrThrow({ where: { bookingId: BOOKING_ID, firstName: "Added", ageTier: "ADULT" } });
          await moveByBatch({ notifyMember: false, removeGuestIds: [adult.id] });
          await drainXeroWork();
        });
        const booking = await prisma.booking.findUniqueOrThrow({ where: { id: BOOKING_ID } });
        expect(booking.finalPriceCents).toBe(12_000);
        expect(await appliedCreditState.unallocatedAppliedCents(BOOKING_ID)).toBe(8_500);

        expect(received()).toEqual([{ subject: REQUEST, amounts: ["$50.00"] }]);
        expect(await paymentRequests()).toHaveLength(1);
        expect(await modifiedEmails()).toBe(0);
      } finally {
        await prisma.cancellationPolicy.updateMany({ where: lateTier, data: { creditRefundPercentage: 80 } });
      }
    }, 60_000);

    it("MUTATION: a first send that fails is picked up once by the email retry job, and never again", async () => {
      const { id } = await requestThatFailedToSend();
      expect(mail.sent).toEqual([]);
      const { retryFailedEmails } = await import("@/lib/cron-email-retry");
      // The job reads the whole table, and a suite earlier in the shard may have left failed emails under an older clock.
      // Dated to now they are inside the wait, so this row, dated back past it, is the only one due.
      await prisma.emailLog.updateMany({ where: { id: { not: id }, status: "FAILED" }, data: { lastAttemptAt: new Date() } });
      const longAgo = new Date(Date.now() - 60 * 60 * 1000);
      await prisma.emailLog.update({ where: { id }, data: { lastAttemptAt: longAgo } });

      await retryFailedEmails();
      expect(received()).toEqual([{ subject: REQUEST, amounts: ["$50.00"] }]);
      expect(await prisma.emailLog.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: "SENT", attempts: 2 });

      await prisma.emailLog.update({ where: { id }, data: { lastAttemptAt: longAgo } });
      await retryFailedEmails();
      expect(mail.sent).toHaveLength(1);
    }, 60_000);

    it("NEVER TWO: an unpaid booking whose create still waits is asked by Xero alone", async () => {
      await makeUnpaid();
      const waiting = await outbox.enqueueXeroBookingInvoiceOperation(BOOKING_ID, { invoiceEmailDelivery: "SEND" });

      const calls = await withRequestHelper(() => moveByDates(SILENT_MOVED_LONGER));

      expect(calls).toHaveLength(1);
      expect(await primaryInvoiceOps()).toEqual([{ id: waiting.queueOperationId, status: "PENDING", invoiceEmailDelivery: "SEND" }]);
      expect(await withFakeXero(() => runOutboxRow(prisma, waiting.queueOperationId!, "race-5288-"))).toMatchObject({ invoiceEmails: 1 });
      expect(await paymentRequests()).toEqual([]);
    }, 60_000);

    it("NEVER TWO: an increase on an issued invoice is asked by its own invoice notice alone", async () => {
      await linkInvoice();

      const calls = await withRequestHelper(() => moveByDates(SILENT_MOVED));
      expect(calls).toHaveLength(1);
      const [queued] = await supplementaryInvoiceOps();
      await raiseQueuedSupplementaryInvoice(queued!.localId!);

      expect(await changeInvoiceEmails()).toHaveLength(1);
      expect(await paymentRequests()).toEqual([]);
    }, 60_000);

    it("with the Xero module off it says what Booking Modified says, once, with nothing queued for Xero", async () => {
      await setXeroModule(false);
      await moveByDates();
      await drainXeroWork();
      const emailed = paymentNote(await modifiedEmailHtml());
      expect(emailed).toMatch(BALANCE_ASK);
      await clean();
      await seed();

      const request = await requestThatFailedToSend();
      expect(paymentNote(request.bookingRetryHtmlBody ?? request.htmlBody ?? "")).toBe(emailed);
      expect(await primaryInvoiceOps()).toEqual([]);
      expect(await allocationOps()).toEqual([]);
      expect(await supplementaryInvoiceOps()).toEqual([]);
      // No invoice is linked, so the retry job sends it without asking Xero.
      expect(await withInvoiceInXero(() => { throw new Error("race-5288: Xero is off"); }, () => retryJobDecision(request.id))).toMatchObject({ result: SENDS, reads: 0 });
    }, 60_000);

    describe("NEVER A STALE AMOUNT: when the first send failed, the email retry job sends it", () => {
      it("while the booking still owes it: before the invoice exists, once it is issued, and once its credit is allocated", async () => {
        const { id } = await requestThatFailedToSend();
        expect(await retryJobDecision(id)).toMatchObject(SENDS);

        await linkInvoice();
        const unpaid = { total: 150, amountDue: 150, amountPaid: 0 };
        expect(await withInvoiceInXero(unpaid, () => retryJobDecision(id))).toMatchObject({ result: SENDS, reads: 1 });

        // The unallocated credit is now nil; the amount due is not $150.
        await allocateCreditInXero();
        expect(await appliedCreditState.unallocatedAppliedCents(BOOKING_ID)).toBe(0);
        expect(await withInvoiceInXero({ ...unpaid, amountDue: 50, amountCredited: 100 }, () => retryJobDecision(id))).toMatchObject({ result: SENDS });
      }, 60_000);

      it.each([
        ["paid in full", { total: 150, amountDue: 0, amountPaid: 50, amountCredited: 100 }, "the booking's invoice has been paid"],
        ["paid in part", { total: 150, amountDue: 30, amountPaid: 20, amountCredited: 100 }, "$20.00 has arrived on the booking's invoice, so $30.00 of the $50.00 asked for may still be owing: check Xero, and ask the member for the rest yourself"],
        ["cleared by a credit note made in Xero", { total: 150, amountDue: 0, amountPaid: 0, amountCredited: 150 }, "the booking's invoice shows $0.00 due in Xero, not the $50.00 asked for: check Xero, and ask the member yourself if it is still owing"],
        ["voided in Xero", { status: "VOIDED", total: 150, amountDue: 150, amountPaid: 0 }, "the booking's invoice has been voided in Xero: check Xero, and ask the member yourself if it is still owing"],
      ])("not once it is %s, and says what to check", async (_paid, invoice, why) => {
        const { id } = await requestThatFailedToSend();
        await linkInvoice();
        await allocateCreditInXero();

        expect(await withInvoiceInXero(invoice, () => retryJobDecision(id))).toMatchObject({ result: retiredBecause(why) });
      }, 60_000);

      it("not once the booking is cancelled, or an officer records the money", async () => {
        const { id } = await requestThatFailedToSend();

        await prisma.booking.update({ where: { id: BOOKING_ID }, data: { status: "CANCELLED" } });
        expect(await retryJobDecision(id)).toEqual(retiredBecause("the booking is CANCELLED"));

        await prisma.booking.update({ where: { id: BOOKING_ID }, data: { status: "PAID" } });
        await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { amountCents: FEE_CENTS } });
        await prisma.emailLog.update({ where: { id }, data: { attempts: 1 } });
        expect(await retryJobDecision(id)).toEqual(retiredBecause("money has since been recorded for the booking"));
      }, 60_000);

      it("not once a second silent edit asks for more: only the new amount goes, and officers see the old one", async () => {
        const first = await requestThatFailedToSend();

        await moveByDates(SILENT_MOVED_LONGER);
        await drainXeroWork();
        const started = process.hrtime.bigint();
        while ((await paymentRequests()).length < 2 && realElapsedMs(started) < 10_000) await new Promise((resolve) => setTimeout(resolve, 50));
        const requests = await paymentRequests();
        expect(requests).toHaveLength(2);
        const second = requests.find(({ row }) => row.id !== first.id)!;
        expect(second.html).toContain("The amount now due on this booking is $100.00 by Internet Banking.");

        await auditRows("booking.paymentRequest.sent");
        expect(received()).toEqual([{ subject: REQUEST, amounts: ["$100.00"] }]);
        expect(await retryJobDecision(first.id)).toEqual(retiredBecause("the booking now owes $100.00, not the $50.00 asked for: check that the member was asked for it"));
        const { getExhaustedEmailFailureReviewQueue } = await import("@/lib/email-failure-review");
        // The queue is newest attempt first over the whole database, so date this file's own row past any other.
        await prisma.emailLog.update({ where: { id: first.id }, data: { lastAttemptAt: new Date(Date.UTC(2100, 0, 1)) } });
        const queue = await getExhaustedEmailFailureReviewQueue();
        expect(JSON.stringify(queue)).toContain("the booking now owes $100.00, not the $50.00 asked for: check that the member was asked for it");
      }, 60_000);

      it.each([
        ["without emailing", false],
        ["and emailed", true],
      ])("not once a later change, saved %s, is billed on its own invoice: officers are told to check the first", async (_saved, notifyMember) => {
        const first = await requestThatFailedToSend();
        const [firstEdit] = await modificationIds();
        await linkInvoice();

        await moveByDates({ ...MOVED_LONGER, notifyMember });
        await drainXeroWork();
        // Its own invoice asks for it, and no second payment request was written.
        expect(await supplementaryInvoiceOps()).toHaveLength(1);
        expect(await paymentRequests()).toHaveLength(1);
        // The frozen clock stamps both edits alike; in life the second is after the first's row.
        await prisma.bookingModification.updateMany({
          where: { bookingId: BOOKING_ID, id: { not: firstEdit } },
          data: { createdAt: new Date(first.createdAt.getTime() + 60_000) },
        });

        expect(await retryJobDecision(first.id)).toEqual(
          retiredBecause("a later booking change has its own invoice, which does not ask for this $50.00: check Xero, and ask the member for it yourself if it is still owing"),
        );
      }, 60_000);

      it("not while Xero cannot say whether it is paid, and never a day after", async () => {
        const { id } = await requestThatFailedToSend();
        await linkInvoice();
        const down = () => { throw new Error("race-5288: Xero is down"); };
        const before = await prisma.emailLog.findUniqueOrThrow({ where: { id } });

        // Left exactly as found, for the next run.
        expect((await withInvoiceInXero(down, () => retryJobDecision(id))).result.send).toBe(false);
        expect(await prisma.emailLog.findUniqueOrThrow({ where: { id } })).toEqual(before);

        await prisma.emailLog.update({ where: { id }, data: { createdAt: new Date(before.createdAt.getTime() - 24 * 60 * 60 * 1000) } });
        expect((await withInvoiceInXero(down, () => retryJobDecision(id))).result).toEqual(
          retiredBecause("Xero could not say whether the booking's invoice has been paid: check Xero, and ask the member yourself if it is still owing"),
        );
      }, 60_000);
    });
  });
});
