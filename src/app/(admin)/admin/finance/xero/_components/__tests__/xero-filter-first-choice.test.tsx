// @vitest-environment jsdom

/**
 * ALP-1176: the first choice of three Xero list filters read "All statuss",
 * "All entitys" and "All categorys". Both panels are rendered with the real
 * filter, and only their requests are a double.
 */
import { render, screen } from "@/lib/__tests__/support/club-time-render"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { startAt } from "@/test/own-address"

vi.mock("next/navigation", async () => (await import("@/test/own-address")).addressNavigation)

vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
}))

vi.mock("../api", () => ({
  fetchJson: vi.fn(async () => ({ data: [], total: 0, hiddenFailedCount: 0 })),
  postJson: vi.fn(),
}))

import { InboundEventsPanel } from "../inbound-events-panel"
import { OperationsPanel } from "../operations-panel"

const shared = {
  connected: true, open: true, refreshToken: 0,
  onToggle: () => {}, onMessage: () => {}, onRefreshDiagnostics: () => {},
}

describe("the first choice of each Xero list filter (ALP-1176)", () => {
  beforeEach(() => startAt("/admin/finance/xero"))

  it.each([
    ["operations", <OperationsPanel key="operations" {...shared} />, { Status: "All statuses", Entity: "All entities", "Local Model": "All local models", Failure: "All failures" }],
    ["inbound events", <InboundEventsPanel key="inbound" {...shared} onRefreshOperations={() => {}} />, { Status: "All statuses", Category: "All categories", "Local Model": "All local models" }],
  ])("%s: reads as proper English", async (_, panel, choices) => {
    render(panel)
    for (const [label, text] of Object.entries(choices)) {
      expect((await screen.findByRole("combobox", { name: label })).textContent).toBe(text)
    }
  })
})
