// #4997 PR 2b: the health report's Xero check names what stops Stripe fee and
// payout posting once it is switched on. A read that fails or times out says
// nothing about posting, so it leaves the check ok, as the tax read does.
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  connection: null as { expiresAt: Date } | null,
  tax: vi.fn<() => Promise<{ problems: string[] }>>(async () => ({ problems: [] })),
  posting: vi.fn<() => Promise<{ problems: string[] }>>(async () => ({ problems: [] })),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    $queryRaw: vi.fn(async () => [{ "?column?": 1 }]),
    paymentRecoveryOperation: { count: vi.fn(async () => 0) },
  },
}));
vi.mock("@/lib/stripe-config", () => ({ getOperationalStripeSecretKey: async () => null }));
vi.mock("@/lib/email/internal", () => ({ verifyEmailTransport: async () => undefined }));
vi.mock("@/lib/xero-connection", () => ({ readXeroConnection: async () => h.connection }));
vi.mock("@/lib/xero-tax-health", () => ({ readXeroTaxHealth: h.tax }));
vi.mock("@/lib/stripe-xero-posting-settings", () => ({ readStripeXeroPostingHealth: h.posting }));

import { getDetailedHealthReport } from "@/lib/health-check";

const HELD = "1 Stripe payout or payout return is held because its period is locked in Xero: unlock the period and Retry, or Resolve in Xero, under Admin → Finance → Xero → Xero Operations.";
const UNSET = "Stripe fee and payout posting is on but cannot post until these are set: Stripe supplier contact.";

async function xeroCheck() {
  return (await getDetailedHealthReport()).report.checks.xero;
}

describe("the health report's Xero check: Stripe fee and payout posting (#4997)", () => {
  beforeEach(() => {
    h.connection = { expiresAt: new Date("2026-07-02T00:00:00.000Z") };
    h.tax.mockReset().mockResolvedValue({ problems: [] });
    h.posting.mockReset().mockResolvedValue({ problems: [] });
  });

  it("is ok while the posting reader reports nothing", async () => {
    expect(await xeroCheck()).toMatchObject({ status: "ok" });
    expect(h.posting).toHaveBeenCalledTimes(1);
  });

  it("is an error naming every posting problem", async () => {
    h.posting.mockResolvedValue({ problems: [UNSET, HELD] });
    expect(await xeroCheck()).toMatchObject({ status: "error", error: `${UNSET} ${HELD}` });
  });

  it("stays ok when the posting read fails", async () => {
    h.posting.mockRejectedValue(new Error("connection reset"));
    expect(await xeroCheck()).toMatchObject({ status: "ok" });
  });

  it("stays ok when the posting read times out", async () => {
    vi.useFakeTimers();
    try {
      h.posting.mockReturnValue(new Promise(() => {}));
      const pending = xeroCheck();
      await vi.advanceTimersByTimeAsync(3001);
      expect(await pending).toMatchObject({ status: "ok" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports the tax problem first, without reading posting", async () => {
    h.tax.mockResolvedValue({ problems: ["The GST tax code is archived in Xero."] });
    h.posting.mockResolvedValue({ problems: [HELD] });
    expect(await xeroCheck()).toMatchObject({ status: "error", error: "The GST tax code is archived in Xero." });
    expect(h.posting).not.toHaveBeenCalled();
  });

  it("does not read posting while Xero is not connected", async () => {
    h.connection = null;
    expect(await xeroCheck()).toMatchObject({ status: "error", error: "Not connected" });
    expect(h.posting).not.toHaveBeenCalled();
  });
});
