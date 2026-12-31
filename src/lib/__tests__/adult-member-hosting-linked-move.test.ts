// #3232 — the LINKED MOVE's wire contract: what the member is offered, what binds
// their answer, and where the second booking would go.
//
// This file tests the I/O-free half only (`adult-member-hosting-linked-move.ts`
// plus the one pure helper in the service). The detection and the enforcement live
// in `adult-member-hosting-same-owner.test.ts`, which owns `INV-HOST-049`'s two
// mutation-verified halves; the atomic write and the combined settlement are
// exercised by the route and service suites.
import { describe, expect, it } from "vitest";

import { LINKED_MOVE_DECLINED_INCIDENT_REASON } from "@/lib/adult-member-hosting-coverage-incidents";
import {
  HOSTING_COVERAGE_LINKED_MOVE_CODE,
  SameOwnerCoverageLinkedMoveRequiredError,
  buildSameOwnerCoverageLinkedMoveBody,
  formatLinkedMoveOfferMessage,
  hostingCoverageLinkedMoveSchema,
  linkedMoveStateKey,
  linkedMoveTargetRange,
  linkedMoveWouldRestoreCover,
  type LinkedMoveQuote,
} from "@/lib/adult-member-hosting-linked-move";
import { strandedCoverageStateKey } from "@/lib/adult-member-hosting-same-owner";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const STRANDED = [
  {
    bookingId: "b-main",
    reference: "BK-MAIN",
    lodgeName: "Ruapehu Lodge",
    nights: ["2026-08-03", "2026-08-04"],
    checkIn: "2026-08-03",
    checkOut: "2026-08-05",
  },
];

function quote(overrides: Partial<LinkedMoveQuote> = {}): LinkedMoveQuote {
  return {
    primary: {
      quotedFigures: { newFinalPriceCents: 11_000, priceDiffCents: 1000, changeFeeCents: 2500, netChargeCents: 3500, unpaidAskOffsetCents: 0, refundOfferCents: 0, creditOfferCents: 0, appliedCreditGiveBackCents: 0, quotedRefundRoute: "NONE" as const },
      bookingId: "b-source",
      reference: "BK-SOURCE",
      proposedCheckIn: "2026-08-20",
      proposedCheckOut: "2026-08-22",
      priceDiffCents: 1000,
      changeFeeCents: 2500,
    },
    linked: [
      {
        bookingId: "b-main",
        reference: "BK-MAIN",
        lodgeName: "Ruapehu Lodge",
        uncoveredNights: ["2026-08-03", "2026-08-04"],
        currentCheckIn: "2026-08-03",
        currentCheckOut: "2026-08-05",
        proposedCheckIn: "2026-08-20",
        proposedCheckOut: "2026-08-22",
        priceDiffCents: 500,
        changeFeeCents: 2500,
      },
    ],
    combinedPriceDiffCents: 1500,
    combinedChangeFeeCents: 5000,
    combinedAmountDueCents: 6500,
    combinedRefundCents: 0,
    combinedFreedCreditCents: 0,
    combinedPolicyRetainedCents: 0,
    combinedOrganiserRefundCents: 0,
    combinedOrganiserBankTransferRefundCents: 0,
    settlementMethodRequired: false,
    refundRoute: "CARD",
    settlementMethodChosen: false,
    bothChangeFeesCharged: true,
    feasibility: "AVAILABLE",
    ...overrides,
  };
}

describe("where the second booking goes (#3232)", () => {
  it("shifts the dependent by the same number of days, keeping its own length", () => {
    // NOT "to the same nights", which is only well defined when the two stays
    // happen to match. The dependent was covered because it shared nights with the
    // primary; shifting by the primary's arrival delta preserves exactly that,
    // whatever the two lengths are.
    expect(
      linkedMoveTargetRange(
        {
          previousCheckIn: new Date("2026-08-03T00:00:00.000Z"),
          currentCheckIn: new Date("2026-08-20T00:00:00.000Z"),
        },
        { checkIn: "2026-08-03", checkOut: "2026-08-05" },
      ),
    ).toEqual({ checkIn: "2026-08-20", checkOut: "2026-08-22" });
  });

  it("keeps the dependent's length when the primary also changed length", () => {
    // A member extending their own stay has not asked to extend anybody else's,
    // and lengthening a second booking would charge them for nights they never
    // requested. The dependent follows the ARRIVAL delta and nothing else.
    expect(
      linkedMoveTargetRange(
        {
          previousCheckIn: new Date("2026-08-03T00:00:00.000Z"),
          currentCheckIn: new Date("2026-08-10T00:00:00.000Z"),
        },
        { checkIn: "2026-08-03", checkOut: "2026-08-06" },
      ),
      "the dependent keeps its three nights",
    ).toEqual({ checkIn: "2026-08-10", checkOut: "2026-08-13" });
  });

  it("leaves it exactly where it is when only the CHECK-OUT moved", () => {
    // The requested probe, and the limit it exposes. A stay of 10-15 August cut
    // back to 10-12 has an arrival delta of zero, so this rule returns the
    // dependent's own dates unchanged. That is the honest answer for this rule —
    // following the DEPARTURE delta instead would drag a booking the member never
    // asked to move onto nights they never chose — and it is exactly why the
    // classification below refuses to promise the offer for such a change.
    expect(
      linkedMoveTargetRange(
        {
          previousCheckIn: new Date("2026-08-10T00:00:00.000Z"),
          currentCheckIn: new Date("2026-08-10T00:00:00.000Z"),
        },
        { checkIn: "2026-08-13", checkOut: "2026-08-14" },
      ),
      "a tail shortening moves the dependent nowhere",
    ).toEqual({ checkIn: "2026-08-13", checkOut: "2026-08-14" });
  });

  it("moves it backwards when the primary moved backwards", () => {
    expect(
      linkedMoveTargetRange(
        {
          previousCheckIn: new Date("2026-08-20T00:00:00.000Z"),
          currentCheckIn: new Date("2026-08-03T00:00:00.000Z"),
        },
        { checkIn: "2026-08-20", checkOut: "2026-08-22" },
      ),
    ).toEqual({ checkIn: "2026-08-03", checkOut: "2026-08-05" });
  });
});

describe("whether the offer can deliver at all (#3232, INV-HOST-050)", () => {
  const dependent = { checkIn: "2026-08-13", checkOut: "2026-08-14" };

  it("says no when the stay was shortened at the tail", () => {
    // Ten to fifteen August, cut back to ten to twelve. The arrival did not move,
    // so the shift is zero and the dependent's target is its own window: the write
    // would be a no-op, the booking would still be uncovered, and the final
    // supervision pass would throw the very refusal the offer replaces — after two
    // full pricing runs inside a transaction that was always going to be discarded.
    expect(
      linkedMoveWouldRestoreCover(
        {
          vacatedRange: {
            checkIn: new Date("2026-08-10T00:00:00.000Z"),
            checkOut: new Date("2026-08-15T00:00:00.000Z"),
          },
          currentCheckIn: new Date("2026-08-10T00:00:00.000Z"),
          currentCheckOut: new Date("2026-08-12T00:00:00.000Z"),
        },
        dependent,
      ),
    ).toBe(false);
  });

  it("says no when the arrival moved but not far enough to carry it inside", () => {
    // Ten to fifteen becoming eleven to thirteen shifts a 13-14 dependent to
    // 14-15, past the new check-out. Same outcome as above by a different route,
    // which is why the test is the shifted window rather than "did the stay get
    // shorter".
    expect(
      linkedMoveWouldRestoreCover(
        {
          vacatedRange: {
            checkIn: new Date("2026-08-10T00:00:00.000Z"),
            checkOut: new Date("2026-08-15T00:00:00.000Z"),
          },
          currentCheckIn: new Date("2026-08-11T00:00:00.000Z"),
          currentCheckOut: new Date("2026-08-13T00:00:00.000Z"),
        },
        dependent,
      ),
    ).toBe(false);
  });

  it("says yes for the ordinary move, which is the arm's whole purpose", () => {
    // The stay moves ten days later as a whole, so the dependent shifts with it and
    // lands back inside it.
    expect(
      linkedMoveWouldRestoreCover(
        {
          vacatedRange: {
            checkIn: new Date("2026-08-10T00:00:00.000Z"),
            checkOut: new Date("2026-08-15T00:00:00.000Z"),
          },
          currentCheckIn: new Date("2026-08-20T00:00:00.000Z"),
          currentCheckOut: new Date("2026-08-25T00:00:00.000Z"),
        },
        dependent,
      ),
    ).toBe(true);
  });

  it("says yes on a PARTIAL overlap, because cover need not come from this booking alone", () => {
    // The shifted dependent's first night is inside the new stay and its second is
    // not. Containment would withhold an offer the engine would accept, because
    // another booking of the owner's can cover the remaining night — so the test is
    // overlap, and the real supervision pass over the state that would commit is
    // what decides.
    expect(
      linkedMoveWouldRestoreCover(
        {
          vacatedRange: {
            checkIn: new Date("2026-08-10T00:00:00.000Z"),
            checkOut: new Date("2026-08-15T00:00:00.000Z"),
          },
          currentCheckIn: new Date("2026-08-20T00:00:00.000Z"),
          currentCheckOut: new Date("2026-08-24T00:00:00.000Z"),
        },
        { checkIn: "2026-08-13", checkOut: "2026-08-16" },
      ),
      "13-16 shifted by ten days is 23-26, which starts inside a stay ending on the 24th",
    ).toBe(true);
  });

  it("says no when the change did not move the stay at all", () => {
    // A guest change strands nobody a shift could rescue: there is no delta, so the
    // dependent's target is its own window.
    expect(
      linkedMoveWouldRestoreCover(
        {
          vacatedRange: null,
          currentCheckIn: new Date("2026-08-10T00:00:00.000Z"),
          currentCheckOut: new Date("2026-08-15T00:00:00.000Z"),
        },
        dependent,
      ),
    ).toBe(false);
  });
});

describe("what binds the member's answer (#3232, INV-HOST-050)", () => {
  const base = {
    stranded: STRANDED,
    sourceBookingId: "b-source",
    proposals: [
      { bookingId: "b-source", checkIn: "2026-08-20", checkOut: "2026-08-22" },
      { bookingId: "b-main", checkIn: "2026-08-20", checkOut: "2026-08-22" },
    ],
    reviews: [],
    combinedAmountDueCents: 6500,
    combinedRefundCents: 0,
    combinedChangeFeeCents: 5000,
    combinedPriceDiffCents: 1500,
    combinedOrganiserRefundCents: 0,
    combinedOrganiserBankTransferRefundCents: 0,
  };

  it("changes when the nights an officer must approve change, or what waits for them (INV-HOST-057)", () => {
    const named = { bookingId: "b-main", reviewNights: ["2026-08-20"], cannotCheckIn: true };
    const key = linkedMoveStateKey({ ...base, reviews: [named] });
    expect(key).not.toBe(linkedMoveStateKey(base));
    expect(key).not.toBe(linkedMoveStateKey({ ...base, reviews: [{ ...named, reviewNights: ["2026-08-21"] }] }));
    expect(key).not.toBe(linkedMoveStateKey({ ...base, reviews: [{ ...named, cannotCheckIn: false }] }));
    // A booking with no such night is not part of it.
    expect(linkedMoveStateKey({ ...base, reviews: [{ ...named, reviewNights: [] }] })).toBe(linkedMoveStateKey(base));
  });

  it("represents a SET of moves, not the order they came back in", () => {
    expect(
      linkedMoveStateKey({
        ...base,
        proposals: [...base.proposals].reverse(),
      }),
    ).toBe(linkedMoveStateKey(base));
  });

  it("changes when the MONEY changes, which is the whole reason it is not the stranded key", () => {
    // A member who accepted $65.00 must not be charged $70.00 because a season
    // rate moved between the offer and the retry. This is what makes an acceptance
    // a statement about a price rather than only about a hazard.
    expect(
      linkedMoveStateKey({ ...base, combinedAmountDueCents: 7000 }),
      "INV-HOST-050: the combined figure is part of what the member accepted",
    ).not.toBe(linkedMoveStateKey(base));
    expect(
      linkedMoveStateKey({ ...base, combinedChangeFeeCents: 2500 }),
      "INV-HOST-050: waiving the second change fee is a different offer",
    ).not.toBe(linkedMoveStateKey(base));
    expect(
      linkedMoveStateKey({ ...base, combinedRefundCents: 1000 }),
    ).not.toBe(linkedMoveStateKey(base));
    // #3949 review round 7: what goes back to a group organiser is shown, so it is accepted too.
    expect(linkedMoveStateKey({ ...base, combinedOrganiserRefundCents: 400 })).not.toBe(linkedMoveStateKey(base));
    expect(linkedMoveStateKey({ ...base, combinedOrganiserRefundCents: 400, combinedOrganiserBankTransferRefundCents: 400 })).not.toBe(
      linkedMoveStateKey({ ...base, combinedOrganiserRefundCents: 400 }),
    );
    // THE FIGURE THE OTHER THREE CANNOT SEE. `applyPaymentAdjustments` is inert
    // for a booking that has taken no money yet, so a `PAYMENT_PENDING` dependent
    // quotes 0 due, 0 refund and 0 fee whatever its price does. Without this
    // field an officer could move the season rate between the offer and the
    // retry, the key would still match, and the member who accepted "nothing more
    // to pay" would owe the difference at the pay step.
    expect(
      linkedMoveStateKey({ ...base, combinedPriceDiffCents: 9900 }),
      "INV-HOST-050: the price the move really moves is part of the offer",
    ).not.toBe(linkedMoveStateKey(base));
  });

  it("changes when the proposed dates change", () => {
    expect(
      linkedMoveStateKey({
        ...base,
        proposals: [
          { bookingId: "b-source", checkIn: "2026-08-21", checkOut: "2026-08-23" },
          { bookingId: "b-main", checkIn: "2026-08-20", checkOut: "2026-08-22" },
        ],
      }),
    ).not.toBe(linkedMoveStateKey(base));
  });

  it("changes when a different booking is stranded", () => {
    expect(
      linkedMoveStateKey({
        ...base,
        stranded: [{ ...STRANDED[0]!, bookingId: "b-other" }],
      }),
    ).not.toBe(linkedMoveStateKey(base));
  });

  it("is NOT the decline key, because the two answers bind different things", () => {
    // Declining is a statement about the hazard and carries no price, so it is
    // bound by the stranded set alone — the same key the officer's override uses.
    // Accepting adds the moves and the money. A single key would either let a
    // decline be answered with a price nobody quoted, or force a re-prompt on a
    // decline every time a rate moved.
    expect(linkedMoveStateKey(base)).not.toBe(
      strandedCoverageStateKey(STRANDED, "b-source"),
    );
    expect(linkedMoveStateKey(base)).toMatch(/^v1:[0-9a-f]{64}$/);
    expect(strandedCoverageStateKey(STRANDED, "b-source")).toMatch(
      /^v1:[0-9a-f]{64}$/,
    );
  });

  it("refuses a loose answer body", () => {
    const complete = {
      choice: "MOVE_BOTH" as const,
      acknowledged: true as const,
      stateKey: `v1:${"a".repeat(64)}`,
    };
    expect(hostingCoverageLinkedMoveSchema.safeParse(complete).success).toBe(true);
    for (const bad of [
      { ...complete, acknowledged: false },
      { ...complete, choice: "MOVE_SOME" },
      { ...complete, stateKey: "v1:short" },
      { ...complete, stateKey: `v2:${"a".repeat(64)}` },
      { ...complete, extra: true },
      { choice: "MOVE_BOTH", acknowledged: true },
    ]) {
      expect(
        hostingCoverageLinkedMoveSchema.safeParse(bad).success,
        JSON.stringify(bad),
      ).toBe(false);
    }
  });
});

describe("what the member is told (#3232)", () => {
  it("states the real dates and the combined figure, and names both fees", () => {
    const message = formatLinkedMoveOfferMessage(quote(), CLUB_FORMAT_TEST);
    expect(message).toContain("BK-MAIN");
    expect(message).toContain("Ruapehu Lodge");
    // The dates outright, because a member can check those against a calendar and
    // cannot check a shifting rule.
    expect(message).toContain("2026-08-20");
    expect(message).toContain("2026-08-22");
    expect(message).toContain("$65.00");
    expect(
      message,
      "a member who moves two bookings and sees one total will assume one fee",
    ).toMatch(/A change fee applies to both bookings/);
    // AND NOT "that total includes", which was written when there was one figure
    // and is false of a refund the fee made SMALLER (#3232 fix round).
    expect(message).not.toMatch(/total includes the change fee/);
    expect(message).toContain("$50.00");
  });

  it("says so when the club has waived the second change fee", () => {
    // D2 made this a club setting, so the sentence has to say which answer the
    // club gave. Describing a waived fee as charged, or the reverse, is worse than
    // saying nothing.
    const message = formatLinkedMoveOfferMessage(
      quote({ bothChangeFeesCharged: false, combinedChangeFeeCents: 2500 }),
      CLUB_FORMAT_TEST,
    );
    expect(message).toMatch(/waived by the club/);
    expect(message).not.toMatch(/A change fee applies to both bookings/);
    // And it names the one fee that IS carried, so "one change fee only" is a
    // figure rather than a claim.
    expect(message).toContain("one change fee only ($25.00)");
  });

  it("offers the warn-and-continue path when there are not beds for both", () => {
    // The owner's "cannot" arm, and it is explicitly NOT a failure: the member can
    // still move their own booking.
    const message = formatLinkedMoveOfferMessage(
      quote({ feasibility: "NO_CAPACITY" }),
      CLUB_FORMAT_TEST,
    );
    expect(message).toMatch(/not enough beds free/);
    expect(message).toMatch(/You can still move\s+this booking/);
    expect(message).toMatch(/Booking Officer will be told/);
    // And it must not quote a price for a move it is not offering.
    expect(message).not.toContain("$65.00");
  });

  it("asks for the refund-or-credit choice once, covering both bookings", () => {
    const message = formatLinkedMoveOfferMessage(
      quote({
        combinedAmountDueCents: 0,
        combinedRefundCents: 4000,
        settlementMethodRequired: true,
      }),
      CLUB_FORMAT_TEST,
    );
    expect(message).toContain("$40.00");
    expect(message).toMatch(/the one choice covers both bookings/);
  });

  it("counts the bookings throughout, because the cap is 25 and not 1", () => {
    // Found by a mutation probe that did NOT discriminate: nothing asserted the
    // SERVER's sentence for more than one dependent, so a member with one adult
    // and two parties of guests read "2 other bookings ... is relying on this
    // booking ... would leave it without", and was invited to "Move both
    // bookings" over a list of three.
    const first = quote().linked[0]!;
    const message = formatLinkedMoveOfferMessage(
      quote({
        linked: [
          first,
          { ...first, bookingId: "b-second", reference: "BK-SECND" },
        ],
        combinedRefundCents: 0,
        combinedAmountDueCents: 6500,
      }),
      CLUB_FORMAT_TEST,
    );
    expect(message).toMatch(
      /2 other bookings on your account are relying on this booking/,
    );
    expect(message).toMatch(/would leave them\s+without/);
    expect(message).toMatch(/Move all 3 bookings together\?/);
    expect(message).toMatch(/payable across all 3 bookings/);
    expect(message).toMatch(/the other 2 will be\s+left without adult supervision/);
    expect(message).not.toMatch(/both bookings/);

    // And the "cannot" arm, which is the one that has to be plainest of all.
    const noBeds = formatLinkedMoveOfferMessage(
      quote({
        linked: [
          first,
          { ...first, bookingId: "b-second", reference: "BK-SECND" },
        ],
        feasibility: "NO_CAPACITY",
      }),
      CLUB_FORMAT_TEST,
    );
    expect(noBeds).toMatch(/beds free on the new nights to move all 3 bookings/);
    expect(noBeds).toMatch(/the other 2 will be left\s+without adult supervision/);
  });

  it("never names a person, only the member's own bookings", () => {
    // §11 unchanged: not the qualifying adult, not a guest. The owner is told which
    // of their bookings, which lodge, which nights and how much.
    const message = formatLinkedMoveOfferMessage(quote(), CLUB_FORMAT_TEST);
    for (const phrase of ["adult member is", "hosted by", "guest of"]) {
      expect(message, phrase).not.toContain(phrase);
    }
    // What it DOES say is the booking, the lodge, the nights and the money.
    expect(message).toContain("BK-MAIN");
  });
});

describe("the offer's 409 body (#3232)", () => {
  it("carries the machine-readable flag, both keys and the whole quote", () => {
    const error = new SameOwnerCoverageLinkedMoveRequiredError(quote(), {
      acceptStateKey: `v1:${"a".repeat(64)}`,
      declineStateKey: `v1:${"b".repeat(64)}`,
    }, CLUB_FORMAT_TEST);
    expect(error.status).toBe(409);
    expect(error.code).toBe(HOSTING_COVERAGE_LINKED_MOVE_CODE);
    const body = buildSameOwnerCoverageLinkedMoveBody(error);
    expect(body.requiresLinkedMoveChoice).toBe(true);
    expect(body.linkedMoveAvailable).toBe(true);
    expect(body.acceptStateKey).toBe(`v1:${"a".repeat(64)}`);
    expect(body.declineStateKey).toBe(`v1:${"b".repeat(64)}`);
    expect(body.combinedAmountDueCents).toBe(6500);
    expect(body.combinedChangeFeeCents).toBe(5000);
    expect(body.bothChangeFeesCharged).toBe(true);
    expect(body.linkedBookings.map((row) => row.bookingId)).toEqual(["b-main"]);
  });

  it("marks the offer unavailable when there are not beds for both", () => {
    const error = new SameOwnerCoverageLinkedMoveRequiredError(
      quote({ feasibility: "NO_CAPACITY" }),
      { acceptStateKey: `v1:${"a".repeat(64)}`, declineStateKey: `v1:${"b".repeat(64)}` },
      CLUB_FORMAT_TEST,
    );
    const body = buildSameOwnerCoverageLinkedMoveBody(error);
    expect(body.linkedMoveAvailable).toBe(false);
    expect(body.feasibility).toBe("NO_CAPACITY");
  });

  it("keeps every amount in integer cents", () => {
    const body = buildSameOwnerCoverageLinkedMoveBody(
      new SameOwnerCoverageLinkedMoveRequiredError(quote(), {
        acceptStateKey: `v1:${"a".repeat(64)}`,
        declineStateKey: `v1:${"b".repeat(64)}`,
      }, CLUB_FORMAT_TEST),
    );
    for (const amount of [
      body.combinedPriceDiffCents,
      body.combinedChangeFeeCents,
      body.combinedAmountDueCents,
      body.combinedRefundCents,
      body.primary.priceDiffCents,
      body.primary.changeFeeCents,
      ...body.linkedBookings.flatMap((row) => [
        row.priceDiffCents,
        row.changeFeeCents,
      ]),
    ]) {
      expect(Number.isInteger(amount), String(amount)).toBe(true);
    }
    // And the combined fields really are the sums of their parts, so a total
    // nobody can check cannot appear.
    expect(body.combinedChangeFeeCents).toBe(
      body.primary.changeFeeCents +
        body.linkedBookings.reduce((total, row) => total + row.changeFeeCents, 0),
    );
    expect(body.combinedPriceDiffCents).toBe(
      body.primary.priceDiffCents +
        body.linkedBookings.reduce((total, row) => total + row.priceDiffCents, 0),
    );
  });

  it("records why a declined offer's incident exists, and stands alone", () => {
    // So an officer reading their queue sees that a member was asked and answered,
    // rather than inferring it from a cause code that also means "a qualification
    // changed".
    expect(LINKED_MOVE_DECLINED_INCIDENT_REASON).toMatch(/was asked whether to move/);
    expect(LINKED_MOVE_DECLINED_INCIDENT_REASON).toMatch(/chose to move only/);
    // IT STILL STANDS ALONE NOW THE CAUSE NAMES THE DECISION (#3241). The label
    // says a member declined; only this sentence says which booking they were
    // editing when they were asked, and it is read on its own in the booking's
    // history. So it carries no issue reference — no other stored human-read
    // string in this repository does — and no name out of this codebase that an
    // officer has never met.
    expect(LINKED_MOVE_DECLINED_INCIDENT_REASON).not.toMatch(/#\d/);
    expect(LINKED_MOVE_DECLINED_INCIDENT_REASON).not.toMatch(/linked move/i);
  });
});
