/**
 * ALP-1126: giving back the beds a settle claimed when its payment never got
 * started. Races against other writers are proved on PostgreSQL in
 * `group-settlement-invoice-binding-races.realdb.test.ts`.
 */
import { BookingStatus, GroupBookingStatus, PaymentSource, PaymentStatus } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  executeRaw: vi.fn(),
  groupFindUnique: vi.fn(),
  settlementUpdateMany: vi.fn(),
  bookingFindMany: vi.fn(),
  bookingUpdateMany: vi.fn(),
  xeroOperationFindMany: vi.fn(),
  acquireLodgeCapacityLock: vi.fn(),
  reconcileBedAllocations: vi.fn(),
  enqueueHostingCoverage: vi.fn(),
  settleHostingCoverage: vi.fn(),
  processWaitlistForDates: vi.fn(),
  logError: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({ prisma: { $transaction: mocks.transaction } }));
vi.mock("@/lib/capacity", () => ({ acquireLodgeCapacityLock: mocks.acquireLodgeCapacityLock }));
vi.mock("@/lib/bed-allocation-lifecycle", () => ({
  reconcileBedAllocationsForBookingWithLodgeLockHeld: mocks.reconcileBedAllocations,
}));
vi.mock("@/lib/adult-member-hosting-review", () => ({
  enqueueOwnHostingCoverageReevaluation: mocks.enqueueHostingCoverage,
}));
vi.mock("@/lib/adult-member-hosting-coverage-drain", () => ({
  settleHostingCoverageAfterCommit: mocks.settleHostingCoverage,
}));
vi.mock("@/lib/waitlist", () => ({ processWaitlistForDates: mocks.processWaitlistForDates }));
vi.mock("@/lib/stripe", () => ({ cancelPaymentIntentIfCancellable: vi.fn(), getPaymentIntent: vi.fn() }));
vi.mock("@/lib/logger", () => ({ default: { error: mocks.logError, info: vi.fn(), warn: vi.fn() } }));

import { releaseFailedSettleClaim } from "@/lib/group-settlement-release";
import { groupSettlementInvoiceCreateKey } from "@/lib/xero-group-settlement-invoice-outbox";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

/** For $90.00, and the two joiners below come to $40.00: not a payment for them. */
const READ = {
  id: "settle-1",
  status: PaymentStatus.PENDING as PaymentStatus,
  source: PaymentSource.STRIPE as PaymentSource,
  amountCents: 9000,
  stripePaymentIntentId: "pi_read" as string | null,
  xeroInvoiceId: null as string | null,
  updatedAt: new Date("2026-06-30T00:00:00.000Z"),
};
/** The same settlement waiting on a bank transfer instead. */
const INVOICED = { ...READ, source: PaymentSource.INTERNET_BANKING as PaymentSource, stripePaymentIntentId: null };
const tx = {
  $executeRaw: mocks.executeRaw,
  groupBooking: { findUnique: mocks.groupFindUnique },
  groupBookingSettlement: { updateMany: mocks.settlementUpdateMany },
  booking: { findMany: mocks.bookingFindMany, updateMany: mocks.bookingUpdateMany },
  xeroSyncOperation: { findMany: mocks.xeroOperationFindMany },
};

function claimedChild(id: string, lodgeId = "lodge-a") {
  return {
    id,
    lodgeId,
    checkIn: new Date("2026-07-10"),
    checkOut: new Date("2026-07-12"),
    finalPriceCents: 2000,
    payment: null,
    member: { id: `member-of-${id}`, email: `${id}@example.com`, firstName: "Jo" },
    organisation: null,
  };
}

function groupUnderLock(overrides: Record<string, unknown> = {}) {
  return { status: GroupBookingStatus.OPEN, organiserBookingId: "org-booking-1", settlement: READ, ...overrides };
}

const giveBack = (settlementAtClaim: typeof READ | null = READ, claimedIds = ["child-b", "child-a"]) =>
  releaseFailedSettleClaim({ groupBookingId: "group-1", claimedIds, settlementAtClaim, format: CLUB_FORMAT_TEST });

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.transaction.mockImplementation(async (run: (client: typeof tx) => unknown) => run(tx));
  mocks.groupFindUnique.mockResolvedValue(groupUnderLock());
  mocks.bookingFindMany.mockResolvedValue([claimedChild("child-b", "lodge-b"), claimedChild("child-a")]);
  mocks.bookingUpdateMany.mockResolvedValue({ count: 1 });
  // No invoice row names a joiner, unless a case below says so.
  mocks.xeroOperationFindMany.mockResolvedValue([]);
  mocks.processWaitlistForDates.mockResolvedValue(undefined);
});

describe("releaseFailedSettleClaim", () => {
  it("reverts the beds it is given under lock(1) then the sorted lodge locks, and offers them to each lodge's waitlist", async () => {
    await giveBack();

    expect(mocks.executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.groupFindUnique.mock.invocationCallOrder[0]
    );
    expect(mocks.acquireLodgeCapacityLock.mock.calls).toEqual([
      [tx, "lodge-a"],
      [tx, "lodge-b"],
    ]);
    // Only what this press claimed: another press's joiner is not its to give back.
    const releasing = mocks.bookingFindMany.mock.calls.filter(([args]) => args.where.AND);
    expect(releasing).toHaveLength(2);
    for (const [args] of releasing) {
      expect(args.where).toEqual({
        AND: [{ id: { in: ["child-b", "child-a"] } }],
        parentBookingId: "org-booking-1",
        organiserSettled: true,
        deletedAt: null,
        status: BookingStatus.CONFIRMED,
      });
    }
    expect(mocks.bookingUpdateMany.mock.calls.map(([args]) => args)).toEqual(
      ["child-b", "child-a"].map((id) => ({
        where: { id, status: BookingStatus.CONFIRMED },
        data: { status: BookingStatus.PAYMENT_PENDING },
      }))
    );
    expect(mocks.reconcileBedAllocations).toHaveBeenCalledTimes(2);
    expect(mocks.enqueueHostingCoverage).toHaveBeenCalledTimes(2);
    expect(mocks.settleHostingCoverage).toHaveBeenCalledTimes(1);
    await vi.waitFor(() =>
      expect(mocks.processWaitlistForDates.mock.calls.map(([args]) => args.lodgeId)).toEqual(["lodge-b", "lodge-a"])
    );
  });

  it("opens no transaction for a press that claimed nobody", async () => {
    await giveBack(READ, []);

    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it.each([
    ["the payment it read has only been declined since", { settlement: { ...READ, status: PaymentStatus.FAILED } }, READ],
    ["there is still no settlement at all", { settlement: null }, null],
    [
      "another failed press has restarted the clock of a settlement with nothing on it to pay",
      { settlement: { ...READ, status: PaymentStatus.FAILED, stripePaymentIntentId: null, updatedAt: new Date("2026-06-30T00:05:00.000Z") } },
      { ...READ, status: PaymentStatus.FAILED, stripePaymentIntentId: null },
    ],
  ])("gives them back when %s", async (_label, group, read) => {
    mocks.groupFindUnique.mockResolvedValue(groupUnderLock(group));

    await giveBack(read);

    expect(mocks.bookingUpdateMany).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["an outstanding payment, which another press may have been handed", READ, {}],
    ["a payment declined since, and still open in another window", READ, { status: PaymentStatus.FAILED }],
    ["an invoice not raised yet, which bills whoever is confirmed when it is", INVOICED, {}],
  ])("keeps the beds that are for %s", async (_label, atClaim, since) => {
    mocks.groupFindUnique.mockResolvedValue(groupUnderLock({ settlement: { ...atClaim, amountCents: 4000, ...since } }));

    await giveBack(atClaim);

    expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
  });

  it.each([
    ["the invoice they were claimed for has been released since", { status: PaymentStatus.FAILED }],
    ["an invoice for the same total was raised before the claim, and names somebody else", { xeroInvoiceId: "inv-1" }],
  ])("gives them back when %s", async (_label, since) => {
    const atClaim = INVOICED;
    mocks.groupFindUnique.mockResolvedValue(groupUnderLock({ settlement: { ...atClaim, amountCents: 4000, ...since } }));

    await giveBack(atClaim);

    expect(mocks.bookingUpdateMany).toHaveBeenCalledTimes(2);
  });

  it.each([
    [PaymentStatus.FAILED, 1],
    [PaymentStatus.REFUNDED, 1],
    [PaymentStatus.PENDING, 0],
  ])("restarts the clock a %s settlement's joiners expire by: %i write", async (status, writes) => {
    // The total matches, but a payment already closed when this attempt read it is not one to pay.
    const settlement = { ...READ, status, amountCents: status === PaymentStatus.PENDING ? 9000 : 4000 };
    mocks.groupFindUnique.mockResolvedValue(groupUnderLock({ settlement }));

    await giveBack(settlement);

    expect(mocks.bookingUpdateMany).toHaveBeenCalledTimes(2);
    expect(mocks.settlementUpdateMany.mock.calls).toEqual(
      Array.from({ length: writes }, () => [{ where: { id: "settle-1", status }, data: { status } }])
    );
  });

  it("leaves that clock alone when it released nobody", async () => {
    mocks.groupFindUnique.mockResolvedValue(groupUnderLock({ settlement: { ...READ, status: PaymentStatus.FAILED } }));
    mocks.bookingUpdateMany.mockResolvedValue({ count: 0 });

    await giveBack();

    expect(mocks.settlementUpdateMany).not.toHaveBeenCalled();
  });

  it.each([
    ["the group has gone", null, READ],
    ["the group was cancelled", groupUnderLock({ status: GroupBookingStatus.CANCELLED }), READ],
    ["the group was paid for", groupUnderLock({ settlement: { ...READ, status: PaymentStatus.SUCCEEDED } }), READ],
    [
      "the group was paid for, with some refunded",
      groupUnderLock({ settlement: { ...READ, status: PaymentStatus.PARTIALLY_REFUNDED } }),
      READ,
    ],
    [
      "another window has started a payment",
      groupUnderLock({ settlement: { ...READ, stripePaymentIntentId: "pi_other" } }),
      READ,
    ],
    ["another window has started the first payment", groupUnderLock(), null],
    [
      "another window has asked for an invoice",
      groupUnderLock({ settlement: INVOICED }),
      { ...READ, status: PaymentStatus.FAILED, stripePaymentIntentId: null, updatedAt: new Date("2026-06-29T00:00:00.000Z") },
    ],
  ])("releases nobody when %s", async (_label, group, read) => {
    mocks.groupFindUnique.mockResolvedValue(group);

    await giveBack(read);

    expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
    expect(mocks.settleHostingCoverage).not.toHaveBeenCalled();
    expect(mocks.processWaitlistForDates).not.toHaveBeenCalled();
    expect(mocks.logError).not.toHaveBeenCalled();
  });

  describe("when the invoice worker has bound a bill since the claim", () => {
    const atClaim = INVOICED;
    const RUN = new Date("2026-06-30T00:04:00.000Z");
    const createKey = (attempt: number) => groupSettlementInvoiceCreateKey("settle-1", attempt);
    /** The bill's own total is not asked: `amountCents` equals neither the joiners' $40.00 nor the claim's. */
    const billBound = (childBookingIds: unknown, since: Partial<typeof READ> = {}, rowStatus = "SUCCEEDED", namedChildBookingIds?: string[]) => {
      mocks.groupFindUnique.mockResolvedValue(
        groupUnderLock({
          settlement: { ...atClaim, amountCents: 7000, xeroInvoiceId: "inv-new", updatedAt: new Date("2026-06-30T00:05:00.000Z"), ...since },
        })
      );
      mocks.xeroOperationFindMany.mockImplementation(async ({ where }) =>
        where.correlationKey === undefined
          ? [{ correlationKey: createKey(0) }, { correlationKey: createKey(1) }]
          : [
              {
                status: rowStatus,
                startedAt: RUN,
                requestPayload: where.correlationKey === createKey(1) ? { childBookingIds, namedChildBookingIds, namedByRunStartedAt: RUN.toISOString() } : { childBookingIds: ["child-a", "child-b"] },
              },
            ].filter((row) => !where.status || row.status === where.status)
      );
    };
    const givenBack = () =>
      mocks.bookingFindMany.mock.calls.filter(([args]) => args.where.AND).map(([args]) => args.where.AND[0].id.in);

    it("keeps the joiner the bill names and gives back the one it does not, whatever the bill is for", async () => {
      billBound(["child-a", "child-x"]);
      await giveBack(atClaim);
      expect(givenBack()).toEqual([["child-b"], ["child-b"]]);
    });

    it("does the same for a bill its worker has started and not yet recorded, asked only of a running row (ALP-1144)", async () => {
      // For exactly the joiners' $40.00, so the total alone would keep them both.
      billBound(["child-a", "child-x"], { xeroInvoiceId: null, amountCents: 4000 }, "RUNNING");
      await giveBack(atClaim);
      expect(givenBack()).toEqual([["child-b"], ["child-b"]]);
      expect(mocks.xeroOperationFindMany.mock.calls.at(-1)?.[0].where).toMatchObject({
        correlationKey: createKey(1),
        status: "RUNNING",
      });
    });

    // ALP-1144: the worker names nobody when the joiners do not total the settlement, as when a third window has just claimed one.
    it.each([
      ["keeps joiners another window has since asked for by bank transfer", "no settlement", null, []],
      ["keeps them when that window replaced the payment this press read", "a card payment", { ...READ, status: PaymentStatus.FAILED }, []],
      ["gives back a joiner this press added to the bank transfer it read", "that bank transfer", { ...atClaim, updatedAt: new Date("2026-06-30T00:05:00.000Z") }, [["child-b", "child-a"], ["child-b", "child-a"]]],
    ])("%s when the worker has started its bill and names nobody (the press read %s)", async (_label, _read, read, released) => {
      billBound(undefined, { xeroInvoiceId: null }, "RUNNING", []);
      await giveBack(read);
      expect(givenBack()).toEqual(released);
      expect(mocks.logError).not.toHaveBeenCalled();
    });

    it("never asks for a card settlement's bill", async () => {
      billBound(["child-x"], { source: PaymentSource.STRIPE, xeroInvoiceId: null, stripePaymentIntentId: "pi_other" });
      await giveBack(atClaim);
      expect(mocks.xeroOperationFindMany).not.toHaveBeenCalled();
      expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
    });

    it.each([
      ["every joiner is on the bill", ["child-b", "child-a"], {}],
      ["the bill's request never recorded whom it bills", undefined, {}],
      ["the bill has gone again and another is queued", ["child-x"], { xeroInvoiceId: null }, "PENDING"],
      ["the invoice was dropped for another window's card payment", ["child-x"], { status: PaymentStatus.FAILED, stripePaymentIntentId: "pi_other" }],
      ["the bill has been paid", ["child-x"], { status: PaymentStatus.SUCCEEDED }],
    ])("releases nobody when %s", async (_label, billed, since, rowStatus?: string) => {
      billBound(billed, since, rowStatus);
      await giveBack(atClaim);
      expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
      expect(mocks.logError).not.toHaveBeenCalled();
    });
  });

  it("offers the beds one at a time, once per joiner even for the same nights, and does not hold the caller up", async () => {
    mocks.bookingFindMany.mockResolvedValue(["child-a", "child-b", "child-c"].map((id) => claimedChild(id)));
    let running = 0;
    let most = 0;
    const finish: Array<() => void> = [];
    mocks.processWaitlistForDates.mockImplementation(async () => {
      most = Math.max(most, ++running);
      await new Promise<void>((resolve) => finish.push(resolve));
      running--;
    });

    await giveBack(READ, ["child-a", "child-b", "child-c"]);

    for (let offered = 1; offered <= 3; offered++) {
      await vi.waitFor(() => expect(finish).toHaveLength(offered));
      finish.at(-1)!();
    }
    expect(most).toBe(1);
  });

  it("does nothing more for a joiner who was no longer confirmed when it came to revert them", async () => {
    mocks.bookingUpdateMany.mockResolvedValueOnce({ count: 0 });

    await giveBack();

    expect(mocks.reconcileBedAllocations).toHaveBeenCalledTimes(1);
    expect(mocks.processWaitlistForDates).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the transaction fails", () => mocks.transaction.mockRejectedValue(new Error("deadlock"))],
    [
      "a joiner moved to a lodge it has not locked",
      () =>
        mocks.bookingFindMany
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([{ lodgeId: "lodge-a" }])
          .mockResolvedValueOnce([claimedChild("child-b", "lodge-b")]),
    ],
  ])("never throws when %s: it is logged and left to the clean-up", async (_label, arrange) => {
    arrange();

    await expect(giveBack()).resolves.toBeUndefined();

    expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
    expect(mocks.logError).toHaveBeenCalledTimes(1);
  });

  it("still finishes when the waitlist cannot be offered the beds", async () => {
    mocks.processWaitlistForDates.mockRejectedValue(new Error("waitlist down"));

    await expect(giveBack()).resolves.toBeUndefined();
    await vi.waitFor(() => expect(mocks.logError).toHaveBeenCalledTimes(2));
  });
});
