/**
 * One Stripe posting run reads the fee-tax choice and the GST schedule once,
 * then each fee takes the treatment for its own date (#4520).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CLUB_TAX_SETTINGS_ID } from "@/lib/club-tax-settings";
import { requireInstant } from "@/lib/club-time";
import { MemberMoneyPlanError } from "@/lib/member-money";

const state = vi.hoisted(() => ({
  treatment: "INPUT_GST" as "INPUT_GST" | "STRIPE_FEES",
  taxRows: [] as unknown[],
  taxThrows: false,
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    stripeProviderPostingSettings: {
      findUnique: async () => ({ feeTaxTreatment: state.treatment }),
    },
    clubTaxSettings: {
      findMany: async () => {
        if (state.taxThrows) throw new Error("tax settings unread");
        return state.taxRows;
      },
    },
  },
}));
vi.mock("@/lib/club-time-zone-runtime", () => ({
  readClubTimeZoneOutsideRequest: async () => "Pacific/Auckland",
}));
vi.mock("@/lib/club-format-settings", () => ({
  getClubFormat: async () => ({ currencyCode: "NZD", locale: "en-NZ" }),
}));

import { resolveStripeProviderFactClock } from "@/lib/member-money/internal/door-context";

function period(id: string, gstRegistered: boolean, effectiveFrom: string) {
  return {
    id,
    gstRegistered,
    taxRateBasisPoints: gstRegistered ? 1500 : 0,
    xeroTaxType: gstRegistered ? "OUTPUT2" : null,
    effectiveFrom: new Date(`${effectiveFrom}T00:00:00.000Z`),
    returnFrequency: null,
    accountingBasis: null,
  };
}

/** 2027-01-31 23:00 in Auckland, still the day before registration. */
const BEFORE = requireInstant("2027-01-31T10:00:00.000Z");
/** 2027-02-01 00:00 in Auckland, the first registered club date. */
const ON_REGISTRATION = requireInstant("2027-01-31T11:00:00.000Z");

beforeEach(() => {
  state.treatment = "INPUT_GST";
  state.taxThrows = false;
  state.taxRows = [
    period(CLUB_TAX_SETTINGS_ID, false, "2010-10-01"),
    period("registered", true, "2027-02-01"),
  ];
});

describe("resolveStripeProviderFactClock", () => {
  it("posts input GST only for a fee whose own date is in a registered period, including one run that spans the change", async () => {
    const clock = await resolveStripeProviderFactClock();
    if (clock.inactive !== null) throw new Error(clock.inactive);
    expect(clock.contextAt(BEFORE).stripeFeeTaxTreatment).toBe("STRIPE_FEES");
    expect(clock.contextAt(ON_REGISTRATION).stripeFeeTaxTreatment).toBe("INPUT_GST");
  });

  it("keeps the tax on the fee for every date when that is the club's choice", async () => {
    state.treatment = "STRIPE_FEES";
    const clock = await resolveStripeProviderFactClock();
    if (clock.inactive !== null) throw new Error(clock.inactive);
    expect(clock.contextAt(BEFORE).stripeFeeTaxTreatment).toBe("STRIPE_FEES");
    expect(clock.contextAt(ON_REGISTRATION).stripeFeeTaxTreatment).toBe("STRIPE_FEES");
  });

  it("keeps the tax on the fee when the fee's date is before the schedule", async () => {
    const clock = await resolveStripeProviderFactClock();
    if (clock.inactive !== null) throw new Error(clock.inactive);
    expect(clock.contextAt(requireInstant("2009-06-01T00:00:00.000Z")).stripeFeeTaxTreatment).toBe("STRIPE_FEES");
  });

  it("refuses the fact when input GST is chosen and the GST history cannot be read", async () => {
    state.taxThrows = true;
    const clock = await resolveStripeProviderFactClock();
    if (clock.inactive !== null) throw new Error(clock.inactive);
    expect(() => clock.contextAt(ON_REGISTRATION)).toThrow(MemberMoneyPlanError);
    expect(() => clock.contextAt(ON_REGISTRATION)).toThrow(/GST history could not be read/);
  });
});
