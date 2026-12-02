// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderKiosk } from "./helpers/kiosk-harness";
import { headingOutline } from "@/lib/__tests__/support/heading-outline";
import {
  buildWeekDateKeys,
  type KioskWeekDaySummary,
} from "../_components/kiosk-week-view";

/*
  #5345 (`INV-PUB-006`): on the real kiosk page, not the component alone, the
  "Lodge Instructions" title is a level-2 heading under the page's one level-1
  heading (the day's date). The other kiosk suites mock the instructions
  component away, so this file renders it for real.
*/

vi.mock("@/components/club-identity-provider", () => ({
  useClubIdentity: () => ({ hutLeaderLabel: "Hut Leader" }),
}));

function buildOpenWeekDays(start: string): KioskWeekDaySummary[] {
  return buildWeekDateKeys(start).map((date) => ({
    date,
    accessible: true as const,
    guestCount: 0,
    arrivingCount: 0,
    departingCount: 0,
    rosterStatus: "no-guests" as const,
  }));
}

describe("kiosk page heading outline (#5345)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("puts the Lodge Instructions h2 under the day's one h1", async () => {
    global.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("/api/lodge/access")) {
        return Response.json({
          tier: "admin",
          dateRange: null,
          canManageRoster: true,
          canMarkAttendance: true,
          canCompleteChores: true,
          lodgeName: "Whakapapa",
        });
      }
      if (url.startsWith("/api/lodge/week?start=")) {
        const start = new URL(url, "http://localhost").searchParams.get("start") ?? "";
        return Response.json({ start, days: buildOpenWeekDays(start) });
      }
      if (url.startsWith("/api/lodge/guests/")) {
        return Response.json({ bookings: [], totalGuests: 0 });
      }
      if (url.startsWith("/api/lodge/roster/")) {
        return Response.json({ assignments: [] });
      }
      if (url.startsWith("/api/lodge/chores/")) {
        return Response.json({ chores: [] });
      }
      return Response.json({});
    }) as typeof fetch;

    renderKiosk();

    await screen.findByRole("heading", { name: "Week View" });
    fireEvent.click(screen.getAllByRole("button", { name: /Open / })[0]);

    const instructionsTitle = await screen.findByRole("heading", {
      level: 2,
      name: /Lodge Instructions/,
    });
    expect(instructionsTitle).toBeVisible();

    const outline = headingOutline();
    const levelOne = outline.filter((entry) => entry.level === 1);
    expect(levelOne).toHaveLength(1);
    const h1Index = outline.indexOf(levelOne[0]);
    const instructionsIndex = outline.findIndex((entry) => entry.name === "Lodge Instructions");
    expect(instructionsIndex).toBeGreaterThan(h1Index);
    expect(outline[instructionsIndex].level).toBe(2);
  });
});
