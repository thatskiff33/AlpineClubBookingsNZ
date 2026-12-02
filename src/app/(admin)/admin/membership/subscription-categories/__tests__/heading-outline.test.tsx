// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@/lib/__tests__/support/club-time-render";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getAdminPage } from "@/lib/admin-hubs";
import { expectSoundOutline, headingNamesAt } from "@/lib/__tests__/support/heading-outline";

/**
 * The Subscription Categories heading outline in every state it renders
 * (#5216, `INV-PUB-006`): a visually hidden h1 over the spinner while the
 * categories load; once they arrive, the page h1 with each category level 2
 * under it; and the page h1 over the error and the empty list when the read
 * fails. Real page; only `fetch`, the edit-access hook and links are faked.
 */

vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
}));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

import AdminSubscriptionCategoriesPage from "../page";

function category(id: string, name: string, sortOrder: number) {
  return {
    id,
    key: id,
    name,
    description: null,
    isActive: true,
    isBuiltIn: false,
    sortOrder,
    assignmentCount: 0,
    feeCount: 0,
  };
}

type State = "loading" | "loaded" | "failed";

function serve(state: State) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      if (state === "loading") return new Promise<Response>(() => {});
      if (state === "failed") return Response.json({ error: "down" }, { status: 500 });
      return Response.json({
        subscriptionCategories: [
          category("cat-individual", "Individual", 1),
          category("cat-couple", "Couple", 2),
        ],
      });
    }),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const H1 = getAdminPage("subscription-categories").label;

describe("/admin/membership/subscription-categories heading outline (#5216)", () => {
  it("while the categories load", () => {
    serve("loading");
    render(<AdminSubscriptionCategoriesPage />);
    expect(screen.getByRole("heading", { level: 1 })).toHaveClass("sr-only");
    expect(headingNamesAt(2)).toEqual([]);
    expectSoundOutline(H1);
  });

  it("loaded", async () => {
    serve("loaded");
    render(<AdminSubscriptionCategoriesPage />);
    await screen.findByRole("heading", { level: 2, name: "Individual" });
    expect(screen.getByRole("heading", { level: 1 })).not.toHaveClass("sr-only");
    expect(headingNamesAt(2)).toEqual(["Individual", "Couple"]);
    expectSoundOutline(H1);
  });

  it("the categories failed to load", async () => {
    serve("failed");
    render(<AdminSubscriptionCategoriesPage />);
    await screen.findByRole("alert");
    expect(screen.getByText("No subscription categories yet.")).toBeInTheDocument();
    expect(headingNamesAt(2)).toEqual([]);
    expectSoundOutline(H1);
  });
});
