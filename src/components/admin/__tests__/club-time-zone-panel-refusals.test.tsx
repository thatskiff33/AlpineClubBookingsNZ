// @vitest-environment jsdom

/**
 * A refused club time zone save reads the one way every admin screen does
 * (#5347): a worded 403 keeps its own sentence, a bare 403 shows the Full
 * Admin sentence (Full Admin is the screen's only level, so the shared save
 * reason would name the wrong permission), never the raw word "Forbidden"; a
 * 4xx shows the route's
 * sentence; a 5xx or unreadable reply shows the panel's own message.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  bareForbiddenReply,
  itKeepsAWordedForbiddenLoad,
  itShowsEveryRefusal,
  itWordsABareForbiddenLoad,
} from "@/lib/__tests__/support/failed-write-cases";
import { ADMIN_FULL_ADMIN_FORBIDDEN_SAVE_SENTENCE } from "@/hooks/use-admin-area-edit-access";
import { ADMIN_FORBIDDEN_SAVE_REASON } from "@/components/admin/view-only-action";

import { ClubTimeZonePanel } from "@/components/admin/club-time-zone-panel";

type Answer = () => Response | Promise<Response>;

const STATE = {
  timeZone: "Pacific/Auckland",
  source: "persisted" as const,
  updatedAt: "2026-06-30T21:30:00.000Z",
  updatedByName: "Ada Lovelace",
  unusableStoredValue: null,
};

async function save(answer: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === "PUT" ? answer() : Response.json({ state: STATE }),
    ),
  );
  render(<ClubTimeZonePanel />);
  await screen.findByTestId("current-club-time-zone");
  fireEvent.click(screen.getByRole("button", { name: /Change time zone/ }));
  fireEvent.change(screen.getByLabelText("Time zone"), { target: { value: "Pacific/Chatham" } });
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(screen.getByRole("button", { name: /Save time zone/ }));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("a refused club time zone save", () => {
  itShowsEveryRefusal({ submit: save, fallback: "Could not save the club time zone." });

  it("keeps a worded 403's own sentence", async () => {
    await save(() => Response.json({ error: "Confirm it's you before continuing." }, { status: 403 }));

    expect(await screen.findByText("Confirm it's you before continuing.")).toBeInTheDocument();
  });

  it("names Full Admin for a bare 403, never the area-edit reason or the raw word", async () => {
    await save(bareForbiddenReply);

    expect(await screen.findByText(ADMIN_FULL_ADMIN_FORBIDDEN_SAVE_SENTENCE)).toBeInTheDocument();
    expect(screen.queryByText(ADMIN_FORBIDDEN_SAVE_REASON)).not.toBeInTheDocument();
    expect(screen.queryByText("Forbidden")).not.toBeInTheDocument();
  });
});

async function load(answer: Answer) {
  vi.stubGlobal("fetch", vi.fn(async () => answer()));
  render(<ClubTimeZonePanel />);
}

describe("a refused club time zone load", () => {
  itShowsEveryRefusal({ submit: load, fallback: "Could not load the club time zone." });
  itWordsABareForbiddenLoad({
    submit: load,
    viewForbidden:
      "Your admin role cannot view the club time zone. Full Admin access is required. Refresh the page to see the latest permissions.",
  });
  itKeepsAWordedForbiddenLoad({ submit: load });
});
