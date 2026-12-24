// @vitest-environment jsdom

/**
 * A refused room request reads the right way for whoever is saving it (#5347).
 *
 * One editor serves two routes. The admin route (`PUT` or `DELETE
 * /api/admin/bookings/[id]/requested-room`) needs Bookings edit, so its bare 403
 * is the shared save reason. The member route (`/api/bookings/[id]/requested-room`)
 * sends a bare "Forbidden" 403 for a booking the member does not own, so it
 * must never say "your admin role" to a member. A worded 403 and a route's 4xx
 * sentence keep their words on both, the busy 503 is kept, and any other server
 * fault says the save could not be confirmed, because the write is one
 * transaction a lost connection can follow.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type React from "react";
import { RequestedRoomEditor } from "@/components/requested-room-editor";
import { ADMIN_ROOM_OPTIONS_FORBIDDEN, ROOM_OPTIONS_LOAD_FAILED, ROOM_REQUEST_WRITE, type RoomRequestAudience as Audience } from "@/components/requested-room-refusals";
import { ADMIN_FORBIDDEN_SAVE_REASON } from "@/components/admin/view-only-action";
import { MEMBER_ROOM_OPTIONS_FORBIDDEN, MEMBER_ROOM_REQUEST_NOT_YOURS } from "@/lib/member-refusal-copy";
import { TRANSACTION_CONTENDED_MESSAGE } from "@/lib/transaction-contended-response";
import { unconfirmedServerWriteMessage } from "@/lib/unverified-write-copy";
import { bareForbiddenReply, htmlErrorPage } from "@/lib/__tests__/support/failed-write-cases";

// Radix Select does not open in jsdom; a native select keeps the binding testable.
vi.mock("@/components/ui/select", () => ({
  Select: ({
    value,
    onValueChange,
    children,
  }: {
    value?: string;
    onValueChange?: (value: string) => void;
    children?: React.ReactNode;
  }) => (
    <select
      aria-label="Preferred room select"
      value={value}
      onChange={(event) => onValueChange?.(event.target.value)}
    >
      {children}
    </select>
  ),
  SelectTrigger: (props: Record<string, unknown>) => <span {...props} />,
  SelectValue: () => null,
  SelectContent: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  SelectItem: ({ value, children }: { value: string; children?: React.ReactNode }) => (
    <option value={value}>{children}</option>
  ),
}));

const ALPINE = { id: "room-alpine", name: "Alpine", active: true };
const CEDAR = { id: "room-cedar", name: "Cedar", active: true };
const WRITE_PATHS = {
  admin: "/api/admin/bookings/booking-1/requested-room",
  member: "/api/bookings/booking-1/requested-room",
};
const ROOM_REQUEST_UNCONFIRMED = unconfirmedServerWriteMessage(ROOM_REQUEST_WRITE.outcome, ROOM_REQUEST_WRITE.check);
const WORDED_403 = "Password change required";
const ROUTE_409 = "Your beds have been allocated by the lodge and can no longer be changed here.";

type Answer = (init?: RequestInit) => Response | Promise<Response>;

/** Renders the editor, stages a different room (or no preference) and presses Save. */
async function save(audience: Audience, answer: Answer, staged: string = CEDAR.id) {
  const write = vi.fn(answer);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown, init?: RequestInit) => {
      if (String(input).endsWith("/options")) {
        return Response.json({ rooms: [{ ...ALPINE, bedCount: 4 }, { ...CEDAR, bedCount: 2 }] });
      }
      return write(init);
    }),
  );
  render(
    <RequestedRoomEditor
      bookingId="booking-1"
      initialRoom={ALPINE}
      canEdit
      audience={audience}
    />,
  );
  fireEvent.change(await screen.findByLabelText("Preferred room select"), { target: { value: staged } });
  fireEvent.click(screen.getByRole("button", { name: /save preferred room/i }));
  return write;
}

const alertText = async () => (await screen.findByRole("status")).textContent ?? "";

beforeEach(() => {
  vi.stubGlobal("matchMedia", undefined);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe.each<[Audience, string]>([
  ["admin", "PUT"],
  ["member", "PUT"],
])("Requested room editor: a refused %s save", (audience) => {
  it("keeps a worded 403's own sentence", async () => {
    await save(audience, () => Response.json({ error: WORDED_403 }, { status: 403 }));

    expect(await alertText()).toBe(WORDED_403);
  });

  it("keeps the route's sentence for a 409 and leaves the staged room in place", async () => {
    await save(audience, () => Response.json({ error: ROUTE_409 }, { status: 409 }));

    expect(await alertText()).toBe(ROUTE_409);
    expect(screen.getByLabelText("Preferred room select")).toHaveValue(CEDAR.id);
    expect(screen.queryByText("Saved")).not.toBeInTheDocument();
  });

  it("keeps the busy 503, which says nothing was saved", async () => {
    await save(audience, () =>
      Response.json({ error: TRANSACTION_CONTENDED_MESSAGE }, { status: 503 }),
    );

    expect(await alertText()).toBe(TRANSACTION_CONTENDED_MESSAGE);
  });

  it.each([
    ["a bare 500", () => Response.json({ error: "Requested room update failed" }, { status: 500 })],
    ["a 500 that carries internal text", () => Response.json({ error: "connect ECONNREFUSED 10.0.0.4" }, { status: 500 })],
    ["an HTML 502", () => htmlErrorPage(502)],
  ])("says the save could not be confirmed for %s, never that it failed", async (_name, answer) => {
    await save(audience, answer);

    expect(await alertText()).toBe(ROOM_REQUEST_UNCONFIRMED);
    expect(screen.queryByText(/Could not save|ECONNREFUSED/)).not.toBeInTheDocument();
  });

  it("says the same for a clear (No preference), which is the route's DELETE", async () => {
    const write = await save(audience, () => Response.json({ error: "x" }, { status: 500 }), "none");

    expect(await alertText()).toBe(ROOM_REQUEST_UNCONFIRMED);
    expect(write).toHaveBeenCalledWith(expect.objectContaining({ method: "DELETE" }));
  });
});

describe("Requested room editor: a bare 403", () => {
  it("shows an admin the shared save reason, never the raw word", async () => {
    await save("admin", bareForbiddenReply);

    expect(await alertText()).toBe(ADMIN_FORBIDDEN_SAVE_REASON);
    expect(screen.queryByText("Forbidden")).not.toBeInTheDocument();
  });

  it("tells a member the booking is not theirs to change, with no mention of an admin role", async () => {
    await save("member", bareForbiddenReply);

    const shown = await alertText();
    expect(shown).toBe(MEMBER_ROOM_REQUEST_NOT_YOURS);
    expect(shown).not.toMatch(/admin|Forbidden/i);
  });

  it("does the same for a member whose 403 body cannot be read", async () => {
    await save("member", () => htmlErrorPage(403));

    expect(await alertText()).toBe(MEMBER_ROOM_REQUEST_NOT_YOURS);
  });
});

describe("Requested room editor: a connection that drops", () => {
  it.each<Audience>(["admin", "member"])("never says the %s save failed or shows the browser's words", async (audience) => {
    await save(audience, () => Promise.reject(new TypeError("Failed to fetch")));

    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(/could not verify whether your room request was saved/));
    expect(screen.queryByText(/Failed to fetch|Could not save/)).not.toBeInTheDocument();
  });
});

describe.each<Audience>(["admin", "member"])("Requested room editor: a %s save", (audience) => {
  it("goes to that audience's own route, for a save and for a clear", async () => {
    for (const [staged, stored] of [[CEDAR.id, CEDAR], ["none", null]] as const) {
      await save(audience, () => Response.json({ requestedRoom: stored }), staged);
      expect(await screen.findByText("Saved")).toBeInTheDocument();
      const writes = vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method);
      expect(writes.map(([url]) => url)).toEqual([WRITE_PATHS[audience]]);
      cleanup();
    }
  });

  it("is unconfirmed, never Saved, when a 200 is not JSON, and keeps the staged room", async () => {
    await save(audience, () => htmlErrorPage(200));

    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(/could not verify whether your room request was saved/));
    expect(screen.queryByText("Saved")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Preferred room select")).toHaveValue(CEDAR.id);
  });
});

describe("the rooms to choose from (#5347)", () => {
  function loadOptions(audience: Audience, answer: () => Response | Promise<Response>) {
    vi.stubGlobal("fetch", vi.fn(async () => answer()));
    render(<RequestedRoomEditor bookingId="booking-1" initialRoom={null} canEdit audience={audience} />);
  }

  it.each([
    ["admin", ADMIN_ROOM_OPTIONS_FORBIDDEN],
    ["member", MEMBER_ROOM_OPTIONS_FORBIDDEN],
  ] as const)("says why for a bare 403, in words for the %s", async (audience, sentence) => {
    loadOptions(audience, () => Response.json({ error: "Forbidden" }, { status: 403 }));
    expect(await screen.findByText(sentence)).toBeInTheDocument();
    expect(screen.queryByText("Forbidden")).not.toBeInTheDocument();
  });

  it("never mentions an admin role to a member", () => {
    expect(MEMBER_ROOM_OPTIONS_FORBIDDEN).not.toMatch(/admin|role/i);
    expect(ROOM_OPTIONS_LOAD_FAILED).not.toMatch(/admin|role/i);
  });

  it("keeps a worded 403's sentence", async () => {
    loadOptions("member", () => Response.json({ error: WORDED_403 }, { status: 403 }));
    expect(await screen.findByText(WORDED_403)).toBeInTheDocument();
  });

  it.each([
    ["a 401", () => Response.json({ error: "Unauthorised" }, { status: 401 })],
    ["a 500", () => Response.json({ error: "private database detail" }, { status: 500 })],
    ["an HTML 502", () => htmlErrorPage(502)],
    ["a 200 that is not JSON", () => new Response("<html></html>", { status: 200 })],
    ["a 200 with no list of rooms", () => Response.json({})],
    ["a dropped connection", () => Promise.reject(new TypeError("Failed to fetch"))],
  ] as Array<[string, () => Response | Promise<Response>]>)("says they could not be loaded for %s", async (_label, answer) => {
    loadOptions("member", answer);
    expect((await screen.findByRole("alert")).textContent).toBe(ROOM_OPTIONS_LOAD_FAILED);
  });

  it("says nothing for a lodge that has no rooms to offer", async () => {
    const answer = vi.fn(() => Response.json({ enabled: false, rooms: [] }));
    loadOptions("member", answer);
    await waitFor(() => expect(answer).toHaveBeenCalled());
    await screen.findByLabelText("Preferred room select");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
