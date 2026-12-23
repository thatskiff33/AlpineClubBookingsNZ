// @vitest-environment jsdom

/**
 * A refused rate load or save reads the one way every admin screen does
 * (#5347). On the load the route needs Support view access: a worded 403 keeps
 * its own sentence and a bare 403 shows the card's own "not shown to your admin
 * role" sentence, never the raw word "Forbidden"; a 4xx shows the route's
 * sentence and a 5xx the card's own message. On the save (Support edit) a
 * worded 403 keeps its sentence and a bare 403 shows the shared reason.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  bareForbiddenReply,
  itKeepsAWordedForbiddenLoad,
  itShowsEveryRefusal,
  itWordsABareForbiddenLoad,
  itWordsA403Save,
} from "@/lib/__tests__/support/failed-write-cases";
import { AiSpendCurrencyCard } from "../ai-spend-currency-card";

vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
}));

const RATE = {
  clubCurrency: "AUD",
  isNzd: false,
  isConfigured: false,
  clubUnitsPerNzdMicros: 1_000_000,
  clubUnitsPerNzd: "1.00",
  rateSetAt: null,
  rateSetByMemberId: null,
};

const DENIED =
  "The currency setting is not shown to your admin role. Someone with support access can see and change it.";
const UNAVAILABLE = "The currency setting could not be read just now. Try again shortly.";
const SAVE_FALLBACK = "The rate could not be saved. Try again shortly.";

async function load(answer: () => Response | Promise<Response>) {
  vi.stubGlobal("fetch", vi.fn(async () => answer()));
  render(<AiSpendCurrencyCard />);
}

async function save(answer: () => Response | Promise<Response>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === "PUT" ? answer() : Response.json(RATE),
    ),
  );
  render(<AiSpendCurrencyCard />);
  fireEvent.click(await screen.findByTestId("spend-currency-edit"));
  fireEvent.change(screen.getByTestId("spend-currency-input"), { target: { value: "0.5" } });
  fireEvent.click(screen.getByTestId("spend-currency-save"));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("a refused rate load", () => {
  itWordsABareForbiddenLoad({ submit: load, viewForbidden: DENIED });
  itKeepsAWordedForbiddenLoad({ submit: load });
  itShowsEveryRefusal({ fallback: UNAVAILABLE, submit: load });

  it("shows the route's sentence for a 4xx", async () => {
    await load(() => Response.json({ error: "Rate settings are unavailable." }, { status: 404 }));

    expect(await screen.findByText("Rate settings are unavailable.")).toBeInTheDocument();
  });

  it("treats an expired session as not permitted, not as a fault", async () => {
    await load(() => Response.json({ error: "Unauthorized" }, { status: 401 }));

    expect(await screen.findByText(DENIED)).toBeInTheDocument();
  });
});

describe("a refused rate save", () => {
  itWordsA403Save({ submit: save });
  itShowsEveryRefusal({ fallback: SAVE_FALLBACK, submit: save });

  it("never shows the bare word", async () => {
    await save(bareForbiddenReply);

    await screen.findByTestId("spend-currency-error");
    expect(screen.queryByText("Forbidden")).not.toBeInTheDocument();
  });
});
