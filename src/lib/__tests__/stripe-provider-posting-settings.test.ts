/**
 * The Stripe posting switch (#4520). No row is off.
 */
import { describe, expect, it } from "vitest";
import { eventKeyPrefixOf, memberMoneyEventKeys } from "@/lib/member-money";
import { exactPrefix } from "@/lib/prisma-exact-prefix";
import {
  assertPayoutStartOnOrAfterFirstCapture,
  disableStripeProviderPostings,
  enableStripeProviderPostings,
  readStripeProviderPostingSwitch,
} from "@/lib/stripe-provider-posting-settings";

function db(row: { enabled: boolean; payoutsFrom: Date | null } | null) {
  return {
    stripeProviderPostingSettings: {
      findUnique: async () => row,
    },
  };
}

function settingsStore(firstCapture: Date | null = new Date(0)) {
  const state: { row: { enabled: boolean; payoutsFrom: Date | null } | null } = { row: null };
  const store = {
    memberMoneyEvent: {
      findFirst: async () => (firstCapture ? { effectiveAt: firstCapture } : null),
    },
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
      updateMany: async ({ where, data }: { where: { payoutsFrom?: null }; data: { enabled?: boolean; payoutsFrom?: Date | null } }) => {
        if (!state.row) return { count: 0 };
        if ("payoutsFrom" in where && where.payoutsFrom === null && state.row.payoutsFrom !== null) return { count: 0 };
        if (data.enabled !== undefined) state.row.enabled = data.enabled;
        if (data.payoutsFrom !== undefined) state.row.payoutsFrom = data.payoutsFrom;
        return { count: 1 };
      },
    },
  };
  return { state, store };
}

describe("readStripeProviderPostingSwitch", () => {
  it("is off when the row is absent or disabled", async () => {
    expect(await readStripeProviderPostingSwitch(db(null) as never)).toEqual({ enabled: false });
    expect(await readStripeProviderPostingSwitch(db({ enabled: false, payoutsFrom: null }) as never)).toEqual({ enabled: false });
  });
});

describe("enableStripeProviderPostings", () => {
  it("freezes the payout start the first time and does not move it", async () => {
    const { state, store } = settingsStore();
    const first = new Date("2026-06-01T00:00:00.000Z");
    const later = new Date("2026-08-01T00:00:00.000Z");
    expect(await enableStripeProviderPostings(store as never, first)).toEqual({ payoutsFrom: first, alreadyOn: false });
    expect(await enableStripeProviderPostings(store as never, later)).toEqual({ payoutsFrom: first, alreadyOn: true });
    expect(state.row).toEqual({ enabled: true, payoutsFrom: first });
  });

  it("refuses an explicit start before the journal's first capture and writes nothing", async () => {
    const first = new Date("2026-06-01T00:00:00.000Z");
    const { state, store } = settingsStore(first);
    await expect(enableStripeProviderPostings(store as never, new Date("2026-05-01T00:00:00.000Z"))).rejects.toThrow(
      /before the journal's first card capture/,
    );
    expect(state.row).toBeNull();
  });
});

describe("disableStripeProviderPostings", () => {
  it("turns the switch off and leaves the frozen start in place", async () => {
    const { state, store } = settingsStore();
    const first = new Date("2026-06-01T00:00:00.000Z");
    const later = new Date("2026-08-01T00:00:00.000Z");
    await enableStripeProviderPostings(store as never, first);
    expect(await disableStripeProviderPostings(store as never)).toEqual({ enabled: false, payoutsFrom: first });
    expect(state.row).toEqual({ enabled: false, payoutsFrom: first });
    expect(await readStripeProviderPostingSwitch(store as never)).toEqual({ enabled: false });
    expect(await enableStripeProviderPostings(store as never, later)).toEqual({ payoutsFrom: first, alreadyOn: false });
    expect(state.row).toEqual({ enabled: true, payoutsFrom: first });
  });

  it("leaves an absent row absent", async () => {
    const store = {
      stripeProviderPostingSettings: {
        findUnique: async () => null,
        updateMany: async () => ({ count: 0 }),
      },
    };
    expect(await disableStripeProviderPostings(store as never)).toEqual({ enabled: false, payoutsFrom: null });
  });
});

describe("assertPayoutStartOnOrAfterFirstCapture", () => {
  const first = new Date("2026-06-01T00:00:00.000Z");
  function captures(at: Date | null) {
    return {
      memberMoneyEvent: {
        findFirst: async (args: { where: { eventKey: { startsWith: string } } }) => {
          expect(args.where.eventKey).toEqual(exactPrefix(eventKeyPrefixOf(memberMoneyEventKeys.capture)));
          return at ? { effectiveAt: at } : null;
        },
      },
    };
  }

  it("refuses a start before the journal's first capture, and a journal that has none", async () => {
    await expect(assertPayoutStartOnOrAfterFirstCapture(captures(first) as never, new Date("2026-05-01T00:00:00.000Z"))).rejects.toThrow(
      /before the journal's first card capture/,
    );
    await expect(assertPayoutStartOnOrAfterFirstCapture(captures(null) as never, first)).rejects.toThrow(/no card capture yet/);
  });

  it("allows a start on or after that capture", async () => {
    await expect(assertPayoutStartOnOrAfterFirstCapture(captures(first) as never, first)).resolves.toBeUndefined();
    await expect(assertPayoutStartOnOrAfterFirstCapture(captures(first) as never, new Date("2026-07-01T00:00:00.000Z"))).resolves.toBeUndefined();
  });
});
