// @vitest-environment jsdom

/**
 * A refused layout write reads the one way every admin write does (#5347): a
 * worded 403 keeps its own sentence, a bare 403 shows the shared reason (never
 * the raw word "Forbidden"), a 4xx shows the route's sentence, and a 5xx or an
 * unreadable reply shows the page's own sentence. Validation errors on a save
 * still list the problems.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, it, vi } from "vitest";
import { htmlErrorPage, itWordsA403Save } from "@/lib/__tests__/support/failed-write-cases";
import AdminDisplayLayoutsPage from "../page";

vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
}));

type Answer = () => Response | Promise<Response>;

const ROW = {
  id: "layout-custom-1",
  key: "foyer-board",
  name: "Foyer board",
  description: "A custom board.",
  updatedAt: "2026-07-15T00:00:00.000Z",
  templateCount: 0,
};
const FULL = {
  ...ROW,
  bodyHtml: '<div class="board">{{area:main}}</div>',
  defaultCss: ".board { width: 100%; }",
  areas: [{ key: "main", description: "The board", kind: "static" }],
};

function stub(method: "PUT" | "DELETE", answer: Answer) {
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const verb = (init?.method ?? "GET").toUpperCase();
    if (verb === method && url === `/api/admin/display/layouts/${ROW.id}`) return answer();
    if (url === "/api/admin/display/layouts" && verb === "GET") return Response.json({ layouts: [ROW] });
    if (url === `/api/admin/display/layouts/${ROW.id}` && verb === "GET") return Response.json({ layout: FULL });
    return Response.json({});
  }));
}

async function save(answer: Answer) {
  stub("PUT", answer);
  render(<AdminDisplayLayoutsPage />);
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  fireEvent.click(await screen.findByRole("button", { name: "Save changes" }));
}

async function remove(answer: Answer) {
  stub("DELETE", answer);
  vi.stubGlobal("confirm", () => true);
  render(<AdminDisplayLayoutsPage />);
  fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("display layouts: a refused save", () => {
  itWordsA403Save({ submit: save });
  it("shows the route's own sentence for a 4xx", async () => {
    await save(() => Response.json({ error: "That key is taken." }, { status: 409 }));
    await screen.findByText("That key is taken.");
  });
  it("shows the page's own sentence for an HTML 502", async () => {
    await save(() => htmlErrorPage(502));
    await screen.findByText("Save failed");
  });
  it("still lists the validation problems", async () => {
    await save(() =>
      Response.json({ errors: [{ message: "Area main is missing.", severity: "error" }] }, { status: 400 }),
    );
    await screen.findByText(/Area main is missing\./);
  });
});

describe("display layouts: a refused delete", () => {
  itWordsA403Save({ submit: remove });
  it("shows the page's own sentence for an HTML 502", async () => {
    await remove(() => htmlErrorPage(502));
    await screen.findByText("Could not delete the layout");
  });
});
