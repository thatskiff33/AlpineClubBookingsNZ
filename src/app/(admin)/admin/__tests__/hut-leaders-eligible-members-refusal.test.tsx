// @vitest-environment jsdom

/**
 * A read of who is staying that got no answer never says "No adult members have
 * bookings during this date range" (#5347): the officer would hand the lodge to
 * somebody else. The real page and form are rendered, because the sentence is
 * the form's and the read is the page's.
 */

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";
import HutLeadersPage from "@/app/(admin)/admin/lodge-ops/hut-leaders/page";
import { ELIGIBLE_MEMBERS_VIEW_FORBIDDEN_REASON } from "@/app/(admin)/admin/lodge-ops/hut-leaders/_components/use-eligible-members";
import { ADMIN_LOAD_FAILED_ERROR, ADMIN_LOAD_NETWORK_ERROR } from "@/lib/admin-query-error";
import { settleLodgeScopedPage } from "@/lib/__tests__/helpers/lodge-scope-settle";
import { itNeverReadsAFailedListAsEmpty } from "@/lib/__tests__/support/failed-list-cases";

vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
}));
vi.mock("@/components/club-identity-provider", () => ({
  useClubIdentity: () => ({ hutLeaderLabel: "Hut Leader" }),
}));
vi.mock("@/components/admin/occupancy-calendar", () => ({ OccupancyCalendar: () => null }));

type Answer = () => Response | Promise<Response>;
const NOBODY = /No adult members have bookings during this date range/;

async function pickNights(answer: Answer) {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/admin/lodges") return Response.json({ lodges: [{ id: "lodge-1", name: "Lodge One" }] });
    if (url.startsWith("/api/admin/hut-leaders/eligible-members")) return answer();
    if (url.startsWith("/api/admin/hut-leaders/unassigned-dates")) return Response.json({ unassignedDates: [] });
    if (url.startsWith("/api/admin/hut-leaders?")) return Response.json({ assignments: [] });
    return Response.json({});
  }));
  render(<HutLeadersPage />);
  await settleLodgeScopedPage("/api/admin/hut-leaders?lodgeId=");
  fireEvent.change(screen.getByLabelText("Start Date"), { target: { value: "2099-07-10" } });
  fireEvent.change(screen.getByLabelText("Last night"), { target: { value: "2099-07-12" } });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Hut Leaders: who is staying on the picked nights", () => {
  itNeverReadsAFailedListAsEmpty({
    load: pickNights,
    key: "members",
    viewForbidden: ELIGIBLE_MEMBERS_VIEW_FORBIDDEN_REASON,
    failed: ADMIN_LOAD_FAILED_ERROR,
    dropped: ADMIN_LOAD_NETWORK_ERROR,
    empty: NOBODY,
  });

  it("drops the refusal once other nights answer", async () => {
    let answer: Answer = () => Response.json({ error: "Forbidden" }, { status: 403 });
    await pickNights(() => answer());
    await screen.findByRole("alert");
    answer = () => Response.json({ members: [] });
    fireEvent.change(screen.getByLabelText("Last night"), { target: { value: "2099-07-13" } });

    expect(await screen.findByText(NOBODY)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("ignores a refusal for earlier nights that lands after other nights answered", async () => {
    let refuse!: () => void;
    const slow = new Promise<Response>((resolve) => {
      refuse = () => resolve(Response.json({ error: "Forbidden" }, { status: 403 }));
    });
    const answers: Answer[] = [() => slow, () => Response.json({ members: [] })];
    await pickNights(() => answers.shift()!());
    await waitFor(() => expect(answers).toHaveLength(1));
    fireEvent.change(screen.getByLabelText("Last night"), { target: { value: "2099-07-13" } });
    await screen.findByText(NOBODY);
    await act(async () => refuse());

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByText(NOBODY)).toBeInTheDocument();
  });
});
