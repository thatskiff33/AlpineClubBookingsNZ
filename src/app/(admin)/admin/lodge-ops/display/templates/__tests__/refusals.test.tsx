// @vitest-environment jsdom

/**
 * A refused template write reads the one way every admin write does (#5347):
 * a worded 403 keeps its own sentence, a bare 403 shows the shared reason
 * (never the raw word "Forbidden"), a 4xx shows the route's sentence, and a
 * 5xx or an unreadable reply shows the page's own sentence.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, it, vi } from "vitest";
import { htmlErrorPage, itWordsA403Save } from "@/lib/__tests__/support/failed-write-cases";
import AdminDisplayTemplatesPage from "../page";

vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
}));

type Answer = () => Response | Promise<Response>;

const LAYOUT = { id: "layout-1", key: "foyer", name: "Foyer" };
const ROW = {
  id: "template-custom-1",
  key: "foyer-board",
  name: "Foyer board",
  layout: LAYOUT,
  deviceCount: 0,
  updatedAt: "2026-07-15T00:00:00.000Z",
};
const FULL = {
  id: ROW.id,
  key: ROW.key,
  name: ROW.name,
  layout: { ...LAYOUT, areas: [{ key: "main", description: "The board", kind: "static" }] },
  slotContent: { main: { module: "arrivals-board", options: { days: 3 } } },
  cssOverrides: "",
  footerHtml: "<p>Have a nice day</p>",
};

function stub(method: "PUT" | "DELETE", answer: Answer) {
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const verb = (init?.method ?? "GET").toUpperCase();
    if (verb === method && url === `/api/admin/display/templates/${ROW.id}`) return answer();
    if (url === "/api/admin/display/templates" && verb === "GET") return Response.json({ templates: [ROW] });
    if (url === "/api/admin/display/layouts" && verb === "GET") return Response.json({ layouts: [LAYOUT] });
    if (url === "/api/admin/lodges") return Response.json({ lodges: [{ id: "lodge-a", name: "Ruapehu Lodge", active: true }] });
    if (url === `/api/admin/display/templates/${ROW.id}` && verb === "GET") return Response.json({ template: FULL });
    return Response.json({});
  }));
}

async function save(answer: Answer) {
  stub("PUT", answer);
  render(<AdminDisplayTemplatesPage />);
  fireEvent.click(await screen.findByRole("button", { name: "Edit (Advanced)" }));
  fireEvent.click(await screen.findByRole("button", { name: "Save changes" }));
}

async function remove(answer: Answer) {
  stub("DELETE", answer);
  vi.stubGlobal("confirm", () => true);
  render(<AdminDisplayTemplatesPage />);
  fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("display templates: a refused save", () => {
  itWordsA403Save({ submit: save });
  it("shows the route's own sentence for a 4xx", async () => {
    await save(() => Response.json({ error: "That key is taken." }, { status: 409 }));
    await screen.findByText("That key is taken.");
  });
  it("shows the page's own sentence for an HTML 502", async () => {
    await save(() => htmlErrorPage(502));
    await screen.findByText("Save failed");
  });
});

describe("display templates: a refused delete", () => {
  itWordsA403Save({ submit: remove });
  it("shows the page's own sentence for an HTML 502", async () => {
    await remove(() => htmlErrorPage(502));
    await screen.findByText("Could not delete the template");
  });
});

describe("display templates: a refused list read", () => {
  async function refuseList(answer: Answer) {
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const verb = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/admin/display/templates" && verb === "GET") return answer();
      if (url === "/api/admin/display/layouts") return Response.json({ layouts: [LAYOUT] });
      if (url === "/api/admin/lodges") return Response.json({ lodges: [] });
      return Response.json({});
    }));
    render(<AdminDisplayTemplatesPage />);
  }

  it("keeps a worded 403's own sentence instead of the permission explanation", async () => {
    await refuseList(() => Response.json({ error: "Confirm it's you before continuing." }, { status: 403 }));
    await screen.findByText(/Confirm it's you before continuing\./);
    expect(screen.queryByText(/can’t see the display templates/i)).toBeNull();
  });

  it("shows the permission explanation for a bare 403, never the raw word", async () => {
    await refuseList(() => Response.json({ error: "Forbidden" }, { status: 403 }));
    await screen.findByText(/can’t see the display templates/i);
    expect(screen.queryByText("Forbidden")).toBeNull();
  });
});
