// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/hooks/use-admin-area-edit-access", () => ({
  useAdminAreaEditAccess: () => true,
  ADMIN_VIEW_ONLY_ACTION_REASON: "View-only reason",
}));
// Single-lodge club: the scope select renders nothing, so the club-wide list.
vi.mock("@/components/lodge-select", () => ({
  useLodgeOptions: () => ({ lodges: [], loading: false }),
}));

import { loadRefusalCases, refusalCases } from "@/lib/__tests__/support/refund-refusal-cases";
import { unconfirmedServerWriteMessage, unverifiedWriteMessage } from "@/lib/unverified-write-copy";
import { ScopedMinimumNightStaySection } from "./support/scoped-minimum-night-stay-section";
import {
  MIN_STAY_LOAD_FAILED,
  MIN_STAY_VIEW_FORBIDDEN,
  minimumStayWrites,
  type MinimumStayWrite,
} from "../minimum-stay-refusals";

/**
 * #5347 step 13: the minimum stay list and its writes (the editor's create and
 * update, a row's Delete and Activate/Deactivate) read a refused request the one
 * shared way. A worded 403 keeps its sentence, a bare 403 shows the shared save
 * reason (on the list's load, that viewing it needs Bookings view), a 4xx shows the
 * route's sentence, and a server fault, a dropped connection or a 2xx that cannot
 * be read says the result could not be confirmed, because the route's 500 can
 * follow a committed change. Every 409 still reloads the list and says so when the
 * reload fails, and a saved write whose reload fails says it was saved. The route
 * sends no busy 503, so a 503 is just a server fault here.
 *
 * MUTATION PROOF. Put `apiErrorMessageFromResponse(res, "Failed to update")` and
 * `throw new Error(message)` back in the toggle and its bare 403 and 5xx cases
 * fail; do the same in Delete and its cases fail. Read an unreadable 2xx as saved
 * in `sendWrite` and that case fails for every write.
 */

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
beforeEach(() => vi.stubGlobal("confirm", () => true));

const POLICY = {
  id: "m1",
  name: "Winter Saturdays",
  startDate: "2026-07-01T00:00:00.000Z",
  endDate: "2026-09-30T00:00:00.000Z",
  triggerDays: [6],
  minimumNights: 2,
  capacityMode: "HOLD",
  version: 4,
  active: true,
};
// This club shows no scope select, so no sentence mentions a lodge.
const CLUB_WRITES = minimumStayWrites(false);
const panel: ReactElement = <ScopedMinimumNightStaySection />;
const reply = (status: number, body: unknown) => Response.json(body, { status });

/** GETs answer the list (or `listAnswer`); every write answers `write`. */
function serve(write: () => Response, listAnswer: () => Response = () => reply(200, [POLICY])) {
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => (init?.method ? write() : listAnswer()));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}
const lists = (fetchMock: ReturnType<typeof serve>) => fetchMock.mock.calls.filter(([, init]) => !init?.method).length;

const TYPED_NAME = "Typed policy name";
type Button = "Delete" | "Deactivate" | "Activate" | "Update Policy" | "Create Policy";

/** Does the write the way an officer does: a row's button, or the editor's. */
async function press(name: Button) {
  render(panel);
  if (name === "Update Policy" || name === "Create Policy") {
    const creating = name === "Create Policy";
    fireEvent.click(await screen.findByRole("button", { name: creating ? "Add Policy" : "Edit" }));
    fireEvent.change(screen.getByLabelText("Policy Name"), { target: { value: TYPED_NAME } });
    if (creating) {
      fireEvent.change(screen.getByLabelText("Start Date"), { target: { value: "2026-07-01" } });
      fireEvent.change(screen.getByLabelText("End Date"), { target: { value: "2026-09-30" } });
      fireEvent.change(screen.getByLabelText("Exception capacity handling"), { target: { value: "HOLD" } });
    }
  }
  fireEvent.click(await screen.findByRole("button", { name }));
}
const says = async (expected: string) => {
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(expected));
  expect(screen.getByRole("alert").textContent).not.toMatch(/Forbidden|Failed to fetch|Unknown error/);
};

const WRITES = [
  ["Delete", "delete", POLICY],
  ["Deactivate", "deactivate", POLICY],
  ["Activate", "activate", { ...POLICY, active: false }],
  ["Update Policy", "update", POLICY],
  ["Create Policy", "create", POLICY],
] as const;

describe.each(WRITES)("%s", (button, write: MinimumStayWrite, row) => {
  const listWith = () => reply(200, [row]);
  const { failed, outcome, check } = CLUB_WRITES[write];
  const unconfirmed = unconfirmedServerWriteMessage(outcome, check);
  const unread = unverifiedWriteMessage(outcome, check);
  const editor = write === "update" || write === "create";

  it.each(refusalCases(unconfirmed))("%s", async (_name, answer, expected) => {
    serve(answer, listWith);
    await press(button);
    await says(expected);
  });

  it("treats a 503 as an ordinary server fault, because the route sends no busy 503", async () => {
    serve(() => reply(503, { error: "The booking system is busy right now. Nothing was saved, so please try again in a moment." }), listWith);
    await press(button);
    await says(unconfirmed);
    expect(screen.getByRole("alert").textContent).not.toMatch(/Nothing was saved/);
  });

  it("shows a 4xx with no sentence as the list's own failure", async () => {
    serve(() => reply(400, {}), listWith);
    await press(button);
    await says(failed);
  });

  it("keeps the route's not-found sentence", async () => {
    serve(() => reply(404, { error: "Policy not found" }), listWith);
    await press(button);
    await says("Policy not found");
  });

  it("reloads the list on a 409 and shows its sentence", async () => {
    const fetchMock = serve(() => reply(409, { error: "This policy changed since it was loaded. Reload it and try again.", code: "POLICY_VERSION_CONFLICT" }), listWith);
    await press(button);
    await says("This policy changed since it was loaded. Reload it and try again.");
    expect(lists(fetchMock)).toBe(2);
    expect(screen.getByRole("alert").textContent).not.toMatch(/could not be loaded/);
  });

  it("says so when the reload after a 409 fails too", async () => {
    let writes = 0;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method) {
        writes += 1;
        return reply(409, { error: "This policy changed since it was loaded. Reload it and try again." });
      }
      return writes === 0 ? reply(200, [row]) : reply(500, {});
    });
    vi.stubGlobal("fetch", fetchMock);
    await press(button);
    await says("This policy changed since it was loaded. Reload it and try again. The latest policies could not be loaded; try again.");
  });

  it("says a dropped connection could not be confirmed, never failed or 'Failed to fetch'", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method) throw new TypeError("Failed to fetch");
      return reply(200, [row]);
    }));
    await press(button);
    await says(unread);
    expect(screen.getByRole("alert").textContent).not.toContain(failed);
  });

  it("says a 2xx that cannot be read is unconfirmed, never saved, and leaves the screen as it was", async () => {
    const page = () => new Response("<html>Sign in</html>", { status: 200, headers: { "Content-Type": "text/html" } });
    const fetchMock = serve(page, listWith);
    await press(button);
    await says(unread);
    expect(screen.queryByText(/^Minimum stay policy (created|updated|deleted)/)).not.toBeInTheDocument();
    expect(lists(fetchMock)).toBe(1);
    if (editor) expect(screen.getByLabelText("Policy Name")).toHaveValue(TYPED_NAME);
  });

  it("says it was saved when only the reload after it failed", async () => {
    let written = false;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method) {
        written = true;
        return reply(200, { success: true });
      }
      if (written) throw new TypeError("Failed to fetch");
      return listWith();
    }));
    await press(button);
    await says(`Saved: ${outcome}. The list could not be reloaded, so try again below to see it.`);
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it("clears the busy state so the button can be pressed again after a refusal", async () => {
    const fetchMock = serve(() => reply(500, {}), listWith);
    await press(button);
    await says(unconfirmed);
    await waitFor(() => expect(screen.getByRole("button", { name: button })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: button }));
    await waitFor(() => expect(fetchMock.mock.calls.filter(([, init]) => init?.method).length).toBe(2));
  });
});

describe("a row write that succeeds", () => {
  it("shows no error and reloads the list", async () => {
    const fetchMock = serve(() => reply(200, { success: true, policy: { ...POLICY, active: false, version: 5 } }));
    await press("Delete");
    await waitFor(() => expect(lists(fetchMock)).toBe(2));
    expect(screen.getByRole("alert")).toBeEmptyDOMElement();
  });
});

describe("the sentences an officer reads", () => {
  it("say to choose the same lodge again after a reload, for every write to a lodge's own list", () => {
    for (const [, write] of WRITES) {
      expect(minimumStayWrites(true)[write].check).toMatch(/reload the page, choose the same lodge under "Rules for" again and check the list/i);
      expect(CLUB_WRITES[write].check).not.toMatch(/lodge/i);
    }
  });

  it("say to reload and check the list, where a deleted policy stays as Inactive", async () => {
    const check = "Reload the page and check the list before trying again.";
    expect(CLUB_WRITES.delete.check).toBe(`${check} A deleted policy stays listed, marked Inactive.`);
    expect(CLUB_WRITES.activate.check).toBe(check);
    // The word it points at is the badge on screen.
    serve(() => reply(200, {}), () => reply(200, [{ ...POLICY, active: false }]));
    render(panel);
    expect(await screen.findByText("Inactive")).toBeInTheDocument();
  });

  it("tell the officer to note down what is in the editor before reloading", () => {
    for (const write of ["create", "update"] as const) {
      expect(CLUB_WRITES[write].check).toBe(
        "What you entered is still in the form. Note it down if you need it, then reload the page and check the list before trying again.",
      );
    }
  });
});

describe("the list's own load", () => {
  it.each(loadRefusalCases(MIN_STAY_LOAD_FAILED, MIN_STAY_VIEW_FORBIDDEN))("%s", async (_name, answer, expected) => {
    vi.stubGlobal("fetch", vi.fn(async () => answer()));
    render(panel);
    await says(expected);
  });

  it.each([
    ["a load that never gets an answer", async () => { throw new TypeError("Failed to fetch"); }],
    ["a reply that is not a list", async () => new Response("<html>Sign in</html>", { status: 200 })],
    ["a list with an incomplete policy", async () => reply(200, [{ id: "m1" }])],
  ])("shows the screen's own message for %s", async (_name, answer) => {
    vi.stubGlobal("fetch", vi.fn(answer));
    render(panel);
    await says(MIN_STAY_LOAD_FAILED);
  });

  it("names the permission the list needs", () => {
    expect(MIN_STAY_VIEW_FORBIDDEN).toContain("Bookings view access is required");
  });
});
