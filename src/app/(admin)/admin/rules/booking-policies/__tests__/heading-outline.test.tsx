// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
} from "@/lib/__tests__/support/club-time-render";
import type { ReactElement, ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectSoundOutline } from "@/lib/__tests__/support/heading-outline";
import { ClubIdentityProvider } from "@/components/club-identity-provider";
import { clubIdentity } from "@/config/club-identity";
import BookingPoliciesHubPage from "@/app/(admin)/admin/rules/booking-policies/page";
import AdultMemberHostingPage from "@/app/(admin)/admin/rules/booking-policies/adult-member-hosting/page";
import CancellationPolicyPage from "@/app/(admin)/admin/rules/booking-policies/cancellation/page";
import GroupDiscountPage from "@/app/(admin)/admin/rules/booking-policies/group-discount/page";
import MinimumStayPage from "@/app/(admin)/admin/rules/booking-policies/minimum-stay/page";
import BookingPeriodsPage from "@/app/(admin)/admin/rules/booking-policies/periods/page";
import PublicBookingRequestsPage from "@/app/(admin)/admin/rules/booking-policies/public-requests/page";

/**
 * The Booking Policies pages' heading outlines (#5216, `INV-PUB-006`): each
 * page's own h1, every policy card a level 2 under it, and a list row's name a
 * level 3 inside its card. Every page and section renders for real; only the
 * scope picker is swapped for a native select, so a test can open a lodge's
 * partition without driving a Radix menu.
 */

const access = vi.hoisted(() => ({ canEdit: true as boolean | undefined }));
const LODGES = vi.hoisted(() => [
  { id: "lodge-1", name: "Ruapehu Lodge" },
  { id: "lodge-2", name: "Tongariro Lodge" },
]);

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/admin/rules/booking-policies",
}));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => access.canEdit,
}));
// The cancellation page reads the public pages' copy from the database.
vi.mock("@/lib/hold-policy-copy", () => ({
  detectStaleHoldPolicyCopy: async () => [],
  holdCopyTitle: (slug: string) => slug,
}));
vi.mock("@/components/admin/booking-policies/policy-scope-select", () => ({
  usePolicyScopeOptions: (lodgeId: string | null) => ({
    state: lodgeId
      ? { kind: "lodge", lodgeId, lodgeName: LODGES.find((lodge) => lodge.id === lodgeId)?.name ?? null }
      : { kind: "club-wide" },
    lodges: LODGES,
    reload: vi.fn(),
  }),
  isPolicyScopeReady: () => true,
  PolicyScopeSelect: ({
    value,
    onChange,
  }: {
    value: string | null;
    onChange: (lodgeId: string | null) => void;
  }) => (
    <select
      aria-label="Rules for"
      value={value ?? ""}
      onChange={(event) => onChange(event.target.value || null)}
    >
      <option value="">Club-wide rules (default)</option>
      {LODGES.map((lodge) => (
        <option key={lodge.id} value={lodge.id}>
          {lodge.name}
        </option>
      ))}
    </select>
  ),
}));

const RULE = {
  daysBeforeStay: 21,
  refundPercentage: 100,
  creditRefundPercentage: 100,
  fixedFeeCents: 0,
  creditFixedFeeCents: 0,
};

const PERIOD = {
  id: "p1",
  name: "School Holidays",
  startDate: "2026-07-01T00:00:00.000Z",
  endDate: "2026-07-14T00:00:00.000Z",
  nonMemberHoldEnabled: true,
  nonMemberHoldDays: 5,
  cancellationRules: [RULE],
  active: true,
};

const MINIMUM_STAY = {
  id: "m1",
  name: "Winter Saturdays",
  startDate: "2026-07-01T00:00:00.000Z",
  endDate: "2026-09-30T00:00:00.000Z",
  triggerDays: [6],
  minimumNights: 2,
  capacityMode: "HOLD",
  version: 4,
  active: true,
};

const HOSTING = {
  scopeKey: "club-wide",
  lodgeId: null,
  mode: "ADMIN_REVIEW_REQUIRED",
  capacityMode: "HOLD",
  hostScopes: null,
  version: 4,
  configured: true,
  effective: {
    mode: "ADMIN_REVIEW_REQUIRED",
    modeSource: "CLUB_WIDE",
    hostScopes: { sameBooking: true, sameBookingOwner: false },
    hostScopeSource: "BUILT_IN_DEFAULT",
    preview: "Preview sentence.",
  },
};

type Answer = (url: URL) => Response | Promise<Response>;

const loaded: Record<string, Answer> = {
  "/api/admin/booking-policies/periods": () => Response.json([PERIOD]),
  "/api/admin/booking-policies/minimum-stay": () => Response.json([MINIMUM_STAY]),
  "/api/admin/booking-policies/cancellation": (url) =>
    Response.json({
      // A lodge with no override reads back no rules of its own.
      rules: url.searchParams.has("lodgeId") ? [] : [RULE],
      nonMemberHoldEnabled: true,
      nonMemberHoldDays: 7,
    }),
  "/api/admin/booking-policies/group-discount": () =>
    Response.json({ minGroupSize: 6, summerOnly: true, enabled: false, applyToEdits: true, configured: true }),
  "/api/admin/booking-policies/adult-member-hosting": () => Response.json(HOSTING),
  "/api/admin/booking-requests/settings": () =>
    Response.json({
      showPricingToNonMembers: false,
      quoteResponseTtlDays: 14,
      quoteReminderLeadDays: 3,
      attendeeConfirmationLeadDays: 14,
      attendeeConfirmationReminderDays: 3,
    }),
};

const never: Answer = () => new Promise<Response>(() => {});
const down: Answer = () => Response.json({ error: "down" }, { status: 500 });

/** Answers each policy route the way `answer` says; anything else answers `{}`. */
function serve(answer: "loaded" | "loading" | "failed") {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      const url = new URL(String(input), "http://localhost");
      const route = Object.keys(loaded).find((path) => url.pathname.startsWith(path));
      if (!route) return Response.json({});
      if (answer === "loading") return never(url);
      if (answer === "failed") return down(url);
      return loaded[route](url);
    }),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  access.canEdit = true;
});

/** Each sub-page, its h1, and the level-2 card title its loaded state shows. */
const PAGES: [string, () => ReactElement | Promise<ReactElement>, string, RegExp][] = [
  ["Booking Periods", BookingPeriodsPage, "Booking Periods", /^Booking Periods$/],
  ["Minimum Stay", MinimumStayPage, "Minimum Stay", /^Minimum Stay$/],
  ["Cancellation Policy", CancellationPolicyPage, "Cancellation Policy", /^Default Policy/],
  ["Group Discount", GroupDiscountPage, "Group Discount", /^Group Discount$/],
  ["Adult Member Hosting", AdultMemberHostingPage, "Adult Member Hosting", /^Adult Member Hosting$/],
  ["Public Booking Requests", PublicBookingRequestsPage, "Public Booking Requests", /^Indicative Pricing$/],
];

async function renderPage(page: () => ReactElement | Promise<ReactElement>) {
  // The admin layout provides the club's identity; Group Discount reads it.
  render(<ClubIdentityProvider value={clubIdentity}>{await page()}</ClubIdentityProvider>);
}

describe("/admin/rules/booking-policies heading outlines (#5216)", () => {
  it("the hub: one h1, each policy page's link card a level 2", () => {
    render(<BookingPoliciesHubPage />);
    expectSoundOutline("Booking Policies");
    expect(screen.getByRole("heading", { level: 2, name: "Cancellation Policy" })).toBeInTheDocument();
  });

  it.each(PAGES)("%s, loading", async (_name, page, h1) => {
    serve("loading");
    await renderPage(page);
    expectSoundOutline(h1);
  });

  it.each(PAGES.flatMap(([name, page, h1, card]) => [
    [name, "an officer who can edit", true, page, h1, card],
    [name, "a view-only officer", false, page, h1, card],
  ] as const))("%s, loaded, for %s", async (_name, _who, canEdit, page, h1, card) => {
    access.canEdit = canEdit;
    serve("loaded");
    await renderPage(page);
    expect(await screen.findByRole("heading", { level: 2, name: card })).toBeInTheDocument();
    expectSoundOutline(h1);
  });

  it.each(PAGES.filter(([name]) => name !== "Group Discount" && name !== "Public Booking Requests"))(
    "%s, failed to load",
    async (_name, page, h1) => {
      serve("failed");
      await renderPage(page);
      await screen.findByRole("heading", { level: 2, name: /^Could not load/ });
      expectSoundOutline(h1);
    },
  );

  it("a list row's name is a level 3 inside its card", async () => {
    serve("loaded");
    await renderPage(BookingPeriodsPage);
    expect(await screen.findByRole("heading", { level: 3, name: "School Holidays" })).toBeInTheDocument();
    cleanup();
    await renderPage(MinimumStayPage);
    expect(await screen.findByRole("heading", { level: 3, name: "Winter Saturdays" })).toBeInTheDocument();
    expectSoundOutline("Minimum Stay");
  });

  it("Cancellation Policy, a lodge with no override of its own", async () => {
    serve("loaded");
    await renderPage(CancellationPolicyPage);
    await screen.findByRole("heading", { level: 2, name: /^Default Policy/ });
    fireEvent.change(screen.getByLabelText("Rules for"), { target: { value: "lodge-1" } });
    expect(
      await screen.findByRole("heading", { level: 2, name: "Ruapehu Lodge uses the club-wide rules" }),
    ).toBeInTheDocument();
    expectSoundOutline("Cancellation Policy");
  });
});
