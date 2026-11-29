// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdminPermissionMatrix } from "@/lib/admin-permissions";
import { expectSoundOutline } from "@/lib/__tests__/support/heading-outline";

/**
 * Promo Codes' heading outline in every state it renders (#5216,
 * `INV-PUB-006`): the "Promo Codes" h1 (sr-only while the list loads), each
 * code's card and the add/edit form a level 2 under it, the form's "Usage
 * limits" a level 3 inside it. The redemptions report replaces the page, so its
 * h1 is the code; its stat tiles are labels over figures, not headings.
 */

vi.mock("@/components/lodge-select", async (importOriginal) => ({
  ...((await importOriginal()) as object),
  useLodgeOptions: () => ({
    lodges: [{ id: "lodge-a", name: "Lodge A" }],
    loading: false,
    failed: false,
    forbidden: false,
    reload: vi.fn(),
  }),
}));

import { PromoCodesPageClient } from "../promo-codes-page-client";

const MATRIX = (bookings: "edit" | "view"): AdminPermissionMatrix => ({
  overview: "edit",
  bookings,
  membership: "edit",
  finance: "edit",
  lodge: "edit",
  content: "edit",
  support: "edit",
});

function promo(overrides: Record<string, unknown> = {}) {
  return {
    id: "promo-1",
    code: "WINTER20",
    description: null,
    type: "PERCENTAGE",
    valueCents: null,
    percentOff: 20,
    freeNightsPerIndividual: null,
    lifetimeFreeNightsCap: null,
    fixedNightlyPriceCents: null,
    fixedNightlyMode: null,
    maxNightlyValueCents: null,
    maxGuestsPerBooking: null,
    maxRedemptionsTotal: null,
    maxUniqueMembersTotal: null,
    maxUsesPerMember: null,
    currentRedemptions: 0,
    validFrom: null,
    validUntil: null,
    bookingStartFrom: null,
    bookingStartUntil: null,
    membersOnly: false,
    memberGuestsOnly: false,
    assignedMembersOnlyOwnNights: null,
    xeroItemCode: null,
    xeroAccountCode: null,
    active: true,
    archivedAt: null,
    createdAt: "2026-06-01T00:00:00.000Z",
    redemptions: [],
    totalRedemptionCount: 0,
    benefitFreeRedemptionCount: 0,
    assignments: [],
    lodgeIds: [],
    ...overrides,
  };
}

const REDEMPTIONS_REPORT = {
  code: {
    id: "promo-1",
    code: "WINTER20",
    description: "Winter discount",
    type: "PERCENTAGE",
    active: true,
    archived: false,
    internal: false,
    capUsage: { redemptions: 0, uniqueMembers: 0 },
    caps: {
      maxRedemptionsTotal: null,
      maxUniqueMembersTotal: null,
      maxUsesPerMember: null,
      lifetimeFreeNightsCap: null,
    },
  },
  totals: {
    all: { redemptions: 0, uniqueMembers: 0, discountCents: 0, freeNightsUsed: 0, benefitFreeRedemptions: 0 },
    filtered: { redemptions: 0, uniqueMembers: 0, discountCents: 0, freeNightsUsed: 0, benefitFreeRedemptions: 0 },
  },
  pagination: { page: 1, pageSize: 50, total: 0 },
  rows: [],
};

type Answer = () => Response | Promise<Response>;

function serve(list: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/admin/promo-codes") return list();
      if (url === "/api/admin/promo-codes?archived=true") {
        return Response.json([promo({ id: "promo-2", code: "SUMMER10", active: false, archivedAt: "2026-05-01T00:00:00.000Z" })]);
      }
      if (url.includes("/redemptions")) return Response.json(REDEMPTIONS_REPORT);
      return Response.json([]);
    }),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const H1 = "Promo Codes";

describe("/admin/rules/promo-codes heading outline (#5216)", () => {
  it("loading", () => {
    serve(() => new Promise<Response>(() => {}));
    render(<PromoCodesPageClient permissionMatrix={MATRIX("edit")} />);
    expectSoundOutline(H1);
  });

  it.each([
    ["an officer who can edit", "edit"],
    ["a view-only officer", "view"],
  ] as const)("loaded, with a code and the archived list open, for %s", async (_who, bookings) => {
    serve(() => Response.json([promo()]));
    render(<PromoCodesPageClient permissionMatrix={MATRIX(bookings)} />);
    await screen.findByRole("heading", { level: 2, name: "WINTER20" });
    fireEvent.click(screen.getByRole("button", { name: /Archived Promo Codes/ }));
    await screen.findByRole("heading", { level: 2, name: "SUMMER10" });
    expectSoundOutline(H1);
  });

  it("empty", async () => {
    serve(() => Response.json([]));
    render(<PromoCodesPageClient permissionMatrix={MATRIX("edit")} />);
    await screen.findByText(/No promo codes yet/);
    expectSoundOutline(H1);
  });

  it("the list failed to load", async () => {
    serve(() => Response.json({ error: "down" }, { status: 500 }));
    render(<PromoCodesPageClient permissionMatrix={MATRIX("edit")} />);
    await screen.findAllByText("Failed to fetch promo codes");
    expectSoundOutline(H1);
  });

  it("the add form open", async () => {
    serve(() => Response.json([promo()]));
    render(<PromoCodesPageClient permissionMatrix={MATRIX("edit")} />);
    fireEvent.click(await screen.findByRole("button", { name: "Add Promo Code" }));
    expect(screen.getByRole("heading", { level: 2, name: "New Promo Code" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 3, name: "Usage limits" })).toBeInTheDocument();
    expectSoundOutline(H1);
  });

  it("the redemptions report", async () => {
    serve(() => Response.json([promo()]));
    render(<PromoCodesPageClient permissionMatrix={MATRIX("edit")} />);
    await screen.findByRole("heading", { level: 2, name: "WINTER20" });
    fireEvent.click(screen.getByRole("button", { name: "Redemptions" }));
    await screen.findByText("Members who applied it");
    expectSoundOutline("WINTER20");
    expect(screen.queryByRole("heading", { name: "Members who applied it" })).toBeNull();
  });
});
