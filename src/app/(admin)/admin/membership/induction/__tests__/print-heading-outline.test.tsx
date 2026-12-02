// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectSoundOutline, headingNamesAt } from "@/lib/__tests__/support/heading-outline";

/**
 * The induction print sheet's heading outline in every state it renders
 * (#5216, `INV-PUB-006`): a visually hidden h1 while the induction loads and
 * when it fails, and once it arrives the visible h1 with the member's name
 * level 2 and the checklist sections, Declaration and Sign-offs level 3.
 * Real page; only `fetch` and the route params are faked.
 */

vi.mock("next/navigation", () => ({
  useParams: () => ({ id: "induction-1" }),
}));

import InductionPrintPage from "../[id]/print/page";

const INDUCTION = {
  id: "induction-1",
  kind: "NEW_MEMBER",
  status: "COMPLETED",
  requiredSignOffs: 1,
  completedAt: "2026-06-15T00:00:00.000Z",
  member: { id: "member-1", firstName: "Ada", lastName: "Lovelace" },
  template: {
    id: "template-1",
    name: "Lodge Induction Checklist",
    version: "2026.1",
    sections: [
      {
        id: "section-1",
        title: "Safety",
        description: null,
        items: [
          {
            id: "item-1",
            label: "Knows where the fire extinguishers are",
            competencyPrompt: null,
            isMandatory: true,
            requiresDemonstration: false,
          },
        ],
      },
    ],
  },
  signOffs: [],
};

type State = "loading" | "loaded" | "failed";

function serve(state: State) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      if (state === "loading") return new Promise<Response>(() => {});
      if (state === "failed") return Response.json({ error: "down" }, { status: 500 });
      return Response.json({ induction: INDUCTION, declaration: "I confirm the above." });
    }),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const H1 = "Lodge Induction Sign-Off Sheet";

describe("/admin/membership/induction/[id]/print heading outline (#5216)", () => {
  it("while the induction loads", () => {
    serve("loading");
    render(<InductionPrintPage />);
    expect(screen.getByText("Loading…")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1 })).toHaveClass("sr-only");
    expectSoundOutline(H1);
  });

  it("the induction failed to load", async () => {
    serve("failed");
    render(<InductionPrintPage />);
    await screen.findByText("Failed to load the induction.");
    expect(screen.getByRole("heading", { level: 1 })).toHaveClass("sr-only");
    expectSoundOutline(H1);
  });

  it("loaded", async () => {
    serve("loaded");
    render(<InductionPrintPage />);
    await screen.findByRole("heading", { level: 2, name: "Ada Lovelace" });
    expect(screen.getByRole("heading", { level: 1 })).not.toHaveClass("sr-only");
    expect(headingNamesAt(3)).toEqual(["Safety", "Declaration", "Sign-offs"]);
    expectSoundOutline(H1);
  });
});
