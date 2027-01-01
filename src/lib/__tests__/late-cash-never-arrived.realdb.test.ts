/**
 * Real-PostgreSQL proofs of a bank transfer that was a mistake in Xero, and of the
 * real one that comes after it (ALP-1136, `INV-PAY-188`): through the REAL inbound
 * settle, the REAL task door and the REAL reopen.
 *
 * An invoice's total cannot say whether it is the same money, so each delivery here
 * lists its payments by id. An officer who closes the task as "The money never
 * arrived" takes it out of the books, and the next real transfer is owed back once.
 * One who gave the member the money by hand closes it as "Raised in error", and
 * nothing is owed twice: the officers are told once, without a task. Nor is the part
 * of a task that an approved refund request took before the task was put back (ALP-1218).
 *
 * Every overlap here is proven: one side is held on the Payment row, and the other
 * is seen queued behind it (`pg_blocking_pids`) before the first goes on.
 *
 * No provider is called: the alerts are spied on, and so is the reading of the
 * invoice after a close, which delivers what a test says Xero lists then.
 * Ordinary Vitest runs skip the whole file. A PostgreSQL shard runs it against
 * a disposable loopback PostgreSQL; it cleans its own `race-1136-` fixtures.
 */
import type { PrismaClient } from "@prisma/client";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HAND_BACK_NEVER_ARRIVED_NOT_READ, HAND_BACK_NEVER_ARRIVED_PAID_BACK, HAND_BACK_NEVER_ARRIVED_RECEIPT_UNKNOWN, MARK_PAID_OLDER_LATE_CASH_TASK_PAID_MESSAGE, MARK_PAID_OLDER_LATE_CASH_TASK_UNSURE_MESSAGE, REOPEN_NEVER_ARRIVED_NO_OFFICER_MESSAGE,
  REOPEN_NEWER_LATE_CASH_TASK_MESSAGE,
} from "@/lib/manual-refund-task-dismiss-reason-copy";
import { IB_LATE_CASH_UNPROVED_EVENT_KIND } from "@/lib/manual-settlement-reversal-event";
import { refundRequestHandBackOccurrenceKey } from "@/lib/manual-refund-task-settlement-rules";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { assertSafeKeptSettleRaceDbUrl, keptBankSettleFixture } from "./support/kept-bank-settle-fixture";
import { type ListedPayment, organisationLateCash } from "./support/organisation-late-cash";
import { raceSession } from "./support/race-session-double";

/** The one shared double: the LAST file to register a factory wins, so every realdb file registers this same one. */
vi.mock("@/lib/stripe", async (importOriginal) =>
  (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()),
);
vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const PREFIX = "race-1136";
const OFFICER_ID = `${PREFIX}-officer`;
const REVIEW_ID = `${PREFIX}-review`;
const fixture = keptBankSettleFixture(PREFIX);
const { MEMBER_ID, BOOKING_ID, PAYMENT_ID, CORRECTION, clean, bookInvoicedAndCutTo, paymentFigures } = fixture;

let prisma: PrismaClient;
/** Read once the database URL is set, never imported above: their modules load the app's Prisma client, which keeps the URL it finds then. */
let NEVER_ARRIVED_REREAD_SOURCE: string;
let neverArrivedRereadToldKey: typeof import("@/lib/late-cash-reread").neverArrivedRereadToldKey;
let MANUAL_REFUND_TASK_REOPEN_ACTION: string;
let HAND_MADE_DOCUMENT_READ: typeof import("@/lib/xero-hand-made-document").HAND_MADE_DOCUMENT_READ;
const { ORGANISATION_ID, ownedByOrganisation, organisationUnpaid, deliverCash, deliverPayments, closeHandBackTask, chargedOnTheJournal, cancelledAtPolicy, overlapping, bothOverlapping, ageTheNoticeClaims } = organisationLateCash(PREFIX, fixture, () => prisma);

type Owner = "MEMBER" | "ORGANISATION";
const OWNERS: Owner[] = ["MEMBER", "ORGANISATION"];

/** The payments Xero lists. The first is real; the mistake and the real one after it are the same size. */
const FIRST: ListedPayment = { id: `${PREFIX}-first`, cents: 12_000 };
const MISTAKE: ListedPayment = { id: `${PREFIX}-mistake`, cents: 18_000 };
const REAL: ListedPayment = { id: `${PREFIX}-real`, cents: 18_000 };

/** The $300 booking, invoiced in full, never paid and cancelled. */
async function cancelledUnpaid(owner: Owner): Promise<void> {
  await bookInvoicedAndCutTo(30_000);
  if (owner === "ORGANISATION") await ownedByOrganisation("PAYMENT_PENDING");
  await chargedOnTheJournal();
  expect(await cancelledAtPolicy(100)).toBe(0);
}

/** $120 after the cancel, then $180 more that somebody typed into Xero by mistake. Answers the mistake's task. */
async function mistakeRaised(owner: Owner): Promise<string> {
  await cancelledUnpaid(owner);
  await deliverPayments([FIRST]);
  await deliverPayments([FIRST, MISTAKE]);
  const task = await newestTask();
  expect(task).toMatchObject({ status: "OPEN", amountCents: 18_000 });
  return task.id;
}

const tasksNow = () =>
  prisma.manualRefundTask.findMany({
    where: { bookingId: BOOKING_ID },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, status: true, amountCents: true, raisedAmountCents: true, occurrenceKey: true, dismissalOutcome: true, neverArrivedReceiptCents: true, lateCashXeroPaymentIds: true, lateCashReceiptId: true },
  });
const newestTask = async () => (await tasksNow()).at(-1)!;
const taskNow = async (id: string) => (await tasksNow()).find((task) => task.id === id)!;

const receiptsNow = () =>
  prisma.paymentTransaction.findMany({ where: { paymentId: PAYMENT_ID }, orderBy: [{ insertionSeq: "asc" }], select: { status: true, amountCents: true, refundedAmountCents: true, reason: true } });

/** Every account credit the member holds, by the app or by an officer's hand. */
const creditsNow = async () =>
  (await prisma.memberCredit.findMany({ where: { memberId: MEMBER_ID }, orderBy: { amountCents: "asc" }, select: { amountCents: true } })).map((credit) => credit.amountCents);

const creditedByHand = (cents: number) =>
  prisma.memberCredit.create({ data: { memberId: MEMBER_ID, amountCents: cents, type: "ADMIN_ADJUSTMENT", description: "race-1136: bank transfer credited by hand" } });

/** What Net Collected says the club holds. */
async function netCollectedCents(): Promise<number> {
  const { netCollectedPaymentSelect } = await import("@/lib/additional-ledger-gap");
  const { summarizeCollectedCash } = await import("@/lib/payment-net-collected");
  const payment = await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID }, select: { ...netCollectedPaymentSelect, amountCents: true, refundedAmountCents: true, status: true, source: true } });
  return summarizeCollectedCash([payment] as never).netCollectedCents;
}

/**
 * Net Collected, the payment, the refunded total, the journal's refund debt and both
 * journal censuses, which have to agree. `cancelCreditCents`: a cancel that gave
 * account credit leaves the receipt it collected standing against the smaller charge,
 * so the receipt census lists that credit and no other finding.
 */
async function expectBooks({ cancelCreditCents = 0, ...figures }: { netCents: number; receivedCents: number; refundedCents: number; owedCents: number; cancelCreditCents?: number }): Promise<void> {
  const { readBookingReceiptCensus, readBookingHandBackJournal, classifyHandBacks } = await import("@/lib/member-money");
  const payment = await paymentFigures();
  const facts = (await readBookingHandBackJournal(prisma, [BOOKING_ID])).get(BOOKING_ID);
  expect({
    netCents: await netCollectedCents(),
    receivedCents: payment.amountCents,
    refundedCents: payment.refundedAmountCents,
    owedCents: facts?.openRefundPayableCents ?? 0,
  }).toEqual(figures);
  expect(await prisma.$transaction((tx) => readBookingReceiptCensus(tx, PAYMENT_ID))).toMatchObject(
    cancelCreditCents > 0 ? [{ kind: "OVER_COLLECTED", cents: cancelCreditCents }] : [],
  );
  expect(facts ? classifyHandBacks(BOOKING_ID, facts) : []).toEqual([]);
}

async function close(taskId: string, dismissReason: "raised-in-error" | "never-arrived" | "club-keeps"): Promise<unknown> {
  const { resolveManualRefundTask } = await import("@/lib/manual-refund-task-resolution");
  return resolveManualRefundTask({ taskId, resolution: "dismissed", note: "Checked the bank statement", actingMemberId: OFFICER_ID, recordedNightPrices: null, dismissReason }, CLUB_FORMAT_TEST);
}

async function markPaid(taskId: string): Promise<unknown> {
  const { resolveManualRefundTask } = await import("@/lib/manual-refund-task-resolution");
  return resolveManualRefundTask({ taskId, resolution: "completed", note: null, actingMemberId: OFFICER_ID, confirmedAmountCents: null, direction: null, recordedNightPrices: null }, CLUB_FORMAT_TEST);
}

/** The frozen clock dates everything a test writes alike, so what has to come before or after is dated by hand. */
const at = (hour: number, minute = 0) => new Date(Date.UTC(2026, 5, 30, hour, minute));

/** Dates the task's one audit entry of a kind that is still at the frozen instant. */
async function dateEntries(taskId: string, entry: { dismissReason: string } | "reopen", createdAt: Date): Promise<void> {
  const kind = entry === "reopen" ? { action: MANUAL_REFUND_TASK_REOPEN_ACTION } : { metadata: { path: ["dismissReason"], equals: entry.dismissReason } };
  const { count } = await prisma.auditLog.updateMany({ where: { entityType: "ManualRefundTask", entityId: taskId, createdAt: new Date(), ...kind }, data: { createdAt } });
  expect(count).toBe(1);
}

/** Closed as never arrived at 22:00 the evening before. */
async function closedTheEveningBefore(taskId: string): Promise<void> {
  await close(taskId, "never-arrived");
  await prisma.manualRefundTask.update({ where: { id: taskId }, data: { completedAt: at(22) } });
  await dateEntries(taskId, { dismissReason: "never-arrived" }, at(22));
}

/**
 * What the release before writes when it puts a task back: the debt restored, the close cleared and its audit entry. Its
 * receipt stays at 0, with the column that release never knew, and no newer task stops it. It goes back within the cash
 * the payment has free, that receipt at 0, for less where only part is, and not at all where none is. After all the test
 * wrote so far, unless it gives the time.
 */
async function putBackByOlderServer(taskId: string, reopenedAt = at(24, 30), room: "read" | "assumed" = "read"): Promise<void> {
  const { refundAppealApprovalCeiling } = await import("@/lib/edit-refund-hand-back");
  const { restoreReopenedHandBackDebt } = await import("@/lib/manual-refund-task-hand-back-journal");
  const { recordManualRefundTaskReopenAudit } = await import("@/lib/manual-refund-task-reopen-audit");
  const { resolveBookingDoorClock } = await import("@/lib/member-money/doors");
  const { journal } = await resolveBookingDoorClock();
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    const dismissed = await tx.manualRefundTask.findUniqueOrThrow({ where: { id: taskId } });
    const freeCents = room === "read" ? (await refundAppealApprovalCeiling(tx, { id: PAYMENT_ID, bookingId: BOOKING_ID })).ceilingCents : dismissed.amountCents!;
    if (freeCents <= 0) throw new Error("the release before refuses: the payment has no cash free");
    const forLess = freeCents < dismissed.amountCents! ? { amountCents: freeCents, raisedAmountCents: Math.max(freeCents, dismissed.raisedAmountCents! - (dismissed.amountCents! - freeCents)) } : null;
    const task = await tx.manualRefundTask.update({ where: { id: taskId }, data: { status: "OPEN", completedAt: null, completedByMemberId: null, dismissalOutcome: null, ...forLess } });
    await restoreReopenedHandBackDebt(tx, journal, { task: { ...task, amountCents: dismissed.amountCents }, origin: "OFFICER", actorMemberId: OFFICER_ID, reopenedForLess: forLess && { amountCents: freeCents, actorMemberId: OFFICER_ID } });
    await recordManualRefundTaskReopenAudit({ task, subjectMemberId: null, actingMemberId: OFFICER_ID, summary: "Put back", details: "race-1136: by the release before", extraMetadata: { dismissalOutcome: "RAISED_IN_ERROR" }, store: tx });
  });
  await dateEntries(taskId, "reopen", reopenedAt);
}

/**
 * The same, the cash taken as free. These payments hold only what the test is about, so that server would refuse. One it
 * does not refuse also holds cash the club kept, cash whose refund was given by hand, or a receipt that server wrote for
 * more than its task. `mistakeBesideReturned` has both the cash and the cap.
 */
const putBackWithRoomAssumed = (taskId: string, reopenedAt?: Date) => putBackByOlderServer(taskId, reopenedAt, "assumed");

/**
 * What the release before writes when `real` arrives after a mistake was closed as never arrived: a receipt for all the
 * cash no receipt holds, and a task for only the cash above the credit and every task, that mistake's 180 dollars too.
 * It records neither the payments nor the receipt. It is dated 23:00 the evening before, an hour after the mistake's close.
 */
async function raisedByOlderServer(mistakeId: string, real: ListedPayment, taskCents: number, receiptCents = real.cents): Promise<void> {
  const { postBookingReceipts, postHandBackObligation, resolveBookingDoorClock } = await import("@/lib/member-money/doors");
  const { reconcilePaymentAggregates } = await import("@/lib/payment-transactions");
  const { IB_LATER_CASH_REASON } = await import("@/lib/xero-inbound/ib-receipt-reasons");
  const { journal } = await resolveBookingDoorClock();
  await prisma.manualRefundTask.update({ where: { id: mistakeId }, data: { createdAt: at(21) } });
  await prisma.manualRefundTask.updateMany({ where: { id: mistakeId, status: "DISMISSED" }, data: { completedAt: at(22) } });
  await dateEntries(mistakeId, { dismissReason: "never-arrived" }, at(22));
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    await tx.paymentTransaction.create({ data: { paymentId: PAYMENT_ID, kind: "PRIMARY", source: "INTERNET_BANKING", amountCents: receiptCents, status: "SUCCEEDED", reason: IB_LATER_CASH_REASON, createdAt: at(23) } });
    await reconcilePaymentAggregates({ paymentId: PAYMENT_ID, store: tx });
    const task = await tx.manualRefundTask.create({
      data: { bookingId: BOOKING_ID, paymentId: PAYMENT_ID, kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: `later-cash-hand-back:${PAYMENT_ID}:${12_000 + receiptCents}`, amountCents: taskCents, raisedAmountCents: taskCents, reason: "race-1136: raised by the release before", createdAt: at(23) },
    });
    await postBookingReceipts(tx, journal, { paymentId: PAYMENT_ID });
    await postHandBackObligation(tx, journal, { bookingId: BOOKING_ID, taskId: task.id, amountCents: taskCents, origin: "XERO", debtorRead: "plain" });
  });
}

/** The readings of this payment's invoice that closes as never arrived have stored, oldest first. */
const rereadsNow = () =>
  prisma.xeroInboundEvent.findMany({
    where: { source: NEVER_ARRIVED_REREAD_SOURCE, payload: { path: ["paymentId"], equals: PAYMENT_ID } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, status: true, eventCategory: true, resourceId: true, correlationKey: true, payload: true },
  });

async function cleanRereads(): Promise<void> {
  const events = await rereadsNow();
  const keys = events.map((event) => event.correlationKey);
  await prisma.alertCooldown.deleteMany({ where: { key: { in: events.map((event) => neverArrivedRereadToldKey(event.id)) } } });
  await prisma.xeroSyncOperation.deleteMany({ where: { correlationKey: { in: keys } } });
  await prisma.processedWebhookEvent.deleteMany({ where: { eventId: { in: keys }, source: "xero" } });
  await prisma.xeroInboundEvent.deleteMany({ where: { correlationKey: { in: keys } } });
}

/** The inbound job's own run: whatever stored events it finds to take, none named. */
async function inboundJob(): Promise<unknown> {
  const { processStoredXeroInboundEvents } = await import("@/lib/xero-inbound/event-processing");
  return processStoredXeroInboundEvents({ limit: 50 });
}

/** A failed reading's wait is over, so the job takes it again. */
const rereadWaitIsOver = () =>
  prisma.$executeRaw`UPDATE "XeroInboundEvent" SET "updatedAt" = "updatedAt" - interval '1 day' WHERE "source" = ${NEVER_ARRIVED_REREAD_SOURCE} AND "payload"->>'paymentId' = ${PAYMENT_ID}`;

/** The inbound cron's pass over the alerts still owed (ALP-1223). */
async function alertCron(): Promise<unknown> {
  const { retryCashSettlementAlerts } = await import("@/lib/xero-inbound/cash-settlement-alert-retry");
  return retryCashSettlementAlerts(CLUB_FORMAT_TEST);
}

/** The reading finished eleven minutes ago: no longer the door's to tell of. */
const rereadIsNoLongerTheDoors = () =>
  prisma.xeroInboundEvent.updateMany({ where: { source: NEVER_ARRIVED_REREAD_SOURCE, payload: { path: ["paymentId"], equals: PAYMENT_ID } }, data: { processedAt: new Date(new Date().getTime() - 11 * 60_000) } });

const invoiceId = async () => (await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID }, select: { xeroInvoiceId: true } })).xeroInvoiceId!;

/**
 * What the release before writes when an officer closes a task it put back as raised in error: the debt withdrawn and
 * an audit entry that says so. The receipt stays at 0, with the column that release never knew.
 */
async function closedAsRaisedInErrorByOlderServer(taskId: string): Promise<void> {
  const { recordHandBackDismissal } = await import("@/lib/manual-refund-task-hand-back-journal");
  const { recordManualRefundTaskClosureAudit } = await import("@/lib/manual-refund-task-audit");
  const { resolveBookingDoorClock } = await import("@/lib/member-money/doors");
  const { journal } = await resolveBookingDoorClock();
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    const task = await tx.manualRefundTask.update({
      where: { id: taskId },
      data: { status: "DISMISSED", completedAt: new Date(), completedByMemberId: OFFICER_ID, dismissalOutcome: "RAISED_IN_ERROR" },
      include: { booking: { select: { memberId: true, status: true } } },
    });
    await recordHandBackDismissal(tx, journal, { task, resolution: "dismissed", dismissal: { withdraws: true, declinedAppeal: false, outcome: "RAISED_IN_ERROR", disputeLost: false }, neverArrived: false, actingMemberId: OFFICER_ID });
    await recordManualRefundTaskClosureAudit({ task, resolution: "dismissed", actingMemberId: OFFICER_ID, note: null, settlement: null, settlementRoute: null, settlementDirection: "REFUND_TO_MEMBER", dismissReason: "raised-in-error", store: tx });
  });
  await dateEntries(taskId, { dismissReason: "raised-in-error" }, at(25));
}

/**
 * What the release before writes when it marks a task it put back as paid: the door as it is here, but for the two things
 * that release never knew. It does not finish the reopen first, and it leaves the receipt's column set.
 */
async function markedPaidByOlderServer(taskId: string, receiptCents = 18_000): Promise<void> {
  const unfinished = vi.spyOn(await import("@/lib/manual-refund-task-four-way-state"), "assertNoUnfinishedReopen").mockImplementation(() => undefined);
  try {
    await markPaid(taskId);
  } finally {
    unfinished.mockRestore();
  }
  await prisma.manualRefundTask.update({ where: { id: taskId }, data: { neverArrivedReceiptCents: receiptCents } });
}

/** What the release before writes when it closes a task it put back as kept by the club: this door's close, which it has too, without finishing the reopen first and with the receipt's column left set. */
async function keptByOlderServer(taskId: string, receiptCents = 18_000): Promise<void> {
  const unfinished = vi.spyOn(await import("@/lib/manual-refund-task-four-way-state"), "assertNoUnfinishedReopen").mockImplementation(() => undefined);
  try {
    await close(taskId, "club-keeps");
  } finally {
    unfinished.mockRestore();
  }
  await prisma.manualRefundTask.update({ where: { id: taskId }, data: { neverArrivedReceiptCents: receiptCents } });
  await dateEntries(taskId, { dismissReason: "club-keeps" }, at(25));
}

async function putBack(taskId: string): Promise<unknown> {
  const { reopenManualRefundTask } = await import("@/lib/manual-refund-task-reopen");
  return reopenManualRefundTask({ taskId, note: "The money is on the statement after all", actingMemberId: OFFICER_ID });
}

(RUN ? describe : describe.skip)("a bank transfer that never arrived, and the real one after it, against PostgreSQL (ALP-1136)", { timeout: 60_000 }, () => {
  let alert: ReturnType<typeof vi.spyOn>;
  let notice: ReturnType<typeof vi.spyOn>;
  let cancelledEmail: ReturnType<typeof vi.spyOn>;
  let syncError: ReturnType<typeof vi.spyOn>;
  /** The reading of the invoice from Xero after a close as never arrived: nothing new, unless a test says what is there. */
  let reread: ReturnType<typeof vi.spyOn>;
  /** What Xero lists then, settled for real, in the shape `reconcileXeroInvoice` answers. */
  const rereadFinds = (deliver: () => ReturnType<typeof deliverCash>) => reread.mockImplementation((async () => ({ internetBankingPaymentSync: await deliver() })) as never);
  const DELIVERED = { deliveryAllowed: true, recipients: 1, sent: 1, queuedForRetry: 0, notDelivered: 0, failedBeforeLogged: 0 };
  const alertedCents = () => (alert.mock.calls as unknown[][]).map((call) => (call[0] as { amountCents: number }).amountCents);
  const noticesSent = () => (notice.mock.calls as unknown[][]).map((call) => call[0] as Parameters<typeof import("@/lib/email").sendAdminLateCashAfterCancelAlert>[0]);

  beforeAll(async () => {
    assertSafeKeptSettleRaceDbUrl(RACE_DB_URL);
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = await fixture.open());
    ({ NEVER_ARRIVED_REREAD_SOURCE, neverArrivedRereadToldKey } = await import("@/lib/late-cash-reread"));
    ({ MANUAL_REFUND_TASK_REOPEN_ACTION } = await import("@/lib/manual-refund-task-reopen-audit"));
    ({ HAND_MADE_DOCUMENT_READ } = await import("@/lib/xero-hand-made-document"));
    await prisma.member.upsert({
      where: { id: OFFICER_ID },
      create: { id: OFFICER_ID, email: `${OFFICER_ID}@example.invalid`, firstName: "Race", lastName: "Officer", passwordHash: "x" },
      update: {},
    });
  }, 60_000);

  beforeEach(async () => {
    await cleanRereads();
    await clean();
    const email = await import("@/lib/email");
    alert = vi.spyOn(email, "sendAdminPaymentFailureAlert").mockResolvedValue(DELIVERED as never);
    notice = vi.spyOn(email, "sendAdminLateCashAfterCancelAlert").mockResolvedValue("sent");
    cancelledEmail = vi.spyOn(email, "sendBookingCancelledEmail").mockResolvedValue(undefined as never);
    syncError = vi.spyOn(email, "sendAdminXeroSyncErrorAlert").mockResolvedValue(DELIVERED as never);
    reread = vi.spyOn(await import("@/lib/xero-inbound/invoice"), "reconcileXeroInvoice").mockResolvedValue({ internetBankingPaymentSync: { invoiceCashIncomplete: false } } as never);
  });

  afterEach(() => {
    alert.mockRestore();
    notice.mockRestore();
    cancelledEmail.mockRestore();
    syncError.mockRestore();
    reread.mockRestore();
  });

  afterAll(async () => {
    await cleanRereads();
    await fixture.removeAll();
    await prisma?.organisation.deleteMany({ where: { id: ORGANISATION_ID } });
    await prisma?.member.deleteMany({ where: { id: OFFICER_ID } });
  });

  describe("closed as money that never arrived", () => {
    it.each(OWNERS)("MUTATION MISTAKE THEN REAL, %s: the mistake leaves the books, and the real transfer of the same size is owed back once", async (owner) => {
      const owedForTheFirst = owner === "ORGANISATION" ? 12_000 : 0;
      const mistakeId = await mistakeRaised(owner);
      await expectBooks({ netCents: 0, receivedCents: 30_000, refundedCents: 0, owedCents: owedForTheFirst + 18_000 });

      await close(mistakeId, "never-arrived");
      expect(await taskNow(mistakeId)).toMatchObject({ status: "DISMISSED", dismissalOutcome: "RAISED_IN_ERROR", neverArrivedReceiptCents: 18_000, raisedAmountCents: 18_000 });
      expect(await receiptsNow()).toMatchObject([{ amountCents: 12_000 }, { amountCents: 0, status: "SUCCEEDED", reason: "xero_invoice_cash_never_arrived:xero_invoice_later_cash" }]);
      await expectBooks({ netCents: 0, receivedCents: 12_000, refundedCents: 0, owedCents: owedForTheFirst });

      await deliverPayments([FIRST]);
      expect(alertedCents()).toEqual([12_000, 18_000]);
      await deliverPayments([FIRST, REAL]);
      expect(await newestTask()).toMatchObject({ status: "OPEN", amountCents: 18_000, occurrenceKey: `later-cash-hand-back:${PAYMENT_ID}:30000:after:${mistakeId}`, lateCashXeroPaymentIds: [FIRST.id, REAL.id] });
      const raised = await tasksNow();
      await deliverPayments([FIRST, REAL]);
      expect(await tasksNow()).toEqual(raised);
      expect(alertedCents()).toEqual([12_000, 18_000, 18_000]);
      expect(noticesSent()).toEqual([]);
      expect(await creditsNow()).toEqual(owner === "MEMBER" ? [12_000] : []);
      await expectBooks({ netCents: 0, receivedCents: 30_000, refundedCents: 0, owedCents: owedForTheFirst + 18_000 });
    });

    it.each(OWNERS)("MUTATION STILL LISTED, %s: while the mistake is still in Xero its cents are taken off, so a real 180 dollars beside it owes 180 once", async (owner) => {
      await close(await mistakeRaised(owner), "never-arrived");
      await deliverPayments([FIRST, MISTAKE]);
      expect(await tasksNow()).toHaveLength(owner === "MEMBER" ? 1 : 2);
      await deliverPayments([FIRST, MISTAKE, REAL]);
      await deliverPayments([FIRST, MISTAKE, REAL]);
      expect(await newestTask()).toMatchObject({ status: "OPEN", amountCents: 18_000 });
      expect((await receiptsNow()).map((receipt) => receipt.amountCents)).toEqual([12_000, 0, 18_000]);
      // Then the treasurer takes the mistake off: what is left is all dealt with.
      await deliverPayments([FIRST, REAL]);
      expect(alertedCents()).toEqual([12_000, 18_000, 18_000]);
      expect(noticesSent()).toEqual([]);
      await expectBooks({ netCents: 0, receivedCents: 30_000, refundedCents: 0, owedCents: owner === "MEMBER" ? 18_000 : 30_000 });
      // And another real 180 dollars brings back the total the task beside the mistake was raised at.
      const another = { id: `${PREFIX}-real-2`, cents: 18_000 };
      await deliverPayments([FIRST, REAL, another]);
      await deliverPayments([FIRST, REAL, another]);
      expect(alertedCents()).toEqual([12_000, 18_000, 18_000, 18_000]);
      await expectBooks({ netCents: 0, receivedCents: 48_000, refundedCents: 0, owedCents: owner === "MEMBER" ? 36_000 : 48_000 });
    });

    it.each(OWNERS)("MUTATION SWAPPED, %s: 100 dollars owed beside the mistake, then the mistake changed for a real 180: the same total owes the 180 once", async (owner) => {
      const third = { id: `${PREFIX}-third`, cents: 10_000 };
      const mistakeId = await mistakeRaised(owner);
      await close(mistakeId, "never-arrived");
      await deliverPayments([FIRST, MISTAKE, third]);
      const beside = await newestTask();
      expect(beside).toMatchObject({ status: "OPEN", amountCents: 10_000, occurrenceKey: `later-cash-hand-back:${PAYMENT_ID}:40000:after:${mistakeId}` });
      await deliverPayments([FIRST, third, REAL]);
      expect(await newestTask()).toMatchObject({ status: "OPEN", amountCents: 18_000, occurrenceKey: `later-cash-hand-back:${PAYMENT_ID}:40000:changed:${beside.id}`, lateCashXeroPaymentIds: [FIRST.id, third.id, REAL.id] });
      const raised = await tasksNow();
      await deliverPayments([FIRST, third, REAL]);
      expect(await tasksNow()).toEqual(raised);
      expect(alertedCents()).toEqual([12_000, 18_000, 10_000, 18_000]);
      await expectBooks({ netCents: 0, receivedCents: 40_000, refundedCents: 0, owedCents: owner === "MEMBER" ? 28_000 : 40_000 });
    });

    it("MUTATION READ AGAIN: a real transfer that landed while the mistake's task was open is owed as soon as that is closed", async () => {
      const mistakeId = await mistakeRaised("MEMBER");
      await deliverPayments([FIRST, REAL]);
      expect(await tasksNow()).toHaveLength(1);
      rereadFinds(() => deliverPayments([FIRST, REAL]));
      await expect(close(mistakeId, "never-arrived")).resolves.toMatchObject({ invoiceReread: "read" });
      expect(reread).toHaveBeenCalledExactlyOnceWith(await invoiceId(), expect.anything(), { yearEndMonth: expect.any(Number), read: HAND_MADE_DOCUMENT_READ });
      const [stored] = await rereadsNow();
      expect(await rereadsNow()).toMatchObject([{ status: "PROCESSED", eventCategory: "INVOICE", resourceId: await invoiceId(), payload: { manualRefundTaskId: mistakeId, paymentId: PAYMENT_ID } }]);
      expect((await tasksNow()).map((task) => [task.status, task.raisedAmountCents])).toEqual([["DISMISSED", 18_000], ["OPEN", 18_000]]);
      // REPEATED: the job's next run, and the same reading asked for again, find it done.
      const { rereadInvoiceOfNeverArrivedTask } = await import("@/lib/late-cash-reread");
      await inboundJob();
      await expect(rereadInvoiceOfNeverArrivedTask({ taskId: mistakeId, eventId: stored!.id })).resolves.toBe("read");
      expect(reread).toHaveBeenCalledTimes(1);
      expect(await tasksNow()).toHaveLength(2);
      expect(alertedCents()).toEqual([12_000, 18_000, 18_000]);
      await expectBooks({ netCents: 0, receivedCents: 30_000, refundedCents: 0, owedCents: 18_000 });
    });

    it("MUTATION STOPPED AFTER THE COMMIT: the app stops before it reads the invoice, and the inbound job raises the real transfer, once", async () => {
      const mistakeId = await mistakeRaised("MEMBER");
      await deliverPayments([FIRST, REAL]);
      const stopped = vi.spyOn(await import("@/lib/late-cash-reread"), "rereadInvoiceOfNeverArrivedTask").mockRejectedValueOnce(new Error("race-1136: the process stopped"));
      try {
        await expect(close(mistakeId, "never-arrived")).rejects.toThrow("the process stopped");
      } finally {
        stopped.mockRestore();
      }
      // The close committed, and the reading with it: stored as the job selects it, never run.
      expect(await taskNow(mistakeId)).toMatchObject({ status: "DISMISSED", neverArrivedReceiptCents: 18_000 });
      const [stored] = await rereadsNow();
      expect(await rereadsNow()).toMatchObject([{ status: "RECEIVED", eventCategory: "INVOICE", resourceId: await invoiceId() }]);
      expect(reread).not.toHaveBeenCalled();
      expect(await tasksNow()).toHaveLength(1);

      // Two runs of the job and the door's own reading, all at once: one claims the event, and Xero is asked once.
      rereadFinds(() => deliverPayments([FIRST, REAL]));
      const { rereadInvoiceOfNeverArrivedTask } = await import("@/lib/late-cash-reread");
      await Promise.all([inboundJob(), rereadInvoiceOfNeverArrivedTask({ taskId: mistakeId, eventId: stored!.id }), inboundJob()]);
      expect(reread).toHaveBeenCalledTimes(1);
      expect(await rereadsNow()).toMatchObject([{ status: "PROCESSED" }]);
      expect((await tasksNow()).map((task) => [task.status, task.raisedAmountCents])).toEqual([["DISMISSED", 18_000], ["OPEN", 18_000]]);
      await inboundJob();
      expect(reread).toHaveBeenCalledTimes(1);
      expect(await tasksNow()).toHaveLength(2);
      expect(alertedCents()).toEqual([12_000, 18_000, 18_000]);
      await expectBooks({ netCents: 0, receivedCents: 30_000, refundedCents: 0, owedCents: 18_000 });
    });

    it("MUTATION MISTAKE STILL IN XERO: the stored reading finds the mistake still listed and raises nothing for it", async () => {
      const mistakeId = await mistakeRaised("MEMBER");
      rereadFinds(() => deliverPayments([FIRST, MISTAKE]));
      await expect(close(mistakeId, "never-arrived")).resolves.toMatchObject({ invoiceReread: "read" });
      await inboundJob();
      expect(reread).toHaveBeenCalledTimes(1);
      expect(await rereadsNow()).toMatchObject([{ status: "PROCESSED" }]);
      expect((await tasksNow()).map((task) => [task.status, task.raisedAmountCents])).toEqual([["DISMISSED", 18_000]]);
      expect(alertedCents()).toEqual([12_000, 18_000]);
      expect(noticesSent()).toEqual([]);
      await expectBooks({ netCents: 0, receivedCents: 12_000, refundedCents: 0, owedCents: 0 });
    });

    it("MUTATION XERO NOT REACHED: the close stands, the officer is told the app will try again, and the job's later run raises the real transfer", async () => {
      const mistakeId = await mistakeRaised("MEMBER");
      await deliverPayments([FIRST, REAL]);
      reread.mockRejectedValue(new Error("Xero is not connected"));
      await expect(close(mistakeId, "never-arrived")).resolves.toMatchObject({ invoiceReread: "retrying" });
      expect(await taskNow(mistakeId)).toMatchObject({ status: "DISMISSED", neverArrivedReceiptCents: 18_000 });
      expect(await rereadsNow()).toMatchObject([{ status: "FAILED" }]);
      await expectBooks({ netCents: 0, receivedCents: 12_000, refundedCents: 0, owedCents: 0 });

      // Not before its wait is over; then the job tries it again and Xero answers.
      rereadFinds(() => deliverPayments([FIRST, REAL]));
      await inboundJob();
      expect(reread).toHaveBeenCalledTimes(1);
      await rereadWaitIsOver();
      await inboundJob();
      expect(reread).toHaveBeenCalledTimes(2);
      expect(await rereadsNow()).toMatchObject([{ status: "PROCESSED" }]);
      await rereadIsNoLongerTheDoors();
      await alertCron();
      expect(syncError).not.toHaveBeenCalled();
      expect((await tasksNow()).map((task) => [task.status, task.raisedAmountCents])).toEqual([["DISMISSED", 18_000], ["OPEN", 18_000]]);
      await expectBooks({ netCents: 0, receivedCents: 30_000, refundedCents: 0, owedCents: 18_000 });
    });

    it("MUTATION READ IN PART: Xero answers but its cash can't be read in full: nothing is decided, the officer is told to sync, and the next full reading raises the real transfer", async () => {
      const mistakeId = await mistakeRaised("MEMBER");
      await deliverPayments([FIRST, REAL]);
      rereadFinds(() => deliverCash({ cents: 30_000, besideUnreadable: true }));
      await expect(close(mistakeId, "never-arrived")).resolves.toMatchObject({ invoiceReread: "not-read" });
      expect(await rereadsNow()).toMatchObject([{ status: "PROCESSED" }]);
      expect((await tasksNow()).map((task) => [task.status, task.raisedAmountCents])).toEqual([["DISMISSED", 18_000]]);
      await expectBooks({ netCents: 0, receivedCents: 12_000, refundedCents: 0, owedCents: 0 });
      // ALP-1223: the officer was told, so the cron tells nobody.
      await rereadIsNoLongerTheDoors();
      await alertCron();
      expect(syncError).not.toHaveBeenCalled();

      await deliverPayments([FIRST, REAL]);
      expect((await tasksNow()).map((task) => [task.status, task.raisedAmountCents])).toEqual([["DISMISSED", 18_000], ["OPEN", 18_000]]);
      await expectBooks({ netCents: 0, receivedCents: 30_000, refundedCents: 0, owedCents: 18_000 });
    });

    it("MUTATION READ IN PART BY THE JOB: the inbound job finished the reading first, and only in part: the door still tells the officer to sync", async () => {
      const mistakeId = await mistakeRaised("MEMBER");
      rereadFinds(() => deliverCash({ cents: 30_000, besideUnreadable: true }));
      const events = await import("@/lib/xero-inbound/event-processing");
      const run = events.processStoredXeroInboundEvents;
      const door = vi.spyOn(events, "processStoredXeroInboundEvents").mockImplementationOnce(async (options) => {
        await inboundJob();
        return run(options);
      });
      try {
        await expect(close(mistakeId, "never-arrived")).resolves.toMatchObject({ invoiceReread: "not-read" });
      } finally {
        door.mockRestore();
      }
      expect(reread).toHaveBeenCalledTimes(1);
      expect(await rereadsNow()).toMatchObject([{ status: "PROCESSED" }]);
      await rereadIsNoLongerTheDoors();
      await alertCron();
      expect(syncError).not.toHaveBeenCalled();
    });

    it("MUTATION READ IN PART LATER: Xero could not be reached at the close, and the job's own retry reads it only in part: the finance admins are told once, by two crons at the same time (ALP-1223)", async () => {
      const mistakeId = await mistakeRaised("MEMBER");
      await deliverPayments([FIRST, REAL]);
      reread.mockRejectedValue(new Error("Xero is not connected"));
      await expect(close(mistakeId, "never-arrived")).resolves.toMatchObject({ invoiceReread: "retrying" });
      await alertCron();
      rereadFinds(() => deliverCash({ cents: 30_000, besideUnreadable: true }));
      await rereadWaitIsOver();
      await Promise.all([inboundJob(), inboundJob()]);
      expect(reread).toHaveBeenCalledTimes(2);
      expect(await rereadsNow()).toMatchObject([{ status: "PROCESSED" }]);
      expect(await tasksNow()).toHaveLength(1);
      await alertCron();
      expect(syncError).not.toHaveBeenCalled();

      await rereadIsNoLongerTheDoors();
      await Promise.all([alertCron(), alertCron()]);
      expect(syncError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ errorMessage: expect.stringMatching(new RegExp(`/bookings/${BOOKING_ID}\\) and choose "Sync from Xero now"`)) }));
      await alertCron();
      expect(syncError).toHaveBeenCalledTimes(1);
      await expectBooks({ netCents: 0, receivedCents: 12_000, refundedCents: 0, owedCents: 0 });
    });

    it("CONTROL: a task with no payments recorded stores no reading, so a mistake still in Xero is not read as new money", async () => {
      await cancelledUnpaid("ORGANISATION");
      await deliverCash(null);
      await expect(close((await newestTask()).id, "never-arrived")).resolves.toMatchObject({ invoiceReread: "not-read" });
      expect(await rereadsNow()).toEqual([]);
      expect(reread).not.toHaveBeenCalled();
    });

    it("the first payment itself retyped as 300 dollars: the real 180 is still owed once the mistake is put right", async () => {
      await cancelledUnpaid("MEMBER");
      await deliverPayments([FIRST]);
      await deliverPayments([{ id: `${PREFIX}-retyped`, cents: 30_000 }]);
      await close((await newestTask()).id, "never-arrived");
      await deliverPayments([FIRST]);
      expect(await tasksNow()).toHaveLength(1);
      await deliverPayments([FIRST, REAL]);
      expect(await newestTask()).toMatchObject({ status: "OPEN", amountCents: 18_000 });
      await expectBooks({ netCents: 0, receivedCents: 30_000, refundedCents: 0, owedCents: 18_000 });
    });

    it("MUTATION KEPT SHARE: 300 dollars settled by the cancel at half back stays settled, a mistaken 100 goes, and a real 100 is owed once", async () => {
      const before = { id: `${PREFIX}-before`, cents: 30_000 };
      const [mistake, real] = [{ ...MISTAKE, cents: 10_000 }, { ...REAL, cents: 10_000 }];
      await bookInvoicedAndCutTo(30_000);
      await chargedOnTheJournal();
      await deliverPayments([before]);
      expect(await cancelledAtPolicy(50)).toBe(15_000);
      await deliverPayments([before, mistake]);
      await close((await newestTask()).id, "never-arrived");
      await expectBooks({ netCents: 15_000, receivedCents: 30_000, refundedCents: 15_000, owedCents: 0, cancelCreditCents: 15_000 });
      await deliverPayments([before]);
      expect(await tasksNow()).toHaveLength(1);
      await deliverPayments([before, real]);
      await deliverPayments([before, real]);
      expect((await tasksNow()).map((task) => [task.status, task.raisedAmountCents])).toEqual([["DISMISSED", 10_000], ["OPEN", 10_000]]);
      await expectBooks({ netCents: 15_000, receivedCents: 40_000, refundedCents: 15_000, owedCents: 10_000, cancelCreditCents: 15_000 });
    });

    it("MUTATION UNREADABLE: an organisation's transfer Xero gave no amount for, never arrived; a full 300 later is owed once", async () => {
      await cancelledUnpaid("ORGANISATION");
      await deliverCash(null);
      const assumed = await newestTask();
      expect(assumed).toMatchObject({ amountCents: 30_000, lateCashXeroPaymentIds: [], lateCashReceiptId: expect.any(String) });
      await close(assumed.id, "never-arrived");
      await expectBooks({ netCents: 0, receivedCents: 0, refundedCents: 0, owedCents: 0 });
      const real = { ...REAL, cents: 30_000 };
      await deliverPayments([real]);
      await deliverPayments([real]);
      expect((await tasksNow()).map((task) => [task.status, task.raisedAmountCents])).toEqual([["DISMISSED", 30_000], ["OPEN", 30_000]]);
      expect(alertedCents()).toEqual([30_000, 30_000]);
      await expectBooks({ netCents: 0, receivedCents: 30_000, refundedCents: 0, owedCents: 30_000 });
    });

    it("MUTATION CORRECTION: an organisation's receipt goes out with the invoice correction folded into it, and comes back with it", async () => {
      await organisationUnpaid({ status: "PAYMENT_PENDING" });
      await chargedOnTheJournal();
      expect(await cancelledAtPolicy(100)).toBe(0);
      const listedNotes = [{ id: CORRECTION.noteId, cents: 10_000 }];
      await deliverCash(null, { listedNotes });
      const assumed = await newestTask();
      expect(assumed).toMatchObject({ amountCents: 20_000 });
      const [held] = await receiptsNow();
      expect(held).toMatchObject({ amountCents: 30_000, refundedAmountCents: 10_000 });
      const before = await paymentFigures();

      await close(assumed.id, "never-arrived");
      expect(await receiptsNow()).toMatchObject([{ amountCents: 0, refundedAmountCents: 0 }]);
      await expectBooks({ netCents: 0, receivedCents: 0, refundedCents: 0, owedCents: 0 });

      await putBack(assumed.id);
      expect(await receiptsNow()).toEqual([held]);
      expect(await paymentFigures()).toEqual(before);
      expect(await newestTask()).toMatchObject({ status: "OPEN", amountCents: 20_000, neverArrivedReceiptCents: null });
    });

    it("MUTATION NO RECEIPT: a task whose cash the receipts held already takes nothing out of the books but its debt", async () => {
      await organisationUnpaid({ status: "PAYMENT_PENDING" });
      await cancelledAtPolicy(100);
      await deliverCash(null, { listedNotes: [{ id: CORRECTION.noteId, cents: 10_000 }] });
      const assumed = await newestTask();
      await deliverPayments([{ ...REAL, cents: 25_000 }]);
      const later = await newestTask();
      expect(later).toMatchObject({ status: "OPEN", amountCents: 5_000, lateCashReceiptId: null, lateCashXeroPaymentIds: [REAL.id] });
      const receipts = await receiptsNow();
      await close(later.id, "never-arrived");
      expect(await taskNow(later.id)).toMatchObject({ status: "DISMISSED", neverArrivedReceiptCents: 0 });
      expect(await receiptsNow()).toEqual(receipts);
      // With the first task settled, the receipts have room to owe this one again.
      await close(assumed.id, "raised-in-error");
      await putBack(later.id);
      expect(await taskNow(later.id)).toMatchObject({ status: "OPEN", amountCents: 5_000, neverArrivedReceiptCents: null });
      expect(await receiptsNow()).toEqual(receipts);
    });

    it("MUTATION OLDER TASK: one raised before receipts were recorded finds its own by the amount, and two alike are refused", async () => {
      const forget = (id: string) => prisma.manualRefundTask.update({ where: { id }, data: { lateCashXeroPaymentIds: [], lateCashReceiptId: null } });
      const older = await mistakeRaised("MEMBER");
      await forget(older);
      await deliverPayments([FIRST, MISTAKE, REAL]);
      const second = (await newestTask()).id;
      await forget(second);
      await expect(close(older, "never-arrived")).rejects.toThrow(HAND_BACK_NEVER_ARRIVED_RECEIPT_UNKNOWN);
      expect(await taskNow(older)).toMatchObject({ status: "OPEN", dismissalOutcome: null });
      await expectBooks({ netCents: 0, receivedCents: 48_000, refundedCents: 0, owedCents: 36_000 });
      // The second task names its receipt, so the older one's is the only other of that size.
      await prisma.manualRefundTask.update({ where: { id: second }, data: { lateCashReceiptId: (await prisma.paymentTransaction.findFirstOrThrow({ where: { paymentId: PAYMENT_ID }, orderBy: { insertionSeq: "desc" } })).id } });
      await close(older, "never-arrived");
      expect((await receiptsNow()).map((receipt) => receipt.amountCents)).toEqual([12_000, 0, 18_000]);
      await expectBooks({ netCents: 0, receivedCents: 30_000, refundedCents: 0, owedCents: 18_000 });
    });

    it("MUTATION OWN RECEIPT: paying the first transfer back is recorded on its own receipt, so the mistake can still be closed", async () => {
      await mistakeRaised("ORGANISATION");
      const [first, mistake] = await tasksNow();
      await markPaid(first.id);
      expect(await receiptsNow()).toMatchObject([{ amountCents: 12_000, refundedAmountCents: 12_000 }, { amountCents: 18_000, refundedAmountCents: 0 }]);
      await close(mistake.id, "never-arrived");
      await expectBooks({ netCents: 0, receivedCents: 12_000, refundedCents: 12_000, owedCents: 0 });
    });

    it("MUTATION ANOTHER TASK'S RECEIPT: a refund whose own receipt is not known goes last on the mistake's, so the mistake can still be closed", async () => {
      await mistakeRaised("ORGANISATION");
      const [first, mistake] = await tasksNow();
      await prisma.manualRefundTask.update({ where: { id: first.id }, data: { lateCashReceiptId: null } });
      await markPaid(first.id);
      expect(await receiptsNow()).toMatchObject([{ amountCents: 12_000, refundedAmountCents: 12_000 }, { amountCents: 18_000, refundedAmountCents: 0 }]);
      await close(mistake.id, "never-arrived");
      await expectBooks({ netCents: 0, receivedCents: 12_000, refundedCents: 12_000, owedCents: 0 });
    });

    it("MUTATION PUT BACK LATER: a refund whose own receipt is not known goes last on a dismissed mistake's too, so that one can be put back and closed as never arrived", async () => {
      await mistakeRaised("ORGANISATION");
      const [first, mistake] = await tasksNow();
      await close(mistake.id, "raised-in-error");
      await prisma.manualRefundTask.update({ where: { id: first.id }, data: { lateCashReceiptId: null } });
      await markPaid(first.id);
      expect(await receiptsNow()).toMatchObject([{ amountCents: 12_000, refundedAmountCents: 12_000 }, { amountCents: 18_000, refundedAmountCents: 0 }]);
      await putBack(mistake.id);
      await close(mistake.id, "never-arrived");
      await expectBooks({ netCents: 0, receivedCents: 12_000, refundedCents: 12_000, owedCents: 0 });
    });

    it("MUTATION OPEN MISTAKE LAST: a refund whose own receipt is not known goes on a dismissed transfer's before an open mistake's, so the mistake can still be closed", async () => {
      const dismissedId = await mistakeRaised("ORGANISATION");
      await close(dismissedId, "raised-in-error");
      await deliverPayments([FIRST, MISTAKE, REAL]);
      const [first, , mistake] = await tasksNow();
      expect(mistake).toMatchObject({ status: "OPEN", amountCents: 18_000 });
      await markPaid(first.id);
      const { id: promisedId } = await prisma.manualRefundTask.create({ data: { bookingId: BOOKING_ID, paymentId: PAYMENT_ID, kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: refundRequestHandBackOccurrenceKey(`${PREFIX}-request`), amountCents: 5_000, raisedAmountCents: 5_000, reason: "race-1136 request" } });
      await markPaid(promisedId);
      expect(await receiptsNow()).toMatchObject([{ refundedAmountCents: 12_000 }, { refundedAmountCents: 5_000 }, { refundedAmountCents: 0 }]);
      await close(mistake.id, "never-arrived");
      expect(await receiptsNow()).toMatchObject([{ amountCents: 12_000 }, { amountCents: 18_000 }, { amountCents: 0 }]);
    });

    it("MUTATION PUT BACK FOR LESS: 60 of the mistake's 180 promised elsewhere, it goes back for 120; never arrived, all 180 comes off while it is still in Xero", async () => {
      const mistakeId = await mistakeRaised("MEMBER");
      await close(mistakeId, "raised-in-error");
      const { id: promisedId } = await prisma.manualRefundTask.create({ data: { bookingId: BOOKING_ID, paymentId: PAYMENT_ID, kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: refundRequestHandBackOccurrenceKey(`${PREFIX}-request`), amountCents: 6_000, raisedAmountCents: 6_000, reason: "race-1136 request" } });
      await putBack(mistakeId);
      expect(await taskNow(mistakeId)).toMatchObject({ status: "OPEN", amountCents: 12_000, raisedAmountCents: 12_000 });
      await prisma.manualRefundTask.delete({ where: { id: promisedId } });
      await close(mistakeId, "never-arrived");
      await deliverPayments([FIRST, MISTAKE]);
      expect(await tasksNow()).toHaveLength(1);
      await deliverPayments([FIRST, MISTAKE, REAL]);
      expect(await newestTask()).toMatchObject({ status: "OPEN", amountCents: 18_000 });
      await expectBooks({ netCents: 0, receivedCents: 30_000, refundedCents: 0, owedCents: 18_000 });
    });

    it("MUTATION FOLDED CORRECTION BESIDE A PAID TASK: another transfer paid back on its own receipt does not stop an organisation's first being closed as never arrived", async () => {
      await organisationUnpaid({ status: "PAYMENT_PENDING" });
      await chargedOnTheJournal();
      await cancelledAtPolicy(100);
      const listedNotes = [{ id: CORRECTION.noteId, cents: 10_000 }];
      await deliverCash(null, { listedNotes });
      const assumed = await newestTask();
      await deliverPayments([{ ...REAL, cents: 45_000 }], { listedNotes });
      const later = await newestTask();
      expect(later).toMatchObject({ status: "OPEN", amountCents: 25_000, lateCashReceiptId: expect.any(String) });
      await markPaid(later.id);
      expect(await receiptsNow()).toMatchObject([{ amountCents: 30_000, refundedAmountCents: 10_000 }, { refundedAmountCents: 25_000 }]);
      await close(assumed.id, "never-arrived");
      expect(await receiptsNow()).toMatchObject([{ amountCents: 0, refundedAmountCents: 0 }, { refundedAmountCents: 25_000 }]);
    });

    it("MUTATION LAST CLOSED: the task closed last names the next one, so a total an earlier close already used still raises", async () => {
      const [secondMistake, secondReal] = [{ id: `${PREFIX}-mistake-2`, cents: 18_000 }, { id: `${PREFIX}-real-2`, cents: 18_000 }];
      const older = await mistakeRaised("MEMBER");
      await deliverPayments([FIRST, MISTAKE, secondMistake]);
      const newer = (await newestTask()).id;
      await close(newer, "never-arrived");
      await deliverPayments([FIRST, MISTAKE, REAL]);
      expect(await newestTask()).toMatchObject({ status: "OPEN", occurrenceKey: `later-cash-hand-back:${PAYMENT_ID}:48000:after:${newer}` });
      await close(older, "never-arrived");
      // The frozen clock gives both closes one instant: this one came a minute later.
      await prisma.manualRefundTask.update({ where: { id: older }, data: { completedAt: new Date(Date.parse("2026-07-01T00:01:00.000Z")) } });
      await deliverPayments([FIRST, REAL]);
      expect(await tasksNow()).toHaveLength(3);
      await deliverPayments([FIRST, REAL, secondReal]);
      expect(await newestTask()).toMatchObject({ status: "OPEN", amountCents: 18_000, occurrenceKey: `later-cash-hand-back:${PAYMENT_ID}:48000:after:${older}` });
      await expectBooks({ netCents: 0, receivedCents: 48_000, refundedCents: 0, owedCents: 36_000 });
    });

    it("MUTATION CLOSED A SECOND TIME: a task put back and closed again uncounts its cents after another task took the total's key, so the real 180 dollars are still owed, once", async () => {
      const second = { id: `${PREFIX}-mistake-2`, cents: 6_000 };
      const realSecond = { id: `${PREFIX}-real-60`, cents: 6_000 };
      const closedAt = async (taskId: string, hour: number) => {
        await close(taskId, "never-arrived");
        await prisma.manualRefundTask.update({ where: { id: taskId }, data: { completedAt: at(hour) } });
        await dateEntries(taskId, { dismissReason: "never-arrived" }, at(hour));
      };
      const firstId = await mistakeRaised("MEMBER");
      await closedAt(firstId, 20);
      await deliverPayments([FIRST, MISTAKE, second]);
      const secondId = (await newestTask()).id;
      await closedAt(secondId, 21);
      await putBack(firstId);
      await dateEntries(firstId, "reopen", at(22));

      // Both mistakes make way for real transfers of their size: the same 360 dollars, and only the second's 60 is owed beside the first's open task.
      await deliverPayments([FIRST, REAL, realSecond]);
      const beside = await newestTask();
      expect(beside).toMatchObject({ status: "OPEN", amountCents: 6_000, occurrenceKey: `later-cash-hand-back:${PAYMENT_ID}:36000:after:${secondId}` });
      await prisma.manualRefundTask.update({ where: { id: beside.id }, data: { createdAt: at(23) } });

      await close(firstId, "never-arrived");
      await deliverPayments([FIRST, REAL, realSecond]);
      expect(await newestTask()).toMatchObject({ status: "OPEN", amountCents: 18_000, occurrenceKey: `later-cash-hand-back:${PAYMENT_ID}:36000:changed:${beside.id}` });
      const raised = await tasksNow();
      await deliverPayments([FIRST, REAL, realSecond]);
      expect(await tasksNow()).toEqual(raised);
      await expect(putBack(firstId)).rejects.toThrow(REOPEN_NEWER_LATE_CASH_TASK_MESSAGE);
      expect(alertedCents()).toEqual([12_000, 18_000, 6_000, 6_000, 18_000]);
      await expectBooks({ netCents: 0, receivedCents: 36_000, refundedCents: 0, owedCents: 24_000 });
    });

    it("MUTATION CLOSED TWICE, STILL IN XERO: a second close uncounts nothing new while the mistake is listed, so 40 dollars returned from another task put back for less are not owed again", async () => {
      const hundred = { id: `${PREFIX}-real-100`, cents: 10_000 };
      const mistakeId = await mistakeRaised("MEMBER");
      await close(mistakeId, "never-arrived");
      await dateEntries(mistakeId, { dismissReason: "never-arrived" }, at(20));
      // A first receipt from before receipts said how they were sized: only the tasks say what was dealt with.
      await prisma.paymentTransaction.updateMany({ where: { paymentId: PAYMENT_ID, amountCents: FIRST.cents }, data: { reason: null } });
      await deliverPayments([FIRST, MISTAKE, hundred]);
      const real = await newestTask();
      expect(real).toMatchObject({ status: "OPEN", amountCents: 10_000 });
      await prisma.manualRefundTask.update({ where: { id: real.id }, data: { createdAt: at(21) } });

      await close(real.id, "raised-in-error");
      await prisma.paymentTransaction.update({ where: { id: real.lateCashReceiptId! }, data: { refundedAmountCents: 4_000 } });
      await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { refundedAmountCents: 4_000 } });
      await putBack(real.id);
      expect(await taskNow(real.id)).toMatchObject({ status: "OPEN", amountCents: 6_000, raisedAmountCents: 6_000 });

      await putBack(mistakeId);
      await dateEntries(mistakeId, "reopen", at(22));
      await close(mistakeId, "never-arrived");
      await prisma.manualRefundTask.update({ where: { id: mistakeId }, data: { completedAt: at(23) } });
      await dateEntries(mistakeId, { dismissReason: "never-arrived" }, at(23));
      const settled = await tasksNow();
      await deliverPayments([FIRST, MISTAKE, hundred]);
      expect(await tasksNow()).toEqual(settled);
    });

    it("MUTATION PAID BACK: refused once some of the transfer is recorded as returned, and nothing changes", async () => {
      await mistakeRaised("ORGANISATION");
      const [first, mistake] = await tasksNow();
      await markPaid(first.id);
      // As the release before recorded it: across the receipts, newest first.
      await prisma.paymentTransaction.update({ where: { id: mistake.lateCashReceiptId! }, data: { refundedAmountCents: 2_000 } });
      const receipts = await receiptsNow();
      await expect(close(mistake.id, "never-arrived")).rejects.toThrow(HAND_BACK_NEVER_ARRIVED_PAID_BACK);
      expect(await receiptsNow()).toEqual(receipts);
      expect(await taskNow(mistake.id)).toMatchObject({ status: "OPEN", neverArrivedReceiptCents: null });
    });
  });

  describe("closed as raised in error, the twin of each: nothing is owed twice", () => {
    it.each(OWNERS)("MUTATION SETTLED BY HAND, %s: a transfer of the same size raises no task, and the officers are told once", async (owner) => {
      const mistakeId = await mistakeRaised(owner);
      if (owner === "MEMBER") await creditedByHand(18_000);
      await close(mistakeId, "raised-in-error");
      const settled = await tasksNow();
      await deliverPayments([FIRST, MISTAKE]);
      expect(noticesSent()).toEqual([]);
      expect(reread).not.toHaveBeenCalled();

      await deliverPayments([FIRST]);
      await deliverPayments([FIRST, REAL]);
      await deliverPayments([FIRST, REAL]);
      expect(await tasksNow()).toEqual(settled);
      expect(await creditsNow()).toEqual(owner === "MEMBER" ? [12_000, 18_000] : []);
      expect(alertedCents()).toEqual([12_000, 18_000]);
      expect(noticesSent()).toMatchObject([{ invoiceCashCents: 30_000, newMoneyCents: 18_000, toldOfCents: null, closedTask: { count: 1, cents: 18_000, raisedCents: 0 } }]);
      await expectBooks({ netCents: 18_000, receivedCents: 30_000, refundedCents: 0, owedCents: owner === "ORGANISATION" ? 12_000 : 0 });
    });

    it("MUTATION ANOTHER PAYMENT: the same total again tells the officers again only for a payment no notice has listed", async () => {
      await close(await mistakeRaised("MEMBER"), "raised-in-error");
      await deliverPayments([FIRST, REAL]);
      await deliverPayments([FIRST]);
      await deliverPayments([FIRST, REAL]);
      expect(noticesSent()).toHaveLength(1);
      await deliverPayments([FIRST, { id: `${PREFIX}-third`, cents: 18_000 }]);
      await deliverPayments([FIRST, { id: `${PREFIX}-third`, cents: 18_000 }]);
      expect(noticesSent()).toMatchObject([{ toldOfCents: null }, { toldOfCents: 30_000, invoiceCashCents: 30_000, newMoneyCents: 18_000 }]);
      expect(await tasksNow()).toHaveLength(1);
    });

    it("MUTATION NEW MONEY TOO: cash above everything dealt with is owed by a task, beside the notice of the rest", async () => {
      await close(await mistakeRaised("MEMBER"), "raised-in-error");
      const more = { ...REAL, cents: 23_000 };
      await deliverPayments([FIRST, more]);
      await deliverPayments([FIRST, more]);
      expect((await tasksNow()).map((task) => [task.status, task.raisedAmountCents])).toEqual([["DISMISSED", 18_000], ["OPEN", 5_000]]);
      expect(noticesSent()).toMatchObject([{ invoiceCashCents: 35_000, newMoneyCents: 18_000, closedTask: { raisedCents: 5_000 } }]);
      await expectBooks({ netCents: 18_000, receivedCents: 35_000, refundedCents: 0, owedCents: 5_000 });
    });

    it("MUTATION UNREADABLE TWIN: an organisation paid back by hand is not owed the full 300 again; the officers are told once, and 50 more is owed", async () => {
      await cancelledUnpaid("ORGANISATION");
      await deliverCash(null);
      await close((await newestTask()).id, "raised-in-error");
      const full = { ...REAL, cents: 30_000 };
      await deliverPayments([full]);
      await deliverPayments([full]);
      expect(await tasksNow()).toHaveLength(1);
      expect(noticesSent()).toMatchObject([{ invoiceCashCents: 30_000, newMoneyCents: 30_000 }]);
      await deliverPayments([full, { id: `${PREFIX}-more`, cents: 5_000 }]);
      expect(await newestTask()).toMatchObject({ status: "OPEN", amountCents: 5_000 });
      expect(noticesSent()).toHaveLength(1);
    });

    it("MUTATION LOST EMAIL: a notice whose email failed is sent once by the retry job, and a repeat sends no second", async () => {
      const { retryCashSettlementAlerts } = await import("@/lib/xero-inbound/cash-settlement-alert-retry");
      const { CASH_SETTLEMENT_ALERT_IN_FLIGHT_MS } = await import("@/lib/xero-inbound/settle-from-cash-notice");
      await close(await mistakeRaised("MEMBER"), "raised-in-error");
      notice.mockRejectedValueOnce(new Error("mail is down") as never);
      await deliverPayments([FIRST, REAL]);
      expect(noticesSent()).toHaveLength(1);
      notice.mockClear();
      await prisma.bookingEvent.updateMany({
        where: { bookingId: BOOKING_ID, snapshot: { path: ["kind"], equals: IB_LATE_CASH_UNPROVED_EVENT_KIND } },
        data: { createdAt: new Date(new Date().getTime() - 2 * CASH_SETTLEMENT_ALERT_IN_FLIGHT_MS) },
      });
      await ageTheNoticeClaims();
      await Promise.all([retryCashSettlementAlerts(CLUB_FORMAT_TEST), retryCashSettlementAlerts(CLUB_FORMAT_TEST)]);
      expect(noticesSent()).toMatchObject([{ invoiceCashCents: 30_000, closedTask: { cents: 18_000 } }]);
      await retryCashSettlementAlerts(CLUB_FORMAT_TEST);
      await deliverPayments([FIRST, REAL]);
      expect(noticesSent()).toHaveLength(1);
    });

    it("a task closed before payments were recorded: any cash that rests on it is told once, and again only for a higher total", async () => {
      const older = await mistakeRaised("MEMBER");
      await prisma.manualRefundTask.update({ where: { id: older }, data: { lateCashXeroPaymentIds: [], lateCashReceiptId: null } });
      await close(older, "raised-in-error");
      await deliverPayments([FIRST, MISTAKE]);
      await deliverPayments([FIRST, MISTAKE]);
      expect(noticesSent()).toHaveLength(1);
      expect(await tasksNow()).toHaveLength(1);
    });
  });

  describe("a part-payment review", () => {
    const [OTHER_FIRST, SMALLER] = [{ id: `${PREFIX}-reviewed`, cents: 12_000 }, { id: `${PREFIX}-smaller`, cents: 10_000 }];
    const reviewNow = () =>
      prisma.manualRefundTask.findUniqueOrThrow({ where: { id: REVIEW_ID }, select: { status: true, partPaymentReviewXeroPaidCents: true, lateCashXeroPaymentIds: true } });

    async function reviewClosedAt120(owner: Owner): Promise<void> {
      await cancelledUnpaid(owner);
      await prisma.manualRefundTask.create({ data: { id: REVIEW_ID, bookingId: BOOKING_ID, kind: "CANCELLED_BOOKING_HAND_BACK", partPaymentReviewPaymentId: PAYMENT_ID, reason: "race-1136 review" } });
      await deliverPayments([OTHER_FIRST]);
      const { resolveManualRefundTask } = await import("@/lib/manual-refund-task-resolution");
      await resolveManualRefundTask({ taskId: REVIEW_ID, resolution: "dismissed", note: "Settled in Xero", actingMemberId: OFFICER_ID, recordedNightPrices: null }, CLUB_FORMAT_TEST);
      expect(await reviewNow()).toMatchObject({ status: "DISMISSED", partPaymentReviewXeroPaidCents: 12_000 });
    }

    it.each(OWNERS)("MUTATION REVIEW, %s: a different 100 dollars after the 120 puts the closed review back on the queue, once", async (owner) => {
      await reviewClosedAt120(owner);
      const alerts = alertedCents().length;
      await deliverPayments([OTHER_FIRST]);
      expect(await reviewNow()).toMatchObject({ status: "DISMISSED" });
      await deliverPayments([SMALLER]);
      expect(await reviewNow()).toEqual({ status: "OPEN", partPaymentReviewXeroPaidCents: 10_000, lateCashXeroPaymentIds: [OTHER_FIRST.id, SMALLER.id] });
      await deliverPayments([SMALLER]);
      expect(alertedCents()).toHaveLength(alerts + 1);
      expect(await tasksNow()).toHaveLength(1);
      expect(await creditsNow()).toEqual([]);
    });

    it("MUTATION REVIEW TWIN: the 120 credited by hand, then taken off or repeated: nothing is said, and a different 100 is for a person, never paid by the app", async () => {
      await reviewClosedAt120("MEMBER");
      await creditedByHand(12_000);
      const alerts = alertedCents().length;
      await deliverPayments([OTHER_FIRST]);
      expect(alertedCents()).toHaveLength(alerts);
      expect(await reviewNow()).toMatchObject({ status: "DISMISSED" });
      await deliverPayments([SMALLER]);
      expect(await reviewNow()).toMatchObject({ status: "OPEN", partPaymentReviewXeroPaidCents: 10_000 });
      expect(await creditsNow()).toEqual([12_000]);
    });
  });

  describe("put back on the queue", () => {
    it.each(OWNERS)("MUTATION REOPEN, %s: the receipt holds its 180 dollars again and the debt is owed again", async (owner) => {
      const mistakeId = await mistakeRaised(owner);
      const before = await receiptsNow();
      await close(mistakeId, "never-arrived");
      await putBack(mistakeId);
      expect(await receiptsNow()).toEqual(before);
      expect(await taskNow(mistakeId)).toMatchObject({ status: "OPEN", amountCents: 18_000, dismissalOutcome: null, neverArrivedReceiptCents: null });
      await expectBooks({ netCents: 0, receivedCents: 30_000, refundedCents: 0, owedCents: owner === "MEMBER" ? 18_000 : 30_000 });
      // The same report again finds it dealt with, and it can be closed as never arrived once more.
      await deliverPayments([FIRST, MISTAKE]);
      expect(alertedCents()).toEqual([12_000, 18_000]);
      await close(mistakeId, "never-arrived");
      await expectBooks({ netCents: 0, receivedCents: 12_000, refundedCents: 0, owedCents: owner === "MEMBER" ? 0 : 12_000 });
    });

    it("MUTATION NEWER TASK: refused once a newer task holds the later money, so one transfer is never owed twice", async () => {
      const mistakeId = await mistakeRaised("MEMBER");
      await close(mistakeId, "never-arrived");
      await deliverPayments([FIRST, REAL]);
      await expect(putBack(mistakeId)).rejects.toThrow(REOPEN_NEWER_LATE_CASH_TASK_MESSAGE);
      expect(await taskNow(mistakeId)).toMatchObject({ status: "DISMISSED", neverArrivedReceiptCents: 18_000 });
      await expectBooks({ netCents: 0, receivedCents: 30_000, refundedCents: 0, owedCents: 18_000 });
    });

    it("MUTATION BOTH STAND: a newer task sized with the mistake taken off leaves both owed once the mistake proves real", async () => {
      const mistakeId = await mistakeRaised("MEMBER");
      await close(mistakeId, "never-arrived");
      await deliverPayments([FIRST, MISTAKE, REAL]);
      await putBack(mistakeId);
      expect((await tasksNow()).map((task) => [task.status, task.amountCents])).toEqual([["OPEN", 18_000], ["OPEN", 18_000]]);
      await deliverPayments([FIRST, MISTAKE, REAL]);
      expect(await tasksNow()).toHaveLength(2);
      await expectBooks({ netCents: 0, receivedCents: 48_000, refundedCents: 0, owedCents: 36_000 });
    });

    it("MUTATION OLDER SERVER THEN MORE: a delivery before the reopen is finished owes and records only the new money", async () => {
      const mistakeId = await mistakeRaised("MEMBER");
      await close(mistakeId, "never-arrived");
      await putBackWithRoomAssumed(mistakeId);
      await deliverPayments([FIRST, MISTAKE, REAL]);
      expect((await tasksNow()).map((task) => [task.status, task.amountCents])).toEqual([["OPEN", 18_000], ["OPEN", 18_000]]);
      expect((await receiptsNow()).map((receipt) => receipt.amountCents)).toEqual([12_000, 0, 18_000]);
      await markPaid(mistakeId);
      await expectBooks({ netCents: 0, receivedCents: 48_000, refundedCents: 18_000, owedCents: 18_000 });
    });

    it("MUTATION OLDER SERVER, REPLACED: a task put back beside the one that replaced it is closed again, not paid", async () => {
      const mistakeId = await mistakeRaised("MEMBER");
      await close(mistakeId, "never-arrived");
      await deliverPayments([FIRST, REAL]);
      await putBackWithRoomAssumed(mistakeId);
      await expect(markPaid(mistakeId)).rejects.toMatchObject({ status: 409 });
      expect(await taskNow(mistakeId)).toMatchObject({ status: "DISMISSED", dismissalOutcome: "RAISED_IN_ERROR", neverArrivedReceiptCents: 18_000 });
      expect((await receiptsNow()).map((receipt) => receipt.amountCents)).toEqual([12_000, 0, 18_000]);
      await expectBooks({ netCents: 0, receivedCents: 30_000, refundedCents: 0, owedCents: 18_000 });
    });

    it("MUTATION OLDER SERVER, REPLACED BY ITS OWN TASK: closed again by no officer, so no server can put it back beside that task", async () => {
      const mistakeId = await mistakeRaised("MEMBER");
      await close(mistakeId, "never-arrived");
      await raisedByOlderServer(mistakeId, { ...REAL, cents: 19_000 }, 1_000);
      await putBackByOlderServer(mistakeId, at(23, 30));
      reread.mockClear();
      await expect(markPaid(mistakeId)).rejects.toMatchObject({ status: 409 });
      expect(await prisma.manualRefundTask.findUniqueOrThrow({ where: { id: mistakeId } })).toMatchObject({ status: "DISMISSED", completedAt: new Date("2026-07-01T00:00:00.000Z"), completedByMemberId: null, neverArrivedReceiptCents: 18_000 });
      expect(reread).toHaveBeenCalledTimes(1);
      // The app's own close stores its reading as an officer's does.
      expect((await rereadsNow()).map((event) => event.status)).toEqual(["PROCESSED", "PROCESSED"]);
      await expect(putBack(mistakeId)).rejects.toThrow(REOPEN_NEVER_ARRIVED_NO_OFFICER_MESSAGE);
      await expectBooks({ netCents: 18_000, receivedCents: 31_000, refundedCents: 0, owedCents: 1_000 });
      // The app closed it again after that task was raised, and the 180 dollars that task left out are still owed.
      await deliverPayments([FIRST, { ...REAL, cents: 19_000 }]);
      expect(await newestTask()).toMatchObject({ status: "OPEN", amountCents: 18_000 });
      await expectBooks({ netCents: 0, receivedCents: 31_000, refundedCents: 0, owedCents: 19_000 });
    });

    it.each([
      ["in full", [FIRST, REAL], null],
      ["in part", null, HAND_BACK_NEVER_ARRIVED_NOT_READ],
    ] as const)("MUTATION OLDER SERVER, REPLACED, READ %s: the door that closes it again tells the officer to sync only when Xero's cash was not read in full", async (_how, listed, note) => {
      const mistakeId = await mistakeRaised("MEMBER");
      await close(mistakeId, "never-arrived");
      await raisedByOlderServer(mistakeId, { ...REAL, cents: 19_000 }, 1_000);
      await putBackByOlderServer(mistakeId, at(23, 30));
      rereadFinds(() => (listed ? deliverPayments(listed) : deliverCash({ cents: 31_000, besideUnreadable: true })));
      const refusal = await markPaid(mistakeId).then(() => "", (error: Error) => error.message);
      expect(refusal).not.toBe("");
      expect(refusal.includes(HAND_BACK_NEVER_ARRIVED_NOT_READ)).toBe(note !== null);
    });

    it.each(OWNERS)("MUTATION OLDER SERVER, SHORT TASK, %s: the 180 dollars it counted as dealt with are owed at the next reading, once", async (owner) => {
      const owedForTheFirst = owner === "ORGANISATION" ? 12_000 : 0;
      const real = { ...REAL, cents: 19_000 };
      const mistakeId = await mistakeRaised(owner);
      await close(mistakeId, "never-arrived");
      await raisedByOlderServer(mistakeId, real, 1_000);
      expect((await receiptsNow()).map((receipt) => receipt.amountCents)).toEqual([12_000, 0, 19_000]);
      await expectBooks({ netCents: 18_000, receivedCents: 31_000, refundedCents: 0, owedCents: owedForTheFirst + 1_000 });

      await deliverPayments([FIRST, real]);
      expect(await newestTask()).toMatchObject({ status: "OPEN", amountCents: 18_000, occurrenceKey: `later-cash-hand-back:${PAYMENT_ID}:31000:after:${mistakeId}`, lateCashReceiptId: null });
      expect((await receiptsNow()).map((receipt) => receipt.amountCents)).toEqual([12_000, 0, 19_000]);
      const raised = await tasksNow();
      await deliverPayments([FIRST, real]);
      expect(await tasksNow()).toEqual(raised);
      // More money after that owes only itself.
      await deliverPayments([FIRST, real, { id: `${PREFIX}-more`, cents: 2_000 }]);
      expect(await newestTask()).toMatchObject({ status: "OPEN", amountCents: 2_000 });
      await expectBooks({ netCents: 0, receivedCents: 33_000, refundedCents: 0, owedCents: owedForTheFirst + 21_000 });
    });

    it("OLDER SERVER, MISTAKE STILL LISTED: its receipt holds the mistake too, and nothing more is owed for it", async () => {
      const mistakeId = await mistakeRaised("MEMBER");
      await close(mistakeId, "never-arrived");
      await raisedByOlderServer(mistakeId, { ...REAL, cents: 19_000 }, 19_000, 37_000);
      await deliverPayments([FIRST, MISTAKE, { ...REAL, cents: 19_000 }]);
      expect(await tasksNow()).toHaveLength(2);
      // A stated limit: that receipt keeps the mistake, so Net Collected reads high by it.
      await expectBooks({ netCents: 18_000, receivedCents: 49_000, refundedCents: 0, owedCents: 19_000 });
      // Out of Xero at last: still nothing more, because the task holds all of the real transfer.
      await deliverPayments([FIRST, { ...REAL, cents: 19_000 }]);
      expect(await tasksNow()).toHaveLength(2);
    });

    it("MUTATION OLDER SERVER, MORE AFTER THE PUT-BACK: tasks sized with the one put back counted stand beside it, and all are paid", async () => {
      const mistakeId = await mistakeRaised("MEMBER");
      await closedTheEveningBefore(mistakeId);
      await putBackWithRoomAssumed(mistakeId, at(23));
      const [real, small, realSmall] = [{ ...REAL, cents: 20_000 }, { id: `${PREFIX}-small-mistake`, cents: 5_000 }, { id: `${PREFIX}-small-real`, cents: 5_000 }];
      await deliverPayments([FIRST, real]);
      const secondId = (await newestTask()).id;
      expect(await taskNow(secondId)).toMatchObject({ amountCents: 2_000 });
      await deliverPayments([FIRST, real, small]);
      await close((await newestTask()).id, "never-arrived");
      await deliverPayments([FIRST, real, realSmall]);
      expect(await newestTask()).toMatchObject({ status: "OPEN", amountCents: 5_000 });
      await markPaid(mistakeId);
      await markPaid(secondId);
      await deliverPayments([FIRST, real, realSmall]);
      expect(await tasksNow()).toHaveLength(4);
      await expectBooks({ netCents: 0, receivedCents: 37_000, refundedCents: 20_000, owedCents: 5_000 });
    });

    it("MUTATION OLDER SERVER, CLOSED AGAIN AS RAISED IN ERROR: credited by hand, so a transfer of the same size raises no task, and the officers are told once", async () => {
      const mistakeId = await mistakeRaised("MEMBER");
      await close(mistakeId, "never-arrived");
      await putBackWithRoomAssumed(mistakeId);
      await creditedByHand(18_000);
      await closedAsRaisedInErrorByOlderServer(mistakeId);
      expect(await taskNow(mistakeId)).toMatchObject({ status: "DISMISSED", dismissalOutcome: "RAISED_IN_ERROR", neverArrivedReceiptCents: 18_000 });
      const settled = await tasksNow();
      await deliverPayments([FIRST, MISTAKE]);
      expect(noticesSent()).toEqual([]);

      await deliverPayments([FIRST, REAL]);
      await deliverPayments([FIRST, REAL]);
      expect(await tasksNow()).toEqual(settled);
      expect(await creditsNow()).toEqual([12_000, 18_000]);
      expect(noticesSent()).toMatchObject([{ invoiceCashCents: 30_000, newMoneyCents: 18_000, closedTask: { count: 1, cents: 18_000, raisedCents: 0 } }]);
    });

    it("MUTATION OLDER SERVER, NEWEST CLOSE: a task closed as raised in error, put back and then closed as never arrived is read by its last close", async () => {
      const mistakeId = await mistakeRaised("MEMBER");
      await close(mistakeId, "raised-in-error");
      await putBack(mistakeId);
      await close(mistakeId, "never-arrived");
      await dateEntries(mistakeId, { dismissReason: "raised-in-error" }, at(23));
      await dateEntries(mistakeId, "reopen", at(23, 30));
      await deliverPayments([FIRST, REAL]);
      expect(await newestTask()).toMatchObject({ status: "OPEN", amountCents: 18_000, occurrenceKey: `later-cash-hand-back:${PAYMENT_ID}:30000:after:${mistakeId}` });
      expect(noticesSent()).toEqual([]);
    });

    it("MUTATION OLDER SERVER, CLOSED AGAIN, THEN MORE: only the new money is owed and recorded, and a put-back gives the receipt its 180 dollars again", async () => {
      const mistakeId = await mistakeRaised("MEMBER");
      await close(mistakeId, "never-arrived");
      await putBackWithRoomAssumed(mistakeId);
      await closedAsRaisedInErrorByOlderServer(mistakeId);
      const more = { id: `${PREFIX}-more`, cents: 5_000 };
      await deliverPayments([FIRST, MISTAKE, more]);
      await deliverPayments([FIRST, MISTAKE, more]);
      expect((await tasksNow()).map((task) => [task.status, task.amountCents])).toEqual([["DISMISSED", 18_000], ["OPEN", 5_000]]);
      // A stated limit: that receipt stays at 0 until the task is put back, so Net Collected reads low by it.
      expect((await receiptsNow()).map((receipt) => receipt.amountCents)).toEqual([12_000, 0, 5_000]);
      await putBack(mistakeId);
      expect((await receiptsNow()).map((receipt) => receipt.amountCents)).toEqual([12_000, 18_000, 5_000]);
      await expectBooks({ netCents: 0, receivedCents: 35_000, refundedCents: 0, owedCents: 23_000 });
    });

    it.each(["raised in error", "kept by the club"] as const)("MUTATION OLDER SERVER, CLOSED AGAIN AS %s BESIDE ITS OWN TASK: that server's receipt holds the 180 dollars already, so 100 more is owed", async (how) => {
      const [real, more] = [{ ...REAL, cents: 19_000 }, { id: `${PREFIX}-more`, cents: 10_000 }];
      const mistakeId = await mistakeRaised("MEMBER");
      await close(mistakeId, "never-arrived");
      await raisedByOlderServer(mistakeId, real, 1_000);
      await putBackByOlderServer(mistakeId, at(23, 30));
      await (how === "raised in error" ? closedAsRaisedInErrorByOlderServer(mistakeId) : keptByOlderServer(mistakeId));
      await deliverPayments([FIRST, real]);
      expect(await tasksNow()).toHaveLength(2);
      await deliverPayments([FIRST, real, more]);
      await deliverPayments([FIRST, real, more]);
      expect((await tasksNow()).map((task) => [task.status, task.amountCents])).toEqual([["DISMISSED", 18_000], ["OPEN", 1_000], ["OPEN", 10_000]]);
      // Putting it back would record the 180 dollars twice. The books hold every transfer in Xero as they are.
      await expect(putBack(mistakeId)).rejects.toThrow(REOPEN_NEWER_LATE_CASH_TASK_MESSAGE);
      expect((await receiptsNow()).map((receipt) => receipt.amountCents)).toEqual([12_000, 0, 19_000, 10_000]);
      await expectBooks({ netCents: 18_000, receivedCents: 41_000, refundedCents: 0, owedCents: 11_000 });
    });

    it.each(["raised in error", "kept by the club"] as const)("MUTATION OLDER SERVER, CLOSED AGAIN AS %s BESIDE THE TASK THAT REPLACED IT: 50 more is owed, though that one is dismissed too", async (how) => {
      const more = { id: `${PREFIX}-more`, cents: 5_000 };
      const mistakeId = await mistakeRaised("MEMBER");
      await close(mistakeId, "never-arrived");
      await deliverPayments([FIRST, REAL]);
      const replacementId = (await newestTask()).id;
      await putBackWithRoomAssumed(mistakeId);
      await (how === "raised in error" ? closedAsRaisedInErrorByOlderServer(mistakeId) : keptByOlderServer(mistakeId));
      await close(replacementId, "raised-in-error");
      await deliverPayments([FIRST, REAL]);
      expect(await tasksNow()).toHaveLength(2);
      await deliverPayments([FIRST, REAL, more]);
      await deliverPayments([FIRST, REAL, more]);
      expect((await tasksNow()).map((task) => [task.status, task.amountCents])).toEqual([["DISMISSED", 18_000], ["DISMISSED", 18_000], ["OPEN", 5_000]]);
      expect((await receiptsNow()).map((receipt) => receipt.amountCents)).toEqual([12_000, 0, 18_000, 5_000]);
      await expectBooks({ netCents: 18_000, receivedCents: 35_000, refundedCents: 0, owedCents: 5_000 });
    });

    it("MUTATION OLDER SERVER, ITS OWN TASK AFTER THE PUT-BACK: the 180 dollars are owed by one task, and none of it twice", async () => {
      const real = { ...REAL, cents: 19_000 };
      const mistakeId = await mistakeRaised("MEMBER");
      await close(mistakeId, "never-arrived");
      await putBackWithRoomAssumed(mistakeId, at(22, 30));
      await raisedByOlderServer(mistakeId, real, 1_000);
      await deliverPayments([FIRST, real]);
      expect((await tasksNow()).map((task) => [task.status, task.amountCents])).toEqual([["OPEN", 18_000], ["OPEN", 1_000]]);
      await expectBooks({ netCents: 0, receivedCents: 31_000, refundedCents: 0, owedCents: 19_000 });
      // Its receipt can't be given its cents again, so the app closes it, and the next reading owes them on a new task.
      await expect(markPaid(mistakeId)).rejects.toMatchObject({ status: 409 });
      await deliverPayments([FIRST, real]);
      await deliverPayments([FIRST, real]);
      expect((await tasksNow()).map((task) => [task.status, task.amountCents])).toEqual([["DISMISSED", 18_000], ["OPEN", 1_000], ["OPEN", 18_000]]);
      await expectBooks({ netCents: 0, receivedCents: 31_000, refundedCents: 0, owedCents: 19_000 });
    });

    it("OLDER SERVER, CLOSED AGAIN AS KEPT BY THE CLUB: the receipt stays at 0 beside the money kept, and a put-back here restores it and owes the money again", async () => {
      const mistakeId = await mistakeRaised("MEMBER");
      await close(mistakeId, "never-arrived");
      await putBackWithRoomAssumed(mistakeId);
      await keptByOlderServer(mistakeId);
      expect(await taskNow(mistakeId)).toMatchObject({ status: "DISMISSED", dismissalOutcome: "CLUB_KEEPS", neverArrivedReceiptCents: 18_000 });
      // A stated limit: the club is recorded as keeping 180 dollars that no receipt holds, so Net Collected reads low by them.
      expect((await receiptsNow()).map((receipt) => receipt.amountCents)).toEqual([12_000, 0]);
      await expectBooks({ netCents: 0, receivedCents: 12_000, refundedCents: 0, owedCents: 0 });
      await deliverPayments([FIRST, MISTAKE]);
      expect(await tasksNow()).toHaveLength(1);
      await putBack(mistakeId);
      expect(await taskNow(mistakeId)).toMatchObject({ status: "OPEN", dismissalOutcome: null, neverArrivedReceiptCents: null });
      expect((await receiptsNow()).map((receipt) => receipt.amountCents)).toEqual([12_000, 18_000]);
      await expectBooks({ netCents: 0, receivedCents: 30_000, refundedCents: 0, owedCents: 18_000 });
    });

    it("MUTATION OLDER SERVER, MARKED PAID BESIDE ITS REPLACEMENT: the newer task is not paid as well, and closes as raised in error", async () => {
      const [mistake, real] = [{ ...MISTAKE, cents: 5_000 }, { ...REAL, cents: 5_000 }];
      await cancelledUnpaid("MEMBER");
      await deliverPayments([FIRST]);
      await deliverPayments([FIRST, mistake]);
      const mistakeId = (await newestTask()).id;
      await close(mistakeId, "never-arrived");
      await deliverPayments([FIRST, real]);
      const replacementId = (await newestTask()).id;
      await putBackWithRoomAssumed(mistakeId);
      await markedPaidByOlderServer(mistakeId, 5_000);
      expect(await taskNow(mistakeId)).toMatchObject({ status: "COMPLETED", neverArrivedReceiptCents: 5_000 });
      const paidOnce = await paymentFigures();

      await expect(markPaid(replacementId)).rejects.toThrow(MARK_PAID_OLDER_LATE_CASH_TASK_PAID_MESSAGE);
      expect(await taskNow(replacementId)).toMatchObject({ status: "OPEN", amountCents: 5_000 });
      expect(await paymentFigures()).toEqual(paidOnce);
      await close(replacementId, "raised-in-error");
      await deliverPayments([FIRST, real]);
      expect(await tasksNow()).toHaveLength(2);
      await expectBooks({ netCents: 0, receivedCents: 17_000, refundedCents: 5_000, owedCents: 0 });
    });

    it("MUTATION OLDER SERVER, MARKED PAID BESIDE ITS OWN TASK: that one was sized with the 180 dollars counted, so it is paid too, and so is one raised since", async () => {
      const [real, more] = [{ ...REAL, cents: 19_000 }, { id: `${PREFIX}-more`, cents: 10_000 }];
      const mistakeId = await mistakeRaised("MEMBER");
      await close(mistakeId, "never-arrived");
      await raisedByOlderServer(mistakeId, real, 1_000);
      const shortId = (await newestTask()).id;
      await putBackByOlderServer(mistakeId, at(23, 30));
      await markedPaidByOlderServer(mistakeId);
      await markPaid(shortId);
      await deliverPayments([FIRST, real, more]);
      expect(await newestTask()).toMatchObject({ status: "OPEN", amountCents: 10_000 });
      await markPaid((await newestTask()).id);
      expect((await tasksNow()).map((task) => task.status)).toEqual(["COMPLETED", "COMPLETED", "COMPLETED"]);
      await expectBooks({ netCents: 0, receivedCents: 41_000, refundedCents: 29_000, owedCents: 0 });
    });

    it("CONTROL OLDER SERVER, MARKED PAID, BOTH LISTED: a newer task sized with the mistake taken off is still paid", async () => {
      const [mistake, real] = [{ ...MISTAKE, cents: 5_000 }, { ...REAL, cents: 5_000 }];
      await cancelledUnpaid("MEMBER");
      await deliverPayments([FIRST]);
      await deliverPayments([FIRST, mistake]);
      const mistakeId = (await newestTask()).id;
      await close(mistakeId, "never-arrived");
      await deliverPayments([FIRST, mistake, real]);
      const besideId = (await newestTask()).id;
      await putBackWithRoomAssumed(mistakeId);
      await markedPaidByOlderServer(mistakeId, 5_000);
      await markPaid(besideId);
      expect((await tasksNow()).map((task) => task.status)).toEqual(["COMPLETED", "COMPLETED"]);
      // A stated limit: the older server left the first task's receipt at 0, so the records hold 50 dollars less than Xero.
      expect((await receiptsNow()).map((receipt) => receipt.amountCents)).toEqual([12_000, 0, 5_000]);
    });

    it("CONTROL OLDER SERVER, MARKED PAID, AN EARLIER TASK: a transfer's task raised before the mistake's is still paid", async () => {
      const [second, mistake] = [{ id: `${PREFIX}-second`, cents: 5_000 }, { ...MISTAKE, cents: 5_000 }];
      await cancelledUnpaid("MEMBER");
      await deliverPayments([FIRST]);
      await deliverPayments([FIRST, second]);
      const earlierId = (await newestTask()).id;
      await prisma.manualRefundTask.update({ where: { id: earlierId }, data: { createdAt: new Date("2026-06-30T22:00:00.000Z") } });
      await deliverPayments([FIRST, second, mistake]);
      const mistakeId = (await newestTask()).id;
      await close(mistakeId, "never-arrived");
      await putBackWithRoomAssumed(mistakeId);
      await markedPaidByOlderServer(mistakeId, 5_000);
      await markPaid(earlierId);
      expect((await tasksNow()).map((task) => task.status)).toEqual(["COMPLETED", "COMPLETED"]);
    });

    /** A transfer before the mistake, whose refund the officer gave by hand: its 200 dollars are free on the payment. */
    const RETURNED: ListedPayment = { id: `${PREFIX}-returned`, cents: 20_000 };
    const HUNDRED: ListedPayment = { id: `${PREFIX}-hundred`, cents: 10_000 };
    const creditedByHandAndClosed = async (taskId: string, cents: number) => { await creditedByHand(cents); await close(taskId, "raised-in-error"); };

    /** 120 dollars is credited and `RETURNED` given back by hand, `before` stands, then a mistaken 180 is closed as never arrived. */
    async function mistakeBesideReturned(before: ListedPayment[] = []): Promise<string> {
      await cancelledUnpaid("MEMBER");
      await deliverPayments([FIRST]);
      await deliverPayments([FIRST, RETURNED]);
      await creditedByHandAndClosed((await newestTask()).id, RETURNED.cents);
      for (const [index] of before.entries()) await deliverPayments([FIRST, RETURNED, ...before.slice(0, index + 1)]);
      await prisma.manualRefundTask.updateMany({ where: { bookingId: BOOKING_ID }, data: { createdAt: at(21) } });
      await deliverPayments([FIRST, RETURNED, ...before, MISTAKE]);
      const mistakeId = (await newestTask()).id;
      expect(await taskNow(mistakeId)).toMatchObject({ status: "OPEN", amountCents: 18_000 });
      await closedTheEveningBefore(mistakeId);
      return mistakeId;
    }

    /** While the mistake's task stands closed so, `between`, a real transfer, is owed on a task of this release. Then the older server puts the mistake's back. */
    async function putBackBesideNewer(between: ListedPayment, meanwhile?: (newerId: string) => Promise<void>): Promise<{ mistakeId: string; newerId: string }> {
      const mistakeId = await mistakeBesideReturned();
      await deliverPayments([FIRST, RETURNED, between]);
      const newerId = (await newestTask()).id;
      expect(await taskNow(newerId)).toMatchObject({ status: "OPEN", amountCents: between.cents });
      await prisma.manualRefundTask.update({ where: { id: newerId }, data: { createdAt: at(23) } });
      await meanwhile?.(newerId);
      await putBackByOlderServer(mistakeId, at(23, 30));
      return { mistakeId, newerId };
    }

    /** What the older server then did with the task it put back, by the name of the test. */
    const SETTLED_BY_OLDER_SERVER = {
      "marked paid": (taskId: string) => markedPaidByOlderServer(taskId),
      "credited by hand and raised in error": async (taskId: string) => { await creditedByHand(18_000); await closedAsRaisedInErrorByOlderServer(taskId); },
      "kept by the club": (taskId: string) => keptByOlderServer(taskId),
    } as const;
    const HOW = Object.keys(SETTLED_BY_OLDER_SERVER) as (keyof typeof SETTLED_BY_OLDER_SERVER)[];

    it("OLDER SERVER, NO CASH FREE: with the 120 credited and the 100 owed, that server refuses to put the mistake's task back", async () => {
      const mistakeId = await mistakeRaised("MEMBER");
      await closedTheEveningBefore(mistakeId);
      await deliverPayments([FIRST, HUNDRED]);
      await expect(putBackByOlderServer(mistakeId)).rejects.toThrow("no cash free");
      expect(await taskNow(mistakeId)).toMatchObject({ status: "DISMISSED" });
    });

    it.each(HOW)("MUTATION OLDER SERVER, %s, THEN THE REAL TRANSFER: with a 100 dollar task raised while it was closed, neither that task nor the one raised since is paid by the app", async (how) => {
      const { mistakeId, newerId } = await putBackBesideNewer(HUNDRED);
      expect(await taskNow(mistakeId)).toMatchObject({ status: "OPEN", amountCents: 18_000 });
      await SETTLED_BY_OLDER_SERVER[how](mistakeId);
      const settled = await paymentFigures();
      // The real 180 came to the older server, which counts it as dealt with and raises nothing.
      await deliverPayments([FIRST, RETURNED, HUNDRED, REAL]);
      const sinceId = (await newestTask()).id;
      expect(await taskNow(sinceId)).toMatchObject({ status: "OPEN", amountCents: 18_000 });
      for (const taskId of [sinceId, newerId]) {
        await expect(markPaid(taskId)).rejects.toThrow(MARK_PAID_OLDER_LATE_CASH_TASK_UNSURE_MESSAGE);
        expect(await taskNow(taskId)).toMatchObject({ status: "OPEN" });
      }
      expect((await paymentFigures()).refundedAmountCents).toBe(settled.refundedAmountCents);
      // The treasurer settles what is owed by hand and closes both: the next reading owes nothing for them, and more money only itself.
      await close(sinceId, "raised-in-error");
      await close(newerId, "raised-in-error");
      const count = (await tasksNow()).length;
      await deliverPayments([FIRST, RETURNED, HUNDRED, REAL]);
      expect(await tasksNow()).toHaveLength(count);
      await deliverPayments([FIRST, RETURNED, HUNDRED, REAL, { id: `${PREFIX}-more`, cents: 5_000 }]);
      expect(await newestTask()).toMatchObject({ status: "OPEN", amountCents: 5_000 });
    });

    it("MUTATION OLDER SERVER, PUT BACK FOR LESS: with only the 100 free, the older server pays 100 of the mistake's 180, and the 180 raised since is not paid by the app", async () => {
      const mistakeId = await mistakeRaised("MEMBER");
      await closedTheEveningBefore(mistakeId);
      await deliverPayments([FIRST, HUNDRED]);
      const newerId = (await newestTask()).id;
      await prisma.manualRefundTask.update({ where: { id: newerId }, data: { createdAt: at(23) } });
      await creditedByHandAndClosed(newerId, HUNDRED.cents);
      await putBackByOlderServer(mistakeId, at(23, 30));
      expect(await taskNow(mistakeId)).toMatchObject({ status: "OPEN", amountCents: 10_000, raisedAmountCents: 10_000, neverArrivedReceiptCents: 18_000 });
      await markedPaidByOlderServer(mistakeId);
      await deliverPayments([FIRST, HUNDRED, REAL]);
      const sinceId = (await newestTask()).id;
      expect(await taskNow(sinceId)).toMatchObject({ status: "OPEN", amountCents: 18_000 });
      await expect(markPaid(sinceId)).rejects.toThrow(MARK_PAID_OLDER_LATE_CASH_TASK_UNSURE_MESSAGE);
    });

    it.each(HOW)("CONTROL OLDER SERVER, %s, with the 100 dollar task raised before the mistake's: the real transfer raises no second task, and one for more money is paid", async (how) => {
      const mistakeId = await mistakeBesideReturned([HUNDRED]);
      await putBackByOlderServer(mistakeId, at(23, 30));
      await SETTLED_BY_OLDER_SERVER[how](mistakeId);
      const count = (await tasksNow()).length;
      await deliverPayments([FIRST, RETURNED, HUNDRED, REAL]);
      expect(await tasksNow()).toHaveLength(count);
      await deliverPayments([FIRST, RETURNED, HUNDRED, REAL, { id: `${PREFIX}-more`, cents: 5_000 }]);
      const more = await newestTask();
      expect(more).toMatchObject({ status: "OPEN", amountCents: 5_000 });
      await markPaid(more.id);
      expect(await taskNow(more.id)).toMatchObject({ status: "COMPLETED" });
    });

    it("MUTATION OLDER SERVER, MARKED PAID BESIDE A LARGER TASK: 180 and 100 dollars arrived in one reading, so the 280 is not closed as raised in error but sent to the treasurer", async () => {
      const { mistakeId, newerId } = await putBackBesideNewer({ ...REAL, cents: 28_000 });
      await markedPaidByOlderServer(mistakeId);
      await expect(markPaid(newerId)).rejects.toThrow(MARK_PAID_OLDER_LATE_CASH_TASK_UNSURE_MESSAGE);
      expect(await taskNow(newerId)).toMatchObject({ status: "OPEN", amountCents: 28_000 });
    });

    /** A 50 dollar mistake raised and closed as never arrived after the 100 dollar task, so later keys name it and not the 180. */
    const fiftyNeverArrived = async (newerId: string) => {
      await deliverPayments([FIRST, RETURNED, HUNDRED, { id: `${PREFIX}-fifty`, cents: 5_000 }]);
      const fiftyId = (await newestTask()).id;
      expect(fiftyId).not.toBe(newerId);
      await close(fiftyId, "never-arrived");
      await prisma.manualRefundTask.update({ where: { id: fiftyId }, data: { createdAt: at(23, 5), completedAt: at(23, 10) } });
      await dateEntries(fiftyId, { dismissReason: "never-arrived" }, at(23, 10));
    };

    it.each<[string, ((newerId: string) => Promise<void>) | undefined]>([
      ["its key names the mistake", undefined],
      ["its key names another task closed since", fiftyNeverArrived],
    ])("MUTATION OLDER SERVER, THE NEWER TASK NEVER ARRIVED EITHER, %s: the one raised since still holds the money, so more money is owed in full", async (_name, meanwhile) => {
      const { mistakeId, newerId } = await putBackBesideNewer(HUNDRED, meanwhile);
      await SETTLED_BY_OLDER_SERVER["credited by hand and raised in error"](mistakeId);
      await deliverPayments([FIRST, RETURNED, HUNDRED, REAL]);
      const since = await newestTask();
      expect(since).toMatchObject({ amountCents: 18_000 });
      expect(since.occurrenceKey!.endsWith(`:after:${mistakeId}`)).toBe(meanwhile === undefined);
      await prisma.manualRefundTask.update({ where: { id: since.id }, data: { createdAt: at(23, 45) } });
      await close(newerId, "never-arrived");
      await deliverPayments([FIRST, RETURNED, REAL, { id: `${PREFIX}-more`, cents: 5_000 }]);
      expect(await newestTask()).toMatchObject({ status: "OPEN", amountCents: 5_000 });
      await expect(markPaid(since.id)).rejects.toMatchObject({ status: 409 });
    });

    it("MUTATION OLDER SERVER, AN IMPORTED BOOKING: neither task is given as account credit either", async () => {
      const { giveImportedRefundAsCredit } = await import("@/lib/booking-import/refund-credit");
      const { mistakeId, newerId } = await putBackBesideNewer(HUNDRED);
      await markedPaidByOlderServer(mistakeId);
      await deliverPayments([FIRST, RETURNED, HUNDRED, REAL]);
      const since = await newestTask();
      const { lodgeId } = await prisma.booking.findUniqueOrThrow({ where: { id: BOOKING_ID }, select: { lodgeId: true } });
      const totals = { bookingCount: 1, guestCount: 1, guestNightCount: 1, amountCents: 30_000 };
      const batch = await prisma.bookingImportBatch.create({ data: { lodgeId, batchKey: `${PREFIX}-batch`, digest: "x", ...totals, confirmedByMemberId: OFFICER_ID } });
      try {
        await prisma.bookingImportRow.create({ data: { batchId: batch.id, lodgeId, bookingRef: `${PREFIX}-ref`, firstLineNumber: 1, status: "IMPORTED", amountCents: 30_000, guestCount: 1, guestNightCount: 1, bookingId: BOOKING_ID } });
        const credits = await creditsNow();
        for (const [taskId, cents] of [[since.id, 18_000], [newerId, 10_000]] as const) {
          await expect(giveImportedRefundAsCredit({ taskId, actingMemberId: OFFICER_ID, expectedAmountCents: cents, note: null }, CLUB_FORMAT_TEST)).rejects.toThrow(MARK_PAID_OLDER_LATE_CASH_TASK_UNSURE_MESSAGE);
          expect(await taskNow(taskId)).toMatchObject({ status: "OPEN" });
        }
        expect(await creditsNow()).toEqual(credits);
      } finally {
        await prisma.bookingImportRow.deleteMany({ where: { batchId: batch.id } });
        await prisma.bookingImportBatch.delete({ where: { id: batch.id } });
      }
    });

    it("MUTATION OLDER SERVER: a reopen from the release before leaves the receipt at 0, and the next door puts it right first", async () => {
      const mistakeId = await mistakeRaised("MEMBER");
      await close(mistakeId, "never-arrived");
      await putBackWithRoomAssumed(mistakeId);
      expect((await receiptsNow()).map((receipt) => receipt.amountCents)).toEqual([12_000, 0]);
      await closeHandBackTask(18_000);
      expect(await taskNow(mistakeId)).toMatchObject({ status: "COMPLETED", neverArrivedReceiptCents: null });
      await expectBooks({ netCents: 0, receivedCents: 30_000, refundedCents: 18_000, owedCents: 0 });
    });
  });

  describe("two at once", () => {
    it("MUTATION TWO DELIVERIES: the real transfer reported twice at once raises one task and sends one email", async () => {
      await close(await mistakeRaised("MEMBER"), "never-arrived");
      await bothOverlapping(() => deliverPayments([FIRST, REAL]), () => deliverPayments([FIRST, REAL]));
      expect(await tasksNow()).toHaveLength(2);
      expect(alertedCents()).toEqual([12_000, 18_000, 18_000]);
      await expectBooks({ netCents: 0, receivedCents: 30_000, refundedCents: 0, owedCents: 18_000 });
    });

    it("MUTATION TWO DELIVERIES, RAISED IN ERROR: one notice and one email", async () => {
      await close(await mistakeRaised("MEMBER"), "raised-in-error");
      await bothOverlapping(() => deliverPayments([FIRST, REAL]), () => deliverPayments([FIRST, REAL]));
      expect(noticesSent()).toHaveLength(1);
      expect(await prisma.bookingEvent.count({ where: { bookingId: BOOKING_ID, snapshot: { path: ["kind"], equals: IB_LATE_CASH_UNPROVED_EVENT_KIND } } })).toBe(1);
    });

    it.each(["the close first", "the transfer first"] as const)("CLOSE AGAINST SETTLE, %s: they take turns, and the real transfer is owed once", async (order) => {
      const mistakeId = await mistakeRaised("MEMBER");
      rereadFinds(() => deliverPayments([FIRST, REAL]));
      const runs = [() => close(mistakeId, "never-arrived"), () => deliverPayments([FIRST, REAL])] as const;
      await (order === "the close first" ? bothOverlapping(runs[0], runs[1]) : bothOverlapping(runs[1], runs[0]));
      // Delivered before the close, it was still counted as the open task's money: the reading after the close raises it.
      expect(await tasksNow()).toHaveLength(2);
      await deliverPayments([FIRST, REAL]);
      expect((await tasksNow()).map((task) => [task.status, task.raisedAmountCents])).toEqual([["DISMISSED", 18_000], ["OPEN", 18_000]]);
      await expectBooks({ netCents: 0, receivedCents: 30_000, refundedCents: 0, owedCents: 18_000 });
    });

    it("REOPEN AGAINST SETTLE, the reopen first: the transfer finds the task open again and owes nothing more", async () => {
      const mistakeId = await mistakeRaised("MEMBER");
      await close(mistakeId, "never-arrived");
      await bothOverlapping(() => putBack(mistakeId), () => deliverPayments([FIRST, REAL]));
      expect((await tasksNow()).map((task) => [task.status, task.raisedAmountCents])).toEqual([["OPEN", 18_000]]);
      await expectBooks({ netCents: 0, receivedCents: 30_000, refundedCents: 0, owedCents: 18_000 });
    });

    it("REOPEN AGAINST SETTLE, the transfer first: its task stands and the reopen is refused", async () => {
      const mistakeId = await mistakeRaised("MEMBER");
      await close(mistakeId, "never-arrived");
      const [settled, reopened] = await overlapping(() => deliverPayments([FIRST, REAL]), () => putBack(mistakeId));
      expect(settled.status).toBe("fulfilled");
      expect(reopened).toMatchObject({ status: "rejected", reason: { message: REOPEN_NEWER_LATE_CASH_TASK_MESSAGE } });
      await expectBooks({ netCents: 0, receivedCents: 30_000, refundedCents: 0, owedCents: 18_000 });
    });

    it.each(["the payment first", "the close first"] as const)("MARK PAID AGAINST CLOSE, %s: one task is paid or never arrived, not both", async (order) => {
      const mistakeId = await mistakeRaised("MEMBER");
      const runs = [() => markPaid(mistakeId), () => close(mistakeId, "never-arrived")] as const;
      const paidFirst = order === "the payment first";
      const ended = await (paidFirst ? overlapping(runs[0], runs[1]) : overlapping(runs[1], runs[0]));
      expect(ended.map((run) => run.status)).toEqual(["fulfilled", "rejected"]);
      expect(await taskNow(mistakeId)).toMatchObject(paidFirst ? { status: "COMPLETED", neverArrivedReceiptCents: null } : { status: "DISMISSED", neverArrivedReceiptCents: 18_000 });
      await expectBooks(paidFirst ? { netCents: 0, receivedCents: 30_000, refundedCents: 18_000, owedCents: 0 } : { netCents: 0, receivedCents: 12_000, refundedCents: 0, owedCents: 0 });
    });

    it("MARK PAID ON THE FIRST AGAINST THE MISTAKE'S CLOSE: both go through, each on its own receipt", async () => {
      await mistakeRaised("ORGANISATION");
      const [first, mistake] = await tasksNow();
      await bothOverlapping(() => markPaid(first.id), () => close(mistake.id, "never-arrived"));
      await expectBooks({ netCents: 0, receivedCents: 12_000, refundedCents: 12_000, owedCents: 0 });
    });

    it("two officers closing at once: one closes it, and its receipt is taken out once", async () => {
      const mistakeId = await mistakeRaised("MEMBER");
      const ended = await overlapping(() => close(mistakeId, "never-arrived"), () => close(mistakeId, "raised-in-error"));
      expect(ended.map((run) => run.status)).toEqual(["fulfilled", "rejected"]);
      expect(await taskNow(mistakeId)).toMatchObject({ status: "DISMISSED", neverArrivedReceiptCents: 18_000 });
      await expectBooks({ netCents: 0, receivedCents: 12_000, refundedCents: 0, owedCents: 0 });
    });
  });

  /**
   * A task put back for less because an approved refund request took the rest of its cash. The first receipt is kept at the
   * stored figure, so the receipts cannot say what was dealt with: only what the put-back recorded can (ALP-1218).
   */
  describe("put back for less beside a first receipt kept at the stored figure", () => {
    const A: ListedPayment = { id: `${PREFIX}-a`, cents: 30_000 };
    const B: ListedPayment = { id: `${PREFIX}-b`, cents: 6_000 };
    const NEXT: ListedPayment = { id: `${PREFIX}-next`, cents: 1_000 };
    const IN_ERROR = "raised-in-error";
    const KEEPS = "club-keeps";

    beforeEach(() => prisma.member.update({ where: { id: OFFICER_ID }, data: { canLogin: true, role: "ADMIN", accessRoles: { deleteMany: {}, create: { role: "ADMIN" } } } }));
    afterEach(async () => {
      raceSession.current = null;
      await prisma.refundRequest.deleteMany({ where: { bookingId: BOOKING_ID } });
      await prisma.memberAccessRole.deleteMany({ where: { memberId: OFFICER_ID } });
      await prisma.member.update({ where: { id: OFFICER_ID }, data: { canLogin: false, role: "USER" } });
    });

    /** A refund request approved through the REAL route. Answers its hand-back task. */
    async function approve(cents: number, name = "request"): Promise<string> {
      const requestId = `${PREFIX}-${name}`;
      await prisma.refundRequest.create({ data: { id: requestId, bookingId: BOOKING_ID, memberId: MEMBER_ID, reason: "race-1136 request", requestedAmountCents: cents } });
      const { PUT } = await import("@/app/api/admin/refund-requests/[id]/route");
      raceSession.current = { user: { id: OFFICER_ID, role: "ADMIN" } };
      const body = JSON.stringify({ status: "APPROVED", approvedAmountCents: cents, notifyMember: false });
      const answer = await PUT(new NextRequest(`http://localhost/api/admin/refund-requests/${requestId}`, { method: "PUT", headers: { "content-type": "application/json" }, body }), { params: Promise.resolve({ id: requestId }) });
      raceSession.current = null;
      expect(await answer.json()).toMatchObject({ status: "APPROVED" });
      return (await prisma.manualRefundTask.findUniqueOrThrow({ where: { occurrenceKey: refundRequestHandBackOccurrenceKey(requestId) } })).id;
    }

    /** The first $300 credited, then $60 more whose task is closed as raised in error. Answers that task. */
    async function closedSecondTransfer(first: "stored" | "listed" = "stored"): Promise<string> {
      await cancelledUnpaid("MEMBER");
      if (first === "stored") await deliverCash({ cents: 30_000, besideUnreadable: true });
      else await deliverPayments([A]);
      await deliverPayments([A, B]);
      const task = await newestTask();
      expect(task).toMatchObject({ status: "OPEN", amountCents: 6_000 });
      await close(task.id, IN_ERROR);
      return task.id;
    }

    /** The same with a $40 request approved since, so the task goes back for $20. */
    async function loweredByRequest(first?: "stored" | "listed"): Promise<{ taskId: string; requestId: string }> {
      const taskId = await closedSecondTransfer(first);
      const requestId = await approve(4_000);
      await putBack(taskId);
      expect(await taskNow(taskId)).toMatchObject({ status: "OPEN", amountCents: 2_000 });
      return { taskId, requestId };
    }

    /** Closed again an hour after the request was approved: on the frozen clock the two would share one instant. */
    async function closeAgain(taskId: string, reason: typeof IN_ERROR | typeof KEEPS | "never-arrived", hour = 25): Promise<void> {
      await close(taskId, reason);
      await prisma.manualRefundTask.update({ where: { id: taskId }, data: { completedAt: at(hour) } });
    }

    const approvedAt = async (requestId: string, hour: number) => void (await prisma.manualRefundTask.update({ where: { id: requestId }, data: { createdAt: at(hour) } }));

    /** A closed request put back on the queue whole, at this hour. */
    async function requestBack(requestId: string, amountCents: number, hour: number): Promise<void> {
      await putBack(requestId);
      expect(await taskNow(requestId)).toMatchObject({ status: "OPEN", amountCents });
      await dateEntries(requestId, "reopen", at(hour));
    }

    const openCents = async () => (await tasksNow()).filter((task) => task.status === "OPEN").reduce((sum, task) => sum + (task.amountCents ?? 0), 0);

    /** What a reading of these payments newly owes. The same reading again owes nothing more. */
    async function newlyOwed(payments: readonly ListedPayment[], correctionCents = 0): Promise<number> {
      const options = correctionCents > 0 ? { listedNotes: [{ id: CORRECTION.noteId, cents: correctionCents }] } : {};
      const before = await openCents();
      await deliverPayments(payments, options);
      const owed = (await openCents()) - before;
      await deliverPayments(payments, options);
      expect((await openCents()) - before).toBe(owed);
      return owed;
    }

    const recordedTook = async (taskIds: string[]) =>
      (await prisma.auditLog.findMany({ where: { entityId: { in: taskIds }, action: MANUAL_REFUND_TASK_REOPEN_ACTION } })).map((entry) => ({ taskId: entry.entityId, requestTook: (entry.metadata as { requestTook?: unknown }).requestTook }));

    it.each([IN_ERROR, KEEPS] as const)("MUTATION TOOK COUNTS, the request then closed as %s: a further 10 dollars is owed alone, not with the request's 40", async (reason) => {
      const { taskId, requestId } = await loweredByRequest();
      await close(requestId, reason);
      expect(await newlyOwed([A, B])).toBe(0);
      expect(await newlyOwed([A, B, NEXT])).toBe(1_000);
      expect(await newestTask()).toMatchObject({ status: "OPEN", amountCents: 1_000 });
      expect(await recordedTook([taskId])).toEqual([{ taskId, requestTook: [{ taskId, requestTaskId: requestId, cents: 4_000 }] }]);
    });

    it.each([IN_ERROR, KEEPS] as const)("the task closed again as %s, the request still open: a further 10 dollars is owed alone", async (reason) => {
      const { taskId } = await loweredByRequest();
      await closeAgain(taskId, reason);
      expect(await newlyOwed([A, B, NEXT])).toBe(1_000);
    });

    it.each(["open", "paid"] as const)("MUTATION INSIDE THE MAX, the request %s: its cents count once, and a further 10 dollars is owed in full", async (state) => {
      const { requestId } = await loweredByRequest();
      if (state === "paid") await markPaid(requestId);
      expect(await newlyOwed([A, B, NEXT])).toBe(1_000);
    });

    it("the request closed before the put-back: the task goes back whole, and a further 10 dollars is owed alone", async () => {
      const taskId = await closedSecondTransfer();
      await close(await approve(4_000), KEEPS);
      await putBack(taskId);
      expect(await taskNow(taskId)).toMatchObject({ amountCents: 6_000 });
      expect(await newlyOwed([A, B, NEXT])).toBe(1_000);
    });

    it("a first receipt sized from the listed cash: a further 10 dollars is owed alone, as before", async () => {
      const { requestId } = await loweredByRequest("listed");
      await close(requestId, KEEPS);
      expect(await newlyOwed([A, B, NEXT])).toBe(1_000);
    });

    it.each([
      { then: "another 180 dollars comes in its place", listed: [A, B, REAL], owed: 18_000 },
      { then: "nothing replaces it", listed: [A, B], owed: 0 },
    ])("beside a 180-dollar mistake closed as never arrived, the request then closed: $then", async ({ listed, owed }) => {
      const { requestId } = await loweredByRequest();
      await deliverPayments([A, B, MISTAKE]);
      const mistake = await newestTask();
      expect(mistake).toMatchObject({ status: "OPEN", amountCents: 18_000 });
      await close(mistake.id, "never-arrived");
      await close(requestId, KEEPS);
      expect(await newlyOwed(listed)).toBe(owed);
    });

    it("MUTATION NEVER ARRIVED TOOK NOTHING: the lowered task itself never arrived, so a real 60 dollars after it is owed whole", async () => {
      const { taskId, requestId } = await loweredByRequest();
      await close(requestId, KEEPS);
      await close(taskId, "never-arrived");
      expect(await newlyOwed([A, { id: `${PREFIX}-real-60`, cents: 6_000 }])).toBe(6_000);
    });

    const SECOND: ListedPayment = { id: `${PREFIX}-d`, cents: 6_000 };

    /** The first $300 credited, with this invoice correction written and not yet synced. */
    async function creditedBesideCorrection(correctionCents: number): Promise<void> {
      await bookInvoicedAndCutTo(30_000);
      if (correctionCents > 0) await fixture.queueModificationNote(CORRECTION, correctionCents, { noteWording: "invoice-correction" });
      await chargedOnTheJournal();
      await cancelledAtPolicy(100);
      await deliverCash({ cents: 30_000, besideUnreadable: true });
    }

    /** The task this reading raises. */
    async function raisedBy(payments: readonly ListedPayment[]): Promise<string> {
      const before = (await tasksNow()).map((task) => task.id);
      await deliverPayments(payments);
      const raised = (await tasksNow()).filter((task) => !before.includes(task.id));
      expect(raised).toHaveLength(1);
      return raised[0]!.id;
    }

    /** Two 60-dollar tasks closed, then these requests approved and the correction synced, then the first put back for less. */
    async function twoClosedOnePutBack(requests: readonly number[], correctionCents: number, putBackCents = 2_000) {
      await creditedBesideCorrection(correctionCents);
      const firstTask = await raisedBy([A, B]);
      const secondTask = await raisedBy([A, B, SECOND]);
      // Raised before the put-back, not at its moment: a task from then on would owe again what nobody was named for.
      await prisma.manualRefundTask.updateMany({ where: { id: { in: [firstTask, secondTask] } }, data: { createdAt: at(23) } });
      await close(firstTask, IN_ERROR);
      await close(secondTask, IN_ERROR);
      const requestIds: string[] = [];
      for (const [index, cents] of requests.entries()) requestIds.push(await approve(cents, `request-${index}`));
      if (correctionCents > 0) await fixture.syncNote(CORRECTION, correctionCents);
      await putBack(firstTask);
      expect(await taskNow(firstTask)).toMatchObject({ status: "OPEN", amountCents: putBackCents });
      return { firstTask, secondTask, requestIds };
    }

    /** The other task still closed as it was: a request pays that one first, so only what it has left can be the lowered task's. */
    it.each([
      { name: "a 60-dollar request and a 40-dollar correction", requests: [6_000], correctionCents: 4_000, state: "open", owed: 9_000 },
      { name: "a 60-dollar request and a 40-dollar correction", requests: [6_000], correctionCents: 4_000, state: "closed", owed: 9_000 },
      { name: "a 40-dollar request and a 60-dollar correction", requests: [4_000], correctionCents: 6_000, state: "open", owed: 9_000 },
      { name: "a 40-dollar request and a 60-dollar correction", requests: [4_000], correctionCents: 6_000, state: "closed", owed: 9_000 },
      { name: "two 40-dollar requests and a 20-dollar correction", requests: [4_000, 4_000], correctionCents: 2_000, state: "open", owed: 7_000 },
      { name: "two 40-dollar requests and a 20-dollar correction", requests: [4_000, 4_000], correctionCents: 2_000, state: "closed", owed: 7_000 },
      { name: "a 100-dollar request", requests: [10_000], correctionCents: 0, state: "open", owed: 5_000 },
      { name: "a 100-dollar request", requests: [10_000], correctionCents: 0, state: "closed", owed: 5_000 },
    ] as const)("MUTATION THE OTHER CLOSED TASK FIRST, only one of two put back: $name, $state; a further 50 dollars leaves $owed cents owed", async ({ requests, correctionCents, state, owed }) => {
      const { requestIds } = await twoClosedOnePutBack(requests, correctionCents);
      if (state === "closed") for (const requestId of requestIds) await close(requestId, IN_ERROR);
      expect(await newlyOwed([A, B, SECOND, { id: `${PREFIX}-e`, cents: 5_000 }], correctionCents)).toBe(owed);
    });

    describe.each([
      { name: "MUTATION ONE REQUEST, TWO TASKS: a 40-dollar request and a 60-dollar correction, so only 40 dollars was given", requests: [4_000], correctionCents: 6_000, took: { first: [], second: [["second", 4_000]] }, owed: 9_000 },
      { name: "MUTATION TWO REQUESTS, TWO TASKS: two 40-dollar requests and a 20-dollar correction", requests: [4_000, 4_000], correctionCents: 2_000, took: { first: [["first", 2_000]], second: [["second", 4_000], ["first", 2_000]] }, owed: 5_000 },
      { name: "one 100-dollar request", requests: [10_000], correctionCents: 0, took: { first: [["first", 4_000]], second: [["second", 4_000]] }, owed: 5_000 },
    ])("two 60-dollar tasks, each put back for 20 dollars. $name", ({ requests, correctionCents, took, owed }) => {
      it.each(["open", "closed"] as const)("the requests %s", async (state) => {
        const { firstTask, secondTask, requestIds } = await twoClosedOnePutBack(requests, correctionCents);
        await closeAgain(firstTask, IN_ERROR);
        await putBack(secondTask);
        expect([await taskNow(firstTask), await taskNow(secondTask)]).toMatchObject([{ status: "DISMISSED", amountCents: 2_000 }, { status: "OPEN", amountCents: 2_000 }]);

        if (state === "closed") for (const requestId of requestIds) await close(requestId, IN_ERROR);
        expect(await newlyOwed([A, B, SECOND, { id: `${PREFIX}-e`, cents: 5_000 }], correctionCents)).toBe(owed);
        const recorded = await recordedTook([firstTask, secondTask]);
        const namedBy = (putBackId: string) => (recorded.find((entry) => entry.taskId === putBackId)!.requestTook as Array<{ taskId: string; cents: number }>).map(({ taskId, cents }) => [taskId === firstTask ? "first" : "second", cents]);
        expect({ first: namedBy(firstTask), second: namedBy(secondTask) }).toEqual(took);
      });
    });

    /** A request that paid the other closed task has given nothing more, whatever becomes of that task or of the request. */
    describe("MUTATION A REQUEST PAYS ONCE, whatever changes after the first put-back", () => {
      const FURTHER: ListedPayment[] = [A, B, SECOND, NEXT];

      it("the 60-dollar request closed, then the task it had paid put back whole", async () => {
        const { secondTask, requestIds } = await twoClosedOnePutBack([6_000], 4_000);
        await close(requestIds[0]!, IN_ERROR);
        await putBack(secondTask);
        expect(await taskNow(secondTask)).toMatchObject({ status: "OPEN", amountCents: 6_000 });
        // 300 + 20 + 60 dollars dealt with, of 430.
        expect(await newlyOwed(FURTHER, 4_000)).toBe(5_000);
      });

      it("the same with a 40-dollar request, the first task closed again", async () => {
        const { firstTask, secondTask, requestIds } = await twoClosedOnePutBack([4_000], 6_000);
        await closeAgain(firstTask, IN_ERROR);
        await close(requestIds[0]!, IN_ERROR);
        await putBack(secondTask);
        expect(await taskNow(secondTask)).toMatchObject({ status: "OPEN", amountCents: 6_000 });
        expect(await newlyOwed(FURTHER, 6_000)).toBe(5_000);
      });

      it("a second request after the first was closed: it pays the other closed task as well, and has only 5 dollars for the lowered one", async () => {
        const { firstTask, requestIds } = await twoClosedOnePutBack([6_000], 5_000, 1_000);
        await closeAgain(firstTask, IN_ERROR);
        await close(requestIds[0]!, IN_ERROR);
        const secondRequest = await approve(6_500, "later");
        await approvedAt(secondRequest, 26);
        await putBack(firstTask);
        expect(await taskNow(firstTask)).toMatchObject({ status: "OPEN", amountCents: 500 });
        // 300 + 5 + the request's 65 dollars dealt with, of 430.
        expect(await newlyOwed(FURTHER, 5_000)).toBe(6_000);
      });

      it("a request closed, then put back after the other task was closed: it pays that one, as if approved then", async () => {
        await creditedBesideCorrection(4_000);
        const firstTask = await raisedBy([A, B]);
        await close(firstTask, IN_ERROR);
        const requestId = await approve(6_000);
        await close(requestId, IN_ERROR);
        const secondTask = await raisedBy([A, B, SECOND]);
        await closeAgain(secondTask, IN_ERROR);
        await requestBack(requestId, 6_000, 26);
        await fixture.syncNote(CORRECTION, 4_000);
        await putBack(firstTask);
        expect(await taskNow(firstTask)).toMatchObject({ status: "OPEN", amountCents: 2_000 });
        expect(await recordedTook([firstTask])).toEqual([{ taskId: firstTask, requestTook: [] }]);
        // 300 + 20 + 60 dollars dealt with, of 430.
        expect(await newlyOwed(FURTHER, 4_000)).toBe(5_000);
      });

      it("what a request is recorded for pays no closed task as well, once it is put back: the newer request pays that one", async () => {
        const THIRD: ListedPayment = { id: `${PREFIX}-f`, cents: 6_000 };
        await creditedBesideCorrection(4_000);
        const firstTask = await raisedBy([A, B]);
        const secondTask = await raisedBy([A, B, SECOND]);
        await close(firstTask, IN_ERROR);
        const requestId = await approve(4_000);
        await putBack(firstTask);
        expect(await recordedTook([firstTask])).toEqual([{ taskId: firstTask, requestTook: [{ taskId: firstTask, requestTaskId: requestId, cents: 4_000 }] }]);
        await closeAgain(secondTask, IN_ERROR);
        await close(requestId, IN_ERROR);
        await requestBack(requestId, 4_000, 26);
        const thirdTask = await raisedBy([A, B, SECOND, THIRD]);
        await closeAgain(thirdTask, IN_ERROR, 27);
        await approvedAt(await approve(6_000, "newer"), 28);
        await fixture.syncNote(CORRECTION, 4_000);
        await putBack(thirdTask);
        expect(await taskNow(thirdTask)).toMatchObject({ status: "OPEN", amountCents: 2_000 });
        // 300 + 20 + 20 + the requests' 100 dollars dealt with, of 490.
        expect(await newlyOwed([A, B, SECOND, THIRD, NEXT], 4_000)).toBe(5_000);
        expect(await recordedTook([thirdTask])).toEqual([{ taskId: thirdTask, requestTook: [] }]);
      });

      it("a request closed after it was recorded, then a newer one for the same 40 dollars: they are dealt with once", async () => {
        await creditedBesideCorrection(4_000);
        const firstTask = await raisedBy([A, B]);
        await close(firstTask, IN_ERROR);
        const requestId = await approve(4_000);
        await putBack(firstTask);
        expect(await recordedTook([firstTask])).toEqual([{ taskId: firstTask, requestTook: [{ taskId: firstTask, requestTaskId: requestId, cents: 4_000 }] }]);
        await closeAgain(requestId, IN_ERROR, 25);
        const secondTask = await raisedBy([A, B, SECOND]);
        await closeAgain(secondTask, IN_ERROR, 26);
        await approvedAt(await approve(4_000, "newer"), 27);
        await fixture.syncNote(CORRECTION, 4_000);
        await putBack(secondTask);
        expect(await taskNow(secondTask)).toMatchObject({ status: "OPEN", amountCents: 2_000 });
        // 300 + 20 + 20 + the newer request's 40 dollars dealt with, of 430.
        expect(await newlyOwed(FURTHER, 4_000)).toBe(5_000);
        expect(await recordedTook([secondTask])).toEqual([{ taskId: secondTask, requestTook: [] }]);
      });

      it("a request approved while the task stood as never arrived took none of its cents", async () => {
        const FORTY: ListedPayment = { id: `${PREFIX}-g`, cents: 4_000 };
        await creditedBesideCorrection(2_000);
        const firstTask = await raisedBy([A, B]);
        await close(firstTask, IN_ERROR);
        const requestId = await approve(2_000);
        const secondTask = await raisedBy([A, B, FORTY]);
        await putBack(firstTask);
        expect(await taskNow(firstTask)).toMatchObject({ status: "OPEN", amountCents: 4_000 });
        await close(requestId, IN_ERROR);
        await closeAgain(secondTask, "never-arrived");
        await dateEntries(secondTask, { dismissReason: "never-arrived" }, at(25));
        await approvedAt(await approve(2_000, "newer"), 26);
        await fixture.syncNote(CORRECTION, 2_000);
        await putBack(secondTask);
        await dateEntries(secondTask, "reopen", at(27));
        expect(await taskNow(secondTask)).toMatchObject({ status: "OPEN", amountCents: 2_000 });
        // 300 + 40 + 20 + the newer request's 20 dollars dealt with, of 410.
        expect(await newlyOwed([A, B, FORTY, NEXT], 2_000)).toBe(3_000);
        expect(await recordedTook([secondTask])).toEqual([{ taskId: secondTask, requestTook: [] }]);
      });

      it("the older of two 40-dollar requests closed: what the newer one gave of the lowered task still counts", async () => {
        const { requestIds } = await twoClosedOnePutBack([4_000, 4_000], 0, 4_000);
        await close(requestIds[0]!, IN_ERROR);
        // 300 + 40 + 60 + 20 dollars dealt with, of 430.
        expect(await newlyOwed(FURTHER)).toBe(1_000);
      });
    });

    /** What nobody was named for is owed again by the next transfer's task. From then on no request can be named for it as well. */
    describe("MUTATION OWED AGAIN ALREADY, by a newer transfer's task: a later put-back names no request for those cents", () => {
      const MOMENTS = [["after the put-back", at(24, 30)], ["at its very moment", at(24)]] as const;
      const further = (name: string, cents: number): ListedPayment => ({ id: `${PREFIX}-${name}`, cents });

      /** The first task goes back for less and is closed again, with a newer transfer's task raised in between. Then the second goes back. */
      async function raisedBetweenPutBacks(input: { first: number; second: number; requests: readonly number[]; correctionCents: number; putBackCents: number; newerCents: number; newerOwes: number; newerRaisedAt: Date }) {
        const { correctionCents, putBackCents } = input;
        const listed = [A, further("t1", input.first), further("t2", input.second)];
        await creditedBesideCorrection(correctionCents);
        const firstTask = await raisedBy(listed.slice(0, 2));
        const secondTask = await raisedBy(listed);
        await close(firstTask, IN_ERROR);
        await close(secondTask, IN_ERROR);
        const requestIds: string[] = [];
        for (const [index, cents] of input.requests.entries()) requestIds.push(await approve(cents, `request-${index}`));
        await fixture.syncNote(CORRECTION, correctionCents);
        await putBack(firstTask);
        expect(await taskNow(firstTask)).toMatchObject({ status: "OPEN", amountCents: putBackCents });
        listed.push(further("t3", input.newerCents));
        expect(await newlyOwed(listed, correctionCents)).toBe(input.newerOwes);
        await prisma.manualRefundTask.update({ where: { id: (await tasksNow()).find((task) => task.id !== firstTask && task.status === "OPEN" && task.amountCents === input.newerOwes)!.id }, data: { createdAt: input.newerRaisedAt } });
        await closeAgain(firstTask, IN_ERROR);
        await putBack(secondTask);
        expect(await taskNow(secondTask)).toMatchObject({ status: "OPEN", amountCents: putBackCents });
        return { listed, firstTask, secondTask, requestIds };
      }

      it.each(MOMENTS)("a 70-dollar request and a 20-dollar correction, the newer task raised %s: a new 20 dollars is owed", async (_name, newerRaisedAt) => {
        const { listed, secondTask, requestIds } = await raisedBetweenPutBacks({ first: 6_000, second: 5_000, requests: [7_000], correctionCents: 2_000, putBackCents: 2_000, newerCents: 4_000, newerOwes: 6_000, newerRaisedAt });
        expect(await newlyOwed([...listed, further("t4", 2_000)], 2_000)).toBe(2_000);
        expect(await recordedTook([secondTask])).toEqual([{ taskId: secondTask, requestTook: [{ taskId: secondTask, requestTaskId: requestIds[0], cents: 3_000 }] }]);
      });

      it.each(["open", "paid"] as const)("two 60-dollar requests and a 40-dollar correction, the requests %s: a new 40 dollars is owed whole", async (state) => {
        const { listed, requestIds } = await raisedBetweenPutBacks({ first: 7_000, second: 12_000, requests: [6_000, 6_000], correctionCents: 4_000, putBackCents: 3_000, newerCents: 1_000, newerOwes: 5_000, newerRaisedAt: at(24, 30) });
        if (state === "paid") for (const requestId of requestIds) await markPaid(requestId);
        expect(await newlyOwed([...listed, further("t4", 4_000)], 4_000)).toBe(4_000);
      });

      it("a put-back made before this release, which says nothing of the request: a second new 10 dollars is owed", async () => {
        const taskId = await closedSecondTransfer();
        await approve(2_000);
        await putBack(taskId);
        expect(await taskNow(taskId)).toMatchObject({ status: "OPEN", amountCents: 4_000 });
        const entry = await prisma.auditLog.findFirstOrThrow({ where: { entityId: taskId, action: MANUAL_REFUND_TASK_REOPEN_ACTION } });
        const { requestTook, ...before } = entry.metadata as Record<string, unknown>;
        expect(requestTook).toHaveLength(1);
        await prisma.auditLog.update({ where: { id: entry.id }, data: { metadata: before as never } });

        await closeAgain(taskId, IN_ERROR);
        const newer = await raisedBy([A, B, NEXT]);
        expect(await taskNow(newer)).toMatchObject({ status: "OPEN", amountCents: 3_000 });
        await prisma.manualRefundTask.update({ where: { id: newer }, data: { createdAt: at(25, 30) } });
        await closeAgain(newer, IN_ERROR, 26);
        await approvedAt(await approve(1_500, "newer"), 27);
        await putBack(taskId);
        expect(await taskNow(taskId)).toMatchObject({ status: "OPEN", amountCents: 3_500 });
        expect(await newlyOwed([A, B, NEXT, further("t4", 1_000)])).toBe(1_000);
      });
    });

    describe("lowered by the invoice's $100 correction, not by a request", () => {
      const LISTED: ListedPayment = { id: `${PREFIX}-listed`, cents: 20_000 };
      const LISTED_LATER: ListedPayment = { id: `${PREFIX}-listed-later`, cents: 10_000 };

      /** The organisation's $300, taken at the stored figure, its task closed; then the correction syncs. Answers the task. */
      async function assumedThenCorrected(): Promise<string> {
        await organisationUnpaid({ status: "PAYMENT_PENDING", synced: false });
        await chargedOnTheJournal();
        await cancelledAtPolicy(100);
        await deliverCash(null);
        const { id } = await newestTask();
        await close(id, IN_ERROR);
        await fixture.syncNote(CORRECTION, 10_000);
        return id;
      }

      it("nobody gave those cents back: a real 100 dollars is owed whole", async () => {
        const taskId = await assumedThenCorrected();
        await putBack(taskId);
        expect(await taskNow(taskId)).toMatchObject({ amountCents: 20_000 });
        expect(await newlyOwed([LISTED], 10_000)).toBe(0);
        expect(await newlyOwed([LISTED, LISTED_LATER], 10_000)).toBe(10_000);
        expect(await recordedTook([taskId])).toEqual([{ taskId, requestTook: [] }]);
      });

      it("and by a 50-dollar request as well, closed since: only the request's part is dealt with, and a real 100 dollars is owed whole", async () => {
        const taskId = await assumedThenCorrected();
        const requestId = await approve(5_000);
        await putBack(taskId);
        await close(requestId, IN_ERROR);
        expect(await newlyOwed([LISTED], 10_000)).toBe(0);
        expect(await newlyOwed([LISTED, LISTED_LATER], 10_000)).toBe(10_000);
        expect(await recordedTook([taskId])).toEqual([{ taskId, requestTook: [{ taskId, requestTaskId: requestId, cents: 5_000 }] }]);
      });
    });

    it("MUTATION SINCE THE CLOSE: a request approved before the task was closed took none of its cents", async () => {
      await cancelledUnpaid("MEMBER");
      await deliverCash({ cents: 30_000, besideUnreadable: true });
      const earlier: ListedPayment = { id: `${PREFIX}-earlier`, cents: 4_000 };
      await deliverPayments([A, earlier]);
      await close((await newestTask()).id, IN_ERROR);
      const requestId = await approve(4_000);
      await prisma.manualRefundTask.update({ where: { id: requestId }, data: { createdAt: at(21) } });
      await deliverPayments([A, earlier, B]);
      const taskId = (await newestTask()).id;
      await close(taskId, IN_ERROR);
      // 30 dollars of the free cash goes with no request behind it: written to the row, as no ordinary route does it here.
      await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { refundedAmountCents: { increment: 3_000 } } });
      await putBack(taskId);
      expect(await taskNow(taskId)).toMatchObject({ amountCents: 3_000 });
      expect(await recordedTook([taskId])).toEqual([{ taskId, requestTook: [] }]);
    });
  });
});
