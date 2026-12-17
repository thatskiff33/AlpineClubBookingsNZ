import { readGroupSettlementCensus } from "@/lib/member-money/internal/group-receipt-census";
import { memberMoneyEventKeys, postMemberMoneyEvent } from "@/lib/member-money";
import { postOrganiserExtraReceipts, postMemberMergeTransfer } from "@/lib/member-money/doors";
import { collectReceiptCredit, postBookingReceipts, readMergedDebtorBalances } from "@/lib/member-money/internal/booking-receipts";
import { reverseMemberMoneyJournal } from "@/lib/member-money/internal/post";
import { readMemberMoneyApplicationState } from "@/lib/member-money/internal/application-read";
import { memberMoneyApplicationTotals } from "@/lib/member-money/internal/application-state";
import { syncBookingLedgerSettlements } from "@/lib/booking-ledger-settlement-sync";
import { ORGANISER_EXTRA_RECEIPT_REASON } from "@/lib/organiser-extra-state";
import { LEDGER_ROWS_OLDEST_FIRST } from "@/lib/payment-ledger-order";
import { memberMoneyTestContext, MEMBER_MONEY_TEST_TAX_ANCHOR } from "./support/member-money-fixtures";
/**
 * Real-PostgreSQL proof for #4299 (`INV-PAY-148`, review finding F1): an edit
 * that raises the price of a place the group organiser paid for by Internet
 * Banking bills the ORGANISER, once, and asks the joiner for nothing.
 *
 * Driven through the REAL doors on real rows: the batch edit
 * (`modifyBookingBatch`), the date change (`modifyBookingDates`) and the
 * guest-add route (`POST /api/bookings/[id]/guests`). Each increase must leave
 *  - exactly one queued supplementary invoice for the change, the organiser's
 *    (the edit's own in-transaction queue and its after-commit Xero leg meet on
 *    one anchor);
 *  - no ask of the joiner: no additional amount on the response, the payment
 *    row or a payment recovery; the response names the organiser-billed figure;
 *  - no primary-invoice update, queued or recorded skipped (N-b): the place has
 *    no primary invoice of its own.
 *
 *   RUN_CONCURRENCY_RACE_TESTS=1 \
 *   CONCURRENCY_RACE_DATABASE_URL=postgresql://user:pass@127.0.0.1:55442/concurrency_race_1881 \
 *   pnpm exec vitest run src/lib/__tests__/organiser-extra-doors.realdb.test.ts
 */
import { Role, type PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { releaseBookingJournalForTeardown } from "./support/booking-financial-history-teardown";

import { assertSafeRaceDbUrl } from "@/lib/__tests__/support/race-db-url";
import { raceSession } from "@/lib/__tests__/support/race-session-double";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());

vi.hoisted(() => {
  if (process.env.RUN_CONCURRENCY_RACE_TESTS === "1" && process.env.CONCURRENCY_RACE_DATABASE_URL) {
    process.env.DATABASE_URL = process.env.CONCURRENCY_RACE_DATABASE_URL;
  }
});

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const P = "race-4299-doors";
const ORGANISER_ID = `${P}-organiser`;
const JOINER_ID = `${P}-joiner`;
const OFFICER_ID = `${P}-officer`;
const LODGE_ID = `${P}-lodge`;
const SEASON_ID = `${P}-season`;
const ORGANISER_BOOKING_ID = `${P}-organiser-booking`;
const BOOKING_ID = `${P}-place`;
const GUEST_ID = `${P}-guest`;
const GROUP_ID = `${P}-group`;
const COMBINED_INVOICE_ID = `${P}-combined`;
const RATE = 5_000;
const D = (day: string) => new Date(`${day}T00:00:00.000Z`);

let prisma: PrismaClient;
let batchService: typeof import("@/lib/booking-batch-modification-service");
let dateService: typeof import("@/lib/booking-date-modification-service");
let clubTimeServer: typeof import("@/lib/club-time/server");
let guestsRoute: typeof import("@/app/api/bookings/[id]/guests/route");
let syncCash: (typeof import("@/lib/organiser-extra-receipt"))["syncOrganiserExtraInvoiceCash"];
const pendingXeroWork: Promise<unknown>[] = [];
let restoreXeroQueue: (() => void) | undefined;

async function drainXeroWork(): Promise<void> {
  while (pendingXeroWork.length > 0) await Promise.allSettled(pendingXeroWork.splice(0));
}

async function clean(): Promise<void> {
  await drainXeroWork();
  const modifications = await prisma.bookingModification.findMany({ where: { bookingId: BOOKING_ID }, select: { id: true } });
  const localIds = [BOOKING_ID, ...modifications.map((row) => row.id)];
  await prisma.xeroSyncOperation.deleteMany({ where: { localId: { in: localIds } } });
  await prisma.xeroObjectLink.deleteMany({ where: { localId: { in: localIds } } });
  await prisma.auditLog.deleteMany({ where: { OR: [{ targetId: BOOKING_ID }, { memberId: { in: [JOINER_ID, OFFICER_ID] } }, { actorMemberId: { in: [JOINER_ID, OFFICER_ID] } }, { subjectMemberId: JOINER_ID }] } });
  await prisma.paymentRecoveryOperation.deleteMany({ where: { bookingId: BOOKING_ID } });
  // #4627: the doors post journal batches bridged to these lines; release them first.
  await releaseBookingJournalForTeardown(prisma, [BOOKING_ID]);
  await prisma.bookingLedgerLine.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.bookingEvent.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.manualRefundTask.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.bookingModification.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.hostingCoverageReevaluation.deleteMany({ where: { memberId: { in: [JOINER_ID, ORGANISER_ID] } } });
  await prisma.hostingCoverageIncident.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.bedAllocation.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.paymentTransaction.deleteMany({ where: { payment: { bookingId: BOOKING_ID } } });
  await prisma.payment.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.bookingGuestNight.deleteMany({ where: { bookingGuest: { bookingId: BOOKING_ID } } });
  await prisma.bookingGuest.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.booking.deleteMany({ where: { id: BOOKING_ID } });
}

/** A $100 two-night place in a group its organiser settled by Internet Banking. */
async function seedPlace(): Promise<void> {
  await prisma.booking.create({
    data: {
      id: BOOKING_ID, memberId: JOINER_ID, lodgeId: LODGE_ID, checkIn: D("2026-08-10"), checkOut: D("2026-08-12"), status: "PAID",
      totalPriceCents: 2 * RATE, finalPriceCents: 2 * RATE, hasNonMembers: true, parentBookingId: ORGANISER_BOOKING_ID, organiserSettled: true,
    },
  });
  await prisma.bookingGuest.create({
    data: {
      id: GUEST_ID, bookingId: BOOKING_ID, firstName: "Guest", lastName: "Joiner", ageTier: "ADULT", isMember: false,
      stayStart: D("2026-08-10"), stayEnd: D("2026-08-12"), priceCents: 2 * RATE,
      nights: { create: ["2026-08-10", "2026-08-11"].map((day) => ({ stayDate: D(day), priceCents: RATE, priceSource: "SOLD" as const })) },
    },
  });
  for (const day of ["2026-08-10", "2026-08-11"]) {
    await prisma.bookingLedgerLine.create({
      data: {
        bookingId: BOOKING_ID, side: "CHARGE", kind: "GUEST_NIGHT", sign: 1, quantity: 1, unitCents: RATE, amountCents: RATE,
        bookingGuestId: GUEST_ID, nightStart: D(day), nightEndExclusive: new Date(D(day).getTime() + 86_400_000), ageTier: "ADULT",
        guestNames: ["Guest Joiner"], anchorKind: "CONFIRMATION", anchorId: BOOKING_ID, narration: "race 4299 confirmation", lodgeId: LODGE_ID,
        postingKey: `${P}-confirm-${day}`,
      },
    });
  }
  await prisma.payment.create({ data: { bookingId: BOOKING_ID, amountCents: 2 * RATE, source: "INTERNET_BANKING", status: "SUCCEEDED" } });
}

/** What every increase must leave behind: one organiser invoice, no joiner ask, no primary update. */
async function expectOrganiserBilledOnce(result: { additionalAmountCents: number; billedToOrganiserCents: number; priceDiffCents: number; changeFeeCents?: number }) {
  await drainXeroWork();
  const netCents = result.priceDiffCents + (result.changeFeeCents ?? 0);
  expect(netCents).toBeGreaterThan(0);
  expect(result.additionalAmountCents).toBe(0);
  expect(result.billedToOrganiserCents).toBe(netCents);
  const [modification] = await prisma.bookingModification.findMany({ where: { bookingId: BOOKING_ID } });
  const invoices = await prisma.xeroSyncOperation.findMany({ where: { localModel: "BookingModification", localId: modification!.id, queueType: "SUPPLEMENTARY_INVOICE" } });
  expect(invoices).toHaveLength(1);
  const payment = await prisma.payment.findUniqueOrThrow({ where: { bookingId: BOOKING_ID } });
  expect(payment.additionalAmountCents).toBe(0);
  expect(payment.additionalPaymentStatus).toBeNull();
  expect(await prisma.paymentRecoveryOperation.count({ where: { bookingId: BOOKING_ID } })).toBe(0);
  expect(await prisma.manualRefundTask.count({ where: { bookingId: BOOKING_ID } })).toBe(0);
  expect(await prisma.xeroSyncOperation.count({ where: { localId: { in: [BOOKING_ID, modification!.id] }, entityType: "INVOICE", operationType: "UPDATE" } })).toBe(0);
}

(RUN ? describe : describe.skip)(
  "#4299 F1: an increase on an organiser-paid bank place bills the organiser once and asks the joiner nothing - real PostgreSQL",
  { timeout: 60_000 },
  () => {
    beforeAll(async () => {
      assertSafeRaceDbUrl(RACE_DB_URL, "organiser extra doors");
      ({ prisma } = (await import("@/lib/prisma")) as unknown as { prisma: PrismaClient });
      batchService = await import("@/lib/booking-batch-modification-service");
      dateService = await import("@/lib/booking-date-modification-service");
      clubTimeServer = await import("@/lib/club-time/server");
      guestsRoute = await import("@/app/api/bookings/[id]/guests/route");
      ({ syncOrganiserExtraInvoiceCash: syncCash } = await import("@/lib/organiser-extra-receipt"));
      const xeroQueue = await import("@/lib/xero-booking-edit-settlement");
      const queue = xeroQueue.queueXeroBookingEditSettlement;
      const spy = vi.spyOn(xeroQueue, "queueXeroBookingEditSettlement").mockImplementation((input) => {
        const pending = queue(input);
        if (input.bookingId === BOOKING_ID) pendingXeroWork.push(pending);
        return pending;
      });
      restoreXeroQueue = () => spy.mockRestore();

      await clean();
      await prisma.groupBookingSettlement.deleteMany({ where: { groupBookingId: GROUP_ID } });
      await prisma.groupBooking.deleteMany({ where: { id: GROUP_ID } });
      await prisma.booking.deleteMany({ where: { id: ORGANISER_BOOKING_ID } });
      await prisma.membershipTypeSeasonRate.deleteMany({ where: { seasonId: SEASON_ID } });
      await prisma.season.deleteMany({ where: { id: SEASON_ID } });
      await prisma.cancellationPolicy.deleteMany({ where: { lodgeId: LODGE_ID } });
      await prisma.lodgeSettings.deleteMany({ where: { id: LODGE_ID } });
      await prisma.lodge.deleteMany({ where: { id: LODGE_ID } });
      await prisma.memberAccessRole.deleteMany({ where: { memberId: OFFICER_ID } });
      await prisma.member.deleteMany({ where: { id: { in: [ORGANISER_ID, JOINER_ID, OFFICER_ID] } } });

      for (const [id, role, firstName] of [[ORGANISER_ID, Role.USER, "Organiser"], [JOINER_ID, Role.USER, "Joiner"], [OFFICER_ID, Role.ADMIN, "Officer"]] as const) {
        await prisma.member.create({ data: { id, email: `${id}@example.invalid`, passwordHash: "not-a-real-password", firstName, lastName: "Proof", ageTier: "ADULT", canLogin: true, role } });
      }
      await prisma.memberAccessRole.create({ data: { memberId: OFFICER_ID, role: "ADMIN" } });
      await prisma.lodge.create({ data: { id: LODGE_ID, name: "Race 4299 Doors Lodge", slug: P } });
      await prisma.lodgeSettings.create({ data: { id: LODGE_ID, lodgeId: LODGE_ID, capacity: 20 } });
      await prisma.cancellationPolicy.create({ data: { lodgeId: LODGE_ID, daysBeforeStay: 0, refundPercentage: 50, creditRefundPercentage: 50 } });
      const nonMember = await prisma.membershipType.findUniqueOrThrow({ where: { key: "NON_MEMBER" } });
      await prisma.season.create({
        data: {
          id: SEASON_ID, name: "Race 4299 season", type: "WINTER", startDate: D("2026-06-01"), endDate: D("2026-09-30"), active: true, lodgeId: LODGE_ID,
          membershipTypeRates: { create: [
            { membershipTypeId: nonMember.id, ageTier: "ADULT", pricePerNightCents: RATE },
            { membershipTypeId: nonMember.id, ageTier: null, pricePerNightCents: RATE },
          ] },
        },
      });
      await prisma.booking.create({ data: { id: ORGANISER_BOOKING_ID, memberId: ORGANISER_ID, lodgeId: LODGE_ID, checkIn: D("2026-08-10"), checkOut: D("2026-08-12"), status: "PAID", totalPriceCents: 2 * RATE, finalPriceCents: 2 * RATE } });
      await prisma.groupBooking.create({ data: { id: GROUP_ID, organiserBookingId: ORGANISER_BOOKING_ID, organiserMemberId: ORGANISER_ID, joinCode: P, paymentMode: "ORGANISER_PAYS" } });
      await prisma.groupBookingSettlement.create({ data: { groupBookingId: GROUP_ID, amountCents: 4 * RATE, source: "INTERNET_BANKING", status: "SUCCEEDED", xeroInvoiceId: COMBINED_INVOICE_ID } });
    }, 120_000);

    beforeEach(async () => {
      await clean();
      await seedPlace();
    });

    afterAll(async () => {
      try {
        if (!prisma) return;
        await clean();
        await prisma.groupBookingSettlement.deleteMany({ where: { groupBookingId: GROUP_ID } });
        await prisma.groupBooking.deleteMany({ where: { id: GROUP_ID } });
        await prisma.booking.deleteMany({ where: { id: ORGANISER_BOOKING_ID } });
        await prisma.membershipTypeSeasonRate.deleteMany({ where: { seasonId: SEASON_ID } });
        await prisma.season.deleteMany({ where: { id: SEASON_ID } });
        await prisma.cancellationPolicy.deleteMany({ where: { lodgeId: LODGE_ID } });
        await prisma.lodgeSettings.deleteMany({ where: { id: LODGE_ID } });
        await prisma.lodge.deleteMany({ where: { id: LODGE_ID } });
        await prisma.memberAccessRole.deleteMany({ where: { memberId: OFFICER_ID } });
        await prisma.member.deleteMany({ where: { id: { in: [ORGANISER_ID, JOINER_ID, OFFICER_ID] } } });
      } finally {
        restoreXeroQueue?.();
      }
    });

    it("batch edit: an extension bills the organiser once and asks the joiner nothing", async () => {
      const result = await batchService.modifyBookingBatch({
        bookingId: BOOKING_ID,
        actor: { id: OFFICER_ID, role: Role.ADMIN },
        input: { checkOut: "2026-08-13" } as never,
        ipAddress: "127.0.0.1",
        todayAtClub: (await clubTimeServer.clubTime()).today(),
        format: CLUB_FORMAT_TEST,
      });
      await expectOrganiserBilledOnce(result);
    });

    it("date change: an extension bills the organiser once and asks the joiner nothing", async () => {
      const result = await dateService.modifyBookingDates({
        bookingId: BOOKING_ID,
        actor: { id: OFFICER_ID, role: Role.ADMIN },
        input: { checkIn: "2026-08-10", checkOut: "2026-08-13" } as never,
        ipAddress: "127.0.0.1",
      });
      await expectOrganiserBilledOnce(result);
    });

    it("a reduction nets the unpaid extra first and binds the paid part's refund to the organiser's hand-back", async () => {
      // An earlier +$50 change with a $10 fee, invoiced to the organiser, $20 of it paid.
      const increase = await prisma.bookingModification.create({ data: { bookingId: BOOKING_ID, memberId: OFFICER_ID, modificationType: "DATE_CHANGE",
        previousData: {}, newData: {}, priceDiffCents: 5_000, changeFeeCents: 1_000 } });
      await prisma.payment.update({ where: { bookingId: BOOKING_ID }, data: { changeFeeCents: 1_000 } });
      await prisma.xeroObjectLink.create({ data: { localModel: "BookingModification", localId: increase.id, xeroObjectType: "INVOICE", xeroObjectId: `${P}-extra`,
        role: "SUPPLEMENTARY_INVOICE", metadata: { organiserBilling: true, priceDiffCents: 5_000, changeFeeCents: 1_000 } } });
      await syncCash({ invoiceID: `${P}-extra`, amountPaid: 20, amountDue: 40, total: 60 });

      // One night ($50) comes off: $40 waives the unpaid extra, the other $10 is paid extra price refunded at 50%.
      const result = await dateService.modifyBookingDates({
        bookingId: BOOKING_ID,
        actor: { id: OFFICER_ID, role: Role.ADMIN },
        input: { checkIn: "2026-08-10", checkOut: "2026-08-11" } as never,
        ipAddress: "127.0.0.1",
      });
      await drainXeroWork();
      expect(result.refundAmountCents).toBe(500);
      const task = await prisma.manualRefundTask.findFirstOrThrow({ where: { bookingId: BOOKING_ID } });
      expect(task.amountCents).toBe(500);
      const plans = (await prisma.xeroSyncOperation.findMany({ where: { localId: BOOKING_ID, queueType: "ORGANISER_EXTRA_ADJUSTMENT" } }))
        .map((row) => ({ status: row.status, payload: row.requestPayload as { purpose: string; amountCents: number; handBackTaskId?: string } }));
      expect(plans.filter((row) => row.payload.purpose === "waive").map((row) => [row.status, row.payload.amountCents])).toEqual([["PENDING", 4_000]]);
      expect(plans.filter((row) => row.payload.purpose === "refund").map((row) => [row.status, row.payload.amountCents, row.payload.handBackTaskId]))
        .toEqual([["WAITING_PAYMENT", 500, task.id]]);
    });

    it("S2: a reduction sized wholly against the unpaid extra freezes the policy's 50%, not 100%, for cash that races its waiver", async () => {
      // +$50 with a $10 fee invoiced to the organiser, $10 of it paid: $50 unpaid.
      const increase = await prisma.bookingModification.create({ data: { bookingId: BOOKING_ID, memberId: OFFICER_ID, modificationType: "DATE_CHANGE",
        previousData: {}, newData: {}, priceDiffCents: 5_000, changeFeeCents: 1_000 } });
      await prisma.payment.update({ where: { bookingId: BOOKING_ID }, data: { changeFeeCents: 1_000 } });
      await prisma.xeroObjectLink.create({ data: { localModel: "BookingModification", localId: increase.id, xeroObjectType: "INVOICE", xeroObjectId: `${P}-extra`,
        role: "SUPPLEMENTARY_INVOICE", metadata: { organiserBilling: true, priceDiffCents: 5_000, changeFeeCents: 1_000 } } });
      await syncCash({ invoiceID: `${P}-extra`, amountPaid: 10, amountDue: 50, total: 60 });

      // One night ($50) comes off, all of it against the unpaid extra: no cash basis, so no settlement options.
      const result = await dateService.modifyBookingDates({
        bookingId: BOOKING_ID,
        actor: { id: OFFICER_ID, role: Role.ADMIN },
        input: { checkIn: "2026-08-10", checkOut: "2026-08-11" } as never,
        ipAddress: "127.0.0.1",
      });
      await drainXeroWork();
      expect(result.refundAmountCents).toBe(0);
      const plans = (await prisma.xeroSyncOperation.findMany({ where: { localId: BOOKING_ID, queueType: "ORGANISER_EXTRA_ADJUSTMENT" } }))
        .map((row) => row.requestPayload as { purpose: string; amountCents: number; refundPercentage: number });
      // The edit's own tier is frozen on the waiver, so cash racing it is refunded at 50%.
      expect(plans.map((row) => [row.purpose, row.amountCents, row.refundPercentage])).toEqual([["waive", 5_000, 50]]);
    });

    it("N2 control: a reversal of extra cash nothing was refunded from unwinds the receipt and raises no review", async () => {
      const increase = await prisma.bookingModification.create({ data: { bookingId: BOOKING_ID, memberId: OFFICER_ID, modificationType: "DATE_CHANGE",
        previousData: {}, newData: {}, priceDiffCents: 5_000, changeFeeCents: 1_000 } });
      await prisma.xeroObjectLink.create({ data: { localModel: "BookingModification", localId: increase.id, xeroObjectType: "INVOICE", xeroObjectId: `${P}-extra`,
        role: "SUPPLEMENTARY_INVOICE", metadata: { organiserBilling: true, priceDiffCents: 5_000, changeFeeCents: 1_000 } } });
      await syncCash({ invoiceID: `${P}-extra`, amountPaid: 20, amountDue: 40, total: 60 });
      const before = await prisma.payment.findUniqueOrThrow({ where: { bookingId: BOOKING_ID } });
      await syncCash({ invoiceID: `${P}-extra`, amountPaid: 5, amountDue: 55, total: 60 });
      expect(await prisma.xeroSyncOperation.count({ where: { localId: { in: [BOOKING_ID, increase.id] }, entityType: "REVIEW" } })).toBe(0);
      expect((await prisma.payment.findUniqueOrThrow({ where: { bookingId: BOOKING_ID } })).amountCents).toBe(before.amountCents - 1_500);
    });

    describe("M6a extra receipt journal", () => {
      const invoiceId = `${P}-journal-extra`;
      const context = memberMoneyTestContext();
      const booking = { bookingId: BOOKING_ID, lodgeId: LODGE_ID };
      const debtor = { kind: "MEMBER" as const, memberId: JOINER_ID };
      const invoice = (cents: number) => ({ invoiceID: invoiceId, amountPaid: cents / 100, amountDue: (20_000 - cents) / 100, total: 200 });
      const rows = () => prisma.paymentTransaction.findMany({ where: { payment: { bookingId: BOOKING_ID }, reason: ORGANISER_EXTRA_RECEIPT_REASON }, orderBy: [...LEDGER_ROWS_OLDEST_FIRST] });
      const journal = (key: string) => prisma.memberMoneyEvent.findUniqueOrThrow({ where: { eventKey: key }, include: { journal: { include: { reversedBy: true, lines: true, applications: true } } } });
      const receipt = (id: string) => journal(memberMoneyEventKeys.organiserExtraReceipt(id));
      const totals = () => prisma.$transaction(async (tx) => memberMoneyApplicationTotals(await readMemberMoneyApplicationState(tx, BOOKING_ID)));
      async function active(chargeCents = 10_000) {
        await prisma.$transaction((tx) => postMemberMoneyEvent(tx, context, {
          kind: "CHARGE", eventKey: memberMoneyEventKeys.bookingCharge(BOOKING_ID), origin: "APP",
          source: { kind: "BOOKING", id: BOOKING_ID, version: "test" }, reason: "Synthetic R01 for extra receipt",
          obligations: [{ key: memberMoneyEventKeys.bookingCharge(BOOKING_ID), kind: "CHARGE", debtor, faceCents: chargeCents, evidence: {} }],
          legs: [
            { type: "amount", account: "MEMBER_RECEIVABLE", side: "DEBIT", amountCents: chargeCents, booking, debtor, obligationKey: memberMoneyEventKeys.bookingCharge(BOOKING_ID), evidence: {} },
            { type: "revenue", account: "BOOKING_REVENUE", side: "CREDIT", grossCents: chargeCents, booking, chargeIdentity: `${BOOKING_ID}:extra-test`, taxAnchorDate: MEMBER_MONEY_TEST_TAX_ANCHOR, evidence: {} },
          ],
        }));
        const modification = await prisma.bookingModification.create({ data: { bookingId: BOOKING_ID, memberId: OFFICER_ID, modificationType: "DATE_CHANGE", previousData: {}, newData: {}, priceDiffCents: 20_000 } });
        await prisma.xeroObjectLink.create({ data: { localModel: "BookingModification", localId: modification.id, xeroObjectType: "INVOICE", xeroObjectId: invoiceId, role: "SUPPLEMENTARY_INVOICE", metadata: { organiserBilling: true, priceDiffCents: 20_000, changeFeeCents: 0 } } });
      }
      async function fundRefund(id: string) {
        const credit = (await receipt(id)).journal!.lines.find((l) => l.account === "MEMBER_RECEIVABLE")!;
        const key = memberMoneyEventKeys.refundObligation("hand-back", `${id}-refund`);
        await prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
          await postMemberMoneyEvent(tx, context, { kind: "REFUND_OBLIGATION", eventKey: key, origin: "APP", source: { kind: "PROVIDER_FACT", id, version: "test-refund" }, reason: "Refund funded from extra receipt",
            obligations: [{ key, kind: "REFUND", debtor, faceCents: 500, evidence: {} }],
            legs: [
              { type: "amount", account: "MEMBER_RECEIVABLE", side: "DEBIT", amountCents: 500, debtor, booking, evidence: {} },
              { type: "amount", account: "REFUND_PAYABLE", side: "CREDIT", amountCents: 500, debtor, obligationKey: key, booking, evidence: {} },
            ], applications: [{ key: `${key}:fund`, source: { lineId: credit.id }, obligationKey: key, amountCents: 500 }],
          });
        });
        return key;
      }
      const post = (transactionIds: string[], failedTransactionIds: string[] = [], invoiceID = invoiceId) => prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
        return postOrganiserExtraReceipts(tx, context, { paymentId: (await tx.payment.findUniqueOrThrow({ where: { bookingId: BOOKING_ID } })).id, transactionIds, failedTransactionIds, invoice: { invoiceID } });
      });

      it("posts a positive delta once, caps collection, preserves the bridge and dates from the single Xero payment", async () => {
        await active(3_000);
        const body = { ...invoice(10_000), payments: [{ paymentID: `${P}-provider-payment`, amount: 100, date: "2026-06-29" }] };
        await syncCash(body);
        const [row] = await rows();
        const first = await receipt(row!.id);
        expect(first.journal!.lines.filter((l) => l.account === "BANK").map((l) => l.amountCents)).toEqual([10_000]);
        expect(first.effectiveDate.toISOString().slice(0, 10)).toBe("2026-06-29");
        expect(first.effectiveAt.toISOString()).toBe("2026-06-28T12:00:00.000Z");
        expect(first.journal!.lines[0]!.evidence).toMatchObject({ datedBy: "source-date", xeroPaymentId: `${P}-provider-payment` });
        expect((await totals()).collected).toBe(3_000);
        expect(await prisma.memberMoneySourceLink.count({ where: { journalId: first.journal!.id, bookingLedgerLineId: { not: null } } })).toBe(1);
        await syncCash(body);
        expect(await rows()).toHaveLength(1);
        expect((await receipt(row!.id)).journal!.id).toBe(first.journal!.id);
        expect((await totals()).collected).toBe(3_000);
      });

      it("reverses collection then receipt for 100 to 60, bridges the reversal and collects the surviving row once", async () => {
        await active();
        await syncCash(invoice(10_000));
        const [old] = await rows();
        await syncCash(invoice(6_000));
        const [failed, survivor] = await rows();
        expect([failed!.id, failed!.status, survivor!.amountCents]).toEqual([old!.id, "FAILED", 6_000]);
        expect((await receipt(old!.id)).journal!.reversedBy).not.toBeNull();
        expect((await journal(memberMoneyEventKeys.collect(memberMoneyEventKeys.organiserExtraReceipt(old!.id)))).journal!.reversedBy).not.toBeNull();
        const reversal = await prisma.bookingLedgerLine.findFirstOrThrow({ where: { bookingId: BOOKING_ID, anchorId: old!.id, reversesLineId: { not: null } } });
        expect(await prisma.memberMoneySourceLink.count({ where: { bookingLedgerLineId: reversal.id } })).toBe(1);
        expect((await receipt(survivor!.id)).journal!.reversedBy).toBeNull();
        expect((await totals()).collected).toBe(6_000);
        await syncCash(invoice(6_000));
        expect(await rows()).toHaveLength(2);
        expect((await totals()).collected).toBe(6_000);
      });

      it("keeps refund-funded cash and suppresses this reversal's replacement, but posts a later independent positive delta", async () => {
        await active(1_000);
        await syncCash(invoice(10_000));
        const [old] = await rows();
        await fundRefund(old!.id);
        await syncCash(invoice(6_000));
        const [, suppressed] = await rows();
        expect((await receipt(old!.id)).journal!.reversedBy).toBeNull();
        expect(await prisma.memberMoneyEvent.count({ where: { eventKey: memberMoneyEventKeys.organiserExtraReceipt(suppressed!.id) } })).toBe(0);
        await syncCash(invoice(8_000));
        const later = (await rows())[2]!;
        expect(later.amountCents).toBe(2_000);
        expect((await receipt(later.id)).journal!.lines.find((l) => l.account === "BANK")!.amountCents).toBe(2_000);
      });

      it("funded, then funding withdrawn, then replay with unchanged cash: reverses the kept receipt and receipts the survivor exactly once", async () => {
        await active(1_000);
        await syncCash(invoice(10_000));
        const [old] = await rows();
        const refundKey = await fundRefund(old!.id);
        await syncCash(invoice(6_000));
        const [, survivor] = await rows();
        const survivorKey = memberMoneyEventKeys.organiserExtraReceipt(survivor!.id);
        // Unchanged cash while the refund still draws on the kept receipt: nothing moves.
        await syncCash(invoice(6_000));
        expect((await receipt(old!.id)).journal!.reversedBy).toBeNull();
        expect(await prisma.memberMoneyEvent.count({ where: { eventKey: survivorKey } })).toBe(0);
        // The hand-back is withdrawn: its refund debt reverses, and with it the funding it took from the receipt.
        const refund = await journal(refundKey);
        await prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
          await reverseMemberMoneyJournal(tx, context, { reversesJournalId: refund.journal!.id, origin: "APP",
            source: { kind: "PROVIDER_FACT", id: old!.id, version: "test-refund-withdrawn" }, reason: "Hand-back withdrawn" });
        });
        await syncCash(invoice(6_000));
        expect(await rows()).toHaveLength(2);
        expect((await receipt(old!.id)).journal!.reversedBy).not.toBeNull();
        const posted = await receipt(survivor!.id);
        expect(posted.journal!.reversedBy).toBeNull();
        expect(posted.journal!.lines.map((l) => [l.account, l.side, l.amountCents]).sort()).toEqual([["BANK", "DEBIT", 6_000], ["MEMBER_RECEIVABLE", "CREDIT", 6_000]]);
        expect(await prisma.memberMoneySourceLink.count({ where: { journalId: posted.journal!.id, bookingLedgerLineId: { not: null } } })).toBe(1);
        expect((await totals()).collected).toBe(1_000);
        const events = () => prisma.memberMoneyEvent.count({ where: { eventKey: { in: [survivorKey, memberMoneyEventKeys.collect(survivorKey)] } } });
        expect(await events()).toBe(2);
        const journals = await prisma.memberMoneyJournal.count();
        await syncCash(invoice(6_000));
        expect(await rows()).toHaveLength(2);
        expect((await receipt(survivor!.id)).journal!.id).toBe(posted.journal!.id);
        expect(await prisma.memberMoneyJournal.count()).toBe(journals);
        expect((await totals()).collected).toBe(1_000);
      });

      it("reverses other unfunded rows even when a funded row in the same delta must be kept", async () => {
        await active(1_000);
        await syncCash(invoice(6_000));
        await syncCash(invoice(10_000));
        const [unfunded, funded] = await rows();
        await fundRefund(funded!.id);
        await syncCash(invoice(0));
        expect((await receipt(unfunded!.id)).journal!.reversedBy).not.toBeNull();
        expect((await receipt(funded!.id)).journal!.reversedBy).toBeNull();
        expect((await totals()).collected).toBe(0);
      });

      it("keeps a failed receipt with no legacy reversal, suppresses its replacement, and still reverses another row", async () => {
        await active();
        await syncCash(invoice(4_000));
        await syncCash(invoice(8_000));
        const [unfunded, gap] = await rows();
        const paymentId = unfunded!.paymentId;
        await prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
          await tx.paymentTransaction.update({ where: { id: unfunded!.id }, data: { status: "FAILED" } });
          await syncBookingLedgerSettlements({ paymentId, store: tx });
          // Emulate an older census gap: this failed row has no legacy reversal yet.
          await tx.paymentTransaction.update({ where: { id: gap!.id }, data: { status: "FAILED" } });
        });
        const replacement = await prisma.paymentTransaction.create({ data: { paymentId, source: "INTERNET_BANKING", kind: "ADDITIONAL", status: "SUCCEEDED", amountCents: 2_000, xeroInvoiceId: invoiceId, reason: ORGANISER_EXTRA_RECEIPT_REASON } });
        // Supply a legacy positive line without filling the failed row's reversal gap.
        const original = await prisma.bookingLedgerLine.findFirstOrThrow({ where: { bookingId: BOOKING_ID, anchorId: gap!.id, reversesLineId: null } });
        await prisma.bookingLedgerLine.create({ data: { ...original, id: undefined, anchorId: replacement.id, postingKey: `${replacement.id}:gap`, amountCents: 2_000, unitCents: 2_000 } });
        await post([replacement.id], [unfunded!.id, gap!.id]);
        expect((await receipt(unfunded!.id)).journal!.reversedBy).not.toBeNull();
        expect((await receipt(gap!.id)).journal!.reversedBy).toBeNull();
        expect(await prisma.memberMoneyEvent.count({ where: { eventKey: memberMoneyEventKeys.organiserExtraReceipt(replacement.id) } })).toBe(0);
      });

      it("reverses a pre-M6a M4b receipt and its collection", async () => {
        await active();
        const payment = await prisma.payment.findUniqueOrThrow({ where: { bookingId: BOOKING_ID } });
        const row = await prisma.paymentTransaction.create({ data: { paymentId: payment.id, source: "INTERNET_BANKING", kind: "ADDITIONAL", status: "SUCCEEDED", amountCents: 5_000, reason: ORGANISER_EXTRA_RECEIPT_REASON, xeroInvoiceId: invoiceId } });
        await prisma.payment.update({ where: { id: payment.id }, data: { amountCents: { increment: 5_000 } } });
        await prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
          await syncBookingLedgerSettlements({ paymentId: payment.id, store: tx });
          const line = await tx.bookingLedgerLine.findFirstOrThrow({ where: { bookingId: BOOKING_ID, anchorId: row.id, kind: "BANK_RECEIPT" } });
          const eventKey = memberMoneyEventKeys.receipt(row.id, line.id);
          const posted = await postMemberMoneyEvent(tx, context, { kind: "RECEIPT", eventKey, origin: "XERO", source: { kind: "PAYMENT", id: row.id, version: line.id }, reason: "Pre-M6a receipt",
            legs: [
              { type: "amount", account: "BANK", side: "DEBIT", amountCents: 5_000, booking, evidence: {} },
              { type: "amount", account: "MEMBER_RECEIVABLE", side: "CREDIT", amountCents: 5_000, booking, debtor, evidence: {} },
            ] });
          const sourceLine = await tx.memberMoneyLine.findFirstOrThrow({ where: { journalId: posted.journalId, account: "MEMBER_RECEIVABLE" } });
          await collectReceiptCredit(tx, context, { booking, debtor, eventKey, eventId: posted.eventId, sourceLine, collectKey: memberMoneyEventKeys.collect(eventKey), source: { kind: "PAYMENT", id: row.id, version: line.id }, applicationId: row.id });
        });
        const line = await prisma.bookingLedgerLine.findFirstOrThrow({ where: { anchorId: row.id, kind: "BANK_RECEIPT", reversesLineId: null } });
        await prisma.groupBookingJoin.create({ data: { groupBookingId: GROUP_ID, bookingId: BOOKING_ID } });
        const settlement = await prisma.groupBookingSettlement.findUniqueOrThrow({ where: { groupBookingId: GROUP_ID } });
        const findings = await prisma.$transaction((tx) => readGroupSettlementCensus(tx, settlement.id));
        expect(findings.filter((finding) => finding.bookingId === BOOKING_ID)).toEqual([
          { settlementId: settlement.id, bookingId: BOOKING_ID, identity: row.id, kind: "EXTRA_RECEIPT_UNDER_OLD_KEY", cents: 5_000 },
        ]);
        await syncCash(invoice(0));
        const key = memberMoneyEventKeys.receipt(row.id, line.id);
        expect((await journal(key)).journal!.reversedBy).not.toBeNull();
        expect((await journal(memberMoneyEventKeys.collect(key))).journal!.reversedBy).not.toBeNull();
        expect((await totals()).collected).toBe(0);
      });

      it("reverses a failed row recorded under both keys without reusing a source identity", async () => {
        await active();
        await syncCash(invoice(5_000));
        const [row] = await rows();
        const line = await prisma.bookingLedgerLine.findFirstOrThrow({ where: { anchorId: row!.id, kind: "BANK_RECEIPT", reversesLineId: null } });
        const old = memberMoneyEventKeys.receipt(row!.id, line.id);
        await prisma.$transaction((tx) => postMemberMoneyEvent(tx, context, { kind: "RECEIPT", eventKey: old, origin: "XERO", source: { kind: "PAYMENT", id: row!.id, version: line.id }, reason: "Duplicate pre-M6a receipt",
          legs: [
            { type: "amount", account: "BANK", side: "DEBIT", amountCents: 5_000, booking, evidence: {} },
            { type: "amount", account: "MEMBER_RECEIVABLE", side: "CREDIT", amountCents: 5_000, booking, debtor, evidence: {} },
          ] }));
        await syncCash(invoice(0));
        expect((await journal(old)).journal!.reversedBy).not.toBeNull();
        expect((await receipt(row!.id)).journal!.reversedBy).not.toBeNull();
        expect((await totals()).collected).toBe(0);
      });

      it("rolls back the real cash sync when the journal store refuses", async () => {
        await active();
        const before = await prisma.payment.findUniqueOrThrow({ where: { bookingId: BOOKING_ID } });
        const store = await import("@/lib/member-money/internal/store");
        const refusal = vi.spyOn(store, "writeMemberMoneyBatch").mockRejectedValueOnce(new Error("forced store refusal"));
        try {
          await expect(syncCash(invoice(5_000))).rejects.toThrow("forced store refusal");
        } finally { refusal.mockRestore(); }
        expect(await rows()).toHaveLength(0);
        expect((await prisma.payment.findUniqueOrThrow({ where: { id: before.id } })).amountCents).toBe(before.amountCents);
        expect(await prisma.bookingLedgerLine.count({ where: { bookingId: BOOKING_ID, kind: "BANK_RECEIPT" } })).toBe(0);
        await syncCash(invoice(5_000));
        expect(await rows()).toHaveLength(1);
        expect((await totals()).collected).toBe(5_000);
      });

      it("repairs a receipt missed by a member merge on an empty replay of another invoice", async () => {
        await active();
        await prisma.$transaction(async (tx) => {
          await tx.booking.update({ where: { id: BOOKING_ID }, data: { memberId: ORGANISER_ID } });
          await postMemberMergeTransfer(tx, context, { fromMemberId: JOINER_ID, toMemberId: ORGANISER_ID, actorMemberId: OFFICER_ID });
        });
        const payment = await prisma.payment.findUniqueOrThrow({ where: { bookingId: BOOKING_ID } });
        const row = await prisma.paymentTransaction.create({ data: { paymentId: payment.id, source: "INTERNET_BANKING", kind: "ADDITIONAL", status: "SUCCEEDED", amountCents: 2_000, reason: ORGANISER_EXTRA_RECEIPT_REASON, xeroInvoiceId: invoiceId } });
        const eventKey = memberMoneyEventKeys.organiserExtraReceipt(row.id);
        // The merge snapshot has committed, but the writer had already read the former owner.
        await prisma.$transaction((tx) => postMemberMoneyEvent(tx, context, { kind: "RECEIPT", eventKey, origin: "XERO", source: { kind: "PROVIDER_FACT", id: row.id, version: "stale-owner" }, reason: "Receipt missed by merge snapshot", legs: [
          { type: "amount", account: "BANK", side: "DEBIT", amountCents: 2_000, booking, evidence: {} },
          { type: "amount", account: "MEMBER_RECEIVABLE", side: "CREDIT", amountCents: 2_000, booking, debtor, evidence: {} },
        ] }));
        await post([], [], `${invoiceId}-other`);
        const moved = memberMoneyEventKeys.mergeResidue(JOINER_ID, ORGANISER_ID, eventKey);
        expect((await journal(moved)).journal!.lines.filter((l) => l.account === "MEMBER_RECEIVABLE").map((l) => [l.memberId, l.side, l.amountCents])).toEqual(expect.arrayContaining([[JOINER_ID, "DEBIT", 2_000], [ORGANISER_ID, "CREDIT", 2_000]]));
        await post([], [], `${invoiceId}-other`);
        expect(await prisma.memberMoneyEvent.count({ where: { eventKey: moved } })).toBe(1);
      });

      it("repairs an older M4b receipt and its reversal missed by a member merge, from the door and from the receipt catch-up", async () => {
        await active();
        const payment = await prisma.payment.findUniqueOrThrow({ where: { bookingId: BOOKING_ID } });
        // Each row's receipt sits under the pre-M6a booking-receipt key, posted on the former owner.
        const receipt = async () => {
          const row = await prisma.paymentTransaction.create({ data: { paymentId: payment.id, source: "INTERNET_BANKING", kind: "ADDITIONAL", status: "SUCCEEDED", amountCents: 2_000, reason: ORGANISER_EXTRA_RECEIPT_REASON, xeroInvoiceId: invoiceId } });
          const eventKey = memberMoneyEventKeys.receipt(row.id, `${row.id}-line`);
          const posted = await prisma.$transaction((tx) => postMemberMoneyEvent(tx, context, { kind: "RECEIPT", eventKey, origin: "XERO", source: { kind: "PAYMENT", id: row.id, version: "stale-owner" }, reason: "Pre-M6a receipt missed by merge snapshot", legs: [
            { type: "amount", account: "BANK", side: "DEBIT", amountCents: 2_000, booking, evidence: {} },
            { type: "amount", account: "MEMBER_RECEIVABLE", side: "CREDIT", amountCents: 2_000, booking, debtor, evidence: {} },
          ] }));
          return { row, eventKey, journalId: posted.journalId };
        };
        const reverse = async (posted: Awaited<ReturnType<typeof receipt>>) => {
          await prisma.paymentTransaction.update({ where: { id: posted.row.id }, data: { status: "FAILED" } });
          await prisma.$transaction((tx) => reverseMemberMoneyJournal(tx, context, { reversesJournalId: posted.journalId, origin: "XERO",
            source: { kind: "PAYMENT", id: posted.row.id, version: "stale-reversal" }, reason: "Reverse pre-M6a receipt" }));
          return memberMoneyEventKeys.reversal(posted.journalId);
        };
        const stale = async (reversed: boolean) => {
          const posted = await receipt();
          return [posted.eventKey, ...(reversed ? [await reverse(posted)] : [])];
        };
        // The merge's snapshot nets this receipt; only its later reversal lands on the former owner.
        const netted = await receipt();
        await prisma.$transaction(async (tx) => {
          await tx.booking.update({ where: { id: BOOKING_ID }, data: { memberId: ORGANISER_ID } });
          await postMemberMergeTransfer(tx, context, { fromMemberId: JOINER_ID, toMemberId: ORGANISER_ID, actorMemberId: OFFICER_ID });
        });
        const nettedReversal = await reverse(netted);
        const moved = (keys: string[]) => prisma.memberMoneyEvent.count({ where: { eventKey: { in: keys.map((key) => memberMoneyEventKeys.mergeResidue(JOINER_ID, ORGANISER_ID, key as never)) } } });
        const strays = () => prisma.$transaction((tx) => readMergedDebtorBalances(tx, BOOKING_ID, ORGANISER_ID));
        const byDoor = await stale(true);
        expect((await strays()).get(JOINER_ID)).toBe(2_000);
        await post([], [], `${invoiceId}-other`);
        expect(await moved(byDoor)).toBe(2);
        expect([await moved([netted.eventKey]), await moved([nettedReversal])]).toEqual([0, 1]);
        expect([...(await strays()).values()].every((cents) => cents === 0)).toBe(true);
        const byCatchUp = await stale(false);
        // The booking-receipt hook no longer owns organiser rows: only the catch-up's repair reaches them.
        await prisma.$transaction((tx) => postBookingReceipts(tx, context, { paymentId: payment.id }));
        expect(await moved(byCatchUp)).toBe(0);
        expect((await strays()).get(JOINER_ID)).toBe(-2_000);
        await prisma.$transaction((tx) => postBookingReceipts(tx, context, { paymentId: payment.id, repairExtraResidue: true }));
        expect(await moved(byCatchUp)).toBe(1);
        expect([...(await strays()).values()].every((cents) => cents === 0)).toBe(true);
      });
    });

    it("N3: a reduction with no combined invoice on record saves, and claims no primary invoice the place never has", async () => {
      await prisma.groupBookingSettlement.updateMany({ where: { groupBookingId: GROUP_ID }, data: { xeroInvoiceId: null } });
      try {
        await dateService.modifyBookingDates({
          bookingId: BOOKING_ID,
          actor: { id: OFFICER_ID, role: Role.ADMIN },
          input: { checkIn: "2026-08-10", checkOut: "2026-08-11" } as never,
          ipAddress: "127.0.0.1",
        });
        await drainXeroWork();
        const { recordedPrimaryInvoiceSettlement } = await import("@/lib/booking-primary-invoice-claim");
        const [modification] = await prisma.bookingModification.findMany({ where: { bookingId: BOOKING_ID } });
        expect(modification!.priceDiffCents).toBeLessThan(0);
        expect(recordedPrimaryInvoiceSettlement(modification!.newData)).toBeNull();
      } finally {
        await prisma.groupBookingSettlement.updateMany({ where: { groupBookingId: GROUP_ID }, data: { xeroInvoiceId: COMBINED_INVOICE_ID } });
      }
    });

    it("guest add: an added guest bills the organiser once and asks the joiner nothing", async () => {
      const { NextRequest } = await import("next/server");
      raceSession.current = { user: { id: OFFICER_ID, role: "ADMIN", accessRoles: ["ADMIN"], canLogin: true } };
      try {
        const response = await guestsRoute.POST(
          new NextRequest(`http://localhost/api/bookings/${BOOKING_ID}/guests`, {
            method: "POST",
            body: JSON.stringify({ guests: [{ firstName: "Late", lastName: "Friend", ageTier: "ADULT", isMember: false }], notifyMember: false }),
            headers: { "content-type": "application/json" },
          }),
          { params: Promise.resolve({ id: BOOKING_ID }) },
        );
        const json = await response.json();
        expect(response.status, JSON.stringify(json)).toBe(200);
        await expectOrganiserBilledOnce(json);
      } finally {
        raceSession.current = null;
      }
    });
  },
);
