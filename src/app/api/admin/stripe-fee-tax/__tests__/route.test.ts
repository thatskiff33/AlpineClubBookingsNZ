/**
 * Saving Stripe fee GST (#4520): an unreadable GST history and a save of
 * input GST while recording is already on are named refusals, not a 500.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const save = vi.hoisted(() => vi.fn());

vi.mock("@/lib/session-guards", () => ({
  requireAdmin: async () => ({ ok: true, session: { user: { id: "member-1" } } }),
}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/stripe-fee-tax-treatment-settings", () => ({
  readStripeFeeTaxTreatment: async () => "STRIPE_FEES",
  saveStripeFeeTaxTreatment: (...args: unknown[]) => save(...args),
  STRIPE_FEE_TAX_UNCHANGED_MESSAGE: "unchanged",
  STRIPE_FEE_TAX_UNCONFIRMED_MESSAGE: "unconfirmed",
}));

import { PUT } from "@/app/api/admin/stripe-fee-tax/route";
import {
  STRIPE_FEE_TAX_DRAIN_REQUIRED_MESSAGE,
  STRIPE_FEE_TAX_HISTORY_UNREADABLE_MESSAGE,
} from "@/lib/stripe-fee-tax-treatment";

function put(body: unknown) {
  return new Request("http://localhost/api/admin/stripe-fee-tax", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  save.mockReset();
});

describe("PUT /api/admin/stripe-fee-tax", () => {
  it("names an unreadable GST history instead of throwing", async () => {
    save.mockResolvedValue({ changed: false, refused: "gst-history-unreadable" });
    const response = await PUT(put({ treatment: "INPUT_GST", confirmed: true }));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: STRIPE_FEE_TAX_HISTORY_UNREADABLE_MESSAGE });
  });

  it("names the drain confirmation when recording is already on", async () => {
    save.mockResolvedValue({ changed: false, refused: "previous-colour-not-drained" });
    const response = await PUT(put({ treatment: "INPUT_GST", confirmed: true }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: STRIPE_FEE_TAX_DRAIN_REQUIRED_MESSAGE });
  });
});
