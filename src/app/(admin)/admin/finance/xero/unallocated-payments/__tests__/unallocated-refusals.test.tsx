// @vitest-environment jsdom

/**
 * The Xero Unallocated Payments page reads a refused reply the one way every
 * admin screen does (#5347). A worded 403 keeps its own sentence; a bare 403 is
 * the shared save reason on the Refresh and the conversion (writes) and the
 * page's Finance view sentence on its load, never the raw word "Forbidden"; a
 * 4xx shows the route's sentence. A load's 5xx, or a conversion's, shows the
 * page's own message; the Refresh keeps the 5xx sentences its route words for the
 * officer ("nothing was refreshed"). Wording only: every request is the same.
 */

import "@testing-library/jest-dom/vitest";
import { afterEach, describe, expect, it, vi } from "vitest";

import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import {
  itKeepsAWordedForbiddenLoad,
  itWordsA403Save,
  itWordsABareForbiddenLoad,
} from "@/lib/__tests__/support/failed-write-cases";
import { UNALLOCATED_VIEW_FORBIDDEN } from "../../../_lib/finance-refusals";

vi.mock("next-auth/react", () => ({
  useSession: () => ({ data: { user: { id: "admin-1", adminPermissionMatrix: { finance: "edit", bookings: "view" } } } }),
}));

import XeroUnallocatedPaymentsPage from "../page";

type Answer = () => Response | Promise<Response>;

const QUEUE = {
  refreshedAt: "2026-06-30T14:00:00.000Z",
  rows: [
    { id: "a", kind: "OVERPAYMENT", xeroDocumentId: "6f1e2c4a-9b3d-4e8f-a1c2-7d5b9e0f3a61", xeroContactId: "contact-1", currencyCode: "NZD", documentDate: "2026-06-20", totalCents: 20_000, remainingCents: 12_345, member: { id: "member-1", name: "Cash Credit" }, problems: [], mismatches: [], overlapMarks: [], convertibleCents: 10_000, convertLimitedBy: null },
  ],
};

/** The page loads its queue; `answer` is the reply to the refresh or the conversion. */
function stubWrites(answer: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/admin/xero/organisation") return Response.json({ shortCode: null });
      if (init?.method === "POST") return answer();
      return Response.json(QUEUE);
    }),
  );
}

async function refresh(answer: Answer) {
  stubWrites(answer);
  render(<XeroUnallocatedPaymentsPage />);
  await screen.findByText("Cash Credit");
  fireEvent.click(screen.getByRole("button", { name: /Refresh from Xero/ }));
}

async function convert(answer: Answer) {
  stubWrites(answer);
  render(<XeroUnallocatedPaymentsPage />);
  fireEvent.click(await screen.findByRole("button", { name: "Convert to credit" }));
  fireEvent.change(screen.getByLabelText("Reason"), { target: { value: "Cash received in error" } });
  fireEvent.click(screen.getByRole("button", { name: "Send for approval" }));
}

/** Every request, the load included, is answered by `answer`. */
async function load(answer: Answer) {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => (url === "/api/admin/xero/organisation" ? Response.json({ shortCode: null }) : answer())));
  render(<XeroUnallocatedPaymentsPage />);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the Unallocated Payments page", () => {
  describe("a refused Refresh", () => {
    itWordsA403Save({ submit: refresh });

    it("keeps the route's own sentence for a 4xx and for the 5xx it words for the officer", async () => {
      await refresh(() => Response.json({ error: "Too many refreshes. Wait a minute." }, { status: 429 }));
      expect(await screen.findAllByText("Too many refreshes. Wait a minute.")).not.toHaveLength(0);
      cleanup();
      const worded = "Xero returned an overpayment the app cannot read (x); nothing was refreshed.";
      await refresh(() => Response.json({ error: worded }, { status: 502 }));
      expect(await screen.findAllByText(worded)).not.toHaveLength(0);
    });
  });

  describe("a refused conversion", () => {
    itWordsA403Save({ submit: convert });

    it("shows the route's own sentence for a 4xx, and the page's own message for a 5xx", async () => {
      await convert(() => Response.json({ error: "That credit was already requested." }, { status: 409 }));
      expect(await screen.findByText("That credit was already requested.")).toBeInTheDocument();
      cleanup();
      await convert(() => Response.json({ error: "connect ECONNREFUSED 10.0.0.4" }, { status: 500 }));
      expect(await screen.findByText("Could not send the conversion for approval.")).toBeInTheDocument();
      expect(screen.queryByText(/ECONNREFUSED/)).not.toBeInTheDocument();
    });
  });

  describe("a refused load", () => {
    itWordsABareForbiddenLoad({ submit: load, viewForbidden: UNALLOCATED_VIEW_FORBIDDEN });
    itKeepsAWordedForbiddenLoad({ submit: load });

    it("names Finance view, which the route needs", () => {
      expect(UNALLOCATED_VIEW_FORBIDDEN).toContain("Finance view");
    });

    it("shows the page's own message for a 500 that carries a sentence", async () => {
      await load(() => Response.json({ error: "connect ECONNREFUSED 10.0.0.4" }, { status: 500 }));
      expect(await screen.findByText("Could not load unallocated payments.")).toBeInTheDocument();
      expect(screen.queryByText(/ECONNREFUSED/)).not.toBeInTheDocument();
    });
  });
});
