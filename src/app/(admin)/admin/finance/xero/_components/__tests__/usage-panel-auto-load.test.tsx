// @vitest-environment jsdom

/**
 * The Xero API Budget panel's automatic load runs once per opening (#5276).
 *
 * Before the shared `useAutoLoadOncePerOpening` latch, the effect re-fired each
 * time `loading` settled, so a failing read was requested over and over and its
 * error flickered in and out — the loop #5203 fixed for Account Mappings.
 */

import { act, fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockFetchJson = vi.fn();
vi.mock("../api", () => ({
  fetchJson: (...a: unknown[]) => mockFetchJson(...a),
  postJson: vi.fn(),
}));

import { UsagePanel } from "../usage-panel";
import type { XeroUsageSummary } from "../types";

const USAGE_URL = "/api/admin/xero/usage";

function usageRequests(): number {
  return mockFetchJson.mock.calls.filter(([url]) => String(url).startsWith(USAGE_URL)).length;
}

function panel(open: boolean, connected = true, refreshToken = 0) {
  return <UsagePanel connected={connected} open={open} onToggle={() => {}} refreshToken={refreshToken} />;
}

const USAGE: XeroUsageSummary = {
  budget: { limit: 5000, thresholds: [] },
  today: {
    usageDate: "2026-07-01", totalCalls: 12, successfulCalls: 12, failedCalls: 0,
    dayRateLimitHits: 0, minuteRateLimitHits: 0, lastRateLimitCategory: null, lastRateLimitAt: null,
    usagePercent: 0, budgetStatus: "healthy",
  },
  byOperation: [], topWorkflows: [], recentFailures: [], lastDailyLimitEvent: null,
};

// Let any effect re-run that a settled load would trigger get its chance.
async function settle() {
  for (let i = 0; i < 5; i += 1) await act(async () => {});
}

describe("UsagePanel — auto-load runs once per opening (#5276)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFetchJson.mockRejectedValue(new Error("Xero usage is unreachable"));
  });

  it("a failed load is requested once and stays shown until the admin retries", async () => {
    render(panel(true));

    await screen.findByText("Xero usage is unreachable");
    await settle();
    expect(usageRequests()).toBe(1);

    fireEvent.click(screen.getByRole("button", { name: "Refresh Usage" }));
    await waitFor(() => expect(usageRequests()).toBe(2));
    await screen.findByText("Xero usage is unreachable");
    await settle();
    // The pressed retry's failure is requested once and shown once.
    expect(usageRequests()).toBe(2);
    expect(screen.getAllByText("Xero usage is unreachable")).toHaveLength(1);
  });

  it("closing and reopening the panel loads again after a failed load", async () => {
    const { rerender } = render(panel(true));
    await screen.findByText("Xero usage is unreachable");
    await settle();
    expect(usageRequests()).toBe(1);

    rerender(panel(false));
    await settle();
    expect(usageRequests()).toBe(1);
    rerender(panel(true));
    await settle();
    expect(usageRequests()).toBe(2);
  });

  it("disconnecting and reconnecting Xero loads again after a failed load", async () => {
    const { rerender } = render(panel(true));
    await screen.findByText("Xero usage is unreachable");
    await settle();
    expect(usageRequests()).toBe(1);

    rerender(panel(true, false));
    await settle();
    expect(usageRequests()).toBe(1);
    rerender(panel(true, true));
    await settle();
    expect(usageRequests()).toBe(2);
  });
});

// #5359: with a non-zero refresh token, opening the panel used to request
// twice. Before numbers are the review's measurement recorded on #5370: a
// failing read 2 on the first opening and 4 after a close and reopen; a
// successful read 2 and 3.
describe("UsagePanel — a refresh token above 0 adds no load on opening (#5359)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("a failing read makes one request per opening (was 2, then 4)", async () => {
    mockFetchJson.mockRejectedValue(new Error("Xero usage is unreachable"));
    const { rerender } = render(panel(true, true, 1));
    await screen.findByText("Xero usage is unreachable");
    await settle();
    expect(usageRequests()).toBe(1);

    rerender(panel(false, true, 1));
    await settle();
    rerender(panel(true, true, 1));
    await settle();
    expect(usageRequests()).toBe(2);
  });

  it("a successful read makes one request, and a reopen makes none (was 2, then 3)", async () => {
    mockFetchJson.mockResolvedValue(USAGE);
    const { rerender } = render(panel(true, true, 1));
    await screen.findByText("Calls Today");
    await settle();
    expect(usageRequests()).toBe(1);

    rerender(panel(false, true, 1));
    await settle();
    rerender(panel(true, true, 1));
    await settle();
    expect(usageRequests()).toBe(1);
  });

  it("a token change while open reloads once; a change while closed loads nothing", async () => {
    mockFetchJson.mockRejectedValue(new Error("Xero usage is unreachable"));
    const { rerender } = render(panel(true, true, 1));
    await screen.findByText("Xero usage is unreachable");
    await settle();
    expect(usageRequests()).toBe(1);

    rerender(panel(true, true, 2));
    await settle();
    expect(usageRequests()).toBe(2);

    rerender(panel(false, true, 2));
    await settle();
    rerender(panel(false, true, 3));
    await settle();
    expect(usageRequests()).toBe(2);
  });

  it("reopening after a token change while closed loads the figures again, once; with no change, not at all", async () => {
    mockFetchJson.mockResolvedValue(USAGE);
    const { rerender } = render(panel(true, true, 1));
    await screen.findByText("Calls Today");
    await settle();
    expect(usageRequests()).toBe(1);

    // Closed, then the admin does other Xero actions on the page.
    rerender(panel(false, true, 1));
    await settle();
    rerender(panel(false, true, 2));
    rerender(panel(false, true, 3));
    await settle();
    expect(usageRequests()).toBe(1);
    rerender(panel(true, true, 3));
    await settle();
    expect(usageRequests()).toBe(2);

    // Nothing has changed since: the loaded figures stand.
    rerender(panel(false, true, 3));
    await settle();
    rerender(panel(true, true, 3));
    await settle();
    expect(usageRequests()).toBe(2);
  });
});
