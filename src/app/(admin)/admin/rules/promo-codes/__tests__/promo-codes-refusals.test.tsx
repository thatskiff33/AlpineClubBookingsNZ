// @vitest-environment jsdom

/**
 * A refused promo-code create, edit, delete, restore or activate reads the one
 * way every admin screen does (#5347). The routes need Bookings edit access: a
 * worded 403 keeps its own sentence, a bare 403 shows the shared reason, never
 * the raw word "Forbidden", a 4xx shows the route's sentence and a 5xx the
 * screen's own message. The Xero account and item lists are optional pickers:
 * a worded or bare 403 on them stays quiet and leaves the codes typable.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdminPermissionMatrix } from "@/lib/admin-permissions";
import { bareForbiddenReply, itWordsA403Save } from "@/lib/__tests__/support/failed-write-cases";

vi.mock("@/components/lodge-select", async (importOriginal) => ({
  ...((await importOriginal()) as object),
  useLodgeOptions: () => ({
    lodges: [{ id: "lodge-a", name: "Lodge A" }],
    loading: false,
    failed: false,
    forbidden: false,
    reload: vi.fn(),
  }),
}));

import { PromoCodesPageClient } from "../promo-codes-page-client";

const MATRIX: AdminPermissionMatrix = {
  overview: "edit",
  bookings: "edit",
  membership: "edit",
  finance: "view",
  lodge: "edit",
  content: "edit",
  support: "edit",
};

const PROMO = {
  id: "promo-1",
  code: "WINTER20",
  description: null,
  type: "PERCENTAGE",
  percentOff: 20,
  currentRedemptions: 0,
  membersOnly: false,
  memberGuestsOnly: false,
  active: true,
  archivedAt: null,
  createdAt: "2026-06-01T00:00:00.000Z",
  redemptions: [],
  totalRedemptionCount: 0,
  benefitFreeRedemptionCount: 0,
  assignments: [],
  lodgeIds: [],
};

type Answer = () => Response | Promise<Response>;

function stub({ write, xero }: { write?: { method: string; answer: Answer }; xero?: Answer }) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/admin/xero/")) return (xero ?? (() => Response.json({ accounts: [], items: [] })))();
      if (write && init?.method === write.method) return write.answer();
      if (url === "/api/admin/promo-codes?archived=true") {
        return Response.json([{ ...PROMO, id: "promo-2", code: "OLD", archivedAt: "2026-05-01T00:00:00.000Z" }]);
      }
      return Response.json([PROMO]);
    }),
  );
}

async function press(method: string, button: RegExp, answer: Answer) {
  stub({ write: { method, answer } });
  render(<PromoCodesPageClient permissionMatrix={MATRIX} />);
  if (method === "PATCH") {
    fireEvent.click(await screen.findByRole("button", { name: /Archived Promo Codes/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
  } else if (method === "POST") {
    fireEvent.click(await screen.findByRole("button", { name: "Add Promo Code" }));
    fireEvent.change(screen.getByLabelText(/^Code/), { target: { value: "SPRING10" } });
    fireEvent.submit(screen.getByRole("button", { name: "Create Promo Code" }).closest("form")!);
  } else {
    fireEvent.click(await screen.findByRole("button", { name: button }));
  }
}

beforeEach(() => {
  vi.spyOn(window, "confirm").mockReturnValue(true);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each([
  { name: "create", method: "POST", button: /Create Promo Code/, fallback: "Failed to save promo code" },
  { name: "delete", method: "DELETE", button: /^Delete$/, fallback: "Failed to delete" },
  { name: "restore", method: "PATCH", button: /^Restore$/, fallback: "Failed to restore" },
  { name: "deactivate", method: "PUT", button: /^Deactivate$/, fallback: "Failed to update" },
])("Promo codes: a refused $name", ({ method, button, fallback }) => {
  itWordsA403Save({ submit: (answer) => press(method, button, answer) });

  it("shows the screen's own message for a 5xx that carries a sentence", async () => {
    await press(method, button, () => Response.json({ error: "connect ECONNREFUSED 10.0.0.4" }, { status: 500 }));

    expect(await screen.findAllByText(fallback)).not.toHaveLength(0);
    expect(screen.queryByText(/ECONNREFUSED/)).not.toBeInTheDocument();
  });
});

describe("Promo codes: a refused Xero list read", () => {
  it.each([
    ["a bare 403", bareForbiddenReply],
    ["a worded 403", () => Response.json({ error: "Confirm it's you before continuing." }, { status: 403 })],
  ])("stays quiet for %s: no banner, no raw word, manual inputs remain", async (_name, answer) => {
    stub({ xero: answer });
    const requested = vi.mocked(fetch);
    render(<PromoCodesPageClient permissionMatrix={MATRIX} />);
    fireEvent.click(await screen.findByRole("button", { name: "Add Promo Code" }));

    await waitFor(() =>
      expect(requested.mock.calls.some(([url]) => String(url).includes("xero/items"))).toBe(true),
    );
    expect(screen.queryByText(/Could not load Xero|Xero not connected|Forbidden/)).not.toBeInTheDocument();
    expect(screen.queryByText("Confirm it's you before continuing.")).not.toBeInTheDocument();
    expect(await screen.findByRole("textbox", { name: /Xero item code/i })).toBeInTheDocument();
  });
});
