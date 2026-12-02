// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@/lib/__tests__/support/club-time-render";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClubIdentityProvider } from "@/components/club-identity-provider";
import { clubIdentity } from "@/config/club-identity";
import { MODULE_KEYS } from "@/config/modules";
import type { FeatureFlags } from "@/config/schema";
import { getAdminPage } from "@/lib/admin-hubs";
import { expectSoundOutline, headingNamesAt } from "@/lib/__tests__/support/heading-outline";
import { setupHubCards } from "../hub-cards";

/**
 * The Setup page's heading outline in every state it renders (#5216,
 * `INV-PUB-006`): the page h1 alone while readiness loads or when it fails;
 * once it arrives, the Setup hubs section h2 with its hub cards level 3, the
 * Lodge settings card level 2, and the readiness checks' h2s with each check
 * card level 3 under its category. Real client and cards; only `fetch`, the
 * edit-access hook, the router and links are faked.
 */

vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/admin/settings/setup",
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

import { SetupPageClient } from "../setup-page-client";

const SETUP = {
  readiness: {
    status: "warning",
    summary: { total: 1, complete: 0, warning: 1, blocked: 0, skipped: 0 },
    categories: [
      {
        id: "providers",
        title: "Providers",
        description: "Provider connections.",
        status: "warning",
        checks: [
          {
            id: "smtp",
            title: "Email delivery",
            description: "Outgoing email.",
            status: "warning",
            required: false,
            message: "Email delivery was not checked.",
            details: [],
            progress: "open",
            action: { type: "provider-test", provider: "smtp", label: "Test email" },
          },
        ],
      },
    ],
    generatedAt: "2026-07-01T00:00:00.000Z",
  },
  progress: { completedStepIds: [], skippedStepIds: [], completedAt: null, completedByMemberId: null },
};

/** Each read by path prefix; the longest matching prefix wins. */
const READS: Record<string, unknown> = {
  "/api/admin/setup": SETUP,
  "/api/admin/lodges": {
    lodges: [{ id: "lodge-1", name: "Ruapehu Lodge", slug: "ruapehu", active: true }],
  },
  "/api/admin/lodge-settings": {
    capacity: 30,
    clubConfigCapacity: 30,
    hutLeaderLookaheadDays: 14,
    schoolGroupSoftCap: 20,
  },
};

type State = "loading" | "loaded" | "failed";

function serve(state: State) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      if (state === "loading") return new Promise<Response>(() => {});
      if (state === "failed") {
        return Response.json({ error: "The service is unavailable" }, { status: 500 });
      }
      const url = String(input);
      const key = Object.keys(READS)
        .filter((prefix) => url.startsWith(prefix))
        .sort((a, b) => b.length - a.length)[0];
      if (!key) throw new Error(`Unstubbed fetch in test: ${url}`);
      return Response.json(READS[key]);
    }),
  );
}

const ALL_ON = Object.fromEntries(MODULE_KEYS.map((key) => [key, true])) as FeatureFlags;
const FULL_MATRIX = {
  overview: "edit",
  bookings: "edit",
  membership: "edit",
  finance: "edit",
  lodge: "edit",
  content: "edit",
  support: "edit",
} as const;

function renderSetup() {
  render(
    <ClubIdentityProvider value={clubIdentity}>
      <SetupPageClient permissionMatrix={FULL_MATRIX} features={ALL_ON} />
    </ClubIdentityProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const H1 = getAdminPage("setup").label;

describe("/admin/settings/setup heading outline (#5216)", () => {
  it("while readiness loads", () => {
    serve("loading");
    renderSetup();
    expect(screen.getByText("Loading setup readiness")).toBeInTheDocument();
    expect(headingNamesAt(2)).toEqual([]);
    expectSoundOutline(H1);
  });

  it("loaded", async () => {
    serve("loaded");
    renderSetup();
    await screen.findByRole("heading", { level: 3, name: "Email delivery" });
    expect(headingNamesAt(2)).toEqual([
      "Setup hubs",
      "Lodge settings",
      "Readiness checks",
      "Providers",
    ]);
    expect(headingNamesAt(3)).toEqual([
      ...setupHubCards.map((card) => card.title),
      "Email delivery",
    ]);
    expectSoundOutline(H1);
  });

  it("readiness failed to load", async () => {
    serve("failed");
    renderSetup();
    await screen.findByText("The service is unavailable");
    expect(headingNamesAt(2)).toEqual([]);
    expectSoundOutline(H1);
  });
});
