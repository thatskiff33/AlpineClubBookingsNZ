// @vitest-environment jsdom

/**
 * A refused or unanswered request in the calendar event dialog (#5347). The
 * member calendar and the admin one open the same dialog, so a member is never
 * told about an admin role, and a save that got no answer is never called
 * failed: the create route may have added the event before the reply was lost.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RefusalAudience } from "@/hooks/refused-write";
import { bareForbiddenReply, htmlErrorPage } from "@/lib/__tests__/support/failed-write-cases";
import { itWordsASharedWrite } from "@/lib/__tests__/support/shared-write-cases";
import type { CalendarEventDTO } from "@/lib/calendar-events";
import { requireCalendarDate } from "@/lib/club-time";
import { MEMBER_CALENDAR_CHANGE_FORBIDDEN, MEMBER_MEETING_JOIN_FORBIDDEN } from "@/lib/member-refusal-copy";
import { ADMIN_EVENT_CREATE_FORBIDDEN, ADMIN_MEETING_JOIN_FORBIDDEN, MEETING_JOIN_FAILED } from "../calendar-event-refusals";
import { EventDialog } from "../event-dialog";

type Answer = () => Response | Promise<Response>;

const meeting: CalendarEventDTO = {
  id: "evt-1",
  title: "Committee meeting",
  location: null,
  details: null,
  allDay: false,
  startsAt: "2026-08-03T18:00:00.000Z",
  endsAt: "2026-08-03T19:00:00.000Z",
  isMeeting: true,
  seriesId: null,
  detachedFromSeries: false,
  recurrence: null,
  workPartyEventId: null,
};

const onSaved = vi.fn();
const onOpenChange = vi.fn();

function openDialog(audience: RefusalAudience, answer: Answer, event: CalendarEventDTO | null, canEditExisting = true) {
  vi.stubGlobal("fetch", vi.fn(async () => answer()));
  render(
    <EventDialog
      open
      onOpenChange={onOpenChange}
      event={event}
      initialDate={requireCalendarDate("2026-08-03")}
      canCreate
      canManage
      canEditExisting={canEditExisting}
      audience={audience}
      onSaved={onSaved}
    />,
  );
}

/** What the guards answer on a module-gated path with no session. */
const signedOut: Answer = () => Response.json({ error: "Not found" }, { status: 404 });

const pressDelete = () => {
  fireEvent.click(screen.getByRole("button", { name: "Delete" }));
  const confirm = screen.getByText(/This cannot be undone/).closest<HTMLElement>('[role="dialog"]');
  fireEvent.click([...confirm!.querySelectorAll("button")].find((button) => button.textContent === "Delete")!);
};

const lastRequest = () => vi.mocked(fetch).mock.lastCall;

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function expectDialogKept() {
  expect(onSaved).not.toHaveBeenCalled();
  expect(onOpenChange).not.toHaveBeenCalled();
}

describe("adding an event", () => {
  itWordsASharedWrite({
    submit: async (audience, answer) => {
      openDialog(audience, answer, null);
      fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Winter working bee" } });
      fireEvent.click(screen.getByRole("button", { name: "Create event" }));
    },
    outcome: "the event was added",
    memberForbidden: MEMBER_CALENDAR_CHANGE_FORBIDDEN,
    adminForbidden: ADMIN_EVENT_CREATE_FORBIDDEN,
    expectUnsaved: () => {
      expect(lastRequest()).toEqual(["/api/calendar/events", expect.objectContaining({ method: "POST" })]);
      expectDialogKept();
      expect(screen.getByLabelText("Title")).toHaveValue("Winter working bee");
    },
  });
});

it("names both ways in for adding an event and joining a meeting", () => {
  for (const sentence of [ADMIN_EVENT_CREATE_FORBIDDEN, ADMIN_MEETING_JOIN_FORBIDDEN]) {
    expect(sentence).toContain("It needs Lodge edit access or an active committee role.");
  }
});

describe("editing an event", () => {
  itWordsASharedWrite({
    submit: async (audience, answer) => {
      openDialog(audience, answer, meeting);
      fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Moved meeting" } });
      fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    },
    outcome: "your changes to this event were saved",
    memberForbidden: MEMBER_CALENDAR_CHANGE_FORBIDDEN,
    expectUnsaved: () => {
      expect(lastRequest()).toEqual(["/api/calendar/events/evt-1", expect.objectContaining({ method: "PATCH" })]);
      expectDialogKept();
      expect(screen.getByLabelText("Title")).toHaveValue("Moved meeting");
    },
  });
});

describe("deleting an event", () => {
  itWordsASharedWrite({
    submit: async (audience, answer) => {
      openDialog(audience, answer, meeting);
      pressDelete();
    },
    outcome: "the event was deleted",
    memberForbidden: MEMBER_CALENDAR_CHANGE_FORBIDDEN,
    expectUnsaved: () => {
      expect(lastRequest()).toEqual(["/api/calendar/events/evt-1?scope=single", { method: "DELETE" }]);
      expectDialogKept();
    },
  });
});

it("never tells a signed-out officer the event is gone", async () => {
  openDialog("admin", signedOut, meeting);
  pressDelete();

  expect(await screen.findByText("Could not delete the event. Please try again.")).toBeInTheDocument();
  expect(screen.queryByText("Not found")).not.toBeInTheDocument();
});

describe("a save the server confirmed", () => {
  it("closes the dialog and tells the calendar to load again", async () => {
    openDialog("member", () => Response.json({ event: meeting }, { status: 201 }), null);
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Winter working bee" } });
    fireEvent.click(screen.getByRole("button", { name: "Create event" }));

    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});

describe.each<[RefusalAudience, string]>([
  ["admin", ADMIN_MEETING_JOIN_FORBIDDEN],
  ["member", MEMBER_MEETING_JOIN_FORBIDDEN],
])("joining a meeting, read by the %s", (audience, forbidden) => {
  it.each<[string, Answer, string]>([
    ["a worded 403", () => Response.json({ error: "Password change required" }, { status: 403 }), "Password change required"],
    ["a bare 403", bareForbiddenReply, forbidden],
    ["a worded 400", () => Response.json({ error: "This event is not a meeting." }, { status: 400 }), "This event is not a meeting."],
    ["a signed-out reader's 404", signedOut, MEETING_JOIN_FAILED],
    ["a 500 that carries internal text", () => Response.json({ error: "connect ECONNREFUSED 10.0.0.4" }, { status: 500 }), MEETING_JOIN_FAILED],
    ["a 200 that is not JSON", () => htmlErrorPage(200), MEETING_JOIN_FAILED],
    ["a 200 with no link", () => Response.json({}), MEETING_JOIN_FAILED],
    ["a dropped connection", () => Promise.reject(new TypeError("Failed to fetch")), MEETING_JOIN_FAILED],
  ])("says why for %s and closes the blank tab", async (_label, answer, sentence) => {
    const popup = { location: { href: "" }, opener: {}, close: vi.fn() };
    vi.spyOn(window, "open").mockReturnValue(popup as unknown as Window);
    openDialog(audience, answer, meeting, false);
    fireEvent.click(screen.getByRole("button", { name: /Join meeting/ }));

    expect(await screen.findByText(sentence)).toBeInTheDocument();
    expect(popup.close).toHaveBeenCalled();
    expect(popup.location.href).toBe("");
    if (audience === "member") expect(screen.queryByText(/admin role/i)).not.toBeInTheDocument();
  });
});

it("never says a second Save is safe, because it returns the first event", async () => {
  openDialog("member", () => htmlErrorPage(502), null);
  fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Winter working bee" } });
  fireEvent.click(screen.getByRole("button", { name: "Create event" }));

  expect(await screen.findByText(/look for the event before adding it again/)).toBeInTheDocument();
});
