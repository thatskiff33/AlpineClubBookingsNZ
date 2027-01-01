import { beforeEach, describe, expect, it, vi } from "vitest";
import { openReviewDoesNotBlockNewPaymentFilter } from "@/lib/booking-review";
import {
  BookingStatus,
  GroupBookingPaymentMode,
  GroupBookingStatus,
  PaymentSource,
  PaymentStatus,
} from "@prisma/client";

const mocks = vi.hoisted(() => ({
  groupBookingFindUnique: vi.fn(),
  bookingFindMany: vi.fn(),
  bookingFindUnique: vi.fn(),
  bookingUpdate: vi.fn(),
  bookingUpdateMany: vi.fn(),
  bookingSwitchPayer: vi.fn(),
  bookingEventCreateMany: vi.fn(),
  paymentUpsert: vi.fn(),
  settlementUpsert: vi.fn(),
  settlementFindUnique: vi.fn(),
  settlementFindFirst: vi.fn(),
  settlementUpdate: vi.fn(),
  settlementUpdateMany: vi.fn(),
  txExecuteRaw: vi.fn(),
  transaction: vi.fn(),
  createPaymentIntent: vi.fn(),
  findOrCreateCustomer: vi.fn(),
  getPaymentIntent: vi.fn(),
  cancelPaymentIntent: vi.fn(),
  checkCapacity: vi.fn(),
  reconcileBedAllocations: vi.fn(),
  enqueueHostingCoverage: vi.fn(),
  settleHostingCoverage: vi.fn(),
  recordBookingEvent: vi.fn(),
  enqueueXeroInvoice: vi.fn(),
  enqueueSettlementInvoice: vi.fn(),
  kickXero: vi.fn(),
  loadModuleFlags: vi.fn(),
  sendSettlementReceipt: vi.fn(),
  sendJoinSettled: vi.fn(),
  sendJoinPaySelf: vi.fn(),
  sendStartedStayAlert: vi.fn(),
  sendPaymentFailureAlert: vi.fn(),
  claimAlertCooldown: vi.fn(),
  lodgeFindFirst: vi.fn(),
  acquireLodgeCapacityLock: vi.fn(),
  // #2576 §9: committing a group child CONFIRMED records the bounded same-owner
  // hosting re-evaluation in the same transaction. No policy row is returned, so the
  // resolver lands on the built-in default (the rule off) and the enqueue is a
  // no-op — which is what every existing expectation in this suite assumes.
  adultMemberHostingPolicyFindMany: vi.fn().mockResolvedValue([]),
  hostingCoverageReevaluationCreate: vi.fn().mockResolvedValue({ id: "hcr_1" }),
  hostingCoverageReevaluationFindMany: vi.fn().mockResolvedValue([]),
  // #3642: retiring an invoice the settlement abandoned.
  abandonInvoice: vi.fn(),
  // #3642: the bound invoice read in Xero before a replacement, and the
  // operator alert when it has started being paid.
  readInvoiceState: vi.fn(),
  alertInvoice: vi.fn(),
  // ALP-1126: a card settle that fails gives its beds to the waitlist.
  processWaitlistForDates: vi.fn(),
}));

// The transaction client exposes the same nested method mocks; the callback runs
// synchronously against it so assertions can inspect every write.
const txClient = {
  $executeRaw: mocks.txExecuteRaw,
  groupBooking: { findUnique: mocks.groupBookingFindUnique },
  lodge: { findFirst: mocks.lodgeFindFirst },
  booking: {
    findUnique: mocks.bookingFindUnique,
    findMany: mocks.bookingFindMany,
    update: mocks.bookingUpdate,
    updateMany: mocks.bookingUpdateMany,
    // #3672: the payer switch returns the rows it changed.
    updateManyAndReturn: mocks.bookingSwitchPayer,
  },
  bookingEvent: { createMany: mocks.bookingEventCreateMany },
  payment: { upsert: mocks.paymentUpsert },
  groupBookingSettlement: {
    upsert: mocks.settlementUpsert,
    findUnique: mocks.settlementFindUnique,
    update: mocks.settlementUpdate,
    updateMany: mocks.settlementUpdateMany,
  },
  adultMemberHostingPolicy: { findMany: mocks.adultMemberHostingPolicyFindMany },
  hostingCoverageReevaluation: {
    create: mocks.hostingCoverageReevaluationCreate,
  },
};

vi.mock("@/lib/prisma", () => ({
  prisma: {
    groupBooking: { findUnique: mocks.groupBookingFindUnique },
    booking: { findMany: mocks.bookingFindMany },
    groupBookingSettlement: {
      upsert: mocks.settlementUpsert,
      findUnique: mocks.settlementFindUnique,
      findFirst: mocks.settlementFindFirst,
      update: mocks.settlementUpdate,
      updateMany: mocks.settlementUpdateMany,
    },
    internetBankingPaymentSettings: {
      findUnique: vi.fn().mockResolvedValue(null),
    },
    // #2576 §8: the post-commit drain reads this on the base client and finds
    // nothing, so the settlement path is unchanged.
    hostingCoverageReevaluation: {
      findMany: mocks.hostingCoverageReevaluationFindMany,
    },
    $transaction: mocks.transaction,
  },
}));
vi.mock("@/lib/stripe", () => ({
  createPaymentIntent: mocks.createPaymentIntent,
  findOrCreateCustomer: mocks.findOrCreateCustomer,
  getPaymentIntent: mocks.getPaymentIntent,
  cancelPaymentIntentIfCancellable: mocks.cancelPaymentIntent,
}));
vi.mock("@/lib/capacity", () => ({
  checkCapacityForGuestRanges: mocks.checkCapacity,
  acquireLodgeCapacityLock: mocks.acquireLodgeCapacityLock,
}));
vi.mock("@/lib/bed-allocation-lifecycle", () => ({
  reconcileBedAllocationsForBooking: mocks.reconcileBedAllocations,
  reconcileBedAllocationsForBookingWithLodgeLockHeld:
    mocks.reconcileBedAllocations,
}));
vi.mock("@/lib/adult-member-hosting-review", () => ({
  enqueueOwnHostingCoverageReevaluation: mocks.enqueueHostingCoverage,
}));
vi.mock("@/lib/adult-member-hosting-coverage-drain", () => ({
  settleHostingCoverageAfterCommit: mocks.settleHostingCoverage,
}));
vi.mock("@/lib/booking-events", () => ({
  recordBookingEvent: mocks.recordBookingEvent,
}));
vi.mock("@/lib/waitlist", () => ({
  processWaitlistForDates: mocks.processWaitlistForDates,
}));
// #3854: the children's ledger lines are proved in booking-ledger-group-settlement-posting.test.ts and against
// PostgreSQL (booking-ledger-group-settlement.realdb.test.ts); here only the call is observed.
const groupLedger = vi.hoisted(() => ({
  postGroupSettlementLedgerLines: vi.fn<(input: unknown) => Promise<number>>(async () => 0),
}));
vi.mock("@/lib/booking-ledger-group-settlement-sync", () => groupLedger);
vi.mock("@/lib/xero-operation-outbox", () => ({
  enqueueXeroBookingInvoiceOperation: mocks.enqueueXeroInvoice,
  kickQueuedXeroOutboxOperationsIfConnected: mocks.kickXero,
}));
vi.mock("@/lib/xero-group-settlement-invoice-outbox", () => ({
  enqueueXeroGroupSettlementInvoiceOperation: mocks.enqueueSettlementInvoice,
}));
vi.mock("@/lib/xero-group-settlement-invoice-voids", () => ({
  readGroupSettlementInvoiceState: mocks.readInvoiceState,
  describeGroupSettlementInvoiceMoney: () => "$50.00 paid",
}));
vi.mock("@/lib/group-settlement-invoice-alerts", () => ({
  alertGroupSettlementInvoice: mocks.alertInvoice,
}));
vi.mock("@/lib/xero-group-settlement-void-outbox", () => ({
  abandonGroupSettlementInvoiceInTx: mocks.abandonInvoice,
}));
vi.mock("@/lib/module-settings", async (importOriginal) => ({
  // #2307 pulled @/lib/admin-modules into this suite's graph (via the
  // member-guest add policy on the booking paths), and admin-modules re-exports
  // module-settings helpers at module scope — so the bare object mock now
  // breaks the import. Keep the real module and override only the flag loader.
  ...((await importOriginal()) as typeof import("@/lib/module-settings")),
  loadEffectiveModuleFlags: mocks.loadModuleFlags,
}));
vi.mock("@/lib/alert-cooldown", () => ({
  ALERT_ONCE_EVER_WINDOW_MS: 36_500 * 86_400_000,
  claimAlertCooldown: mocks.claimAlertCooldown,
  confirmAlertCooldownSend: vi.fn().mockResolvedValue(undefined),
  releaseAlertCooldown: vi.fn().mockResolvedValue(undefined),
  deferAlertCooldown: vi.fn().mockResolvedValue(undefined),
  ALERT_NOBODY_ELIGIBLE_RETRY_MS: 86_400_000,
}));
// #3672: the club's day for the started-stay rule, pinned so a joiner's
// check-in is judged against a fixed today.
vi.mock("@/lib/club-time-zone-runtime", () => ({
  readClubTimeZoneOutsideRequest: vi.fn(async () => "Pacific/Auckland"),
}));
vi.mock("@/lib/email", () => ({
  sendGroupSettlementReceiptEmail: mocks.sendSettlementReceipt,
  sendGroupJoinSettledEmail: mocks.sendJoinSettled,
  sendGroupJoinPaySelfEmail: mocks.sendJoinPaySelf,
  sendAdminGroupJoinerStartedStayAlert: mocks.sendStartedStayAlert,
  sendAdminPaymentFailureAlert: mocks.sendPaymentFailureAlert,
}));
vi.mock("@/lib/logger", () => ({
  default: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));
// #3567: the club's format is resolved through this double so a test can make
// the club's currency one no card can be charged in. Its default (beforeEach)
// is the house fixture, so every other case reads the format it always did.
const clubFormatMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/club-format-server", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/club-format-server")),
  clubFormatValues: (...a: unknown[]) => clubFormatMock(...a),
}));

import {
  createGroupSettlementIntent,
  applyGroupSettlementSucceeded,
  applyGroupSettlementSucceededFromInvoice,
  markGroupSettlementIntentFailed,
  markGroupSettlementIntentRefunded,
} from "@/lib/group-settlement";
import { GroupBookingError } from "@/lib/group-booking";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { BELOW_STRIPE_MINIMUM_CODE, BELOW_STRIPE_MINIMUM_MEMBER_MESSAGE, UNSUPPORTED_CHARGE_CURRENCY_MEMBER_MESSAGE } from "@/lib/stripe-charge-currency";
import {
  PAYMENT_PROCESSING_CODE,
  PAYMENT_PROCESSING_MESSAGE,
} from "@/lib/payment-recovery-contract";

const ORGANISER = "organiser-1";
const ORG_BOOKING = "org-booking-1";
const GROUP_ID = "group-1";

/** #3642: the settlement row a card settle re-reads under the lock. */
function cardLockRow(paymentIntentId: string) {
  return {
    status: PaymentStatus.PENDING,
    source: PaymentSource.STRIPE,
    stripePaymentIntentId: paymentIntentId,
  };
}

/** ALP-1113: when the settlement row last changed, which tells one card attempt from the next. */
const SETTLEMENT_WRITTEN = new Date("2026-06-30T00:00:00.000Z");

function organiserPaysGroup({ settlement = null, ...overrides }: Record<string, unknown> = {}) {
  return {
    id: GROUP_ID,
    organiserMemberId: ORGANISER,
    organiserBookingId: ORG_BOOKING,
    paymentMode: GroupBookingPaymentMode.ORGANISER_PAYS,
    organiserMember: {
      id: ORGANISER,
      email: "org@example.com",
      firstName: "Olive",
      lastName: "Organiser",
    },
    organiserBooking: { checkIn: new Date("2026-07-01") },
    settlement: settlement && { updatedAt: SETTLEMENT_WRITTEN, ...settlement },
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  // #3672: `clearAllMocks` keeps queued `mockResolvedValueOnce` values, so a
  // test that stops short of consuming its queue leaks the rest into the next
  // one. Reset every hoisted mock; the defaults below are re-applied.
  for (const mock of Object.values(mocks)) mock.mockReset();
  clubFormatMock.mockResolvedValue(CLUB_FORMAT_TEST);
  // The transaction callback runs against the shared txClient by default.
  mocks.transaction.mockImplementation(async (cb: (tx: typeof txClient) => unknown) =>
    cb(txClient)
  );
  mocks.txExecuteRaw.mockResolvedValue(undefined);
  mocks.lodgeFindFirst.mockResolvedValue({ id: "lodge-1" });
  mocks.acquireLodgeCapacityLock.mockResolvedValue(undefined);
  mocks.reconcileBedAllocations.mockResolvedValue(undefined);
  mocks.enqueueHostingCoverage.mockResolvedValue(undefined);
  mocks.settleHostingCoverage.mockResolvedValue(undefined);
  mocks.recordBookingEvent.mockResolvedValue(undefined);
  mocks.enqueueXeroInvoice.mockResolvedValue({ queueOperationId: null });
  mocks.enqueueSettlementInvoice.mockResolvedValue({ queueOperationId: "op_settle_1" });
  mocks.kickXero.mockResolvedValue(undefined);
  mocks.loadModuleFlags.mockResolvedValue({
    xeroIntegration: true,
    internetBankingPayments: true,
  });
  mocks.settlementUpsert.mockResolvedValue({ id: "settle-1", groupBookingId: GROUP_ID });
  mocks.settlementUpdateMany.mockResolvedValue({ count: 1 });
  mocks.bookingUpdateMany.mockResolvedValue({ count: 1 });
  mocks.findOrCreateCustomer.mockResolvedValue({ id: "cus_123" });
  // #3635: every existing organiser intent is now read before the lock. Unless a
  // case says otherwise it is an ordinary unpaid intent the attempt leaves behind.
  mocks.getPaymentIntent.mockResolvedValue({
    id: "pi_existing",
    status: "requires_payment_method",
    client_secret: null,
    currency: "nzd",
    amount: 0,
  });
  mocks.createPaymentIntent.mockResolvedValue({
    id: "pi_settle_1",
    client_secret: "cs_settle_1",
  });
  mocks.sendSettlementReceipt.mockResolvedValue(undefined);
  mocks.sendJoinSettled.mockResolvedValue(undefined);
  mocks.sendJoinPaySelf.mockResolvedValue(undefined);
  mocks.sendStartedStayAlert.mockResolvedValue({
    deliveryAllowed: true,
    recipients: 1,
    sent: 1,
    queuedForRetry: 0,
    notDelivered: 0,
  });
  mocks.claimAlertCooldown.mockResolvedValue(true);
  // #3672: by default the paid bill left nobody behind.
  mocks.bookingSwitchPayer.mockResolvedValue([]);
  mocks.bookingEventCreateMany.mockResolvedValue({ count: 0 });
  mocks.cancelPaymentIntent.mockResolvedValue(null);
  mocks.processWaitlistForDates.mockResolvedValue(undefined);
});

describe("createGroupSettlementIntent", () => {
  it("404s for an unknown code", async () => {
    mocks.groupBookingFindUnique.mockResolvedValue(null);
    await expect(createGroupSettlementIntent("NOPE2345", ORGANISER)).rejects.toMatchObject(
      { status: 404 }
    );
  });

  it("403s when the caller is not the organiser", async () => {
    mocks.groupBookingFindUnique.mockResolvedValue(organiserPaysGroup());
    await expect(
      createGroupSettlementIntent("ABCD2345", "someone-else")
    ).rejects.toMatchObject({ status: 403 });
  });

  it("409s for an each-pays-own group", async () => {
    mocks.groupBookingFindUnique.mockResolvedValue(
      organiserPaysGroup({ paymentMode: GroupBookingPaymentMode.EACH_PAYS_OWN })
    );
    await expect(
      createGroupSettlementIntent("ABCD2345", ORGANISER)
    ).rejects.toBeInstanceOf(GroupBookingError);
  });

  it("reports already_settled when a prior settlement succeeded", async () => {
    mocks.groupBookingFindUnique.mockResolvedValue(
      organiserPaysGroup({
        settlement: { status: PaymentStatus.SUCCEEDED, amountCents: 9000 },
      })
    );
    const result = await createGroupSettlementIntent("ABCD2345", ORGANISER);
    expect(result).toEqual({
      outcome: "already_settled",
      amountCents: 9000,
      childCount: 0,
    });
    expect(mocks.createPaymentIntent).not.toHaveBeenCalled();
  });

  it("reports nothing_to_settle when there are no settleable children", async () => {
    mocks.groupBookingFindUnique.mockResolvedValue(organiserPaysGroup());
    mocks.bookingFindMany.mockResolvedValue([]);
    const result = await createGroupSettlementIntent("ABCD2345", ORGANISER);
    expect(result.outcome).toBe("nothing_to_settle");
    expect(mocks.createPaymentIntent).not.toHaveBeenCalled();
  });

  // ALP-1276 (`INV-MOD-013`): as a joiner parked for review already is.
  it("leaves out a joiner whose review is still open, and asks for the others only", async () => {
    mocks.groupBookingFindUnique.mockResolvedValue(organiserPaysGroup());
    const child = (id: string, status: BookingStatus) => ({ id, finalPriceCents: 4500, status });
    mocks.bookingFindMany.mockResolvedValue([child("child-1", BookingStatus.CONFIRMED), child("child-3", BookingStatus.CONFIRMED)]);
    mocks.bookingFindMany.mockResolvedValueOnce([
      child("child-1", BookingStatus.PAYMENT_PENDING),
      child("child-2", BookingStatus.PAYMENT_PENDING),
      child("child-3", BookingStatus.CONFIRMED),
    ]);
    // Read under the locks: child-2's review opened after the list was read. A CONFIRMED one is not held back (#1100).
    mocks.bookingFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) => ({
      id: where.id,
      status: where.id === "child-3" ? BookingStatus.CONFIRMED : BookingStatus.PAYMENT_PENDING,
      requiresAdminReview: where.id !== "child-1",
      adminReviewStatus: where.id === "child-1" ? null : "PENDING",
      finalPriceCents: 4500,
      checkIn: new Date("2026-07-01"),
      checkOut: new Date("2026-07-03"),
      guests: [],
    }));
    mocks.checkCapacity.mockResolvedValue({ available: true, nightDetails: [] });

    const result = await createGroupSettlementIntent("ABCD2345", ORGANISER);

    expect(result).toMatchObject({ outcome: "ready", amountCents: 9000, childCount: 2 });
    expect(mocks.bookingUpdateMany).toHaveBeenCalledTimes(1);
    expect(mocks.bookingFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining(openReviewDoesNotBlockNewPaymentFilter()) }),
    );
  });

  it("a joiner waiting for an officer is on no organiser bill", async () => {
    mocks.groupBookingFindUnique.mockResolvedValue(organiserPaysGroup());
    mocks.bookingFindMany.mockResolvedValue([]);
    await createGroupSettlementIntent("ABCD2345", ORGANISER);
    const [{ where }] = mocks.bookingFindMany.mock.calls[0]!;
    expect(where.status.in).toEqual([BookingStatus.PAYMENT_PENDING, BookingStatus.CONFIRMED]);
  });

  it("commits children to CONFIRMED and opens one combined intent", async () => {
    mocks.groupBookingFindUnique.mockResolvedValue(organiserPaysGroup());
    mocks.bookingFindMany.mockResolvedValue([
      { id: "child-1", finalPriceCents: 4500, status: BookingStatus.PAYMENT_PENDING },
      { id: "child-2", finalPriceCents: 4500, status: BookingStatus.PAYMENT_PENDING },
    ]);
    // Inside the commit transaction each child re-reads as still PAYMENT_PENDING.
    mocks.bookingFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) => ({
      id: where.id,
      status: BookingStatus.PAYMENT_PENDING,
      checkIn: new Date("2026-07-01"),
      checkOut: new Date("2026-07-03"),
      guests: [],
    }));
    mocks.checkCapacity.mockResolvedValue({ available: true, nightDetails: [] });

    const result = await createGroupSettlementIntent("ABCD2345", ORGANISER);

    expect(result.outcome).toBe("ready");
    expect(result.amountCents).toBe(9000);
    expect(result.childCount).toBe(2);
    expect(result.clientSecret).toBe("cs_settle_1");
    // Both children committed to CONFIRMED.
    expect(mocks.bookingUpdateMany).toHaveBeenCalledTimes(2);
    expect(mocks.bookingUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: BookingStatus.PAYMENT_PENDING,
        }),
        data: expect.objectContaining({ status: BookingStatus.CONFIRMED }),
      })
    );
    expect(mocks.enqueueHostingCoverage).toHaveBeenCalledTimes(2);
    expect(mocks.settleHostingCoverage).toHaveBeenCalledTimes(1);
    expect(mocks.enqueueHostingCoverage.mock.invocationCallOrder.at(-1)!).toBeLessThan(
      mocks.settleHostingCoverage.mock.invocationCallOrder[0],
    );
    expect(mocks.settleHostingCoverage.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.createPaymentIntent.mock.invocationCallOrder[0],
    );
    // One combined intent for the full total, tagged for the settlement webhook.
    expect(mocks.createPaymentIntent).toHaveBeenCalledWith(
      expect.objectContaining({
        amountCents: 9000,
        metadata: expect.objectContaining({
          type: "group_settlement",
          groupBookingId: GROUP_ID,
        }),
      })
    );
    expect(mocks.settlementUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          stripePaymentIntentId: "pi_settle_1",
          amountCents: 9000,
          status: PaymentStatus.PENDING,
        }),
      })
    );
  });

  it("runs no allocation, hosting, or provider side effect after a lost child claim", async () => {
    mocks.groupBookingFindUnique.mockResolvedValue(organiserPaysGroup());
    mocks.bookingFindMany.mockResolvedValue([
      {
        id: "child-1",
        finalPriceCents: 4500,
        status: BookingStatus.PAYMENT_PENDING,
      },
    ]);
    mocks.bookingFindUnique.mockResolvedValue({
      id: "child-1",
      lodgeId: "lodge-1",
      status: BookingStatus.PAYMENT_PENDING,
      checkIn: new Date("2026-07-01"),
      checkOut: new Date("2026-07-03"),
      guests: [],
    });
    mocks.checkCapacity.mockResolvedValue({ available: true, nightDetails: [] });
    mocks.bookingUpdateMany.mockResolvedValueOnce({ count: 0 });

    await expect(
      createGroupSettlementIntent("ABCD2345", ORGANISER),
    ).rejects.toMatchObject({ status: 409 });

    expect(mocks.bookingUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "child-1",
        status: BookingStatus.PAYMENT_PENDING,
      },
      data: expect.objectContaining({ status: BookingStatus.CONFIRMED }),
    });
    expect(mocks.reconcileBedAllocations).not.toHaveBeenCalled();
    expect(mocks.enqueueHostingCoverage).not.toHaveBeenCalled();
    expect(mocks.settleHostingCoverage).not.toHaveBeenCalled();
    expect(mocks.createPaymentIntent).not.toHaveBeenCalled();
    expect(mocks.enqueueSettlementInvoice).not.toHaveBeenCalled();
  });

  it("locks the CHILD's lodge, not the default, when committing children (H1)", async () => {
    // A group whose children live at a NON-default lodge. The capacity claim
    // (PAYMENT_PENDING -> CONFIRMED) must serialise under hash(childLodge), so
    // it contends with booking creators at that lodge; locking the default
    // lodge would leave them unserialised (overbooking race).
    const CHILD_LODGE = "lodge-child";
    mocks.groupBookingFindUnique.mockResolvedValue(organiserPaysGroup());
    mocks.lodgeFindFirst.mockResolvedValue({ id: "lodge-1" }); // default lodge
    mocks.bookingFindMany
      // 1) loadSettleableChildren
      .mockResolvedValueOnce([
        { id: "child-1", finalPriceCents: 4500, status: BookingStatus.PAYMENT_PENDING },
      ])
      // 2) commitChildrenToConfirmed's pre-lock lodge read
      .mockResolvedValueOnce([{ lodgeId: CHILD_LODGE }])
      // 3) and 4) the claim's re-total, then the attach's
      .mockResolvedValueOnce([{ id: "child-1", finalPriceCents: 4500 }])
      .mockResolvedValueOnce([{ id: "child-1", finalPriceCents: 4500 }]);
    mocks.bookingFindUnique.mockResolvedValue({
      id: "child-1",
      finalPriceCents: 4500,
      lodgeId: CHILD_LODGE,
      status: BookingStatus.PAYMENT_PENDING,
      checkIn: new Date("2026-07-01"),
      checkOut: new Date("2026-07-03"),
      guests: [],
    });
    mocks.checkCapacity.mockResolvedValue({ available: true, nightDetails: [] });

    const result = await createGroupSettlementIntent("ABCD2345", ORGANISER);

    expect(result.outcome).toBe("ready");
    // The lodge is read from a dedicated pre-lock query keyed only on lodgeId.
    expect(mocks.bookingFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ select: { lodgeId: true } })
    );
    // The advisory lock is keyed to the CHILD's lodge, never the default.
    expect(mocks.acquireLodgeCapacityLock).toHaveBeenCalledWith(txClient, CHILD_LODGE);
    expect(mocks.acquireLodgeCapacityLock).not.toHaveBeenCalledWith(txClient, "lodge-1");
    // ...and the capacity check itself is scoped to the child's lodge.
    expect(mocks.checkCapacity).toHaveBeenCalledWith(
      CHILD_LODGE,
      new Date("2026-07-01"),
      new Date("2026-07-03"),
      [],
      "child-1",
      txClient
    );
  });

  it("aborts (409) and charges nothing when a child no longer fits", async () => {
    mocks.groupBookingFindUnique.mockResolvedValue(organiserPaysGroup());
    mocks.bookingFindMany.mockResolvedValue([
      { id: "child-1", finalPriceCents: 4500, status: BookingStatus.PAYMENT_PENDING },
    ]);
    mocks.bookingFindUnique.mockResolvedValue({
      id: "child-1",
      status: BookingStatus.PAYMENT_PENDING,
      checkIn: new Date("2026-07-01"),
      checkOut: new Date("2026-07-03"),
      guests: [],
    });
    mocks.checkCapacity.mockResolvedValue({
      available: false,
      nightDetails: [{ date: new Date("2026-07-01"), availableBeds: -1 }],
    });

    await expect(
      createGroupSettlementIntent("ABCD2345", ORGANISER)
    ).rejects.toMatchObject({ status: 409, code: "CAPACITY_EXCEEDED" });
    expect(mocks.createPaymentIntent).not.toHaveBeenCalled();
  });

  /**
   * #2930 — the organiser is a MEMBER, and this 409's `details` is returned to
   * them verbatim by `POST /api/group-bookings/[code]/settle`.
   *
   * The list was built inline here by filtering `availableBeds < 0`. A
   * whole-lodge-held night is pinned to exactly 0 available beds and never goes
   * negative (`INV-CAP-021`), so a refusal caused only by a hold handed the
   * organiser an EMPTY `fullNights` where genuine fullness handed them a
   * populated one — the tell ADR-001 decision 6 forbids, on a second member
   * surface. Both cases now go through `getCapacityFullNights`.
   */
  it("names a whole-lodge-held night in the refusal, exactly as a full one (#2930)", async () => {
    mocks.groupBookingFindUnique.mockResolvedValue(organiserPaysGroup());
    mocks.bookingFindMany.mockResolvedValue([
      { id: "child-1", finalPriceCents: 4500, status: BookingStatus.PAYMENT_PENDING },
    ]);
    mocks.bookingFindUnique.mockResolvedValue({
      id: "child-1",
      status: BookingStatus.PAYMENT_PENDING,
      checkIn: new Date("2026-07-01"),
      checkOut: new Date("2026-07-03"),
      guests: [],
    });
    // A held night as the engine reports it: full lodge, zero free beds, and
    // never a negative number.
    mocks.checkCapacity.mockResolvedValue({
      available: false,
      nightDetails: [
        {
          date: new Date("2026-07-01"),
          occupiedBeds: 20,
          availableBeds: 0,
          wholeLodgeHeld: true,
        },
      ],
    });

    await expect(
      createGroupSettlementIntent("ABCD2345", ORGANISER)
    ).rejects.toMatchObject({
      status: 409,
      code: "CAPACITY_EXCEEDED",
      details: { bookingId: "child-1", fullNights: ["2026-07-01"] },
    });
  });

  /**
   * #2930 — the same line mapped `n.date`, which is a `Date`, so this ONE
   * refusal put an instant on the wire (`"2026-07-01T00:00:00.000Z"`) where
   * every other capacity refusal emits the lodge night as a date-only string
   * (`INV-DATE-014`). A member reading two refusals from the same club got two
   * different spellings of the same day.
   */
  it("emits the full nights as date-only strings, not serialised instants (#2930)", async () => {
    mocks.groupBookingFindUnique.mockResolvedValue(organiserPaysGroup());
    mocks.bookingFindMany.mockResolvedValue([
      { id: "child-1", finalPriceCents: 4500, status: BookingStatus.PAYMENT_PENDING },
    ]);
    mocks.bookingFindUnique.mockResolvedValue({
      id: "child-1",
      status: BookingStatus.PAYMENT_PENDING,
      checkIn: new Date("2026-07-01"),
      checkOut: new Date("2026-07-03"),
      guests: [],
    });
    mocks.checkCapacity.mockResolvedValue({
      available: false,
      nightDetails: [
        { date: new Date("2026-07-01"), occupiedBeds: 21, availableBeds: -1 },
      ],
    });

    let thrown: unknown;
    try {
      await createGroupSettlementIntent("ABCD2345", ORGANISER);
    } catch (error) {
      thrown = error;
    }

    // Asserted through the wire form the settle route returns, because that is
    // where the `Date` used to become an ISO instant.
    const details = (thrown as { details: { fullNights: unknown[] } }).details;
    expect(JSON.parse(JSON.stringify(details.fullNights))).toEqual(["2026-07-01"]);
  });

  // #1771, ALP-1288 — a full lodge does not stop the settle for a joiner whose
  // beds are already their own.
  it.each([
    ["let in over capacity", { capacityOverriddenAt: new Date("2026-06-01") }],
    ["whose beds an officer is holding", { adminCapacityHoldAt: new Date("2026-06-01") }],
  ])("settles on a full lodge for a joiner %s", async (_which, keepsBeds) => {
    mocks.groupBookingFindUnique.mockResolvedValue(organiserPaysGroup());
    mocks.bookingFindMany.mockResolvedValue([
      { id: "child-1", finalPriceCents: 4500, status: BookingStatus.PAYMENT_PENDING },
    ]);
    mocks.bookingFindUnique.mockResolvedValue({
      id: "child-1",
      status: BookingStatus.PAYMENT_PENDING,
      checkIn: new Date("2026-07-01"),
      checkOut: new Date("2026-07-03"),
      ...keepsBeds,
      guests: [],
    });
    mocks.checkCapacity.mockResolvedValue({
      available: false,
      nightDetails: [{ date: new Date("2026-07-01"), availableBeds: -1 }],
    });

    const result = await createGroupSettlementIntent("ABCD2345", ORGANISER);

    expect(result.outcome).toBe("ready");
    // The child is committed to CONFIRMED, not aborted.
    expect(mocks.bookingUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: BookingStatus.PAYMENT_PENDING,
        }),
        data: expect.objectContaining({ status: BookingStatus.CONFIRMED }),
      })
    );
    expect(mocks.createPaymentIntent).toHaveBeenCalled();
  });

  it("internet banking: commits children, enqueues one combined invoice, opens no Stripe intent", async () => {
    mocks.groupBookingFindUnique.mockResolvedValue(organiserPaysGroup());
    mocks.bookingFindMany.mockResolvedValue([
      { id: "child-1", finalPriceCents: 4500, status: BookingStatus.PAYMENT_PENDING },
      { id: "child-2", finalPriceCents: 4500, status: BookingStatus.PAYMENT_PENDING },
    ]);
    mocks.bookingFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) => ({
      id: where.id,
      status: BookingStatus.PAYMENT_PENDING,
      checkIn: new Date("2026-07-01"),
      checkOut: new Date("2026-07-03"),
      guests: [],
    }));
    mocks.checkCapacity.mockResolvedValue({ available: true, nightDetails: [] });

    const result = await createGroupSettlementIntent(
      "ABCD2345",
      ORGANISER,
      "internet_banking"
    );

    expect(result.outcome).toBe("invoice_sent");
    expect(result.amountCents).toBe(9000);
    expect(result.childCount).toBe(2);
    expect(result.reference).toBe(`GROUP-${GROUP_ID.slice(0, 8).toUpperCase()}`);
    // Beds held: both children committed to CONFIRMED.
    expect(mocks.bookingUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: BookingStatus.PAYMENT_PENDING,
        }),
        data: expect.objectContaining({ status: BookingStatus.CONFIRMED }),
      })
    );
    expect(mocks.enqueueHostingCoverage).toHaveBeenCalledTimes(2);
    expect(mocks.settleHostingCoverage).toHaveBeenCalledTimes(1);
    expect(mocks.enqueueHostingCoverage.mock.invocationCallOrder.at(-1)!).toBeLessThan(
      mocks.settleHostingCoverage.mock.invocationCallOrder[0],
    );
    expect(mocks.settleHostingCoverage.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.enqueueSettlementInvoice.mock.invocationCallOrder[0],
    );
    // The settlement records the Internet Banking source, no Stripe intent.
    expect(mocks.settlementUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          source: PaymentSource.INTERNET_BANKING,
          amountCents: 9000,
          status: PaymentStatus.PENDING,
        }),
      })
    );
    // One combined invoice enqueued; never a Stripe PaymentIntent.
    // A first invoice is a new attempt (#3642).
    expect(mocks.enqueueSettlementInvoice).toHaveBeenCalledWith("settle-1", {
      newAttempt: true,
      store: txClient,
    });
    expect(mocks.createPaymentIntent).not.toHaveBeenCalled();
  });

  it("commits the Internet Banking settlement and outbox row in one transaction", async () => {
    mocks.groupBookingFindUnique.mockResolvedValue(organiserPaysGroup());
    mocks.bookingFindMany.mockResolvedValue([
      { id: "child-1", finalPriceCents: 4500, status: BookingStatus.CONFIRMED },
    ]);
    mocks.bookingFindUnique.mockResolvedValue({
      id: "child-1",
      finalPriceCents: 4500,
      lodgeId: "lodge-1",
      status: BookingStatus.CONFIRMED,
      checkIn: new Date("2026-07-01"),
      checkOut: new Date("2026-07-03"),
      guests: [],
    });
    mocks.enqueueSettlementInvoice.mockRejectedValueOnce(
      new Error("outbox insert failed")
    );

    await expect(
      createGroupSettlementIntent("ABCD2345", ORGANISER, "internet_banking")
    ).rejects.toThrow("outbox insert failed");

    expect(mocks.settlementUpsert).toHaveBeenCalled();
    // A first invoice is a new attempt (#3642).
    expect(mocks.enqueueSettlementInvoice).toHaveBeenCalledWith("settle-1", {
      newAttempt: true,
      store: txClient,
    });
    expect(mocks.kickXero).not.toHaveBeenCalled();
    expect(mocks.createPaymentIntent).not.toHaveBeenCalled();
  });

  it("cancels the superseded card intent when a re-attempt opens a new one (issue #1016)", async () => {
    // A prior card attempt recorded pi_old for a different total; the party
    // changed, so this attempt creates a fresh intent and voids the old one.
    mocks.groupBookingFindUnique.mockResolvedValue(
      organiserPaysGroup({
        settlement: {
          status: PaymentStatus.PENDING,
          stripePaymentIntentId: "pi_old",
          amountCents: 8000,
        },
      })
    );
    mocks.bookingFindMany.mockResolvedValue([
      { id: "child-1", finalPriceCents: 4500, status: BookingStatus.PAYMENT_PENDING },
      { id: "child-2", finalPriceCents: 4500, status: BookingStatus.PAYMENT_PENDING },
    ]);
    mocks.bookingFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) => ({
      id: where.id,
      status: BookingStatus.PAYMENT_PENDING,
      checkIn: new Date("2026-07-01"),
      checkOut: new Date("2026-07-03"),
      guests: [],
    }));
    mocks.checkCapacity.mockResolvedValue({ available: true, nightDetails: [] });

    const result = await createGroupSettlementIntent("ABCD2345", ORGANISER);

    expect(result.outcome).toBe("ready");
    expect(result.paymentIntentId).toBe("pi_settle_1");
    expect(mocks.cancelPaymentIntent).toHaveBeenCalledTimes(1);
    expect(mocks.cancelPaymentIntent).toHaveBeenCalledWith("pi_old");
  });

  it("does not cancel when Stripe idempotency returns the same intent id", async () => {
    // Same total: the recorded intent is canceled in Stripe, so the reuse branch
    // falls through and the amount-scoped idempotency key returns the same id.
    mocks.groupBookingFindUnique.mockResolvedValue(
      organiserPaysGroup({
        settlement: {
          status: PaymentStatus.PENDING,
          stripePaymentIntentId: "pi_settle_1",
          amountCents: 9000,
        },
      })
    );
    mocks.bookingFindMany.mockResolvedValue([
      { id: "child-1", finalPriceCents: 4500, status: BookingStatus.PAYMENT_PENDING },
      { id: "child-2", finalPriceCents: 4500, status: BookingStatus.PAYMENT_PENDING },
    ]);
    mocks.bookingFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) => ({
      id: where.id,
      status: BookingStatus.PAYMENT_PENDING,
      checkIn: new Date("2026-07-01"),
      checkOut: new Date("2026-07-03"),
      guests: [],
    }));
    mocks.checkCapacity.mockResolvedValue({ available: true, nightDetails: [] });
    mocks.getPaymentIntent.mockResolvedValue({
      id: "pi_settle_1",
      status: "canceled",
      client_secret: null,
    });

    const result = await createGroupSettlementIntent("ABCD2345", ORGANISER);

    expect(result.outcome).toBe("ready");
    expect(mocks.cancelPaymentIntent).not.toHaveBeenCalled();
  });

  it("a failed cancel of the superseded intent never breaks the settlement flow", async () => {
    mocks.groupBookingFindUnique.mockResolvedValue(
      organiserPaysGroup({
        settlement: {
          status: PaymentStatus.PENDING,
          stripePaymentIntentId: "pi_old",
          amountCents: 8000,
        },
      })
    );
    mocks.bookingFindMany.mockResolvedValue([
      { id: "child-1", finalPriceCents: 4500, status: BookingStatus.PAYMENT_PENDING },
      { id: "child-2", finalPriceCents: 4500, status: BookingStatus.PAYMENT_PENDING },
    ]);
    mocks.bookingFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) => ({
      id: where.id,
      status: BookingStatus.PAYMENT_PENDING,
      checkIn: new Date("2026-07-01"),
      checkOut: new Date("2026-07-03"),
      guests: [],
    }));
    mocks.checkCapacity.mockResolvedValue({ available: true, nightDetails: [] });
    mocks.cancelPaymentIntent.mockRejectedValue(new Error("stripe unavailable"));

    const result = await createGroupSettlementIntent("ABCD2345", ORGANISER);

    // The webhook safety net is the backstop; the organiser can still pay.
    expect(result.outcome).toBe("ready");
    expect(result.clientSecret).toBe("cs_settle_1");
    expect(mocks.cancelPaymentIntent).toHaveBeenCalledWith("pi_old");
  });

  it("never returns a same-total intent minted in another currency; mints a fresh one and voids the old (#3567)", async () => {
    mocks.groupBookingFindUnique.mockResolvedValue(
      organiserPaysGroup({
        settlement: {
          status: PaymentStatus.PENDING,
          stripePaymentIntentId: "pi_aud",
          amountCents: 9000,
        },
      })
    );
    mocks.bookingFindMany.mockResolvedValue([
      { id: "child-1", finalPriceCents: 4500, status: BookingStatus.PAYMENT_PENDING },
      { id: "child-2", finalPriceCents: 4500, status: BookingStatus.PAYMENT_PENDING },
    ]);
    mocks.bookingFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) => ({
      id: where.id,
      status: BookingStatus.PAYMENT_PENDING,
      checkIn: new Date("2026-07-01"),
      checkOut: new Date("2026-07-03"),
      guests: [],
    }));
    mocks.checkCapacity.mockResolvedValue({ available: true, nightDetails: [] });
    // The same total, but minted in AUD before the club moved to NZD.
    mocks.getPaymentIntent.mockResolvedValue({
      id: "pi_aud",
      status: "requires_payment_method",
      client_secret: "cs_aud",
      currency: "aud",
      amount: 9000,
    });

    const result = await createGroupSettlementIntent("ABCD2345", ORGANISER);

    expect(result.outcome).toBe("ready");
    expect(result.clientSecret).toBe("cs_settle_1");
    expect(result.paymentIntentId).toBe("pi_settle_1");
    expect(mocks.createPaymentIntent).toHaveBeenCalledWith(
      expect.objectContaining({ amountCents: 9000 })
    );
    expect(mocks.cancelPaymentIntent).toHaveBeenCalledWith("pi_aud");
  });

  /*
    #3635: the double charge. An old-currency intent Stripe is still PROCESSING
    cannot be cancelled, so the fresh intent the currency path mints beside it
    would charge the group twice. Refused as both card doors refuse it - before
    any bed is claimed, any lock taken or any intent minted.
  */
  it("refuses, and mints nothing, while a same-total intent in another currency is still processing (#3635)", async () => {
    mocks.groupBookingFindUnique.mockResolvedValue(
      organiserPaysGroup({
        settlement: {
          status: PaymentStatus.PENDING,
          stripePaymentIntentId: "pi_aud",
          amountCents: 9000,
        },
      })
    );
    mocks.bookingFindMany.mockResolvedValue([
      { id: "child-1", finalPriceCents: 4500, status: BookingStatus.PAYMENT_PENDING },
      { id: "child-2", finalPriceCents: 4500, status: BookingStatus.PAYMENT_PENDING },
    ]);
    mocks.getPaymentIntent.mockResolvedValue({
      id: "pi_aud",
      status: "processing",
      client_secret: "cs_aud",
      currency: "aud",
      amount: 9000,
    });

    const refusal = createGroupSettlementIntent("ABCD2345", ORGANISER);

    await expect(refusal).rejects.toBeInstanceOf(GroupBookingError);
    await expect(refusal).rejects.toMatchObject({
      status: 409,
      code: PAYMENT_PROCESSING_CODE,
      message: PAYMENT_PROCESSING_MESSAGE,
    });
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
    expect(mocks.findOrCreateCustomer).not.toHaveBeenCalled();
    expect(mocks.createPaymentIntent).not.toHaveBeenCalled();
    expect(mocks.cancelPaymentIntent).not.toHaveBeenCalled();
  });

  // #3635: the same double charge when the TOTAL moved, in the club's own
  // currency. The early read used to run only for a matching total, so a changed
  // total skipped it and minted beside the processing intent.
  it("refuses, and mints nothing, while the old intent is processing and the total has changed (#3635)", async () => {
    mocks.groupBookingFindUnique.mockResolvedValue(
      organiserPaysGroup({
        settlement: {
          status: PaymentStatus.PENDING,
          stripePaymentIntentId: "pi_old_total",
          amountCents: 4500,
        },
      })
    );
    mocks.bookingFindMany.mockResolvedValue([
      { id: "child-1", finalPriceCents: 4500, status: BookingStatus.PAYMENT_PENDING },
      { id: "child-2", finalPriceCents: 4500, status: BookingStatus.PAYMENT_PENDING },
    ]);
    mocks.getPaymentIntent.mockResolvedValue({
      id: "pi_old_total",
      status: "processing",
      client_secret: "cs_old_total",
      currency: "nzd",
      amount: 4500,
    });

    const refusal = createGroupSettlementIntent("ABCD2345", ORGANISER);

    await expect(refusal).rejects.toMatchObject({
      status: 409,
      code: PAYMENT_PROCESSING_CODE,
      message: PAYMENT_PROCESSING_MESSAGE,
    });
    expect(mocks.getPaymentIntent).toHaveBeenCalledWith("pi_old_total");
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
    expect(mocks.findOrCreateCustomer).not.toHaveBeenCalled();
    expect(mocks.createPaymentIntent).not.toHaveBeenCalled();
    expect(mocks.cancelPaymentIntent).not.toHaveBeenCalled();
  });

  it("refuses a card settlement in a currency without two decimal places before committing children (#3567)", async () => {
    clubFormatMock.mockResolvedValue({ currencyCode: "JPY", locale: "ja-JP" });
    mocks.groupBookingFindUnique.mockResolvedValue(organiserPaysGroup());
    mocks.bookingFindMany.mockResolvedValue([
      { id: "child-1", finalPriceCents: 4500, status: BookingStatus.PAYMENT_PENDING },
    ]);

    const refusal = createGroupSettlementIntent("ABCD2345", ORGANISER);

    await expect(refusal).rejects.toBeInstanceOf(GroupBookingError);
    await expect(refusal).rejects.toMatchObject({
      status: 409,
      message: UNSUPPORTED_CHARGE_CURRENCY_MEMBER_MESSAGE,
    });
    expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
    expect(mocks.findOrCreateCustomer).not.toHaveBeenCalled();
    expect(mocks.createPaymentIntent).not.toHaveBeenCalled();
  });

  it.each([1, 49])("#101: refuses a %i card settlement before committing children or calling Stripe", async (cents) => {
    mocks.groupBookingFindUnique.mockResolvedValue(organiserPaysGroup());
    mocks.bookingFindMany.mockResolvedValue([
      { id: "child-1", finalPriceCents: cents, status: BookingStatus.PAYMENT_PENDING },
    ]);

    const refusal = createGroupSettlementIntent("ABCD2345", ORGANISER);

    await expect(refusal).rejects.toBeInstanceOf(GroupBookingError);
    await expect(refusal).rejects.toMatchObject({
      status: 409,
      code: BELOW_STRIPE_MINIMUM_CODE,
      message: BELOW_STRIPE_MINIMUM_MEMBER_MESSAGE,
    });
    expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
    expect(mocks.findOrCreateCustomer).not.toHaveBeenCalled();
    expect(mocks.createPaymentIntent).not.toHaveBeenCalled();
  });

  /** #101: a child the commit can claim under the lock, re-read at `lockedCents`. */
  function claimableChild(lockedCents: number) {
    mocks.bookingFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) => ({
      id: where.id,
      status: BookingStatus.PAYMENT_PENDING,
      finalPriceCents: lockedCents,
      checkIn: new Date("2026-07-01"),
      checkOut: new Date("2026-07-03"),
      guests: [],
    }));
    mocks.checkCapacity.mockResolvedValue({ available: true, nightDetails: [] });
  }

  it("#4715: refuses a post-lock total below the minimum inside the commit, so the confirmation rolls back", async () => {
    mocks.groupBookingFindUnique.mockResolvedValue(organiserPaysGroup());
    // The pre-lock read owes 4500; the locked re-read finds it repriced to 30.
    mocks.bookingFindMany
      .mockResolvedValueOnce([{ id: "child-1", finalPriceCents: 4500, status: BookingStatus.PAYMENT_PENDING }])
      .mockResolvedValue([{ id: "child-1", finalPriceCents: 30, status: BookingStatus.PAYMENT_PENDING }]);
    claimableChild(30);
    mocks.bookingUpdateMany.mockResolvedValue({ count: 1 });
    // Record what each transaction callback did: a throw from inside one is what
    // Postgres rolls back, so the child's CONFIRMED claim never commits.
    const transactionOutcomes: Array<"committed" | "rolled back"> = [];
    mocks.transaction.mockImplementation(async (cb: (tx: typeof txClient) => unknown) => {
      try {
        const result = await cb(txClient);
        transactionOutcomes.push("committed");
        return result;
      } catch (err) {
        transactionOutcomes.push("rolled back");
        throw err;
      }
    });

    await expect(createGroupSettlementIntent("ABCD2345", ORGANISER)).rejects.toMatchObject({
      status: 409,
      code: BELOW_STRIPE_MINIMUM_CODE,
    });
    // The child was claimed inside the commit, and that same transaction threw.
    expect(mocks.bookingUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: BookingStatus.CONFIRMED }) }),
    );
    expect(transactionOutcomes).toEqual(["rolled back"]);
    expect(mocks.settleHostingCoverage).not.toHaveBeenCalled();
    expect(mocks.findOrCreateCustomer).not.toHaveBeenCalled();
    expect(mocks.createPaymentIntent).not.toHaveBeenCalled();
  });

  it("#101: settles exactly the minimum by card as before", async () => {
    mocks.groupBookingFindUnique.mockResolvedValue(organiserPaysGroup());
    mocks.bookingFindMany.mockResolvedValue([
      { id: "child-1", finalPriceCents: 50, status: BookingStatus.PAYMENT_PENDING },
    ]);
    claimableChild(50);

    await expect(createGroupSettlementIntent("ABCD2345", ORGANISER)).resolves.toMatchObject({
      outcome: "ready",
      amountCents: 50,
    });
    expect(mocks.createPaymentIntent).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 50 }));
  });

  it("internet banking: rejects with 400 when the module is off (no beds held, no invoice)", async () => {
    mocks.groupBookingFindUnique.mockResolvedValue(organiserPaysGroup());
    mocks.bookingFindMany.mockResolvedValue([
      { id: "child-1", finalPriceCents: 4500, status: BookingStatus.PAYMENT_PENDING },
    ]);
    mocks.loadModuleFlags.mockResolvedValue({
      xeroIntegration: false,
      internetBankingPayments: false,
    });

    await expect(
      createGroupSettlementIntent("ABCD2345", ORGANISER, "internet_banking")
    ).rejects.toMatchObject({ status: 400 });
    expect(mocks.enqueueSettlementInvoice).not.toHaveBeenCalled();
    expect(mocks.createPaymentIntent).not.toHaveBeenCalled();
    expect(mocks.bookingUpdate).not.toHaveBeenCalled();
  });

  // Fix #1: the idempotency key is discriminated by the superseded intent id so a
  // re-settle at a previously-used amount within Stripe's 24h window cannot replay
  // a canceled prior intent.
  function settleableChildren() {
    mocks.bookingFindMany.mockResolvedValue([
      { id: "child-1", finalPriceCents: 4500, status: BookingStatus.PAYMENT_PENDING },
      { id: "child-2", finalPriceCents: 4500, status: BookingStatus.PAYMENT_PENDING },
    ]);
    mocks.bookingFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) => ({
      id: where.id,
      status: BookingStatus.PAYMENT_PENDING,
      checkIn: new Date("2026-07-01"),
      checkOut: new Date("2026-07-03"),
      guests: [],
    }));
    mocks.checkCapacity.mockResolvedValue({ available: true, nightDetails: [] });
  }

  it("keys the intent with the _initial sentinel on a first-ever settle", async () => {
    mocks.groupBookingFindUnique.mockResolvedValue(organiserPaysGroup());
    settleableChildren();

    await createGroupSettlementIntent("ABCD2345", ORGANISER);

    expect(mocks.createPaymentIntent).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: `groupsettle_${GROUP_ID}_9000_initial`,
      })
    );
  });

  it("keys the intent with the settlement it replaces when a prior settlement exists", async () => {
    // Mismatched recorded amount (8000 != 9000 total) skips the reuse branch so a
    // fresh intent is minted and keyed by the prior intent id.
    mocks.groupBookingFindUnique.mockResolvedValue(
      organiserPaysGroup({
        settlement: {
          status: PaymentStatus.PENDING,
          stripePaymentIntentId: "pi_old",
          amountCents: 8000,
        },
      })
    );
    settleableChildren();

    await createGroupSettlementIntent("ABCD2345", ORGANISER);

    expect(mocks.createPaymentIntent).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: `groupsettle_${GROUP_ID}_9000_pi_old_${SETTLEMENT_WRITTEN.getTime()}`,
      })
    );
  });

  it("mints different keys for the same amount when the superseded intent differs", async () => {
    settleableChildren();

    mocks.groupBookingFindUnique.mockResolvedValue(
      organiserPaysGroup({
        settlement: {
          status: PaymentStatus.PENDING,
          stripePaymentIntentId: "pi_A",
          amountCents: 8000,
        },
      })
    );
    await createGroupSettlementIntent("ABCD2345", ORGANISER);

    mocks.groupBookingFindUnique.mockResolvedValue(
      organiserPaysGroup({
        settlement: {
          status: PaymentStatus.PENDING,
          stripePaymentIntentId: "pi_B",
          amountCents: 8000,
        },
      })
    );
    await createGroupSettlementIntent("ABCD2345", ORGANISER);

    const keys = mocks.createPaymentIntent.mock.calls.map(
      (call) => (call[0] as { idempotencyKey: string }).idempotencyKey
    );
    expect(keys).toEqual([
      `groupsettle_${GROUP_ID}_9000_pi_A_${SETTLEMENT_WRITTEN.getTime()}`,
      `groupsettle_${GROUP_ID}_9000_pi_B_${SETTLEMENT_WRITTEN.getTime()}`,
    ]);
    expect(keys[0]).not.toBe(keys[1]);
  });

  // #1883 (F6) — a refunded Stripe intent keeps status "succeeded" forever, so
  // the reuse branch must never re-admit an intent whose settlement carries
  // refund history: it would flip the children to PAID with money already
  // handed back.
  it("never reuses a refunded settlement's intent; mints a fresh one keyed by it (#1883)", async () => {
    mocks.groupBookingFindUnique.mockResolvedValue(
      organiserPaysGroup({
        settlement: {
          status: PaymentStatus.REFUNDED,
          stripePaymentIntentId: "pi_refunded",
          amountCents: 9000,
        },
      })
    );
    settleableChildren();

    const result = await createGroupSettlementIntent("ABCD2345", ORGANISER);

    // The children total swung back to the refunded amount, but the refunded
    // intent is never even fetched, let alone re-applied.
    expect(mocks.getPaymentIntent).not.toHaveBeenCalled();
    expect(result.outcome).toBe("ready");
    // A FRESH intent is minted, keyed by the refunded intent id so Stripe's
    // 24h idempotency window cannot replay the refunded intent either.
    expect(mocks.createPaymentIntent).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: `groupsettle_${GROUP_ID}_9000_pi_refunded_${SETTLEMENT_WRITTEN.getTime()}`,
      })
    );
    // No child was flipped to PAID and no per-child Payment was recorded.
    expect(mocks.paymentUpsert).not.toHaveBeenCalled();
    expect(mocks.bookingUpdate).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: BookingStatus.PAID }),
      })
    );
  });

  // #3653: a live group's settlement reads PARTIALLY_REFUNDED once a joiner's
  // reduction is refunded out of it. The group is still paid for
  // (`organiserHasPaidSettlement`), so nothing is minted over the combined
  // payment every child's refund comes out of. Before #3653 this state only
  // followed an organiser cancel, which `requireOrganiserPaysGroup` refuses.
  it("treats a partially refunded settlement as paid and mints nothing over it (#3653)", async () => {
    mocks.groupBookingFindUnique.mockResolvedValue(
      organiserPaysGroup({
        settlement: {
          status: PaymentStatus.PARTIALLY_REFUNDED,
          stripePaymentIntentId: "pi_partially_refunded",
          amountCents: 9000,
        },
      })
    );
    settleableChildren();

    const result = await createGroupSettlementIntent("ABCD2345", ORGANISER);

    expect(result).toEqual({ outcome: "already_settled", amountCents: 9000, childCount: 0 });
    expect(mocks.getPaymentIntent).not.toHaveBeenCalled();
    expect(mocks.createPaymentIntent).not.toHaveBeenCalled();
    expect(mocks.paymentUpsert).not.toHaveBeenCalled();
  });

  // #1883 — the reuse branch must surface the REAL apply outcome instead of a
  // blanket "already_settled" that masks an unapplied (and auto-refunded) capture.
  it("returns the real apply outcome when reconciling a succeeded intent fails (#1883)", async () => {
    mocks.groupBookingFindUnique.mockResolvedValue(
      organiserPaysGroup({
        settlement: {
          status: PaymentStatus.PENDING,
          stripePaymentIntentId: "pi_settle_1",
          amountCents: 9000,
        },
      })
    );
    // Top-level children read: totals 9000, so the reuse branch engages.
    mocks.bookingFindMany
      .mockResolvedValueOnce([
        { id: "child-1", finalPriceCents: 4500, status: BookingStatus.CONFIRMED },
        { id: "child-2", finalPriceCents: 4500, status: BookingStatus.CONFIRMED },
      ])
      // Settlement pre-lock discovery: acquire the complete lodge union.
      .mockResolvedValueOnce([
        { id: "child-1", lodgeId: "lodge-1" },
        { id: "child-2", lodgeId: "lodge-1" },
      ])
      // Inside apply's settle transaction the children have drifted (#1033).
      .mockResolvedValueOnce([
        { id: "child-1", lodgeId: "lodge-1", finalPriceCents: 4500, checkIn: new Date(), checkOut: new Date() },
        { id: "child-2", lodgeId: "lodge-1", finalPriceCents: 12500, checkIn: new Date(), checkOut: new Date() },
      ]);
    mocks.getPaymentIntent.mockResolvedValue({
      id: "pi_settle_1",
      status: "succeeded",
      amount: 9000,
      client_secret: "cs_settle_1",
    });
    mocks.settlementFindUnique
      // apply's lookup by intent id.
      .mockResolvedValueOnce({
        id: "s1",
        status: PaymentStatus.PENDING,
        amountCents: 9000,
        stripeCustomerId: "cus_123",
        groupBookingId: GROUP_ID,
        groupBooking: {
          organiserBookingId: ORG_BOOKING,
          organiserMember: {
            email: "org@example.com",
            firstName: "Olive",
            lastName: "Organiser",
          },
          organiserBooking: { checkIn: new Date(), checkOut: new Date() },
        },
      })
      // apply's in-lock status re-check.
      .mockResolvedValueOnce(cardLockRow("pi_settle_1"));

    const result = await createGroupSettlementIntent("ABCD2345", ORGANISER);

    // The capture did NOT settle anything; saying "already_settled" would mask it.
    expect(result.outcome).toBe("amount_mismatch");
    expect(mocks.paymentUpsert).not.toHaveBeenCalled();
    expect(mocks.createPaymentIntent).not.toHaveBeenCalled();
  });

  it("returns 'refunded' when a concurrent refund marked the settlement mid-flight (#1883)", async () => {
    // The settlement still read PENDING when the group loaded, but the webhook
    // safety net marked it REFUNDED before apply ran.
    mocks.groupBookingFindUnique.mockResolvedValue(
      organiserPaysGroup({
        settlement: {
          status: PaymentStatus.PENDING,
          stripePaymentIntentId: "pi_settle_1",
          amountCents: 9000,
        },
      })
    );
    mocks.bookingFindMany.mockResolvedValueOnce([
      { id: "child-1", finalPriceCents: 4500, status: BookingStatus.CONFIRMED },
      { id: "child-2", finalPriceCents: 4500, status: BookingStatus.CONFIRMED },
    ]);
    mocks.getPaymentIntent.mockResolvedValue({
      id: "pi_settle_1",
      status: "succeeded",
      amount: 9000,
      client_secret: "cs_settle_1",
    });
    mocks.settlementFindUnique.mockResolvedValueOnce({
      id: "s1",
      status: PaymentStatus.REFUNDED,
      amountCents: 9000,
      stripeCustomerId: "cus_123",
      groupBookingId: GROUP_ID,
      groupBooking: {
        organiserBookingId: ORG_BOOKING,
        organiserMember: {
          email: "org@example.com",
          firstName: "Olive",
          lastName: "Organiser",
        },
        organiserBooking: { checkIn: new Date(), checkOut: new Date() },
      },
    });

    const result = await createGroupSettlementIntent("ABCD2345", ORGANISER);

    expect(result.outcome).toBe("refunded");
    expect(mocks.paymentUpsert).not.toHaveBeenCalled();
    expect(mocks.bookingUpdate).not.toHaveBeenCalled();
  });
});

describe("markGroupSettlementIntentRefunded", () => {
  it("marks the settlement REFUNDED under the settle advisory lock (#1883/#1881)", async () => {
    await markGroupSettlementIntentRefunded("pi_settle_1");

    // Same GLOBAL lock(1) as the settle path and the reaper (#1881), so the mark
    // cannot interleave with an in-flight settle/reap of the same settlement.
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
    expect(mocks.txExecuteRaw).toHaveBeenCalled();
    expect(mocks.acquireLodgeCapacityLock).not.toHaveBeenCalled();
    // Guarded updateMany: never clobbers SUCCEEDED (already applied — that
    // conflict is alerted upstream) and is idempotent across redelivery.
    expect(mocks.settlementUpdateMany).toHaveBeenCalledWith({
      where: {
        stripePaymentIntentId: "pi_settle_1",
        status: {
          notIn: [
            PaymentStatus.SUCCEEDED,
            PaymentStatus.REFUNDED,
            PaymentStatus.PARTIALLY_REFUNDED,
          ],
        },
      },
      data: { status: PaymentStatus.REFUNDED },
    });
  });

  it.each([
    ["recorded", 1, null, { outcome: "recorded" }],
    ["a group this same payment has since paid", 0, "SUCCEEDED", { outcome: "group_paid", organiserBookingId: "org-booking-1" }],
    ["one it paid that has since returned part of it", 0, "PARTIALLY_REFUNDED", { outcome: "group_paid", organiserBookingId: "org-booking-1" }],
    ["a refund already recorded", 0, "REFUNDED", { outcome: "unchanged" }],
    ["a payment no settlement carries any more", 0, null, { outcome: "unchanged" }],
  ])("ALP-1126: answers what it found: %s", async (_label, count, status, answer) => {
    mocks.settlementUpdateMany.mockResolvedValue({ count });
    mocks.settlementFindUnique.mockResolvedValue(
      status && { status, groupBooking: { organiserBookingId: "org-booking-1" } },
    );

    await expect(markGroupSettlementIntentRefunded("pi_settle_1")).resolves.toEqual(answer);
    // Read in the mark's own transaction, by this payment, and only when it changed nothing.
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
    expect(mocks.settlementFindUnique.mock.calls.map(([args]) => args.where)).toEqual(
      count ? [] : [{ stripePaymentIntentId: "pi_settle_1" }],
    );
  });
});

describe("markGroupSettlementIntentFailed", () => {
  it("atomically moves only a non-terminal settlement to FAILED under lock(1)", async () => {
    await markGroupSettlementIntentFailed("pi_settle_1");

    // #1881 — the mark now runs inside a transaction holding the SAME global
    // lock(1) as its sibling markGroupSettlementIntentRefunded, the settle path
    // and the reaper, so it can no longer interleave BETWEEN a multi-statement
    // settle transaction's statements (the doc's "all settlement-status
    // transitions take lock(1)" claim). It takes no per-lodge lock.
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
    expect(mocks.txExecuteRaw).toHaveBeenCalled();
    expect(mocks.acquireLodgeCapacityLock).not.toHaveBeenCalled();
    // The guarded updateMany fuses the "still non-terminal?" check with the write,
    // so a racing succeeded/refunded settlement is never overwritten to FAILED.
    expect(mocks.settlementUpdateMany).toHaveBeenCalledWith({
      where: {
        stripePaymentIntentId: "pi_settle_1",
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
    // No read-then-update: the plain findUnique/update path is gone.
    expect(mocks.settlementFindUnique).not.toHaveBeenCalled();
    expect(mocks.settlementUpdate).not.toHaveBeenCalled();
  });
});

describe("applyGroupSettlementSucceeded", () => {
  it("returns not_found when no settlement matches the intent", async () => {
    mocks.settlementFindUnique.mockResolvedValue(null);
    const result = await applyGroupSettlementSucceeded({ id: "pi_x", amount: 9000 }, CLUB_FORMAT_TEST);
    expect(result.outcome).toBe("not_found");
  });

  it("is idempotent for an already-succeeded settlement", async () => {
    mocks.settlementFindUnique.mockResolvedValue({
      id: "s1",
      status: PaymentStatus.SUCCEEDED,
      amountCents: 9000,
      groupBookingId: GROUP_ID,
      groupBooking: { organiserBookingId: ORG_BOOKING },
    });
    const result = await applyGroupSettlementSucceeded({ id: "pi_1", amount: 9000 }, CLUB_FORMAT_TEST);
    expect(result.outcome).toBe("already_settled");
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  // #1883 (F6) — refund history is immutable (mirrors #1765 for single
  // bookings): a refunded settlement must never settle children off the same
  // intent, because the refunded intent still reports "succeeded" in Stripe.
  it("refuses an intent whose settlement was refunded (#1883)", async () => {
    mocks.settlementFindUnique.mockResolvedValue({
      id: "s1",
      status: PaymentStatus.REFUNDED,
      amountCents: 9000,
      stripeCustomerId: "cus_123",
      groupBookingId: GROUP_ID,
      groupBooking: {
        organiserBookingId: ORG_BOOKING,
        organiserMember: {
          email: "org@example.com",
          firstName: "Olive",
          lastName: "Organiser",
        },
        organiserBooking: { checkIn: new Date(), checkOut: new Date() },
      },
    });

    const result = await applyGroupSettlementSucceeded({ id: "pi_1", amount: 9000 }, CLUB_FORMAT_TEST);

    expect(result.outcome).toBe("refunded");
    expect(result.settledBookingIds).toEqual([]);
    // Nothing settles: no per-child Payment, no PAID flip, no receipt.
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.paymentUpsert).not.toHaveBeenCalled();
    expect(mocks.bookingUpdate).not.toHaveBeenCalled();
    expect(mocks.settlementUpdate).not.toHaveBeenCalled();
    expect(mocks.sendSettlementReceipt).not.toHaveBeenCalled();
  });

  it("refuses an intent whose settlement was partially refunded (#1883)", async () => {
    mocks.settlementFindUnique.mockResolvedValue({
      id: "s1",
      status: PaymentStatus.PARTIALLY_REFUNDED,
      amountCents: 9000,
      stripeCustomerId: "cus_123",
      groupBookingId: GROUP_ID,
      groupBooking: {
        organiserBookingId: ORG_BOOKING,
        organiserMember: {
          email: "org@example.com",
          firstName: "Olive",
          lastName: "Organiser",
        },
        organiserBooking: { checkIn: new Date(), checkOut: new Date() },
      },
    });

    const result = await applyGroupSettlementSucceeded({ id: "pi_1", amount: 9000 }, CLUB_FORMAT_TEST);

    expect(result.outcome).toBe("refunded");
    expect(mocks.paymentUpsert).not.toHaveBeenCalled();
  });

  it("bails inside the lock when a refund landed after the initial status read (#1883)", async () => {
    // The fast-path read still saw PENDING; the refund marker (which takes the
    // same advisory lock) committed REFUNDED before the settle transaction ran.
    mocks.settlementFindUnique
      .mockResolvedValueOnce({
        id: "s1",
        status: PaymentStatus.PENDING,
        amountCents: 9000,
        stripeCustomerId: "cus_123",
        groupBookingId: GROUP_ID,
        groupBooking: {
          organiserBookingId: ORG_BOOKING,
          organiserMember: {
            email: "org@example.com",
            firstName: "Olive",
            lastName: "Organiser",
          },
          organiserBooking: { checkIn: new Date(), checkOut: new Date() },
        },
      })
      .mockResolvedValueOnce({ status: PaymentStatus.REFUNDED });

    const result = await applyGroupSettlementSucceeded({ id: "pi_1", amount: 9000 }, CLUB_FORMAT_TEST);

    expect(result.outcome).toBe("refunded");
    expect(result.settledBookingIds).toEqual([]);
    expect(mocks.paymentUpsert).not.toHaveBeenCalled();
    expect(mocks.bookingUpdate).not.toHaveBeenCalled();
    expect(mocks.settlementUpdate).not.toHaveBeenCalled();
    expect(mocks.sendSettlementReceipt).not.toHaveBeenCalled();
  });

  it("charges the price re-read under the settlement lock, not the stale pre-lock total", async () => {
    mocks.groupBookingFindUnique.mockResolvedValue(organiserPaysGroup());
    // The attach's re-total asks for CONFIRMED children, after the repricing.
    mocks.bookingFindMany.mockImplementation(
      async ({ where }: { where: { status?: unknown } }) => [
        {
          id: "child-1",
          finalPriceCents: where.status === BookingStatus.CONFIRMED ? 6000 : 4500,
          status: BookingStatus.PAYMENT_PENDING,
        },
      ]
    );
    // A concurrent repricing writer completed before this settlement acquired
    // lock(1). The provider request and settlement row must use 6000, never the
    // stale 4500 loaded before the lock.
    mocks.bookingFindUnique.mockResolvedValue({
      id: "child-1",
      finalPriceCents: 6000,
      lodgeId: "lodge-1",
      status: BookingStatus.PAYMENT_PENDING,
      checkIn: new Date("2026-07-01"),
      checkOut: new Date("2026-07-03"),
      guests: [],
    });
    mocks.checkCapacity.mockResolvedValue({ available: true, nightDetails: [] });

    const result = await createGroupSettlementIntent("ABCD2345", ORGANISER);

    expect(result.amountCents).toBe(6000);
    expect(mocks.createPaymentIntent).toHaveBeenCalledWith(
      expect.objectContaining({ amountCents: 6000 })
    );
    expect(mocks.settlementUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ amountCents: 6000 }),
      })
    );
  });

  it.each(["stripe", "internet_banking"] as const)(
    "rejects a CANCELLED group before initiating %s settlement (#1881)",
    async (paymentMethod) => {
      mocks.groupBookingFindUnique.mockResolvedValue(
        organiserPaysGroup({ status: GroupBookingStatus.CANCELLED })
      );

      await expect(
        createGroupSettlementIntent("ABCD2345", ORGANISER, paymentMethod)
      ).rejects.toMatchObject({ status: 409 });

      expect(mocks.createPaymentIntent).not.toHaveBeenCalled();
      expect(mocks.settlementUpsert).not.toHaveBeenCalled();
      expect(mocks.enqueueSettlementInvoice).not.toHaveBeenCalled();
    }
  );

  it("cancels an intent when cancellation wins after the pre-provider check but before attach (#1881)", async () => {
    mocks.groupBookingFindUnique
      .mockResolvedValueOnce(organiserPaysGroup({ status: GroupBookingStatus.OPEN }))
      .mockResolvedValueOnce({ status: GroupBookingStatus.OPEN })
      .mockResolvedValueOnce({ status: GroupBookingStatus.CANCELLED });
    mocks.bookingFindMany.mockResolvedValue([
      {
        id: "child-1",
        finalPriceCents: 4500,
        status: BookingStatus.PAYMENT_PENDING,
      },
    ]);
    mocks.bookingFindUnique.mockResolvedValue({
      id: "child-1",
      lodgeId: "lodge-1",
      status: BookingStatus.PAYMENT_PENDING,
      checkIn: new Date("2026-07-01"),
      checkOut: new Date("2026-07-02"),
      guests: [],
    });
    mocks.bookingFindMany
      .mockResolvedValueOnce([
        {
          id: "child-1",
          finalPriceCents: 4500,
          status: BookingStatus.PAYMENT_PENDING,
        },
      ])
      .mockResolvedValueOnce([{ lodgeId: "lodge-1" }]);
    mocks.checkCapacity.mockResolvedValue({ available: true, nightDetails: [] });

    await expect(
      createGroupSettlementIntent("ABCD2345", ORGANISER, "stripe")
    ).rejects.toMatchObject({ status: 409 });

    expect(mocks.createPaymentIntent).toHaveBeenCalledTimes(1);
    expect(mocks.settlementUpsert).not.toHaveBeenCalled();
    expect(mocks.cancelPaymentIntent).toHaveBeenCalledWith("pi_settle_1");
  });

  it.each(["stripe", "internet_banking"] as const)(
    "re-checks the cancellation fence under the initiation lock for %s (#1881)",
    async (paymentMethod) => {
      mocks.groupBookingFindUnique
        .mockResolvedValueOnce(
          organiserPaysGroup({ status: GroupBookingStatus.OPEN })
        )
        .mockResolvedValueOnce({ status: GroupBookingStatus.CANCELLED });
      mocks.bookingFindMany.mockResolvedValue([
        {
          id: "child-1",
          finalPriceCents: 4500,
          status: BookingStatus.PAYMENT_PENDING,
        },
      ]);

      await expect(
        createGroupSettlementIntent("ABCD2345", ORGANISER, paymentMethod)
      ).rejects.toMatchObject({ status: 409 });

      expect(mocks.txExecuteRaw).toHaveBeenCalled();
      expect(mocks.acquireLodgeCapacityLock).not.toHaveBeenCalled();
      expect(mocks.createPaymentIntent).not.toHaveBeenCalled();
      expect(mocks.settlementUpsert).not.toHaveBeenCalled();
      expect(mocks.enqueueSettlementInvoice).not.toHaveBeenCalled();
    }
  );

  it("honours the durable group-cancellation fence under lock(1) (#1881)", async () => {
    const loaded = {
      id: "s1",
      status: PaymentStatus.PENDING,
      amountCents: 9000,
      stripeCustomerId: "cus_123",
      groupBookingId: GROUP_ID,
      groupBooking: {
        organiserBookingId: ORG_BOOKING,
        status: "CANCELLED",
        organiserMember: {
          email: "org@example.com",
          firstName: "Olive",
          lastName: "Organiser",
        },
        organiserBooking: { checkIn: new Date(), checkOut: new Date() },
      },
    };
    mocks.settlementFindUnique
      .mockResolvedValueOnce(loaded)
      .mockResolvedValueOnce({
        status: PaymentStatus.PENDING,
        groupBooking: { status: "CANCELLED" },
      });

    const result = await applyGroupSettlementSucceeded({ id: "pi_1", amount: 9000 }, CLUB_FORMAT_TEST);

    expect(result).toEqual({ outcome: "cancelled", settledBookingIds: [] });
    expect(mocks.txExecuteRaw).toHaveBeenCalled();
    expect(mocks.bookingFindMany).not.toHaveBeenCalled();
    expect(mocks.paymentUpsert).not.toHaveBeenCalled();
    expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
    expect(mocks.settlementUpdateMany).not.toHaveBeenCalled();
  });

  it("refuses to apply when the paid amount does not match the recorded total", async () => {
    mocks.settlementFindUnique.mockResolvedValue({
      id: "s1",
      status: PaymentStatus.PENDING,
      amountCents: 9000,
      groupBookingId: GROUP_ID,
      groupBooking: { organiserBookingId: ORG_BOOKING },
    });
    const result = await applyGroupSettlementSucceeded({ id: "pi_1", amount: 8000 }, CLUB_FORMAT_TEST);
    expect(result.outcome).toBe("amount_mismatch");
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("refuses to apply when a child booking grew while the intent was open (#1033)", async () => {
    // The intent amount matches the recorded settlement (30000 === 30000),
    // but a joiner added a guest to their CONFIRMED child booking before the
    // organiser paid, so the children now cost more than the payment.
    mocks.settlementFindUnique
      .mockResolvedValueOnce({
        id: "s1",
        status: PaymentStatus.PENDING,
        amountCents: 9000,
        stripeCustomerId: "cus_123",
        groupBookingId: GROUP_ID,
        groupBooking: {
          organiserBookingId: ORG_BOOKING,
          organiserMember: {
            email: "org@example.com",
            firstName: "Olive",
            lastName: "Organiser",
          },
          organiserBooking: { checkIn: new Date(), checkOut: new Date() },
        },
      })
      .mockResolvedValueOnce(cardLockRow("pi_1"));
    // Both the pre-lock lodge discovery and the in-lock re-read see the grown
    // child. (This used to queue one value and read the second from a value an
    // earlier test had left queued; #3672 resets the queues between tests.)
    mocks.bookingFindMany.mockResolvedValue([
      { id: "child-1", lodgeId: "lodge-1", finalPriceCents: 4500, checkIn: new Date(), checkOut: new Date() },
      { id: "child-2", lodgeId: "lodge-1", finalPriceCents: 12500, checkIn: new Date(), checkOut: new Date() },
    ]);

    const result = await applyGroupSettlementSucceeded({ id: "pi_1", amount: 9000 }, CLUB_FORMAT_TEST);

    expect(result.outcome).toBe("amount_mismatch");
    expect(result.settledBookingIds).toEqual([]);
    expect(mocks.paymentUpsert).not.toHaveBeenCalled();
    expect(mocks.bookingUpdate).not.toHaveBeenCalled();
    expect(mocks.settlementUpdate).not.toHaveBeenCalled();
    expect(mocks.sendSettlementReceipt).not.toHaveBeenCalled();
  });

  it("refuses to apply when a child booking shrank while the intent was open (#1033)", async () => {
    // Mirror case: a joiner reduced their child booking, so auto-applying
    // would make the organiser over-pay with no refund path.
    mocks.settlementFindUnique
      .mockResolvedValueOnce({
        id: "s1",
        status: PaymentStatus.PENDING,
        amountCents: 9000,
        stripeCustomerId: "cus_123",
        groupBookingId: GROUP_ID,
        groupBooking: {
          organiserBookingId: ORG_BOOKING,
          organiserMember: {
            email: "org@example.com",
            firstName: "Olive",
            lastName: "Organiser",
          },
          organiserBooking: { checkIn: new Date(), checkOut: new Date() },
        },
      })
      .mockResolvedValueOnce(cardLockRow("pi_1"));
    mocks.bookingFindMany
      .mockResolvedValueOnce([
        { id: "child-1", lodgeId: "lodge-1" },
        { id: "child-2", lodgeId: "lodge-1" },
      ])
      .mockResolvedValueOnce([
        { id: "child-1", lodgeId: "lodge-1", finalPriceCents: 4500, checkIn: new Date(), checkOut: new Date() },
        { id: "child-2", lodgeId: "lodge-1", finalPriceCents: 2500, checkIn: new Date(), checkOut: new Date() },
      ]);

    const result = await applyGroupSettlementSucceeded({ id: "pi_1", amount: 9000 }, CLUB_FORMAT_TEST);

    expect(result.outcome).toBe("amount_mismatch");
    expect(mocks.paymentUpsert).not.toHaveBeenCalled();
    expect(mocks.settlementUpdate).not.toHaveBeenCalled();
  });

  it.each([1, 0])("commits the paid children only if the final settlement claim wins (count %i)", async (count) => {
    mocks.settlementFindUnique
      // First call: top-level lookup by intent id (with organiser + dates).
      .mockResolvedValueOnce({
        id: "s1",
        status: PaymentStatus.PENDING,
        amountCents: 9000,
        stripeCustomerId: "cus_123",
        groupBookingId: GROUP_ID,
        groupBooking: {
          organiserBookingId: ORG_BOOKING,
          organiserMember: {
            email: "org@example.com",
            firstName: "Olive",
            lastName: "Organiser",
          },
          organiserBooking: { checkIn: new Date(), checkOut: new Date() },
        },
      })
      // Second call: inside the lock, re-confirm still unpaid.
      .mockResolvedValueOnce(cardLockRow("pi_1"));
    mocks.bookingFindMany
      // Pre-lock discovery: acquire every child lodge before any write.
      .mockResolvedValueOnce([
        { id: "child-1", lodgeId: "lodge-1" },
        { id: "child-2", lodgeId: "lodge-1" },
      ])
      // Inside the lock: the confirmed children to settle.
      .mockResolvedValueOnce([
        { id: "child-1", lodgeId: "lodge-1", finalPriceCents: 4500, checkIn: new Date(), checkOut: new Date() },
        { id: "child-2", lodgeId: "lodge-1", finalPriceCents: 4500, checkIn: new Date(), checkOut: new Date() },
      ])
      // After commit: the settled bookings re-loaded for the joiner emails.
      .mockResolvedValueOnce([
        {
          checkIn: new Date(),
          checkOut: new Date(),
          member: { email: "j1@example.com", firstName: "Jo" },
          _count: { guests: 1 },
        },
        {
          checkIn: new Date(),
          checkOut: new Date(),
          member: { email: "j2@example.com", firstName: "Sam" },
          _count: { guests: 2 },
        },
      ]);

    mocks.settlementUpdateMany.mockResolvedValueOnce({ count });
    const attempt = applyGroupSettlementSucceeded({ id: "pi_1", amount: 9000 }, CLUB_FORMAT_TEST);
    if (!count) {
      await expect(attempt).rejects.toThrow("lost its final payment claim");
      return;
    }
    const result = await attempt;
    expect(result.outcome).toBe("settled");
    expect(result.settledBookingIds).toEqual(["child-1", "child-2"]);
    expect(mocks.paymentUpsert).toHaveBeenCalledTimes(2);
    expect(mocks.paymentUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          source: PaymentSource.STRIPE,
          status: PaymentStatus.SUCCEEDED,
          reference: "pi_1",
        }),
        // #3854: a payment row that already existed takes the share too.
        update: expect.objectContaining({ amountCents: 4500 }),
      })
    );
    // #1881 — status-guarded child PAID flip + settlement SUCCEEDED flip.
    expect(mocks.bookingUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: BookingStatus.CONFIRMED }),
        data: expect.objectContaining({ status: BookingStatus.PAID }),
      })
    );
    expect(mocks.settlementUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: PaymentStatus.SUCCEEDED }),
      })
    );
    // #3854: the children's lines post in the same claim, for the settlement as it stands under the lock.
    expect(groupLedger.postGroupSettlementLedgerLines).toHaveBeenCalledWith(
      expect.objectContaining({
        settlement: { id: "s1", source: PaymentSource.STRIPE, amountCents: 9000 },
        children: [expect.objectContaining({ id: "child-1", finalPriceCents: 4500 }), expect.objectContaining({ id: "child-2", finalPriceCents: 4500 })],
      }),
    );
    // Side effects per settled child.
    expect(mocks.recordBookingEvent).toHaveBeenCalledTimes(2);
    expect(mocks.enqueueXeroInvoice).toHaveBeenCalledTimes(2);
    // Notifications: one organiser receipt + one confirmation per joiner.
    expect(mocks.sendSettlementReceipt).toHaveBeenCalledTimes(1);
    expect(mocks.sendJoinSettled).toHaveBeenCalledTimes(2);
  });

  // #3672 (`INV-PAY-109`, owner option B, orchestrator decision 3): a joiner
  // who joined while the bill was open but is not on the one the organiser
  // paid is never billed to the organiser and never left unsettleable: the
  // same transaction switches them to member-pays — started stay or not — and
  // records it. One who can pay before their stay is told to pay; for a
  // started stay the treasurer is told instead.
  function paidSettlementRow() {
    return {
      id: "s1",
      status: PaymentStatus.PENDING,
      amountCents: 4500,
      stripeCustomerId: "cus_123",
      groupBookingId: GROUP_ID,
      groupBooking: {
        organiserBookingId: ORG_BOOKING,
        organiserMember: {
          id: ORGANISER,
          email: "org@example.com",
          firstName: "Olive",
          lastName: "Organiser",
        },
        organiserBooking: { checkIn: new Date(), checkOut: new Date() },
      },
    };
  }

  it("#3955 F3: a child's recorded change fee is in the organiser's total and in the child's settled payment", async () => {
    mocks.settlementFindUnique
      // First call: top-level lookup by intent id (with organiser + dates).
      .mockResolvedValueOnce({
        id: "s1",
        status: PaymentStatus.PENDING,
        amountCents: 10000,
        stripeCustomerId: "cus_123",
        groupBookingId: GROUP_ID,
        groupBooking: {
          organiserBookingId: ORG_BOOKING,
          organiserMember: {
            email: "org@example.com",
            firstName: "Olive",
            lastName: "Organiser",
          },
          organiserBooking: { checkIn: new Date(), checkOut: new Date() },
        },
      })
      // Second call: inside the lock, re-confirm still unpaid.
      .mockResolvedValueOnce(cardLockRow("pi_1"));
    mocks.bookingFindMany
      // Pre-lock discovery: acquire every child lodge before any write.
      .mockResolvedValueOnce([
        { id: "child-1", lodgeId: "lodge-1" },
        { id: "child-2", lodgeId: "lodge-1" },
      ])
      // Inside the lock: the confirmed children to settle.
      .mockResolvedValueOnce([
        { id: "child-1", lodgeId: "lodge-1", finalPriceCents: 4500, checkIn: new Date(), checkOut: new Date() },
        {
          id: "child-2",
          lodgeId: "lodge-1",
          finalPriceCents: 4500,
          // A finished-stay correction added a 1000 fee to what this joiner owes.
          payment: { changeFeeCents: 1000 },
          checkIn: new Date(),
          checkOut: new Date(),
        },
      ])
      // After commit: the settled bookings re-loaded for the joiner emails.
      .mockResolvedValueOnce([
        {
          checkIn: new Date(),
          checkOut: new Date(),
          member: { email: "j1@example.com", firstName: "Jo" },
          _count: { guests: 1 },
        },
        {
          checkIn: new Date(),
          checkOut: new Date(),
          member: { email: "j2@example.com", firstName: "Sam" },
          _count: { guests: 2 },
        },
      ]);

    const result = await applyGroupSettlementSucceeded({ id: "pi_1", amount: 10000 }, CLUB_FORMAT_TEST);

    expect(result.outcome).toBe("settled");
    expect(result.settledBookingIds).toEqual(["child-1", "child-2"]);
    expect(mocks.paymentUpsert).toHaveBeenCalledTimes(2);
    // Each child's payment records what the organiser paid for it: its worth,
    // on a row the fee already created as well as on a new one.
    expect(mocks.paymentUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { bookingId: "child-2" },
        create: expect.objectContaining({ amountCents: 5500 }),
        update: expect.objectContaining({ amountCents: 5500, status: PaymentStatus.SUCCEEDED }),
      }),
    );
    expect(mocks.paymentUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { bookingId: "child-1" },
        create: expect.objectContaining({ amountCents: 4500 }),
      }),
    );
  });

  it("switches every joiner the paid bill did not cover, never bills the organiser, and tells each the right person", async () => {
    mocks.settlementFindUnique
      .mockResolvedValueOnce(paidSettlementRow())
      .mockResolvedValueOnce(cardLockRow("pi_1"));
    mocks.bookingFindMany
      .mockResolvedValueOnce([{ id: "child-1", lodgeId: "lodge-1" }])
      .mockResolvedValueOnce([
        { id: "child-1", lodgeId: "lodge-1", finalPriceCents: 4500, checkIn: new Date(), checkOut: new Date() },
      ])
      // After commit: the settled booking, for its confirmation.
      .mockResolvedValueOnce([
        {
          id: "child-1",
          memberId: "m1",
          checkIn: new Date(),
          checkOut: new Date(),
          member: { email: "j1@example.com", firstName: "Jo" },
          organisation: null,
          _count: { guests: 1 },
        },
      ])
      // After commit: the joiner who can pay, for their pay-for-yourself email.
      .mockResolvedValueOnce([
        {
          id: "late-1",
          memberId: "m-late",
          checkIn: new Date(),
          checkOut: new Date(),
          member: { email: "late@example.com", firstName: "Lee" },
          organisation: null,
        },
      ])
      // After commit: the started joiner, named in the treasurer's alert.
      .mockResolvedValueOnce([
        {
          id: "started-1",
          memberId: "m-started",
          member: { email: "s@example.com", firstName: "Sam", lastName: "Started" },
          organisation: null,
        },
      ]);
    // Inside the lock, after SUCCEEDED: the rows the guarded switch changed —
    // one yet to arrive, one whose stay has started, one under review.
    mocks.bookingSwitchPayer.mockResolvedValueOnce([
      { id: "late-1", status: BookingStatus.PAYMENT_PENDING, checkIn: new Date("2999-01-01T00:00:00.000Z") },
      { id: "started-1", status: BookingStatus.PAYMENT_PENDING, checkIn: new Date("2000-01-01T00:00:00.000Z") },
      { id: "review-1", status: BookingStatus.AWAITING_REVIEW, checkIn: new Date("2999-01-01T00:00:00.000Z") },
    ]);

    const result = await applyGroupSettlementSucceeded({ id: "pi_1", amount: 4500 }, CLUB_FORMAT_TEST);

    expect(result.outcome).toBe("settled");
    expect(result.settledBookingIds).toEqual(["child-1"]);
    // The organiser paid for child-1 only: no Payment and no PAID flip for the
    // switched joiners.
    expect(mocks.paymentUpsert).toHaveBeenCalledTimes(1);
    expect(mocks.paymentUpsert).not.toHaveBeenCalledWith(
      expect.objectContaining({ where: { bookingId: "late-1" } })
    );
    expect(mocks.bookingSwitchPayer).toHaveBeenCalledWith({
      where: {
        parentBookingId: ORG_BOOKING,
        organiserSettled: true,
        deletedAt: null,
        status: {
          in: [
            BookingStatus.PENDING,
            BookingStatus.PAYMENT_PENDING,
            BookingStatus.CONFIRMED,
            BookingStatus.AWAITING_REVIEW,
          ],
        },
      },
      data: { organiserSettled: false },
      select: { id: true, status: true, checkIn: true, requiresAdminReview: true, adminReviewStatus: true },
    });
    // Switched after the settlement is marked paid, in the same transaction,
    // with one payer-switch record each.
    expect(mocks.bookingSwitchPayer.mock.invocationCallOrder[0]).toBeGreaterThan(
      mocks.settlementUpdateMany.mock.invocationCallOrder[0]
    );
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
    expect(
      mocks.bookingEventCreateMany.mock.calls[0][0].data.map((e: { bookingId: string }) => e.bookingId)
    ).toEqual(["late-1", "started-1", "review-1"]);
    // Only the joiner who can pay before their stay is emailed.
    expect(mocks.sendJoinPaySelf).toHaveBeenCalledTimes(1);
    expect(mocks.sendJoinPaySelf).toHaveBeenCalledWith(
      expect.objectContaining({
        bookingContext: { bookingId: "late-1", recipientMemberId: "m-late" },
        email: "late@example.com",
        organiserName: "Olive Organiser",
      })
    );
    // The started joiner is switched but not emailed; the treasurer is told
    // once for the group.
    expect(mocks.claimAlertCooldown).toHaveBeenCalledWith(
      expect.objectContaining({ key: `group-joiner-started-stay:${GROUP_ID}` })
    );
    expect(mocks.sendStartedStayAlert).toHaveBeenCalledTimes(1);
    expect(mocks.sendStartedStayAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        organiserBookingId: ORG_BOOKING,
        joiners: [{ name: "Sam Started", bookingId: "started-1" }],
      })
    );
    // The receipt counts only the joiner the organiser paid for.
    expect(mocks.sendSettlementReceipt).toHaveBeenCalledWith(
      expect.objectContaining({ joinerCount: 1, totalCents: 4500 }),
      CLUB_FORMAT_TEST
    );
  });

  // Concurrency review F2: the switch has committed with the settlement; a
  // failure emailing the joiner must not fail the webhook, whose redelivery
  // would be a no-op and could never re-send it anyway.
  it("still reports the settlement paid when loading the switched joiner's email fails", async () => {
    mocks.settlementFindUnique
      .mockResolvedValueOnce(paidSettlementRow())
      .mockResolvedValueOnce(cardLockRow("pi_1"));
    mocks.bookingFindMany
      .mockResolvedValueOnce([{ id: "child-1", lodgeId: "lodge-1" }])
      .mockResolvedValueOnce([
        { id: "child-1", lodgeId: "lodge-1", finalPriceCents: 4500, checkIn: new Date(), checkOut: new Date() },
      ])
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error("db blip"));
    mocks.bookingSwitchPayer.mockResolvedValueOnce([
      { id: "late-1", status: BookingStatus.PAYMENT_PENDING, checkIn: new Date("2999-01-01T00:00:00.000Z") },
    ]);

    const result = await applyGroupSettlementSucceeded({ id: "pi_1", amount: 4500 }, CLUB_FORMAT_TEST);

    expect(result.outcome).toBe("settled");
    expect(mocks.sendJoinPaySelf).not.toHaveBeenCalled();
  });

  it("switches nobody and sends no pay-for-yourself email when the paid bill covered everyone", async () => {
    mocks.settlementFindUnique
      .mockResolvedValueOnce(paidSettlementRow())
      .mockResolvedValueOnce(cardLockRow("pi_1"));
    mocks.bookingFindMany
      .mockResolvedValueOnce([{ id: "child-1", lodgeId: "lodge-1" }])
      .mockResolvedValueOnce([
        { id: "child-1", lodgeId: "lodge-1", finalPriceCents: 4500, checkIn: new Date(), checkOut: new Date() },
      ])
      .mockResolvedValueOnce([]);

    await applyGroupSettlementSucceeded({ id: "pi_1", amount: 4500 }, CLUB_FORMAT_TEST);

    expect(mocks.bookingSwitchPayer).toHaveBeenCalledTimes(1);
    expect(mocks.bookingEventCreateMany).not.toHaveBeenCalled();
    expect(mocks.sendJoinPaySelf).not.toHaveBeenCalled();
    expect(mocks.sendStartedStayAlert).not.toHaveBeenCalled();
  });
});

/** #3642: the settlement row the settle lock re-reads: bound to `xinv_1`. */
function boundInvoiceRow(overrides: Record<string, unknown> = {}) {
  return {
    status: PaymentStatus.PENDING,
    amountCents: 9000,
    source: PaymentSource.INTERNET_BANKING,
    xeroInvoiceId: "xinv_1",
    groupBooking: { status: GroupBookingStatus.OPEN },
    ...overrides,
  };
}

describe("applyGroupSettlementSucceededFromInvoice", () => {
  it("returns not_found when no settlement matches the invoice", async () => {
    mocks.settlementFindFirst.mockResolvedValue(null);
    const result = await applyGroupSettlementSucceededFromInvoice("xinv_x", CLUB_FORMAT_TEST, {
      collectedCents: 9000,
    });
    expect(result.outcome).toBe("not_found");
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("is idempotent for an already-succeeded settlement", async () => {
    mocks.settlementFindFirst.mockResolvedValue({
      id: "s1",
      status: PaymentStatus.SUCCEEDED,
      amountCents: 9000,
      groupBookingId: GROUP_ID,
      groupBooking: { organiserBookingId: ORG_BOOKING },
    });
    const result = await applyGroupSettlementSucceededFromInvoice("xinv_1", CLUB_FORMAT_TEST, {
      collectedCents: 9000,
    });
    expect(result.outcome).toBe("already_settled");
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("refuses to apply a paid invoice when a child booking changed while it was open (#1033)", async () => {
    mocks.settlementFindFirst.mockResolvedValue({
      id: "s1",
      status: PaymentStatus.PENDING,
      amountCents: 9000,
      stripeCustomerId: null,
      xeroInvoiceId: "xinv_1",
      xeroInvoiceNumber: "INV-0042",
      groupBookingId: GROUP_ID,
      groupBooking: {
        organiserBookingId: ORG_BOOKING,
        organiserMember: {
          email: "org@example.com",
          firstName: "Olive",
          lastName: "Organiser",
        },
        organiserBooking: { checkIn: new Date(), checkOut: new Date() },
      },
    });
    mocks.settlementFindUnique.mockResolvedValueOnce(boundInvoiceRow());
    // The children were repriced after the combined invoice was issued.
    mocks.bookingFindMany
      .mockResolvedValueOnce([
        { id: "child-1", lodgeId: "lodge-1" },
        { id: "child-2", lodgeId: "lodge-1" },
      ])
      .mockResolvedValueOnce([
        { id: "child-1", lodgeId: "lodge-1", finalPriceCents: 4500, checkIn: new Date(), checkOut: new Date() },
        { id: "child-2", lodgeId: "lodge-1", finalPriceCents: 9500, checkIn: new Date(), checkOut: new Date() },
      ]);

    const result = await applyGroupSettlementSucceededFromInvoice("xinv_1", CLUB_FORMAT_TEST, {
      collectedCents: 9000,
    });

    expect(result.outcome).toBe("amount_mismatch");
    expect(result.settledBookingIds).toEqual([]);
    expect(mocks.paymentUpsert).not.toHaveBeenCalled();
    expect(mocks.bookingUpdate).not.toHaveBeenCalled();
    expect(mocks.settlementUpdate).not.toHaveBeenCalled();
  });

  it("flips every confirmed child to PAID with Internet Banking payments and no per-child invoices", async () => {
    mocks.settlementFindFirst.mockResolvedValue({
      id: "s1",
      status: PaymentStatus.PENDING,
      amountCents: 9000,
      stripeCustomerId: null,
      xeroInvoiceId: "xinv_1",
      xeroInvoiceNumber: "INV-0042",
      groupBookingId: GROUP_ID,
      groupBooking: {
        organiserBookingId: ORG_BOOKING,
        organiserMember: {
          email: "org@example.com",
          firstName: "Olive",
          lastName: "Organiser",
        },
        organiserBooking: { checkIn: new Date(), checkOut: new Date() },
      },
    });
    // Inside the lock: re-confirm still unpaid, and still bound to this invoice.
    mocks.settlementFindUnique.mockResolvedValueOnce(boundInvoiceRow());
    mocks.bookingFindMany
      // Pre-lock discovery: acquire every child lodge before any write.
      .mockResolvedValueOnce([
        { id: "child-1", lodgeId: "lodge-1" },
        { id: "child-2", lodgeId: "lodge-1" },
      ])
      // Inside the lock: the confirmed children to settle.
      .mockResolvedValueOnce([
        { id: "child-1", lodgeId: "lodge-1", finalPriceCents: 4500, checkIn: new Date(), checkOut: new Date() },
        { id: "child-2", lodgeId: "lodge-1", finalPriceCents: 4500, checkIn: new Date(), checkOut: new Date() },
      ])
      // After commit: the settled bookings re-loaded for the joiner emails.
      .mockResolvedValueOnce([
        {
          checkIn: new Date(),
          checkOut: new Date(),
          member: { email: "j1@example.com", firstName: "Jo" },
          _count: { guests: 1 },
        },
        {
          checkIn: new Date(),
          checkOut: new Date(),
          member: { email: "j2@example.com", firstName: "Sam" },
          _count: { guests: 2 },
        },
      ]);

    const result = await applyGroupSettlementSucceededFromInvoice("xinv_1", CLUB_FORMAT_TEST, {
      collectedCents: 9000,
    });

    expect(result.outcome).toBe("settled");
    expect(result.settledBookingIds).toEqual(["child-1", "child-2"]);
    expect(mocks.paymentUpsert).toHaveBeenCalledTimes(2);
    // Per-child payments carry the Internet Banking source + the invoice number.
    expect(mocks.paymentUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          source: PaymentSource.INTERNET_BANKING,
          status: PaymentStatus.SUCCEEDED,
          reference: "INV-0042",
        }),
      })
    );
    expect(mocks.bookingUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: BookingStatus.CONFIRMED }),
        data: expect.objectContaining({ status: BookingStatus.PAID }),
      })
    );
    expect(mocks.settlementUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: PaymentStatus.SUCCEEDED }),
      })
    );
    expect(groupLedger.postGroupSettlementLedgerLines).toHaveBeenCalledWith(
      expect.objectContaining({ settlement: { id: "s1", source: PaymentSource.INTERNET_BANKING, amountCents: 9000 } }),
    );
    // The combined invoice already covers the group: no per-child Xero invoices.
    expect(mocks.enqueueXeroInvoice).not.toHaveBeenCalled();
    // Notifications still fire: organiser receipt + one per joiner.
    expect(mocks.sendSettlementReceipt).toHaveBeenCalledTimes(1);
    expect(mocks.sendJoinSettled).toHaveBeenCalledTimes(2);
  });
});

// #3642 (INV-PAY-105): a settlement waiting on its emailed Internet Banking
// invoice is bound to it. It is never switched to card; a change to the group
// replaces the invoice only once Xero shows it carries no money; an invoice it
// abandoned is retired before anything replaces it; and a payment is judged
// against the settlement's total under the settle lock.
describe("a settlement bound to its Internet Banking invoice (#3642)", () => {
  const BOUND = {
    id: "settle-1",
    status: PaymentStatus.PENDING,
    source: PaymentSource.INTERNET_BANKING,
    amountCents: 9000,
    xeroInvoiceId: "xinv_1",
    stripePaymentIntentId: null,
    updatedAt: SETTLEMENT_WRITTEN,
  };

  /** Two children already CONFIRMED by the first click, plus `extra`. */
  function childrenOnTheInvoice(extra: Array<{ id: string; cents: number }> = []) {
    const rows = [
      { id: "child-1", finalPriceCents: 4500, status: BookingStatus.CONFIRMED },
      { id: "child-2", finalPriceCents: 4500, status: BookingStatus.CONFIRMED },
      ...extra.map((c) => ({
        id: c.id,
        finalPriceCents: c.cents,
        status: BookingStatus.PAYMENT_PENDING,
      })),
    ];
    mocks.bookingFindMany.mockResolvedValue(rows);
    mocks.bookingFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) => {
      const row = rows.find((r) => r.id === where.id)!;
      return {
        ...row,
        lodgeId: "lodge-1",
        checkIn: new Date("2026-07-01"),
        checkOut: new Date("2026-07-03"),
        guests: [],
      };
    });
    mocks.checkCapacity.mockResolvedValue({ available: true, nightDetails: [] });
  }

  /** Two PAYMENT_PENDING children totalling 9000, as on a first settle. */
  function freshChildren() {
    mocks.bookingFindMany.mockResolvedValue([
      { id: "child-1", finalPriceCents: 4500, status: BookingStatus.PAYMENT_PENDING },
      { id: "child-2", finalPriceCents: 4500, status: BookingStatus.PAYMENT_PENDING },
    ]);
    mocks.bookingFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) => ({
      id: where.id,
      finalPriceCents: 4500,
      lodgeId: "lodge-1",
      status: BookingStatus.PAYMENT_PENDING,
      checkIn: new Date("2026-07-01"),
      checkOut: new Date("2026-07-03"),
      guests: [],
    }));
    mocks.checkCapacity.mockResolvedValue({ available: true, nightDetails: [] });
  }

  beforeEach(() => {
    mocks.abandonInvoice.mockResolvedValue(undefined);
    mocks.readInvoiceState.mockResolvedValue({ kind: "open", totalCents: 9000 });
    mocks.alertInvoice.mockResolvedValue(undefined);
  });

  /** Whether `fn` threw inside the transaction that had claimed a child. */
  function trackRefusalInsideClaim() {
    const seen = { insideClaim: false };
    mocks.transaction.mockImplementation(async (cb: (tx: typeof txClient) => unknown) => {
      const claimsBefore = mocks.bookingUpdateMany.mock.calls.length;
      try {
        return await cb(txClient);
      } catch (err) {
        if (mocks.bookingUpdateMany.mock.calls.length > claimsBefore) seen.insideClaim = true;
        throw err;
      }
    });
    return seen;
  }

  it("returns the same invoice, untouched, when the organiser asks again and nothing changed", async () => {
    mocks.groupBookingFindUnique.mockResolvedValue(organiserPaysGroup({ settlement: BOUND }));
    childrenOnTheInvoice();
    mocks.settlementFindUnique.mockResolvedValue(BOUND);

    const result = await createGroupSettlementIntent("ABCD2345", ORGANISER, "internet_banking");

    expect(result).toMatchObject({ outcome: "invoice_sent", amountCents: 9000 });
    // Nothing is read in Xero, retired, re-sized or re-dated: the settlement
    // row is left alone, so asking again does not restart the reaper's clock.
    expect(mocks.readInvoiceState).not.toHaveBeenCalled();
    expect(mocks.abandonInvoice).not.toHaveBeenCalled();
    expect(mocks.settlementUpsert).not.toHaveBeenCalled();
    expect(mocks.enqueueSettlementInvoice).toHaveBeenCalledWith("settle-1", {
      newAttempt: false,
      store: txClient,
    });
  });

  it("replaces the invoice when someone joined after it went out and it carries no money (scenario A)", async () => {
    mocks.groupBookingFindUnique.mockResolvedValue(organiserPaysGroup({ settlement: BOUND }));
    // C joined at $20 after the $90 invoice was emailed.
    childrenOnTheInvoice([{ id: "child-3", cents: 2000 }]);
    mocks.settlementFindUnique.mockResolvedValue(BOUND);

    const result = await createGroupSettlementIntent("ABCD2345", ORGANISER, "internet_banking");

    expect(result).toMatchObject({ outcome: "invoice_sent", amountCents: 11000 });
    // Xero is read first, outside every lock.
    expect(mocks.readInvoiceState).toHaveBeenCalledWith("xinv_1", expect.any(String));
    expect(mocks.readInvoiceState.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.transaction.mock.invocationCallOrder[0]
    );
    // C's bed is claimed, the old invoice retired, and a NEW attempt raised at
    // the new total.
    expect(mocks.bookingUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: "child-3" }) })
    );
    expect(mocks.abandonInvoice).toHaveBeenCalledWith(txClient, {
      settlementId: "settle-1",
      xeroInvoiceId: "xinv_1",
    });
    expect(mocks.settlementUpsert).toHaveBeenCalledWith(
      expect.objectContaining({ update: expect.objectContaining({ amountCents: 11000 }) })
    );
    expect(mocks.abandonInvoice.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.enqueueSettlementInvoice.mock.invocationCallOrder[0]
    );
    expect(mocks.enqueueSettlementInvoice).toHaveBeenCalledWith("settle-1", {
      newAttempt: true,
      store: txClient,
    });
  });

  it("replaces the invoice when a joiner is swapped in at the same total", async () => {
    // A left and C joined at the same price: the money matches, the joiners
    // do not, so the invoice would name a guest who cancelled.
    const bound = { ...BOUND, amountCents: 6500 };
    mocks.groupBookingFindUnique.mockResolvedValue(organiserPaysGroup({ settlement: bound }));
    const rows = [
      { id: "child-2", finalPriceCents: 4500, status: BookingStatus.CONFIRMED },
      { id: "child-3", finalPriceCents: 2000, status: BookingStatus.PAYMENT_PENDING },
    ];
    mocks.bookingFindMany.mockResolvedValue(rows);
    mocks.bookingFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) => ({
      ...rows.find((r) => r.id === where.id)!,
      lodgeId: "lodge-1",
      checkIn: new Date("2026-07-01"),
      checkOut: new Date("2026-07-03"),
      guests: [],
    }));
    mocks.checkCapacity.mockResolvedValue({ available: true, nightDetails: [] });
    mocks.settlementFindUnique.mockResolvedValue(bound);

    await createGroupSettlementIntent("ABCD2345", ORGANISER, "internet_banking");

    expect(mocks.readInvoiceState).toHaveBeenCalled();
    expect(mocks.abandonInvoice).toHaveBeenCalled();
    expect(mocks.enqueueSettlementInvoice).toHaveBeenCalledWith("settle-1", {
      newAttempt: true,
      store: txClient,
    });
  });

  it("replaces an invoice still being prepared without asking Xero, superseding its running create", async () => {
    const preparing = { ...BOUND, xeroInvoiceId: null };
    mocks.groupBookingFindUnique.mockResolvedValue(organiserPaysGroup({ settlement: preparing }));
    childrenOnTheInvoice([{ id: "child-3", cents: 2000 }]);
    mocks.settlementFindUnique.mockResolvedValue(preparing);

    await createGroupSettlementIntent("ABCD2345", ORGANISER, "internet_banking");

    expect(mocks.readInvoiceState).not.toHaveBeenCalled();
    expect(mocks.abandonInvoice).not.toHaveBeenCalled();
    expect(mocks.enqueueSettlementInvoice).toHaveBeenCalledWith("settle-1", {
      newAttempt: true,
      store: txClient,
    });
  });

  it("refuses to replace an invoice that has started being paid, alerts the operators, and claims no bed", async () => {
    mocks.groupBookingFindUnique.mockResolvedValue(organiserPaysGroup({ settlement: BOUND }));
    childrenOnTheInvoice([{ id: "child-3", cents: 2000 }]);
    mocks.readInvoiceState.mockResolvedValue({
      kind: "has_money",
      status: "AUTHORISED",
      amountPaidCents: 5000,
      amountCreditedCents: 0,
    });

    await expect(
      createGroupSettlementIntent("ABCD2345", ORGANISER, "internet_banking")
    ).rejects.toMatchObject({
      status: 409,
      code: "GROUP_SETTLEMENT_INVOICE_PAYMENT_RECEIVED",
    });
    expect(mocks.alertInvoice).toHaveBeenCalledWith(
      expect.objectContaining({ settlementId: "settle-1", invoiceId: "xinv_1" }),
      CLUB_FORMAT_TEST
    );
    expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
    expect(mocks.abandonInvoice).not.toHaveBeenCalled();
    expect(mocks.settlementUpsert).not.toHaveBeenCalled();
  });

  it("changes nothing when Xero cannot show the invoice it would replace", async () => {
    mocks.groupBookingFindUnique.mockResolvedValue(organiserPaysGroup({ settlement: BOUND }));
    childrenOnTheInvoice([{ id: "child-3", cents: 2000 }]);
    mocks.readInvoiceState.mockRejectedValue(new Error("Xero unavailable"));

    await expect(
      createGroupSettlementIntent("ABCD2345", ORGANISER, "internet_banking")
    ).rejects.toMatchObject({ status: 503, code: "GROUP_SETTLEMENT_INVOICE_UNVERIFIED" });
    expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
    expect(mocks.abandonInvoice).not.toHaveBeenCalled();
  });

  it("asks the organiser to retry, rolling back the new joiner's bed, when the settlement moved to another invoice meanwhile", async () => {
    // Cleared to replace xinv_1; by the time the claim runs the settlement
    // points at xinv_2 (another tab replaced it first).
    mocks.groupBookingFindUnique.mockResolvedValue(organiserPaysGroup({ settlement: BOUND }));
    childrenOnTheInvoice([{ id: "child-3", cents: 2000 }]);
    mocks.settlementFindUnique.mockResolvedValue({ ...BOUND, xeroInvoiceId: "xinv_2" });
    const refusal = trackRefusalInsideClaim();

    await expect(
      createGroupSettlementIntent("ABCD2345", ORGANISER, "internet_banking")
    ).rejects.toMatchObject({ status: 409, code: "GROUP_SETTLEMENT_INVOICE_RETRY" });
    expect(refusal.insideClaim).toBe(true);
    expect(mocks.settlementUpsert).not.toHaveBeenCalled();
    expect(mocks.enqueueSettlementInvoice).not.toHaveBeenCalled();
  });

  it("asks the organiser to retry when someone joined between reading the group and claiming", async () => {
    // Nothing had changed when the settle read the group, so no invoice was
    // cleared for replacement; C joined before the claim ran.
    mocks.groupBookingFindUnique.mockResolvedValue(organiserPaysGroup({ settlement: BOUND }));
    const rows = [
      { id: "child-1", finalPriceCents: 4500, status: BookingStatus.CONFIRMED },
      { id: "child-2", finalPriceCents: 4500, status: BookingStatus.CONFIRMED },
      { id: "child-3", finalPriceCents: 2000, status: BookingStatus.PAYMENT_PENDING },
    ];
    mocks.bookingFindMany.mockResolvedValue(rows.slice(0, 2));
    mocks.bookingFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) => ({
      ...rows.find((r) => r.id === where.id)!,
      lodgeId: "lodge-1",
      checkIn: new Date("2026-07-01"),
      checkOut: new Date("2026-07-03"),
      guests: [],
    }));
    // The claim sees a changed total: child-2 grew under it.
    mocks.bookingFindUnique.mockImplementationOnce(async () => ({
      ...rows[0],
      lodgeId: "lodge-1",
      checkIn: new Date("2026-07-01"),
      checkOut: new Date("2026-07-03"),
      guests: [],
    }));
    mocks.bookingFindUnique.mockImplementationOnce(async () => ({
      ...rows[1],
      finalPriceCents: 6500,
      lodgeId: "lodge-1",
      checkIn: new Date("2026-07-01"),
      checkOut: new Date("2026-07-03"),
      guests: [],
    }));
    mocks.checkCapacity.mockResolvedValue({ available: true, nightDetails: [] });
    mocks.settlementFindUnique.mockResolvedValue(BOUND);

    await expect(
      createGroupSettlementIntent("ABCD2345", ORGANISER, "internet_banking")
    ).rejects.toMatchObject({ status: 409, code: "GROUP_SETTLEMENT_INVOICE_RETRY" });
    expect(mocks.readInvoiceState).not.toHaveBeenCalled();
    expect(mocks.settlementUpsert).not.toHaveBeenCalled();
  });

  it("replaces an invoice the connected Xero organisation no longer has, telling the operators (#3642 D3)", async () => {
    mocks.groupBookingFindUnique.mockResolvedValue(organiserPaysGroup({ settlement: BOUND }));
    childrenOnTheInvoice([{ id: "child-3", cents: 2000 }]);
    mocks.settlementFindUnique.mockResolvedValue(BOUND);
    mocks.readInvoiceState.mockResolvedValue({ kind: "not_found" });

    const result = await createGroupSettlementIntent("ABCD2345", ORGANISER, "internet_banking");

    expect(result).toMatchObject({ outcome: "invoice_sent", amountCents: 11000 });
    expect(mocks.alertInvoice).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "invoice_not_found", invoiceId: "xinv_1" }),
      CLUB_FORMAT_TEST
    );
    expect(mocks.enqueueSettlementInvoice).toHaveBeenCalledWith("settle-1", {
      newAttempt: true,
      store: txClient,
    });
  });

  it("does not claim nothing changed when it refuses after the claim transaction committed (#3642 D5)", async () => {
    // Cleared while the invoice was still being prepared; the create worker
    // bound it between the claim transaction and the settle transaction.
    const preparing = { ...BOUND, xeroInvoiceId: null };
    mocks.groupBookingFindUnique.mockResolvedValue(organiserPaysGroup({ settlement: preparing }));
    childrenOnTheInvoice([{ id: "child-3", cents: 2000 }]);
    mocks.settlementFindUnique
      .mockResolvedValueOnce(preparing) // the claim transaction
      .mockResolvedValueOnce({ ...BOUND, xeroInvoiceId: "xinv_race" }); // the settle transaction

    const refusal = await createGroupSettlementIntent(
      "ABCD2345",
      ORGANISER,
      "internet_banking"
    ).catch((err: unknown) => err as { code?: string; message: string });

    expect(refusal).toMatchObject({ code: "GROUP_SETTLEMENT_INVOICE_RETRY" });
    expect((refusal as { message: string }).message).not.toMatch(/Nothing has been changed/);
    expect((refusal as { message: string }).message).toMatch(/try again to get an invoice for everyone/);
  });

  it("refuses a card payment on a bound settlement before claiming a bed or minting an intent (scenario B)", async () => {
    mocks.groupBookingFindUnique.mockResolvedValue(organiserPaysGroup({ settlement: BOUND }));
    childrenOnTheInvoice();

    await expect(createGroupSettlementIntent("ABCD2345", ORGANISER)).rejects.toMatchObject({
      status: 409,
      code: "GROUP_SETTLEMENT_INVOICE_OUTSTANDING",
    });
    expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
    expect(mocks.createPaymentIntent).not.toHaveBeenCalled();
    expect(mocks.settlementUpsert).not.toHaveBeenCalled();
  });

  it("refuses a card claim when an invoice was bound after the attempt read the settlement, before any capacity check", async () => {
    mocks.groupBookingFindUnique
      .mockResolvedValueOnce(organiserPaysGroup())
      .mockResolvedValue({ status: GroupBookingStatus.OPEN });
    freshChildren();
    // The lodge is full too: the binding, not the capacity, is the answer.
    mocks.checkCapacity.mockResolvedValue({ available: false, nightDetails: [] });
    mocks.settlementFindUnique.mockResolvedValue(BOUND);

    await expect(createGroupSettlementIntent("ABCD2345", ORGANISER)).rejects.toMatchObject({
      status: 409,
      code: "GROUP_SETTLEMENT_INVOICE_OUTSTANDING",
    });
    expect(mocks.checkCapacity).not.toHaveBeenCalled();
    expect(mocks.createPaymentIntent).not.toHaveBeenCalled();
  });

  it("cancels the fresh intent when an invoice was bound while the card attempt was minting it", async () => {
    // Not bound when the beds were claimed; bound by the time the intent attaches.
    mocks.groupBookingFindUnique
      .mockResolvedValueOnce(organiserPaysGroup())
      .mockResolvedValue({ status: GroupBookingStatus.OPEN });
    freshChildren();
    mocks.settlementFindUnique
      .mockResolvedValueOnce(null) // the commit transaction
      .mockResolvedValueOnce(BOUND); // the attach transaction

    await expect(createGroupSettlementIntent("ABCD2345", ORGANISER)).rejects.toMatchObject({
      status: 409,
      code: "GROUP_SETTLEMENT_INVOICE_OUTSTANDING",
    });
    expect(mocks.createPaymentIntent).toHaveBeenCalledTimes(1);
    expect(mocks.settlementUpsert).not.toHaveBeenCalled();
    expect(mocks.cancelPaymentIntent).toHaveBeenCalledWith("pi_settle_1");
  });

  it("retires a released settlement's invoice and records the card source when the organiser then pays by card", async () => {
    const released = { ...BOUND, status: PaymentStatus.FAILED };
    mocks.groupBookingFindUnique.mockResolvedValue(organiserPaysGroup({ settlement: released }));
    freshChildren();
    mocks.settlementFindUnique.mockResolvedValue(released);

    const result = await createGroupSettlementIntent("ABCD2345", ORGANISER);

    expect(result.outcome).toBe("ready");
    expect(mocks.abandonInvoice).toHaveBeenCalledWith(txClient, {
      settlementId: "settle-1",
      xeroInvoiceId: "xinv_1",
    });
    expect(mocks.abandonInvoice.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.settlementUpsert.mock.invocationCallOrder[0]
    );
    expect(mocks.settlementUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          source: PaymentSource.STRIPE,
          stripePaymentIntentId: "pi_settle_1",
        }),
      })
    );
  });

  it("retires a released settlement's invoice before raising a fresh one for the new total", async () => {
    const released = { ...BOUND, status: PaymentStatus.FAILED };
    mocks.groupBookingFindUnique.mockResolvedValue(organiserPaysGroup({ settlement: released }));
    childrenOnTheInvoice([{ id: "child-3", cents: 2000 }]);
    mocks.settlementFindUnique.mockResolvedValue(released);

    const result = await createGroupSettlementIntent("ABCD2345", ORGANISER, "internet_banking");

    expect(result).toMatchObject({ outcome: "invoice_sent", amountCents: 11000 });
    // Not bound, so nothing to clear in Xero first: the release retired it.
    expect(mocks.readInvoiceState).not.toHaveBeenCalled();
    expect(mocks.abandonInvoice).toHaveBeenCalledWith(txClient, {
      settlementId: "settle-1",
      xeroInvoiceId: "xinv_1",
    });
    expect(mocks.abandonInvoice.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.enqueueSettlementInvoice.mock.invocationCallOrder[0]
    );
    expect(mocks.enqueueSettlementInvoice).toHaveBeenCalledWith("settle-1", {
      newAttempt: true,
      store: txClient,
    });
  });

  function paidInvoiceSettlement() {
    mocks.settlementFindFirst.mockResolvedValue({
      id: "s1",
      status: PaymentStatus.PENDING,
      amountCents: 9000,
      stripeCustomerId: null,
      xeroInvoiceId: "xinv_1",
      xeroInvoiceNumber: "INV-0042",
      groupBookingId: GROUP_ID,
      groupBooking: {
        organiserBookingId: ORG_BOOKING,
        organiserMember: { email: "org@example.com", firstName: "Olive", lastName: "Organiser" },
        organiserBooking: { checkIn: new Date(), checkOut: new Date() },
      },
    });
  }

  it("refuses to settle the group when the invoice was paid for less than the settlement's total", async () => {
    paidInvoiceSettlement();
    mocks.settlementFindUnique.mockResolvedValueOnce(boundInvoiceRow());

    const result = await applyGroupSettlementSucceededFromInvoice("xinv_1", CLUB_FORMAT_TEST, {
      collectedCents: 6000,
    });

    expect(result).toMatchObject({
      outcome: "amount_mismatch",
      settledBookingIds: [],
      mismatch: { reason: "collected", recordedCents: 9000, collectedCents: 6000 },
    });
    expect(mocks.paymentUpsert).not.toHaveBeenCalled();
    expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
    expect(mocks.settlementUpdateMany).not.toHaveBeenCalled();
  });

  it("judges the payment against the settlement's total under the lock, not the caller's copy", async () => {
    paidInvoiceSettlement(); // the pre-lock copy says 9000
    mocks.settlementFindUnique.mockResolvedValueOnce(boundInvoiceRow({ amountCents: 11000 }));

    const result = await applyGroupSettlementSucceededFromInvoice("xinv_1", CLUB_FORMAT_TEST, {
      collectedCents: 9000,
    });

    expect(result.mismatch).toMatchObject({ reason: "collected", recordedCents: 11000 });
    expect(mocks.paymentUpsert).not.toHaveBeenCalled();
  });

  it("refuses to settle from an invoice the settlement no longer uses", async () => {
    paidInvoiceSettlement();
    mocks.settlementFindUnique.mockResolvedValueOnce(boundInvoiceRow({ xeroInvoiceId: "xinv_2" }));

    const result = await applyGroupSettlementSucceededFromInvoice("xinv_1", CLUB_FORMAT_TEST, {
      collectedCents: 9000,
    });

    expect(result).toMatchObject({
      outcome: "amount_mismatch",
      mismatch: { reason: "invoice_superseded" },
    });
    expect(mocks.paymentUpsert).not.toHaveBeenCalled();
  });
});

// #3642 (correctness F1): the card settle checks, under the lock, that the
// settlement is still a card settlement on exactly the intent that captured.
describe("a captured card intent the settlement no longer uses (#3642)", () => {
  function capturedCardSettlement() {
    return {
      id: "s1",
      status: PaymentStatus.PENDING,
      amountCents: 9000,
      stripeCustomerId: "cus_123",
      groupBookingId: GROUP_ID,
      groupBooking: {
        organiserBookingId: ORG_BOOKING,
        organiserMember: { email: "org@example.com", firstName: "Olive", lastName: "Organiser" },
        organiserBooking: { checkIn: new Date(), checkOut: new Date() },
      },
    };
  }

  it("refuses the stale-tab interleave: an Internet Banking switch took the settlement over after the webhook read it", async () => {
    // The webhook read the settlement by pi_A while it was a card settlement;
    // before its settle took the lock, the organiser chose Internet Banking in
    // another tab, which nulled the intent and bound an invoice at the same total.
    mocks.settlementFindUnique
      .mockResolvedValueOnce(capturedCardSettlement())
      .mockResolvedValueOnce({
        status: PaymentStatus.PENDING,
        amountCents: 9000,
        source: PaymentSource.INTERNET_BANKING,
        stripePaymentIntentId: null,
        xeroInvoiceId: "xinv_1",
        groupBooking: { status: GroupBookingStatus.OPEN },
      });

    const result = await applyGroupSettlementSucceeded({ id: "pi_A", amount: 9000 }, CLUB_FORMAT_TEST);

    // amount_mismatch is what the webhook refunds, with an operator alert.
    expect(result).toMatchObject({
      outcome: "amount_mismatch",
      mismatch: { reason: "intent_superseded" },
    });
    expect(mocks.paymentUpsert).not.toHaveBeenCalled();
    expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
    expect(mocks.settlementUpdateMany).not.toHaveBeenCalled();
  });

  it("refuses a capture whose settlement was re-pointed at a newer card intent", async () => {
    mocks.settlementFindUnique
      .mockResolvedValueOnce(capturedCardSettlement())
      .mockResolvedValueOnce(cardLockRow("pi_B"));

    const result = await applyGroupSettlementSucceeded({ id: "pi_A", amount: 9000 }, CLUB_FORMAT_TEST);

    expect(result.mismatch).toMatchObject({ reason: "intent_superseded" });
    expect(mocks.paymentUpsert).not.toHaveBeenCalled();
  });
});

// INV-PAY-181: a settlement may still have a card payment on it when the
// organiser settles again. That payment is read in Stripe first, and what it
// says is re-checked under the lock by each write: ALP-1108 for a settle by bank
// transfer, ALP-1113 for one by card and for the webhook's own apply.
describe("a settle over an existing card payment (ALP-1108, ALP-1113)", () => {
  /** A $90.00 card attempt on `pi_card`, not yet paid as far as this app knows. */
  const CARD = {
    id: "settle-1",
    status: PaymentStatus.PENDING,
    source: PaymentSource.STRIPE,
    amountCents: 9000,
    xeroInvoiceId: null,
    stripePaymentIntentId: "pi_card",
    stripeCustomerId: "cus_123",
    updatedAt: SETTLEMENT_WRITTEN,
    groupBookingId: GROUP_ID,
    groupBooking: {
      organiserBookingId: ORG_BOOKING,
      status: GroupBookingStatus.OPEN,
      organiserMember: {
        id: ORGANISER,
        email: "org@example.com",
        firstName: "Olive",
        lastName: "Organiser",
      },
      organiserBooking: { checkIn: new Date("2026-07-01"), checkOut: new Date("2026-07-03") },
    },
  };
  type SettlementRow = Omit<Partial<typeof CARD>, "status" | "source" | "stripePaymentIntentId"> & {
    status: PaymentStatus;
    source: PaymentSource;
    stripePaymentIntentId: string | null;
  };

  /**
   * Two joiners at $45.00 the card attempt already committed, plus any who
   * joined since. The settlement row is `rows` in the order it is read: by the
   * request (`requested`), then under the lock (the last one repeats).
   */
  function groupWithCardPayment(
    intent: { status: string; amount?: number; latest_charge?: { refunded: boolean } } | Error,
    { joined = [], requested = CARD, underLock = [CARD] }: {
      joined?: Array<{ id: string; cents: number }>;
      requested?: SettlementRow | null;
      underLock?: Array<SettlementRow | null>;
    } = {},
  ) {
    const rows = [
      { id: "child-1", finalPriceCents: 4500, status: BookingStatus.CONFIRMED },
      { id: "child-2", finalPriceCents: 4500, status: BookingStatus.CONFIRMED },
      ...joined.map((j) => ({
        id: j.id,
        finalPriceCents: j.cents,
        status: BookingStatus.PAYMENT_PENDING,
      })),
    ].map((row) => ({
      ...row,
      lodgeId: "lodge-1",
      checkIn: new Date("2026-07-01"),
      checkOut: new Date("2026-07-03"),
      guests: [],
      member: { id: `member-of-${row.id}`, email: `${row.id}@example.com`, firstName: "Jo" },
    }));
    mocks.groupBookingFindUnique.mockResolvedValue(
      organiserPaysGroup({ status: GroupBookingStatus.OPEN, settlement: requested })
    );
    // The apply path asks for CONFIRMED children only, as does giving back a
    // failed claim, which names its own (ALP-1126); every other read is by id
    // or by the settleable statuses.
    mocks.bookingFindMany.mockImplementation(
      async ({ where }: { where: { status?: unknown; AND?: Array<{ id?: { in: string[] } }> } }) => {
        const only = where.AND?.[0]?.id?.in;
        return where.status === BookingStatus.CONFIRMED
          ? rows.filter((row) => row.status === BookingStatus.CONFIRMED && (only?.includes(row.id) ?? true))
          : rows;
      }
    );
    mocks.bookingFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
      rows.find((row) => row.id === where.id)
    );
    // A claimed joiner is CONFIRMED from then on, so the attach's re-total sees them.
    mocks.bookingUpdateMany.mockImplementation(
      async ({ where, data }: { where: { id: string }; data: { status?: (typeof rows)[number]["status"] } }) => {
        const row = rows.find((candidate) => candidate.id === where.id);
        if (row && data.status) row.status = data.status;
        return { count: 1 };
      }
    );
    mocks.checkCapacity.mockResolvedValue({ available: true, nightDetails: [] });
    if (intent instanceof Error) mocks.getPaymentIntent.mockRejectedValue(intent);
    else {
      mocks.getPaymentIntent.mockResolvedValue({
        id: "pi_card",
        amount: 9000,
        client_secret: "cs_card",
        currency: "nzd",
        latest_charge: { refunded: false },
        ...intent,
      });
    }
    mocks.settlementFindUnique.mockResolvedValue(underLock[underLock.length - 1]);
    for (const row of underLock.slice(0, -1)) mocks.settlementFindUnique.mockResolvedValueOnce(row);
  }

  const settleByBankTransfer = () =>
    createGroupSettlementIntent("ABCD2345", ORGANISER, "internet_banking");

  function expectNothingInvoicedOrClaimed() {
    expect(mocks.enqueueSettlementInvoice).not.toHaveBeenCalled();
    expect(mocks.settlementUpsert).not.toHaveBeenCalled();
    expect(mocks.bookingUpdateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: BookingStatus.CONFIRMED }),
      })
    );
    expect(mocks.cancelPaymentIntent).not.toHaveBeenCalled();
  }

  it("refuses while Stripe is still processing the card payment: $90.00 on its way by card, $0.00 invoiced", async () => {
    groupWithCardPayment({ status: "processing" });

    await expect(settleByBankTransfer()).rejects.toMatchObject({
      status: 409,
      code: PAYMENT_PROCESSING_CODE,
      message: PAYMENT_PROCESSING_MESSAGE,
    });

    expectNothingInvoicedOrClaimed();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("settles the group on a card payment Stripe has already taken: $90.00 charged, $0.00 invoiced", async () => {
    groupWithCardPayment({ status: "succeeded" });

    await expect(settleByBankTransfer()).resolves.toEqual({
      outcome: "already_settled",
      amountCents: 9000,
      childCount: 2,
    });

    expectNothingInvoicedOrClaimed();
    // Each joiner's booking is paid at $45.00, out of the one $90.00 payment.
    expect(mocks.paymentUpsert).toHaveBeenCalledTimes(2);
    expect(mocks.paymentUpsert).toHaveBeenCalledWith(
      expect.objectContaining({ create: expect.objectContaining({ amountCents: 4500 }) })
    );
  });

  it("settles that payment even when someone has joined since: $90.00 charged, $0.00 invoiced, the $20.00 joiner's bed not claimed", async () => {
    groupWithCardPayment({ status: "succeeded" }, { joined: [{ id: "child-3", cents: 2000 }] });

    await expect(settleByBankTransfer()).resolves.toMatchObject({
      outcome: "already_settled",
      amountCents: 9000,
    });

    expectNothingInvoicedOrClaimed();
    expect(mocks.paymentUpsert).toHaveBeenCalledTimes(2);
  });

  it("reports a taken payment the bill cannot use, and invoices nothing beside it: $90.00 charged for the webhook to refund, $0.00 invoiced", async () => {
    groupWithCardPayment({ status: "succeeded" });
    // A joiner's booking went from $45.00 to $50.00 while the payment was open.
    mocks.bookingFindMany.mockResolvedValue([
      { id: "child-1", lodgeId: "lodge-1", finalPriceCents: 4500, status: BookingStatus.CONFIRMED },
      { id: "child-2", lodgeId: "lodge-1", finalPriceCents: 5000, status: BookingStatus.CONFIRMED },
    ]);

    await expect(settleByBankTransfer()).resolves.toMatchObject({
      outcome: "amount_mismatch",
      childCount: 0,
    });

    expectNothingInvoicedOrClaimed();
    expect(mocks.paymentUpsert).not.toHaveBeenCalled();
  });

  it.each([
    ["an abandoned", "requires_payment_method"],
    ["an unconfirmed", "requires_confirmation"],
    ["a bank-challenged", "requires_action"],
    ["a cancelled", "canceled"],
  ])("invoices the group over %s card payment: $0.00 charged, $90.00 invoiced", async (_label, status) => {
    groupWithCardPayment({ status });

    await expect(settleByBankTransfer()).resolves.toMatchObject({
      outcome: "invoice_sent",
      amountCents: 9000,
    });

    expect(mocks.settlementUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: {
          source: PaymentSource.INTERNET_BANKING,
          stripePaymentIntentId: null,
          amountCents: 9000,
          status: PaymentStatus.PENDING,
        },
      })
    );
    expect(mocks.enqueueSettlementInvoice).toHaveBeenCalledTimes(1);
    expect(mocks.cancelPaymentIntent).toHaveBeenCalledWith("pi_card");
    // Stripe is asked before any transaction opens, never inside one.
    expect(mocks.getPaymentIntent.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.transaction.mock.invocationCallOrder[0]
    );
  });

  it("refuses when Stripe cannot be asked: $0.00 invoiced, and it says so", async () => {
    groupWithCardPayment(new Error("connect ETIMEDOUT"));

    await expect(settleByBankTransfer()).rejects.toMatchObject({
      status: 503,
      code: "GROUP_SETTLEMENT_CARD_PAYMENT_UNVERIFIED",
      message:
        "We couldn't check your group's card payment just now, so nothing was invoiced. Please try again in a few minutes, and contact the club if it keeps happening.",
    });

    expectNothingInvoicedOrClaimed();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("invoices a group whose card payment was refunded, without asking Stripe about it: $90.00 charged and refunded, $90.00 invoiced", async () => {
    const refunded = { ...CARD, status: PaymentStatus.REFUNDED };
    groupWithCardPayment({ status: "succeeded" }, { requested: refunded, underLock: [refunded] });

    await expect(settleByBankTransfer()).resolves.toMatchObject({
      outcome: "invoice_sent",
      amountCents: 9000,
    });

    expect(mocks.getPaymentIntent).not.toHaveBeenCalled();
  });

  // The webhook's refund can fail, leaving staff to refund in Stripe, or stop
  // before it marks the settlement: only Stripe then knows the money went back.
  it("invoices a group whose card payment was handed back in Stripe with nothing recorded here: $90.00 charged and refunded, $90.00 invoiced", async () => {
    groupWithCardPayment({ status: "succeeded", latest_charge: { refunded: true } });

    await expect(settleByBankTransfer()).resolves.toMatchObject({
      outcome: "invoice_sent",
      amountCents: 9000,
    });

    expect(mocks.getPaymentIntent).toHaveBeenLastCalledWith("pi_card", {
      expand: ["latest_charge"],
    });
    // Nobody's booking is paid out of money that went back.
    expect(mocks.paymentUpsert).not.toHaveBeenCalled();
    expect(mocks.enqueueSettlementInvoice).toHaveBeenCalledTimes(1);
  });

  // A restricted key may not read charges; only a taken payment needs its charge.
  it.each(["internet_banking", "stripe"] as const)(
    "settles over an unpaid $90.00 card payment by %s without asking Stripe for its charge",
    async (method) => {
      groupWithCardPayment({ status: "requires_payment_method" });

      await createGroupSettlementIntent("ABCD2345", ORGANISER, method);

      expect(mocks.getPaymentIntent.mock.calls).toEqual([["pi_card"]]);
    }
  );

  it("starts a fresh card payment over one handed back in Stripe: $90.00 refunded, a new $90.00 asked for", async () => {
    groupWithCardPayment({ status: "succeeded", latest_charge: { refunded: true } });

    await expect(
      createGroupSettlementIntent("ABCD2345", ORGANISER, "stripe")
    ).resolves.toMatchObject({ outcome: "ready", amountCents: 9000 });

    expect(mocks.paymentUpsert).not.toHaveBeenCalled();
    expect(mocks.createPaymentIntent).toHaveBeenCalledWith(
      expect.objectContaining({
        amountCents: 9000,
        idempotencyKey: `groupsettle_${GROUP_ID}_9000_pi_card_${SETTLEMENT_WRITTEN.getTime()}`,
      })
    );
  });

  it.each([
    ["does not hold: $0.00 charged, $90.00 invoiced", "No such payment_intent: 'pi_card'", true],
    [
      "holds in the other mode, a wrong key: $0.00 invoiced",
      "No such payment_intent: 'pi_card'; a similar object exists in live mode, but a test mode key was used to make this request.",
      false,
    ],
  ])("answers for a card payment this Stripe account %s", async (_label, message, invoiced) => {
    groupWithCardPayment(Object.assign(new Error(message), { code: "resource_missing" }));

    if (invoiced) {
      await expect(settleByBankTransfer()).resolves.toMatchObject({
        outcome: "invoice_sent",
        amountCents: 9000,
      });
    } else {
      await expect(settleByBankTransfer()).rejects.toMatchObject({
        status: 503,
        code: "GROUP_SETTLEMENT_CARD_PAYMENT_UNVERIFIED",
      });
      expectNothingInvoicedOrClaimed();
    }
  });

  // What each write re-checks: the settlement read under lock(1), first by the
  // transaction that claims the beds, then by the one that raises the invoice.
  const PAID = { ...CARD, status: PaymentStatus.SUCCEEDED };
  const ANOTHER_CARD = { ...CARD, stripePaymentIntentId: "pi_other_tab" };

  it("claims nothing when the card payment was applied before the beds were claimed: $90.00 charged, $0.00 invoiced", async () => {
    // The payment settled two joiners and released the third to pay their own
    // $20.00, but the third is still in the list this request read.
    groupWithCardPayment(
      { status: "requires_action" },
      { joined: [{ id: "child-3", cents: 2000 }], underLock: [PAID] }
    );

    await expect(settleByBankTransfer()).resolves.toEqual({
      outcome: "already_settled",
      amountCents: 9000,
      childCount: 0,
    });

    expectNothingInvoicedOrClaimed();
    expect(mocks.checkCapacity).not.toHaveBeenCalled();
  });

  it("never overwrites a card payment applied between the claim and the invoice: $90.00 charged, $0.00 invoiced", async () => {
    groupWithCardPayment({ status: "requires_action" }, { underLock: [CARD, PAID] });

    await expect(settleByBankTransfer()).resolves.toEqual({
      outcome: "already_settled",
      amountCents: 9000,
      childCount: 0,
    });

    expectNothingInvoicedOrClaimed();
  });

  it.each([
    ["before the beds are claimed", 1, [ANOTHER_CARD]],
    ["between the claim and the invoice", 2, [CARD, ANOTHER_CARD]],
  ])("refuses a card payment started in another tab %s, which nobody has asked Stripe about: $0.00 invoiced", async (_label, refusingTransaction, underLock) => {
    groupWithCardPayment({ status: "requires_payment_method" }, { underLock });

    await expect(settleByBankTransfer()).rejects.toMatchObject({
      status: 409,
      code: "GROUP_SETTLEMENT_CARD_PAYMENT_STARTED",
    });

    expect(mocks.transaction).toHaveBeenCalledTimes(refusingTransaction);
    expectNothingInvoicedOrClaimed();
  });

  it("answers with the one invoice when another bank-transfer request got there first: $0.00 charged, $90.00 invoiced once", async () => {
    const invoiced = {
      ...CARD,
      source: PaymentSource.INTERNET_BANKING,
      stripePaymentIntentId: null,
    };
    groupWithCardPayment({ status: "requires_payment_method" }, { underLock: [invoiced] });

    await expect(settleByBankTransfer()).resolves.toMatchObject({
      outcome: "invoice_sent",
      amountCents: 9000,
    });

    expect(mocks.settlementUpsert).not.toHaveBeenCalled();
    expect(mocks.enqueueSettlementInvoice).toHaveBeenCalledExactlyOnceWith("settle-1", {
      newAttempt: false,
      store: txClient,
    });
  });

  // ALP-1126: a claimed joiner no payment was started for gives their bed back.
  const revertsToAwaitingPayment = () =>
    mocks.bookingUpdateMany.mock.calls
      .filter(([args]) => args.data.status === BookingStatus.PAYMENT_PENDING)
      .map(([args]) => args.where);

  it("raises no invoice for a joiner whose bed was given back since it was claimed: $110.00 asked for, $90.00 held", async () => {
    groupWithCardPayment(
      { status: "requires_payment_method" },
      { requested: null, underLock: [null], joined: [{ id: "child-3", cents: 2000 }] }
    );
    const read = mocks.bookingFindMany.getMockImplementation();
    let confirmedReads = 0;
    mocks.bookingFindMany.mockImplementation(async (args: { where: { status?: unknown } }) => {
      const rows = await read?.(args);
      // The claim's own re-total sees all three; the invoice's sees two.
      return args.where.status === BookingStatus.CONFIRMED && ++confirmedReads > 1 ? rows.slice(0, 2) : rows;
    });

    await expect(settleByBankTransfer()).rejects.toMatchObject({
      status: 409,
      code: "GROUP_SETTLEMENT_TOTAL_CHANGED",
    });

    expect(mocks.enqueueSettlementInvoice).not.toHaveBeenCalled();
    expect(mocks.settlementUpsert).not.toHaveBeenCalled();
    // Nothing was invoiced for the bed this settle claimed, so it gives it back.
    expect(revertsToAwaitingPayment()).toEqual([{ id: "child-3", status: BookingStatus.CONFIRMED }]);
  });

  // ALP-1113: the same rules when the organiser settles by card again.
  describe("by card", () => {
    const settleByCard = () => createGroupSettlementIntent("ABCD2345", ORGANISER, "stripe");
    const LATE_JOINER = { joined: [{ id: "child-3", cents: 2000 }] };

    function expectNothingChargedOrClaimed() {
      expect(mocks.createPaymentIntent).not.toHaveBeenCalled();
      expectNothingInvoicedOrClaimed();
    }

    it("settles a payment already taken even when someone has joined since: $90.00 charged once, the $20.00 joiner's bed not claimed", async () => {
      groupWithCardPayment({ status: "succeeded" }, LATE_JOINER);

      await expect(settleByCard()).resolves.toEqual({
        outcome: "already_settled",
        amountCents: 9000,
        childCount: 2,
      });

      expectNothingChargedOrClaimed();
      // The two joiners the $90.00 paid for, at $45.00 each.
      expect(mocks.paymentUpsert).toHaveBeenCalledTimes(2);
    });

    it("reports a taken payment the bill cannot use, and charges nothing beside it: $90.00 left to the webhook's refund", async () => {
      groupWithCardPayment({ status: "succeeded" });
      // A joiner's booking went from $45.00 to $50.00 while the payment was open.
      const repriced = [
        { id: "child-1", lodgeId: "lodge-1", finalPriceCents: 4500, status: BookingStatus.CONFIRMED },
        { id: "child-2", lodgeId: "lodge-1", finalPriceCents: 5000, status: BookingStatus.CONFIRMED },
      ];
      mocks.bookingFindMany.mockResolvedValue(repriced);
      mocks.bookingFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
        repriced.find((row) => row.id === where.id)
      );

      await expect(settleByCard()).resolves.toMatchObject({
        outcome: "amount_mismatch",
        childCount: 0,
      });

      expectNothingChargedOrClaimed();
      expect(mocks.paymentUpsert).not.toHaveBeenCalled();
    });

    it("claims and charges nothing when the payment was applied before the beds were claimed: $90.00 charged once", async () => {
      // The payment settled two joiners and released the third to pay their own
      // $20.00, but the third is still in the list this request read.
      groupWithCardPayment({ status: "requires_action" }, { ...LATE_JOINER, underLock: [PAID] });

      await expect(settleByCard()).resolves.toEqual({
        outcome: "already_settled",
        amountCents: 9000,
        childCount: 0,
      });

      expectNothingChargedOrClaimed();
      expect(mocks.checkCapacity).not.toHaveBeenCalled();
      expect(mocks.findOrCreateCustomer).not.toHaveBeenCalled();
    });

    it.each([
      ["paid", PaymentStatus.SUCCEEDED],
      ["paid, with a joiner's reduction refunded out of it", PaymentStatus.PARTIALLY_REFUNDED],
    ])("never overwrites a settlement %s while the new payment was being made: the new payment is cancelled unpaid", async (_label, status) => {
      groupWithCardPayment(
        { status: "requires_action" },
        { ...LATE_JOINER, underLock: [CARD, { ...CARD, status }] }
      );

      await expect(settleByCard()).resolves.toEqual({
        outcome: "already_settled",
        amountCents: 9000,
        childCount: 0,
      });

      expect(mocks.settlementUpsert).not.toHaveBeenCalled();
      expect(mocks.cancelPaymentIntent.mock.calls).toEqual([["pi_settle_1"]]);
    });

    it.each([
      ["another tab's card payment", CARD, ANOTHER_CARD],
      ["another tab's card payment, the first for the group", null, ANOTHER_CARD],
      [
        "an invoice since dropped",
        { ...CARD, status: PaymentStatus.FAILED, stripePaymentIntentId: null },
        {
          ...CARD,
          status: PaymentStatus.FAILED,
          stripePaymentIntentId: null,
          updatedAt: new Date(SETTLEMENT_WRITTEN.getTime() + 1000),
        },
      ],
    ])("refuses to replace %s, which this attempt never read: the new payment is cancelled unpaid", async (_label, requested, attached) => {
      groupWithCardPayment(
        { status: "requires_payment_method" },
        { ...LATE_JOINER, requested, underLock: [requested, attached] }
      );

      await expect(settleByCard()).rejects.toMatchObject({
        status: 409,
        code: "GROUP_SETTLEMENT_CARD_PAYMENT_STARTED",
        message: expect.stringContaining("choose how to pay again"),
      });

      expect(mocks.settlementUpsert).not.toHaveBeenCalled();
      expect(mocks.cancelPaymentIntent.mock.calls).toEqual([["pi_settle_1"]]);
    });

    // The claim is the first transaction and the attach the second. A refusal in
    // the claim rolls the joiner's bed back with it (proved in the race suite).
    it.each([
      ["another tab's card payment", CARD, ANOTHER_CARD],
      ["another tab's card payment, the first for the group", null, ANOTHER_CARD],
      [
        "an invoice since dropped",
        { ...CARD, status: PaymentStatus.FAILED, stripePaymentIntentId: null },
        {
          ...CARD,
          status: PaymentStatus.FAILED,
          stripePaymentIntentId: null,
          updatedAt: new Date(SETTLEMENT_WRITTEN.getTime() + 1000),
        },
      ],
    ])("refuses to claim the $20.00 joiner beside %s, which this attempt never read: nothing charged", async (_label, requested, underLock) => {
      groupWithCardPayment(
        { status: "requires_payment_method" },
        { ...LATE_JOINER, requested, underLock: [underLock] }
      );

      await expect(settleByCard()).rejects.toMatchObject({
        status: 409,
        code: "GROUP_SETTLEMENT_CARD_PAYMENT_STARTED",
        message:
          "The payment for this group was changed in another window, so no card payment was started. Reload this page, then choose how to pay again.",
      });

      expect(mocks.transaction).toHaveBeenCalledTimes(1);
      expect(mocks.findOrCreateCustomer).not.toHaveBeenCalled();
      expect(mocks.createPaymentIntent).not.toHaveBeenCalled();
      expect(mocks.settlementUpsert).not.toHaveBeenCalled();
      expect(mocks.cancelPaymentIntent).not.toHaveBeenCalled();
    });

    it.each([
      ["a joiner who came in since", () => ({ id: "child-3", finalPriceCents: 2000 })],
      ["a joiner who left since", () => null],
    ])("gives nobody a payment whose total %s has changed: the $90.00 payment is recorded, the old one cancelled", async (_label, arrival) => {
      // The open payment is for an earlier $80.00 total, so this one replaces it.
      const open = { ...CARD, amountCents: 8000 };
      groupWithCardPayment(
        { status: "requires_payment_method", amount: 8000 },
        { requested: open, underLock: [open] }
      );
      const settled = [
        { id: "child-1", finalPriceCents: 4500 },
        { id: "child-2", finalPriceCents: 4500 },
      ];
      const joiner = arrival();
      const read = mocks.bookingFindMany.getMockImplementation();
      mocks.bookingFindMany.mockImplementation(async (args: { where: { status?: unknown } }) =>
        args.where.status === BookingStatus.CONFIRMED
          ? joiner
            ? [...settled, joiner]
            : settled.slice(1)
          : read?.(args)
      );

      await expect(settleByCard()).rejects.toMatchObject({
        status: 409,
        code: "GROUP_SETTLEMENT_TOTAL_CHANGED",
        message:
          "This group's bookings changed while the payment was being started, so it can't be paid. Reload this page, then choose how to pay again.",
      });

      // Recorded, so the clean-up can release the beds and the next press asks
      // Stripe under a key of its own.
      expect(mocks.settlementUpsert).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          update: expect.objectContaining({
            stripePaymentIntentId: "pi_settle_1",
            amountCents: 9000,
            status: PaymentStatus.PENDING,
          }),
        })
      );
      expect(mocks.cancelPaymentIntent.mock.calls).toEqual([["pi_card"]]);
      expect(mocks.bookingFindMany).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: {
            parentBookingId: ORG_BOOKING,
            organiserSettled: true,
            deletedAt: null,
            status: BookingStatus.CONFIRMED,
          },
        })
      );
    });

    it("gives the $20.00 joiner's bed back, and nobody else's, when Stripe cannot start the payment", async () => {
      groupWithCardPayment({ status: "requires_payment_method" }, LATE_JOINER);
      const down = new Error("Stripe is unavailable");
      mocks.createPaymentIntent.mockRejectedValue(down);

      await expect(settleByCard()).rejects.toBe(down);

      expect(revertsToAwaitingPayment()).toEqual([{ id: "child-3", status: BookingStatus.CONFIRMED }]);
      expect(mocks.processWaitlistForDates).toHaveBeenCalledTimes(1);
    });

    it("gives the bed back when the clean-up closed the payment it read before the claim, though its total still matches", async () => {
      const read = { ...CARD, amountCents: 11000 };
      const closed = { ...read, status: PaymentStatus.FAILED };
      groupWithCardPayment(
        { status: "requires_payment_method", amount: 11000 },
        { ...LATE_JOINER, requested: read, underLock: [closed] }
      );
      mocks.groupBookingFindUnique
        .mockResolvedValue(organiserPaysGroup({ status: GroupBookingStatus.OPEN, settlement: closed }))
        .mockResolvedValueOnce(organiserPaysGroup({ status: GroupBookingStatus.OPEN, settlement: read }));
      mocks.createPaymentIntent.mockRejectedValue(new Error("Stripe is unavailable"));

      await expect(settleByCard()).rejects.toThrow("Stripe is unavailable");

      expect(revertsToAwaitingPayment()).toEqual([{ id: "child-3", status: BookingStatus.CONFIRMED }]);
    });

    it("gives no bed back when Stripe cannot start a payment that claimed nobody", async () => {
      const open = { ...CARD, amountCents: 8000 };
      groupWithCardPayment(
        { status: "requires_payment_method", amount: 8000 },
        { requested: open, underLock: [open] }
      );
      mocks.createPaymentIntent.mockRejectedValue(new Error("Stripe is unavailable"));

      await expect(settleByCard()).rejects.toThrow("Stripe is unavailable");

      expect(revertsToAwaitingPayment()).toEqual([]);
      expect(mocks.transaction).toHaveBeenCalledTimes(1);
    });

    describe("handing back the outstanding $90.00 payment (ALP-1126)", () => {
      /** ALP-1144: what the press told the clean-up, which then waits while the card is typed. */
      const handBacksRecorded = () =>
        mocks.settlementUpdateMany.mock.calls
          .map(([args]) => args)
          .filter(({ data }) => "cardPaymentReusedAt" in data);

      it("gives it again while the settlement and the joiners still match it", async () => {
        groupWithCardPayment({ status: "requires_payment_method" });

        await expect(settleByCard()).resolves.toMatchObject({
          outcome: "ready",
          amountCents: 9000,
          paymentIntentId: "pi_card",
          clientSecret: "cs_card",
        });

        expect(mocks.createPaymentIntent).not.toHaveBeenCalled();
        expect(handBacksRecorded()).toEqual([
          {
            where: { id: "settle-1", status: PaymentStatus.PENDING, stripePaymentIntentId: "pi_card" },
            data: { cardPaymentReusedAt: new Date(), updatedAt: SETTLEMENT_WRITTEN },
          },
        ]);
      });

      it("refuses once another window has confirmed a $20.00 joiner it does not cover, and replaces nothing", async () => {
        groupWithCardPayment({ status: "requires_payment_method" });
        const read = mocks.bookingFindMany.getMockImplementation();
        mocks.bookingFindMany.mockImplementation(async (args: { where: { status?: unknown } }) => [
          ...(await read?.(args)),
          ...(args.where.status === BookingStatus.CONFIRMED ? [{ id: "child-3", finalPriceCents: 2000 }] : []),
        ]);

        await expect(settleByCard()).rejects.toMatchObject({
          status: 409,
          code: "GROUP_SETTLEMENT_TOTAL_CHANGED",
        });

        expect(mocks.createPaymentIntent).not.toHaveBeenCalled();
        expect(mocks.cancelPaymentIntent).not.toHaveBeenCalled();
        expect(handBacksRecorded()).toEqual([]);
      });

      it.each([
        ["another window has replaced it", ANOTHER_CARD, "GROUP_SETTLEMENT_CARD_PAYMENT_STARTED"],
        ["it was taken and refunded", { ...CARD, status: PaymentStatus.REFUNDED }, null],
        ["the clean-up released the group and is cancelling it", { ...CARD, status: PaymentStatus.FAILED }, null],
        ["the settlement is for another total", { ...CARD, amountCents: 8000 }, null],
      ])("does not give it when %s since: a payment of its own is asked for", async (_label, underLock, refusal) => {
        groupWithCardPayment({ status: "requires_payment_method" }, { underLock: [underLock] });

        const pressed = expect(settleByCard());
        if (refusal) await pressed.rejects.toMatchObject({ status: 409, code: refusal });
        else await pressed.resolves.toMatchObject({ outcome: "ready", paymentIntentId: "pi_settle_1" });

        expect(mocks.createPaymentIntent).toHaveBeenCalledTimes(1);
        expect(handBacksRecorded()).toEqual([]);
      });
    });

    it("lets the second of two presses attach the one payment both were given: one $90.00 payment", async () => {
      const attached = { ...CARD, stripePaymentIntentId: "pi_settle_1" };
      groupWithCardPayment(
        { status: "requires_payment_method" },
        { requested: null, underLock: [attached] }
      );

      await expect(settleByCard()).resolves.toMatchObject({
        outcome: "ready",
        amountCents: 9000,
        paymentIntentId: "pi_settle_1",
      });

      expect(mocks.cancelPaymentIntent).not.toHaveBeenCalled();
    });

    it("still claims the $20.00 joiner when the payment it read has only been declined since: a new $110.00 asked for", async () => {
      const declined = {
        ...CARD,
        status: PaymentStatus.FAILED,
        updatedAt: new Date(SETTLEMENT_WRITTEN.getTime() + 1000),
      };
      groupWithCardPayment(
        { status: "requires_payment_method" },
        { ...LATE_JOINER, underLock: [declined] }
      );

      await expect(settleByCard()).resolves.toMatchObject({
        outcome: "ready",
        amountCents: 11000,
        paymentIntentId: "pi_settle_1",
      });
    });

    it("refuses the second of two presses once the one payment was taken and refunded: it stays refunded", async () => {
      const refunded = {
        ...CARD,
        stripePaymentIntentId: "pi_settle_1",
        status: PaymentStatus.REFUNDED,
      };
      groupWithCardPayment(
        { status: "requires_payment_method" },
        { requested: null, underLock: [null, refunded] }
      );

      await expect(settleByCard()).rejects.toMatchObject({
        status: 409,
        code: "GROUP_SETTLEMENT_CARD_PAYMENT_STARTED",
      });

      expect(mocks.settlementUpsert).not.toHaveBeenCalled();
    });

    it("replaces a payment this Stripe account does not hold: a new $90.00 asked for", async () => {
      groupWithCardPayment(
        Object.assign(new Error("No such payment_intent: 'pi_card'"), { code: "resource_missing" })
      );

      await expect(settleByCard()).resolves.toMatchObject({ outcome: "ready", amountCents: 9000 });

      expect(mocks.settlementUpsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({ stripePaymentIntentId: "pi_settle_1" }),
        })
      );
    });

    it.each([
      "No such payment_intent: 'pi_card'; a similar object exists in live mode, but a test mode key was used to make this request.",
      "connect ETIMEDOUT",
    ])("charges nothing beside a payment it could not read: %s", async (message) => {
      const unreadable = Object.assign(new Error(message), {
        code: message.startsWith("No such") ? "resource_missing" : undefined,
      });
      groupWithCardPayment(unreadable);

      await expect(settleByCard()).rejects.toBe(unreadable);

      expectNothingChargedOrClaimed();
    });
  });

  // ALP-1113: Stripe answers a key it has seen in the last 24 hours with the
  // payment it made then, cancelled or not.
  describe("the key each new card payment is asked for under", () => {
    async function keyFor(settlement: SettlementRow | null) {
      mocks.createPaymentIntent.mockClear();
      groupWithCardPayment(
        { status: "requires_payment_method" },
        { joined: [{ id: "child-3", cents: 2000 }], requested: settlement, underLock: [settlement] }
      );
      await createGroupSettlementIntent("ABCD2345", ORGANISER, "stripe");
      expect(mocks.createPaymentIntent).toHaveBeenCalledTimes(1);
      return mocks.createPaymentIntent.mock.calls[0][0].idempotencyKey as string;
    }
    const at = (seconds: number) => new Date(SETTLEMENT_WRITTEN.getTime() + seconds * 1000);
    const dropped = { ...CARD, status: PaymentStatus.FAILED, stripePaymentIntentId: null };

    it("differs for a card payment, a bank-transfer invoice the app dropped, then a card payment again, and once more round", async () => {
      const keys = [
        await keyFor(null),
        await keyFor({ ...dropped, updatedAt: at(1) }),
        await keyFor({ ...dropped, updatedAt: at(2) }),
      ];

      expect(new Set(keys).size).toBe(3);
    });

    it("differs once a payment it replaces has been refunded since", async () => {
      const before = await keyFor({ ...CARD, updatedAt: at(1) });
      const after = await keyFor({ ...CARD, status: PaymentStatus.REFUNDED, updatedAt: at(2) });

      expect(after).not.toBe(before);
    });

    it.each([
      ["the first for the group", null],
      ["over an earlier card payment", CARD],
      ["after a dropped invoice", dropped],
    ])("is shared by two presses of one attempt, %s", async (_label, settlement) => {
      expect(await keyFor(settlement)).toBe(await keyFor(settlement));
    });
  });

  // ALP-1113: the webhook's refund failed, staff refunded in Stripe, the total
  // came back to the one recorded, and Stripe sent the event again.
  describe("the webhook's own apply", () => {
    const captured = (latest_charge: string | null = "ch_card") =>
      applyGroupSettlementSucceeded(
        { id: "pi_card", amount: 9000, latest_charge },
        CLUB_FORMAT_TEST
      );

    beforeEach(() => mocks.settlementFindUnique.mockReset());

    it("pays nobody's booking out of a payment handed back in full, and records the refund: $90.00 charged and refunded", async () => {
      groupWithCardPayment({ status: "succeeded", latest_charge: { refunded: true } });

      await expect(captured()).resolves.toEqual({
        outcome: "refunded",
        settledBookingIds: [],
        refundMark: { outcome: "recorded" },
      });

      expect(mocks.paymentUpsert).not.toHaveBeenCalled();
      expect(mocks.settlementUpdateMany.mock.calls).toEqual([
        [
          {
            where: {
              stripePaymentIntentId: "pi_card",
              status: {
                notIn: [
                  PaymentStatus.SUCCEEDED,
                  PaymentStatus.REFUNDED,
                  PaymentStatus.PARTIALLY_REFUNDED,
                ],
              },
            },
            data: { status: PaymentStatus.REFUNDED },
          },
        ],
      ]);
    });

    it("says so when another delivery had already recorded that refund, so the admins are told once", async () => {
      groupWithCardPayment({ status: "succeeded", latest_charge: { refunded: true } });
      mocks.settlementUpdateMany.mockResolvedValue({ count: 0 });

      await expect(captured()).resolves.toMatchObject({
        outcome: "refunded",
        refundMark: { outcome: "unchanged" },
      });
    });

    const refusedByStripe = () =>
      Object.assign(new Error("The provided key does not have the required permissions"), {
        type: "StripePermissionError",
      });

    it("tells the admins once when Stripe refuses the key the charge, and throws every time: $90.00 charged, nobody paid", async () => {
      const refused = refusedByStripe();
      groupWithCardPayment(refused);
      mocks.sendPaymentFailureAlert.mockResolvedValue({
        deliveryAllowed: true,
        recipients: 1,
        sent: 1,
        queuedForRetry: 0,
        notDelivered: 0,
      });
      // The second delivery finds the claim the first one kept.
      mocks.claimAlertCooldown.mockResolvedValueOnce(true).mockResolvedValue(false);

      await expect(captured()).rejects.toBe(refused);
      await expect(captured()).rejects.toBe(refused);

      expect(mocks.claimAlertCooldown.mock.calls.map(([claim]) => claim.key)).toEqual([
        "group-settlement-charge-unreadable:pi_card",
        "group-settlement-charge-unreadable:pi_card",
      ]);
      expect(mocks.sendPaymentFailureAlert).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          memberName: "Olive Organiser",
          amountCents: 9000,
          paymentIntentId: "pi_card",
          errorMessage: expect.stringMatching(
            /not allowed to read charges.*beds have been released or the group was cancelled by then, this refunds the payment instead/
          ),
        }),
        CLUB_FORMAT_TEST
      );
      expect(mocks.paymentUpsert).not.toHaveBeenCalled();
    });

    it("still throws Stripe's refusal when the alert itself could not be sent", async () => {
      const refused = refusedByStripe();
      groupWithCardPayment(refused);
      mocks.sendPaymentFailureAlert.mockRejectedValue(new Error("SES is down"));

      await expect(captured()).rejects.toBe(refused);
    });

    it.each(["ch_card", null])("asks Stripe for the charge (event carried %s) before any transaction, and settles one it still holds: $90.00 charged", async (latestCharge) => {
      groupWithCardPayment({ status: "succeeded" });

      await expect(captured(latestCharge)).resolves.toMatchObject({ outcome: "settled" });

      expect(mocks.getPaymentIntent).toHaveBeenCalledExactlyOnceWith("pi_card", {
        expand: ["latest_charge"],
        timeoutMs: expect.any(Number),
      });
      expect(mocks.getPaymentIntent.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.transaction.mock.invocationCallOrder[0]
      );
      expect(mocks.paymentUpsert).toHaveBeenCalledTimes(2);
    });

    it("settles nothing when Stripe cannot say, so the event is sent again", async () => {
      groupWithCardPayment(new Error("connect ETIMEDOUT"));

      await expect(captured()).rejects.toThrow("connect ETIMEDOUT");

      // The next delivery may well read it, so nobody is told.
      expect(mocks.claimAlertCooldown).not.toHaveBeenCalled();
      expect(mocks.sendPaymentFailureAlert).not.toHaveBeenCalled();
      expect(mocks.transaction).not.toHaveBeenCalled();
      expect(mocks.paymentUpsert).not.toHaveBeenCalled();
    });

    it("does not ask when there is nothing to settle: already paid, or another total", async () => {
      groupWithCardPayment({ status: "succeeded" }, { underLock: [PAID] });
      await expect(captured()).resolves.toMatchObject({ outcome: "already_settled" });
      groupWithCardPayment({ status: "succeeded" }, { underLock: [{ ...CARD, amountCents: 8000 }] });
      await expect(captured()).resolves.toMatchObject({ outcome: "amount_mismatch" });

      expect(mocks.getPaymentIntent).not.toHaveBeenCalled();
    });
  });
});
