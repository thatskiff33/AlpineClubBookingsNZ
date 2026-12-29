/**
 * Real-PostgreSQL proof that an officer can cancel a booking an organisation
 * paid for, whatever the policy gives back (ALP-1161, `INV-PAY-044`): a bank
 * transfer goes back by hand, as ONE task and its refund debt on the credit
 * tier, and a card payment goes back to that card on the card tier. Neither is
 * ever held as account credit, which an organisation cannot have (#3369).
 *
 * Before it, every internet banking refund was forced to credit, so the claim
 * threw and rolled back: the booking stayed PAID, and a review rejection left
 * it REJECTED and PAID at once.
 *
 * Through the REAL inbound settle, the REAL cancel, preview and review routes
 * and the REAL closer. No provider is called: the emails are spied on, Stripe is
 * the shared double, and the Xero notes are read as the outbox rows that would
 * send them. Ordinary Vitest runs skip the whole file. A PostgreSQL shard runs
 * it against a disposable loopback PostgreSQL; it cleans its own `race-1161-`
 * fixtures.
 */
import type { PrismaClient } from "@prisma/client";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { assertSafeKeptSettleRaceDbUrl, keptBankSettleFixture } from "./support/kept-bank-settle-fixture";
import { organisationLateCash } from "./support/organisation-late-cash";
import { raceSession } from "./support/race-session-double";
import { resetStripeRaceHooks, stripeRaceHooks } from "./support/stripe-race-double";

/** The one shared double: the LAST file to register a factory wins, so every realdb file registers this same one. */
vi.mock("@/lib/stripe", async (importOriginal) =>
  (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()),
);
vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const PREFIX = "race-1161";
const OFFICER_ID = `${PREFIX}-officer`;
const REQUEST_ID = `${PREFIX}-request`;
const INTENT = "pi_race_1161";
/** The organisation as `support/organisation-late-cash.ts` names it, and the person who asked for its booking. */
const SCHOOL = `${PREFIX} School`;
const CONTACT = { contactFirstName: "Tui", contactLastName: "Teacher", contactEmail: "tui.teacher@example.invalid" };
const fixture = keptBankSettleFixture(PREFIX);
const { MEMBER_ID, LODGE_ID, BOOKING_ID, PAYMENT_ID, PRIMARY_ID, CHECK_IN, CHECK_OUT, bookInvoicedAndCutTo, paymentFigures } = fixture;

let prisma: PrismaClient;
const { ORGANISATION_ID, ownedByOrganisation, deliverCash, closeHandBackTask, chargedOnTheJournal, overlapping } = organisationLateCash(PREFIX, fixture, () => prisma);

/** `run` where the club's policy gives these back, whatever the notice. */
async function atPolicy<Result>(tiers: { card: number; credit: number }, run: () => Promise<Result>): Promise<Result> {
  const cancellation = await import("@/lib/cancellation");
  const policy = vi.spyOn(cancellation, "loadCancellationPolicy").mockResolvedValue([{ daysBeforeStay: 0, refundPercentage: tiers.card, creditRefundPercentage: tiers.credit }]);
  try {
    return await run();
  } finally {
    policy.mockRestore();
  }
}

async function officerCancels(method: "card" | "credit" = "card") {
  const { cancelBooking } = await import("@/lib/booking-cancel");
  return cancelBooking(BOOKING_ID, OFFICER_ID, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, method);
}

/** The $300 booking, invoiced, on the journal and paid by bank transfer through the REAL settle. */
async function bankTransferPaid(owner: "organisation" | "member" = "organisation"): Promise<void> {
  await bookInvoicedAndCutTo(30_000);
  if (owner === "organisation") await ownedByOrganisation("PAYMENT_PENDING");
  await deliverCash(30_000);
  await chargedOnTheJournal();
  expect(await bookingStatus()).toBe("PAID");
}

/** The same $300 booking, paid by card instead. */
async function cardPaid(): Promise<void> {
  await bookInvoicedAndCutTo(30_000);
  await ownedByOrganisation("PAYMENT_PENDING");
  const card = { source: "STRIPE", status: "SUCCEEDED", stripePaymentIntentId: INTENT, reference: null } as const;
  await prisma.paymentTransaction.update({ where: { id: PRIMARY_ID }, data: card });
  await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { ...card, internetBankingHoldSlots: false } });
  await prisma.booking.update({ where: { id: BOOKING_ID }, data: { status: "PAID" } });
}

const bookingStatus = async () => (await prisma.booking.findUniqueOrThrow({ where: { id: BOOKING_ID }, select: { status: true } })).status;
const reviewStatus = async () => (await prisma.booking.findUniqueOrThrow({ where: { id: BOOKING_ID }, select: { adminReviewStatus: true } })).adminReviewStatus;
const creditRows = () => prisma.memberCredit.count({ where: { sourceBookingId: BOOKING_ID } });
const tasksNow = () =>
  prisma.manualRefundTask.findMany({ where: { bookingId: BOOKING_ID }, select: { id: true, kind: true, status: true, amountCents: true, raisedAmountCents: true, reason: true } });

/** The notes the outbox would create in Xero for this payment: what kind, and for how much. */
async function queuedNotes() {
  const rows = await prisma.xeroSyncOperation.findMany({
    where: { localModel: "Payment", localId: PAYMENT_ID, entityType: "CREDIT_NOTE", operationType: "CREATE" },
    select: { queueType: true, requestPayload: true },
  });
  return rows.map((row) => ({ queueType: row.queueType, cents: (row.requestPayload as { refundAmountCents?: number }).refundAmountCents }));
}

/** The cancelled event as the booking's history keeps it. */
async function cancelledEvent() {
  const [event] = await prisma.bookingEvent.findMany({ where: { bookingId: BOOKING_ID, type: "CANCELLED" }, select: { snapshot: true } });
  return event.snapshot as { policySummary: string; refundMethod: string; settledAmountCents: number };
}

/** The journal's lines for one event: which account, which side, how much and whose. */
async function journalLines(event: "REFUND_OBLIGATION" | "REFUND") {
  const lines = await prisma.memberMoneyLine.findMany({
    where: { bookingId: BOOKING_ID, journal: { event: { kind: event } } },
    select: { account: true, side: true, amountCents: true, debtorKind: true, organisationId: true },
  });
  return lines.sort((a, b) => a.side.localeCompare(b.side) * -1);
}

const ownedHandBack = (cents: number) => [{ kind: "CANCELLED_BOOKING_HAND_BACK", status: "OPEN", amountCents: cents, raisedAmountCents: cents }];

/** Run signed in as the officer, as the two routes read the session. */
async function asOfficer<Result>(run: () => Promise<Result>): Promise<Result> {
  raceSession.current = { user: { id: OFFICER_ID, role: "ADMIN", accessRoles: [{ role: "ADMIN" }], canLogin: true } };
  try {
    return await run();
  } finally {
    raceSession.current = null;
  }
}

/** The REAL preview route's answer. */
const previewed = () =>
  asOfficer(async () => {
    const { GET } = await import("@/app/api/bookings/[id]/cancel-preview/route");
    const response = await GET(new NextRequest(`http://localhost/api/bookings/${BOOKING_ID}/cancel-preview`), { params: Promise.resolve({ id: BOOKING_ID }) });
    expect(response.status).toBe(200);
    return (await response.json()) as { refundMethodForced: string; manualRefund: boolean; refundAmountCents: number; creditRefundAmountCents: number };
  });

(RUN ? describe : describe.skip)("an organisation's paid booking cancelled by an officer, against PostgreSQL (ALP-1161)", { timeout: 60_000 }, () => {
  let taskAlert: ReturnType<typeof vi.spyOn>;
  let cancelledEmail: ReturnType<typeof vi.spyOn>;
  let rejectedEmail: ReturnType<typeof vi.spyOn>;
  const alertsNow = () => (taskAlert.mock.calls as unknown[][]).map((call) => call[0] as { memberName: string; refundAmountCents: number; reason: string; situation?: string });

  beforeAll(async () => {
    assertSafeKeptSettleRaceDbUrl(RACE_DB_URL);
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = await fixture.open());
    await prisma.member.deleteMany({ where: { id: OFFICER_ID } });
    await prisma.member.create({
      data: { id: OFFICER_ID, email: `${OFFICER_ID}@example.invalid`, firstName: "Race", lastName: "Officer", passwordHash: "x", role: "ADMIN", canLogin: true, accessRoles: { create: { role: "ADMIN" } } },
    });
  }, 60_000);

  beforeEach(async () => {
    resetStripeRaceHooks();
    await prisma.bookingRequest.deleteMany({ where: { id: REQUEST_ID } });
    await fixture.clean();
    const email = await import("@/lib/email");
    taskAlert = vi.spyOn(email, "sendAdminManualRefundTaskAlert").mockResolvedValue(undefined as never);
    cancelledEmail = vi.spyOn(email, "sendBookingCancelledEmail").mockResolvedValue(undefined as never);
    rejectedEmail = vi.spyOn(email, "sendBookingReviewRejectedEmail").mockResolvedValue(undefined as never);
  });

  afterEach(() => {
    taskAlert.mockRestore();
    cancelledEmail.mockRestore();
    rejectedEmail.mockRestore();
  });

  afterAll(async () => {
    resetStripeRaceHooks();
    await prisma?.bookingRequest.deleteMany({ where: { id: REQUEST_ID } });
    await fixture.removeAll();
    await prisma?.organisation.deleteMany({ where: { id: ORGANISATION_ID } });
    await prisma?.member.deleteMany({ where: { id: OFFICER_ID } });
  });

  describe("paid by bank transfer", () => {
    it.each([
      { percentage: 50, method: "card", owedCents: 15_000 },
      { percentage: 50, method: "credit", owedCents: 15_000 },
      { percentage: 100, method: "card", owedCents: 30_000 },
    ] as const)("MUTATION: $percentage% back, $method asked for: cancelled, with one task and its refund debt and no credit", async ({ percentage, method, owedCents }) => {
      await bankTransferPaid();
      const result = await atPolicy({ card: percentage, credit: percentage }, () => officerCancels(method));

      expect(result).toMatchObject({ status: 200, data: { refundMethod: "manual", refundAmountCents: owedCents, refundPercentage: percentage } });
      expect(await bookingStatus()).toBe("CANCELLED");
      expect(await tasksNow()).toMatchObject(ownedHandBack(owedCents));
      expect(await creditRows()).toBe(0);
      // Nothing is recorded as refunded, or sent to Xero, until it is paid back.
      expect(await queuedNotes()).toEqual([]);
      expect(await paymentFigures()).toEqual({ amountCents: 30_000, refundedAmountCents: 0, status: "SUCCEEDED" });
      const owner = { debtorKind: "ORGANISATION", organisationId: ORGANISATION_ID };
      expect(await journalLines("REFUND_OBLIGATION")).toEqual([
        { account: "MEMBER_RECEIVABLE", side: "DEBIT", amountCents: owedCents, ...owner },
        { account: "REFUND_PAYABLE", side: "CREDIT", amountCents: owedCents, ...owner },
      ]);
    });

    it("0% back: cancelled with no task and no alert, as it always was", async () => {
      await bankTransferPaid();
      expect(await atPolicy({ card: 0, credit: 0 }, () => officerCancels())).toMatchObject({ status: 200, data: { refundAmountCents: 0 } });
      expect(await bookingStatus()).toBe("CANCELLED");
      expect(await tasksNow()).toEqual([]);
      expect(alertsNow()).toEqual([]);
    });

    it("marking the task paid back queues one $150 Xero credit note and settles the organisation's refund debt from the bank", async () => {
      await bankTransferPaid();
      await atPolicy({ card: 50, credit: 50 }, () => officerCancels());
      await closeHandBackTask(15_000);

      expect(await queuedNotes()).toEqual([{ queueType: "REFUND_CREDIT_NOTE", cents: 15_000 }]);
      expect(await paymentFigures()).toEqual({ amountCents: 30_000, refundedAmountCents: 15_000, status: "PARTIALLY_REFUNDED" });
      expect(await journalLines("REFUND")).toEqual([
        { account: "REFUND_PAYABLE", side: "DEBIT", amountCents: 15_000, debtorKind: "ORGANISATION", organisationId: ORGANISATION_ID },
        { account: "BANK", side: "CREDIT", amountCents: 15_000, debtorKind: null, organisationId: null },
      ]);
    });

    it("Xero reporting the same transfer again, before and after the task is closed, owes nothing more", async () => {
      await bankTransferPaid();
      await atPolicy({ card: 50, credit: 50 }, () => officerCancels());
      const raised = [await tasksNow(), await paymentFigures()];
      await deliverCash(30_000);
      expect([await tasksNow(), await paymentFigures()]).toEqual(raised);
      await closeHandBackTask(15_000);
      const closed = [await tasksNow(), await paymentFigures(), await queuedNotes()];
      await deliverCash(30_000);
      expect([await tasksNow(), await paymentFigures(), await queuedNotes()]).toEqual(closed);
      expect(await creditRows()).toBe(0);
    });

    it("two officers cancelling at once: one cancel, one task, one alert", async () => {
      await bankTransferPaid();
      const ended = await atPolicy({ card: 50, credit: 50 }, () => overlapping(() => officerCancels("card"), () => officerCancels("credit")));
      const statuses = ended.map((run) => (run.status === "fulfilled" ? (run.value as { status: number }).status : "threw"));
      expect(statuses.sort()).toEqual([200, 409]);
      expect(await tasksNow()).toMatchObject(ownedHandBack(15_000));
      expect(await journalLines("REFUND_OBLIGATION")).toHaveLength(2);
      expect(alertsNow()).toHaveLength(1);
    });

    it("CONTROL: a member's bank transfer is still held as their account credit, with no task", async () => {
      await bankTransferPaid("member");
      const result = await atPolicy({ card: 50, credit: 50 }, () => officerCancels());
      expect(result).toMatchObject({ status: 200, data: { refundMethod: "credit", refundAmountCents: 15_000 } });
      expect(await prisma.memberCredit.findMany({ where: { memberId: MEMBER_ID, sourceBookingId: BOOKING_ID }, select: { amountCents: true } })).toEqual([{ amountCents: 15_000 }]);
      expect(await tasksNow()).toEqual([]);
    });

    it("MUTATION PAYEE: the task, the alert, the audit line, the event and the answer name the organisation, never the person who asked for the booking and never cash", async () => {
      await bankTransferPaid();
      await prisma.bookingRequest.create({
        data: { id: REQUEST_ID, type: "SCHOOL", status: "CONVERTED", ...CONTACT, schoolName: SCHOOL, organisationId: ORGANISATION_ID, lodgeId: LODGE_ID, checkIn: CHECK_IN, checkOut: CHECK_OUT, guests: [], convertedBookingId: BOOKING_ID },
      });
      const result = await atPolicy({ card: 50, credit: 50 }, () => officerCancels());

      const [task] = await tasksNow();
      const [alert] = alertsNow();
      expect(alertsNow()).toMatchObject([{ memberName: SCHOOL, refundAmountCents: 15_000, situation: "organisation-cancellation" }]);
      const audit = await vi.waitFor(async () => {
        const row = await prisma.auditLog.findFirst({ where: { targetId: BOOKING_ID, details: { contains: "Manual refund task" } } });
        if (!row) throw new Error("The cancel's audit line is not written yet.");
        return row;
      });
      const message = (result as { data: { message: string } }).data.message;
      for (const words of [task.reason ?? "", alert.reason, audit.details ?? "", message]) {
        expect(words).toContain(`the organisation`);
        expect(words).toContain(`(${SCHOOL})`);
        expect(words).toContain("by bank transfer");
      }
      const { policySummary } = await cancelledEvent();
      expect(policySummary).toContain("to be paid back to the organisation by the club by bank transfer");
      for (const words of [task.reason ?? "", alert.reason, audit.details ?? "", message, policySummary]) {
        expect(words).not.toMatch(/\bcash\b/i);
        for (const personal of Object.values(CONTACT)) expect(words).not.toContain(personal);
      }
    });
  });

  describe("the preview is what the cancel does, with the card tier at 20% and the credit tier at 80%", () => {
    const TIERS = { card: 20, credit: 80 };

    it("MUTATION: a bank transfer: the $240 the preview hands back is the task's and the event's", async () => {
      await bankTransferPaid();
      const preview = await atPolicy(TIERS, previewed);
      expect(preview).toMatchObject({ refundMethodForced: "organisation_by_hand", manualRefund: true, creditRefundAmountCents: 24_000 });

      await atPolicy(TIERS, () => officerCancels());
      expect(await tasksNow()).toMatchObject(ownedHandBack(preview.creditRefundAmountCents));
      expect(await cancelledEvent()).toMatchObject({ refundMethod: "manual", settledAmountCents: preview.creditRefundAmountCents });
    });

    it.each(["card", "credit"] as const)("MUTATION: a card payment, %s asked for: the amount the preview shows is the refund the cancel plans and makes, and no credit is offered", async (method) => {
      const sent: number[] = [];
      stripeRaceHooks.refund = async (args) => {
        sent.push(args.amountCents);
        return {
          id: "re_race_1161", object: "refund", amount: args.amountCents, currency: "nzd", status: "succeeded", reason: "requested_by_customer",
          created: Math.floor(Date.UTC(2026, 6, 1) / 1000), charge: "ch_race_1161", payment_intent: args.paymentIntentId, metadata: args.metadata ?? {},
        };
      };
      await cardPaid();
      const preview = await atPolicy(TIERS, previewed);
      expect(preview).toMatchObject({ refundMethodForced: "organisation_card", manualRefund: false, refundAmountCents: 6_000 });

      const result = await atPolicy(TIERS, () => officerCancels(method));
      expect(result).toMatchObject({ status: 200, data: { refundMethod: "card", refundAmountCents: preview.refundAmountCents } });
      const planned = await prisma.paymentRecoveryOperation.findMany({ where: { bookingId: BOOKING_ID }, select: { amountCents: true } });
      expect(planned).toEqual([{ amountCents: preview.refundAmountCents }]);
      expect(sent).toEqual([preview.refundAmountCents]);
      expect(await creditRows()).toBe(0);
      expect(await tasksNow()).toEqual([]);
    });
  });

  describe("a booking whose review is rejected", () => {
    it("STUCK: one left REJECTED and PAID by the old failure is cancelled by an officer, and the review stays REJECTED", async () => {
      await bankTransferPaid();
      await prisma.booking.update({ where: { id: BOOKING_ID }, data: { adminReviewStatus: "REJECTED", adminReviewNotes: "No adult attending." } });
      expect(await atPolicy({ card: 50, credit: 50 }, () => officerCancels())).toMatchObject({ status: 200 });
      expect([await bookingStatus(), await reviewStatus()]).toEqual(["CANCELLED", "REJECTED"]);
      expect(await tasksNow()).toMatchObject(ownedHandBack(15_000));
    });

    it("a new rejection records the decision and cancels in one go", async () => {
      await bankTransferPaid();
      await prisma.booking.update({ where: { id: BOOKING_ID }, data: { adminReviewStatus: "PENDING" } });
      const { PATCH } = await import("@/app/api/admin/bookings/[id]/review/route");
      const response = await atPolicy({ card: 50, credit: 50 }, () =>
        asOfficer(() =>
          PATCH(
            new NextRequest(`http://localhost/api/admin/bookings/${BOOKING_ID}/review`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ status: "REJECTED", adminNotes: "No adult attending." }) }),
            { params: Promise.resolve({ id: BOOKING_ID }) },
          ),
        ),
      );
      expect(response.status).toBe(200);
      expect([await bookingStatus(), await reviewStatus()]).toEqual(["CANCELLED", "REJECTED"]);
      expect(await tasksNow()).toMatchObject(ownedHandBack(15_000));
      expect(rejectedEmail).toHaveBeenCalledTimes(1);
    });
  });
});
