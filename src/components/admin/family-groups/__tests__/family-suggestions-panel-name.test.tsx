// @vitest-environment jsdom

// Each suggestion's editable group name is a text field with no visible label
// beside it. It carries an accessible name naming its suggestion (one card per
// suggestion, so the names differ), so a screen reader says what it is
// and the browser suite's axe audit (rule `label`) passes on the Suggestions
// tab, where the retired Family Suggestions page now lands (C18 #4815).
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
}));

import { FamilySuggestionsPanel } from "@/components/admin/family-groups/family-suggestions-panel";

const SUGGESTIONS = {
  suggestions: [
    {
      signature: "sig-1",
      suggestedName: "Example Family",
      reason: "Shared surname",
      score: 12,
      members: [
        {
          id: "m1",
          firstName: "Alex",
          lastName: "Example",
          email: "alex@example.test",
          ageTier: "ADULT",
          canLogin: true,
          xeroContactId: null,
        },
        {
          id: "m2",
          firstName: "Sam",
          lastName: "Example",
          email: "sam@example.test",
          ageTier: "ADULT",
          canLogin: true,
          xeroContactId: null,
        },
      ],
    },
  ],
  ungroupedCount: 2,
  totalMembers: 2,
  hiddenCount: 0,
};

const SAME_NAME = {
  ...SUGGESTIONS,
  suggestions: [
    SUGGESTIONS.suggestions[0]!,
    {
      ...SUGGESTIONS.suggestions[0]!,
      signature: "sig-2",
      reason: "Shared email address",
      members: SUGGESTIONS.suggestions[0]!.members.map((member) => ({
        ...member,
        id: `${member.id}-b`,
      })),
    },
  ],
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("a family group suggestion's name field", () => {
  it("is named for assistive technology", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify(SUGGESTIONS), { status: 200 })),
    );
    render(<FamilySuggestionsPanel />);
    const field = await screen.findByRole("textbox", {
      name: "Name for the suggested Example Family group",
    });
    expect(field).toHaveValue("Example Family");
    // Named from the suggestion, not the edit: typing does not rename it.
    fireEvent.change(field, { target: { value: "Renamed Family" } });
    expect(field).toHaveAccessibleName("Name for the suggested Example Family group");
  });

  it("tells two suggestions with the same name apart by their reasons", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify(SAME_NAME), { status: 200 })),
    );
    render(<FamilySuggestionsPanel />);
    const fields = await screen.findAllByRole("textbox", {
      name: "Name for the suggested Example Family group",
    });
    expect(fields).toHaveLength(2);
    expect(fields[0]).toHaveAccessibleDescription("Shared surname");
    expect(fields[1]).toHaveAccessibleDescription("Shared email address");
  });
});
