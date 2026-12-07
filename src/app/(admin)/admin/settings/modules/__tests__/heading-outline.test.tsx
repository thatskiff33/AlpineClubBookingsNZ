// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@/lib/__tests__/support/club-time-render";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MODULE_KEYS, type ModuleSettingsValues } from "@/config/modules";
import { getAdminPage } from "@/lib/admin-hubs";
import { expectSoundOutline, headingNamesAt } from "@/lib/__tests__/support/heading-outline";

/**
 * The Modules heading outline in every state it renders (#5216,
 * `INV-PUB-006`): a visually hidden h1 over the spinner while the modules
 * load, the page h1 with one level-2 card per module once they arrive, and
 * the page h1 over the error and no cards when the read fails. Real page and
 * cards; only `fetch`, the session, the router and links are faked.
 */

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
}));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock("next-auth/react", () => ({
  useSession: () => ({
    status: "authenticated",
    data: {
      user: {
        id: "admin-1",
        adminPermissionMatrix: {
          overview: "edit",
          bookings: "edit",
          membership: "edit",
          finance: "edit",
          lodge: "edit",
          content: "edit",
          support: "edit",
        },
      },
    },
  }),
}));

import AdminModulesPage from "../page";

const H1 = getAdminPage("modules").label;
const settings = Object.fromEntries(MODULE_KEYS.map((key) => [key, true])) as ModuleSettingsValues;

function moduleStatus(index: number, label: string) {
  return {
    key: MODULE_KEYS[index],
    label,
    description: `${label} description.`,
    adminEnabled: true,
    effectiveEnabled: true,
    readiness: { status: "ready", message: `${label} is enabled.`, dependencies: [] },
  };
}

const PAYLOAD = {
  settings,
  modules: [moduleStatus(0, "First module"), moduleStatus(1, "Second module")],
  updatedAt: null,
  updatedByMemberId: null,
};

type State = "loading" | "loaded" | "failed";

function serve(state: State) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      if (state === "loading") return new Promise<Response>(() => {});
      if (state === "failed") return Response.json({ error: "down" }, { status: 500 });
      return Response.json(PAYLOAD);
    }),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("/admin/modules heading outline (#5216)", () => {
  it("while the modules load", () => {
    serve("loading");
    render(<AdminModulesPage />);
    expect(screen.getByRole("heading", { level: 1 })).toHaveClass("sr-only");
    expect(headingNamesAt(2)).toEqual([]);
    expectSoundOutline(H1);
  });

  it("loaded", async () => {
    serve("loaded");
    render(<AdminModulesPage />);
    await screen.findByRole("heading", { level: 2, name: "First module" });
    expect(headingNamesAt(2)).toEqual(["First module", "Second module"]);
    expectSoundOutline(H1);
  });

  it("the modules failed to load", async () => {
    serve("failed");
    render(<AdminModulesPage />);
    await screen.findByRole("alert");
    expect(screen.getByRole("heading", { level: 1 })).not.toHaveClass("sr-only");
    expect(headingNamesAt(2)).toEqual([]);
    expectSoundOutline(H1);
  });
});
