// @vitest-environment jsdom

/**
 * A refused environment-override save reads the one way every admin write does
 * (#5347). The route is Full-Admin only, so a worded 403 keeps its own sentence
 * and a bare 403 says the change needs Full Admin access, never the raw word
 * "Forbidden"; a 4xx shows the route's sentence; a 5xx shows the panel's own
 * message, except the route's worded 503 ("try again shortly"), which is kept.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  itShowsEveryRefusal,
  itWordsAFullAdminWrite,
} from "@/lib/__tests__/support/failed-write-cases";
import { EnvironmentSafetyPanel } from "../environment-safety-panel";

const STATE = {
  role: "NON_PRODUCTION",
  decidedBy: "DECLARATION",
  declaration: { kind: "non-production", raw: "non-production" },
  override: { on: false, readable: true, updatedAt: null, updatedByName: null },
  withheldEmail: { available: true, count: 0, mostRecentAt: null, captureInProduction: 0 },
  xeroContactContainment: { available: false },
  notes: [],
};

const FALLBACK = "Could not save the change.";

async function save(answer: () => Response | Promise<Response>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === "PATCH" ? answer() : Response.json({ state: STATE }),
    ),
  );
  render(<EnvironmentSafetyPanel />);
  fireEvent.click(await screen.findByRole("button", { name: "Switch the override on" }));
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("environment safety refusals", () => {
  itShowsEveryRefusal({ fallback: FALLBACK, submit: save });
  itWordsAFullAdminWrite({ fallback: FALLBACK, submit: save });

  it("keeps the route's worded 503, which says the save wrote nothing and may be retried", async () => {
    const sentence = "Another update is in progress — try again shortly.";
    await save(() => Response.json({ error: sentence }, { status: 503 }));

    expect(await screen.findByText(sentence)).toBeInTheDocument();
  });
});
