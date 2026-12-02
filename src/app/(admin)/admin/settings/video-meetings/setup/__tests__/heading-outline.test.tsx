// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render } from "@/lib/__tests__/support/club-time-render";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getAdminPage } from "@/lib/admin-hubs";
import { MIROTALK_WRITABLE_CREDENTIAL_KEYS } from "@/lib/mirotalk-settings-shared";
import { expectSoundOutline, headingNamesAt } from "@/lib/__tests__/support/heading-outline";

/**
 * The Video meetings setup page's heading outline (#5216, `INV-PUB-006`): one
 * h1, and the Meeting server and Host sign-in cards level 2 under it, before
 * anything is set, once everything is stored, and for an officer who can only
 * view it. The page reads its status on the server and fetches nothing on
 * entry, so there is no loading state. Real page and cards; only the server
 * reads, the session, the edit-access hook and links are faked.
 */

const mocks = vi.hoisted(() => ({
  stored: false,
  accessRoles: ["ADMIN"] as string[],
}));

vi.mock("@/lib/mirotalk-config", () => ({
  getMirotalkConfigurationStatus: async () => {
    const source = mocks.stored ? "database" : "derived";
    const field = (effective: string) => ({ effective, source, problem: null });
    return {
      baseUrl: field("https://meet.example.org"),
      presenter: field("on"),
      tokenLifetime: field("1h"),
      secrets: MIROTALK_WRITABLE_CREDENTIAL_KEYS.map((key) => ({
        key,
        source: mocks.stored ? "database" : "unset",
        version: mocks.stored ? "1" : null,
        updatedAt: mocks.stored ? "2026-06-30T00:00:00.000Z" : null,
        needsReentry: false,
      })),
      tokenMintable: mocks.stored,
    };
  },
  readMirotalkStoredSettings: async () =>
    mocks.stored
      ? {
          baseUrl: "https://meet.example.org",
          presenterEnabled: true,
          tokenLifetime: "1h",
          updatedAt: "2026-06-30T00:00:00.000Z",
        }
      : { baseUrl: null, presenterEnabled: null, tokenLifetime: null, updatedAt: null },
}));
vi.mock("next-auth/react", () => ({
  useSession: () => ({
    status: "authenticated",
    data: { user: { id: "admin-1", canLogin: true, accessRoles: mocks.accessRoles } },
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

import VideoMeetingsSetupPage from "../page";

afterEach(() => {
  cleanup();
  mocks.stored = false;
  mocks.accessRoles = ["ADMIN"];
});

const H1 = getAdminPage("video-meetings-setup").label;
const CARDS = ["Meeting server", "Host sign-in"];

describe("/admin/settings/video-meetings/setup heading outline (#5216)", () => {
  it("before anything is set", async () => {
    render(await VideoMeetingsSetupPage());
    expect(headingNamesAt(2)).toEqual(CARDS);
    expectSoundOutline(H1);
  });

  it("with everything stored", async () => {
    mocks.stored = true;
    render(await VideoMeetingsSetupPage());
    expect(headingNamesAt(2)).toEqual(CARDS);
    expectSoundOutline(H1);
  });

  it("for an officer who is not a Full Admin", async () => {
    mocks.accessRoles = ["USER"];
    render(await VideoMeetingsSetupPage());
    expect(headingNamesAt(2)).toEqual(CARDS);
    expectSoundOutline(H1);
  });
});
