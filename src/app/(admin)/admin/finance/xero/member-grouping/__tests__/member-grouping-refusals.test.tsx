// @vitest-environment jsdom

/**
 * The Xero member grouping page reads a refused reply the one way every admin
 * screen does (#5347). A worded 403 keeps its own sentence (the route words one:
 * "Your admin role can view Xero member grouping but cannot make changes."); a
 * bare 403 is the shared save reason on a write and the page's Finance view
 * sentence on its load, never the raw word "Forbidden"; a 4xx shows the route's
 * sentence and a 5xx, or an unreadable page, the page's own message. Wording
 * only: every request is the one the page always made.
 */

import "@testing-library/jest-dom/vitest";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import {
  itKeepsAWordedForbiddenLoad,
  itShowsEveryRefusal,
  itWordsA403Save,
  itWordsABareForbiddenLoad,
} from "@/lib/__tests__/support/failed-write-cases";
import { MEMBER_GROUPING_VIEW_FORBIDDEN } from "../../../_lib/finance-refusals";

vi.mock("next-auth/react", () => ({
  useSession: () => ({
    data: {
      user: {
        id: "admin-1",
        adminPermissionMatrix: {
          overview: "edit",
          bookings: "edit",
          membership: "edit",
          finance: "edit",
          lodge: "edit",
          content: "edit",
          support: "edit",
        },
      },
    },
  }),
}));

// The rule editor uses the Radix Select, which jsdom cannot drive: a native <select> stands in.
vi.mock("@/components/ui/select", () => ({
  Select: ({ value, onValueChange, children }: { value?: string; onValueChange?: (value: string) => void; children?: ReactNode }) => (
    <select value={value ?? ""} onChange={(event) => onValueChange?.(event.target.value)}>
      {children}
    </select>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: { children?: ReactNode }) => <>{children}</>,
  SelectItem: ({ value, children }: { value: string; children?: ReactNode }) => <option value={value}>{children}</option>,
}));

import XeroMemberGroupingPage from "../page";

type Answer = () => Response | Promise<Response>;

const CONFIG = {
  mode: "MEMBERSHIP_TYPE_AND_AGE",
  rules: [],
  groups: [{ id: "g_adults", name: "Adults group", contactCount: 4 }],
  lastRefreshedAt: "2026-07-10T00:00:00.000Z",
  membershipTypes: [{ id: "mt_full", name: "Full" }],
  ageTiers: ["INFANT", "CHILD", "YOUTH", "ADULT", "NOT_APPLICABLE"],
};

/** The page loads its configuration; `answer` is the reply to the rule write. */
async function addRule(answer: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) => (init?.method === "POST" ? answer() : Response.json(CONFIG))),
  );
  render(<XeroMemberGroupingPage />);
  await screen.findByText("Grouping rules");
  fireEvent.change(screen.getAllByRole("combobox")[2], { target: { value: "g_adults" } });
  fireEvent.click(screen.getByRole("button", { name: "Add rule" }));
}

/** Every request, the load included, is answered by `answer`. */
async function load(answer: Answer) {
  vi.stubGlobal("fetch", vi.fn(async () => answer()));
  render(<XeroMemberGroupingPage />);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the Xero member grouping page", () => {
  describe("a refused rule write", () => {
    itWordsA403Save({ submit: addRule });
    itShowsEveryRefusal({ submit: addRule, fallback: "Request failed" });

    it("keeps the route's own worded 403 about the role", async () => {
      const sentence = "Your admin role can view Xero member grouping but cannot make changes.";
      await addRule(() => Response.json({ error: sentence }, { status: 403 }));
      expect(await screen.findAllByText(sentence)).not.toHaveLength(0);
    });
  });

  describe("a refused load", () => {
    itWordsABareForbiddenLoad({ submit: load, viewForbidden: MEMBER_GROUPING_VIEW_FORBIDDEN });
    itKeepsAWordedForbiddenLoad({ submit: load });

    it("names Finance view, which the route needs", () => {
      expect(MEMBER_GROUPING_VIEW_FORBIDDEN).toContain("Finance view");
    });

    it("shows the page's own message for a 500 that carries a sentence", async () => {
      await load(() => Response.json({ error: "connect ECONNREFUSED 10.0.0.4" }, { status: 500 }));
      expect(await screen.findByText("Failed to load configuration")).toBeInTheDocument();
      expect(screen.queryByText(/ECONNREFUSED/)).not.toBeInTheDocument();
    });
  });
});
