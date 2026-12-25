/**
 * Real-PostgreSQL proofs of the bank transfers that arrive once a booking is
 * cancelled (ALP-1117): a second transfer, a transfer that meets an officer
 * dismissing the part-payment review, and a transfer whose amount cannot be read
 * on an invoice already partly corrected. Through the REAL inbound settle and the
 * REAL task door.
 *
 * Every overlap here is proven: one side is held on a row or an advisory key, and
 * the other is seen queued behind it (`pg_blocking_pids`) before the first goes on.
 *
 * No provider is called: the alerts are spied on, and the Xero notes are read as
 * the outbox rows that would send them. Ordinary Vitest runs skip the whole file.
 * `scripts/ci/kept-change-realdb.sh` runs it against a disposable loopback
 * PostgreSQL; it cleans its own `race-1117-` fixtures.
 */
import type { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { assertSafeKeptSettleRaceDbUrl, keptBankSettleFixture } from "./support/kept-bank-settle-fixture";
import { organisationLateCash } from "./support/organisation-late-cash";

/** The one shared double: the LAST file to register a factory wins, so every realdb file registers this same one. */
vi.mock("@/lib/stripe", async (importOriginal) =>
  (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()),
);

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const PREFIX = "race-1117";
const OFFICER_ID = `${PREFIX}-officer`;
const REVIEW_ID = `${PREFIX}-review`;
const fixture = keptBankSettleFixture(PREFIX);
const { MEMBER_ID, BOOKING_ID, PAYMENT_ID, CORRECTION, clean, bookInvoicedAndCutTo, paymentFigures } = fixture;

let prisma: PrismaClient;
const { ORGANISATION_ID, ownedByOrganisation, deliverCash, withNoBedsLeft, closeHandBackTask } = organisationLateCash(PREFIX, fixture, () => prisma);

/** Who the cancelled booking belongs to: a member's first transfer is credited, an organisation's is owed by hand. */
type Owner = "MEMBER" | "ORGANISATION";
const OWNERS: Owner[] = ["MEMBER", "ORGANISATION"];

async function ownedBy(owner: Owner, status: "CANCELLED" | "PAYMENT_PENDING" = "CANCELLED"): Promise<void> {
  if (owner === "ORGANISATION") await ownedByOrganisation(status);
  else await prisma.booking.update({ where: { id: BOOKING_ID }, data: { status } });
  await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { internetBankingHoldSlots: false } });
}

/** The $300 booking, invoiced in full, never paid and cancelled. */
async function cancelledUnpaid(owner: Owner): Promise<void> {
  await bookInvoicedAndCutTo(30_000);
  await ownedBy(owner);
}

const tasksNow = () =>
  prisma.manualRefundTask.findMany({
    where: { bookingId: BOOKING_ID },
    orderBy: { createdAt: "asc" },
    select: { id: true, paymentId: true, kind: true, status: true, amountCents: true, raisedAmountCents: true, occurrenceKey: true, reason: true },
  });

const creditsNow = async () =>
  (await prisma.memberCredit.findMany({ where: { sourceBookingId: BOOKING_ID }, orderBy: { createdAt: "asc" }, select: { amountCents: true } })).map((credit) => credit.amountCents);

/** Everything the club has said it owes for the cancelled booking: account credit, and hand-back tasks. */
const owedCents = async () => [...(await creditsNow()), ...(await tasksNow()).map((task) => task.raisedAmountCents ?? 0)].reduce((sum, cents) => sum + cents, 0);

const receiptsNow = () =>
  prisma.paymentTransaction.findMany({ where: { paymentId: PAYMENT_ID }, orderBy: { createdAt: "asc" }, select: { kind: true, status: true, amountCents: true, reason: true } });

/** The notes the outbox would create in Xero for this payment: what kind, and for how much. */
async function queuedNotes() {
  const rows = await prisma.xeroSyncOperation.findMany({
    where: { localModel: "Payment", localId: PAYMENT_ID, entityType: "CREDIT_NOTE", operationType: "CREATE" },
    orderBy: { createdAt: "asc" },
    select: { queueType: true, requestPayload: true },
  });
  return rows.map((row) => ({ queueType: row.queueType, cents: (row.requestPayload as { refundAmountCents?: number }).refundAmountCents }));
}

async function refundDebts(taskId: string) {
  const { memberMoneyEventKeys } = await import("@/lib/member-money");
  return prisma.memberMoneyObligation.findMany({
    where: { obligationKey: { startsWith: memberMoneyEventKeys.refundObligation("hand-back", taskId) } },
    select: { faceCents: true, debtorKind: true },
  });
}

const reviewNow = () =>
  prisma.manualRefundTask.findUniqueOrThrow({ where: { id: REVIEW_ID }, select: { status: true, partPaymentReviewXeroPaidAt: true, partPaymentReviewXeroPaidCents: true } });

/** The review a cancel raised because part of the invoice was already paid. */
async function reviewRaised(): Promise<void> {
  await prisma.manualRefundTask.create({ data: { id: REVIEW_ID, bookingId: BOOKING_ID, kind: "CANCELLED_BOOKING_HAND_BACK", partPaymentReviewPaymentId: PAYMENT_ID, reason: "race-1117 review" } });
}

async function dismissReview(): Promise<unknown> {
  const { resolveManualRefundTask } = await import("@/lib/manual-refund-task-resolution");
  return resolveManualRefundTask(
    { taskId: REVIEW_ID, resolution: "dismissed", note: "Settled in Xero", actingMemberId: OFFICER_ID, confirmedAmountCents: null, direction: null, recordedNightPrices: null },
    CLUB_FORMAT_TEST,
  );
}

(RUN ? describe : describe.skip)("bank transfers that arrive after a cancel, against PostgreSQL (ALP-1117)", { timeout: 60_000 }, () => {
  let alert: ReturnType<typeof vi.spyOn>;
  let cancelledEmail: ReturnType<typeof vi.spyOn>;
  const alertsNow = () => (alert.mock.calls as unknown[][]).map((call) => call[0] as { amountCents: number; errorMessage: string });

  beforeAll(async () => {
    assertSafeKeptSettleRaceDbUrl(RACE_DB_URL);
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = await fixture.open());
    await prisma.member.upsert({
      where: { id: OFFICER_ID },
      create: { id: OFFICER_ID, email: `${OFFICER_ID}@example.invalid`, firstName: "Race", lastName: "Officer", passwordHash: "x" },
      update: {},
    });
  }, 60_000);

  beforeEach(async () => {
    await clean();
    const email = await import("@/lib/email");
    alert = vi.spyOn(email, "sendAdminPaymentFailureAlert").mockResolvedValue(undefined as never);
    cancelledEmail = vi.spyOn(email, "sendBookingCancelledEmail").mockResolvedValue(undefined as never);
  });

  afterEach(() => {
    alert.mockRestore();
    cancelledEmail.mockRestore();
  });

  afterAll(async () => {
    await fixture.removeAll();
    await prisma?.organisation.deleteMany({ where: { id: ORGANISATION_ID } });
    await prisma?.member.deleteMany({ where: { id: OFFICER_ID } });
  });

  /**
   * Two deliveries of the same report, truly overlapping: the first is stopped at
   * its receipt row with its locks taken, and the second is seen queued behind it.
   */
  async function deliveredTwiceOverlapping(cents: number, rowId: string): Promise<void> {
    const receipt = await fixture.holdLocks((tx) => tx.$queryRaw`SELECT id FROM "Payment" WHERE id = ${rowId} FOR UPDATE`);
    const deliveries: Array<Promise<unknown>> = [];
    let overlapFailure: unknown = null;
    const deliver = () => {
      const delivery = deliverCash(cents);
      delivery.catch(() => undefined);
      deliveries.push(delivery);
    };
    try {
      deliver();
      const [firstPid] = await fixture.untilQueuedBehind(receipt.pid);
      deliver();
      await fixture.untilQueuedBehind(firstPid);
    } catch (error) {
      overlapFailure = error;
    } finally {
      receipt.release();
      await Promise.allSettled([receipt.done, ...deliveries]);
    }
    await Promise.all(deliveries);
    if (overlapFailure) throw overlapFailure;
  }

  describe("a second transfer on the invoice", () => {
    it.each(OWNERS)("MUTATION SECOND TRANSFER, %s: $120 and then $300 in all owes the $180 that is new, by one task, and tells the officers", async (owner) => {
      await cancelledUnpaid(owner);
      await deliverCash(12_000);
      expect(await owedCents()).toBe(12_000);
      await deliverCash(30_000);
      expect(await owedCents()).toBe(30_000);
      const later = (await tasksNow()).at(-1);
      expect(later).toMatchObject({ paymentId: PAYMENT_ID, kind: "CANCELLED_BOOKING_HAND_BACK", status: "OPEN", amountCents: 18_000, raisedAmountCents: 18_000 });
      expect(alertsNow()).toHaveLength(2);
      expect(alertsNow()[1]).toMatchObject({ amountCents: 18_000 });
    });
  });

  describe("an officer dismissing the part-payment review as the cash arrives", () => {
    it.each(OWNERS)("MUTATION DISMISSED FIRST, %s: the settle waits for the dismissal, then puts the review back with the cash noted", async (owner) => {
      await cancelledUnpaid(owner);
      await reviewRaised();
      // The dismissal's claim has the review's row and waits for the officer's own row.
      const officer = await fixture.holdLocks((tx) => tx.$queryRaw`SELECT id FROM "Member" WHERE id = ${OFFICER_ID} FOR UPDATE`);
      const dismissing = dismissReview();
      dismissing.catch(() => undefined);
      let settling: Promise<unknown> = Promise.resolve();
      try {
        const [dismissalPid] = await fixture.untilQueuedBehind(officer.pid);
        settling = deliverCash(30_000);
        settling.catch(() => undefined);
        await fixture.untilQueuedBehind(dismissalPid);
      } finally {
        officer.release();
        await Promise.allSettled([officer.done, dismissing, settling]);
      }
      await Promise.all([dismissing, settling]);
      expect(await reviewNow()).toMatchObject({ status: "OPEN", partPaymentReviewXeroPaidAt: expect.any(Date), partPaymentReviewXeroPaidCents: 30_000 });
      expect(alertsNow()).toHaveLength(1);
    });
  });

  describe("a transfer whose amount cannot be read, on an invoice already corrected by $100", () => {
    it("MUTATION UNREAD, already cancelled: a member is credited the $200 the corrected invoice asked for", async () => {
      await bookInvoicedAndCutTo(20_000);
      await fixture.queueModificationNote(CORRECTION, 10_000, { noteWording: "invoice-correction" });
      await fixture.syncNote(CORRECTION, 10_000);
      await ownedBy("MEMBER");
      await deliverCash(null);
      expect(await creditsNow()).toEqual([20_000]);
      expect(await queuedNotes()).toEqual([{ queueType: "ACCOUNT_CREDIT_NOTE", cents: 20_000 }]);
    });

    it("MUTATION UNREAD, no beds left: a member is credited the $200 the corrected invoice asked for", async () => {
      await bookInvoicedAndCutTo(20_000);
      await fixture.queueModificationNote(CORRECTION, 10_000, { noteWording: "invoice-correction" });
      await fixture.syncNote(CORRECTION, 10_000);
      await ownedBy("MEMBER", "PAYMENT_PENDING");
      await withNoBedsLeft(() => deliverCash(null));
      expect(await creditsNow()).toEqual([20_000]);
      expect(await queuedNotes()).toEqual([{ queueType: "ACCOUNT_CREDIT_NOTE", cents: 20_000 }]);
    });
  });
});
