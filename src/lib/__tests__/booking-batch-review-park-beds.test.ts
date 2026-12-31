import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * ALP-1283 (`INV-MOD-013`): an officer's edit of a DRAFT skips the pricing
 * pass's bed check, so `modifyBookingBatch` asks for beds itself before a review
 * that is still open parks it. The same door over real rows is
 * `parked-review-edit.realdb.test.ts`.
 */
const h = vi.hoisted(() => ({
  transaction: vi.fn(),
  bookingFindUnique: vi.fn(),
  prepareGuestPlan: vi.fn(),
  calculateModifiedPricing: vi.fn(),
  checkCapacityForGuestRanges: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({ prisma: { $transaction: h.transaction } }));
vi.mock("@/lib/capacity", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/capacity")),
  acquireLodgeCapacityLock: vi.fn(),
  checkCapacityForGuestRanges: h.checkCapacityForGuestRanges,
}));
vi.mock("@/lib/booking-modify", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/booking-modify")),
  isQuotePricedBooking: vi.fn().mockResolvedValue(false),
  prepareGuestPlan: h.prepareGuestPlan,
  calculateModifiedPricing: h.calculateModifiedPricing,
}));
vi.mock("@/lib/booking-modify-plan", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/booking-modify-plan")),
  prepareGuestPlan: h.prepareGuestPlan,
  calculateModifiedPricing: h.calculateModifiedPricing,
}));
vi.mock("@/lib/member-guest-add-policy", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/member-guest-add-policy")),
  loadMemberGuestAddPolicy: vi.fn().mockResolvedValue({}),
}));
vi.mock("@/lib/xero-period-lock-guard", () => ({
  assertProposedCheckInClearsXeroLockDate: vi.fn(),
  assertProposedDateEditClearsXeroLockDate: vi.fn(),
  readXeroLockGuardDateEditBooking: async () => null,
  checkInNeedingLockDateCheck: () => null,
  resolveXeroLockDateFacts: async () => ({ kind: "not-applicable" as const }),
  assertDateEditClearsXeroLockDateFromFacts: () => undefined,
}));
vi.mock("@/lib/logger", () => ({ default: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

import { modifyBookingBatch } from "@/lib/booking-batch-modification-service";
import { requireCalendarDate } from "@/lib/club-time";
import { NOT_ENOUGH_BEDS_FOR_EDIT_MESSAGE } from "@/lib/over-capacity-confirmation";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const LODGE = "lodge-b";
const PARTY = [{ stayStart: day("2026-09-10"), stayEnd: day("2026-09-13") }];
/** The edit got past the bed check, to pricing. */
const PRICED = new Error("reached-pricing");
let tx: Record<string, unknown>;

function given(booking: Record<string, unknown>, parkForReview = true): void {
  h.bookingFindUnique.mockReset();
  h.bookingFindUnique.mockResolvedValueOnce({ lodgeId: LODGE }).mockResolvedValue({
    id: "booking-1", memberId: "member-1", member: { id: "member-1" }, lodgeId: LODGE, status: "DRAFT",
    checkIn: day("2026-09-01"), checkOut: day("2026-09-04"), finalPriceCents: 30_000, totalPriceCents: 30_000,
    discountCents: 0, promoAdjustmentCents: 0, creditElectionCents: null, organiserSettled: false, guests: [], payment: null,
    promoRedemptions: [], originBookingRequest: null, adminCapacityHoldAt: null, capacityOverriddenAt: null, ...booking,
  });
  h.prepareGuestPlan.mockResolvedValue({
    guestsForPricing: PARTY, guestMemberLinks: [], guestMemberLinkNames: new Map(), guestMemberLinkColumns: new Map(),
    normalizedAddGuests: [], reviewUpdate: { parkForReview },
  });
}

/** The officer moves the stay to 10 to 13 September. */
const move = () => modifyBookingBatch({
  format: CLUB_FORMAT_TEST, todayAtClub: requireCalendarDate("2026-07-01"), bookingId: "booking-1",
  actor: { id: "admin-9", role: "ADMIN" }, input: { checkIn: "2026-09-10", checkOut: "2026-09-13" }, ipAddress: "127.0.0.1",
});

beforeEach(() => {
  tx = {
    $executeRaw: vi.fn(),
    booking: { findUnique: h.bookingFindUnique },
    choreAssignment: { findMany: vi.fn().mockResolvedValue([]) },
    season: { findMany: vi.fn().mockResolvedValue([]) },
  };
  h.transaction.mockImplementation(async (run: (client: unknown) => Promise<unknown>) => run(tx));
  h.calculateModifiedPricing.mockReset().mockRejectedValue(PRICED);
  h.checkCapacityForGuestRanges.mockReset().mockResolvedValue({ available: false, minAvailable: -1, nightDetails: [] });
});

describe("an officer's edit of a draft whose review is open (ALP-1283)", () => {
  it("is refused when the nights it moves to have no room, asked under the edit's own transaction", async () => {
    given({});
    await expect(move()).rejects.toMatchObject({ status: 400, message: NOT_ENOUGH_BEDS_FOR_EDIT_MESSAGE });
    expect(h.checkCapacityForGuestRanges).toHaveBeenCalledExactlyOnceWith(
      LODGE, day("2026-09-10"), day("2026-09-13"), PARTY, "booking-1", tx,
    );
    expect(h.calculateModifiedPricing).not.toHaveBeenCalled();
  });

  it("goes on when they have room", async () => {
    given({});
    h.checkCapacityForGuestRanges.mockResolvedValue({ available: true, minAvailable: 0, nightDetails: [] });
    await expect(move()).rejects.toBe(PRICED);
  });

  it.each([
    ["was let in over capacity", { capacityOverriddenAt: day("2026-06-30") }, true],
    ["parks nothing", {}, false],
    ["is not a draft, so the pricing pass checks its beds", { status: "PAYMENT_PENDING" }, true],
  ])("is not asked for beds here when it %s", async (_name, booking, parkForReview) => {
    given(booking, parkForReview);
    await expect(move()).rejects.toBe(PRICED);
    expect(h.checkCapacityForGuestRanges).not.toHaveBeenCalled();
  });
});
