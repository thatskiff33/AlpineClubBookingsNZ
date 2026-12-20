import { describe, expect, it } from "vitest";

import type { BookingNarrativeState } from "@/lib/booking-narrative";
import { toneForState } from "../pay-link-presentation";

/**
 * #4069 stage 2 (`INV-PAY-177`): the pay link's card tone for every narrative
 * state. Only `paid` is green, so no cash-cover state the status could not
 * give looks like "the money is in"; `balance_owing` warns, as the booking
 * page's banner does. The table is exhaustive: a new state fails `tsc` here
 * until its tone is chosen.
 */
const EXPECTED_TONE: Record<BookingNarrativeState, ReturnType<typeof toneForState>> = {
  payable: "info",
  expired_payable: "info",
  nothing_to_pay: "info",
  paid: "success",
  balance_owing: "warning",
  organiser_pays: "info",
  payment_unconfirmed: "info",
  bumped: "info",
  cancelled_pre_payment: "warning",
  cancelled_post_payment: "warning",
  declined: "warning",
  under_review: "info",
  unknown: "info",
};

describe("pay link card tone (#4069 stage 2)", () => {
  it.each(Object.entries(EXPECTED_TONE))("%s reads %s", (state, tone) => {
    expect(toneForState(state)).toBe(tone);
  });

  it("only a paid booking is green", () => {
    const green = Object.keys(EXPECTED_TONE).filter((state) => toneForState(state) === "success");
    expect(green).toEqual(["paid"]);
  });
});
