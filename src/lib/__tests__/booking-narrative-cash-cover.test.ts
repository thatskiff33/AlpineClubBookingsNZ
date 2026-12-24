import { describe, expect, it } from "vitest";
import { BookingEventType, BookingStatus } from "@prisma/client";
import type { BookingCashCover } from "@/lib/booking-cash-evidence";
import {
  resolveBookingNarrative,
  type BookingNarrative,
  type NarrativeBooking,
  type NarrativeEvent,
  type ResolveBookingNarrativeInput,
} from "@/lib/booking-narrative";
import { bindClubTime, requireClubTimeZone } from "@/lib/club-time";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

/**
 * #4069 stage 2 (`INV-PAY-159`, `docs/design/paid-from-cash.md` section 4.1):
 * the booking narrative - the booking page's headline and the public pay
 * link's - decides "the money is in" from `readBookingCashCover`'s answer, never
 * from the booking's status. Every live status against every answer:
 *
 * - `covered` on CONFIRMED is paid when a payment was taken (a capture landing
 *   before the status flip, blueprint section 5);
 * - `owes` less than the pay step's figure (cash already taken) quotes what is
 *   left, never the full price again (`PAID` reduced and partly refunded);
 * - `unknown`, or no answer, names no amount and never says "paid" (owner
 *   decision 3, 16 Oct 2026);
 * - `organiser_pays` asks the member for nothing.
 */
const CLUB = bindClubTime(requireClubTimeZone("Pacific/Auckland"), CLUB_FORMAT_TEST);
const PRICE = 12_000;
const LIVE_STATUSES = ["PENDING", "PAYMENT_PENDING", "CONFIRMED", "PAID", "COMPLETED"] as const;
type LiveStatus = (typeof LIVE_STATUSES)[number];
const CONFIRMED_STAY: readonly LiveStatus[] = ["CONFIRMED", "PAID", "COMPLETED"];

const COVERED: BookingCashCover = { kind: "covered" };
const OWES_ALL: BookingCashCover = { kind: "owes", cents: PRICE };
const OWES_PART: BookingCashCover = { kind: "owes", cents: 4_500 };
const ORGANISER_PAYS: BookingCashCover = { kind: "organiser_pays" };
const UNKNOWN: BookingCashCover = { kind: "unknown", reason: "stored-figure-bank-receipt" };

function booking(status: string, overrides: Partial<NarrativeBooking> = {}): NarrativeBooking {
  return {
    status,
    finalPriceCents: PRICE,
    amountOwed: { owedCents: PRICE, dueCents: PRICE, appliedCreditCents: 0 },
    checkIn: new Date("2026-08-01T00:00:00.000Z"),
    checkOut: new Date("2026-08-03T00:00:00.000Z"),
    firstName: "Sam",
    adminReviewStatus: null,
    adminReviewNotes: null,
    adminReviewReason: null,
    ...overrides,
  };
}

const PAID_EVENT: NarrativeEvent = {
  type: BookingEventType.MEMBER_PAID,
  occurredAt: new Date("2026-05-02T00:00:00.000Z"),
  amountCents: PRICE,
  reason: null,
  snapshot: null,
};

function narrate(
  status: string,
  cashCover: BookingCashCover | null,
  extra: Omit<Partial<ResolveBookingNarrativeInput>, "booking"> & { booking?: Partial<NarrativeBooking> } = {},
): BookingNarrative {
  const { booking: bookingOverrides, ...rest } = extra;
  return resolveBookingNarrative(
    {
      club: CLUB,
      events: [],
      paymentTaken: null,
      cancellationDetailsShown: true,
      cancellationRestoredCreditCents: 0,
      cashCover,
      ...rest,
      booking: booking(status, bookingOverrides),
    },
    CLUB_FORMAT_TEST,
  );
}

const text = (narrative: BookingNarrative) => `${narrative.headline} ${narrative.message} ${narrative.nextStep}`;

describe("the booking narrative reads the cash cover, never the status (#4069 stage 2)", () => {
  describe("every live status against every answer", () => {
    const table: Record<LiveStatus, Record<"covered" | "owesAll" | "owesPart" | "organiser" | "unknown" | "none", string>> = {
      PENDING: { covered: "nothing_to_pay", owesAll: "payable", owesPart: "balance_owing", organiser: "organiser_pays", unknown: "payment_unconfirmed", none: "payment_unconfirmed" },
      PAYMENT_PENDING: { covered: "nothing_to_pay", owesAll: "payable", owesPart: "balance_owing", organiser: "organiser_pays", unknown: "payment_unconfirmed", none: "payment_unconfirmed" },
      CONFIRMED: { covered: "paid", owesAll: "payable", owesPart: "balance_owing", organiser: "organiser_pays", unknown: "payment_unconfirmed", none: "payment_unconfirmed" },
      PAID: { covered: "paid", owesAll: "balance_owing", owesPart: "balance_owing", organiser: "organiser_pays", unknown: "payment_unconfirmed", none: "payment_unconfirmed" },
      COMPLETED: { covered: "paid", owesAll: "balance_owing", owesPart: "balance_owing", organiser: "organiser_pays", unknown: "payment_unconfirmed", none: "payment_unconfirmed" },
    };
    const covers = { covered: COVERED, owesAll: OWES_ALL, owesPart: OWES_PART, organiser: ORGANISER_PAYS, unknown: UNKNOWN, none: null };
    for (const status of LIVE_STATUSES) {
      for (const [name, cover] of Object.entries(covers) as Array<[keyof typeof covers, BookingCashCover | null]>) {
        it(`${status} with ${name} reads ${table[status][name]}`, () => {
          // A payment was taken in every case the status could claim: the cover still decides.
          expect(narrate(status, cover, { paymentTaken: { amountCents: PRICE, manuallyMarkedPaidAt: null }, events: [PAID_EVENT] }).state).toBe(table[status][name]);
        });
      }
    }
  });

  it("CONFIRMED and covered by a capture before the PAID flip says the payment was received", () => {
    const result = narrate("CONFIRMED", COVERED, { paymentTaken: { amountCents: PRICE, manuallyMarkedPaidAt: null }, events: [PAID_EVENT] });
    expect(result).toMatchObject({ state: "paid", headline: "Payment received" });
    expect(result.message).toContain("$120.00");
  });

  it("CONFIRMED and covered by credit alone says nothing is left to pay, never that a payment was received", () => {
    const result = narrate("CONFIRMED", COVERED, {
      booking: { amountOwed: { owedCents: 0, dueCents: 0, appliedCreditCents: PRICE } },
    });
    expect(result.state).toBe("nothing_to_pay");
    expect(text(result)).not.toMatch(/payment received/i);
    expect(result.message).toContain("account credit");
  });

  it("covered with credit applied beside other cover never says the credit covers it", () => {
    // The cash cover says covered while the owed reader still quotes a figure
    // (cash it does not count): the credit is not what covers the booking.
    const result = narrate("PAYMENT_PENDING", COVERED, {
      booking: { amountOwed: { owedCents: 7_000, dueCents: 7_000, appliedCreditCents: 5_000 } },
    });
    expect(result.state).toBe("nothing_to_pay");
    expect(text(result)).not.toMatch(/credit/i);
    expect(text(result)).not.toContain("$");
  });

  it("CONFIRMED on a bed-holding bank transfer still owing it all is payable, quoting the pay step's figure", () => {
    const result = narrate("CONFIRMED", OWES_ALL);
    expect(result.state).toBe("payable");
    expect(result.message).toContain("$120.00");
  });

  it("PAID, reduced and partly refunded by card, is covered at the lower price and reads paid", () => {
    const result = narrate("PAID", COVERED, {
      booking: { finalPriceCents: 6_000, amountOwed: { owedCents: 6_000, dueCents: 6_000, appliedCreditCents: 0 } },
      paymentTaken: { amountCents: PRICE, manuallyMarkedPaidAt: null },
      events: [PAID_EVENT],
    });
    expect(result.state).toBe("paid");
    expect(text(result)).not.toMatch(/to pay|is due/i);
  });

  it("cash already taken is never asked for again: the balance quotes the cover's figure, not the price", () => {
    for (const status of LIVE_STATUSES) {
      const result = narrate(status, OWES_PART, { paymentTaken: { amountCents: 7_500, manuallyMarkedPaidAt: null }, events: [PAID_EVENT] });
      expect(result.state, status).toBe("balance_owing");
      expect(result.message, status).toContain("$45.00");
      expect(text(result), status).not.toContain("$120.00");
    }
  });

  it("says the stay is confirmed only where the status confirms it, and never of an organiser-paid stay", () => {
    for (const status of LIVE_STATUSES) {
      for (const cover of [OWES_PART, UNKNOWN]) {
        expect(narrate(status, cover).message.includes("is confirmed"), `${status} ${cover.kind}`).toBe(CONFIRMED_STAY.includes(status));
      }
      // Before the organiser pays, the group's beds can still be released (INV-PAY-032).
      expect(narrate(status, ORGANISER_PAYS).message, status).not.toContain("confirmed");
    }
  });

  it("points the booking page at the club and the pay link at the booking, never back at the page it is on", () => {
    const LINK = { expiresAt: new Date("2099-01-01T00:00:00.000Z"), usedAt: null, revokedAt: null };
    for (const cover of [OWES_PART, UNKNOWN]) {
      expect(narrate("PAID", cover).nextStep, cover.kind).toMatch(/^Contact the club/);
      expect(narrate("PAID", cover).nextStep, cover.kind).not.toMatch(/open (?:it|the booking) from your account/i);
      expect(narrate("PAID", cover, { link: LINK }).nextStep, cover.kind).toMatch(/from your account/);
    }
  });

  it("unknown, or no answer at all, names no amount and never says paid", () => {
    for (const status of LIVE_STATUSES) {
      for (const cover of [UNKNOWN, null]) {
        const result = narrate(status, cover, { paymentTaken: { amountCents: PRICE, manuallyMarkedPaidAt: null }, events: [PAID_EVENT] });
        expect(text(result), status).not.toMatch(/\$|\bpaid\b|payment received|nothing to pay|is due/i);
        expect(result.nextStep).toMatch(/contact the club/i);
      }
    }
  });

  it("organiser pays never asks the member for money and names no amount", () => {
    for (const status of LIVE_STATUSES) {
      const result = narrate(status, ORGANISER_PAYS, { paymentTaken: { amountCents: PRICE, manuallyMarkedPaidAt: null }, events: [PAID_EVENT] });
      expect(result.message, status).toMatch(/group organiser pays/);
      expect(text(result), status).not.toMatch(/\$|\bpaid\b|pay by|is due|still to pay/i);
    }
  });

  it("points a balance at the additional-payment panel when one is pending there", () => {
    expect(narrate("PAID", OWES_PART, { additionalCollectionPending: true }).nextStep).toBe(
      "See the additional-payment information below.",
    );
  });

  it("leaves every status the cover does not answer for to its own wording", () => {
    const live: readonly string[] = LIVE_STATUSES;
    for (const status of Object.values(BookingStatus).filter((value) => !live.includes(value))) {
      // The answer for a cancelled booking is "not live"; a covered one must not turn it into a paid story.
      expect(narrate(status, COVERED).state, status).toBe(narrate(status, null).state);
      expect(narrate(status, COVERED).state, status).not.toMatch(/^(?:paid|balance_owing|organiser_pays|payment_unconfirmed)$/);
    }
  });

  it("requires the cash cover: a caller cannot leave it out and fall back to the status", () => {
    // @ts-expect-error `cashCover` is required, with no default (`tsc -p tsconfig.test.json` holds this).
    const input: ResolveBookingNarrativeInput = { club: CLUB, events: [], paymentTaken: null, cancellationDetailsShown: true, cancellationRestoredCreditCents: 0, booking: booking("PAID") };
    expect(resolveBookingNarrative(input, CLUB_FORMAT_TEST).state).toBe("payment_unconfirmed");
  });
});
