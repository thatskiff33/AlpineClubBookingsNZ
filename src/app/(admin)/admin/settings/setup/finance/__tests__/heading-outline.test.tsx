// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MODULE_KEYS } from "@/config/modules";
import { getAdminPage } from "@/lib/admin-hubs";
import { expectSoundOutline, headingNamesAt } from "@/lib/__tests__/support/heading-outline";
import { financeSetupLinks } from "../../hub-cards";

/**
 * The Finance Setup heading outline (#5216, `INV-PUB-006`): one h1, its link
 * cards level 2, and the Report mappings section h2 whose accordion header
 * is the level-3 "Finance Report Mappings". Expanded, the panel's own card
 * title repeats that name and is classified "none", so it never adds a second
 * heading of the same name, while the panel loads or when it fails. Real page,
 * cards and panel; only the server reads, `fetch`, the edit-access hook and
 * links are faked.
 */

const mocks = vi.hoisted(() => ({ finance: "edit" as "edit" | "none" }));

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/module-settings", () => ({
  loadEffectiveModuleFlags: async () =>
    Object.fromEntries(MODULE_KEYS.map((key) => [key, true])),
}));
vi.mock("@/app/(admin)/admin/settings/setup/permission-matrix", () => ({
  loadAdminSetupPermissionMatrix: async () => ({
    overview: "edit",
    bookings: "edit",
    membership: "edit",
    finance: mocks.finance,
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

import FinanceSetupPage from "../page";

type State = "loading" | "failed";

function serve(state: State) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      if (state === "loading") return new Promise<Response>(() => {});
      return Response.json({ error: "The service is unavailable" }, { status: 500 });
    }),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  mocks.finance = "edit";
});

const H1 = getAdminPage("setup-finance").label;
const PANEL = "Finance Report Mappings";
const LINK_CARDS = financeSetupLinks.map((link) => link.title);

describe("/admin/settings/setup/finance heading outline (#5216)", () => {
  it("with the report mappings collapsed", async () => {
    serve("loading");
    render(await FinanceSetupPage());
    expect(headingNamesAt(2)).toEqual([...LINK_CARDS, "Report mappings"]);
    expect(headingNamesAt(3)).toEqual([PANEL]);
    expectSoundOutline(H1);
  });

  it.each<State>(["loading", "failed"])(
    "with the report mappings expanded, the panel %s",
    async (state) => {
      serve(state);
      render(await FinanceSetupPage());
      fireEvent.click(screen.getByRole("button", { name: PANEL }));
      if (state === "failed") {
        // A 5xx shows the panel's own message, not the server's text (#5347).
        await screen.findByText("Failed to load finance mappings");
      }
      // The accordion header and the panel's card both carry the name; only
      // the header is a heading.
      expect(screen.getAllByText(PANEL)).toHaveLength(2);
      expect(screen.getAllByRole("heading", { name: PANEL })).toHaveLength(1);
      expect(headingNamesAt(2)).toEqual([...LINK_CARDS, "Report mappings"]);
      expect(headingNamesAt(3)).toEqual([PANEL]);
      expectSoundOutline(H1);
    },
  );

  it("for an officer without finance access", async () => {
    mocks.finance = "none";
    serve("loading");
    render(await FinanceSetupPage());
    expect(screen.getByText(/Finance setup pages are not available/)).toBeInTheDocument();
    expect(headingNamesAt(2)).toEqual([]);
    expectSoundOutline(H1);
  });
});
