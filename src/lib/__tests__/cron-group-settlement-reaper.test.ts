import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  BookingEventType,
  BookingStatus,
  GroupBookingPaymentMode,
  PaymentStatus,
} from "@prisma/client";

const mocks = vi.hoisted(() => ({
  releaseLeftBehindJoiners: vi.fn(),
  settlementFindMany: vi.fn(),
  settlementFindUnique: vi.fn(),
  settlementUpdate: vi.fn(),
  bookingFindMany: vi.fn(),
  bookingUpdate: vi.fn(),
  bookingUpdateMany: vi.fn(),
  settlementUpdateMany: vi.fn(),
  groupBookingFindMany: vi.fn(),
  // ALP-1126: the groups whose beds were claimed with no settlement recorded.
  claimedGroupFindMany: vi.fn(),
  claimedGroupFindUnique: vi.fn(),
  lastClaimedFindMany: vi.fn(),
  // ALP-1126: the same question asked before the lock, and the kept group's alert.
  claimedBeforeTheLock: vi.fn(),
  keptGroupFindUnique: vi.fn(),
  settleableFindMany: vi.fn(),
  txExecuteRaw: vi.fn(),
  transaction: vi.fn(),
  cancelPaymentIntent: vi.fn(),
  reconcileBedAllocations: vi.fn(),
  recordBookingEvent: vi.fn(),
  processWaitlistForDates: vi.fn(),
  sendSettlementExpired: vi.fn(),
  sendJoinReleased: vi.fn(),
  sendJoinCancelled: vi.fn(),
  settleGroupBookingOnOrganiserCancel: vi.fn(),
  // #2576 §8: the revert de-confirms a coverage SOURCE, so each released child
  // records a bounded hosting re-evaluation inside the reap transaction and the
  // reaper drains it after commit.
  enqueueOwnHostingCoverage: vi.fn(),
  settleHostingCoverage: vi.fn(),
  // #3642: the combined Internet Banking invoice a released settlement retires.
  abandonInvoice: vi.fn(),
  // #3642: the invoice read in Xero before an Internet Banking release, and the
  // operator alert when it has started being paid.
  readInvoiceState: vi.fn(),
  alertInvoice: vi.fn(),
  loadModuleFlags: vi.fn(),
  // #3635 (C5): the started-stay alert runs for real over these.
  settlementDetailFindUnique: vi.fn(),
  sendAdminPaymentFailureAlert: vi.fn(),
  claimAlertCooldown: vi.fn(),
  deferAlertCooldown: vi.fn(),
  releaseAlertCooldown: vi.fn(),
}));

type BookingRead = { select: { id?: true; groupPlaceSince?: true } };
/** `latestClaimAt` reads the claims' clock on its own; the cancel reads it with the joiner. */
const asksOnlyTheClaim = ({ select }: BookingRead) => Boolean(select.groupPlaceSince && !select.id);

const txClient = {
  $executeRaw: mocks.txExecuteRaw,
  groupBooking: { findUnique: mocks.claimedGroupFindUnique },
  booking: {
    findMany: (args: BookingRead) =>
      asksOnlyTheClaim(args) ? mocks.lastClaimedFindMany(args) : mocks.bookingFindMany(args),
    update: mocks.bookingUpdate,
    updateMany: mocks.bookingUpdateMany,
  },
  groupBookingSettlement: {
    findUnique: mocks.settlementFindUnique,
    update: mocks.settlementUpdate,
    updateMany: mocks.settlementUpdateMany,
  },
};

// #5604: a June club, resolved once per run without touching the process cache.
const yearEnd = vi.hoisted(() => ({ refresh: vi.fn(async () => 6) }));
vi.mock("@/lib/financial-year-server", () => ({ refreshFinancialYearConfig: yearEnd.refresh }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    groupBookingSettlement: {
      findMany: mocks.settlementFindMany,
      findUnique: mocks.settlementDetailFindUnique,
    },
    booking: {
      findMany: (args: BookingRead) =>
        asksOnlyTheClaim(args) ? mocks.claimedBeforeTheLock(args) : mocks.settleableFindMany(args),
    },
    groupBooking: {
      findUniqueOrThrow: mocks.keptGroupFindUnique,
      findMany: (args: { where: { settlement?: unknown } }) =>
        args.where.settlement ? mocks.claimedGroupFindMany(args) : mocks.groupBookingFindMany(args),
    },
    $transaction: mocks.transaction,
  },
}));
vi.mock("@/lib/stripe", () => ({
  cancelPaymentIntentIfCancellable: mocks.cancelPaymentIntent,
}));
vi.mock("@/lib/xero-group-settlement-void-outbox", () => ({
  abandonGroupSettlementInvoiceInTx: mocks.abandonInvoice,
}));
vi.mock("@/lib/xero-group-settlement-invoice-voids", () => ({
  readGroupSettlementInvoiceState: mocks.readInvoiceState,
  describeGroupSettlementInvoiceMoney: () => "$500.00 paid",
}));
// Partial: `admin-modules` (reached through the capacity counter since the
// #3817 one-space rule) reads `normalizeClubModuleSettings` at import time.
vi.mock("@/lib/module-settings", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/module-settings")),
  loadEffectiveModuleFlags: mocks.loadModuleFlags,
}));
// The 24-hour invoice alert is mocked; #3635's once-ever started-stay alert is
// the real one, over a mocked claim store, so its claim rule is exercised.
vi.mock("@/lib/group-settlement-invoice-alerts", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/group-settlement-invoice-alerts")),
  alertGroupSettlementInvoice: mocks.alertInvoice,
}));
vi.mock("@/lib/alert-cooldown", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/alert-cooldown")),
  claimAlertCooldown: mocks.claimAlertCooldown,
  deferAlertCooldown: mocks.deferAlertCooldown,
  releaseAlertCooldown: mocks.releaseAlertCooldown,
}));
// #3635: the started-stay rule reads the club's day in the club's zone.
vi.mock("@/lib/club-time-zone-runtime", () => ({
  readClubTimeZoneOutsideRequest: async () => "Pacific/Auckland",
}));
// #4042: the hand-back alert sweep is proved in group-organiser-hand-back.test.ts; here only that the reaper runs it.
const handBackAlerts = vi.hoisted(() => ({ resendUnsentGroupOrganiserHandBackAlerts: vi.fn<(cutoff: Date, format: unknown) => Promise<number>>(async () => 0) }));
vi.mock("@/lib/group-organiser-hand-back", () => handBackAlerts);
vi.mock("@/lib/group-cancel", () => ({
  settleGroupBookingOnOrganiserCancel:
    mocks.settleGroupBookingOnOrganiserCancel,
}));
vi.mock("@/lib/bed-allocation-lifecycle", () => ({
  reconcileBedAllocationsForBookingWithLodgeLockHeld:
    mocks.reconcileBedAllocations,
}));
vi.mock("@/lib/booking-events", () => ({
  recordBookingEvent: mocks.recordBookingEvent,
}));
vi.mock("@/lib/waitlist", () => ({
  processWaitlistForDates: mocks.processWaitlistForDates,
}));
vi.mock("@/lib/email", () => ({
  sendGroupSettlementExpiredEmail: mocks.sendSettlementExpired,
  sendGroupJoinReleasedEmail: mocks.sendJoinReleased,
  sendGroupJoinCancelledEmail: mocks.sendJoinCancelled,
  sendAdminPaymentFailureAlert: mocks.sendAdminPaymentFailureAlert,
}));
vi.mock("@/lib/logger", () => ({
  default: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));
// #2576 §8. Mocked at the module boundary, the same way every other collaborator in
// this suite is: the reaper's job is to reap, and whether an uncovered booking becomes
// an incident is the hosting suites' subject. What belongs HERE is that the revert
// records the obligation at all — `releaseSettlementChildren` reverts CONFIRMED to
// PAYMENT_PENDING, which takes the child out of
// `HOSTING_COVERAGE_SOURCE_BOOKING_STATUSES`, so a joiner attending as the qualifying
// adult stops counting for every other booking on their account the moment this runs.
// Without the mocks the real seam reads through this suite's narrow fake `tx`, which
// carries no `booking.findUnique` and no policy delegate, and the whole reap
// transaction throws — which is how this suite caught the change in the first place.
vi.mock("@/lib/adult-member-hosting-review", () => ({
  enqueueOwnHostingCoverageReevaluation: mocks.enqueueOwnHostingCoverage,
}));
vi.mock("@/lib/adult-member-hosting-coverage-drain", () => ({
  settleHostingCoverageAfterCommit: mocks.settleHostingCoverage,
}));
// #3672: the paid-group self-heal is its own module's subject
// (`group-late-joiner.test.ts`); here the reaper only has to run it and report.
vi.mock("@/lib/group-late-joiner", () => ({
  releaseJoinersLeftBehindPaidSettlements: mocks.releaseLeftBehindJoiners,
}));

import { reapStaleGroupSettlements } from "@/lib/cron-group-settlement-reaper";
import { groupSettlementReapDeadline, reapableSettlementWhere } from "@/lib/group-settlement-clean-up";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const NOW = new Date("2026-08-01T00:00:00.000Z");
const HOUR = 60 * 60 * 1000;

function staleSettlement(overrides: Record<string, unknown> = {}) {
  return {
    id: "settle-1",
    status: PaymentStatus.PENDING,
    amountCents: 30000,
    // 49 hours old: past the default 48h window.
    updatedAt: new Date(NOW.getTime() - 49 * HOUR),
    cardPaymentReusedAt: null,
    stripePaymentIntentId: "pi_stale",
    groupBookingId: "group-1",
    groupBooking: {
      organiserBookingId: "org-booking-1",
      organiserMember: {
        email: "org@example.com",
        firstName: "Olive",
        lastName: "Organiser",
      },
      organiserBooking: {
        // Check-in well in the future so the clamp does not bind.
        checkIn: new Date(NOW.getTime() + 14 * 24 * HOUR),
        checkOut: new Date(NOW.getTime() + 16 * 24 * HOUR),
      },
    },
    ...overrides,
  };
}

function confirmedChild(id: string) {
  return {
    id,
    checkIn: new Date(NOW.getTime() + 14 * 24 * HOUR),
    checkOut: new Date(NOW.getTime() + 16 * 24 * HOUR),
    // A non-default lodge, so the waitlist pass must use this lodge's queue.
    lodgeId: "lodge-remote",
    // $150.00 for the place, $10.00 of it a change fee.
    finalPriceCents: 14000,
    payment: { changeFeeCents: 1000 },
    member: { email: `${id}@example.com`, firstName: "Jo" },
    createdAt: new Date(NOW.getTime() - 72 * HOUR),
    groupPlaceSince: new Date(NOW.getTime() - 49 * HOUR),
    // Saved since by its member, which is no reason to wait (ALP-1164).
    updatedAt: NOW,
    status: BookingStatus.PAYMENT_PENDING,
    deletedAt: null,
    adminReviewStatus: null,
  };
}

/** A bed claimed then, on a booking its member has just saved. */
const claimedAt = (groupPlaceSince: Date) => ({ groupPlaceSince, updatedAt: NOW });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.transaction.mockImplementation(async (cb: (tx: typeof txClient) => unknown) =>
    cb(txClient)
  );
  mocks.txExecuteRaw.mockResolvedValue(undefined);
  // The row under the lock is the one the scan read, unless a test says otherwise.
  mocks.settlementFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) => {
    const scans = await Promise.all(mocks.settlementFindMany.mock.results.map((scan) => scan.value));
    return scans.flat().find((row) => row.id === where.id);
  });
  mocks.lastClaimedFindMany.mockResolvedValue([]);
  mocks.claimedBeforeTheLock.mockImplementation((args: unknown) => mocks.lastClaimedFindMany(args));
  mocks.settleableFindMany.mockResolvedValue([confirmedChild("child-1"), confirmedChild("child-2")]);
  mocks.keptGroupFindUnique.mockResolvedValue(staleSettlement().groupBooking);
  mocks.settlementUpdate.mockResolvedValue({});
  mocks.bookingUpdate.mockResolvedValue({});
  mocks.bookingUpdateMany.mockResolvedValue({ count: 1 });
  mocks.settlementUpdateMany.mockResolvedValue({ count: 1 });
  mocks.reconcileBedAllocations.mockResolvedValue(undefined);
  mocks.releaseLeftBehindJoiners.mockResolvedValue({ released: 0, startedStayAlerts: 0 });
  mocks.recordBookingEvent.mockResolvedValue(undefined);
  mocks.processWaitlistForDates.mockResolvedValue(undefined);
  mocks.sendSettlementExpired.mockResolvedValue(undefined);
  mocks.sendJoinReleased.mockResolvedValue(undefined);
  mocks.sendJoinCancelled.mockResolvedValue(undefined);
  mocks.cancelPaymentIntent.mockResolvedValue(null);
  // Resume phase (#1236): default to no interrupted organiser-cancel cleanups.
  mocks.groupBookingFindMany.mockResolvedValue([]);
  mocks.claimedGroupFindMany.mockResolvedValue([]);
  mocks.settleGroupBookingOnOrganiserCancel.mockResolvedValue(undefined);
  mocks.abandonInvoice.mockResolvedValue(undefined);
  mocks.readInvoiceState.mockResolvedValue({ kind: "open", totalCents: 30000 });
  mocks.alertInvoice.mockResolvedValue(undefined);
  mocks.loadModuleFlags.mockResolvedValue({ xeroIntegration: true });
  mocks.settlementDetailFindUnique.mockResolvedValue(null);
  mocks.sendAdminPaymentFailureAlert.mockResolvedValue({
    deliveryAllowed: true,
    recipients: 1,
    sent: 1,
    queuedForRetry: 0,
    notDelivered: 0,
  });
  mocks.claimAlertCooldown.mockResolvedValue(true);
  mocks.deferAlertCooldown.mockResolvedValue(undefined);
  mocks.releaseAlertCooldown.mockResolvedValue(undefined);
});

describe("groupSettlementReapDeadline", () => {
  const updatedAt = new Date("2026-08-01T00:00:00.000Z");

  it("defaults to updatedAt + window", () => {
    const checkIn = new Date(updatedAt.getTime() + 30 * 24 * HOUR);
    expect(groupSettlementReapDeadline(updatedAt, checkIn, 48)).toEqual(
      new Date(updatedAt.getTime() + 48 * HOUR)
    );
  });

  it("never extends past check-in", () => {
    const checkIn = new Date(updatedAt.getTime() + 6 * HOUR);
    expect(groupSettlementReapDeadline(updatedAt, checkIn, 48)).toEqual(checkIn);
  });

  it("keeps a two-hour floor for arrival-day settlements", () => {
    // Check-in is one hour away: the organiser settling on arrival day still
    // gets two hours before the reaper may touch the settlement.
    const checkIn = new Date(updatedAt.getTime() + 1 * HOUR);
    expect(groupSettlementReapDeadline(updatedAt, checkIn, 48)).toEqual(
      new Date(updatedAt.getTime() + 2 * HOUR)
    );
  });
});

describe("reapStaleGroupSettlements", () => {
  it("releases the children of a settlement unpaid past the window (Stripe)", async () => {
    mocks.settlementFindMany.mockResolvedValue([staleSettlement()]);
    mocks.bookingFindMany.mockResolvedValue([
      confirmedChild("child-1"),
      confirmedChild("child-2"),
    ]);

    const result = await reapStaleGroupSettlements(NOW);

    expect(result).toEqual({
      scanned: 1,
      reaped: 1,
      releasedChildBookings: 2,
      expiredSettlements: 0,
      cancelledChildBookings: 0,
      scannedInterruptedCancels: 0,
      resumedInterruptedCancels: 0,
      resentHandBackAlerts: 0,
      heldForInvoicePayment: 0,
      heldForUnreadableInvoice: 0,
      heldForStartedStay: 0,
      releasedToMemberPays: 0,
      startedStayAlerts: 0,
    });
    // Children revert to their pre-commit, non-capacity-holding state.
    // #1881 — status-guarded updateMany (CONFIRMED -> PAYMENT_PENDING).
    expect(mocks.bookingUpdateMany).toHaveBeenCalledTimes(2);
    expect(mocks.bookingUpdateMany).toHaveBeenCalledWith({
      where: { id: "child-1", status: BookingStatus.CONFIRMED },
      data: { status: BookingStatus.PAYMENT_PENDING },
    });
    expect(mocks.reconcileBedAllocations).toHaveBeenCalledTimes(2);
    expect(mocks.settlementUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "settle-1",
        status: {
          notIn: [
            PaymentStatus.SUCCEEDED,
            PaymentStatus.REFUNDED,
            PaymentStatus.PARTIALLY_REFUNDED,
          ],
        },
      },
      data: { status: PaymentStatus.FAILED },
    });
    // The abandoned intent is voided so a stale tab cannot capture.
    expect(mocks.cancelPaymentIntent).toHaveBeenCalledWith("pi_stale");
    // Durable events, waitlist processing, and notifications.
    expect(mocks.recordBookingEvent).toHaveBeenCalledTimes(2);
    expect(mocks.processWaitlistForDates).toHaveBeenCalledTimes(2);
    expect(mocks.sendSettlementExpired).toHaveBeenCalledTimes(1);
    expect(mocks.sendJoinReleased).toHaveBeenCalledTimes(2);

    // #2576 §8. THE ASYMMETRIC HALF OF THE SETTLEMENT PAIR: `group-settlement.ts`
    // records a hosting re-evaluation when a settlement CREATES cover, and nothing
    // recorded it when this automated failure TAKES cover away. CONFIRMED is an
    // eligible coverage source and PAYMENT_PENDING is not, so a joiner attending as
    // the qualifying adult on a released child silently stops covering every other
    // booking on their account — no incident, no owner email, no officer-queue entry,
    // on a booking whose own review snapshot still read "compliant".
    //
    // One item per released child, recorded INSIDE the reap transaction (the fake `tx`,
    // not the module client) so the revert and the obligation commit together, and
    // never refused — §8 names both "payment or booking lifecycle failure" and
    // "automated status transitions".
    expect(mocks.enqueueOwnHostingCoverage).toHaveBeenCalledTimes(2);
    for (const call of mocks.enqueueOwnHostingCoverage.mock.calls) {
      expect(call[1]).toBe(txClient);
      expect(call[2]).toMatchObject({ cause: "SYSTEM_CHANGE" });
    }
    // ...and drained after the commit, so a joiner's other booking reaches the officer
    // queue on this pass rather than waiting for the next general sweep.
    expect(mocks.settleHostingCoverage).toHaveBeenCalledTimes(1);
  });

  it("re-processes the freed child's own lodge queue, not the default lodge (M1)", async () => {
    mocks.settlementFindMany.mockResolvedValue([staleSettlement()]);
    mocks.bookingFindMany.mockResolvedValue([confirmedChild("child-1")]);

    await reapStaleGroupSettlements(NOW);

    // The waitlist pass for freed beds must target the child booking's own
    // lodge; omitting lodgeId would run it against the default lodge.
    expect(mocks.processWaitlistForDates).toHaveBeenCalledWith(
      expect.objectContaining({
        checkIn: new Date(NOW.getTime() + 14 * 24 * HOUR),
        checkOut: new Date(NOW.getTime() + 16 * 24 * HOUR),
        lodgeId: "lodge-remote",
      }),
      CLUB_FORMAT_TEST,
    );
  });

  it("releases an Internet Banking settlement without touching Stripe", async () => {
    mocks.settlementFindMany.mockResolvedValue([
      staleSettlement({ stripePaymentIntentId: null }),
    ]);
    mocks.bookingFindMany.mockResolvedValue([confirmedChild("child-1")]);

    const result = await reapStaleGroupSettlements(NOW);

    expect(result.reaped).toBe(1);
    expect(mocks.cancelPaymentIntent).not.toHaveBeenCalled();
    expect(mocks.settlementUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "settle-1",
        status: {
          notIn: [
            PaymentStatus.SUCCEEDED,
            PaymentStatus.REFUNDED,
            PaymentStatus.PARTIALLY_REFUNDED,
          ],
        },
      },
      data: { status: PaymentStatus.FAILED },
    });
    expect(mocks.sendSettlementExpired).toHaveBeenCalledTimes(1);
  });

  // #3642 (INV-PAY-105): before this the reaper cancelled only a Stripe intent,
  // and the emailed invoice stayed AUTHORISED in receivables for a bill nobody
  // owed. It is retired in the SAME transaction that releases the settlement.
  it("retires the combined invoice of an Internet Banking settlement it releases (#3642)", async () => {
    mocks.settlementFindMany.mockResolvedValue([
      staleSettlement({ stripePaymentIntentId: null }),
    ]);
    const updatedAt = new Date(NOW.getTime() - 49 * HOUR);
    mocks.settlementFindUnique.mockResolvedValue({
      status: PaymentStatus.PENDING,
      xeroInvoiceId: "xinv_1",
      updatedAt,
      groupBooking: { status: "OPEN" },
    });
    mocks.bookingFindMany.mockResolvedValue([confirmedChild("child-1")]);
    let abandonedInsideTheRelease = false;
    mocks.abandonInvoice.mockImplementation(async (tx: unknown) => {
      abandonedInsideTheRelease =
        tx === txClient && mocks.settlementUpdateMany.mock.calls.length === 1;
    });

    const result = await reapStaleGroupSettlements(NOW);

    expect(result.reaped).toBe(1);
    expect(mocks.abandonInvoice).toHaveBeenCalledTimes(1);
    expect(mocks.abandonInvoice).toHaveBeenCalledWith(txClient, {
      settlementId: "settle-1",
      xeroInvoiceId: "xinv_1",
    });
    expect(abandonedInsideTheRelease).toBe(true);
  });

  it("retires an invoice an older FAILED settlement still carries, without restarting its clock (#3642)", async () => {
    // Released before #3642 shipped: FAILED, children already reverted, and the
    // invoice still live. The pass retires it but must not bump `updatedAt`,
    // which the expiry phase measures its second window from.
    mocks.settlementFindMany.mockResolvedValue([
      staleSettlement({ status: PaymentStatus.FAILED, stripePaymentIntentId: null }),
    ]);
    const updatedAt = new Date(NOW.getTime() - 49 * HOUR);
    mocks.settlementFindUnique.mockResolvedValue({
      status: PaymentStatus.FAILED,
      xeroInvoiceId: "xinv_legacy",
      updatedAt,
      groupBooking: { status: "OPEN" },
    });
    mocks.bookingFindMany.mockResolvedValue([]);

    const result = await reapStaleGroupSettlements(NOW);

    expect(result.reaped).toBe(0);
    expect(mocks.abandonInvoice).toHaveBeenCalledWith(txClient, {
      settlementId: "settle-1",
      xeroInvoiceId: "xinv_legacy",
      preserveUpdatedAt: updatedAt,
    });
    expect(mocks.settlementUpdateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: { status: PaymentStatus.FAILED } })
    );
  });

  it("leaves a cancelled group's invoice to the cancellation VOID (#3642)", async () => {
    // The organiser cancelled while the invoice was outstanding. The
    // cancellation VOID reads the settlement's pointer; clearing it here would
    // strand that VOID and make a later payment read as "lapsed".
    mocks.settlementFindMany.mockResolvedValue([
      staleSettlement({
        stripePaymentIntentId: null,
        source: "INTERNET_BANKING",
        xeroInvoiceId: "xinv_cancelled",
        groupBooking: { ...staleSettlement().groupBooking, status: "CANCELLED" },
      }),
    ]);
    mocks.settlementFindUnique.mockResolvedValue({
      status: PaymentStatus.PENDING,
      xeroInvoiceId: "xinv_cancelled",
      updatedAt: new Date(NOW.getTime() - 49 * HOUR),
      groupBooking: { status: "CANCELLED" },
    });
    mocks.bookingFindMany.mockResolvedValue([]);

    await reapStaleGroupSettlements(NOW);

    expect(mocks.readInvoiceState).not.toHaveBeenCalled();
    expect(mocks.abandonInvoice).not.toHaveBeenCalled();
  });

  it("keeps a group whose invoice has started being paid, and alerts the operators (#3642)", async () => {
    mocks.settlementFindMany.mockResolvedValue([
      staleSettlement({
        stripePaymentIntentId: null,
        source: "INTERNET_BANKING",
        xeroInvoiceId: "xinv_part_paid",
        groupBooking: { ...staleSettlement().groupBooking, status: "OPEN" },
      }),
    ]);
    mocks.readInvoiceState.mockResolvedValue({
      kind: "has_money",
      status: "AUTHORISED",
      amountPaidCents: 50000,
      amountCreditedCents: 0,
    });

    const result = await reapStaleGroupSettlements(NOW);

    expect(mocks.readInvoiceState).toHaveBeenCalledWith("xinv_part_paid", expect.any(String));
    expect(result.reaped).toBe(0);
    expect(result.heldForInvoicePayment).toBe(1);
    expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
    expect(mocks.abandonInvoice).not.toHaveBeenCalled();
    expect(mocks.alertInvoice).toHaveBeenCalledWith(
      expect.objectContaining({
        settlementId: "settle-1",
        invoiceId: "xinv_part_paid",
        errorMessage: expect.stringMatching(/held rather than released/),
      }),
      CLUB_FORMAT_TEST
    );
  });

  function ibSettlement(invoiceId: string) {
    return staleSettlement({
      stripePaymentIntentId: null,
      source: "INTERNET_BANKING",
      xeroInvoiceId: invoiceId,
      groupBooking: { ...staleSettlement().groupBooking, status: "OPEN" },
    });
  }

  it("holds an Internet Banking group, and alerts, while Xero cannot show its invoice (#3642)", async () => {
    mocks.settlementFindMany.mockResolvedValue([ibSettlement("xinv_unreadable")]);
    mocks.readInvoiceState.mockRejectedValue(new Error("Xero unavailable"));

    const result = await reapStaleGroupSettlements(NOW);

    expect(result.reaped).toBe(0);
    expect(result.heldForUnreadableInvoice).toBe(1);
    expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
    expect(mocks.alertInvoice).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "reaper_held_unreadable",
        invoiceId: "xinv_unreadable",
        errorMessage: expect.stringMatching(/Xero could not be reached/),
      }),
      CLUB_FORMAT_TEST
    );
  });

  it("says the integration is off, rather than reading Xero, when the Xero module is switched off (#3642)", async () => {
    mocks.settlementFindMany.mockResolvedValue([ibSettlement("xinv_off")]);
    mocks.loadModuleFlags.mockResolvedValue({ xeroIntegration: false });

    const result = await reapStaleGroupSettlements(NOW);

    expect(mocks.readInvoiceState).not.toHaveBeenCalled();
    expect(result.heldForUnreadableInvoice).toBe(1);
    expect(mocks.alertInvoice.mock.calls[0][0].errorMessage).toMatch(/switched off/);
  });

  // #3635 (C5, the orchestrator's decision; `INV-PAY-016`): a group whose
  // invoice Xero cannot show is treated like a single booking's hold on
  // check-in day. Releasing it would abandon the invoice and cancel joiners
  // whose organiser may already have paid by bank transfer.
  it("keeps a group Xero cannot show once its stay has started, and alerts the treasurer once", async () => {
    // NOW is 12:00 on 1 August in Auckland: a 1 August check-in has started.
    const settlement = ibSettlement("xinv_unreadable");
    settlement.groupBooking.organiserBooking.checkIn = new Date("2026-08-01");
    mocks.settlementFindMany.mockResolvedValue([settlement]);
    mocks.readInvoiceState.mockRejectedValue(new Error("Xero unavailable"));
    mocks.bookingFindMany.mockResolvedValue([confirmedChild("child-1")]);

    const result = await reapStaleGroupSettlements(NOW);

    expect(result).toMatchObject({ reaped: 0, heldForStartedStay: 1, heldForUnreadableInvoice: 0 });
    expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
    expect(mocks.abandonInvoice).not.toHaveBeenCalled();
    expect(mocks.alertInvoice).not.toHaveBeenCalled();
    expect(mocks.claimAlertCooldown).toHaveBeenCalledWith(
      expect.objectContaining({ key: "group-settlement-started-stay:settle-1" }),
    );
    expect(mocks.sendAdminPaymentFailureAlert).toHaveBeenCalledTimes(1);
    expect(mocks.sendAdminPaymentFailureAlert.mock.calls[0][0].errorMessage).toMatch(
      /kept, not released/,
    );
    // Delivered: the claim is kept for good, so the next run sends nothing.
    expect(mocks.deferAlertCooldown).not.toHaveBeenCalled();
    expect(mocks.releaseAlertCooldown).not.toHaveBeenCalled();

    mocks.claimAlertCooldown.mockResolvedValue(false);
    const again = await reapStaleGroupSettlements(NOW);
    expect(again.heldForStartedStay).toBe(1);
    expect(mocks.sendAdminPaymentFailureAlert).toHaveBeenCalledTimes(1);
  });

  // #3635 (the orchestrator decision read in full: "treated like a single
  // hold on check-in day"): readable-and-unpaid, and missing in Xero, are kept
  // too once the stay has started, the #3663 single-hold rule.
  it.each([
    ["shows the invoice unpaid", { kind: "open", totalCents: 30000 }, /shows no payment yet/],
    ["does not have the invoice", { kind: "not_found" }, /is not in the connected Xero organisation/],
  ])("keeps a started-stay group when Xero %s, and alerts the treasurer once", async (_label, state, wording) => {
    const settlement = ibSettlement("xinv_started");
    settlement.groupBooking.organiserBooking.checkIn = new Date("2026-08-01");
    mocks.settlementFindMany.mockResolvedValue([settlement]);
    mocks.readInvoiceState.mockResolvedValue(state);
    mocks.bookingFindMany.mockResolvedValue([confirmedChild("child-1")]);

    const result = await reapStaleGroupSettlements(NOW);

    expect(result).toMatchObject({ reaped: 0, heldForStartedStay: 1, releasedChildBookings: 0 });
    expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
    expect(mocks.abandonInvoice).not.toHaveBeenCalled();
    expect(mocks.alertInvoice).not.toHaveBeenCalled();
    expect(mocks.claimAlertCooldown).toHaveBeenCalledWith(
      expect.objectContaining({ key: "group-settlement-started-stay:settle-1" }),
    );
    expect(mocks.sendAdminPaymentFailureAlert).toHaveBeenCalledTimes(1);
    expect(mocks.sendAdminPaymentFailureAlert.mock.calls[0][0].errorMessage).toMatch(wording);
  });

  it("still releases a readable, unpaid group the day before its check-in", async () => {
    const settlement = ibSettlement("xinv_open");
    settlement.groupBooking.organiserBooking.checkIn = new Date("2026-08-02");
    mocks.settlementFindMany.mockResolvedValue([settlement]);
    mocks.bookingFindMany.mockResolvedValue([confirmedChild("child-1")]);

    const result = await reapStaleGroupSettlements(new Date("2026-08-01T11:00:00.000Z"));

    expect(result).toMatchObject({ reaped: 1, heldForStartedStay: 0 });
    expect(mocks.sendAdminPaymentFailureAlert).not.toHaveBeenCalled();
  });

  it("holds the started-stay claim a day when no admin can receive it", async () => {
    const settlement = ibSettlement("xinv_unreadable");
    settlement.groupBooking.organiserBooking.checkIn = new Date("2026-07-31");
    mocks.settlementFindMany.mockResolvedValue([settlement]);
    mocks.readInvoiceState.mockRejectedValue(new Error("Xero unavailable"));
    mocks.sendAdminPaymentFailureAlert.mockResolvedValue({
      deliveryAllowed: true,
      recipients: 0,
      sent: 0,
      queuedForRetry: 0,
      notDelivered: 0,
    });

    await reapStaleGroupSettlements(NOW);

    const claim = mocks.claimAlertCooldown.mock.calls[0][0];
    expect(mocks.deferAlertCooldown).toHaveBeenCalledWith({
      key: "group-settlement-started-stay:settle-1",
      claimedAt: claim.now,
      windowMs: 36_500 * 86_400_000,
      retryAfterMs: 86_400_000,
    });
  });

  it("still holds a group Xero cannot show the day before its check-in", async () => {
    const settlement = ibSettlement("xinv_unreadable");
    settlement.groupBooking.organiserBooking.checkIn = new Date("2026-08-02");
    mocks.settlementFindMany.mockResolvedValue([settlement]);
    mocks.readInvoiceState.mockRejectedValue(new Error("Xero unavailable"));

    const result = await reapStaleGroupSettlements(new Date("2026-08-01T11:00:00.000Z"));

    expect(result).toMatchObject({ reaped: 0, heldForUnreadableInvoice: 1, heldForStartedStay: 0 });
    expect(mocks.sendAdminPaymentFailureAlert).not.toHaveBeenCalled();
  });

  it("releases, with an alert, a group Xero still cannot show seven days past its deadline (#3642)", async () => {
    // Check-in stays later (15 August), so only the seven-day bound can end it.
    const settlement = ibSettlement("xinv_unreadable");
    mocks.settlementFindMany.mockResolvedValue([settlement]);
    mocks.readInvoiceState.mockRejectedValue(new Error("Xero unavailable"));
    mocks.bookingFindMany.mockResolvedValue([confirmedChild("child-1")]);
    const deadline = groupSettlementReapDeadline(
      settlement.updatedAt as Date,
      settlement.groupBooking.organiserBooking.checkIn,
    );

    const inside = await reapStaleGroupSettlements(
      new Date(deadline.getTime() + 7 * 24 * HOUR - 60_000),
    );
    expect(inside).toMatchObject({ reaped: 0, heldForUnreadableInvoice: 1 });

    const result = await reapStaleGroupSettlements(new Date(deadline.getTime() + 7 * 24 * HOUR));

    expect(result.reaped).toBe(1);
    expect(result.heldForUnreadableInvoice).toBe(0);
    expect(mocks.alertInvoice).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "reaper_released_unchecked" }),
      CLUB_FORMAT_TEST
    );
  });

  it("releases a group whose invoice the connected Xero organisation does not have, with an alert (#3642)", async () => {
    mocks.settlementFindMany.mockResolvedValue([ibSettlement("xinv_elsewhere")]);
    mocks.readInvoiceState.mockResolvedValue({ kind: "not_found" });
    mocks.bookingFindMany.mockResolvedValue([confirmedChild("child-1")]);

    const result = await reapStaleGroupSettlements(NOW);

    expect(result.reaped).toBe(1);
    expect(mocks.alertInvoice).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "invoice_not_found", invoiceId: "xinv_elsewhere" }),
      CLUB_FORMAT_TEST
    );
  });

  it("releases an Internet Banking group whose invoice Xero shows unpaid (#3642)", async () => {
    mocks.settlementFindMany.mockResolvedValue([
      staleSettlement({
        stripePaymentIntentId: null,
        source: "INTERNET_BANKING",
        xeroInvoiceId: "xinv_open",
        groupBooking: { ...staleSettlement().groupBooking, status: "OPEN" },
      }),
    ]);
    mocks.bookingFindMany.mockResolvedValue([confirmedChild("child-1")]);

    const result = await reapStaleGroupSettlements(NOW);

    expect(mocks.readInvoiceState).toHaveBeenCalledTimes(1);
    expect(result.reaped).toBe(1);
    expect(mocks.alertInvoice).not.toHaveBeenCalled();
  });

  // #3672 (`INV-PAY-109`): every run re-applies the paid-group release, so a
  // joiner left behind before the rule existed is moved on the first run.
  it("runs the paid-group self-heal every cycle and reports how many joiners it moved", async () => {
    mocks.settlementFindMany.mockResolvedValue([]);
    mocks.releaseLeftBehindJoiners.mockResolvedValue({ released: 3, startedStayAlerts: 1 });

    const result = await reapStaleGroupSettlements(NOW);

    expect(mocks.releaseLeftBehindJoiners).toHaveBeenCalledWith(NOW);
    expect(result.releasedToMemberPays).toBe(3);
    expect(result.startedStayAlerts).toBe(1);
  });

  it("does not reap a settlement still inside the window", async () => {
    mocks.settlementFindMany.mockResolvedValue([
      staleSettlement({ updatedAt: new Date(NOW.getTime() - 47 * HOUR) }),
    ]);

    const result = await reapStaleGroupSettlements(NOW);

    expect(result).toEqual({
      scanned: 1,
      reaped: 0,
      releasedChildBookings: 0,
      expiredSettlements: 0,
      cancelledChildBookings: 0,
      scannedInterruptedCancels: 0,
      resumedInterruptedCancels: 0,
      resentHandBackAlerts: 0,
      heldForInvoicePayment: 0,
      heldForUnreadableInvoice: 0,
      heldForStartedStay: 0,
      releasedToMemberPays: 0,
      startedStayAlerts: 0,
    });
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.sendSettlementExpired).not.toHaveBeenCalled();
  });

  it("reaps a within-window settlement whose check-in has arrived", async () => {
    mocks.settlementFindMany.mockResolvedValue([
      staleSettlement({
        // Only 5 hours old, but check-in was 1 hour ago: the clamp binds.
        updatedAt: new Date(NOW.getTime() - 5 * HOUR),
        groupBooking: {
          organiserBookingId: "org-booking-1",
          organiserMember: {
            email: "org@example.com",
            firstName: "Olive",
            lastName: "Organiser",
          },
          organiserBooking: {
            checkIn: new Date(NOW.getTime() - 1 * HOUR),
            checkOut: new Date(NOW.getTime() + 2 * 24 * HOUR),
          },
        },
      }),
    ]);
    mocks.bookingFindMany.mockResolvedValue([confirmedChild("child-1")]);

    const result = await reapStaleGroupSettlements(NOW);

    expect(result.reaped).toBe(1);
  });

  it("skips a settlement that succeeded just before the reaper ran (payment wins)", async () => {
    mocks.settlementFindMany.mockResolvedValue([staleSettlement()]);
    // Inside the lock the settlement is already SUCCEEDED: the webhook won.
    mocks.settlementFindUnique.mockResolvedValue({
      status: PaymentStatus.SUCCEEDED,
    });

    const result = await reapStaleGroupSettlements(NOW);

    expect(result).toEqual({
      scanned: 1,
      reaped: 0,
      releasedChildBookings: 0,
      expiredSettlements: 0,
      cancelledChildBookings: 0,
      scannedInterruptedCancels: 0,
      resumedInterruptedCancels: 0,
      resentHandBackAlerts: 0,
      heldForInvoicePayment: 0,
      heldForUnreadableInvoice: 0,
      heldForStartedStay: 0,
      releasedToMemberPays: 0,
      startedStayAlerts: 0,
    });
    expect(mocks.bookingUpdate).not.toHaveBeenCalled();
    expect(mocks.settlementUpdate).not.toHaveBeenCalled();
    expect(mocks.cancelPaymentIntent).not.toHaveBeenCalled();
    expect(mocks.sendSettlementExpired).not.toHaveBeenCalled();
  });

  it("is idempotent across reruns: no CONFIRMED children means nothing to do", async () => {
    // A previous run already reverted the children (settlement now FAILED),
    // and a run before this one already expired them (no PAYMENT_PENDING
    // children left either).
    mocks.settlementFindMany.mockResolvedValue([
      staleSettlement({ status: PaymentStatus.FAILED }),
    ]);
    mocks.settlementFindUnique.mockResolvedValue({
      status: PaymentStatus.FAILED,
      updatedAt: new Date(NOW.getTime() - 49 * HOUR),
    });
    mocks.bookingFindMany.mockResolvedValue([]);

    const result = await reapStaleGroupSettlements(NOW);

    expect(result).toEqual({
      scanned: 1,
      reaped: 0,
      releasedChildBookings: 0,
      expiredSettlements: 0,
      cancelledChildBookings: 0,
      scannedInterruptedCancels: 0,
      resumedInterruptedCancels: 0,
      resentHandBackAlerts: 0,
      heldForInvoicePayment: 0,
      heldForUnreadableInvoice: 0,
      heldForStartedStay: 0,
      releasedToMemberPays: 0,
      startedStayAlerts: 0,
    });
    expect(mocks.bookingUpdate).not.toHaveBeenCalled();
    // No-op passes must not rewrite the settlement: that would bump
    // updatedAt and hold the expiry window open forever.
    expect(mocks.settlementUpdate).not.toHaveBeenCalled();
    expect(mocks.sendSettlementExpired).not.toHaveBeenCalled();
    expect(mocks.sendJoinReleased).not.toHaveBeenCalled();
    expect(mocks.sendJoinCancelled).not.toHaveBeenCalled();
  });

  it("does not emit release side effects for a child whose status CAS lost (#1881)", async () => {
    mocks.settlementFindMany.mockResolvedValue([staleSettlement()]);
    mocks.settlementFindUnique.mockResolvedValue({
      status: PaymentStatus.PENDING,
      updatedAt: new Date(NOW.getTime() - 49 * HOUR),
    });
    mocks.bookingFindMany.mockResolvedValue([confirmedChild("child-1")]);
    mocks.bookingUpdateMany.mockResolvedValueOnce({ count: 0 });

    const result = await reapStaleGroupSettlements(NOW);

    expect(result.releasedChildBookings).toBe(0);
    expect(result.reaped).toBe(0);
    expect(mocks.reconcileBedAllocations).not.toHaveBeenCalled();
    expect(mocks.sendJoinReleased).not.toHaveBeenCalled();
    expect(mocks.recordBookingEvent).not.toHaveBeenCalled();
  });

  it("keeps reaping the rest when one settlement fails", async () => {
    mocks.settlementFindMany.mockResolvedValue([
      staleSettlement({ id: "settle-bad" }),
      staleSettlement({ id: "settle-good" }),
    ]);
    mocks.bookingFindMany.mockResolvedValue([confirmedChild("child-1")]);
    mocks.transaction
      .mockImplementationOnce(async () => {
        throw new Error("deadlock");
      })
      .mockImplementation(async (cb: (tx: typeof txClient) => unknown) =>
        cb(txClient)
      );

    const result = await reapStaleGroupSettlements(NOW);

    expect(result.scanned).toBe(2);
    expect(result.reaped).toBe(1);
  });
});

describe("expiry of reaped organiser-pays children (#1094)", () => {
  function paymentPendingChild(id: string) {
    return confirmedChild(id);
  }

  function failedSettlement(overrides: Record<string, unknown> = {}) {
    return staleSettlement({ status: PaymentStatus.FAILED, ...overrides });
  }

  it("cancels reverted children once a FAILED settlement sits unretried through a second window", async () => {
    // Phase 1 has nothing to reap; phase 2's fresh scan finds the FAILED
    // settlement whose reap happened a full window ago.
    mocks.settlementFindMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([failedSettlement()]);
    mocks.settlementFindUnique.mockResolvedValue({
      status: PaymentStatus.FAILED,
      updatedAt: new Date(NOW.getTime() - 49 * HOUR),
    });
    mocks.bookingFindMany.mockResolvedValue([
      paymentPendingChild("child-1"),
      paymentPendingChild("child-2"),
    ]);

    const result = await reapStaleGroupSettlements(NOW);

    expect(result.expiredSettlements).toBe(1);
    expect(result.cancelledChildBookings).toBe(2);
    // #1881 — status-guarded child cancel (PAYMENT_PENDING -> CANCELLED).
    expect(mocks.bookingUpdateMany).toHaveBeenCalledTimes(2);
    expect(mocks.bookingUpdateMany).toHaveBeenCalledWith({
      // ALP-1190: and only while child-1 still stands where the run judged them.
      where: {
        id: "child-1",
        status: BookingStatus.PAYMENT_PENDING,
        // ALP-1350: and only with the review they had then, here none.
        adminReviewStatus: null,
        OR: [
          { groupPlaceSince: new Date(NOW.getTime() - 49 * HOUR) },
          { groupPlaceSince: null, updatedAt: new Date(NOW.getTime() - 49 * HOUR) },
        ],
      },
      data: {
        status: BookingStatus.CANCELLED,
        adminCapacityHoldAt: null,
        adminCapacityHoldByMemberId: null,
        wholeLodgeHold: false,
        wholeLodgeHoldAt: null,
        wholeLodgeHoldByMemberId: null,
      },
    });
    // Terminal event and joiner notification, exactly once per child.
    expect(mocks.recordBookingEvent).toHaveBeenCalledTimes(2);
    expect(mocks.recordBookingEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        bookingId: "child-1",
        type: BookingEventType.CANCELLED,
      })
    );
    expect(mocks.sendJoinCancelled).toHaveBeenCalledTimes(2);
    expect(mocks.sendJoinCancelled).toHaveBeenCalledWith(
      expect.objectContaining({
        email: "child-1@example.com",
        organiserName: "Olive Organiser",
      })
    );
    // PAYMENT_PENDING held no beds: no bed or waitlist churn, no settlement
    // rewrite (FAILED is already terminal for an expired settlement).
    expect(mocks.reconcileBedAllocations).not.toHaveBeenCalled();
    expect(mocks.processWaitlistForDates).not.toHaveBeenCalled();
    expect(mocks.settlementUpdate).not.toHaveBeenCalled();
    expect(mocks.sendJoinReleased).not.toHaveBeenCalled();
  });

  it("counts, records and emails only the joiners whose cancel was written (ALP-1190)", async () => {
    mocks.settlementFindMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([failedSettlement()]);
    mocks.settlementFindUnique.mockResolvedValue({
      status: PaymentStatus.FAILED,
      updatedAt: new Date(NOW.getTime() - 49 * HOUR),
    });
    mocks.bookingFindMany.mockResolvedValue([
      paymentPendingChild("child-held"),
      paymentPendingChild("child-2"),
    ]);
    // An officer's capacity hold was saved for the first after the run read them.
    mocks.bookingUpdateMany.mockResolvedValueOnce({ count: 0 });

    const result = await reapStaleGroupSettlements(NOW);

    expect(result).toMatchObject({ expiredSettlements: 1, cancelledChildBookings: 1 });
    expect(mocks.recordBookingEvent.mock.calls.map(([event]) => event.bookingId)).toEqual(["child-2"]);
    expect(mocks.sendJoinCancelled.mock.calls.map(([email]) => email.email)).toEqual(["child-2@example.com"]);
  });

  it("reports nothing expired when every joiner was moved on first (ALP-1190)", async () => {
    mocks.settlementFindMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([failedSettlement()]);
    mocks.settlementFindUnique.mockResolvedValue({
      status: PaymentStatus.FAILED,
      updatedAt: new Date(NOW.getTime() - 49 * HOUR),
    });
    mocks.bookingFindMany.mockResolvedValue([paymentPendingChild("child-held")]);
    mocks.bookingUpdateMany.mockResolvedValueOnce({ count: 0 });

    const result = await reapStaleGroupSettlements(NOW);

    expect(result).toMatchObject({ expiredSettlements: 0, cancelledChildBookings: 0 });
    expect(mocks.recordBookingEvent).not.toHaveBeenCalled();
    expect(mocks.sendJoinCancelled).not.toHaveBeenCalled();
  });

  it("keeps children alive when the organiser retried before expiry (fresh read wins)", async () => {
    mocks.settlementFindMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([failedSettlement()]);
    // Inside the advisory lock the settlement is PENDING again: a retry won.
    mocks.settlementFindUnique.mockResolvedValue({
      status: PaymentStatus.PENDING,
      updatedAt: NOW,
    });

    const result = await reapStaleGroupSettlements(NOW);

    expect(result.expiredSettlements).toBe(0);
    expect(result.cancelledChildBookings).toBe(0);
    expect(mocks.bookingUpdate).not.toHaveBeenCalled();
    expect(mocks.sendJoinCancelled).not.toHaveBeenCalled();
  });

  it("restarts the clock when a retry failed again recently (deadline re-checked in the lock)", async () => {
    mocks.settlementFindMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([failedSettlement()]);
    // Fresh row shows a failed retry one hour ago: a new window is running.
    mocks.settlementFindUnique.mockResolvedValue({
      status: PaymentStatus.FAILED,
      updatedAt: new Date(NOW.getTime() - 1 * HOUR),
    });
    mocks.bookingFindMany.mockResolvedValue([paymentPendingChild("child-1")]);

    const result = await reapStaleGroupSettlements(NOW);

    expect(result.expiredSettlements).toBe(0);
    expect(mocks.bookingUpdate).not.toHaveBeenCalled();
    expect(mocks.sendJoinCancelled).not.toHaveBeenCalled();
  });

  it("never expires a settlement in the same run that reaped it (fresh scan, fresh clock)", async () => {
    // Phase 2's own scan sees the updatedAt the reap just refreshed.
    mocks.settlementFindMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([failedSettlement({ updatedAt: NOW })]);
    mocks.bookingFindMany.mockResolvedValue([paymentPendingChild("child-1")]);

    const result = await reapStaleGroupSettlements(NOW);

    expect(result.expiredSettlements).toBe(0);
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.sendJoinCancelled).not.toHaveBeenCalled();
  });

  it("is idempotent across reruns: cancelled children are not re-cancelled or re-notified", async () => {
    mocks.settlementFindMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([failedSettlement()]);
    mocks.settlementFindUnique.mockResolvedValue({
      status: PaymentStatus.FAILED,
      updatedAt: new Date(NOW.getTime() - 49 * HOUR),
    });
    // A previous run already cancelled them: no PAYMENT_PENDING children left.
    mocks.bookingFindMany.mockResolvedValue([]);

    const result = await reapStaleGroupSettlements(NOW);

    expect(result.expiredSettlements).toBe(0);
    expect(result.cancelledChildBookings).toBe(0);
    expect(mocks.bookingUpdate).not.toHaveBeenCalled();
    expect(mocks.recordBookingEvent).not.toHaveBeenCalled();
    expect(mocks.sendJoinCancelled).not.toHaveBeenCalled();
  });
});

describe("ALP-1126: what the clean-up re-checks, and what it now reaches", () => {
  const LONG_AGO = new Date(NOW.getTime() - 49 * HOUR);
  /** A joiner holding a bed there is money owing for. */
  const OWES = {
    organiserSettled: true,
    deletedAt: null,
    status: BookingStatus.CONFIRMED,
    OR: [{ finalPriceCents: { gt: 0 } }, { payment: { is: { changeFeeCents: { gt: 0 } } } }],
  };
  const refundedRow = (status = "OPEN") =>
    staleSettlement({
      status: PaymentStatus.REFUNDED,
      groupBooking: { ...staleSettlement().groupBooking, status },
    });

  it("releases a group whose payment was refunded, and leaves the settlement refunded so that payment can never settle it", async () => {
    mocks.settlementFindMany.mockResolvedValueOnce([refundedRow()]).mockResolvedValueOnce([]);
    mocks.bookingFindMany.mockResolvedValue([confirmedChild("child-1")]);

    const result = await reapStaleGroupSettlements(NOW);

    expect(result).toMatchObject({ reaped: 1, releasedChildBookings: 1 });
    // Written back as it is, only to restart the clock the expiry measures from.
    expect(mocks.settlementUpdateMany.mock.calls).toEqual([
      [{ where: { id: "settle-1", status: PaymentStatus.REFUNDED }, data: { status: PaymentStatus.REFUNDED } }],
    ]);
  });

  it("does not restart a refunded settlement's clock when it released nobody", async () => {
    mocks.settlementFindMany.mockResolvedValueOnce([refundedRow()]).mockResolvedValueOnce([]);
    mocks.bookingFindMany.mockResolvedValue([]);

    expect((await reapStaleGroupSettlements(NOW)).reaped).toBe(0);
    expect(mocks.settlementUpdateMany).not.toHaveBeenCalled();
  });

  it("leaves a refunded group cancelled since the scan to the cancellation, in both phases", async () => {
    mocks.settlementFindMany.mockResolvedValue([refundedRow()]);
    mocks.settlementFindUnique.mockResolvedValue(refundedRow("CANCELLED"));
    mocks.bookingFindMany.mockResolvedValue([confirmedChild("child-1")]);

    const result = await reapStaleGroupSettlements(NOW);

    expect(result).toMatchObject({ reaped: 0, cancelledChildBookings: 0 });
    expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
  });

  it("expires only the joiners a refunded settlement's clock covers: one who joined since the refund is left, and one who joined a failed payment that late is not", async () => {
    const failed = staleSettlement({ id: "settle-failed", status: PaymentStatus.FAILED });
    const since = { ...confirmedChild("child-since"), createdAt: LONG_AGO };
    mocks.settlementFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce([refundedRow(), failed]);
    mocks.bookingFindMany.mockResolvedValue([confirmedChild("child-1"), since]);

    const result = await reapStaleGroupSettlements(NOW);

    expect(result).toMatchObject({ expiredSettlements: 2, cancelledChildBookings: 3 });
    expect(mocks.bookingUpdateMany.mock.calls.map(([args]) => args.where.id)).toEqual(["child-1", "child-1", "child-since"]);
  });

  it.each([
    ["before the scan", 0, (row: object) => mocks.settlementFindMany.mockResolvedValueOnce([row]).mockResolvedValueOnce([])],
    ["after the scan, before the lock", 1, (row: object) => {
      mocks.settlementFindMany.mockResolvedValueOnce([staleSettlement()]).mockResolvedValueOnce([]);
      mocks.settlementFindUnique.mockResolvedValue(row);
    }],
  ])("leaves the beds and the payment alone when the payment was handed back near its deadline, %s (ALP-1144)", async (_when, underLock, reads) => {
    // The deadline was an hour ago, and the organiser was given the payment half an hour before it.
    reads(staleSettlement({ cardPaymentReusedAt: new Date(NOW.getTime() - 1.5 * HOUR) }));
    mocks.bookingFindMany.mockResolvedValue([confirmedChild("child-1")]);

    expect((await reapStaleGroupSettlements(NOW)).reaped).toBe(0);
    // Known at the scan, it is not asked about again: nothing reads Xero or takes the lock for it.
    expect(mocks.settlementFindUnique).toHaveBeenCalledTimes(underLock);
    expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
    expect(mocks.cancelPaymentIntent).not.toHaveBeenCalled();
  });

  it("leaves a group that has just started paying: the deadline is asked of the row under the lock", async () => {
    mocks.settlementFindMany.mockResolvedValueOnce([staleSettlement()]).mockResolvedValueOnce([]);
    mocks.settlementFindUnique.mockResolvedValue({
      ...staleSettlement(),
      stripePaymentIntentId: "pi_just_started",
      updatedAt: new Date(NOW.getTime() - 1000),
    });
    mocks.bookingFindMany.mockResolvedValue([confirmedChild("child-1")]);

    expect((await reapStaleGroupSettlements(NOW)).reaped).toBe(0);
    expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
    expect(mocks.settlementUpdateMany).not.toHaveBeenCalled();
    expect(mocks.cancelPaymentIntent).not.toHaveBeenCalled();
  });

  it("cancels the payment on the row under the lock, not the one the scan read", async () => {
    mocks.settlementFindMany.mockResolvedValueOnce([staleSettlement()]).mockResolvedValueOnce([]);
    mocks.settlementFindUnique.mockResolvedValue({ ...staleSettlement(), stripePaymentIntentId: "pi_under_lock" });
    mocks.bookingFindMany.mockResolvedValue([confirmedChild("child-1")]);

    await reapStaleGroupSettlements(NOW);

    expect(mocks.cancelPaymentIntent.mock.calls).toEqual([["pi_under_lock"]]);
  });

  it("tells the organiser what the released places come to, change fees included, not the settlement's amount", async () => {
    mocks.settlementFindMany
      .mockResolvedValueOnce([staleSettlement({ amountCents: 99900 })])
      .mockResolvedValueOnce([]);
    mocks.bookingFindMany.mockResolvedValue([confirmedChild("child-1"), confirmedChild("child-2")]);

    await reapStaleGroupSettlements(NOW);

    expect(mocks.sendSettlementExpired).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ joinerCount: 2, totalCents: 30000 }),
      CLUB_FORMAT_TEST
    );
  });

  it.each([
    ["a minute ago: a press is waiting for Stripe, and the row still shows its old clock", 1 / 60, 0],
    ["two hours ago: nobody is starting a payment", 2, 1],
  ])("asks when a bed was last claimed: %s", async (_label, hoursAgo, reaped) => {
    const failed = staleSettlement({ status: PaymentStatus.FAILED });
    mocks.settlementFindMany.mockResolvedValueOnce([failed]).mockResolvedValueOnce([]);
    mocks.settlementFindUnique.mockResolvedValue(failed);
    mocks.lastClaimedFindMany.mockResolvedValue([claimedAt(new Date(NOW.getTime() - hoursAgo * HOUR))]);
    mocks.bookingFindMany.mockResolvedValue([confirmedChild("child-1")]);

    expect((await reapStaleGroupSettlements(NOW)).reaped).toBe(reaped);
    expect(mocks.bookingUpdateMany).toHaveBeenCalledTimes(reaped);
  });

  it("asks again under the lock: a bed claimed since the first look is kept", async () => {
    mocks.settlementFindMany.mockResolvedValueOnce([staleSettlement()]).mockResolvedValueOnce([]);
    mocks.claimedBeforeTheLock.mockResolvedValue([claimedAt(LONG_AGO)]);
    mocks.lastClaimedFindMany.mockResolvedValue([claimedAt(new Date(NOW.getTime() - 1000))]);
    mocks.bookingFindMany.mockResolvedValue([confirmedChild("child-1")]);

    expect((await reapStaleGroupSettlements(NOW)).reaped).toBe(0);
    expect(mocks.lastClaimedFindMany).toHaveBeenCalledTimes(1);
    expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
    expect(mocks.settlementUpdateMany).not.toHaveBeenCalled();
  });

  it("tells nobody a group was released when a bed claimed moments ago keeps it: the claim is read before the invoice", async () => {
    const row = staleSettlement({ source: "INTERNET_BANKING", stripePaymentIntentId: null, xeroInvoiceId: "xinv_gone" });
    mocks.settlementFindMany.mockResolvedValueOnce([row]).mockResolvedValueOnce([]);
    mocks.readInvoiceState.mockResolvedValue({ kind: "not_found" });
    mocks.lastClaimedFindMany.mockResolvedValue([claimedAt(new Date(NOW.getTime() - HOUR))]);

    expect(await reapStaleGroupSettlements(NOW)).toMatchObject({ reaped: 0, heldForUnreadableInvoice: 0 });
    expect(mocks.alertInvoice).not.toHaveBeenCalled();
    expect(mocks.readInvoiceState).not.toHaveBeenCalled();
  });

  it.each([
    ["refunded", () => refundedRow()],
    ["failed (ALP-1144)", () => staleSettlement({ status: PaymentStatus.FAILED })],
  ])("gives a joiner their own full window when the payment was %s: one an officer approved since is not cancelled", async (_status, row) => {
    const approved = { ...confirmedChild("child-approved"), groupPlaceSince: new Date(NOW.getTime() - 47 * HOUR) };
    mocks.settlementFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce([row()]);
    mocks.bookingFindMany.mockResolvedValue([confirmedChild("child-1"), approved]);

    await reapStaleGroupSettlements(NOW);

    expect(mocks.bookingUpdateMany.mock.calls.map(([args]) => args.where.id)).toEqual(["child-1"]);
  });

  describe("a group whose check-in day has passed", () => {
    /** NOW is midday on 1 August at the club. */
    const DAYS = [
      ["the day before arrival", "2026-08-02", false],
      ["arrival day", "2026-08-01", false],
      ["the day after arrival", "2026-07-31", true],
    ] as const;
    const arriving = (checkIn: string, status: PaymentStatus) => {
      const { groupBooking } = staleSettlement();
      const organiserBooking = { checkIn: new Date(checkIn), checkOut: new Date("2026-08-04") };
      return staleSettlement({ status, groupBooking: { ...groupBooking, status: "OPEN", organiserBooking } });
    };
    /** Each way the clean-up reaches a group with no completed payment. */
    const REACHED = [
      ["holding beds on a refunded payment", (checkIn: string) => {
        mocks.settlementFindMany.mockImplementation(async ({ where }) =>
          where.OR[0].status === PaymentStatus.FAILED ? [] : [arriving(checkIn, PaymentStatus.REFUNDED)]);
      }],
      ["holding beds with no settlement", (checkIn: string) => {
        mocks.settlementFindMany.mockResolvedValue([]);
        mocks.claimedGroupFindMany.mockResolvedValue([{ id: "group-1", ...arriving(checkIn, PaymentStatus.PENDING).groupBooking }]);
        mocks.claimedGroupFindUnique.mockResolvedValue({ status: "OPEN", organiserBookingId: "org-booking-1", settlement: null });
      }],
      ["released after a refund and due to expire", (checkIn: string) => {
        mocks.settlementFindMany.mockImplementation(async ({ where }) =>
          where.OR[0].status === PaymentStatus.FAILED ? [arriving(checkIn, PaymentStatus.REFUNDED)] : []);
        mocks.settlementFindUnique.mockResolvedValue(arriving(checkIn, PaymentStatus.REFUNDED));
      }],
    ] as const;

    beforeEach(() => {
      mocks.lastClaimedFindMany.mockResolvedValue([claimedAt(LONG_AGO)]);
      mocks.bookingFindMany.mockResolvedValue([confirmedChild("child-1"), confirmedChild("child-2")]);
    });

    it.each(REACHED.flatMap(([how, reach]) => DAYS.map(([day, checkIn, kept]) => ({ how, day, reach, checkIn, kept }))))(
      "$how, on $day: kept is $kept",
      async ({ reach, checkIn, kept }) => {
        reach(checkIn);

        const result = await reapStaleGroupSettlements(NOW);

        expect(result.heldForStartedStay).toBe(kept ? 1 : 0);
        expect(result.releasedChildBookings + result.cancelledChildBookings).toBe(kept ? 0 : 2);
        expect(mocks.bookingUpdateMany).toHaveBeenCalledTimes(kept ? 0 : 2);
        expect(mocks.sendAdminPaymentFailureAlert).toHaveBeenCalledTimes(kept ? 1 : 0);
        if (!kept) return;
        expect(mocks.settlementUpdateMany).not.toHaveBeenCalled();
        expect(mocks.processWaitlistForDates).not.toHaveBeenCalled();
        for (const send of [mocks.sendSettlementExpired, mocks.sendJoinReleased, mocks.sendJoinCancelled]) {
          expect(send).not.toHaveBeenCalled();
        }
      },
    );

    it("tells the treasurer once over several runs, whichever way the group is reached, with what was kept, why and what to do", async () => {
      const claimed = new Set<string>();
      mocks.claimAlertCooldown.mockImplementation(async ({ key }: { key: string }) => !claimed.has(key) && !!claimed.add(key));

      for (const [, reach] of REACHED) {
        reach("2026-07-31");
        expect((await reapStaleGroupSettlements(NOW)).heldForStartedStay).toBe(1);
        expect((await reapStaleGroupSettlements(NOW)).heldForStartedStay).toBe(1);
        mocks.claimedGroupFindMany.mockResolvedValue([]);
      }

      expect([...claimed]).toEqual(["group-kept-after-check-in:group-1"]);
      expect(mocks.sendAdminPaymentFailureAlert).toHaveBeenCalledTimes(1);
      const [alert] = mocks.sendAdminPaymentFailureAlert.mock.calls[0];
      expect(alert).toMatchObject({ memberName: "Olive Organiser", amountCents: 30000, paymentIntentId: "group booking group-1" });
      expect(alert.errorMessage).toMatch(/left their bookings as they are/);
      expect(alert.errorMessage).toMatch(/may already be at the lodge, and the organiser may have paid the club directly/);
      expect(alert.errorMessage).toMatch(/cannot record that payment/);
      expect(alert.errorMessage).toMatch(/can still pay by card/);
      expect(alert.errorMessage).toMatch(/not completed within about two hours, or is declined, the app will release these beds and may later cancel/);
      expect(alert.errorMessage).toMatch(/A Full Admin can cancel/);
    });

    it("counts a group once when some joiners hold beds and others are due to expire", async () => {
      const refunded = arriving("2026-07-31", PaymentStatus.REFUNDED);
      mocks.settlementFindMany.mockResolvedValue([refunded]);
      mocks.settlementFindUnique.mockResolvedValue(refunded);
      expect((await reapStaleGroupSettlements(NOW)).heldForStartedStay).toBe(1);
      expect(mocks.sendAdminPaymentFailureAlert).toHaveBeenCalledTimes(1);
    });

    it("does not count or alert a group nobody is owed for", async () => {
      REACHED[2][1]("2026-07-31");
      mocks.bookingFindMany.mockResolvedValue([]);
      expect((await reapStaleGroupSettlements(NOW)).heldForStartedStay).toBe(0);
      REACHED[0][1]("2026-07-31");
      mocks.lastClaimedFindMany.mockResolvedValue([]);
      expect((await reapStaleGroupSettlements(NOW)).heldForStartedStay).toBe(0);
      expect(mocks.sendAdminPaymentFailureAlert).not.toHaveBeenCalled();
    });

    it.each([PaymentStatus.PENDING, PaymentStatus.FAILED])("still releases a %s card group, as it always has", async (status) => {
      mocks.settlementFindMany.mockResolvedValueOnce([arriving("2026-07-31", status)]).mockResolvedValueOnce([]);

      expect(await reapStaleGroupSettlements(NOW)).toMatchObject({ reaped: 1, heldForStartedStay: 0 });
      expect(mocks.sendAdminPaymentFailureAlert).not.toHaveBeenCalled();
    });

    it("still expires a failed group's released joiners, as it always has", async () => {
      mocks.settlementFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce([arriving("2026-07-31", PaymentStatus.FAILED)]);

      expect(await reapStaleGroupSettlements(NOW)).toMatchObject({ cancelledChildBookings: 2, heldForStartedStay: 0 });
    });
  });

  it("never takes the bed of a joiner who owes nothing, whatever the settlement", async () => {
    mocks.settlementFindMany.mockResolvedValueOnce([staleSettlement()]).mockResolvedValueOnce([]);
    mocks.bookingFindMany.mockResolvedValue([confirmedChild("child-1")]);

    await reapStaleGroupSettlements(NOW);

    expect(mocks.bookingFindMany).toHaveBeenCalledTimes(2);
    for (const [args] of mocks.bookingFindMany.mock.calls) expect(args.where.AND).toEqual([OWES]);
  });

  it("looks for expired joiners behind a failed settlement, and behind a refunded one while its group is live", async () => {
    mocks.settlementFindMany.mockResolvedValue([]);

    await reapStaleGroupSettlements(NOW);

    expect(mocks.settlementFindMany.mock.calls[1][0].where).toEqual({
      OR: [
        { status: PaymentStatus.FAILED },
        {
          status: PaymentStatus.REFUNDED,
          groupBooking: { status: { not: "CANCELLED" }, organiserBooking: { checkOut: { gt: NOW } } },
        },
      ],
    });
  });

  describe("beds claimed with no settlement recorded", () => {
    beforeEach(() => {
      mocks.settlementFindMany.mockResolvedValue([]);
      mocks.claimedGroupFindMany.mockResolvedValue([{ id: "group-1", ...staleSettlement().groupBooking }]);
      mocks.claimedGroupFindUnique.mockResolvedValue({
        status: "OPEN",
        organiserBookingId: "org-booking-1",
        settlement: null,
      });
      mocks.lastClaimedFindMany.mockResolvedValue([claimedAt(LONG_AGO)]);
      mocks.bookingFindMany.mockResolvedValue([confirmedChild("child-1")]);
    });

    it("releases them on the same deadline, with nothing to cancel at Stripe", async () => {
      const result = await reapStaleGroupSettlements(NOW);

      expect(result).toMatchObject({ scanned: 1, reaped: 1, releasedChildBookings: 1 });
      expect(mocks.bookingUpdateMany.mock.calls).toEqual([
        [
          {
            where: { id: "child-1", status: BookingStatus.CONFIRMED },
            data: { status: BookingStatus.PAYMENT_PENDING },
          },
        ],
      ]);
      expect(mocks.cancelPaymentIntent).not.toHaveBeenCalled();
      expect(mocks.settlementUpdateMany).not.toHaveBeenCalled();
      expect(mocks.sendSettlementExpired).toHaveBeenCalledTimes(1);
    });

    it("never touches a joiner who owes nothing: a $0.00 place is confirmed for good", async () => {
      await reapStaleGroupSettlements(NOW);

      expect(mocks.claimedGroupFindMany.mock.calls[0][0].where.organiserBooking.linkedBookings.some).toEqual(OWES);
      expect(mocks.lastClaimedFindMany.mock.calls[0][0].where).toMatchObject(OWES);
      for (const [args] of mocks.bookingFindMany.mock.calls) expect(args.where.AND).toEqual([OWES]);
    });

    it.each([
      ["the group was cancelled since", { status: "CANCELLED", settlement: null }, LONG_AGO],
      ["a settlement was recorded since", { status: "OPEN", settlement: { id: "settle-1" } }, LONG_AGO],
      ["a joiner was claimed too recently", { status: "OPEN", settlement: null }, new Date(NOW.getTime() - HOUR)],
      ["nobody who owes is still held", { status: "OPEN", settlement: null }, null],
    ])("releases nobody when %s", async (_label, group, lastClaimed) => {
      mocks.claimedGroupFindUnique.mockResolvedValue({ organiserBookingId: "org-booking-1", ...group });
      mocks.lastClaimedFindMany.mockResolvedValue(lastClaimed ? [claimedAt(lastClaimed)] : []);

      expect((await reapStaleGroupSettlements(NOW)).reaped).toBe(0);
      expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
      expect(mocks.sendSettlementExpired).not.toHaveBeenCalled();
    });

    it("keeps releasing the rest when one group fails", async () => {
      const group = staleSettlement().groupBooking;
      mocks.claimedGroupFindMany.mockResolvedValue([
        { id: "group-bad", ...group },
        { id: "group-good", ...group },
      ]);
      mocks.transaction.mockRejectedValueOnce(new Error("deadlock"));

      expect(await reapStaleGroupSettlements(NOW)).toMatchObject({ scanned: 2, reaped: 1 });
    });
  });

  it("scans a refunded settlement only while its group is live and somebody still holds an unpaid bed on it", () => {
    expect(reapableSettlementWhere(NOW)).toEqual({
      OR: [
        { status: { in: [PaymentStatus.PENDING, PaymentStatus.FAILED] } },
        {
          status: PaymentStatus.REFUNDED,
          groupBooking: {
            status: { not: "CANCELLED" },
            organiserBooking: {
              checkOut: { gt: NOW },
              linkedBookings: { some: OWES },
            },
          },
        },
      ],
    });
  });
});

describe("resume of interrupted organiser-cancel cleanups (#1236)", () => {
  it("re-drives an interrupted cleanup with the organiser member as actor", async () => {
    mocks.settlementFindMany.mockResolvedValue([]);
    mocks.groupBookingFindMany.mockResolvedValue([
      { organiserBookingId: "org-booking-9", organiserMemberId: "member-9" },
    ]);

    const result = await reapStaleGroupSettlements(NOW);

    expect(mocks.settleGroupBookingOnOrganiserCancel).toHaveBeenCalledTimes(1);
    // Actor is the real organiser Member FK; the cron tag stands in for an IP.
    // #5604: and the year-end this run resolved, so the cleanup does not re-read it.
    expect(mocks.settleGroupBookingOnOrganiserCancel).toHaveBeenCalledWith(
      "org-booking-9",
      "member-9",
      "cron:group-cancel-resume",
      CLUB_FORMAT_TEST,
      6,
    );
    expect(result.scannedInterruptedCancels).toBe(1);
    expect(result.resumedInterruptedCancels).toBe(1);
  });

  it("resolves the year-end once per run, and not at all with nothing to resume (#5604)", async () => {
    mocks.settlementFindMany.mockResolvedValue([]);
    mocks.groupBookingFindMany.mockResolvedValue([]);
    yearEnd.refresh.mockClear();
    await reapStaleGroupSettlements(NOW);
    expect(yearEnd.refresh).not.toHaveBeenCalled();

    mocks.groupBookingFindMany.mockResolvedValue([
      { organiserBookingId: "org-booking-1", organiserMemberId: "member-1" },
      { organiserBookingId: "org-booking-2", organiserMemberId: "member-2" },
    ]);
    await reapStaleGroupSettlements(NOW);
    expect(yearEnd.refresh).toHaveBeenCalledTimes(1);
  });

  it("scans fenced ORGANISER_PAYS groups only when active cleanup children remain past grace", async () => {
    mocks.settlementFindMany.mockResolvedValue([]);

    await reapStaleGroupSettlements(NOW);

    // Group status is deliberately not a filter: CANCELLED is now the durable
    // fence written first. Remaining active children identify interrupted work.
    expect(mocks.groupBookingFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          paymentMode: GroupBookingPaymentMode.ORGANISER_PAYS,
          organiserBooking: {
            status: BookingStatus.CANCELLED,
            deletedAt: null,
            updatedAt: { lt: new Date(NOW.getTime() - 15 * 60 * 1000) },
            linkedBookings: {
              some: {
                organiserSettled: true,
                deletedAt: null,
                status: {
                  in: [
                    BookingStatus.AWAITING_REVIEW,
                    BookingStatus.PAYMENT_PENDING,
                    BookingStatus.CONFIRMED,
                    BookingStatus.PAID,
                  ],
                },
              },
            },
          },
        },
        select: { organiserBookingId: true, organiserMemberId: true },
      })
    );
  });

  it("keeps re-driving the rest when one resume throws", async () => {
    mocks.settlementFindMany.mockResolvedValue([]);
    mocks.groupBookingFindMany.mockResolvedValue([
      { organiserBookingId: "org-bad", organiserMemberId: "member-bad" },
      { organiserBookingId: "org-good", organiserMemberId: "member-good" },
    ]);
    mocks.settleGroupBookingOnOrganiserCancel
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce(undefined);

    const result = await reapStaleGroupSettlements(NOW);

    expect(mocks.settleGroupBookingOnOrganiserCancel).toHaveBeenCalledTimes(2);
    expect(result.scannedInterruptedCancels).toBe(2);
    // Only the successful re-drive increments the resumed counter.
    expect(result.resumedInterruptedCancels).toBe(1);
  });

  it("does nothing when there are no interrupted cleanups", async () => {
    mocks.settlementFindMany.mockResolvedValue([]);
    mocks.groupBookingFindMany.mockResolvedValue([]);

    const result = await reapStaleGroupSettlements(NOW);

    expect(mocks.settleGroupBookingOnOrganiserCancel).not.toHaveBeenCalled();
    expect(result.scannedInterruptedCancels).toBe(0);
    expect(result.resumedInterruptedCancels).toBe(0);
  });
});

describe("#4042: the reaper retries group organiser hand-back alerts, keyed on the task", () => {
  it("sweeps unsent alerts older than the resume grace on every run, and counts what it sent", async () => {
    handBackAlerts.resendUnsentGroupOrganiserHandBackAlerts.mockResolvedValueOnce(2);

    const result = await reapStaleGroupSettlements(NOW);

    expect(handBackAlerts.resendUnsentGroupOrganiserHandBackAlerts).toHaveBeenCalledWith(new Date(NOW.getTime() - 15 * 60 * 1000), CLUB_FORMAT_TEST);
    expect(result.resentHandBackAlerts).toBe(2);
  });

  it("runs the sweep even when an earlier step throws, then lets that error through", async () => {
    mocks.settlementFindMany.mockRejectedValueOnce(new Error("settlement read failed"));

    await expect(reapStaleGroupSettlements(NOW)).rejects.toThrow("settlement read failed");

    expect(handBackAlerts.resendUnsentGroupOrganiserHandBackAlerts).toHaveBeenCalledTimes(1);
  });

  it("runs the sweep even when the resume phase's read throws", async () => {
    mocks.groupBookingFindMany.mockRejectedValueOnce(new Error("resume read failed"));

    await expect(reapStaleGroupSettlements(NOW)).rejects.toThrow("resume read failed");

    expect(handBackAlerts.resendUnsentGroupOrganiserHandBackAlerts).toHaveBeenCalledTimes(1);
  });

  it("a failed sweep never fails the reap", async () => {
    handBackAlerts.resendUnsentGroupOrganiserHandBackAlerts.mockRejectedValueOnce(new Error("db down"));

    await expect(reapStaleGroupSettlements(NOW)).resolves.toMatchObject({ resentHandBackAlerts: 0 });
  });
});
