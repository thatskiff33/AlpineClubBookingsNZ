// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ADMIN_ROOM_OPTIONS_FORBIDDEN } from "@/components/requested-room-refusals";
import { MEMBER_ROOM_OPTIONS_FORBIDDEN } from "@/lib/member-refusal-copy";
import { BookingStayPreferences } from "../_components/booking-stay-preferences";
import type { BookingDetailRecord } from "../_lib/load-booking-detail";
import type { BookingDetailViewer } from "../_lib/booking-detail-viewer";
import type { BookingDetailEditAccess } from "../_lib/booking-detail-edit-access";

/**
 * The booking page is where the room request learns who is reading (#5347). A
 * swap here would tell a member about "your admin role", and send an officer's
 * save to the member route.
 */
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the booking page's room request", () => {
  it.each([
    ["an officer", true, ADMIN_ROOM_OPTIONS_FORBIDDEN, MEMBER_ROOM_OPTIONS_FORBIDDEN],
    ["a member", false, MEMBER_ROOM_OPTIONS_FORBIDDEN, ADMIN_ROOM_OPTIONS_FORBIDDEN],
  ])("words a refusal for %s", async (_who, canSeeAdminTools, shown, notShown) => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "Forbidden" }, { status: 403 })));
    render(
      <BookingStayPreferences
        booking={{ id: "bk-1", lodge: { name: "Lodge" }, requestedRoom: null } as BookingDetailRecord}
        viewer={{ canSeeAdminTools } as BookingDetailViewer}
        access={{ showRequestedRoom: true, canEditRequestedRoom: true } as BookingDetailEditAccess}
        memberArrivalInstructions={null}
      />,
    );

    expect(await screen.findByText(shown)).toBeInTheDocument();
    expect(screen.queryByText(notShown)).not.toBeInTheDocument();
  });
});
