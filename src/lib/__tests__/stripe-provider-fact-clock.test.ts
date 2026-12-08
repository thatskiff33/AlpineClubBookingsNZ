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
const mockPostEvent = vi.hoisted(() => vi.fn());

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
vi.mock("@/lib/member-money/internal/post", async () => {
  const actual = (await vi.importActual("@/lib/member-money/internal/post")) as typeof import("@/lib/member-money/internal/post");
  return { ...actual, postMemberMoneyEvent: (...args: unknown[]) => mockPostEvent(...args) };
});

import { resolveStripeProviderFactClock } from "@/lib/member-money/internal/door-context";
import { postStripeProviderFact, type StripeProviderFact } from "@/lib/member-money/internal/provider-facts";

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
    expect(clock.contextAt(BEFORE, "FEE").stripeFeeTaxTreatment).toBe("STRIPE_FEES");
    expect(clock.contextAt(ON_REGISTRATION, "FEE").stripeFeeTaxTreatment).toBe("INPUT_GST");
  });

  it("keeps the tax on the fee for every date when that is the club's choice", async () => {
    state.treatment = "STRIPE_FEES";
    const clock = await resolveStripeProviderFactClock();
    if (clock.inactive !== null) throw new Error(clock.inactive);
    expect(clock.contextAt(BEFORE, "FEE").stripeFeeTaxTreatment).toBe("STRIPE_FEES");
    expect(clock.contextAt(ON_REGISTRATION, "FEE").stripeFeeTaxTreatment).toBe("STRIPE_FEES");
  });

  it("keeps the tax on the fee when the fee's date is before the schedule", async () => {
    const clock = await resolveStripeProviderFactClock();
    if (clock.inactive !== null) throw new Error(clock.inactive);
    expect(clock.contextAt(requireInstant("2009-06-01T00:00:00.000Z"), "FEE").stripeFeeTaxTreatment).toBe("STRIPE_FEES");
  });

  it("refuses a fee when input GST is chosen and the GST history cannot be read", async () => {
    state.taxThrows = true;
    const clock = await resolveStripeProviderFactClock();
    if (clock.inactive !== null) throw new Error(clock.inactive);
    expect(() => clock.contextAt(ON_REGISTRATION, "FEE")).toThrow(MemberMoneyPlanError);
    expect(() => clock.contextAt(ON_REGISTRATION, "FEE")).toThrow(/GST history could not be read/);
  });

  it("still posts a payout when input GST is chosen and the GST history cannot be read", async () => {
    state.taxThrows = true;
    mockPostEvent.mockResolvedValue({ replayed: false, eventId: "event-1", journalId: "journal-1" });
    const clock = await resolveStripeProviderFactClock();
    if (clock.inactive !== null) throw new Error(clock.inactive);
    const context = clock.contextAt(ON_REGISTRATION, "PAYOUT");
    expect(context.stripeFeeTaxTreatment).toBe("STRIPE_FEES");
    expect(clock.contextAt(ON_REGISTRATION, "PAYOUT_RETURN").stripeFeeTaxTreatment).toBe("STRIPE_FEES");
    const payout = {
      id: "txn_po", type: "payout", reportingCategory: "payout", amountCents: -8_000, feeCents: 0, netCents: -8_000,
      currency: "nzd", feeDetails: [], sourceId: null, paymentIntentId: null, stripeRefundId: null, payoutId: "po_1",
      stripeCreatedAt: ON_REGISTRATION, kind: "PAYOUT",
    } as StripeProviderFact;
    await postStripeProviderFact({} as never, context, payout);
    const event = mockPostEvent.mock.calls[0][2] as { kind: string; legs: Array<{ account: string }> };
    expect(event.kind).toBe("TRANSFER");
    expect(event.legs.map((leg) => leg.account).sort()).toEqual(["BANK", "STRIPE_CLEARING"]);
  });
});
