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

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import {
  readStripeFeeTaxTreatment,
  saveStripeFeeTaxTreatment,
} from "@/lib/stripe-fee-tax-treatment-settings";
import { STRIPE_FEE_TAX_TREATMENTS } from "@/lib/stripe-fee-tax-treatment";

type Treatment = "STRIPE_FEES" | "INPUT_GST";
type Row = { id: string; enabled: boolean; payoutsFrom: Date | null; feeTaxTreatment: Treatment };

const state = vi.hoisted(() => ({
  row: null as Row | null,
  audits: [] as Array<{ data: Record<string, unknown> }>,
  updates: [] as Array<Record<string, unknown>>,
}));

const tx = {
  stripeProviderPostingSettings: {
    findUnique: async () => (state.row ? { feeTaxTreatment: state.row.feeTaxTreatment } : null),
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
  $transaction: async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx),
};

const request = new Request("http://localhost/api/admin/stripe-fee-tax");

beforeEach(() => {
  state.row = null;
  state.audits.splice(0);
  state.updates.splice(0);
});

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
