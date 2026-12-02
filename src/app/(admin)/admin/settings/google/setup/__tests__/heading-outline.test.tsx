// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@/lib/__tests__/support/club-time-render";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectSoundOutline, headingNamesAt } from "@/lib/__tests__/support/heading-outline";

/**
 * The Google sign-in setup page's heading outline (#5216, `INV-PUB-006`), the
 * integration wizard shell's representative: the page h1 alone while the
 * wizard's context and cursor load; once they arrive, or fail open, the
 * wizard card level 2 under it and the active step's heading level 3 in the
 * card. Real page, wizard and steps; only `fetch`, the session, the
 * edit-access hooks, the router and links are faked.
 */

const mocks = vi.hoisted(() => ({ verified: false }));

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("next-auth/react", () => ({
  useSession: () => ({
    status: "authenticated",
    data: { user: { id: "admin-1", canLogin: true, accessRoles: ["ADMIN"] } },
  }),
}));
vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
  useFullAdminEditAccess: () => true,
}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/admin/settings/google/setup",
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

import GoogleSetupPage from "../page";

type State = "loading" | "loaded" | "failed";

function answer(url: string): unknown {
  if (url.includes("/api/admin/integrations/credentials")) {
    const meta = { set: mocks.verified, setAt: mocks.verified ? "2026-06-30T00:00:00.000Z" : undefined };
    return { credentials: { client_id: meta, client_secret: meta } };
  }
  if (url.includes("/api/admin/integrations/google/status")) {
    return {
      clientIdSet: mocks.verified,
      clientSecretSet: mocks.verified,
      needsReentry: false,
      verified: mocks.verified,
    };
  }
  return { progress: null };
}

function serve(state: State) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (state === "loading") return new Promise<Response>(() => {});
      if (state === "failed") return Response.json({ error: "down" }, { status: 500 });
      if (init?.method === "POST") return Response.json({ ok: true });
      return Response.json(answer(String(input)));
    }),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  mocks.verified = false;
});

const H1 = "Google sign-in setup";

describe("/admin/settings/google/setup heading outline (#5216)", () => {
  it("while the wizard loads", () => {
    serve("loading");
    render(<GoogleSetupPage />);
    expect(headingNamesAt(2)).toEqual([]);
    expectSoundOutline(H1);
  });

  it.each<State>(["loaded", "failed"])("%s, before anything is set", async (state) => {
    serve(state);
    render(<GoogleSetupPage />);
    await screen.findByRole("heading", { level: 3, name: "Create a Google OAuth client" });
    expect(headingNamesAt(2)).toEqual([H1]);
    expect(headingNamesAt(3)).toEqual(["Create a Google OAuth client"]);
    expectSoundOutline(H1);
  });

  it("loaded, once verified", async () => {
    mocks.verified = true;
    serve("loaded");
    render(<GoogleSetupPage />);
    // A fully passed wizard opens on its last step.
    await screen.findByRole("heading", { level: 3, name: "Verify Google sign-in" });
    expect(headingNamesAt(2)).toEqual([H1]);
    expect(headingNamesAt(3)).toEqual(["Verify Google sign-in"]);
    expectSoundOutline(H1);
  });
});
