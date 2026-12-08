// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@/lib/__tests__/support/club-time-render";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PRIVACY_RETENTION_SETTINGS } from "@/lib/privacy-retention-shared";
import { expectSoundOutline, headingNamesAt } from "@/lib/__tests__/support/heading-outline";

/**
 * The Privacy & Retention heading outline in every state it renders (#5216,
 * `INV-PUB-006`): the page h1; the Retention settings card and the Dry-run
 * preview section level 2 under it; and, once the preview arrives, each
 * preview group's card level 3 under the preview heading. Real client and
 * cards; only `fetch`, the edit-access hook, the router and links are faked.
 */

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
}));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
}));

import { PrivacyRetentionClient } from "../privacy-retention-client";

const empty = { count: 0, rows: [] };
const PAYLOAD = {
  settings: DEFAULT_PRIVACY_RETENTION_SETTINGS,
  preview: {
    emailLogs: { count: 1, rows: [{ id: "email-1", date: "2023-06-01T00:00:00Z" }] },
    rejectedApplications: empty,
    formerMembers: empty,
    blockedMembers: empty,
    undatedMembers: { count: 1, rows: [{ id: "undated-1", date: null }] },
  },
  clearedBookingDietary: 3,
  pageSize: 25,
  canViewMembership: true,
  formerMemberCandidateCount: 0,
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

const H1 = "Privacy & Retention";
const LEVEL_TWO = ["Retention settings", "Dry-run preview"];

describe("/admin/privacy-retention heading outline (#5216)", () => {
  it("while the settings and preview load", () => {
    serve("loading");
    render(<PrivacyRetentionClient page={1} />);
    expect(screen.getByText("Loading retention settings and preview…")).toBeInTheDocument();
    expect(headingNamesAt(2)).toEqual(LEVEL_TWO);
    expect(headingNamesAt(3)).toEqual([]);
    expectSoundOutline(H1);
  });

  it("loaded, with every preview group", async () => {
    serve("loaded");
    render(<PrivacyRetentionClient page={1} />);
    await screen.findByRole("heading", { level: 3, name: "Email logs to delete (1)" });
    expect(headingNamesAt(2)).toEqual(LEVEL_TWO);
    expect(headingNamesAt(3)).toEqual([
      "Stay dietary notes to clear (3)",
      "Email logs to delete (1)",
      "Rejected applications to delete (0)",
      "Former members to anonymise (0 on this page)",
      "Former members blocked from anonymisation (0 on this page)",
      "Inactive members with no leaving date (1)",
    ]);
    expectSoundOutline(H1);
  });

  it("the settings and preview failed to load", async () => {
    serve("failed");
    render(<PrivacyRetentionClient page={1} />);
    await screen.findByText(/Could not load the retention preview/);
    expect(headingNamesAt(2)).toEqual(LEVEL_TWO);
    expect(headingNamesAt(3)).toEqual([]);
    expectSoundOutline(H1);
  });
});
