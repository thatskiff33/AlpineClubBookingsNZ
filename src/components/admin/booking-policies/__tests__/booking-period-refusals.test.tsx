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
import {
  PERIODS_LOAD_FAILED,
  PERIODS_VIEW_FORBIDDEN,
  periodSavedNotReloaded,
  periodWrites,
  type PeriodWrite,
} from "../booking-period-refusals";
import { BookingPeriodsSection } from "../booking-periods-section";

/**
 * #5347 step 14: the booking periods list and its writes read a refused request
 * the way the minimum stay section does (`minimum-stay-refusals.test.tsx`). The
 * differences come from the routes: no 409, and nothing refuses a repeated
 * create, so its unconfirmed sentence warns of a second period.
 */

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
beforeEach(() => vi.stubGlobal("confirm", () => true));

const PERIOD = {
  id: "p1",
  name: "School Holidays",
  startDate: "2026-07-01T00:00:00.000Z",
  endDate: "2026-07-14T00:00:00.000Z",
  nonMemberHoldEnabled: true,
  nonMemberHoldDays: 5,
  cancellationRules: [],
  active: true,
};
// This club shows no scope select, so no sentence mentions a lodge.
const CLUB_WRITES = periodWrites(false);
const panel: ReactElement = <BookingPeriodsSection />;
const reply = (status: number, body: unknown) => Response.json(body, { status });
const page = () => new Response("<html>Sign in</html>", { status: 200, headers: { "Content-Type": "text/html" } });

/** GETs answer the list (`listAnswer`, told whether a write has gone out); every write answers `write`. */
function serve(write: () => Response, listAnswer: (written: boolean) => Response = () => reply(200, [PERIOD])) {
  let written = false;
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    if (!init?.method) return listAnswer(written);
    written = true;
    return write();
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}
const lists = (fetchMock: ReturnType<typeof serve>) => fetchMock.mock.calls.filter(([, init]) => !init?.method).length;
const dropped = (): never => {
  throw new TypeError("Failed to fetch");
};

const TYPED_NAME = "Typed period name";
type Button = "Delete" | "Deactivate" | "Activate" | "Update Period" | "Create Period";

/** Does the write the way an officer does: a row's button, or the editor's. */
async function press(name: Button) {
  render(panel);
  if (name === "Update Period" || name === "Create Period") {
    const creating = name === "Create Period";
    fireEvent.click(await screen.findByRole("button", { name: creating ? "Add Period" : "Edit" }));
    fireEvent.change(screen.getByLabelText("Period Name"), { target: { value: TYPED_NAME } });
    if (creating) {
      fireEvent.change(screen.getByLabelText("Start Date"), { target: { value: "2026-07-01" } });
      fireEvent.change(screen.getByLabelText("End Date"), { target: { value: "2026-07-14" } });
    }
  }
  fireEvent.click(await screen.findByRole("button", { name }));
}
const says = async (expected: string) => {
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(expected));
  expect(screen.getByRole("alert").textContent).not.toMatch(/Forbidden|Failed to fetch|Unknown error/);
};
const SUCCESS = /^Period (created|updated|deleted)$/;

const WRITES = [
  ["Delete", "delete", PERIOD],
  ["Deactivate", "deactivate", PERIOD],
  ["Activate", "activate", { ...PERIOD, active: false }],
  ["Update Period", "update", PERIOD],
  ["Create Period", "create", PERIOD],
] as const;

describe.each(WRITES)("%s", (button, write: PeriodWrite, row) => {
  const listWith = () => reply(200, [row]);
  const { failed, outcome, check } = CLUB_WRITES[write];
  const editor = write === "update" || write === "create";

  it.each(refusalCases(unconfirmedServerWriteMessage(outcome, check)))("%s", async (_name, answer, expected) => {
    serve(answer, listWith);
    await press(button);
    await says(expected);
  });

  it("keeps the route's own refusal, and says it failed for a 4xx with no sentence", async () => {
    serve(() => reply(404, { error: "Period not found" }), listWith);
    await press(button);
    await says("Period not found");

    cleanup();
    serve(() => reply(400, {}), listWith);
    await press(button);
    await says(failed);
  });

  it.each([
    ["a dropped connection", dropped],
    ["a 2xx that cannot be read", page],
  ])("says %s could not be confirmed, never saved, and leaves the screen as it was", async (_name, answer) => {
    const fetchMock = serve(answer, listWith);
    await press(button);
    await says(unverifiedWriteMessage(outcome, check));
    expect(screen.queryByText(SUCCESS)).not.toBeInTheDocument();
    expect(lists(fetchMock)).toBe(1);
    if (editor) expect(screen.getByLabelText("Period Name")).toHaveValue(TYPED_NAME);
  });

  it("says it was saved when only the reload after it failed, and keeps the list on screen", async () => {
    serve(() => reply(200, { success: true }), (written) => (written ? dropped() : listWith()));
    await press(button);
    await says(
      `Saved: ${outcome}. The list could not be reloaded, so what it shows may be out of date. To see the change, reload the page.`,
    );
    expect(screen.queryByText(SUCCESS)).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Period Name")).not.toBeInTheDocument();
    expect(screen.getByText(row.name)).toBeInTheDocument();
  });

  it("closes the editor, reloads the list and shows no error once saved", async () => {
    const fetchMock = serve(() => reply(200, { success: true }), listWith);
    await press(button);
    await waitFor(() => expect(lists(fetchMock)).toBe(2));
    if (editor || write === "delete") expect(await screen.findByText(SUCCESS)).toBeInTheDocument();
    expect(screen.getByRole("alert")).toBeEmptyDOMElement();
    expect(screen.queryByLabelText("Period Name")).not.toBeInTheDocument();
  });
});

describe("the check an officer is given", () => {
  it("says to choose the same lodge again after a reload, for every write to a lodge's own list", () => {
    const again = 'reload the page, choose the same lodge under "Rules for" again';
    for (const [, write] of WRITES) {
      expect(periodWrites(true)[write].check.toLowerCase()).toContain(again.toLowerCase());
      expect(periodWrites(false)[write].check).not.toMatch(/lodge/i);
      expect(periodSavedNotReloaded(write, true)).toContain(`${again}.`);
      expect(periodSavedNotReloaded(write, false)).not.toMatch(/lodge/i);
    }
  });

  it("warns that creating a listed period again adds a second one, and only there", () => {
    expect(CLUB_WRITES.create.check).toBe(
      "What you entered is still in the form. Note it down if you need it, then reload the page and check the list before trying again. If it is listed, do not create it again: that would add a second period.",
    );
    expect(CLUB_WRITES.update.check).not.toMatch(/second period/);
    expect(CLUB_WRITES.delete.check).toMatch(/A deleted period is no longer listed\.$/);
  });
});

describe("the list's own load", () => {
  it.each(loadRefusalCases(PERIODS_LOAD_FAILED, PERIODS_VIEW_FORBIDDEN))("%s", async (_name, answer, expected) => {
    vi.stubGlobal("fetch", vi.fn(async () => answer()));
    render(panel);
    await says(expected);
  });

  it.each([
    ["a load that never gets an answer", dropped],
    ["a reply that is not a list", page],
    ["a reply that is JSON but not a list", () => reply(200, {})],
  ])("shows the screen's own message for %s", async (_name, answer) => {
    vi.stubGlobal("fetch", vi.fn(async () => answer()));
    render(panel);
    await says(PERIODS_LOAD_FAILED);
  });

  it("names the permission the list needs", () => {
    expect(PERIODS_VIEW_FORBIDDEN).toContain("Bookings view access is required");
  });
});
