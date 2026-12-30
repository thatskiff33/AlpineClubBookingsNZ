import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { stripComments } from "./support/strip-comments";
import { AdminReviewStatus, BookingStatus } from "@prisma/client";
import {
  ADULT_SUPERVISION_REVIEW_REASON,
  checkinNotBlockedByPendingReviewFilter,
  isCheckinBlockedByPendingReview,
  minorsReviewAlertShouldFire,
  openReviewBlocksNewPayment,
  openReviewDoesNotBlockNewPaymentFilter,
  requiresAdultSupervisionReview,
  waitlistConfirmReviewPark,
  waitlistOfferAsksMembersAgain,
  waitlistOfferWaitsForReview,
} from "@/lib/booking-review";
import { resolveAdminReviewFields } from "@/lib/booking-create-guests";
import { guestConsentStatus } from "@/lib/member-guest-consent";
import type { BookingGuestInput } from "@/lib/booking-create-types";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

describe("booking review helper", () => {
  it("flags bookings with only minors", () => {
    expect(
      requiresAdultSupervisionReview([
        { ageTier: "CHILD", consentStatus: null },
        { ageTier: "YOUTH", consentStatus: null },
      ])
    ).toBe(true);
    expect(ADULT_SUPERVISION_REVIEW_REASON).toContain("adult");
  });

  it("does not flag bookings that include an adult", () => {
    expect(
      requiresAdultSupervisionReview([
        { ageTier: "ADULT", consentStatus: null },
        { ageTier: "INFANT", consentStatus: null },
      ])
    ).toBe(false);
  });

  it("does not flag empty guest lists", () => {
    expect(requiresAdultSupervisionReview([])).toBe(false);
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
  const child = { ageTier: "CHILD" as const, consentStatus: null };
  const adult = { ageTier: "ADULT" as const, consentStatus: null };
  const waiting = { guests: [child], adminReviewStatus: null, adminReviewReason: null };

  const undecided = { adminReviewNotes: null, adminReviewedById: null, adminReviewedAt: null };

  it("parks it and asks for the review nobody has raised yet", () => {
    expect(waitlistConfirmReviewPark(waiting)).toEqual({
      requiresAdminReview: true,
      adminReviewStatus: AdminReviewStatus.PENDING,
      adminReviewReason: ADULT_SUPERVISION_REVIEW_REASON,
      ...undecided,
    });
  });

  it("parks it and leaves a waiting review as it is", () => {
    expect(waitlistConfirmReviewPark({ ...waiting, adminReviewStatus: AdminReviewStatus.PENDING })).toEqual({});
    // An invited adult who has since agreed does not close it (ALP-1276).
    expect(waitlistConfirmReviewPark({ ...waiting, guests: [child, adult], adminReviewStatus: AdminReviewStatus.PENDING })).toEqual({});
  });

  it("asks again for a review an officer turned down, so somebody can decide it", () => {
    expect(
      waitlistConfirmReviewPark({
        ...waiting,
        adminReviewStatus: AdminReviewStatus.REJECTED,
        adminReviewReason: "Named by the officer",
      }),
    ).toEqual({
      requiresAdminReview: true,
      adminReviewStatus: AdminReviewStatus.PENDING,
      adminReviewReason: "Named by the officer",
      ...undecided,
    });
  });

  it("lets it go on once an officer has approved it, or when an adult is staying", () => {
    expect(waitlistConfirmReviewPark({ ...waiting, adminReviewStatus: AdminReviewStatus.APPROVED })).toBeNull();
    expect(waitlistConfirmReviewPark({ ...waiting, guests: [child, adult] })).toBeNull();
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
      ({ ...waiting, waitlistOfferedLodgeId, guests: [child, { ageTier: "ADULT" as const, consentStatus }] });
    expect(waitlistOfferWaitsForReview(party(null), 5000, policy)).toBe(expected.own);
    expect(waitlistOfferWaitsForReview(party("other"), 5000, policy)).toBe(expected.other);
    expect(waitlistOfferAsksMembersAgain(party("other"), policy)).toBe(expected.again);
    expect(waitlistOfferAsksMembersAgain(party(null), policy)).toBe(false);
  });

  it("says an offer waits for review, and that an approval does not go with it to another lodge", () => {
    const waits = (over: object, priceCents = 5000) => waitlistOfferWaitsForReview({ ...waiting, waitlistOfferedLodgeId: null, ...over }, priceCents, asksFirst);
    const approved = { adminReviewStatus: AdminReviewStatus.APPROVED };
    expect(waits({})).toBe(true);
    expect(waits(approved)).toBe(false);
    expect(waits({ ...approved, waitlistOfferedLodgeId: "other" })).toBe(true);
    expect(waits({ guests: [child, adult], waitlistOfferedLodgeId: "other" })).toBe(false);
    // The member's own lodge books a free party at once; another books it anew, so it waits there.
    expect(waits({}, 0)).toBe(false);
    expect(waits({ waitlistOfferedLodgeId: "other" }, 0)).toBe(true);
  });
});

describe("adult supervision counts only an operationally present adult (#3770)", () => {
  const CHILD = { ageTier: "CHILD", consentStatus: null };
  it.each([
    ["a family adult (no consent row)", { ageTier: "ADULT", consentStatus: null }, false],
    ["an agreed outsider adult (stored CONFIRMED)", { ageTier: "ADULT", consentStatus: "CONFIRMED" as const }, false],
    ["a notify-only outsider adult (planned CONFIRMED)", { ageTier: "ADULT", memberGuestConsent: { consentStatus: "CONFIRMED" as const } }, false],
    ["a pending outsider adult (stored PENDING)", { ageTier: "ADULT", consentStatus: "PENDING" as const }, true],
    ["a pending outsider adult (planned PENDING)", { ageTier: "ADULT", memberGuestConsent: { consentStatus: "PENDING" as const } }, true],
  ])("children plus %s: review %s", (_label, adult, expected) => {
    // Rows state their consent; `guestConsentStatus` reads either name it travels by.
    expect(
      requiresAdultSupervisionReview([
        CHILD,
        { ageTier: adult.ageTier, consentStatus: guestConsentStatus(adult) },
      ]),
    ).toBe(expected);
  });

  const guest = (overrides: Record<string, unknown>) =>
    ({ firstName: "A", lastName: "B", isMember: true, ...overrides }) as unknown as BookingGuestInput;

  it("asks a member for a justification when the only adult has not agreed yet", () => {
    expect(() =>
      resolveAdminReviewFields({
        guests: [
          guest({ ageTier: "CHILD", isMember: false }),
          guest({ ageTier: "ADULT", memberId: "x", memberGuestConsent: { consentStatus: "PENDING" } }),
        ],
        isOnBehalf: false,
        sessionUserId: "m1",
        memberReviewJustification: undefined,
      }),
    ).toThrow();
  });

  it("sends it to review with the member's justification, as children alone would", () => {
    const review = resolveAdminReviewFields({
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

  it("does not review a party whose outsider adult was written CONFIRMED (notify-only)", () => {
    const review = resolveAdminReviewFields({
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

/*
  #3770: the TYPE is the guard — `requiresAdultSupervisionReview` demands each
  row state its consent, so a consent-free view does not compile. This census is
  the backstop: it pins the set of callers (a new caller is a decision somebody
  makes) and the source shape each one passes, comments stripped. It proves the
  call text, not the runtime rows.
*/
describe("adult-supervision callers: the declared set, and the shape each passes (#3770)", () => {
  const CALLERS: Record<string, string | null> = {
    // Persisted rows (stored consentStatus) or the planned party (memberGuestConsent).
    // A waitlisted booking's stored rows, for the member's accept and an officer's force-confirm.
    "src/lib/booking-review.ts": "requiresAdultSupervisionReview(booking.guests)",
    // The rows (stored + planned), not the consent-free pricing view.
    "src/app/api/bookings/[id]/guests/route.ts": "requiresAdultSupervisionReview([",
    "src/app/api/bookings/route.ts": "consentStatus: guestConsentStatus(guest),",
    "src/lib/booking-create-guests.ts": "consentStatus: guestConsentStatus(guest),",
    "src/lib/booking-guest-removal-service.ts": "requiresAdultSupervisionReview(remainingGuests)",
    "src/lib/booking-modify-plan.ts": "consentStatus: proposedConsentStatus(guest),",
    // #5005: the import writes every member guest consent-free or as an officer
    // assignment, so each row is present; it states that as null.
    "src/lib/booking-import/plan.ts": "({ ageTier: guest.ageTier, consentStatus: null })",
    // The clients' one door to the rule: each row states the consent its add will
    // produce (the wizard's preview) or carries (the edit panel's kept rows).
    "src/components/book/member-guest-preview.tsx":
      "memberGuestConsentPreviewColumns(guest)?.consentStatus",
    // ALP-1269: stored rows, less the guests whose nights have all passed.
    "src/lib/waitlist-nights-left.ts": "requiresAdultSupervisionReview(stay.guests)",
  };

  function productionFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        return entry.name === "__tests__" || entry.name === "node_modules" ? [] : productionFiles(full);
      }
      return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [full] : [];
    });
  }

  it("names exactly the declared callers, each with its declared call shape", () => {
    const callers = productionFiles("src")
      .map((file) => file.split("\\").join("/"))
      // The rule's one definition; `booking-review.ts` only re-exports it.
      .filter((file) => file !== "src/lib/adult-supervision.ts")
      .filter((file) =>
        stripComments(readFileSync(file, "utf8")).includes("requiresAdultSupervisionReview("),
      )
      .sort();
    expect(callers).toEqual(Object.keys(CALLERS).sort());
    for (const [file, marker] of Object.entries(CALLERS)) {
      if (marker) expect(stripComments(readFileSync(file, "utf8")), file).toContain(marker);
    }
  }, CENSUS_TIMEOUT_MS);
});
