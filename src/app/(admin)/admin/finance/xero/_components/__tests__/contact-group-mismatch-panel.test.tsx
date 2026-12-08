// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ContactGroupMismatchPanel } from "../contact-group-mismatch-panel";
import type { ContactGroupMismatchResponse } from "../types";

afterEach(cleanup);

function snapshot(overrides: Partial<ContactGroupMismatchResponse> = {}): ContactGroupMismatchResponse {
  return {
    mode: "NONE",
    cacheReady: true,
    lastRefreshedAt: "2026-07-01T00:00:00.000Z",
    activeRuleCount: 0,
    categoryGroupCount: 0,
    membersConsidered: 0,
    mismatchCount: 0,
    addCount: 0,
    removeCount: 0,
    estimatedXeroCalls: 0,
    skippedNoContact: [],
    mismatches: [],
    informationalCount: 0,
    informational: [],
    ...overrides,
  };
}

function renderPanel(data: ContactGroupMismatchResponse) {
  render(
    <ContactGroupMismatchPanel
      open
      shortCode={null}
      data={data}
      loading={false}
      resyncing={false}
      currentXeroPath="/admin/xero"
      onToggle={vi.fn()}
      onRefresh={vi.fn(async () => undefined)}
    />,
  );
}

describe("contact-group mismatch panel and the category axis (#5476)", () => {
  it("says the sync leaves groups untouched only when no category has a group either", () => {
    renderPanel(snapshot());
    expect(screen.getByText(/the sync leaves existing Xero groups untouched/)).toBeInTheDocument();
  });

  it("lists a category-only add under mode None instead of calling the sync a no-op", () => {
    renderPanel(snapshot({
      categoryGroupCount: 1,
      membersConsidered: 1,
      mismatchCount: 1,
      addCount: 1,
      estimatedXeroCalls: 3,
      mismatches: [{
        memberId: "m1",
        memberName: "Ada Lovelace",
        memberEmail: "ada@example.invalid",
        ageTier: "ADULT",
        xeroContactId: "c1",
        managedGroup: null,
        addGroupId: null,
        categoryGroup: { id: "g-couples", name: "Couples" },
        categoryAddGroupId: "g-couples",
        removeGroupIds: [],
      }],
    }));
    expect(screen.queryByText(/the sync leaves existing Xero groups untouched/)).not.toBeInTheDocument();
    expect(screen.getByText("Would add: Couples")).toBeInTheDocument();
    expect(screen.getByText("Add Couples")).toBeInTheDocument();
  });
});
