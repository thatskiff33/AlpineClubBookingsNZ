// @vitest-environment jsdom

/**
 * A refused preview grant reads the one way every admin write does (#5347): a
 * worded 403 keeps its own sentence, a bare 403 shows the shared reason (never
 * the raw word "Forbidden"), a 4xx shows the route's sentence, and a 5xx or an
 * unreadable reply shows the page's own sentence.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { htmlErrorPage, itWordsA403Save } from "@/lib/__tests__/support/failed-write-cases";
import AdminDisplayPreviewPage from "../page";

beforeEach(() => {
  window.history.pushState(
    {},
    "",
    "/admin/display/preview?templateId=tpl-1&templateName=Foyer%20board&previewLodge=lodge-b",
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.pushState({}, "", "/");
});

async function refuse(answer: () => Response | Promise<Response>) {
  vi.stubGlobal("fetch", vi.fn(async () => answer()));
  render(<AdminDisplayPreviewPage />);
}

describe("display preview: a refused grant", () => {
  itWordsA403Save({ submit: refuse });

  it("shows the route's own sentence for a 4xx", async () => {
    await refuse(() => Response.json({ error: "Template not found" }, { status: 404 }));
    await screen.findByText("Template not found");
  });

  it("shows the page's own sentence for an HTML 502", async () => {
    await refuse(() => htmlErrorPage(502));
    await screen.findByText("Could not start the preview.");
  });
});
