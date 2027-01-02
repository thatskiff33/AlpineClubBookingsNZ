import { describe, expect, it } from "vitest";
import { AdminReviewStatus, BookingStatus } from "@prisma/client";
import {
  ADULT_SUPERVISION_REVIEW_REASON,
  adultSupervisionReviewReason,
  bookingReviewReasonCodes,
  bookingReviewReasonSentences,
  checkinNotBlockedByPendingReviewFilter,
  isCheckinBlockedByPendingReview,
  minorsReviewAlertShouldFire,
  openReviewBlocksNewPayment,
  openReviewDoesNotBlockNewPaymentFilter,
  reviewReasonFor,
  waitlistConfirmReviewPark,
  waitlistOfferAsksMembersAgain,
  waitlistOfferWaitsForReview,
} from "@/lib/booking-review";
import { NO_ROOM_REVIEW_REASON } from "@/lib/review-reason-label";
import { resolveAdminReviewFields } from "@/lib/booking-create-guests";
import { guestConsentStatus } from "@/lib/member-guest-consent";
import type { BookingGuestInput } from "@/lib/booking-create-types";
import { assessAdultSupervision, type AdultSupervisionMode } from "@/lib/adult-supervision";
import { addDaysDateOnly, formatDateOnly } from "@/lib/date-only";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const STAY = { checkIn: new Date("2026-08-01T00:00:00.000Z"), checkOut: new Date("2026-08-03T00:00:00.000Z") };
/** Somebody staying the whole booking. */
const wholeStay = { stayStart: null, stayEnd: null, nights: null };
const RULE = "ADMIN_REVIEW_REQUIRED" as const;

describe("the review sentence (INV-HOST-054)", () => {
  it("names the nights, and stays inside the column's 300 characters for the longest list", () => {
    expect(adultSupervisionReviewReason(["2026-08-01", "2026-08-02"], CLUB_FORMAT_TEST)).toMatch(/on .*1 Aug 2026 and .*2 Aug 2026, so/);
    const everyOther = Array.from({ length: 40 }, (_, index) => formatDateOnly(addDaysDateOnly(STAY.checkIn, index * 2)));
    const long = adultSupervisionReviewReason(everyOther, CLUB_FORMAT_TEST);
    expect(long).toMatch(/40 nights between/);
    expect(long.length).toBeLessThanOrEqual(300);
  });
});

// ALP-1442: the one review on these columns that is not about a child.
describe("a review of a free booking there is no room for", () => {
  const review = { requiresAdminReview: true, adminReviewStatus: AdminReviewStatus.PENDING, adultMemberHostingReviewStatus: null, adminReviewReason: NO_ROOM_REVIEW_REASON };

  it("is listed under its own reason, not the children's rule", () => {
    expect(bookingReviewReasonSentences(bookingReviewReasonCodes(review))).toEqual([NO_ROOM_REVIEW_REASON]);
    expect(bookingReviewReasonSentences(bookingReviewReasonCodes({ ...review, adminReviewReason: "A child." }))).toEqual([ADULT_SUPERVISION_REVIEW_REASON]);
  });

  it("is told in full to the owner and officers, and to nobody else", () => {
    expect(reviewReasonFor(review, { readsNights: true })).toBe(NO_ROOM_REVIEW_REASON);
    expect(reviewReasonFor(review, { readsNights: false })).toBeNull();
  });
});

// ALP-1276 (`INV-MOD-013`).
describe("an open review blocks new payment", () => {
  const UNPAID: BookingStatus[] = [BookingStatus.DRAFT, BookingStatus.PENDING, BookingStatus.PAYMENT_PENDING];
  const underReview = { requiresAdminReview: true, adminReviewStatus: AdminReviewStatus.PENDING };

  it.each(Object.values(BookingStatus))("on a %s booking, only while it is unpaid and not confirmed", (status) => {
    expect(openReviewBlocksNewPayment({ ...underReview, status })).toBe(UNPAID.includes(status));
  });

  it("until an officer approves it, and never without a review", () => {
    const status = BookingStatus.PAYMENT_PENDING;
    expect(openReviewBlocksNewPayment({ ...underReview, status, adminReviewStatus: null })).toBe(true);
    expect(openReviewBlocksNewPayment({ ...underReview, status, adminReviewStatus: AdminReviewStatus.REJECTED })).toBe(true);
    expect(openReviewBlocksNewPayment({ ...underReview, status, adminReviewStatus: AdminReviewStatus.APPROVED })).toBe(false);
    expect(openReviewBlocksNewPayment({ status, requiresAdminReview: false, adminReviewStatus: null })).toBe(false);
  });

  it("and the query keeps the same bookings the check lets through", () => {
    const arms = openReviewDoesNotBlockNewPaymentFilter().OR as Array<{
      status?: { notIn: BookingStatus[] };
      requiresAdminReview?: boolean;
      adminReviewStatus?: AdminReviewStatus;
    }>;
    for (const status of Object.values(BookingStatus)) {
      for (const requiresAdminReview of [true, false]) {
        for (const adminReviewStatus of [null, ...Object.values(AdminReviewStatus)]) {
          const kept = arms.some(
            (arm) =>
              (!arm.status || !arm.status.notIn.includes(status)) &&
              (arm.requiresAdminReview === undefined || arm.requiresAdminReview === requiresAdminReview) &&
              (arm.adminReviewStatus === undefined || arm.adminReviewStatus === adminReviewStatus),
          );
          expect(kept, `${status} ${requiresAdminReview} ${adminReviewStatus}`).toBe(
            !openReviewBlocksNewPayment({ status, requiresAdminReview, adminReviewStatus }),
          );
        }
      }
    }
  });
});

describe("pending-review check-in block (#1372 / #1422)", () => {
  const blocked = {
    requiresAdminReview: true,
    adminReviewStatus: AdminReviewStatus.PENDING,
    adminReviewReason: ADULT_SUPERVISION_REVIEW_REASON,
  };

  describe("isCheckinBlockedByPendingReview", () => {
    it("blocks a booking with a pending admin review", () => {
      expect(isCheckinBlockedByPendingReview(blocked)).toBe(true);
    });

    it("does not block once the review is APPROVED", () => {
      expect(
        isCheckinBlockedByPendingReview({
          ...blocked,
          adminReviewStatus: AdminReviewStatus.APPROVED,
        }),
      ).toBe(false);
    });

    it("does not block when no review is flagged", () => {
      expect(
        isCheckinBlockedByPendingReview({
          requiresAdminReview: false,
          adminReviewStatus: null,
          adminReviewReason: null,
        }),
      ).toBe(false);
    });

    it("#1422: blocks ANY pending review reason, not just adult-supervision", () => {
      expect(
        isCheckinBlockedByPendingReview({
          ...blocked,
          adminReviewReason: "Some other pending review reason",
        }),
      ).toBe(true);
    });
  });

  describe("checkinNotBlockedByPendingReviewFilter", () => {
    it("admits only bookings that need no review or have explicit approval", () => {
      expect(checkinNotBlockedByPendingReviewFilter()).toEqual({
        OR: [
          { requiresAdminReview: false },
          { adminReviewStatus: AdminReviewStatus.APPROVED },
        ],
      });
    });
  });

  describe("minorsReviewAlertShouldFire", () => {
    const notPreviouslyFlagged = {
      requiresAdminReview: false,
      adminReviewStatus: null,
    };

    it("fires when an edit newly blocks a PAID booking", () => {
      expect(
        minorsReviewAlertShouldFire({
          previous: notPreviouslyFlagged,
          updated: { ...blocked, status: BookingStatus.PAID },
        }),
      ).toBe(true);
    });

    it("fires for a CONFIRMED (capacity-holding) booking", () => {
      expect(
        minorsReviewAlertShouldFire({
          previous: notPreviouslyFlagged,
          updated: { ...blocked, status: BookingStatus.CONFIRMED },
        }),
      ).toBe(true);
    });

    it("does not fire when the booking still has an adult (not blocked)", () => {
      expect(
        minorsReviewAlertShouldFire({
          previous: notPreviouslyFlagged,
          updated: {
            requiresAdminReview: false,
            adminReviewStatus: null,
            adminReviewReason: null,
            status: BookingStatus.PAID,
          },
        }),
      ).toBe(false);
    });

    it("does not fire when the booking was already pending review", () => {
      expect(
        minorsReviewAlertShouldFire({
          previous: {
            requiresAdminReview: true,
            adminReviewStatus: AdminReviewStatus.PENDING,
          },
          updated: { ...blocked, status: BookingStatus.PAID },
        }),
      ).toBe(false);
    });

    it("does not fire for a pre-payment booking parked to AWAITING_REVIEW", () => {
      expect(
        minorsReviewAlertShouldFire({
          previous: notPreviouslyFlagged,
          updated: { ...blocked, status: BookingStatus.AWAITING_REVIEW },
        }),
      ).toBe(false);
    });
  });
});

/*
  #3770 — owner decision, 2 Oct 2026 (issue comment 5950866253): "only agreed
  adults count". A member guest from beyond the family who has not agreed yet
  may never come, so they are not the responsible adult, exactly as they are not
  the paid-up adult. Read through the same D-12 predicate.
*/
describe("confirming a waitlisted party with no adult (ALP-1269)", () => {
  const child = { id: "child", ageTier: "CHILD" as const, member: null, consentStatus: null, ...wholeStay };
  const adult = { id: "adult", ageTier: "ADULT" as const, member: null, consentStatus: null, ...wholeStay };
  const waiting = { ...STAY, guests: [child], adminReviewStatus: null, adultSupervisionEvidence: null };
  const NIGHTS = ["2026-08-01", "2026-08-02"];
  const park = (over: object = {}, mode: AdultSupervisionMode = RULE) =>
    waitlistConfirmReviewPark({ ...waiting, ...over }, mode, CLUB_FORMAT_TEST);
  const asked = (nights: string[], decided: string[] = []) => ({
    requiresAdminReview: true,
    adminReviewStatus: AdminReviewStatus.PENDING,
    adminReviewReason: adultSupervisionReviewReason(nights, CLUB_FORMAT_TEST),
    adminReviewNotes: null,
    adminReviewedById: null,
    adminReviewedAt: null,
    adultSupervisionEvidence: {
      version: 1,
      uncovered: [{ guestId: "child", nights }],
      decided: decided.length > 0 ? [{ guestId: "child", nights: decided }] : [],
    },
  });

  it("parks it and asks for the review nobody has raised yet, for the nights with no adult only", () => {
    expect(park()).toEqual(asked(NIGHTS));
    expect(park({ guests: [child, { ...adult, nights: ["2026-08-01"] }] })).toEqual(asked(["2026-08-02"]));
  });

  it("parks it and leaves a waiting review as it is, whatever the club has since chosen", () => {
    expect(park({ adminReviewStatus: AdminReviewStatus.PENDING })).toEqual({});
    // An invited adult who has since agreed does not close it (ALP-1276).
    expect(park({ guests: [child, adult], adminReviewStatus: AdminReviewStatus.PENDING })).toEqual({});
    expect(park({ adminReviewStatus: AdminReviewStatus.PENDING }, "DISABLED")).toEqual({});
  });

  it("asks again for a review an officer turned down, so somebody can decide it", () => {
    expect(park({ adminReviewStatus: AdminReviewStatus.REJECTED })).toEqual(asked(NIGHTS));
  });

  it("lets it go on once an officer has approved those nights, when an adult is staying, or with the rule off", () => {
    expect(park({ adminReviewStatus: AdminReviewStatus.APPROVED })).toBeNull();
    expect(park({ guests: [child, adult] })).toBeNull();
    expect(park({}, "DISABLED")).toBeNull();
    const approvedFor = (nights: string[]) => ({
      adminReviewStatus: AdminReviewStatus.APPROVED,
      adultSupervisionEvidence: { version: 1, uncovered: [], decided: [{ guestId: "child", nights }] },
    });
    expect(park(approvedFor(NIGHTS))).toBeNull();
    expect(park(approvedFor(["2026-08-01"]))).toEqual(asked(["2026-08-02"], ["2026-08-01"]));
  });

  const asksFirst = { approvalRequired: true, pendingHoldExpiryDays: 7, membersCanAnswer: true };

  // INV-GUEST-021: the other lodge asks an agreed member again, so nobody there has agreed yet.
  it.each([
    ["agreed", "CONFIRMED", asksFirst, { own: false, other: true, again: true }],
    ["agreed, where the club only notifies", "CONFIRMED", { ...asksFirst, approvalRequired: false }, { own: false, other: false, again: false }],
    ["not answered", "PENDING", asksFirst, { own: true, other: true, again: true }],
    ["not answered, with member guests now off", "PENDING", { ...asksFirst, membersCanAnswer: false }, { own: true, other: true, again: false }],
    ["declined", "DECLINED", asksFirst, { own: true, other: true, again: false }],
  ] as const)("says what an offer means when the invited adult has %s", (_, consentStatus, policy, expected) => {
    const party = (waitlistOfferedLodgeId: string | null) =>
      ({ ...waiting, waitlistOfferedLodgeId, guests: [child, { ...adult, consentStatus }] });
    expect(waitlistOfferWaitsForReview(party(null), 5000, policy, RULE)).toBe(expected.own);
    expect(waitlistOfferWaitsForReview(party("other"), 5000, policy, RULE)).toBe(expected.other);
    expect(waitlistOfferAsksMembersAgain(party("other"), policy)).toBe(expected.again);
    expect(waitlistOfferAsksMembersAgain(party(null), policy)).toBe(false);
  });

  it("says an offer waits for review, and that an approval does not go with it to another lodge", () => {
    const waits = (over: object, priceCents = 5000, mode: AdultSupervisionMode = RULE) => waitlistOfferWaitsForReview({ ...waiting, waitlistOfferedLodgeId: null, ...over }, priceCents, asksFirst, mode);
    const approved = { adminReviewStatus: AdminReviewStatus.APPROVED };
    expect(waits({})).toBe(true);
    expect(waits(approved)).toBe(false);
    expect(waits({ ...approved, waitlistOfferedLodgeId: "other" })).toBe(true);
    expect(waits({ guests: [child, adult], waitlistOfferedLodgeId: "other" })).toBe(false);
    // The member's own lodge books a free party at once; another books it anew, so it waits there.
    expect(waits({}, 0)).toBe(false);
    expect(waits({ waitlistOfferedLodgeId: "other" }, 0)).toBe(true);
    // Judged by the lodge making the offer: one that allows it never waits.
    expect(waits({ waitlistOfferedLodgeId: "other" }, 5000, "DISABLED")).toBe(false);
  });
});

describe("adult supervision counts only an operationally present adult (#3770)", () => {
  const CHILD = { ageTier: "CHILD", member: null, consentStatus: null, ...wholeStay };
  it.each([
    ["a family adult (no consent row)", { ageTier: "ADULT", consentStatus: null }, false],
    ["an agreed outsider adult (stored CONFIRMED)", { ageTier: "ADULT", consentStatus: "CONFIRMED" as const }, false],
    ["a notify-only outsider adult (planned CONFIRMED)", { ageTier: "ADULT", memberGuestConsent: { consentStatus: "CONFIRMED" as const } }, false],
    ["a pending outsider adult (stored PENDING)", { ageTier: "ADULT", consentStatus: "PENDING" as const }, true],
    ["a pending outsider adult (planned PENDING)", { ageTier: "ADULT", memberGuestConsent: { consentStatus: "PENDING" as const } }, true],
  ])("children plus %s: review %s", (_label, adult, expected) => {
    // Rows state their consent; `guestConsentStatus` reads either name it travels by.
    expect(
      assessAdultSupervision(
        [CHILD, { ageTier: adult.ageTier, member: null, consentStatus: guestConsentStatus(adult), ...wholeStay }],
        STAY,
        RULE,
      ).nights.length > 0,
    ).toBe(expected);
  });

  const guest = (overrides: Record<string, unknown>) =>
    ({ firstName: "A", lastName: "B", isMember: true, ...overrides }) as unknown as BookingGuestInput;

  /** No policy row, which is officer approval. */
  const at = { db: { adultMemberHostingPolicy: { findMany: async () => [] } } as never, lodgeId: "lodge-1", ...STAY, format: CLUB_FORMAT_TEST };

  it("asks a member for a justification when the only adult has not agreed yet", async () => {
    await expect(
      resolveAdminReviewFields({
        ...at,
        guests: [
          guest({ ageTier: "CHILD", isMember: false }),
          guest({ ageTier: "ADULT", memberId: "x", memberGuestConsent: { consentStatus: "PENDING" } }),
        ],
        isOnBehalf: false,
        sessionUserId: "m1",
        memberReviewJustification: undefined,
      }),
    ).rejects.toThrow();
  });

  it("sends it to review with the member's justification, as children alone would", async () => {
    const review = await resolveAdminReviewFields({
      ...at,
      guests: [
        guest({ ageTier: "CHILD", isMember: false }),
        guest({ ageTier: "ADULT", memberId: "x", memberGuestConsent: { consentStatus: "PENDING" } }),
      ],
      isOnBehalf: false,
      sessionUserId: "m1",
      memberReviewJustification: "Grandad is coming",
    });
    expect(review.requiresAdminReview).toBe(true);
    expect(review.blockForReview).toBe(true);
    expect(review.memberReviewJustification).toBe("Grandad is coming");
  });

  it("does not review a party whose outsider adult was written CONFIRMED (notify-only)", async () => {
    const review = await resolveAdminReviewFields({
      ...at,
      guests: [
        guest({ ageTier: "CHILD", isMember: false }),
        guest({ ageTier: "ADULT", memberId: "x", memberGuestConsent: { consentStatus: "CONFIRMED" } }),
      ],
      isOnBehalf: false,
      sessionUserId: "m1",
      memberReviewJustification: undefined,
    });
    expect(review.requiresAdminReview).toBe(false);
  });
});
