// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/hooks/use-admin-area-edit-access", () => ({
  useAdminAreaEditAccess: () => true,
  ADMIN_VIEW_ONLY_ACTION_REASON: "View-only reason",
}));

import { OfficerTwoFactorCard } from "@/components/admin/security/officer-two-factor-card";
import { ADMIN_FORBIDDEN_SAVE_REASON } from "@/components/admin/view-only-action";

// #4618 review: clearing the grace field must not read as 0 days (an
// immediate gate). An empty field is invalid and Save stays disabled until a
// whole number in range is typed, 0 included.

function graceInput() {
  return screen.getByLabelText("Grace period (days)") as HTMLInputElement;
}

function saveButton() {
  return screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
}

describe("OfficerTwoFactorCard grace field (#4618)", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ officerTwoFactorPolicy: true, officerTwoFactorGraceDays: 14 }),
            { status: 200 },
          ),
      ),
    );
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("treats a cleared grace field as invalid, not as zero days", async () => {
    render(<OfficerTwoFactorCard canEdit />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    expect(graceInput().value).toBe("14");

    fireEvent.change(graceInput(), { target: { value: "" } });
    expect(graceInput().value).toBe("");
    expect(saveButton().disabled).toBe(true);

    fireEvent.change(graceInput(), { target: { value: "0" } });
    expect(saveButton().disabled).toBe(false);

    fireEvent.change(graceInput(), { target: { value: "61" } });
    expect(saveButton().disabled).toBe(true);
  });
});

// #5347: a refused save reads through the shared helper. The guard's bare word
// becomes the shared role reason, never the raw "Forbidden"; a worded 403
// keeps its own sentence.
describe("OfficerTwoFactorCard refused save (#5347)", () => {
  async function saveAnswered(answer: () => Response) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) =>
        init?.method === "PUT"
          ? answer()
          : Response.json({ officerTwoFactorPolicy: true, officerTwoFactorGraceDays: 14 }),
      ),
    );
    render(<OfficerTwoFactorCard canEdit />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.change(graceInput(), { target: { value: "7" } });
    fireEvent.click(saveButton());
    return (await screen.findByRole("alert")).textContent;
  }

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("shows the shared role reason for the guard's bare 403", async () => {
    expect(
      await saveAnswered(() => Response.json({ error: "Forbidden" }, { status: 403 })),
    ).toContain(ADMIN_FORBIDDEN_SAVE_REASON);
  });

  it("keeps a worded 403's own sentence", async () => {
    const text = await saveAnswered(() =>
      Response.json({ error: "Two-factor verification required" }, { status: 403 }),
    );
    expect(text).toContain("Two-factor verification required");
    expect(text).not.toContain(ADMIN_FORBIDDEN_SAVE_REASON);
  });
});
