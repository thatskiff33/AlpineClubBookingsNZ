/**
 * Where the GST on Stripe's fee is recorded (#4520, follow-up to #5777).
 * Absent is the default, which keeps the tax on the fee leg. Saving creates
 * the settings row with the postings still off, or updates only this column
 * when the row already exists, and writes the audit row in the same
 * transaction. An unconfirmed save and a save of the current choice write
 * nothing.
 */
import { StripeFeeTaxTreatment } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

type Treatment = "STRIPE_FEES" | "INPUT_GST";
type Row = { id: string; enabled: boolean; payoutsFrom: Date | null; feeTaxTreatment: Treatment };

const state = vi.hoisted(() => ({
  row: null as Row | null,
  audits: [] as Array<{ data: Record<string, unknown> }>,
  updates: [] as Array<Record<string, unknown>>,
  taxRows: [] as unknown[],
  taxThrows: false,
  zoneThrows: false,
}));

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/club-time-zone-runtime", () => ({
  readClubTimeZoneOutsideRequest: async () => {
    if (state.zoneThrows) throw new Error("club time zone unread");
    return "Pacific/Auckland";
  },
}));

import {
  readStripeFeeTaxTreatment,
  saveStripeFeeTaxTreatment,
} from "@/lib/stripe-fee-tax-treatment-settings";
import {
  STRIPE_FEE_TAX_DRAIN_REQUIRED_MESSAGE,
  STRIPE_FEE_TAX_HISTORY_UNREADABLE_MESSAGE,
  STRIPE_FEE_TAX_TREATMENTS,
  STRIPE_FEE_TAX_UNREGISTERED_TODAY_WARNING,
  STRIPE_POSTINGS_ENABLE_DRAIN_REFUSAL,
  stripeFeeTaxTreatmentOn,
  stripePostingsEnableRefusal,
} from "@/lib/stripe-fee-tax-treatment";

const tx = {
  stripeProviderPostingSettings: {
    findUnique: async () => (state.row ? { feeTaxTreatment: state.row.feeTaxTreatment, enabled: state.row.enabled } : null),
    update: async ({ data }: { data: { feeTaxTreatment: Treatment } }) => {
      state.updates.push(data);
      state.row = { ...state.row!, feeTaxTreatment: data.feeTaxTreatment };
    },
    create: async ({ data }: { data: Row }) => {
      state.row = { id: data.id, enabled: data.enabled, payoutsFrom: data.payoutsFrom ?? null, feeTaxTreatment: data.feeTaxTreatment };
    },
  },
  auditLog: {
    create: async (args: { data: Record<string, unknown> }) => {
      state.audits.push(args);
    },
  },
};

const db = {
  stripeProviderPostingSettings: tx.stripeProviderPostingSettings,
  clubTaxSettings: {
    findMany: async () => {
      if (state.taxThrows) throw new Error("tax settings unread");
      return state.taxRows;
    },
  },
  $transaction: async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx),
};

const request = new Request("http://localhost/api/admin/stripe-fee-tax");

beforeEach(() => {
  state.row = null;
  state.taxRows = [];
  state.taxThrows = false;
  state.zoneThrows = false;
  state.audits.splice(0);
  state.updates.splice(0);
});

const unregisteredToday = {
  id: "default",
  gstRegistered: false,
  taxRateBasisPoints: 0,
  xeroTaxType: null,
  effectiveFrom: new Date("2010-10-01T00:00:00.000Z"),
  returnFrequency: null,
  accountingBasis: null,
};

describe("Stripe fee tax treatment", () => {
  it("names the same treatments as the database enum", () => {
    expect(Object.values(StripeFeeTaxTreatment).sort()).toEqual([...STRIPE_FEE_TAX_TREATMENTS].sort());
  });

  it("reads an absent row as tax staying in the fee", async () => {
    expect(await readStripeFeeTaxTreatment(db as never)).toBe("STRIPE_FEES");
  });

  it("saves input GST on a new row without turning postings on, and audits the change", async () => {
    const result = await saveStripeFeeTaxTreatment(db as never, {
      treatment: "INPUT_GST",
      confirmed: true,
      actingMemberId: "member-1",
      request,
    });
    expect(result).toEqual({ changed: true, treatment: "INPUT_GST" });
    expect(state.row).toMatchObject({ id: "default", enabled: false, payoutsFrom: null, feeTaxTreatment: "INPUT_GST" });
    expect(state.audits).toHaveLength(1);
    expect(state.audits[0]!.data).toMatchObject({
      action: "STRIPE_FEE_TAX_TREATMENT_SAVED",
      category: "admin",
      entityType: "StripeProviderPostingSettings",
      entityId: "default",
      actorMemberId: "member-1",
    });
    expect(JSON.stringify(state.audits[0]!.data)).toContain("STRIPE_FEES");
    expect(JSON.stringify(state.audits[0]!.data)).toContain("INPUT_GST");
    expect(await readStripeFeeTaxTreatment(db as never)).toBe("INPUT_GST");
  });

  it("does not turn an enabled switch off, and refuses a save of the current choice", async () => {
    state.row = { id: "default", enabled: true, payoutsFrom: new Date("2026-07-01T00:00:00.000Z"), feeTaxTreatment: "STRIPE_FEES" };
    const saved = await saveStripeFeeTaxTreatment(db as never, {
      treatment: "INPUT_GST",
      confirmed: true,
      previousColourDrained: true,
      actingMemberId: "member-1",
      request,
    });
    expect(saved).toEqual({ changed: true, treatment: "INPUT_GST" });
    expect(state.updates).toEqual([{ feeTaxTreatment: "INPUT_GST" }]);
    expect(state.row).toMatchObject({ enabled: true, feeTaxTreatment: "INPUT_GST" });

    const again = await saveStripeFeeTaxTreatment(db as never, {
      treatment: "INPUT_GST",
      confirmed: true,
      actingMemberId: "member-1",
      request,
    });
    expect(again).toEqual({ changed: false, refused: "unchanged" });
    expect(state.audits).toHaveLength(1);
  });

  it("warns when input GST is saved and the period in force today is not registered", async () => {
    state.taxRows = [unregisteredToday];
    const result = await saveStripeFeeTaxTreatment(db as never, {
      treatment: "INPUT_GST",
      confirmed: true,
      actingMemberId: "member-1",
      request,
    });
    expect(result).toEqual({ changed: true, treatment: "INPUT_GST", warning: STRIPE_FEE_TAX_UNREGISTERED_TODAY_WARNING });
    expect(STRIPE_FEE_TAX_UNREGISTERED_TODAY_WARNING).toContain("A club not registered for GST cannot record input GST here");
  });

  it("does not warn when saving the fee treatment, or when today's period is registered", async () => {
    state.taxRows = [unregisteredToday];
    state.row = { id: "default", enabled: false, payoutsFrom: null, feeTaxTreatment: "INPUT_GST" };
    const back = await saveStripeFeeTaxTreatment(db as never, {
      treatment: "STRIPE_FEES",
      confirmed: true,
      actingMemberId: "member-1",
      request,
    });
    expect(back).toEqual({ changed: true, treatment: "STRIPE_FEES" });

    state.taxRows = [];
    const registered = await saveStripeFeeTaxTreatment(db as never, {
      treatment: "INPUT_GST",
      confirmed: true,
      actingMemberId: "member-1",
      request,
    });
    expect(registered).toEqual({ changed: true, treatment: "INPUT_GST" });
  });

  it("refuses input GST while postings are already on, unless the save confirms the previous version has finished", async () => {
    state.row = { id: "default", enabled: true, payoutsFrom: new Date("2026-07-01T00:00:00.000Z"), feeTaxTreatment: "STRIPE_FEES" };
    const refused = await saveStripeFeeTaxTreatment(db as never, {
      treatment: "INPUT_GST",
      confirmed: true,
      actingMemberId: "member-1",
      request,
    });
    expect(refused).toEqual({ changed: false, refused: "previous-colour-not-drained" });
    expect(state.row.feeTaxTreatment).toBe("STRIPE_FEES");
    expect(state.audits).toEqual([]);
    expect(STRIPE_FEE_TAX_DRAIN_REQUIRED_MESSAGE).toContain("previous version");
  });

  it("does not report a time-zone failure as an unreadable GST history", async () => {
    state.zoneThrows = true;
    await expect(saveStripeFeeTaxTreatment(db as never, {
      treatment: "INPUT_GST",
      confirmed: true,
      actingMemberId: "member-1",
      request,
    })).rejects.toThrow("club time zone unread");
    expect(state.row).toBeNull();
    expect(state.audits).toEqual([]);
  });

  it("refuses input GST when the GST history cannot be read, and writes nothing", async () => {
    state.taxThrows = true;
    const result = await saveStripeFeeTaxTreatment(db as never, {
      treatment: "INPUT_GST",
      confirmed: true,
      actingMemberId: "member-1",
      request,
    });
    expect(result).toEqual({ changed: false, refused: "gst-history-unreadable" });
    expect(state.row).toBeNull();
    expect(state.audits).toEqual([]);
    expect(STRIPE_FEE_TAX_HISTORY_UNREADABLE_MESSAGE).toContain("could not be read");
  });

  it("writes nothing until the adviser confirmation is given", async () => {
    const result = await saveStripeFeeTaxTreatment(db as never, {
      treatment: "INPUT_GST",
      confirmed: false,
      actingMemberId: "member-1",
      request,
    });
    expect(result).toEqual({ changed: false, refused: "unconfirmed" });
    expect(state.row).toBeNull();
    expect(state.audits).toEqual([]);
  });
});

describe("where a fee's tax posts", () => {
  it("keeps input GST for a registered fee date and the fee leg otherwise", () => {
    expect(stripeFeeTaxTreatmentOn("INPUT_GST", true)).toBe("INPUT_GST");
    expect(stripeFeeTaxTreatmentOn("INPUT_GST", false)).toBe("STRIPE_FEES");
    expect(stripeFeeTaxTreatmentOn("STRIPE_FEES", true)).toBe("STRIPE_FEES");
  });

  it("refuses member-money:stripe-postings --enable while input GST is chosen, unless the previous colour has drained", () => {
    expect(stripePostingsEnableRefusal("INPUT_GST", false)).toBe(STRIPE_POSTINGS_ENABLE_DRAIN_REFUSAL);
    expect(stripePostingsEnableRefusal("INPUT_GST", true)).toBeNull();
    expect(stripePostingsEnableRefusal("STRIPE_FEES", false)).toBeNull();
  });
});
