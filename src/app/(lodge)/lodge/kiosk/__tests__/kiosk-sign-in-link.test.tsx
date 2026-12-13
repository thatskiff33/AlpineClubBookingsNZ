// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderKiosk } from "./helpers/kiosk-harness";

vi.mock("@/components/kiosk-lodge-instructions", () => ({
  KioskLodgeInstructions: () => null,
}));

vi.mock("@/components/club-identity-provider", () => ({
  useClubIdentity: () => ({ hutLeaderLabel: "Hut Leader" }),
}));

describe("KioskPage sign-in link", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("offers a Sign in link back to the kiosk when the access check answers 401", async () => {
    // Every lodge route answers 401: the visitor has no session.
    global.fetch = vi.fn(async () =>
      Response.json({ error: "Unauthorized" }, { status: 401 })
    ) as typeof fetch;

    renderKiosk();

    expect(await screen.findByText("Sign in to view the lodge kiosk.")).toBeVisible();
    // The sign-in return address is the kiosk, so the visitor lands back here.
    expect(screen.getByRole("link", { name: "Sign in" })).toHaveAttribute(
      "href",
      "/login?callbackUrl=%2Flodge%2Fkiosk"
    );
  });
});
