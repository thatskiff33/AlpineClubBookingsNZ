// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { render, screen, fireEvent, waitFor } from "@/lib/__tests__/support/club-time-render";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { EditBookingPanel } from "@/components/edit-booking-panel";

/**
 * #3232's offer, wired into the panel the member actually saves from.
 *
 * TWO PROPERTIES THAT ONLY EXIST HERE, and both of them are about money the
 * member has not agreed to.
 *
 *  - NO DEFAULT ANSWER, ENFORCED AT SAVE. The prompt preselects nothing, but a
 *    prompt that preselects nothing and a Save button that submits anyway is the
 *    same defect with an extra step: the server would receive no answer, re-prompt,
 *    and the member would be back where they started with no idea why. The panel
 *    refuses the save and says which decision is missing.
 *  - THE OFFER IS RETIRED THE MOMENT THE EDIT CHANGES. The offer carries a PRICE
 *    bound to a specific pair of moves. A member who changes their dates after
 *    reading it must not be looking at a total that has quietly stopped applying,
 *    and must not be able to submit the old answer — its state key would be
 *    refused by the server anyway, but being re-asked is the honest outcome rather
 *    than a rejection they cannot interpret.
 */
const routerRefresh = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: routerRefresh, push: vi.fn() }),
}));

const BOOKING_ID = "bk-3232";
const ACCEPT_KEY = `v1:${"a".repeat(64)}`;
const DECLINE_KEY = `v1:${"b".repeat(64)}`;

function jsonResponse(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** The complete typed 409. The browser reader fails closed on anything less. */
function linkedMoveOffer(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    error:
      "booking BK-DEPEN at Alpine Lodge (2026-08-10 to 2026-08-12) is relying " +
      "on this booking for adult supervision, so moving this one on its own " +
      "would leave it without. Move both together?",
    code: "SAME_OWNER_COVERAGE_LINKED_MOVE_REQUIRED",
    requiresLinkedMoveChoice: true,
    acceptStateKey: ACCEPT_KEY,
    declineStateKey: DECLINE_KEY,
    linkedMoveAvailable: true,
    feasibility: "AVAILABLE",
    primary: {
      bookingId: BOOKING_ID,
      reference: "BK-3232",
      proposedCheckIn: "2026-09-05",
      proposedCheckOut: "2026-09-06",
      priceDiffCents: 0,
      changeFeeCents: 1_000,
    },
    linkedBookings: [
      {
        bookingId: "bk-dependent-01",
        reference: "BK-DEPEN",
        lodgeName: "Alpine Lodge",
        uncoveredNights: ["2026-08-10", "2026-08-11"],
        currentCheckIn: "2026-08-10",
        currentCheckOut: "2026-08-12",
        proposedCheckIn: "2026-08-20",
        proposedCheckOut: "2026-08-22",
        priceDiffCents: -1_200,
        changeFeeCents: 1_000,
      },
    ],
    combinedPriceDiffCents: -1_200,
    combinedChangeFeeCents: 2_000,
    combinedAmountDueCents: 800,
    combinedRefundCents: 0,
    combinedPolicyRetainedCents: 0,
    settlementMethodRequired: false,
    settlementMethodChosen: false,
    bothChangeFeesCharged: true,
    ...overrides,
  };
}

let modifyResponse: () => Response;
/** Overrides on the `/modify-quote` body; the default quote is an increase with no choice. */
let quoteOverrides: Record<string, unknown>;
/** Every body this panel PUT to `/modify`, in order. */
let modifyBodies: Array<Record<string, unknown>>;

function installFetch() {
  modifyBodies = [];
  quoteOverrides = {};
  modifyResponse = () => jsonResponse(linkedMoveOffer(), 409);
  global.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/api/members/family")) {
      return jsonResponse({ familyMembers: [], partnerSharingCandidates: [] });
    }
    if (url.includes("/api/age-tier-settings")) {
      return jsonResponse({ settings: [] });
    }
    if (url.includes("/modify-quote")) {
      return jsonResponse({
        newTotalPriceCents: 5_000,
        newDiscountCents: 0,
        newPromoAdjustmentCents: 0,
        newFinalPriceCents: 5_000,
        priceDiffCents: 0,
        changeFeeCents: 1_000,
        netChargeCents: 1_000,
        settlementOptions: null,
        capacityAvailable: true,
        minimumStayValid: true,
        minimumStayViolations: [],
        exceptionReview: null,
        promoStillValid: true,
        promoCoverage: null,
        promoValidation: null,
        itemizedChanges: [],
        ...quoteOverrides,
      });
    }
    if (url.endsWith(`/api/bookings/${BOOKING_ID}/modify`)) {
      modifyBodies.push(
        JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      );
      return modifyResponse();
    }
    return jsonResponse({});
  }) as unknown as typeof fetch;
}

function makeBooking() {
  return {
    id: BOOKING_ID,
    checkIn: "2026-09-04",
    checkOut: "2026-09-06",
    guests: [
      {
        id: "g1",
        firstName: "Ann",
        lastName: "Hughes",
        ageTier: "ADULT",
        isMember: true,
        memberId: "member-ann",
        stayStart: null,
        stayEnd: null,
        nights: null,
        priceCents: 5_000,
      },
    ],
    viewerRole: "MEMBER",
    finalPriceCents: 10_000,
    totalPriceCents: 10_000,
    discountCents: 0,
    promoAdjustmentCents: 0,
    promo: null,
    canEditNonMemberGuestNames: true,
    canFixNonMemberGuestNameTypos: true,
    editPolicy: {
      mode: "future" as const,
      today: "2026-08-01",
      editableFrom: null,
      checkInEditable: true,
      adminOverrideAvailable: false,
    },
    requiresAdminReview: false,
    adminReviewStatus: null,
  };
}

/** Move the arrival and wait for Save to become live. */
async function moveArrivalTo(value: string) {
  fireEvent.change(screen.getByLabelText(/Check-in/i), {
    target: { value },
  });
  const saveButton = screen.getByRole("button", { name: "Save Changes" });
  await waitFor(() => expect(saveButton).not.toBeDisabled(), { timeout: 2500 });
  return saveButton;
}

/** Save once, and land on the offer. */
async function saveIntoTheOffer() {
  const saveButton = await moveArrivalTo("2026-09-05");
  fireEvent.click(saveButton);
  await screen.findByText(
    /Another of your bookings needs an adult on the nights below/,
  );
  return saveButton;
}

beforeEach(() => {
  installFetch();
  routerRefresh.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("EditBookingPanel — the linked-move offer (#3232)", () => {
  it("shows the offer with no arm chosen for the member", async () => {
    render(<EditBookingPanel booking={makeBooking()} onDone={vi.fn()} />);

    await saveIntoTheOffer();

    const radios = screen.getAllByRole("radio");
    expect(radios).toHaveLength(2);
    for (const radio of radios) expect(radio).not.toBeChecked();
    expect(
      screen.getByText(
        /Choose whether to move both bookings or only this one, then save again/,
      ),
    ).toBeVisible();
    // The edit was not applied, so the panel stays open on the member's change.
    expect(routerRefresh).not.toHaveBeenCalled();
  });

  it("DISABLES Save until an arm is chosen, and sends nothing", async () => {
    // #3232 fix round: Save is genuinely disabled, which is what the offer
    // component's docblock had always claimed and what its officer-override
    // sibling already did. The mechanism it replaces was the panel's BOTTOM error
    // slot — below Save, while the radios sit above it, with no `role="alert"`,
    // no focus move and no scroll, so a member using a screen reader pressed Save
    // and nothing was announced.
    render(<EditBookingPanel booking={makeBooking()} onDone={vi.fn()} />);

    const saveButton = await saveIntoTheOffer();
    expect(modifyBodies).toHaveLength(1);
    expect(saveButton).toBeDisabled();

    fireEvent.click(saveButton);

    // Not "no request was sent" by absence — every PUT body is recorded, and the
    // recorded list is what proves the second click sent none.
    expect(modifyBodies).toHaveLength(1);

    // And choosing an arm is what releases it.
    fireEvent.click(screen.getByRole("radio", { name: /Move only this booking/ }));
    await waitFor(() => expect(saveButton).not.toBeDisabled());
  });

  it("announces the refusal that carried the offer", async () => {
    // The sentence telling the member to choose lands in the panel's bottom slot,
    // which is now a permanently-mounted assertive region rather than a bare div.
    render(<EditBookingPanel booking={makeBooking()} onDone={vi.fn()} />);
    await saveIntoTheOffer();

    const announced = screen
      .getAllByRole("alert")
      .map((node) => node.textContent ?? "")
      .join(" ");
    expect(announced).toMatch(
      /Choose whether to move both bookings or only this one, then save again/,
    );
  });

  it("sends the ACCEPT key when the member chooses to move both", async () => {
    render(<EditBookingPanel booking={makeBooking()} onDone={vi.fn()} />);

    const saveButton = await saveIntoTheOffer();
    modifyResponse = () => jsonResponse({ booking: { id: BOOKING_ID } });

    fireEvent.click(screen.getByRole("radio", { name: /Move both bookings/ }));
    fireEvent.click(saveButton);

    await waitFor(() => expect(modifyBodies).toHaveLength(2));
    expect(modifyBodies[1]?.hostingCoverageLinkedMove).toEqual({
      choice: "MOVE_BOTH",
      acknowledged: true,
      stateKey: ACCEPT_KEY,
    });
    // The dates the member asked for still travel with it.
    expect(modifyBodies[1]?.checkIn).toBe("2026-09-05");
  });

  it("sends the DECLINE key when the member chooses to move only this booking", async () => {
    // The two arms bind different things — a hazard, and a price — so the key
    // comes off the prompt rather than being picked by the panel.
    render(<EditBookingPanel booking={makeBooking()} onDone={vi.fn()} />);

    const saveButton = await saveIntoTheOffer();
    modifyResponse = () => jsonResponse({ booking: { id: BOOKING_ID } });

    fireEvent.click(
      screen.getByRole("radio", { name: /Move only this booking/ }),
    );
    fireEvent.click(saveButton);

    await waitFor(() => expect(modifyBodies).toHaveLength(2));
    expect(modifyBodies[1]?.hostingCoverageLinkedMove).toEqual({
      choice: "LEAVE_UNCOVERED",
      acknowledged: true,
      stateKey: DECLINE_KEY,
    });
  });

  it("asks where the OTHER booking's money goes when this booking needs no choice", async () => {
    // THE DEAD END THIS REMOVES. The card-or-credit control in the price summary
    // belongs to THIS booking's money and is drawn only when this booking's net is
    // a reduction — and here it is an increase, so there is none. The other
    // booking's compelled move brings money back, so the server needs the choice;
    // without a control the member was told "Choose a refund or account credit
    // before saving" with nothing on the page to choose, and could then move
    // neither booking.
    modifyResponse = () =>
      jsonResponse(
        linkedMoveOffer({
          combinedRefundCents: 1_200,
          settlementMethodRequired: true,
        }),
        409,
      );
    render(<EditBookingPanel booking={makeBooking()} onDone={vi.fn()} />);

    const saveButton = await saveIntoTheOffer();
    const chooser = screen.getByTestId("linked-move-settlement-method");
    expect(chooser).toBeVisible();

    // Save stays blocked while the answer is incomplete, and sends nothing.
    fireEvent.click(screen.getByRole("radio", { name: /Move both bookings/ }));
    expect(saveButton).toBeDisabled();
    fireEvent.click(saveButton);
    expect(modifyBodies).toHaveLength(1);

    modifyResponse = () => jsonResponse({ booking: { id: BOOKING_ID } });
    fireEvent.click(
      screen.getByRole("radio", { name: /Hold as account credit/ }),
    );
    await waitFor(() => expect(saveButton).not.toBeDisabled());
    fireEvent.click(saveButton);

    await waitFor(() => expect(modifyBodies).toHaveLength(2));
    expect(modifyBodies[1]?.settlementMethod).toBe("credit");
    expect(modifyBodies[1]?.hostingCoverageLinkedMove).toEqual({
      choice: "MOVE_BOTH",
      acknowledged: true,
      stateKey: ACCEPT_KEY,
    });
  });

  /**
   * #5303: the Return-method choice names where the refund really goes - each
   * booking's own settlement route, carried on the offer as `refundRoute` - so a
   * refund the treasurer sends by bank transfer (Internet Banking, or a card
   * payment Stripe holds no record of) is never offered as the original card.
   */
  async function returnMethodLabels(overrides: Record<string, unknown>) {
    modifyResponse = () =>
      jsonResponse(linkedMoveOffer({ combinedRefundCents: 1_200, settlementMethodRequired: true, ...overrides }), 409);
    render(<EditBookingPanel booking={makeBooking()} onDone={vi.fn()} />);
    await saveIntoTheOffer();
    const chooser = screen.getByTestId("linked-move-settlement-method");
    return Array.from(chooser.querySelectorAll("label")).map((label) => label.textContent);
  }

  it("#5303: offers a bank-transfer refund as a bank transfer, never the card", async () => {
    const labels = await returnMethodLabels({ refundRoute: "BANK_TRANSFER" });
    expect(labels).toEqual(["Refund by bank transfer", "Hold as account credit"]);
    expect(screen.getByTestId("linked-move-settlement-method").textContent).not.toMatch(/card/);
  });

  it("#5303: names both routes where the one choice covers a card and a bank transfer", async () => {
    const labels = await returnMethodLabels({ refundRoute: "CARD_AND_BANK_TRANSFER" });
    expect(labels[0]).toBe("Refund to original card, or by bank transfer for a booking that can't be refunded to a card");
  });

  it("#5303 control: a refund Stripe can return still goes to the card", async () => {
    expect(await returnMethodLabels({ refundRoute: "CARD" })).toEqual(["Refund to original card", "Hold as account credit"]);
  });

  it("#5303: an older server that omits the route reads as the card, as before", async () => {
    expect((await returnMethodLabels({}))[0]).toBe("Refund to original card");
  });

  it("#5303: this booking's own refund choice, covering the linked booking too, names both routes", async () => {
    // This booking is card-paid with a Stripe record and its own quote asks, so
    // the linked control stays hidden and the price summary's one radio answers
    // for both bookings. The dependent is refunded by bank transfer (the offer's
    // route covers every booking needing the choice), so the radio must say so.
    quoteOverrides = {
      priceDiffCents: -2_000,
      netChargeCents: -1_000,
      settlementOptions: {
        basisAmountCents: 1_000,
        cardRefundAmountCents: 1_000,
        cardRefundPercentage: 100,
        accountCreditAmountCents: 1_000,
        accountCreditPercentage: 100,
        daysUntilCheckIn: 30,
        requiresSettlementMethod: true,
        returnsToOrganiser: false,
        organiserRefundByBankTransfer: false,
        refundHeldForDispute: false,
        refundByBankTransfer: false,
      },
    };
    modifyResponse = () =>
      jsonResponse(
        linkedMoveOffer({ combinedRefundCents: 2_200, settlementMethodRequired: true, refundRoute: "CARD_AND_BANK_TRANSFER" }),
        409,
      );
    render(<EditBookingPanel booking={makeBooking()} onDone={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(/Check-in/i), { target: { value: "2026-09-05" } });
    const refundChoice = () => screen.getByRole("radio", { name: /^Refund/ }).closest("label")?.textContent;
    await waitFor(() => expect(refundChoice()).toBe("Refund to original card: $10.00 (100%)"), { timeout: 2500 });
    fireEvent.click(screen.getByRole("radio", { name: /^Refund/ }));
    const saveButton = screen.getByRole("button", { name: "Save Changes" });
    await waitFor(() => expect(saveButton).not.toBeDisabled(), { timeout: 2500 });
    fireEvent.click(saveButton);
    await screen.findByText(/Another of your bookings needs an adult on the nights below/);

    expect(screen.queryByTestId("linked-move-settlement-method")).toBeNull();
    expect(refundChoice()).toBe(
      "Refund to original card, or by bank transfer for a booking that can't be refunded to a card: $10.00 (100%)",
    );

    // Moving only this booking leaves the choice covering this booking alone.
    fireEvent.click(screen.getByRole("radio", { name: /Move only this booking/ }));
    expect(refundChoice()).toBe("Refund to original card: $10.00 (100%)");
  });

  it("does not ask where money goes on the arm where none moves", async () => {
    /*
      #3232 fix round. The Return-method question belongs to the OTHER booking's
      refund, and that refund only happens because the other booking moves. A
      member who chose "Move only this booking" was still blocked by it —
      "Choose a refund or account credit before saving", about money that will
      never move — and, once they answered, the answer was attached to a request
      where it does nothing.
    */
    modifyResponse = () =>
      jsonResponse(
        linkedMoveOffer({
          combinedRefundCents: 1_200,
          settlementMethodRequired: true,
        }),
        409,
      );
    render(<EditBookingPanel booking={makeBooking()} onDone={vi.fn()} />);

    const saveButton = await saveIntoTheOffer();
    // Before either arm is chosen the control is on screen, because the offer's
    // own money sentence promises it.
    expect(screen.getByTestId("linked-move-settlement-method")).toBeVisible();

    modifyResponse = () => jsonResponse({ booking: { id: BOOKING_ID } });
    fireEvent.click(
      screen.getByRole("radio", { name: /Move only this booking/ }),
    );

    // It goes away with the arm that made it relevant, and Save is not held on it.
    await waitFor(() =>
      expect(screen.queryByTestId("linked-move-settlement-method")).toBeNull(),
    );
    expect(saveButton).not.toBeDisabled();

    fireEvent.click(saveButton);
    await waitFor(() => expect(modifyBodies).toHaveLength(2));
    expect(modifyBodies[1]?.hostingCoverageLinkedMove).toEqual({
      choice: "LEAVE_UNCOVERED",
      acknowledged: true,
      stateKey: DECLINE_KEY,
    });
    expect(
      "settlementMethod" in (modifyBodies[1] ?? {}),
      "an answer about a refund that will not happen must not travel",
    ).toBe(false);
  });

  it("keeps sending the chosen return method after a re-offer drops the flag", async () => {
    /*
      #3232 fix round — the OSCILLATION.

      The panel used to attach the member's card-or-credit answer only while the
      offer's `settlementMethodRequired` was set. The two options can resolve to
      different amounts, so a re-quote priced on the option they chose could come
      back with the flag off; the panel then dropped the answer, the server priced
      on card again, the flag came back, and the two states swapped forever with
      neither booking moving. The answer now travels with the ACCEPTING ARM, not
      with the flag.
    */
    modifyResponse = () =>
      jsonResponse(
        linkedMoveOffer({
          combinedRefundCents: 25_000,
          settlementMethodRequired: true,
        }),
        409,
      );
    render(<EditBookingPanel booking={makeBooking()} onDone={vi.fn()} />);

    const saveButton = await saveIntoTheOffer();
    fireEvent.click(screen.getByRole("radio", { name: /Move both bookings/ }));
    fireEvent.click(
      screen.getByRole("radio", { name: /Hold as account credit/ }),
    );

    // The re-offer: same situation, priced on the member's own choice, and this
    // time it says no choice is outstanding.
    modifyResponse = () =>
      jsonResponse(
        linkedMoveOffer({
          combinedRefundCents: 0,
          settlementMethodRequired: false,
          settlementMethodChosen: true,
        }),
        409,
      );
    await waitFor(() => expect(saveButton).not.toBeDisabled());
    fireEvent.click(saveButton);
    await waitFor(() => expect(modifyBodies).toHaveLength(2));
    expect(modifyBodies[1]?.settlementMethod).toBe("credit");

    // And the NEXT attempt still carries it, which is the half that was lost.
    modifyResponse = () => jsonResponse({ booking: { id: BOOKING_ID } });
    fireEvent.click(screen.getByRole("radio", { name: /Move both bookings/ }));
    await waitFor(() => expect(saveButton).not.toBeDisabled());
    fireEvent.click(saveButton);
    await waitFor(() => expect(modifyBodies).toHaveLength(3));
    expect(
      modifyBodies[2]?.settlementMethod,
      "the member answered once; a flag going quiet must not un-answer it",
    ).toBe("credit");
  });

  it("retires the offer the moment the member changes the edit again", async () => {
    render(<EditBookingPanel booking={makeBooking()} onDone={vi.fn()} />);

    await saveIntoTheOffer();
    expect(screen.getAllByRole("radio")).toHaveLength(2);

    // A different proposal: the price on screen no longer describes it.
    fireEvent.change(screen.getByLabelText(/Check-out/i), {
      target: { value: "2026-09-07" },
    });

    await waitFor(() =>
      expect(
        screen.queryByText(
          /Another of your bookings needs an adult on these nights/,
        ),
      ).toBeNull(),
    );
    expect(screen.queryAllByRole("radio")).toEqual([]);
  });

  it("does not carry a chosen arm across to a different proposal", async () => {
    // A member who ticked "move both" at one price has not agreed to move both at
    // another. The choice is cleared with the offer, so the next save is an
    // ordinary first submission rather than a stale acceptance.
    render(<EditBookingPanel booking={makeBooking()} onDone={vi.fn()} />);

    const saveButton = await saveIntoTheOffer();
    fireEvent.click(screen.getByRole("radio", { name: /Move both bookings/ }));

    fireEvent.change(screen.getByLabelText(/Check-out/i), {
      target: { value: "2026-09-07" },
    });
    await waitFor(() => expect(screen.queryAllByRole("radio")).toEqual([]));

    modifyResponse = () => jsonResponse({ booking: { id: BOOKING_ID } });
    await waitFor(() => expect(saveButton).not.toBeDisabled(), {
      timeout: 2500,
    });
    fireEvent.click(saveButton);

    await waitFor(() => expect(modifyBodies).toHaveLength(2));
    expect("hostingCoverageLinkedMove" in (modifyBodies[1] ?? {})).toBe(false);
  });

  it("offers only the warn-and-continue arm where there are not beds for both", async () => {
    modifyResponse = () =>
      jsonResponse(
        linkedMoveOffer({
          linkedMoveAvailable: false,
          feasibility: "NO_CAPACITY",
          error:
            "booking BK-DEPEN at Alpine Lodge (2026-08-10 to 2026-08-12) is " +
            "relying on this booking for adult supervision, so moving this one " +
            "on its own would leave it without. There are not enough beds free " +
            "on the new nights to move both.",
        }),
        409,
      );
    render(<EditBookingPanel booking={makeBooking()} onDone={vi.fn()} />);

    await saveIntoTheOffer();

    expect(
      screen.getByRole("radio", { name: /Move both bookings/ }),
    ).toBeDisabled();
    expect(
      screen.getByRole("radio", { name: /Move only this booking/ }),
    ).not.toBeDisabled();
    // And that arm is answerable: the member is never left with no way forward.
    modifyResponse = () => jsonResponse({ booking: { id: BOOKING_ID } });
    fireEvent.click(
      screen.getByRole("radio", { name: /Move only this booking/ }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    await waitFor(() => expect(modifyBodies).toHaveLength(2));
    expect(modifyBodies[1]?.hostingCoverageLinkedMove).toEqual({
      choice: "LEAVE_UNCOVERED",
      acknowledged: true,
      stateKey: DECLINE_KEY,
    });
  });

  it("falls back to the plain refusal when the 409 is not a complete offer", async () => {
    // Fail closed: a half-read body would put a price in front of the member that
    // the server never quoted, or a Move-both button whose key is missing.
    modifyResponse = () => {
      const partial = linkedMoveOffer();
      delete partial.acceptStateKey;
      return jsonResponse(partial, 409);
    };
    render(<EditBookingPanel booking={makeBooking()} onDone={vi.fn()} />);

    const saveButton = await moveArrivalTo("2026-09-05");
    fireEvent.click(saveButton);

    await screen.findByText(/is relying on this booking for adult supervision/);
    expect(screen.queryAllByRole("radio")).toEqual([]);
  });
});

describe("EditBookingPanel — accepting binds every booking's figures (#5238)", () => {
  const PRIMARY_FIGURES = { newFinalPriceCents: 10_000, priceDiffCents: 0, changeFeeCents: 1_000, netChargeCents: 1_000, unpaidAskOffsetCents: 0, refundOfferCents: 0, creditOfferCents: 0, appliedCreditGiveBackCents: 0, quotedRefundRoute: "NONE" as const };
  const DEPENDENT_FIGURES = { newFinalPriceCents: 8_800, priceDiffCents: -1_200, changeFeeCents: 1_000, netChargeCents: -200, unpaidAskOffsetCents: 0, refundOfferCents: 0, creditOfferCents: 0, appliedCreditGiveBackCents: 0, quotedRefundRoute: "NONE" as const };
  const FRESH_ACCEPT_KEY = `v1:${"c".repeat(64)}`;

  function offerWithFigures(dependent = DEPENDENT_FIGURES, acceptStateKey = ACCEPT_KEY) {
    const offer = linkedMoveOffer({ acceptStateKey });
    const [row] = offer.linkedBookings as Array<Record<string, unknown>>;
    return {
      ...offer,
      primary: { ...(offer.primary as object), quotedFigures: PRIMARY_FIGURES },
      linkedBookings: [{ ...row, quotedFigures: dependent }],
    };
  }

  it("sends the offer's figures for the primary and for each other booking", async () => {
    modifyResponse = () => jsonResponse(offerWithFigures(), 409);
    render(<EditBookingPanel booking={makeBooking()} onDone={vi.fn()} />);
    const saveButton = await saveIntoTheOffer();

    modifyResponse = () => jsonResponse({ booking: { id: BOOKING_ID } });
    fireEvent.click(screen.getByRole("radio", { name: /Move both bookings/ }));
    fireEvent.click(saveButton);

    await waitFor(() => expect(modifyBodies).toHaveLength(2));
    expect(modifyBodies[1]).toMatchObject({
      quotedFigures: PRIMARY_FIGURES,
      linkedQuotedFigures: [{ bookingId: "bk-dependent-01", figures: DEPENDENT_FIGURES }],
    });
  });

  it("declining sends the preview's own figures and no linked ones", async () => {
    const previewed = { newFinalPriceCents: 10_000, priceDiffCents: 0, changeFeeCents: 1_000, netChargeCents: 1_000, unpaidAskOffsetCents: 0, refundOfferCents: 0, creditOfferCents: 0, appliedCreditGiveBackCents: 0, quotedRefundRoute: "NONE" as const };
    quoteOverrides = { quotedFigures: previewed };
    modifyResponse = () => jsonResponse(offerWithFigures(), 409);
    render(<EditBookingPanel booking={makeBooking()} onDone={vi.fn()} />);
    const saveButton = await saveIntoTheOffer();

    modifyResponse = () => jsonResponse({ booking: { id: BOOKING_ID } });
    fireEvent.click(screen.getByRole("radio", { name: /Move only this booking/ }));
    fireEvent.click(saveButton);

    await waitFor(() => expect(modifyBodies).toHaveLength(2));
    expect(modifyBodies[1]?.quotedFigures).toEqual(previewed);
    expect("linkedQuotedFigures" in (modifyBodies[1] ?? {})).toBe(false);
  });

  it("on EDIT_PRICE_CHANGED puts up the fresh offer, clears the answer and says nothing was saved", async () => {
    const freshDependent = { ...DEPENDENT_FIGURES, changeFeeCents: 2_500, netChargeCents: 1_300 };
    modifyResponse = () => jsonResponse(offerWithFigures(), 409);
    const onDone = vi.fn();
    render(<EditBookingPanel booking={makeBooking()} onDone={onDone} />);
    const saveButton = await saveIntoTheOffer();

    modifyResponse = () =>
      jsonResponse(
        {
          code: "EDIT_PRICE_CHANGED",
          error: "The price changed since you previewed it. Review and save again.",
          figures: freshDependent,
          linkedMove: offerWithFigures(freshDependent, FRESH_ACCEPT_KEY),
        },
        409,
      );
    fireEvent.click(screen.getByRole("radio", { name: /Move both bookings/ }));
    fireEvent.click(saveButton);

    expect(
      await screen.findByText(/The price of moving both bookings changed since you accepted it, so nothing was saved/),
    ).toBeInTheDocument();
    expect(onDone).not.toHaveBeenCalled();
    for (const radio of screen.getAllByRole("radio", { name: /Move/ })) expect(radio).not.toBeChecked();

    // The next acceptance answers the NEW offer, at its figures.
    modifyResponse = () => jsonResponse({ booking: { id: BOOKING_ID } });
    fireEvent.click(screen.getByRole("radio", { name: /Move both bookings/ }));
    await waitFor(() => expect(saveButton).not.toBeDisabled(), { timeout: 2500 });
    fireEvent.click(saveButton);
    await waitFor(() => expect(modifyBodies).toHaveLength(3));
    expect(modifyBodies[2]).toMatchObject({
      hostingCoverageLinkedMove: { choice: "MOVE_BOTH", stateKey: FRESH_ACCEPT_KEY },
      linkedQuotedFigures: [{ bookingId: "bk-dependent-01", figures: freshDependent }],
    });
  });

  it("on a plain EDIT_PRICE_CHANGED retires the old offer and re-previews", async () => {
    modifyResponse = () => jsonResponse(offerWithFigures(), 409);
    render(<EditBookingPanel booking={makeBooking()} onDone={vi.fn()} />);
    const saveButton = await saveIntoTheOffer();

    modifyResponse = () =>
      jsonResponse({ code: "EDIT_PRICE_CHANGED", error: "The price changed since you previewed it. Review and save again.", figures: PRIMARY_FIGURES }, 409);
    fireEvent.click(screen.getByRole("radio", { name: /Move both bookings/ }));
    fireEvent.click(saveButton);

    expect(await screen.findByText(/The price changed since you previewed it/)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("radio", { name: /Move both bookings/ })).toBeNull());
  });

  it("names no amounts when a refused acceptance's figures may be the other booking's", async () => {
    // The member previewed a $10.00 charge on this booking; the refusal carries
    // the dependent's fresh figures, which are not comparable with it.
    quoteOverrides = { quotedFigures: PRIMARY_FIGURES };
    modifyResponse = () => jsonResponse(offerWithFigures(), 409);
    render(<EditBookingPanel booking={makeBooking()} onDone={vi.fn()} />);
    const saveButton = await saveIntoTheOffer();

    const freshDependent = { ...DEPENDENT_FIGURES, netChargeCents: -200 };
    modifyResponse = () =>
      jsonResponse({ code: "EDIT_PRICE_CHANGED", error: "The price changed since you previewed it. Review and save again.", figures: freshDependent }, 409);
    fireEvent.click(screen.getByRole("radio", { name: /Move both bookings/ }));
    fireEvent.click(saveButton);

    expect(
      await screen.findByText("The price changed since you previewed it. Review the new figures and save again."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/is now/)).toBeNull();
  });
});
