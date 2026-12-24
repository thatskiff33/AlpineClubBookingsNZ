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

import { refusalCases } from "@/lib/__tests__/support/refund-refusal-cases";
import { MinimumNightStaySection } from "../minimum-night-stay-section";
import {
  MIN_STAY_DELETE_FAILED,
  MIN_STAY_TOGGLE_FAILED,
  minimumStayRowServerUnconfirmed,
  minimumStayRowUnconfirmed,
  type MinimumStayRowWrite,
} from "../minimum-stay-row-refusals";

/**
 * #5347 step 13: a minimum stay row's Delete and Activate/Deactivate read a
 * refused request the one shared way. A worded 403 keeps its sentence, a bare 403
 * shows the shared save reason, a 4xx shows the route's sentence, and a server
 * fault or dropped connection says the result could not be confirmed, because the
 * route's 500 can follow a committed change. Every 409 still reloads the list and
 * says so when the reload fails. The route sends no busy 503, so a 503 is just a
 * server fault here.
 *
 * MUTATION PROOF. Put `apiErrorMessageFromResponse(res, "Failed to update")` and
 * `throw new Error(message)` back in the toggle and its bare 403 and 5xx cases
 * fail; do the same in Delete and its cases fail.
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
const panel: ReactElement = <MinimumNightStaySection />;
const reply = (status: number, body: unknown) => Response.json(body, { status });

/** GETs answer the list (or `listAnswer`); every write answers `write`. */
function serve(write: () => Response, listAnswer: () => Response = () => reply(200, [POLICY])) {
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => (init?.method ? write() : listAnswer()));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}
const lists = (fetchMock: ReturnType<typeof serve>) => fetchMock.mock.calls.filter(([, init]) => !init?.method).length;

async function press(name: "Delete" | "Deactivate" | "Activate") {
  render(panel);
  fireEvent.click(await screen.findByRole("button", { name }));
}
const says = async (expected: string) => {
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(expected));
  expect(screen.getByRole("alert").textContent).not.toMatch(/Forbidden|Failed to fetch|Unknown error/);
};

const WRITES = [
  ["Delete", "delete", MIN_STAY_DELETE_FAILED, POLICY],
  ["Deactivate", "deactivate", MIN_STAY_TOGGLE_FAILED, POLICY],
  ["Activate", "activate", MIN_STAY_TOGGLE_FAILED, { ...POLICY, active: false }],
] as const;

describe.each(WRITES)("%s", (button, write: MinimumStayRowWrite, failed, row) => {
  const listWith = () => reply(200, [row]);
  const unconfirmed = minimumStayRowServerUnconfirmed(write);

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
    await says(minimumStayRowUnconfirmed(write));
    expect(screen.getByRole("alert").textContent).not.toContain(failed);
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
  it("name the write and say to reload and check the list", () => {
    expect(minimumStayRowServerUnconfirmed("delete")).toBe(
      "We could not confirm whether the minimum stay policy was deleted. Reload the page and check the list before trying again.",
    );
    expect(minimumStayRowUnconfirmed("activate")).toContain("whether the minimum stay policy was activated");
  });
});

describe("the list's own load", () => {
  it("never shows the bare word 'Forbidden' for a refused load", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply(403, { error: "Forbidden" })));
    render(panel);
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Failed to fetch minimum stay policies"));
    expect(screen.getByRole("alert").textContent).not.toMatch(/Forbidden/);
  });
});
