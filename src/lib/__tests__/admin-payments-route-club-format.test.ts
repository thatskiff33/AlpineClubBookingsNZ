import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

/**
 * `GET /api/admin/payments` words its amount-filter refusal in the CLUB's
 * format, read through `clubFormatValues()` at the route (#5748). The service
 * test hands the schema a format directly, and the MCP test mocks the read as
 * the test format, so neither would notice the route passing a fixed NZD; this
 * one sets a euro club and reads the refusal the route sends.
 */

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  clubFormatValues: vi.fn(),
  listAdminPayments: vi.fn(),
}));

vi.mock("@/lib/session-guards", () => ({ requireAdmin: mocks.requireAdmin }));
vi.mock("@/lib/club-format-server", () => ({ clubFormatValues: mocks.clubFormatValues }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/admin-payments-service", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/admin-payments-service")),
  listAdminPayments: mocks.listAdminPayments,
}));

import { GET } from "@/app/api/admin/payments/route";

async function refusalFor(amountExact: string): Promise<string[] | undefined> {
  const res = await GET(
    new NextRequest(`http://localhost/api/admin/payments?amountExact=${encodeURIComponent(amountExact)}`),
  );
  expect(res.status).toBe(400);
  const body = await res.json();
  return body.details.fieldErrors.amountExact;
}

describe("GET /api/admin/payments: the amount refusal in the club's format (#5748)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireAdmin.mockResolvedValue({ ok: true, session: { user: { id: "admin-1" } } });
  });

  it("names a euro club's own format, not a dollar sign", async () => {
    mocks.clubFormatValues.mockResolvedValue({ currencyCode: "EUR", locale: "de-DE" });
    const [message] = (await refusalFor("125,00 €")) ?? [];
    expect(message).toBe(
      "Enter an amount. For 125,00 €, enter 125.00 — no currency symbol, thousands separator, or leading zero.",
    );
    expect(message).not.toContain("$");
    expect(mocks.clubFormatValues).toHaveBeenCalledTimes(1);
    expect(mocks.listAdminPayments).not.toHaveBeenCalled();
  });

  it("still reads as before for a New Zealand club", async () => {
    mocks.clubFormatValues.mockResolvedValue({ currencyCode: "NZD", locale: "en-NZ" });
    expect(await refusalFor("$125")).toEqual([
      "Enter an amount. For $125.00, enter 125.00 — no currency symbol, thousands separator, or leading zero.",
    ]);
  });
});
