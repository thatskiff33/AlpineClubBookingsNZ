import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  BookingStatus,
  GroupBookingPaymentMode,
  GroupBookingStatus,
  PaymentStatus,
} from "@prisma/client";

/*
 * #3672 (`INV-PAY-109`, owner option B): once an organiser-pays group's
 * settlement is paid, a member who joins gets an ordinary member-pays booking
 * and is sent to pay; the organiser is never billed for them. Per-member-pays
 * groups are unchanged. The in-lock half (the booking create re-deciding the
 * payer) is pinned in `booking-split.test.ts`; the paid apply's release of a
 * joiner the paid bill missed is pinned in `group-settlement.test.ts`.
 */

const mocks = vi.hoisted(() => ({
  groupFindUnique: vi.fn(),
  memberFindUnique: vi.fn(),
  memberFindFirst: vi.fn(),
  joinFindFirst: vi.fn(),
  joinCount: vi.fn(),
  getLodgeCapacity: vi.fn(),
  getDefaultLodgeId: vi.fn(),
  resolveLinkedBookingMembers: vi.fn(),
  assertLinkedBookingMembersCanBeBooked: vi.fn(),
  normalizeBookingGuestInputs: vi.fn(),
  validateMinimumStay: vi.fn(),
  assertMembershipTypeBookingAllowed: vi.fn(),
  requiresPaidSubscriptionForMemberForBooking: vi.fn(),
  findUnpaidMemberGuests: vi.fn(),
  createConfirmedBooking: vi.fn(),
  hostingPolicies: vi.fn(),
  evaluateProposedAdultMemberHosting: vi.fn(),
  loadInternetBankingPaymentSettings: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    adultMemberHostingPolicy: { findMany: mocks.hostingPolicies },
    groupBooking: { findUnique: mocks.groupFindUnique },
    groupDiscountSetting: { findUnique: vi.fn().mockResolvedValue(null) },
    groupBookingJoin: {
      findFirst: mocks.joinFindFirst,
      count: mocks.joinCount,
    },
    member: {
      findUnique: mocks.memberFindUnique,
      findFirst: mocks.memberFindFirst,
    },
  },
}));

// Partial mock: only override getLodgeCapacity; keep FALLBACK_LODGE_CAPACITY
// et al so other importers (email registry) still resolve.
vi.mock("@/lib/lodge-capacity", async () => {
  const actual = (await vi.importActual("@/lib/lodge-capacity")) as typeof import("@/lib/lodge-capacity");
  return { ...actual, getLodgeCapacity: mocks.getLodgeCapacity };
});

// Partial mock: keep lodgeNullTolerantScope et al intact; only spy on the
// default-lodge fallback so we can assert the group's lodge is used instead.
vi.mock("@/lib/lodges", async () => {
  const actual = (await vi.importActual("@/lib/lodges")) as typeof import("@/lib/lodges");
  return { ...actual, getDefaultLodgeId: mocks.getDefaultLodgeId };
});

vi.mock("@/lib/booking-guests", async () => {
  const actual = (await vi.importActual("@/lib/booking-guests")) as typeof import("@/lib/booking-guests");
  return {
    ...actual,
    resolveLinkedBookingMembers: mocks.resolveLinkedBookingMembers,
    assertLinkedBookingMembersCanBeBooked:
      mocks.assertLinkedBookingMembersCanBeBooked,
    normalizeBookingGuestInputs: mocks.normalizeBookingGuestInputs,
  };
});

vi.mock("@/lib/booking-policies", () => ({
  validateMinimumStay: mocks.validateMinimumStay,
  formatViolationsDetail: () => "Lodge B weekends: minimum 2 nights",
}));

vi.mock("@/lib/membership-type-policy", () => ({
  assertMembershipTypeBookingAllowed:
    mocks.assertMembershipTypeBookingAllowed,
  requiresPaidSubscriptionForMemberForBooking:
    mocks.requiresPaidSubscriptionForMemberForBooking,
  priceBookingGuestsWithMembershipTypePolicy: vi.fn(),
}));

vi.mock("@/lib/booking-member-guest-subscriptions", () => ({
  findUnpaidMemberGuests: mocks.findUnpaidMemberGuests,
}));

vi.mock("@/lib/booking-create", async () => {
  const actual = (await vi.importActual("@/lib/booking-create")) as typeof import("@/lib/booking-create");
  return { ...actual, createConfirmedBooking: mocks.createConfirmedBooking };
});
// #3128 moved `evaluateProposedAdultMemberHosting` to its own module; the
// partial mock follows it there so it still intercepts.
vi.mock("@/lib/adult-member-hosting-proposed", async (importOriginal) => {
  const actual =
    (await importOriginal()) as typeof import("@/lib/adult-member-hosting-proposed");
  return {
    ...actual,
    evaluateProposedAdultMemberHosting:
      mocks.evaluateProposedAdultMemberHosting,
  };
});

// Settings the join reads that this suite does not vary, answered directly so
// the run does not log a fail-soft read of an unmocked delegate per test.
vi.mock("@/lib/member-subscription-eligibility", async (importOriginal) => ({
  ...((await importOriginal()) as object),
  resolveSubscriptionLockoutMode: vi.fn(async () => "HARD_BLOCK"),
}));
vi.mock("@/lib/member-dietary-booking-writes", async (importOriginal) => ({
  ...((await importOriginal()) as object),
  resolveBookingGuestDietarySeeding: vi.fn(async () => undefined),
}));
vi.mock("@/lib/internet-banking-settings", async (importOriginal) => {
  const actual =
    (await importOriginal()) as typeof import("@/lib/internet-banking-settings");
  return {
    ...actual,
    loadInternetBankingPaymentSettings: mocks.loadInternetBankingPaymentSettings,
    checkInternetBankingLeadTime: () => ({ allowed: true }),
  };
});

import { joinGroupBookingAsMember } from "@/lib/group-booking";
import {
  organiserPaysForJoinerInTx,
  organiserPaysForNewJoiner,
  releaseUnpaidJoinersToMemberPaysInTx,
} from "@/lib/group-late-joiner";
import { addDaysDateOnly, getTodayDateOnly } from "@/lib/date-only";
import {
  GROUP_JOINER_PAYS_OWN_EVENT_KIND,
  GROUP_JOINER_PAYS_OWN_EVENT_REASON,
} from "@/lib/manual-settlement-reversal-event";

const CLUB_ZONE = "Pacific/Auckland";
/** The club's today, in the `@db.Date` encoding check-ins are stored in. */
const CLUB_TODAY = new Date("2026-10-01T00:00:00.000Z");
const checkIn = addDaysDateOnly(getTodayDateOnly(CLUB_ZONE), 30);
const checkOut = addDaysDateOnly(getTodayDateOnly(CLUB_ZONE), 32);

function group(
  paymentMode: GroupBookingPaymentMode,
  settlementStatus: PaymentStatus | null
) {
  return {
    id: "group-1",
    status: GroupBookingStatus.OPEN,
    joinDeadline: null,
    paymentMode,
    maxJoiners: null,
    organiserMemberId: "organiser-1",
    settlement: settlementStatus ? { status: settlementStatus } : null,
    organiserBooking: {
      id: "booking-1",
      lodgeId: "lodge-1",
      checkIn,
      checkOut,
      status: BookingStatus.CONFIRMED,
      deletedAt: null,
    },
  };
}

/** What createConfirmedBooking wrote: a priced PAYMENT_PENDING child. */
function created(organiserSettled: boolean) {
  return {
    type: "created",
    isZeroDollarConfirmed: false,
    booking: {
      id: "child-1",
      status: BookingStatus.PAYMENT_PENDING,
      finalPriceCents: 9000,
      organiserSettled,
      guests: [],
    },
  };
}

function join(
  paymentMethod?: "stripe" | "internet_banking",
  { tiers = ["ADULT"], adultSupervisionReason }: { tiers?: Array<"ADULT" | "CHILD">; adultSupervisionReason?: string } = {},
) {
  return joinGroupBookingAsMember(
    {
      code: "ABCD2345",
      guests: tiers.map((ageTier) => ({
        firstName: "Jo",
        lastName: "Member",
        ageTier,
        memberId: "joiner-1",
        isMember: true,
      })),
      paymentMethod,
      adultSupervisionReason,
    },
    "joiner-1",
    "MEMBER"
  );
}

describe("joinGroupBookingAsMember after the organiser has paid (#3672)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getLodgeCapacity.mockResolvedValue(10);
    mocks.joinFindFirst.mockResolvedValue(null);
    mocks.memberFindUnique.mockResolvedValue({ ageTier: "ADULT" });
    mocks.resolveLinkedBookingMembers.mockResolvedValue([]);
    mocks.assertLinkedBookingMembersCanBeBooked.mockResolvedValue(undefined);
    mocks.normalizeBookingGuestInputs.mockImplementation((guests: unknown[]) =>
      guests.map((g) => ({ ...(g as object), isMember: true }))
    );
    mocks.assertMembershipTypeBookingAllowed.mockResolvedValue(undefined);
    mocks.requiresPaidSubscriptionForMemberForBooking.mockResolvedValue(false);
    mocks.findUnpaidMemberGuests.mockResolvedValue([]);
    mocks.validateMinimumStay.mockResolvedValue({ valid: true, violations: [] });
    mocks.evaluateProposedAdultMemberHosting.mockResolvedValue(null);
    mocks.loadInternetBankingPaymentSettings.mockResolvedValue({ enabled: true });
  });

  it("creates a member-pays booking the joiner is sent to pay, never on the organiser's bill", async () => {
    mocks.groupFindUnique.mockResolvedValue(
      group(GroupBookingPaymentMode.ORGANISER_PAYS, PaymentStatus.SUCCEEDED)
    );
    mocks.createConfirmedBooking.mockResolvedValue(created(false));

    const result = await join();

    expect(mocks.createConfirmedBooking).toHaveBeenCalledWith(
      expect.objectContaining({
        organiserSettled: false,
        parentBookingId: "booking-1",
        groupJoin: { groupBookingId: "group-1", joinerMemberId: "joiner-1" },
      })
    );
    expect(result).toMatchObject({ requiresPayment: true, organiserSettled: false });
  });

  // `INV-HOST-060`: asked last, and before anything is written.
  describe("a child with a night and no adult", () => {
    const alone = { tiers: ["CHILD"] as Array<"CHILD"> };
    beforeEach(() => {
      mocks.groupFindUnique.mockResolvedValue(group(GroupBookingPaymentMode.EACH_PAYS_OWN, null));
      mocks.createConfirmedBooking.mockResolvedValue(created(false));
      mocks.hostingPolicies.mockResolvedValue([{ scopeKey: "club-wide", lodgeId: null, mode: "DISABLED", supervisionMode: "ADMIN_REVIEW_REQUIRED" }]);
    });

    it("is asked about with nothing booked, then sent on with the reason", async () => {
      await expect(join("stripe", alone)).rejects.toMatchObject({ status: 409, question: { code: "ADULT_SUPERVISION_CONFIRM_REQUIRED", adultSupervision: { children: [{ name: "Jo Member" }] } } });
      expect(mocks.createConfirmedBooking).not.toHaveBeenCalled();
      await join("stripe", { ...alone, adultSupervisionReason: "Their aunt is there." });
      expect(mocks.createConfirmedBooking).toHaveBeenCalledWith(expect.objectContaining({ memberReviewJustification: "Their aunt is there." }));
    });

    it("joins as before where the lodge allows it", async () => {
      mocks.hostingPolicies.mockResolvedValue([{ scopeKey: "club-wide", lodgeId: null, mode: "DISABLED", supervisionMode: "DISABLED" }]);
      await expect(join("stripe", alone)).resolves.toMatchObject({ requiresPayment: true });
    });

    it("books nothing when a reason comes with every night covered", async () => {
      await expect(join("stripe", { tiers: ["ADULT", "CHILD"], adultSupervisionReason: "Aunt." })).rejects.toMatchObject({ status: 409, code: "ADULT_SUPERVISION_NIGHTS_COVERED" });
      expect(mocks.createConfirmedBooking).not.toHaveBeenCalled();
    });

    it("is asked the same when the lodge's choice changes between the question and the create", async () => {
      mocks.hostingPolicies.mockResolvedValueOnce([{ scopeKey: "club-wide", lodgeId: null, mode: "DISABLED", supervisionMode: "DISABLED" }]);
      const { BookingReviewJustificationRequiredError } = await import("@/lib/booking-create");
      mocks.createConfirmedBooking.mockRejectedValue(new BookingReviewJustificationRequiredError());
      await expect(join("stripe", alone)).rejects.toMatchObject({ status: 409, question: { code: "ADULT_SUPERVISION_CONFIRM_REQUIRED" } });
    });
  });

  it("lets a joiner after payment choose Internet Banking like any member-pays joiner", async () => {
    mocks.groupFindUnique.mockResolvedValue(
      group(GroupBookingPaymentMode.ORGANISER_PAYS, PaymentStatus.SUCCEEDED)
    );
    mocks.createConfirmedBooking.mockResolvedValue(created(false));

    await join("internet_banking");

    expect(mocks.createConfirmedBooking).toHaveBeenCalledWith(
      expect.objectContaining({
        organiserSettled: false,
        paymentMethod: "internet_banking",
        // #4628 (#4659 review): the create binds the joiner's charge, so it carries the journal context.
        journal: expect.anything(),
      })
    );
  });

  it("keeps a joiner organiser-settled while the settlement is still open", async () => {
    mocks.groupFindUnique.mockResolvedValue(
      group(GroupBookingPaymentMode.ORGANISER_PAYS, PaymentStatus.PENDING)
    );
    mocks.createConfirmedBooking.mockResolvedValue(created(true));

    const result = await join("internet_banking");

    // The organiser pays: the joiner's method is forced to the default and no
    // invoice is ever raised to them.
    expect(mocks.createConfirmedBooking).toHaveBeenCalledWith(
      expect.objectContaining({ organiserSettled: true, paymentMethod: "stripe" })
    );
    expect(result).toMatchObject({ requiresPayment: false, organiserSettled: true });
  });

  it("reports the payer the booking was written with when the lock moved it to member-pays", async () => {
    // Read before the lock: still open. Written under it: the settlement had
    // been paid in between, so the booking is member-pays.
    mocks.groupFindUnique.mockResolvedValue(
      group(GroupBookingPaymentMode.ORGANISER_PAYS, PaymentStatus.PENDING)
    );
    mocks.createConfirmedBooking.mockResolvedValue(created(false));

    const result = await join();

    expect(result).toMatchObject({ requiresPayment: true, organiserSettled: false });
  });

  it("leaves a per-member-pays group unchanged", async () => {
    mocks.groupFindUnique.mockResolvedValue(
      group(GroupBookingPaymentMode.EACH_PAYS_OWN, null)
    );
    mocks.createConfirmedBooking.mockResolvedValue(created(false));

    const result = await join("internet_banking");

    expect(mocks.createConfirmedBooking).toHaveBeenCalledWith(
      expect.objectContaining({
        organiserSettled: false,
        paymentMethod: "internet_banking",
      })
    );
    expect(result).toMatchObject({ requiresPayment: true, organiserSettled: false });
  });
});

describe("group-late-joiner helpers (#3672)", () => {
  it.each([
    [GroupBookingPaymentMode.ORGANISER_PAYS, null, true],
    [GroupBookingPaymentMode.ORGANISER_PAYS, PaymentStatus.PENDING, true],
    [GroupBookingPaymentMode.ORGANISER_PAYS, PaymentStatus.FAILED, true],
    // Partly refunded: money is still held, so the organiser paid.
    [GroupBookingPaymentMode.ORGANISER_PAYS, PaymentStatus.PARTIALLY_REFUNDED, false],
    // Fully refunded: on a live group the capture was handed back before it
    // settled anyone, so the organiser has not paid.
    [GroupBookingPaymentMode.ORGANISER_PAYS, PaymentStatus.REFUNDED, true],
    [GroupBookingPaymentMode.ORGANISER_PAYS, PaymentStatus.SUCCEEDED, false],
    [GroupBookingPaymentMode.EACH_PAYS_OWN, null, false],
    [GroupBookingPaymentMode.EACH_PAYS_OWN, PaymentStatus.SUCCEEDED, false],
  ])(
    "a %s group with a %s settlement: organiser pays = %s",
    (paymentMode, status, expected) => {
      expect(
        organiserPaysForNewJoiner({
          paymentMode,
          settlement: status ? { status } : null,
        })
      ).toBe(expected);
    }
  );

  it("answers member-pays for a group that no longer exists", async () => {
    const tx = { groupBooking: { findUnique: vi.fn().mockResolvedValue(null) } };
    await expect(organiserPaysForJoinerInTx(tx as never, "group-x")).resolves.toBe(
      false
    );
  });

  // Decision 3: every left-behind joiner is switched, started stay or not;
  // the club's today (`bookingStayHasStarted`) only decides who is told.
  function switchTx(
    rows: Array<{
      id: string;
      status: BookingStatus;
      checkIn: Date;
      requiresAdminReview?: boolean;
      adminReviewStatus?: "PENDING" | "APPROVED" | "REJECTED" | null;
    }>,
  ) {
    return {
      booking: { updateManyAndReturn: vi.fn().mockResolvedValue(rows) },
      bookingEvent: { createMany: vi.fn().mockResolvedValue({ count: rows.length }) },
    };
  }

  it("switches every left-behind joiner, emails only one who can pay before their stay, and names started stays for the treasurer", async () => {
    const tx = switchTx([
      { id: "past", status: BookingStatus.PAYMENT_PENDING, checkIn: new Date("2026-09-30T00:00:00.000Z") },
      { id: "today", status: BookingStatus.PAYMENT_PENDING, checkIn: CLUB_TODAY },
      { id: "future", status: BookingStatus.PAYMENT_PENDING, checkIn: new Date("2026-10-02T00:00:00.000Z") },
      { id: "review", status: BookingStatus.AWAITING_REVIEW, checkIn: new Date("2026-10-02T00:00:00.000Z") },
    ]);
    await expect(
      releaseUnpaidJoinersToMemberPaysInTx(
        tx as never,
        { groupBookingId: "group-1", organiserBookingId: "booking-1" },
        CLUB_TODAY
      )
    ).resolves.toEqual({
      switchedCount: 4,
      emailToPay: ["future"],
      startedStay: ["past", "today"],
    });
    // Unpaid, live statuses only, from the shared lists.
    expect(tx.booking.updateManyAndReturn).toHaveBeenCalledWith({
      where: {
        parentBookingId: "booking-1",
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
    // One payer-switch marker per switched joiner, in the same transaction.
    const data = tx.bookingEvent.createMany.mock.calls[0][0].data;
    expect(data.map((e: { bookingId: string }) => e.bookingId)).toEqual([
      "past",
      "today",
      "future",
      "review",
    ]);
    expect(data[0]).toMatchObject({
      type: "CANCELLED",
      reason: GROUP_JOINER_PAYS_OWN_EVENT_REASON,
      snapshot: {
        kind: GROUP_JOINER_PAYS_OWN_EVENT_KIND,
        groupBookingId: "group-1",
        organiserBookingId: "booking-1",
        bookingStatus: BookingStatus.PAYMENT_PENDING,
        stayStarted: true,
      },
    });
    expect(data[2].snapshot).toMatchObject({ stayStarted: false });
  });

  // ALP-1276 (`INV-MOD-013`): the pay page refuses a booking under an open
  // review, so "please pay" is not sent to one. It is still switched, and the
  // officer's approval email is what asks for the money.
  it.each([
    { review: "PENDING", emailed: false },
    { review: "REJECTED", emailed: false },
    { review: null, emailed: false },
    { review: "APPROVED", emailed: true },
  ] as const)("switches a joiner whose review is $review and emails them to pay: $emailed", async ({ review, emailed }) => {
    const tx = switchTx([
      {
        id: "flagged",
        status: BookingStatus.PAYMENT_PENDING,
        checkIn: new Date("2026-10-02T00:00:00.000Z"),
        requiresAdminReview: true,
        adminReviewStatus: review,
      },
    ]);
    await expect(
      releaseUnpaidJoinersToMemberPaysInTx(
        tx as never,
        { groupBookingId: "group-1", organiserBookingId: "booking-1" },
        CLUB_TODAY
      )
    ).resolves.toEqual({ switchedCount: 1, emailToPay: emailed ? ["flagged"] : [], startedStay: [] });
  });

  it("writes no event when the paid bill left nobody behind", async () => {
    const tx = switchTx([]);
    await expect(
      releaseUnpaidJoinersToMemberPaysInTx(
        tx as never,
        { groupBookingId: "group-1", organiserBookingId: "booking-1" },
        CLUB_TODAY
      )
    ).resolves.toEqual({ switchedCount: 0, emailToPay: [], startedStay: [] });
    expect(tx.bookingEvent.createMany).not.toHaveBeenCalled();
  });
});
