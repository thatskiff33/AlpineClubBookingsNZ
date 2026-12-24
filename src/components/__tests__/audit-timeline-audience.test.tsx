// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import userEvent from "@testing-library/user-event";
import { cleanup, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MEMBER_HISTORY_VIEW_FORBIDDEN,
  MemberHistoryGroup,
} from "@/app/(admin)/admin/membership/members/[id]/_components/member-history-group";
import { AccountActivityTimeline } from "@/app/(authenticated)/profile/account-activity-timeline";
import { MEMBER_ACTIVITY_VIEW_FORBIDDEN } from "@/lib/member-refusal-copy";

/**
 * One timeline serves a member's own profile and an officer's view of a member,
 * and each place hands it the sentence for its reader (#5347). A swap would tell
 * a member about "your admin role".
 */
beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "Forbidden" }, { status: 403 })));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("a refused audit timeline", () => {
  it("reads as a member's own on the profile page", async () => {
    render(<AccountActivityTimeline />);
    expect(await screen.findByText(MEMBER_ACTIVITY_VIEW_FORBIDDEN)).toBeInTheDocument();
    expect(screen.queryByText(MEMBER_HISTORY_VIEW_FORBIDDEN)).not.toBeInTheDocument();
  });

  it("reads as an officer's on the member's history", async () => {
    render(<MemberHistoryGroup memberId="member-1" bookings={[]} />);
    await userEvent.click(screen.getByRole("tab", { name: "Audit Log" }));
    expect(await screen.findByText(MEMBER_HISTORY_VIEW_FORBIDDEN)).toBeInTheDocument();
    expect(screen.queryByText(MEMBER_ACTIVITY_VIEW_FORBIDDEN)).not.toBeInTheDocument();
  });
});
