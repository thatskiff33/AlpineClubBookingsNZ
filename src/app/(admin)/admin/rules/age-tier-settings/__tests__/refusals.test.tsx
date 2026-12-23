// @vitest-environment jsdom

/**
 * A refused age-tier load or save reads the one way every admin screen does
 * (#5347). The load needs Bookings view access: a worded 403 keeps its own
 * sentence and a bare 403 shows the page's own "cannot view" sentence, never the
 * raw word "Forbidden". The save (Bookings edit) keeps a worded 403's sentence
 * and gives a bare one the shared reason; a 5xx shows the screen's own message.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  itKeepsAWordedForbiddenLoad,
  itWordsABareForbiddenLoad,
  itWordsA403Save,
} from "@/lib/__tests__/support/failed-write-cases";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
}));

import AgeTierSettingsPage from "../page";

const VIEW_FORBIDDEN =
  "Your admin role cannot view the age tier settings. Bookings view access is required. Refresh the page to see the latest permissions.";

type Answer = () => Response | Promise<Response>;

async function load(answer: Answer) {
  vi.stubGlobal("fetch", vi.fn(async () => answer()));
  render(<AgeTierSettingsPage />);
}

async function save(answer: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === "PUT" ? answer() : Response.json({ settings: [] }),
    ),
  );
  render(<AgeTierSettingsPage />);
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  fireEvent.click(await screen.findByRole("button", { name: "Save Changes" }));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Age tier settings: a refused load", () => {
  itWordsABareForbiddenLoad({ submit: load, viewForbidden: VIEW_FORBIDDEN });
  itKeepsAWordedForbiddenLoad({ submit: load });

  it("shows the screen's own message for a 5xx that carries a sentence", async () => {
    await load(() => Response.json({ error: "connect ECONNREFUSED 10.0.0.4" }, { status: 500 }));

    expect(await screen.findByText("Failed to load settings")).toBeInTheDocument();
    expect(screen.queryByText(/ECONNREFUSED/)).not.toBeInTheDocument();
  });
});

describe("Age tier settings: a refused save", () => {
  itWordsA403Save({ submit: save });

  it("shows the screen's own message for a 5xx that carries a sentence", async () => {
    await save(() => Response.json({ error: "connect ECONNREFUSED 10.0.0.4" }, { status: 500 }));

    expect(await screen.findAllByText("Failed to save")).not.toHaveLength(0);
    expect(screen.queryByText(/ECONNREFUSED/)).not.toBeInTheDocument();
  });
});
