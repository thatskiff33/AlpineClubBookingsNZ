/**
 * The Stripe posting switch (#4520). No row is off.
 */
import { describe, expect, it } from "vitest";
import { readStripeProviderPostingSwitch } from "@/lib/stripe-provider-posting-settings";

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
