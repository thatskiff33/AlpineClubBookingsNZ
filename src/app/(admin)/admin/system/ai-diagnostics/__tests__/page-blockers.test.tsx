// @vitest-environment jsdom

/**
 * THE STATUS PAGE SHOWS ONE SENTENCE AND AT MOST ONE ACTION LINK PER ITEM, with the
 * code kept only in small text (ALP-947). It used to print the raw code
 * (`credential_not_configured`) and the raw key state (`not_configured`), which an
 * officer cannot act on.
 */

import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { adminAnchorHref, adminHref } from "@/lib/admin-hubs";
import type { AdminPermissionMatrix } from "@/lib/admin-permissions";
import { AI_DIAGNOSTICS_BUDGET_EDITOR_PHRASE } from "@/config/ai-spend";
import { ANTHROPIC_KEY_REENTRY_CAUSE } from "@/lib/anthropic-key-slots";
import {
  DIAGNOSTICS_BLOCKER_CODES,
  DIAGNOSTICS_BLOCKER_OPERATOR_STEPS,
  DIAGNOSTICS_PAGE_ANCHORS,
} from "@/lib/ai-diagnostics-blockers";
import type {
  DiagnosticsBlocker,
  DiagnosticsReadiness,
} from "@/lib/ai-diagnostics-config";

const mocks = vi.hoisted(() => ({
  blockers: [] as string[],
  support: "edit" as "edit" | "view",
  keyState: "not_configured" as "not_configured" | "saved" | "needs_reentry",
}));

vi.mock("@/lib/admin-layout-guard", () => ({
  guardAdminLayout: async () => ({
    outcome: "admitted" as const,
    permissionMatrix: { support: mocks.support } as unknown as AdminPermissionMatrix,
  }),
}));

vi.mock("@/lib/ai-diagnostics-config", () => ({
  readDiagnosticsModuleFlag: async () => true,
  getDiagnosticsSetupState: async () => ({ state: mocks.keyState, keySetAt: null }),
  getDiagnosticsReadiness: async (): Promise<DiagnosticsReadiness> => ({
    ready: false,
    moduleEnabled: true,
    keyState: mocks.keyState,
    monthlyBudgetCents: 0,
    databaseState: "verified",
    databaseProvisioned: null,
    recordLookups: null,
    blockers: mocks.blockers as DiagnosticsBlocker[],
  }),
}));
vi.mock("@/components/admin/ai-spend-currency-card", () => ({
  AiSpendCurrencyCard: () => null,
}));
vi.mock("@/components/admin/anthropic-api-key-card", () => ({
  AnthropicApiKeyCard: () => <h2>Anthropic API key</h2>,
}));
vi.mock("../_components/diagnostics-budget-card", () => ({
  DiagnosticsBudgetCard: () => null,
}));
vi.mock("../_components/record-lookups-status", () => ({
  RecordLookupsStatus: () => null,
}));

import DiagnosticsPage from "../page";

afterEach(cleanup);

async function renderPage(
  blockers: DiagnosticsBlocker[],
  keyState: typeof mocks.keyState = "not_configured",
  support: "edit" | "view" = "edit",
) {
  mocks.blockers = blockers;
  mocks.keyState = keyState;
  mocks.support = support;
  render(await DiagnosticsPage());
}

describe("blockers on the status page", () => {
  it("each blocker shows its plain sentence, never the bare code as its text", async () => {
    await renderPage([...DIAGNOSTICS_BLOCKER_CODES]);
    for (const code of DIAGNOSTICS_BLOCKER_CODES) {
      const item = screen.getByTestId(`blocker-${code}`);
      expect(item.textContent).toContain(
        DIAGNOSTICS_BLOCKER_OPERATOR_STEPS[code].sentence,
      );
      // The code survives, but only inside the small-text element.
      expect(within(item).getByText(`(${code})`).tagName).toBe("SMALL");
      expect(item.textContent?.trim().startsWith(code)).toBe(false);
    }
  });

  it("each blocker carries at most one action link, to where it is fixed", async () => {
    await renderPage([...DIAGNOSTICS_BLOCKER_CODES]);
    const link = (code: DiagnosticsBlocker) =>
      within(screen.getByTestId(`blocker-${code}`)).queryAllByRole("link");

    expect(link("module_off").map((a) => a.getAttribute("href"))).toEqual([
      adminHref("modules"),
    ]);
    expect(
      link("credential_not_configured").map((a) => a.getAttribute("href")),
    ).toEqual([adminAnchorHref("ai-diagnostics", DIAGNOSTICS_PAGE_ANCHORS.key)]);
    expect(
      link("credential_needs_reentry").map((a) => a.getAttribute("href")),
    ).toEqual([adminAnchorHref("ai-diagnostics", DIAGNOSTICS_PAGE_ANCHORS.key)]);
    expect(link("budget_not_set").map((a) => a.getAttribute("href"))).toEqual([
      adminAnchorHref("ai-diagnostics", DIAGNOSTICS_PAGE_ANCHORS.budget),
    ]);
    // Nothing to do but wait: no link, rather than a link that goes nowhere useful.
    expect(link("module_flags_unreadable")).toHaveLength(0);
    expect(link("resolve_error")).toHaveLength(0);
  });

  it("the action links land on ids the page actually carries", async () => {
    await renderPage(["credential_not_configured", "budget_not_set"]);
    expect(document.getElementById(DIAGNOSTICS_PAGE_ANCHORS.key)).not.toBeNull();
    expect(document.getElementById(DIAGNOSTICS_PAGE_ANCHORS.budget)).not.toBeNull();
  });

  it("names who can set the budget, and offers its link only to someone who can", async () => {
    await renderPage(["budget_not_set"]);
    const item = screen.getByTestId("blocker-budget_not_set");
    expect(item.textContent).toContain(AI_DIAGNOSTICS_BUDGET_EDITOR_PHRASE.slice(1));
    expect(within(item).queryAllByRole("link")).toHaveLength(1);
    cleanup();
    // A view-only reader sees the item and who can act, but no link to a control they
    // cannot use.
    await renderPage(["budget_not_set"], "saved", "view");
    const viewOnly = screen.getByTestId("blocker-budget_not_set");
    expect(viewOnly.textContent).toContain(AI_DIAGNOSTICS_BUDGET_EDITOR_PHRASE.slice(1));
    expect(within(viewOnly).queryAllByRole("link")).toHaveLength(0);
  });

  it("says why a stored key needs entering again in the key card's own words", async () => {
    await renderPage(["credential_needs_reentry"], "needs_reentry");
    expect(
      screen.getByTestId("blocker-credential_needs_reentry").textContent,
    ).toContain(ANTHROPIC_KEY_REENTRY_CAUSE);
  });

  it("names a Full Admin for the key, since only a Full Admin can save it", async () => {
    await renderPage(["credential_not_configured"]);
    expect(
      screen.getByTestId("blocker-credential_not_configured").textContent,
    ).toMatch(/Full Admin/);
  });
});

describe("the Credential row", () => {
  it.each([
    ["not_configured", "Not configured"],
    ["needs_reentry", "Re-enter required"],
    ["saved", "Saved"],
  ] as const)("shows %s as %s, not the raw token", async (state, label) => {
    await renderPage([], state);
    const row = screen.getByText("Credential").parentElement as HTMLElement;
    expect(row.textContent).toContain(label);
    expect(row.textContent).not.toContain(state);
  });
});
