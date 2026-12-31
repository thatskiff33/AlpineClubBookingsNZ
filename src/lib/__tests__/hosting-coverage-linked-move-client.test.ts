// #3232 — the browser's reader for the linked-move offer.
//
// FAIL-CLOSED IS THE WHOLE CONTRACT, and it is not defensiveness for its own
// sake. A half-read offer puts a price in front of a member that the server never
// quoted, or renders a "Move both" button whose state key is missing — which the
// server rejects as stale, so the member clicks a button that cannot work and is
// given no reason. Anything short of the complete body must therefore read as no
// offer at all, which falls back to the plain refusal sentence the panel already
// renders.
import { describe, expect, it } from "vitest";

import { linkedMoveStateKey } from "@/lib/adult-member-hosting-linked-move";
import { strandedCoverageStateKey } from "@/lib/adult-member-hosting-same-owner";
import {
  formatLinkedMoveMoneySentence,
  hostingCoverageLinkedMoveAnswer,
  hostingCoverageLinkedMoveAnswerFields,
  readHostingCoverageLinkedMovePrompt,
  readLinkedMoveRefusal,
  type LinkedMoveMoneyFacts,
} from "@/lib/hosting-coverage-linked-move-client";
import {
  HOSTING_COVERAGE_STATE_KEY_PATTERN,
  HOSTING_COVERAGE_STATE_KEY_VERSION,
  hostingCoverageStateKeyOf,
} from "@/lib/hosting-coverage-override-client";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const KEY_A = `v1:${"a".repeat(64)}`;
const KEY_B = `v1:${"b".repeat(64)}`;

function body(overrides: Record<string, unknown> = {}) {
  return {
    error: "Booking BK-MAIN is relying on this booking for adult supervision.",
    code: "SAME_OWNER_COVERAGE_LINKED_MOVE_REQUIRED",
    details: "…",
    requiresLinkedMoveChoice: true,
    acceptStateKey: KEY_A,
    declineStateKey: KEY_B,
    linkedMoveAvailable: true,
    feasibility: "AVAILABLE",
    primary: {
      bookingId: "b-source",
      reference: "BK-SOURCE",
      proposedCheckIn: "2026-08-20",
      proposedCheckOut: "2026-08-22",
      priceDiffCents: 1000,
      changeFeeCents: 2500,
    },
    linkedBookings: [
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
    combinedPolicyRetainedCents: 0,
    settlementMethodRequired: false,
    settlementMethodChosen: false,
    bothChangeFeesCharged: true,
    ...overrides,
  };
}

describe("reading the linked-move offer (#3232)", () => {
  it("reads the complete body", () => {
    // #3949 review round 7: the organiser's refunds and the unavailable arm's reason travel too.
    expect(readHostingCoverageLinkedMovePrompt(body({ combinedOrganiserRefundCents: 400, combinedOrganiserBankTransferRefundCents: 400, linkedMoveAvailable: false, feasibility: "GROUP_CANCEL_IN_PROGRESS" }))).toMatchObject({
      combinedOrganiserRefundCents: 400, combinedOrganiserBankTransferRefundCents: 400, unavailableBecauseGroupCancelInProgress: true,
    });
    expect(readHostingCoverageLinkedMovePrompt(body({ combinedOrganiserRefundCents: 1.5 }))).toBeNull();
    const prompt = readHostingCoverageLinkedMovePrompt(body());
    expect(prompt).not.toBeNull();
    expect(prompt?.acceptStateKey).toBe(KEY_A);
    expect(prompt?.declineStateKey).toBe(KEY_B);
    expect(prompt?.linkedMoveAvailable).toBe(true);
    expect(prompt?.combinedAmountDueCents).toBe(6500);
    expect(prompt?.linkedBookings[0]?.proposedCheckIn).toBe("2026-08-20");
  });

  it("#5303: reads where the one choice's refund goes, the card when an older server omits it", () => {
    expect(readHostingCoverageLinkedMovePrompt(body({ refundRoute: "BANK_TRANSFER" }))?.refundRoute).toBe("BANK_TRANSFER");
    expect(readHostingCoverageLinkedMovePrompt(body({ refundRoute: "CARD_AND_BANK_TRANSFER" }))?.refundRoute).toBe("CARD_AND_BANK_TRANSFER");
    expect(readHostingCoverageLinkedMovePrompt(body())?.refundRoute).toBe("CARD");
    // A value the panel cannot word is not an offer it can render honestly.
    expect(readHostingCoverageLinkedMovePrompt(body({ refundRoute: "CHEQUE" }))).toBeNull();
  });

  it("reads the not-enough-beds form, which is an offer with one arm", () => {
    // The owner's "cannot" arm still has to render: the member is told plainly and
    // offered the warn-and-continue path. Refusing to read it would show them the
    // bare refusal instead, which names an officer rather than the choice they
    // actually have.
    const prompt = readHostingCoverageLinkedMovePrompt(
      body({ linkedMoveAvailable: false, feasibility: "NO_CAPACITY" }),
    );
    expect(prompt?.linkedMoveAvailable).toBe(false);
  });

  it("reads no offer from the officer's override body", () => {
    // The two 409s live side by side in the same `handleSave`, so each reader must
    // match only its own code. A reader that accepted the other's body would put
    // an override prompt's data behind a Move-both button.
    expect(
      readHostingCoverageLinkedMovePrompt({
        ...body(),
        code: "SAME_OWNER_COVERAGE_OVERRIDE_REQUIRED",
      }),
    ).toBeNull();
  });

  it("fails closed on every incomplete or malformed shape", () => {
    for (const [label, patch] of [
      ["no flag", { requiresLinkedMoveChoice: false }],
      ["no message", { error: "   " }],
      ["accept key missing", { acceptStateKey: undefined }],
      ["accept key wrong shape", { acceptStateKey: "v1:short" }],
      ["accept key wrong version", { acceptStateKey: `v2:${"a".repeat(64)}` }],
      ["decline key missing", { declineStateKey: undefined }],
      ["availability not a boolean", { linkedMoveAvailable: "yes" }],
      ["no linked bookings", { linkedBookings: [] }],
      ["linked bookings not an array", { linkedBookings: {} }],
      // The money, which is the half a member acts on.
      ["fractional cents", { combinedAmountDueCents: 65.5 }],
      ["money as a string", { combinedAmountDueCents: "6500" }],
      ["change fee missing", { combinedChangeFeeCents: undefined }],
      ["refund missing", { combinedRefundCents: undefined }],
      ["settlement flag missing", { settlementMethodRequired: undefined }],
      ["fee flag missing", { bothChangeFeesCharged: undefined }],
    ] as const) {
      expect(
        readHostingCoverageLinkedMovePrompt(body(patch as never)),
        label,
      ).toBeNull();
    }
  });

  it("fails closed on a malformed booking row", () => {
    for (const [label, patch] of [
      ["no reference", { reference: "  " }],
      ["no lodge name", { lodgeName: "" }],
      ["no uncovered nights", { uncoveredNights: [] }],
      ["a night that is not a lodge night", { uncoveredNights: ["3 Aug"] }],
      ["a night that is not a real calendar day", { uncoveredNights: ["2026-02-30"] }],
      ["current arrival missing", { currentCheckIn: undefined }],
      ["proposed departure malformed", { proposedCheckOut: "20/08/2026" }],
      ["fractional price difference", { priceDiffCents: 12.5 }],
      ["change fee as a string", { changeFeeCents: "2500" }],
    ] as const) {
      expect(
        readHostingCoverageLinkedMovePrompt(
          body({
            linkedBookings: [{ ...body().linkedBookings[0], ...(patch as object) }],
          }),
        ),
        label,
      ).toBeNull();
    }
  });

  it("reads nothing from a non-object", () => {
    for (const value of [null, undefined, "no", 1, [], true]) {
      expect(readHostingCoverageLinkedMovePrompt(value)).toBeNull();
    }
  });
});

/**
 * THE MONEY SENTENCE, which is the only description of this change the member is
 * ever given, and which four separate claims in it had outgrown (#3232 fix round).
 *
 * It began as a paragraph about ONE booking and one figure. Once both directions
 * could be live at once, and once a dependent could attract no fee at all, several
 * of its clauses became true only of the case they were written for.
 */
describe("what the offer says about the money (#3232)", () => {
  function money(overrides: Partial<LinkedMoveMoneyFacts> = {}): LinkedMoveMoneyFacts {
    return {
      combinedAmountDueCents: 0,
      combinedRefundCents: 0,
      combinedFreedCreditCents: 0,
      combinedChangeFeeCents: 0,
      combinedPolicyRetainedCents: 0,
      combinedOrganiserRefundCents: 0,
      combinedOrganiserBankTransferRefundCents: 0,
      settlementMethodRequired: false,
      refundRoute: "CARD",
      settlementMethodChosen: false,
      bothChangeFeesCharged: true,
      linkedCount: 1,
      ...overrides,
    };
  }

  it("#3949 review round 7: says what goes back to a group organiser, by the way they paid, and never as the member's", () => {
    const bank = formatLinkedMoveMoneySentence(money({ combinedRefundCents: 900, combinedOrganiserRefundCents: 400, combinedOrganiserBankTransferRefundCents: 400 }), CLUB_FORMAT_TEST);
    expect(bank).toContain("$9.00 would come back to you");
    expect(bank).toContain("A group organiser paid for a booking in this move, so $4.00 by bank transfer goes back to the group organiser rather than to you.");
    const card = formatLinkedMoveMoneySentence(money({ combinedOrganiserRefundCents: 400 }), CLUB_FORMAT_TEST);
    expect(card).toContain("so $4.00 to their card goes back to the group organiser");
    const both = formatLinkedMoveMoneySentence(money({ combinedOrganiserRefundCents: 700, combinedOrganiserBankTransferRefundCents: 400 }), CLUB_FORMAT_TEST);
    expect(both).toContain("so $4.00 by bank transfer and $3.00 to their card goes back to the group organiser");
    expect(formatLinkedMoveMoneySentence(money(), CLUB_FORMAT_TEST)).not.toContain("organiser");
  });

  it("#3949 review round 7: the one card-or-credit choice covers only the bookings the member paid for", () => {
    const withOrganiser = formatLinkedMoveMoneySentence(
      money({ combinedRefundCents: 900, combinedOrganiserRefundCents: 400, settlementMethodRequired: true }),
      CLUB_FORMAT_TEST,
    );
    expect(withOrganiser).toContain("the one choice covers every booking you paid for.");
    expect(withOrganiser).not.toContain("the one choice covers both bookings");
    const own = formatLinkedMoveMoneySentence(money({ combinedRefundCents: 900, settlementMethodRequired: true }), CLUB_FORMAT_TEST);
    expect(own).toContain("the one choice covers both bookings.");
  });

  it("says nothing about a change fee when there is no change fee", () => {
    // A move outside every fee band, an unchanged check-in, a DRAFT. The charged
    // branch printed "($0.00 in all)" and the waived branch claimed the total
    // "carries one change fee only" over a total that carried none.
    const charged = formatLinkedMoveMoneySentence(
      money({ combinedAmountDueCents: 5_000 }),
      CLUB_FORMAT_TEST,
    );
    expect(charged).toContain("No change fee applies to this move.");
    expect(charged).not.toContain("$0.00");

    const waived = formatLinkedMoveMoneySentence(
      money({ combinedAmountDueCents: 5_000, bothChangeFeesCharged: false }),
      CLUB_FORMAT_TEST,
    );
    expect(waived).toContain("No change fee applies to this move.");
    expect(waived).not.toMatch(/one change fee only/);
  });

  it("does not say a total 'includes' a fee that made it smaller", () => {
    // Both directions live: $170 payable carries its $50, and $250 coming back is
    // a $300 reduction NET OF the other $50 — so the fee made the refund smaller,
    // which is the opposite of what "includes" says.
    const sentence = formatLinkedMoveMoneySentence(
      money({
        combinedAmountDueCents: 17_000,
        combinedRefundCents: 25_000,
        combinedChangeFeeCents: 10_000,
      }),
      CLUB_FORMAT_TEST,
    );
    expect(sentence).not.toMatch(/total includes the change fee/);
    expect(sentence).toContain(
      "A change fee applies to both bookings — $100.00 in all — and the figures above already take it into account.",
    );
  });

  it("stays count-driven when the money goes both ways", () => {
    // "so you would pay the one and be refunded the other" is a sentence about
    // exactly two bookings. With one paying and two refunding it is simply wrong,
    // and it was the one clause in this paragraph that counted nothing.
    const sentence = formatLinkedMoveMoneySentence(
      money({
        combinedAmountDueCents: 17_000,
        combinedRefundCents: 25_000,
        linkedCount: 2,
      }),
      CLUB_FORMAT_TEST,
    );
    expect(sentence).toContain("across all 3 bookings");
    expect(sentence).not.toMatch(/pay the one and be refunded the other/);
    expect(sentence).toContain("each booking settles on its own");
  });

  it("says where a combined payable is actually paid", () => {
    // The combined figure is not one payment: the linked move commits both
    // bookings and hands neither a card prompt, so each increase is collected on
    // its own booking page. Nothing said so.
    expect(
      formatLinkedMoveMoneySentence(money({ combinedAmountDueCents: 17_000 }), CLUB_FORMAT_TEST),
    ).toContain("each booking is paid on its own booking page");
  });

  it("names what the club's policy kept", () => {
    expect(
      formatLinkedMoveMoneySentence(
        money({ combinedRefundCents: 25_000, combinedPolicyRetainedCents: 25_000 }),
        CLUB_FORMAT_TEST,
      ),
    ).toContain(
      "The club's cancellation policy keeps $250.00 of the reduction, so what comes back is less than the drop in price.",
    );
  });

  it("promises a question only when one will really be asked", () => {
    const asks = formatLinkedMoveMoneySentence(
      money({ combinedRefundCents: 25_000, settlementMethodRequired: true }),
      CLUB_FORMAT_TEST,
    );
    expect(asks).toContain("You will be asked once whether that comes back");

    // The request already carried the answer, so nothing is going to ask. A
    // promise of a control that never appears is a member waiting for it.
    const alreadyChosen = formatLinkedMoveMoneySentence(
      money({
        combinedRefundCents: 25_000,
        settlementMethodRequired: true,
        settlementMethodChosen: true,
      }),
      CLUB_FORMAT_TEST,
    );
    expect(alreadyChosen).not.toMatch(/You will be asked once/);
  });

  it("the 18 Nov 2026 money review on #5149: names the freed applied credit inside the one total, and keeps it out of the card-or-credit choice", () => {
    // All of it freed credit: the total is still the one figure, the share is
    // named, and the card-or-credit sentence cannot describe it.
    const freedOnly = formatLinkedMoveMoneySentence(
      money({ combinedRefundCents: 900, combinedFreedCreditCents: 900, settlementMethodRequired: true }),
      CLUB_FORMAT_TEST,
    );
    expect(freedOnly).toContain("$9.00 would come back to you across both bookings, of which $9.00 is returned to your account credit.");
    expect(freedOnly).not.toContain("You will be asked once whether that comes back to your card");
    expect(freedOnly).toContain("Money does come back on this move");
    // Part settlement: the choice covers the settlement's share, and the freed share is named.
    const mixed = formatLinkedMoveMoneySentence(
      money({ combinedRefundCents: 900, combinedFreedCreditCents: 300, combinedAmountDueCents: 200, settlementMethodRequired: true }),
      CLUB_FORMAT_TEST,
    );
    expect(mixed).toContain("$9.00 would come back to you, of which $3.00 is returned to your account credit, across both bookings.");
    // #5149 N2: the choice is over the rest, after the freed share named above.
    expect(mixed).toContain("You will be asked once whether the rest comes back to your card");
    // No freed credit: the wording is as before.
    expect(formatLinkedMoveMoneySentence(money({ combinedRefundCents: 900 }), CLUB_FORMAT_TEST)).not.toContain("of which");
  });

  it("reads a freed-credit share off the offer, absent meaning none", () => {
    const withShare = readHostingCoverageLinkedMovePrompt(body({ combinedRefundCents: 900, combinedFreedCreditCents: 300 }));
    expect(withShare?.combinedFreedCreditCents).toBe(300);
    expect(readHostingCoverageLinkedMovePrompt(body())?.combinedFreedCreditCents).toBe(0);
    expect(readHostingCoverageLinkedMovePrompt(body({ combinedFreedCreditCents: 1.5 }))).toBeNull();
  });

  it("does not say 'nothing to come back' over a question about where it goes", () => {
    // The quote is priced as a card refund; the club's tier can return nothing
    // that way and real money as account credit. Saying only "there is nothing to
    // come back" over a Return-method control is what made the offer unanswerable.
    const sentence = formatLinkedMoveMoneySentence(
      money({ settlementMethodRequired: true }),
      CLUB_FORMAT_TEST,
    );
    expect(sentence).toContain("Money does come back on this move");
    expect(sentence).toContain("account credit instead");
  });
});

describe("which key travels with which answer (#3232, INV-HOST-050)", () => {
  it("sends the ACCEPT key when the member moves both", () => {
    const prompt = readHostingCoverageLinkedMovePrompt(body())!;
    expect(hostingCoverageLinkedMoveAnswer(prompt, "MOVE_BOTH")).toEqual({
      choice: "MOVE_BOTH",
      acknowledged: true,
      stateKey: KEY_A,
    });
  });

  it("sends the DECLINE key when the member moves only one", () => {
    // The two keys are derived differently on the server — the accept key covers
    // the money, the decline key only the stranded set — so sending the wrong one
    // does not match and the member is re-prompted for no visible reason.
    const prompt = readHostingCoverageLinkedMovePrompt(body())!;
    expect(hostingCoverageLinkedMoveAnswer(prompt, "LEAVE_UNCOVERED")).toEqual({
      choice: "LEAVE_UNCOVERED",
      acknowledged: true,
      stateKey: KEY_B,
    });
  });

  it("has no accept answer to give when there are not beds for both", () => {
    // Answering an offer the server did not make. Returning null means the save
    // carries no answer and the server re-prompts, rather than the member being
    // told their acceptance was stale.
    const prompt = readHostingCoverageLinkedMovePrompt(
      body({ linkedMoveAvailable: false, feasibility: "NO_CAPACITY" }),
    )!;
    expect(hostingCoverageLinkedMoveAnswer(prompt, "MOVE_BOTH")).toBeNull();
    // Declining is still answerable, which is the whole point of the arm.
    expect(
      hostingCoverageLinkedMoveAnswer(prompt, "LEAVE_UNCOVERED")?.stateKey,
    ).toBe(KEY_B);
  });
});

/**
 * #3232: ONE STATE-KEY FORMAT, ONE MINT, ONE PATTERN.
 *
 * The literal `v1:` was written at six sites — two minters, two request schemas
 * and two browser readers — and the code already anticipated the drift that
 * invites: the prefix exists so a future change to what a key must cover fails
 * CLOSED rather than colliding with an old value. With six copies, a bump in the
 * minters alone leaves the readers silently discarding every offer the server
 * makes, so a member clicks a "Move both" button that can never work.
 */
describe("the figures an acceptance echoes (#5238, INV-MOD-062)", () => {
  const PRIMARY = { newFinalPriceCents: 11_000, priceDiffCents: 1000, changeFeeCents: 2500, netChargeCents: 3500, unpaidAskOffsetCents: 0, refundOfferCents: 0, creditOfferCents: 0, appliedCreditGiveBackCents: 0, quotedRefundRoute: "NONE" as const };
  const LINKED = { newFinalPriceCents: 10_500, priceDiffCents: 500, changeFeeCents: 2500, netChargeCents: 3000, unpaidAskOffsetCents: 0, refundOfferCents: 0, creditOfferCents: 0, appliedCreditGiveBackCents: 0, quotedRefundRoute: "NONE" as const };
  function withFigures(primary: unknown = PRIMARY, linked: unknown = LINKED) {
    const offer = body();
    return {
      ...offer,
      primary: { ...offer.primary, quotedFigures: primary },
      linkedBookings: offer.linkedBookings.map((row) => ({ ...row, quotedFigures: linked })),
    };
  }

  it("accepting sends the answer with every booking's figures, keyed by booking", () => {
    const prompt = readHostingCoverageLinkedMovePrompt(withFigures())!;
    expect(hostingCoverageLinkedMoveAnswerFields(prompt, "MOVE_BOTH")).toEqual({
      hostingCoverageLinkedMove: { choice: "MOVE_BOTH", acknowledged: true, stateKey: KEY_A },
      quotedFigures: PRIMARY,
      linkedQuotedFigures: [{ bookingId: "b-main", figures: LINKED }],
    });
  });

  it("declining sends the answer alone, leaving the preview's own figures in place", () => {
    const prompt = readHostingCoverageLinkedMovePrompt(withFigures())!;
    expect(hostingCoverageLinkedMoveAnswerFields(prompt, "LEAVE_UNCOVERED")).toEqual({
      hostingCoverageLinkedMove: { choice: "LEAVE_UNCOVERED", acknowledged: true, stateKey: KEY_B },
    });
  });

  it("sends nothing on an arm with no answer to give", () => {
    const prompt = readHostingCoverageLinkedMovePrompt({ ...withFigures(), linkedMoveAvailable: false })!;
    expect(hostingCoverageLinkedMoveAnswerFields(prompt, "MOVE_BOTH")).toEqual({});
  });

  it("still reads an older server's offer, which carries none, and then echoes none", () => {
    const prompt = readHostingCoverageLinkedMovePrompt(body());
    expect(prompt).not.toBeNull();
    expect(hostingCoverageLinkedMoveAnswerFields(prompt!, "MOVE_BOTH")).not.toHaveProperty("linkedQuotedFigures");
  });

  it("echoes none when any one booking's figures are missing", () => {
    const offer = body();
    const prompt = readHostingCoverageLinkedMovePrompt({ ...offer, primary: { ...offer.primary, quotedFigures: PRIMARY } })!;
    expect(hostingCoverageLinkedMoveAnswerFields(prompt, "MOVE_BOTH")).not.toHaveProperty("linkedQuotedFigures");
  });

  it("fails closed on figures that are not integer cents", () => {
    expect(readHostingCoverageLinkedMovePrompt(withFigures({ ...PRIMARY, changeFeeCents: 0.5 }))).toBeNull();
    expect(readHostingCoverageLinkedMovePrompt(withFigures(PRIMARY, { ...LINKED, netChargeCents: "3000" }))).toBeNull();
  });
});

describe("the offer a refused save carries (#3232, #5238)", () => {
  it("reads the first offer and asks for a choice", () => {
    expect(readLinkedMoveRefusal(body())).toMatchObject({
      priceChanged: false,
      message: "Choose whether to move both bookings or only this one, then save again.",
      prompt: { acceptStateKey: KEY_A },
    });
  });

  it("reads the fresh offer inside a price-changed refusal and says nothing was saved", () => {
    const refusal = readLinkedMoveRefusal({
      code: "EDIT_PRICE_CHANGED",
      error: "The price changed since you previewed it. Review and save again.",
      figures: { newFinalPriceCents: 1, priceDiffCents: 0, changeFeeCents: 0, netChargeCents: 0, unpaidAskOffsetCents: 0, refundOfferCents: 0, creditOfferCents: 0, appliedCreditGiveBackCents: 0, quotedRefundRoute: "NONE" as const },
      linkedMove: body({ acceptStateKey: `v1:${"c".repeat(64)}` }),
    });
    expect(refusal?.priceChanged).toBe(true);
    expect(refusal?.prompt.acceptStateKey).toBe(`v1:${"c".repeat(64)}`);
    expect(refusal?.message).toMatch(/so nothing was saved/);
  });

  it("reads nothing from a plain price change or any other refusal", () => {
    expect(readLinkedMoveRefusal({ code: "EDIT_PRICE_CHANGED", figures: {} })).toBeNull();
    expect(readLinkedMoveRefusal({ code: "EDIT_FIGURES_REQUIRED", error: "Reload" })).toBeNull();
    expect(readLinkedMoveRefusal(null)).toBeNull();
  });
});

describe("the hosting-coverage state-key format (#3232, INV-SSOT-001)", () => {
  const digest = "a".repeat(64);

  it("mints what its own pattern matches", () => {
    expect(hostingCoverageStateKeyOf(digest)).toBe(
      `${HOSTING_COVERAGE_STATE_KEY_VERSION}:${digest}`,
    );
    expect(hostingCoverageStateKeyOf(digest)).toMatch(
      HOSTING_COVERAGE_STATE_KEY_PATTERN,
    );
    expect(`v0:${digest}`).not.toMatch(HOSTING_COVERAGE_STATE_KEY_PATTERN);
    expect(`${HOSTING_COVERAGE_STATE_KEY_VERSION}:nothex`).not.toMatch(
      HOSTING_COVERAGE_STATE_KEY_PATTERN,
    );
  });

  it("is what BOTH real minters produce, so a bump reaches every reader", () => {
    const stranded = [
      {
        bookingId: "b-main",
        reference: "BK-MAIN",
        lodgeName: "Ruapehu Lodge",
        nights: ["2026-08-10"],
        checkIn: "2026-08-10",
        checkOut: "2026-08-12",
      },
    ];
    const accept = linkedMoveStateKey({
      stranded,
      sourceBookingId: "b-source",
      proposals: [
        { bookingId: "b-main", checkIn: "2026-08-20", checkOut: "2026-08-22" },
      ],
      reviews: [],
      combinedAmountDueCents: 100,
      combinedRefundCents: 0,
      combinedChangeFeeCents: 50,
      combinedPriceDiffCents: 50,
      combinedOrganiserRefundCents: 0,
      combinedOrganiserBankTransferRefundCents: 0,
    });
    const decline = strandedCoverageStateKey(stranded, "b-source");
    for (const key of [accept, decline]) {
      expect(key).toMatch(HOSTING_COVERAGE_STATE_KEY_PATTERN);
      expect(key.startsWith(`${HOSTING_COVERAGE_STATE_KEY_VERSION}:`)).toBe(true);
    }
    // And a body carrying them still reads, which is the end-to-end statement:
    // the minters and this module's reader agree on the format by construction.
    expect(
      readHostingCoverageLinkedMovePrompt(
        body({ acceptStateKey: accept, declineStateKey: decline }),
      ),
    ).not.toBeNull();
  });
});
