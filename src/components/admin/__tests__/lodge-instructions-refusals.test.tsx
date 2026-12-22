// @vitest-environment jsdom

/**
 * A refused lodge-instructions save or override removal reads the one way
 * every admin write does (#5347): a worded 403 keeps its own sentence, a bare
 * 403 shows the shared reason (never the raw word "Forbidden"), a 4xx shows the
 * route's sentence, and a 5xx or an unreadable reply shows the panel's own
 * sentence. A 403 also leaves the standing notice, carrying the same sentence.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render";
import { forwardRef, useImperativeHandle, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { ADMIN_FORBIDDEN_SAVE_REASON } from "@/components/admin/view-only-action";
import { bareForbiddenReply, htmlErrorPage } from "@/lib/__tests__/support/failed-write-cases";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/hooks/use-admin-area-edit-access", () => ({
  useAdminAreaEditAccess: () => true,
  ADMIN_VIEW_ONLY_ACTION_REASON: "View-only",
}));
vi.mock("@/components/admin/booking-policies/policy-scope-select", () => ({
  usePolicyScopeOptions: (lodgeId: string | null) => ({
    state: lodgeId
      ? { kind: "lodge", lodgeId, lodgeName: "Lodge A" }
      : { kind: "club-wide" },
    lodges: [{ id: "lodge-a", name: "Lodge A" }],
    reload: vi.fn(),
  }),
  isPolicyScopeReady: () => true,
  PolicyScopeSelect: ({ onChange }: { onChange: (value: string | null) => void }) => (
    <button onClick={() => onChange("lodge-a")}>Choose Lodge A</button>
  ),
}));
vi.mock("@/components/admin/page-content-panel", () => ({
  WysiwygEditor: forwardRef(function TestEditor(
    props: { value: string; onChange: (value: string) => void; placeholder: string },
    ref,
  ) {
    const [value, setValue] = useState(props.value);
    useImperativeHandle(ref, () => ({ getHtml: () => value }));
    return (
      <textarea
        aria-label={props.placeholder}
        value={props.value}
        onChange={(event) => {
          setValue(event.target.value);
          props.onChange(event.target.value);
        }}
      />
    );
  }),
}));

import { LodgeInstructionsPanel } from "@/components/admin/lodge-instructions-panel";

type Answer = () => Response | Promise<Response>;

const DOCUMENTS = {
  documents: [
    { key: "OPEN", contentHtml: "opening", updatedAt: null, hasOverride: true },
    { key: "CLOSE", contentHtml: "closing", updatedAt: null, hasOverride: true },
    { key: "DAY_TO_DAY", contentHtml: "daily", updatedAt: null, hasOverride: true },
  ],
};

const WORDED = "Confirm it's you before continuing.";

async function refuseSave(answer: Answer) {
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) =>
    init?.method === "PUT" ? answer() : Response.json(DOCUMENTS),
  ));
  render(<LodgeInstructionsPanel />);
  await screen.findByDisplayValue("opening");
  fireEvent.click(screen.getByRole("button", { name: "Save Opening the Lodge" }));
}

async function refuseRemove(answer: Answer) {
  vi.stubGlobal("confirm", () => true);
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) =>
    init?.method === "PUT" ? answer() : Response.json(DOCUMENTS),
  ));
  render(<LodgeInstructionsPanel />);
  await screen.findByDisplayValue("opening");
  fireEvent.click(screen.getByRole("button", { name: "Choose Lodge A" }));
  await waitFor(() => expect(screen.getAllByRole("button", { name: /Remove override/ })).not.toHaveLength(0));
  fireEvent.click(screen.getAllByRole("button", { name: /Remove override/ })[0]);
}

beforeEach(() => vi.mocked(toast.error).mockClear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe.each([
  ["a refused save", refuseSave, "Failed to save Opening the Lodge"],
  ["a refused override removal", refuseRemove, "Failed to remove the Opening the Lodge override"],
])("lodge instructions: %s", (_label, refuse, fallback) => {
  it("keeps a worded 403's own sentence, in the toast and the standing notice", async () => {
    await refuse(() => Response.json({ error: WORDED }, { status: 403 }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(WORDED));
    expect(await screen.findByText(WORDED)).toBeInTheDocument();
    expect(screen.queryByText(ADMIN_FORBIDDEN_SAVE_REASON)).not.toBeInTheDocument();
  });

  it("shows the shared reason for a bare 403, never the raw word", async () => {
    await refuse(bareForbiddenReply);

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(ADMIN_FORBIDDEN_SAVE_REASON));
    expect(await screen.findByText(ADMIN_FORBIDDEN_SAVE_REASON)).toBeInTheDocument();
    expect(toast.error).not.toHaveBeenCalledWith("Forbidden");
  });

  it("shows the route's own sentence for a 4xx, with no standing notice", async () => {
    await refuse(() => Response.json({ error: "That document is locked." }, { status: 409 }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("That document is locked."));
    expect(screen.queryByText(ADMIN_FORBIDDEN_SAVE_REASON)).not.toBeInTheDocument();
  });

  it("shows the panel's own sentence for an HTML 502", async () => {
    await refuse(() => htmlErrorPage(502));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(fallback));
  });
});
