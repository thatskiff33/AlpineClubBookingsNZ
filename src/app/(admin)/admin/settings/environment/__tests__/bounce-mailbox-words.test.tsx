// @vitest-environment jsdom

/**
 * ALP-1181 (INV-INT-057): Environment Safety tells an operator the whole of what
 * a copy does not do, so it names the bounce mailbox in both places that list
 * it: the page's own words, and the panel's warning before the override changes.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next-auth/react", () => ({ useSession: () => ({ data: { user: {} } }) }));
vi.mock("@/hooks/use-effective-is-full-admin", () => ({ useEffectiveIsFullAdmin: () => true }));

import EnvironmentSafetyPage from "../page";

function stubState(overrideOn: boolean) {
  const state = {
    role: "NON_PRODUCTION",
    decidedBy: overrideOn ? "database-safer-override" : "deployment-declaration",
    declaration: { kind: "non-production", raw: "non-production" },
    override: { on: overrideOn, readable: true, updatedAt: null, updatedByName: null },
    withheldEmail: { available: true, count: 0, mostRecentAt: null, captureInProduction: 0 },
    xeroContactContainment: { available: false },
    notes: [],
  };
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ state })));
}

beforeEach(() => stubState(false));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Environment Safety and the bounce mailbox (ALP-1181)", () => {
  it("says on the page that neither a copy nor an undeclared site reads it", async () => {
    render(<EnvironmentSafetyPage />);
    await screen.findByRole("button", { name: "Switch the override on" });
    const words = screen.getByText(/^A copy does not read the club.s bounce mailbox either/);
    expect(words).toHaveTextContent("Nor does an installation that nothing has declared.");
  });

  it("says so before the override is switched on", async () => {
    render(<EnvironmentSafetyPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Switch the override on" }));
    expect(screen.getByText(/^A copy sends no email to members and does not read the club's bounce mailbox/)).toBeInTheDocument();
  });

  it("says so before the override is switched off, for a site that then has no setting", async () => {
    stubState(true);
    render(<EnvironmentSafetyPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Switch the override off" }));
    expect(screen.getByText(/^The decision goes back.*does not read the club's bounce mailbox\.$/)).toBeInTheDocument();
  });
});
