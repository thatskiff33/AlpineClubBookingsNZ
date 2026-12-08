/**
 * The Stripe posting switch (#4520). No row is off.
 */
import { describe, expect, it } from "vitest";
import { enableStripeProviderPostings, readStripeProviderPostingSwitch } from "@/lib/stripe-provider-posting-settings";

function db(row: { enabled: boolean; payoutsFrom: Date | null } | null) {
  return {
    stripeProviderPostingSettings: {
      findUnique: async () => row,
    },
  };
}

describe("readStripeProviderPostingSwitch", () => {
  it("is off when the row is absent or disabled", async () => {
    expect(await readStripeProviderPostingSwitch(db(null) as never)).toEqual({ enabled: false });
    expect(await readStripeProviderPostingSwitch(db({ enabled: false, payoutsFrom: null }) as never)).toEqual({ enabled: false });
  });
});

describe("enableStripeProviderPostings", () => {
  it("freezes the payout start the first time and does not move it", async () => {
    const state: { row: { enabled: boolean; payoutsFrom: Date | null } | null } = { row: null };
    const store = {
      stripeProviderPostingSettings: {
        findUnique: async () => state.row,
        findUniqueOrThrow: async () => {
          if (!state.row) throw new Error("missing");
          return state.row;
        },
        upsert: async ({ create }: { create: { enabled: boolean; payoutsFrom: Date } }) => {
          state.row = state.row ?? { enabled: create.enabled, payoutsFrom: create.payoutsFrom };
          state.row.enabled = true;
          return state.row;
        },
        updateMany: async ({ data }: { data: { payoutsFrom: Date } }) => {
          if (!state.row || state.row.payoutsFrom) return { count: 0 };
          state.row.payoutsFrom = data.payoutsFrom;
          return { count: 1 };
        },
      },
    };
    const first = new Date("2026-06-01T00:00:00.000Z");
    const later = new Date("2026-08-01T00:00:00.000Z");
    expect(await enableStripeProviderPostings(store as never, first)).toEqual({ payoutsFrom: first, alreadyOn: false });
    expect(await enableStripeProviderPostings(store as never, later)).toEqual({ payoutsFrom: first, alreadyOn: true });
    expect(state.row).toEqual({ enabled: true, payoutsFrom: first });
  });
});
