// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  emptyAdminPermissionMatrix,
  type AdminPermissionMatrix,
} from "@/lib/admin-permissions";
import { expectSoundOutline } from "@/lib/__tests__/support/heading-outline";

/**
 * Subscription Lockout's heading outline in every state it renders (#5216,
 * `INV-PUB-006`): the "Subscription Lockout" h1, and each settings card and
 * the "Who owes a subscription" card a level 2 under it. The page hides a
 * card whose area the officer cannot see, and the rule's preview adds a level
 * 3 with its lists a level 4. The page, the panel and the rule section render
 * for real; only the session, the officer's permissions and the API are
 * answered here.
 */

const officer = vi.hoisted(() => ({
  matrix: null as unknown as AdminPermissionMatrix,
}));

vi.mock("@/lib/auth", () => ({
  auth: vi.fn(async () => ({ user: { id: "officer" } })),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: { member: { findUnique: vi.fn(async () => ({ id: "officer", canLogin: true, accessRoles: [] })) } },
}));
vi.mock("@/lib/admin-permissions", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/admin-permissions")),
  getAdminPermissionMatrix: () => officer.matrix,
}));
vi.mock("next-auth/react", () => ({
  useSession: () => ({
    status: "authenticated",
    data: { user: { id: "officer", adminPermissionMatrix: officer.matrix } },
  }),
}));
vi.mock("next/navigation", () => ({
  redirect: vi.fn(),
  useRouter: () => ({ refresh: vi.fn() }),
}));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

import AdminSubscriptionLockoutPage from "../page";

const LOCKOUT_ENDPOINT = "/api/admin/membership-lockout-settings";

const LOCKOUT = {
  settings: {
    mode: "HARD_BLOCK",
    financialYearEndMonthOverride: null,
    textFallbackEnabled: false,
    useFeeScheduleItemCodes: false,
    requiredTypeAgeRule: "NOT_CHOSEN",
    liabilityAgeSource: "NOT_CHOSEN",
  },
  financialYear: { effectiveMonth: 3 },
  feeScheduleItemCodes: [],
  overlappingCodes: [],
};

const IMPACT = {
  impact: {
    seasonYear: 2026,
    current: { requiredTypeAgeRule: "NOT_CHOSEN", liabilityAgeSource: "NOT_CHOSEN" },
    proposed: { requiredTypeAgeRule: "ALWAYS_OWES", liabilityAgeSource: "SEASON_START" },
    newlyOwing: [{ memberId: "sam", name: "Sam Small", billingChanges: false, accessChanges: true }],
    noLongerOwing: [],
    staleRecords: [],
  },
  invoiceNumbersShown: true,
};

type Answer = () => Response | Promise<Response>;

function serve(lockout: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith(`${LOCKOUT_ENDPOINT}/liability-impact`)) return Response.json(IMPACT);
      if (url === LOCKOUT_ENDPOINT) return lockout();
      if (url.includes("/api/admin/xero/account-mappings")) {
        return Response.json({ subscriptionIncome: { code: "200", itemCode: null } });
      }
      if (url.includes("/api/admin/xero/chart-of-accounts")) {
        return Response.json({ accounts: [{ code: "200", name: "Subscriptions", type: "REVENUE" }] });
      }
      if (url.includes("/api/admin/xero/items")) return Response.json({ items: [] });
      if (url.includes("/api/admin/xero/organisation")) return Response.json({ financialYearEndMonth: 3 });
      if (url.includes("/api/admin/age-tier-settings")) {
        return Response.json({
          settings: [{ tier: "ADULT", label: "Adult", subscriptionRequiredForBooking: true }],
        });
      }
      return Response.json({});
    }),
  );
}

function matrix(overrides: Partial<AdminPermissionMatrix>): AdminPermissionMatrix {
  return { ...emptyAdminPermissionMatrix(), overview: "view", support: "view", ...overrides };
}

async function renderPage(overrides: Partial<AdminPermissionMatrix>) {
  officer.matrix = matrix(overrides);
  render(await AdminSubscriptionLockoutPage());
}

function levelTwoNames() {
  return screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const H1 = "Subscription Lockout";
const RULE = "Who owes a subscription";
const ALL_AREAS = { membership: "edit", finance: "edit", bookings: "edit" } as const;

describe("/admin/membership/subscription-lockout heading outline (#5216)", () => {
  it("while the settings load", async () => {
    serve(() => new Promise<Response>(() => {}));
    await renderPage(ALL_AREAS);
    expect(screen.getByText("Loading settings…")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { level: 2 })).not.toBeInTheDocument();
    expectSoundOutline(H1);
  });

  it.each([
    ["an officer who can edit every area", ALL_AREAS],
    ["a view-only officer", { membership: "view", finance: "view", bookings: "view" }],
  ] as const)("loaded, for %s", async (_who, areas) => {
    serve(() => Response.json(LOCKOUT));
    await renderPage(areas);
    await screen.findByRole("heading", { name: RULE });
    await screen.findByRole("heading", { name: "Age tiers" });
    expect(levelTwoNames()).toEqual([
      "Booking lockout",
      "Financial year",
      "Paid-subscription detection",
      "Age tiers",
      RULE,
    ]);
    expectSoundOutline(H1);
  });

  it("loaded, for an officer with Membership access only", async () => {
    serve(() => Response.json(LOCKOUT));
    await renderPage({ membership: "edit" });
    await screen.findByRole("heading", { name: RULE });
    await screen.findByRole("heading", { name: "Financial year" });
    expect(levelTwoNames()).toEqual(["Booking lockout", "Financial year", RULE]);
    expectSoundOutline(H1);
  });

  it("for an officer without Membership access, who sees no card", async () => {
    serve(() => Response.json(LOCKOUT));
    await renderPage({ finance: "edit", bookings: "edit" });
    expect(screen.queryByRole("heading", { level: 2 })).not.toBeInTheDocument();
    expectSoundOutline(H1);
  });

  it("the settings failed to load", async () => {
    serve(() => Response.json({ error: "Lockout settings are unavailable" }, { status: 500 }));
    await renderPage(ALL_AREAS);
    await screen.findByText("Lockout settings are unavailable");
    expect(screen.queryByRole("heading", { level: 2 })).not.toBeInTheDocument();
    expectSoundOutline(H1);
  });

  it("with the rule's preview open", async () => {
    serve(() => Response.json(LOCKOUT));
    await renderPage(ALL_AREAS);
    fireEvent.click(await screen.findByRole("button", { name: "Choose rule" }));
    fireEvent.click(screen.getByRole("radio", { name: /They still owe/ }));
    fireEvent.click(screen.getByRole("radio", { name: /first day of the season/ }));
    fireEvent.click(screen.getByRole("button", { name: /Preview/ }));
    expect(
      await screen.findByRole("heading", { level: 3, name: "If you save this rule, for the 2026 season" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 4, name: "Would start owing (1)" })).toBeInTheDocument();
    expectSoundOutline(H1);
  });
});
