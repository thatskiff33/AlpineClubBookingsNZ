// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@/lib/__tests__/support/club-time-render";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeLoginSecurityPolicy } from "@/lib/password-policy";
import { expectSoundOutline, headingNamesAt } from "@/lib/__tests__/support/heading-outline";

/**
 * The Login & Security heading outline in every state it renders (#5216,
 * `INV-PUB-006`): one h1, and the Password policy, Email sign-in link and
 * Google sign-in cards level 2 under it while their reads load, once they
 * arrive and when they fail. With officer sign-in switched on, a Full Admin
 * also sees the Officer two-factor card and the officers-to-set-up section,
 * both level 2. Real page and cards; only the server reads, the session,
 * `fetch`, the officer sign-in switch and links are faked.
 */

const mocks = vi.hoisted(() => ({ enforced: false }));

vi.mock("@/lib/officer-sign-in-switch", () => ({
  get OFFICER_SIGN_IN_ENFORCED() {
    return mocks.enforced;
  },
}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/club-format-server", () => ({
  clubFormatValues: async () => ({ currencyCode: "NZD", locale: "en-NZ" }),
}));
vi.mock("@/lib/module-settings", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/module-settings");
  return {
    ...actual,
    loadClubModuleSettings: async (format: Parameters<typeof actual.buildClubModuleSettingsPayload>[0]) =>
      actual.buildClubModuleSettingsPayload(format, null),
  };
});
vi.mock("@/lib/login-security-settings", () => ({
  loadLoginSecuritySettings: async () => ({
    policy: normalizeLoginSecurityPolicy(null),
    updatedAt: null,
    updatedByMemberId: null,
  }),
}));
vi.mock("@/lib/google-config", () => ({
  getGoogleSetupState: async () => ({
    clientIdSet: true,
    clientSecretSet: true,
    needsReentry: false,
    verified: true,
  }),
}));
vi.mock("@/lib/auth", () => ({
  auth: async () => ({ user: { id: "admin-1", canLogin: true, accessRoles: ["ADMIN"] } }),
}));
vi.mock("@/lib/officer-two-factor", () => ({
  loadOfficerTwoFactorReport: async () => [],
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

import AdminSecurityPage from "../page";

type State = "loading" | "loaded" | "failed";

/** Each card's own read, by path. */
const READS: Record<string, unknown> = {
  "/api/admin/security/password-policy": {
    policy: normalizeLoginSecurityPolicy(null),
    updatedAt: null,
    updatedByMemberId: null,
  },
  "/api/admin/security/officer-two-factor": {
    officerTwoFactorPolicy: true,
    officerTwoFactorGraceDays: 14,
  },
};

function serve(state: State) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      if (state === "loading") return new Promise<Response>(() => {});
      // #5347: a refused request (4xx) shows the server's sentence; a 5xx shows the card's own.
      if (state === "failed") return Response.json({ error: "The service is unavailable" }, { status: 400 });
      const url = String(input);
      if (!(url in READS)) throw new Error(`Unstubbed fetch in test: ${url}`);
      return Response.json(READS[url]);
    }),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  mocks.enforced = false;
});

const H1 = "Login & Security";
const CARDS = ["Password policy", "Email sign-in link", "Google sign-in"];
const STATES: State[] = ["loading", "loaded", "failed"];

async function settle(state: State) {
  if (state === "loaded") await screen.findByLabelText(/Require an uppercase letter/);
  if (state === "failed") await screen.findByText("The service is unavailable");
}

describe("/admin/security heading outline (#5216)", () => {
  it.each(STATES)("%s", async (state) => {
    serve(state);
    render(await AdminSecurityPage());
    await settle(state);
    expect(headingNamesAt(2)).toEqual(CARDS);
    expectSoundOutline(H1);
  });

  it.each(STATES)("%s, with officer sign-in switched on, for a Full Admin", async (state) => {
    mocks.enforced = true;
    serve(state);
    render(await AdminSecurityPage());
    await settle(state);
    expect(headingNamesAt(2)).toEqual([
      ...CARDS,
      "Officer two-factor",
      "Officers still to set up",
    ]);
    expectSoundOutline(H1);
  });
});
