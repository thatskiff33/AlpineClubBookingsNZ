// @vitest-environment jsdom

/**
 * A refused board save or preview in the visual builder reads the one way every
 * admin write does (#5347): a worded 403 keeps its own sentence, a bare 403
 * shows the shared reason (never the raw word "Forbidden"), a 4xx shows the
 * route's sentence, and a 5xx or an unreadable reply shows the builder's own
 * sentence. The board-key hint for a bare "Invalid request" is kept.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, it, vi } from "vitest";
import { htmlErrorPage, itWordsA403Save } from "@/lib/__tests__/support/failed-write-cases";
import DisplayBuilder from "../display-builder";
import { emptyBuilderModel } from "@/lib/lodge-display/builder-model";

type Answer = () => Response | Promise<Response>;

function renderBuilder() {
  return render(
    <DisplayBuilder
      layoutId={null}
      templateId={null}
      initialModel={emptyBuilderModel("columns", 2)}
      initialKey="foyer"
      initialName="Foyer board"
      initialFooterHtml=""
      initialCssOverrides=""
      isBuiltIn={false}
      canEdit
      lodges={[{ id: "lodge-a", name: "Ruapehu" }]}
      onDuplicate={() => undefined}
    />,
  );
}

async function refuseLayoutSave(answer: Answer) {
  vi.stubGlobal("fetch", vi.fn(async () => answer()));
  renderBuilder();
  fireEvent.click(screen.getByRole("button", { name: "Create board" }));
}

async function refuseTemplateSave(answer: Answer) {
  vi.stubGlobal("fetch", vi.fn(async (url: string) =>
    url === "/api/admin/display/layouts" ? Response.json({ layout: { id: "layout-1" } }) : answer(),
  ));
  renderBuilder();
  fireEvent.click(screen.getByRole("button", { name: "Create board" }));
}

async function refusePreview(answer: Answer) {
  vi.stubGlobal("fetch", vi.fn(async () => answer()));
  renderBuilder();
  fireEvent.click(screen.getByRole("button", { name: /Live preview/i }));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("display builder: the layout save is refused", () => {
  itWordsA403Save({ submit: refuseLayoutSave });
  it("shows the builder's own sentence for an HTML 502", async () => {
    await refuseLayoutSave(() => htmlErrorPage(502));
    await screen.findByText("Could not save the layout.");
  });
  it("keeps the board-key hint for a bare 'Invalid request'", async () => {
    await refuseLayoutSave(() => Response.json({ error: "Invalid request" }, { status: 400 }));
    await screen.findByText(/Check the board key/);
  });
});

describe("display builder: the template save is refused", () => {
  itWordsA403Save({ submit: refuseTemplateSave });
  it("shows the builder's own sentence for an HTML 502", async () => {
    await refuseTemplateSave(() => htmlErrorPage(502));
    await screen.findByText("Could not save the template.");
  });
});

describe("display builder: the preview is refused", () => {
  itWordsA403Save({ submit: refusePreview });
  it("shows the route's own sentence for a 4xx", async () => {
    await refusePreview(() => Response.json({ error: "Pick a lodge first." }, { status: 400 }));
    await screen.findByText("Pick a lodge first.");
  });
  it("shows the builder's own sentence for an HTML 502", async () => {
    await refusePreview(() => htmlErrorPage(502));
    await screen.findByText("Could not start the preview.");
  });
});
