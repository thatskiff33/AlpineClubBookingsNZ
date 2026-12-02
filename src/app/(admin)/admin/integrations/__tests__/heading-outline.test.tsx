// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@/lib/__tests__/support/club-time-render";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MODULE_KEYS } from "@/config/modules";
import { getAdminPage } from "@/lib/admin-hubs";
import { expectSoundOutline, headingNamesAt } from "@/lib/__tests__/support/heading-outline";

/**
 * The Integrations hub's heading outline (#5216, `INV-PUB-006`): one h1, and
 * each setup card level 2 under it. With the analytics module on, the Google
 * Analytics card joins the grid at level 2 while its settings load, once they
 * arrive and when they fail. Real page and cards; only the server reads,
 * `fetch`, the edit-access hook and links are faked.
 */

const mocks = vi.hoisted(() => ({ analytics: false }));

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/module-settings", () => ({
  loadEffectiveModuleFlags: async () => ({
    ...Object.fromEntries(MODULE_KEYS.map((key) => [key, true])),
    analytics: mocks.analytics,
  }),
}));
vi.mock("@/lib/integration-credentials", () => ({
  getIntegrationsNeedingReentry: async () => [],
}));
vi.mock("@/app/(admin)/admin/settings/setup/permission-matrix", () => ({
  loadAdminSetupPermissionMatrix: async () => ({
    overview: "edit",
    bookings: "edit",
    membership: "edit",
    finance: "edit",
    lodge: "edit",
    content: "edit",
    support: "edit",
  }),
}));
vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
}));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

import IntegrationsHubPage from "../page";

const ANALYTICS_PAYLOAD = {
  settings: {
    measurementId: "G-TEST123",
    consentBannerEnabled: true,
    bannerMessage: "We use analytics.",
    consentRevision: 1,
  },
  status: "configured_with_banner",
  defaultBannerMessage: "We use analytics.",
  privacyPolicy: { exists: true, published: true, publicPath: "/privacy" },
};

type State = "loading" | "loaded" | "failed";

function serve(state: State) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      if (state === "loading") return new Promise<Response>(() => {});
      if (state === "failed") return Response.json({ error: "down" }, { status: 500 });
      return Response.json(ANALYTICS_PAYLOAD);
    }),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  mocks.analytics = false;
});

const SETUP_CARDS = [
  "xero-setup",
  "stripe-setup",
  "google-setup",
  "backups-setup",
  "ai-assistant",
  "video-meetings-setup",
  "alpine-server-setup",
].map((id) => getAdminPage(id as Parameters<typeof getAdminPage>[0]).label);

describe("/admin/integrations heading outline (#5216)", () => {
  it("with the analytics module off", async () => {
    serve("loaded");
    render(await IntegrationsHubPage());
    expect(headingNamesAt(2)).toEqual(SETUP_CARDS);
    expectSoundOutline("Integrations");
  });

  it.each<State>(["loading", "loaded", "failed"])(
    "with the analytics module on, its settings %s",
    async (state) => {
      mocks.analytics = true;
      serve(state);
      render(await IntegrationsHubPage());
      if (state === "loaded") await screen.findByText("Configured with consent banner");
      // A failed read shows its error inside the closed settings dialog; the
      // card itself settles with no status chip.
      if (state === "failed") {
        await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
        expect(screen.queryByTestId("analytics-integration-status")).not.toBeInTheDocument();
      }
      expect(headingNamesAt(2)).toEqual([...SETUP_CARDS, "Google Analytics"]);
      expectSoundOutline("Integrations");
    },
  );
});
