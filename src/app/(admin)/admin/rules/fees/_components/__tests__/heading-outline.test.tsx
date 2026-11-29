// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { useEffect } from "react";
import { cleanup, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { expectSoundOutline } from "@/lib/__tests__/support/heading-outline";

/**
 * The Fees page's heading outline in every state it renders (#5216,
 * `INV-PUB-006`): the "Fees" h1, then Hut Fees and each finance fee panel —
 * joining, annual membership, subscription category and family billing — a
 * level 2 under it. Both real sections render; only the lodge picker is
 * replaced, settling on the club's one lodge as the real one does.
 */

vi.mock("@/components/lodge-select", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/components/lodge-select");
  return {
    ...actual,
    initialLodgeIdFromLocation: () => null,
    useLodgeOptions: () => ({
      lodges: [{ id: "lodge-a", name: "Lodge A" }],
      loading: false,
      failed: false,
      forbidden: false,
      reload: vi.fn(),
    }),
    LodgeSelect: ({
      lodges,
      value,
      onChange,
    }: {
      lodges: ReadonlyArray<{ id: string; name: string }>;
      value: string | null;
      onChange: (value: string | null) => void;
    }) => {
      useEffect(() => {
        if (!value && lodges[0]) onChange(lodges[0].id);
      }, [lodges, onChange, value]);
      return <div data-testid="lodge-select" />;
    },
  };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { FeesPageClient } from "../fees-page-client";

const FINANCE_FEES = {
  canEdit: true,
  familyBillingMode: "BILL_FAMILY_VIA_BILLING_MEMBER",
  defaultInvoiceAccountCode: "203",
  membershipTypes: [{
    id: "type-1", key: "FULL", name: "Full", isActive: true,
    annualFees: [{ id: "fee-1", ageTier: null, amountCents: 10000, effectiveFrom: "2026-01-01", effectiveTo: null, billingBasis: "PER_MEMBER", prorationRule: "NONE" }],
    joiningFees: [],
  }],
  familyGroups: [{ id: "family-1", name: "Ngata whānau", billingMemberId: null, billingException: false, members: [] }],
  subscriptionCategories: [],
};

const SEASON = {
  id: "season-1",
  name: "Winter 2026",
  type: "WINTER",
  startDate: "2026-06-01T00:00:00.000Z",
  endDate: "2026-09-30T00:00:00.000Z",
  active: true,
  flatWholeLodgeNightCents: null,
  membershipTypeRates: [],
};

type Answer = () => Response | Promise<Response>;

function serve(finance: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("/api/admin/age-tier-settings")) return Response.json({ settings: [] });
      if (url.startsWith("/api/admin/membership-types")) {
        return Response.json({
          membershipTypes: [
            { id: "type-1", key: "FULL", name: "Full", bookingBehavior: "MEMBER_RATE", ageGroupsApply: false, isActive: true },
          ],
        });
      }
      if (url.startsWith("/api/admin/seasons")) return Response.json([SEASON]);
      if (url.includes("chart-of-accounts")) return Response.json({ accounts: [] });
      if (url.includes("/admin/xero/items")) return Response.json({ items: [] });
      return finance();
    }),
  );
}

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("/admin/rules/fees heading outline (#5216)", () => {
  it("loading", () => {
    serve(() => new Promise<Response>(() => {}));
    render(<FeesPageClient hutFeesCanEdit financeCanEdit />);
    expectSoundOutline("Fees");
  });

  it.each([
    ["an officer who can edit both", true],
    ["a view-only officer", false],
  ])("loaded, for %s", async (_who, canEdit) => {
    serve(() => Response.json({ ...FINANCE_FEES, canEdit }));
    render(<FeesPageClient hutFeesCanEdit={canEdit} financeCanEdit={canEdit} />);

    for (const name of ["Joining fees", "Annual membership fees", "Family billing members"]) {
      expect(await screen.findByRole("heading", { level: 2, name })).toBeInTheDocument();
    }
    await screen.findByRole("heading", { level: 3, name: /Winter 2026/ });
    expectSoundOutline("Fees");
  });

  it("the finance fees failed to load", async () => {
    serve(() => Response.json({ error: "down" }, { status: 500 }));
    render(<FeesPageClient hutFeesCanEdit financeCanEdit />);
    await screen.findAllByText(/down|Failed to load fee configuration/);
    expectSoundOutline("Fees");
  });
});
