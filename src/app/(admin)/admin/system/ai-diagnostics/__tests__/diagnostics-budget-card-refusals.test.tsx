// @vitest-environment jsdom

// #5347: a refused budget read or save words itself the one way every admin
// screen does. A worded 403 keeps its own sentence, a bare 403 shows the shared
// reason on a save and the card's own "not shown to your admin role" sentence
// on a read (never the raw word "Forbidden"), a 4xx shows the server's
// sentence, and a 5xx or an unreadable reply shows the card's own message.

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  htmlErrorPage,
  itKeepsAWordedForbiddenLoad,
  itShowsEveryRefusal,
  itWordsA403Save,
  itWordsABareForbiddenLoad,
} from "@/lib/__tests__/support/failed-write-cases";
import { DiagnosticsBudgetCard } from "../_components/diagnostics-budget-card";

const refresh = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));
vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
}));

type Answer = () => Response | Promise<Response>;

const settings = {
  monthlyBudgetCents: 2500,
  maxMonthlyBudgetCents: 50_000,
  usage: { month: { settledCents: 312, activeReservedCents: 0, requestCount: 7 } },
};

afterEach(() => {
  // ALP-947: only a saved budget re-reads the page's Status block, never a refused one.
  expect(refresh).not.toHaveBeenCalled();
  cleanup();
  vi.unstubAllGlobals();
});

describe("budget read", () => {
  const submit = async (answer: Answer) => {
    vi.stubGlobal("fetch", vi.fn(async () => answer()));
    render(<DiagnosticsBudgetCard moduleEnabled />);
  };
  itWordsABareForbiddenLoad({
    submit,
    viewForbidden:
      "The monthly budget is not shown to your admin role. Someone with support access can see and change it.",
  });
  itKeepsAWordedForbiddenLoad({ submit });

  // A 404 is the module having been switched off (its own state), so the
  // 4xx case here is a 400.
  it("shows the route's own sentence for a 4xx", async () => {
    await submit(() => Response.json({ error: "That request was not valid." }, { status: 400 }));
    expect(await screen.findAllByText("That request was not valid.")).not.toHaveLength(0);
  });
  it.each([500, 502])("shows the card's own message for an HTML %i", async (status) => {
    await submit(() => htmlErrorPage(status));
    expect(await screen.findAllByText("The budget could not be read just now.")).not.toHaveLength(0);
  });
  it("shows the card's own message when the request never gets an answer", async () => {
    await submit(() => Promise.reject(new TypeError("Failed to fetch")));
    expect(await screen.findAllByText("The budget could not be read just now.")).not.toHaveLength(0);
    expect(screen.queryByText("Failed to fetch")).not.toBeInTheDocument();
  });
});

describe("budget save", () => {
  const submit = async (answer: Answer) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) =>
        init?.method === "PUT" ? answer() : Response.json(settings),
      ),
    );
    render(<DiagnosticsBudgetCard moduleEnabled />);
    fireEvent.change(await screen.findByTestId("budget-input"), { target: { value: "30.00" } });
    fireEvent.click(screen.getByTestId("budget-save"));
  };
  itWordsA403Save({ submit });
  itShowsEveryRefusal({ submit, fallback: "That could not be saved. Try again shortly." });
});
