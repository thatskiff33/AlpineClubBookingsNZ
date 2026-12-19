// @vitest-environment jsdom

/**
 * The AI Diagnostics page is where the dedicated Anthropic API key is entered
 * (ALP-908). The page hands the key card metadata only — its slot, the stored
 * key's state and when it was set — and never the key: it does not even read it.
 * A coarse-tier reader, who is not shown whether a key is stored, gets no card.
 */

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AdminPermissionMatrix } from "@/lib/admin-permissions";
import type { DiagnosticsReadiness } from "@/lib/ai-diagnostics-config";

const mocks = vi.hoisted(() => ({
  support: "view" as "view" | "none",
  setupFails: false,
  readinessFaulted: false,
  cardProps: [] as Array<Record<string, unknown>>,
  readKey: vi.fn(),
}));

vi.mock("@/lib/admin-layout-guard", () => ({
  guardAdminLayout: async () => ({
    outcome: "admitted" as const,
    permissionMatrix: { support: mocks.support } as unknown as AdminPermissionMatrix,
  }),
}));

vi.mock("@/lib/ai-diagnostics-config", () => ({
  readDiagnosticsModuleFlag: async () => true,
  // A faulted readiness is what its own catch returns: fail closed, and say
  // "not_configured" whatever the key's real state.
  getDiagnosticsReadiness: async (): Promise<DiagnosticsReadiness> =>
    mocks.readinessFaulted
      ? {
          ready: false,
          moduleEnabled: true,
          keyState: "not_configured",
          monthlyBudgetCents: 0,
          databaseState: "unverified",
          databaseProvisioned: null,
          recordLookups: "database_role_unsafe",
          blockers: ["resolve_error"],
        }
      : {
          ready: false,
          moduleEnabled: true,
          keyState: "saved",
          monthlyBudgetCents: 0,
          databaseState: "verified",
          databaseProvisioned: null,
          recordLookups: null,
          blockers: ["budget_not_set"],
        },
  getDiagnosticsSetupState: async () => {
    if (mocks.setupFails) throw new Error("db down");
    return { state: "saved", keySetAt: "2026-06-30T22:00:00.000Z" };
  },
  // Present so a page that read the key would be seen doing it.
  getOperationalDiagnosticsApiKey: mocks.readKey,
}));

vi.mock("@/components/admin/anthropic-api-key-card", () => ({
  AnthropicApiKeyCard: (props: Record<string, unknown>) => {
    mocks.cardProps.push(props);
    return <h2>Anthropic API key</h2>;
  },
}));
vi.mock("@/components/admin/ai-spend-currency-card", () => ({
  AiSpendCurrencyCard: () => null,
}));
vi.mock("../_components/diagnostics-budget-card", () => ({
  DiagnosticsBudgetCard: () => null,
}));

// Needs the club-time provider, which this bare render does not mount; covered by
// its own suite.
vi.mock("../_components/record-lookups-status", () => ({
  RecordLookupsStatus: () => null,
}));

import DiagnosticsPage from "../page";

async function renderPage(
  support: "view" | "none",
  { setupFails = false, readinessFaulted = false } = {},
) {
  mocks.support = support;
  mocks.setupFails = setupFails;
  mocks.readinessFaulted = readinessFaulted;
  mocks.cardProps = [];
  render(await DiagnosticsPage());
}

describe("AI Diagnostics page — the dedicated key card", () => {
  afterEach(() => cleanup());

  it("gives a support-tier reader the card with its slot and metadata only", async () => {
    await renderPage("view");
    expect(mocks.cardProps).toEqual([
      {
        slot: "diagnostics",
        initialState: "saved",
        keySetAt: "2026-06-30T22:00:00.000Z",
      },
    ]);
    expect(mocks.readKey).not.toHaveBeenCalled();
  });

  it("puts the card straight after Status", async () => {
    await renderPage("view");
    const headings = screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);
    expect(headings.slice(0, 2)).toEqual(["Status", "Anthropic API key"]);
  });

  it("still shows the card, without a date, when the set-at time cannot be read", async () => {
    await renderPage("view", { setupFails: true });
    expect(mocks.cardProps).toEqual([
      { slot: "diagnostics", initialState: "saved", keySetAt: null },
    ]);
  });

  it("takes the state and the date from one read, so a readiness fault never shows \"Not configured\" beside a save date", async () => {
    await renderPage("view", { readinessFaulted: true });
    expect(mocks.cardProps).toEqual([
      {
        slot: "diagnostics",
        initialState: "saved",
        keySetAt: "2026-06-30T22:00:00.000Z",
      },
    ]);
  });

  it("falls back to readiness's state, with no date, when both reads fault", async () => {
    await renderPage("view", { setupFails: true, readinessFaulted: true });
    expect(mocks.cardProps).toEqual([
      { slot: "diagnostics", initialState: "not_configured", keySetAt: null },
    ]);
  });

  it("gives a coarse-tier reader no card", async () => {
    await renderPage("none");
    expect(mocks.cardProps).toEqual([]);
    expect(screen.queryByText("Anthropic API key")).toBeNull();
  });
});
