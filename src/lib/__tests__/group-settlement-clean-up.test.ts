import { describe, expect, it } from "vitest";

import {
  claimedMomentsAgo,
  groupPlaceUnchangedWhere,
  groupSettlementReapDeadline,
  groupSettlementReleaseDeadline,
  joinerHasHadTheirTime,
  latestClaim,
} from "@/lib/group-settlement-clean-up";

const START = new Date("2026-08-01T00:00:00.000Z");
const after = (hours: number) => new Date(START.getTime() + hours * 60 * 60 * 1000);
const FAR_OFF = after(30 * 24);

/** ALP-1144 (`INV-PAY-032`): the rules the clean-up and Stuck States both ask. */
describe("when the clean-up may release a settlement's beds", () => {
  it.each([
    ["never handed back", null, 48],
    ["handed back a day before", 24, 48],
    ["handed back exactly two hours before", 46, 48],
    ["handed back an hour before", 47, 49],
    ["handed back at the deadline", 48, 50],
    ["handed back after it, inside the two hours", 49.5, 50],
    ["handed back long after it", 200, 50],
  ])("the payment was %s", (_when, reusedAfter, releasedAfter) => {
    const settlement = { updatedAt: START, cardPaymentReusedAt: reusedAfter === null ? null : after(reusedAfter) };
    expect(groupSettlementReleaseDeadline(settlement, FAR_OFF)).toEqual(after(releasedAfter));
  });

  it("measures the two hours from a deadline check-in has brought forward", () => {
    expect(groupSettlementReleaseDeadline({ updatedAt: START, cardPaymentReusedAt: after(9.5) }, after(10))).toEqual(after(11.5));
  });

  it("forgets a hand-back once the settlement has really changed", () => {
    const retried = { updatedAt: after(48), cardPaymentReusedAt: after(47) };
    expect(groupSettlementReleaseDeadline(retried, FAR_OFF)).toEqual(groupSettlementReapDeadline(after(48), FAR_OFF));
  });
});

describe("whether a joiner has had their own time", () => {
  const settlement = { updatedAt: START };
  const waiting = { checkIn: FAR_OFF, status: "PAYMENT_PENDING", deletedAt: null, adminReviewStatus: null } as const;
  const asked = (status: "FAILED" | "REFUNDED", joinedAfter: number, placedAfter: number, nowAfter: number) =>
    joinerHasHadTheirTime({ ...waiting, createdAt: after(joinedAfter), groupPlaceSince: after(placedAfter), updatedAt: after(400) }, { ...settlement, status }, { checkIn: FAR_OFF, now: after(nowAfter), clubToday: START });

  it.each(["FAILED", "REFUNDED"] as const)("%s: 48 hours since they were last given back or approved, however old the settlement and whatever was saved since", (status) => {
    expect(asked(status, -1, 100, 147)).toBe(false);
    expect(asked(status, -1, 100, 148)).toBe(true);
  });

  it("FAILED: someone who joined after it has their 48 hours and then expires; REFUNDED: they are never this row's to cancel", () => {
    expect(asked("FAILED", 0, 0, 48)).toBe(true);
    expect(asked("REFUNDED", 0, 0, 500)).toBe(false);
  });

  it("goes by the booking's last save when nothing says when they came to be there", () => {
    const unstamped = { ...waiting, createdAt: START, groupPlaceSince: null, updatedAt: after(10) };
    const hadTheirTime = (nowAfter: number) =>
      joinerHasHadTheirTime(unstamped, { ...settlement, status: "FAILED" }, { checkIn: FAR_OFF, now: after(nowAfter), clubToday: START });
    expect([hadTheirTime(57), hadTheirTime(58)]).toEqual([false, true]);
  });

  /** ALP-1350. The joiner's stay starts on day ten and the organiser's on day thirty: the joiner's own day decides. */
  it.each([
    ["PENDING", 9, false],
    ["PENDING", 10, false],
    ["PENDING", 11, true],
    ["APPROVED", 9, true],
    [null, 9, true],
  ] as const)("with their review %s on day %i: %s", (adminReviewStatus, today, expected) => {
    const joiner = { ...waiting, checkIn: after(10 * 24), adminReviewStatus, createdAt: after(-1), groupPlaceSince: START, updatedAt: START };
    const clubToday = after(today * 24);
    expect(joinerHasHadTheirTime(joiner, { ...settlement, status: "FAILED" }, { checkIn: FAR_OFF, now: clubToday, clubToday })).toBe(expected);
  });

  /** The clean-up stops looking at a refunded group at its check-out, so there the earlier of the two days decides. */
  it.each([
    ["FAILED", 10, 20, 11, false],
    ["FAILED", 10, 20, 21, true],
    ["REFUNDED", 10, 20, 10, false],
    ["REFUNDED", 10, 20, 11, true],
    ["REFUNDED", 20, 10, 10, false],
    ["REFUNDED", 20, 10, 11, true],
  ] as const)("%s, the group's stay from day %i and theirs from day %i, their review open on day %i: %s", (status, groupFrom, theirsFrom, today, expected) => {
    const joiner = { ...waiting, checkIn: after(theirsFrom * 24), adminReviewStatus: "PENDING", createdAt: after(-1), groupPlaceSince: START, updatedAt: START } as const;
    const clubToday = after(today * 24);
    expect(joinerHasHadTheirTime(joiner, { ...settlement, status }, { checkIn: after(groupFrom * 24), now: clubToday, clubToday })).toBe(expected);
  });
});

/** ALP-1164: the clock on the beds a group holds. */
it("the latest claim is the latest of the claims, not of the saves since", () => {
  expect(latestClaim([])).toBeNull();
  expect(
    latestClaim([
      { groupPlaceSince: after(1), updatedAt: after(90) },
      { groupPlaceSince: after(5), updatedAt: after(5) },
      { groupPlaceSince: null, updatedAt: after(3) },
    ])
  ).toEqual(after(5));
});

it("a claim is moments old for two hours", () => {
  expect(claimedMomentsAgo(null, START)).toBe(false);
  expect(claimedMomentsAgo(START, after(1.99))).toBe(true);
  expect(claimedMomentsAgo(START, after(2))).toBe(false);
});

/** ALP-1190: what the clean-up's cancel is written on. The trigger's part of it is proved on a real database. */
describe("whether a joiner still stands where they did when they were judged", () => {
  it("goes by the time they came to stand there, not by their last save", () => {
    expect(groupPlaceUnchangedWhere({ groupPlaceSince: after(1), updatedAt: after(90), adminReviewStatus: null })).toEqual({
      adminReviewStatus: null,
      OR: [{ groupPlaceSince: after(1) }, { groupPlaceSince: null, updatedAt: after(1) }],
    });
  });

  it("goes by the last save while nothing says when, whether or not a save has since stamped it", () => {
    expect(groupPlaceUnchangedWhere({ groupPlaceSince: null, updatedAt: after(3), adminReviewStatus: "PENDING" })).toEqual({
      adminReviewStatus: "PENDING",
      OR: [{ groupPlaceSince: after(3) }, { groupPlaceSince: null, updatedAt: after(3) }],
    });
  });
});
