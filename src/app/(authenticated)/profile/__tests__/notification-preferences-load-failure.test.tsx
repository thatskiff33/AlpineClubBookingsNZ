// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { NotificationPreferences } from "@/app/(authenticated)/profile/notification-preferences";
import {
  MEMBER_NOTIFICATION_PREFERENCE_KEYS,
  resolveMemberNotificationPreferences,
} from "@/lib/member-notification-preferences";

// ALP-901: a gated officer may open the profile but is refused this route, and
// the card used to store the refusal as the member's preferences: five switches
// with no `aria-checked`, all looking off. A body that is not a whole set of
// preferences is a failed load.
const LOAD_FAILED = "Failed to load notification preferences.";
const preferences = resolveMemberNotificationPreferences({ choreRoster: false });

function jsonResponse(status: number, body: unknown): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
}

function stubFetch(...responses: Response[]) {
  const fetchMock = vi.fn<typeof fetch>();
  for (const response of responses) fetchMock.mockResolvedValueOnce(response);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("NotificationPreferences when the load is not a set of preferences", () => {
  it("shows the failed-load state, and no switch, when the route refuses", async () => {
    stubFetch(jsonResponse(403, { error: "Two-factor verification required" }));

    render(<NotificationPreferences />);

    expect(await screen.findByText(LOAD_FAILED)).toBeInTheDocument();
    expect(screen.queryAllByRole("switch")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
  });

  it("shows the failed-load state when a failed answer happens to carry a set", async () => {
    // The status decides first: a 500 is not the member's preferences.
    stubFetch(jsonResponse(500, preferences));

    render(<NotificationPreferences />);

    expect(await screen.findByText(LOAD_FAILED)).toBeInTheDocument();
    expect(screen.queryAllByRole("switch")).toHaveLength(0);
  });

  it.each([
    ["an error body", { error: "Forbidden" }],
    ["a set with one preference missing", { ...preferences, clubNotices: undefined }],
    ["a set with a preference that is not a boolean", { ...preferences, clubNotices: "yes" }],
    ["nothing", null],
  ])("shows the failed-load state when an OK answer carries %s", async (_name, body) => {
    stubFetch(jsonResponse(200, body));

    render(<NotificationPreferences />);

    expect(await screen.findByText(LOAD_FAILED)).toBeInTheDocument();
    expect(screen.queryAllByRole("switch")).toHaveLength(0);
  });

  it("shows the failed-load state when the answer is not JSON", async () => {
    stubFetch({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError("Unexpected token <");
      },
    } as unknown as Response);

    render(<NotificationPreferences />);

    expect(await screen.findByText(LOAD_FAILED)).toBeInTheDocument();
  });

  it("shows the failed-load state when the request itself fails", async () => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockRejectedValueOnce(new TypeError("Failed to fetch")));

    render(<NotificationPreferences />);

    expect(await screen.findByText(LOAD_FAILED)).toBeInTheDocument();
    expect(screen.queryAllByRole("switch")).toHaveLength(0);
  });

  it("loads a set that carries a key it does not know", async () => {
    // A newer server may answer with more than this card draws.
    stubFetch(jsonResponse(200, { ...preferences, somethingNewer: "ignored" }));

    render(<NotificationPreferences />);

    expect(await screen.findAllByRole("switch")).toHaveLength(5);
    expect(screen.queryByText(LOAD_FAILED)).not.toBeInTheDocument();
  });

  it("gives every switch a true or false aria-checked from a real set", async () => {
    stubFetch(jsonResponse(200, preferences));

    render(<NotificationPreferences />);

    const switches = await screen.findAllByRole("switch");
    expect(switches).toHaveLength(5);
    for (const control of switches) {
      const key = control.id as (typeof MEMBER_NOTIFICATION_PREFERENCE_KEYS)[number];
      expect(MEMBER_NOTIFICATION_PREFERENCE_KEYS).toContain(key);
      expect(control).toHaveAttribute("aria-checked", String(preferences[key]));
    }
    expect(screen.getByLabelText("Chore Roster")).toHaveAttribute("aria-checked", "false");
  });
});

describe("NotificationPreferences when a save is not answered with preferences", () => {
  it.each([
    ["a refusal", jsonResponse(403, { error: "Two-factor verification required" })],
    ["an OK answer that is not a set of preferences", jsonResponse(200, { error: "Forbidden" })],
    ["a failed answer that happens to carry a set", jsonResponse(500, { ...preferences, choreRoster: true })],
  ])("keeps the member's edit open and says the save failed on %s", async (_name, answer) => {
    const user = userEvent.setup();
    const fetchMock = stubFetch(jsonResponse(200, preferences), answer);

    render(<NotificationPreferences />);
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    await user.click(screen.getByLabelText("Chore Roster"));
    await user.click(screen.getByRole("button", { name: "Save Changes" }));

    expect(await screen.findByText("Failed to save preferences")).toBeInTheDocument();
    // Still editing, with the member's change and every switch still a switch.
    expect(screen.getByRole("button", { name: "Save Changes" })).toBeInTheDocument();
    expect(screen.getByLabelText("Chore Roster")).toHaveAttribute("aria-checked", "true");
    for (const control of screen.getAllByRole("switch")) {
      expect(control.getAttribute("aria-checked")).toMatch(/^(true|false)$/);
    }
    // What was sent was a whole set of preferences, never an error body.
    const sent = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
    expect(Object.keys(sent).sort()).toEqual([...MEMBER_NOTIFICATION_PREFERENCE_KEYS].sort());
  });

  it("shows the set the save is answered with, not the member's own edit", async () => {
    const user = userEvent.setup();
    // The server's answer differs from the edit in a switch the member left alone.
    const saved = { ...preferences, choreRoster: true, clubNotices: false };
    stubFetch(jsonResponse(200, preferences), jsonResponse(200, saved));

    render(<NotificationPreferences />);
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    await user.click(screen.getByLabelText("Chore Roster"));
    await user.click(screen.getByRole("button", { name: "Save Changes" }));

    await waitFor(() => expect(screen.getByRole("button", { name: "Edit" })).toBeInTheDocument());
    expect(screen.getByLabelText("Chore Roster")).toHaveAttribute("aria-checked", "true");
    expect(screen.getByLabelText("Club notices")).toHaveAttribute("aria-checked", "false");
    expect(screen.queryByText("Failed to save preferences")).not.toBeInTheDocument();
  });
});
