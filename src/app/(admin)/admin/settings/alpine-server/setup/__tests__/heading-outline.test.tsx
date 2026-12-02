// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@/lib/__tests__/support/club-time-render";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getAdminPage } from "@/lib/admin-hubs";
import { expectSoundOutline, headingNamesAt } from "@/lib/__tests__/support/heading-outline";

/**
 * The Alpine Central Server setup page's heading outline (#5216,
 * `INV-PUB-006`): one h1, and the Connection and Shared data cards level 2
 * under it, with or without a stored key and while the entry version check
 * is pending, answered or failed. Real page and cards; only the server reads,
 * `fetch`, the session, the edit-access hook and links are faked.
 */

const mocks = vi.hoisted(() => ({ apiKeySet: true }));

vi.mock("@/lib/servernz-config", () => ({
  getServerNzSetupState: async () => ({
    apiKeySet: mocks.apiKeySet,
    apiKeyUpdatedAt: mocks.apiKeySet ? "2026-06-30T00:00:00.000Z" : null,
  }),
}));
vi.mock("@/lib/servernz-settings", () => ({
  serverNzDefaultBaseUrl: () => "https://central.example",
  loadServerNzSettings: async () => ({
    baseUrl: mocks.apiKeySet ? "https://central.example" : null,
    otherLodgesEnabled: mocks.apiKeySet,
    otherLodgesLastUploadAt: null,
    otherLodgesLastDownloadAt: null,
    serverVersion: null,
    serverVersionCheckedAt: null,
  }),
}));
vi.mock("next-auth/react", () => ({
  useSession: () => ({
    status: "authenticated",
    data: { user: { id: "admin-1", canLogin: true, accessRoles: ["ADMIN"] } },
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

import AlpineServerSetupPage from "../page";

type State = "loading" | "loaded" | "failed";

function serve(state: State) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      if (state === "loading") return new Promise<Response>(() => {});
      if (state === "failed") return Response.json({ error: "down" }, { status: 500 });
      return Response.json({
        status: "match",
        serverVersion: "2.6",
        expected: "2.6",
        checkedAt: "2026-07-01T00:00:00.000Z",
        couldNotCheck: false,
        missingBaseUrl: false,
      });
    }),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  mocks.apiKeySet = true;
});

const H1 = getAdminPage("alpine-server-setup").label;
const CARDS = ["Connection", "Shared data"];

describe("/admin/settings/alpine-server/setup heading outline (#5216)", () => {
  it.each<State>(["loading", "loaded", "failed"])(
    "with a stored key, the version check %s",
    async (state) => {
      serve(state);
      render(await AlpineServerSetupPage());
      if (state === "loaded") {
        await vi.waitFor(() =>
          expect(screen.getByTestId("server-version-actual")).toHaveTextContent("2.6"),
        );
      }
      if (state === "failed") await screen.findByTestId("server-version-unchecked");
      expect(headingNamesAt(2)).toEqual(CARDS);
      expectSoundOutline(H1);
    },
  );

  it("with nothing stored yet", async () => {
    mocks.apiKeySet = false;
    serve("loaded");
    render(await AlpineServerSetupPage());
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(headingNamesAt(2)).toEqual(CARDS);
    expectSoundOutline(H1);
  });
});
