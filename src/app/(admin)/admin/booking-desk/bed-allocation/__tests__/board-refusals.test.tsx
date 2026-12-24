// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DashboardPayload } from "@/app/(admin)/admin/booking-desk/bed-allocation/_components/types";
import { BOARD_VIEW_FORBIDDEN, BOARD_WRITE_UNCONFIRMED } from "@/components/admin/bed-desk-refusals";
import { BOARD_LODGE_MISMATCH_CODE, BOARD_LODGE_MISMATCH_MESSAGE } from "@/lib/bed-allocation-board-scope";
import { contendedRefusalCases, loadRefusalCases } from "@/lib/__tests__/support/refund-refusal-cases";

/**
 * #5347 step 12a: the bed allocation board reads a refused reply the shared way.
 * The load is a read, so its bare 403 says the role cannot view the board
 * (Bookings view, the route's guard). Auto allocation, approval and the guest
 * allocations are writes: a bare 403 shows the shared reason, a 4xx the route's
 * sentence, a 5xx the screen's own message, and the route's busy 503 is kept. A
 * dropped connection or an unreadable success reply says the outcome could not
 * be confirmed, never "Failed to fetch" or "failed". The board's LODGE_MISMATCH
 * 409 is still read by its code.
 *
 * MUTATION PROOF. Put `apiErrorMessageFromResponse(response, "<fallback>")` back
 * in `fetchBoardDashboard` or `boardWriteRefusal`, or the old `"Failed to
 * allocate bed"` in a catch, and the cases for that site fail.
 */

const access = vi.hoisted(() => ({ canEdit: true }));

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams("from=2026-07-01&to=2026-07-08"),
}));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
// The stand-in keeps the latest drop handler so a test can drop a guest on a bed.
const drag = vi.hoisted(() => ({ onDragEnd: null as null | ((event: unknown) => void) }));
vi.mock("@dnd-kit/core", () => ({
  DndContext: ({ children, onDragEnd }: { children: ReactNode; onDragEnd?: (event: unknown) => void }) => {
    drag.onDragEnd = onDragEnd ?? null;
    return <div>{children}</div>;
  },
  DragOverlay: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  KeyboardSensor: class {},
  PointerSensor: class {},
  closestCenter: vi.fn(),
  useSensor: vi.fn(),
  useSensors: () => [],
  useDroppable: () => ({ setNodeRef: vi.fn(), isOver: false }),
  useDraggable: () => ({
    attributes: {},
    listeners: {},
    setNodeRef: vi.fn(),
    transform: null,
    isDragging: false,
  }),
}));
const toastMocks = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() }));
vi.mock("sonner", () => ({ toast: toastMocks }));
vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => access.canEdit,
}));
vi.mock("@/components/club-identity-provider", () => ({
  useClubIdentity: () => ({ hutLeaderLabel: "Hut Leader" }),
}));
vi.mock("@/components/lodge-select", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/components/lodge-select");
  return {
    ...actual,
    LodgeSelect: ({ onChange }: { onChange: (value: string | null, source: "user" | "auto") => void }) => (
      <button type="button" onClick={() => onChange("lodge-1", "user")}>
        Pick lodge one
      </button>
    ),
    useLodgeOptions: () => ({
      lodges: [
        { id: "lodge-1", name: "Alpine Lodge" },
        { id: "lodge-2", name: "River Lodge" },
      ],
      loading: false,
      failed: false,
      reload: vi.fn(),
    }),
  };
});
vi.mock("@/components/admin/bed-allocation-removal-dialog", () => ({
  bedAllocationRemovalCategoryForAnchor: () => "MANUAL_DRAFT",
  useBedAllocationRemovalDialog: () => ({ openRemovalDialog: vi.fn(), dialog: null }),
}));
vi.mock("@/components/admin/bed-allocation-move-dialog", () => ({
  useBedAllocationMoveDialog: () => ({ openMoveDialog: vi.fn(), dialog: null }),
}));
vi.mock("@/components/admin/bed-range-assign-dialog", () => ({
  BedRangeAssignDialog: () => null,
}));

import AdminBedAllocationPage from "@/app/(admin)/admin/booking-desk/bed-allocation/page";

function payload(overrides: Record<string, unknown> = {}): DashboardPayload {
  const base = {
    settings: { autoAllocationEnabled: true, allocationPriorityOrder: [], updatedAt: null, updatedByMemberId: null },
    range: { fromDate: "2026-07-01", toDate: "2026-07-08" },
    rooms: [
      {
        id: "room-1",
        name: "Example Room",
        sortOrder: 1,
        active: true,
        notes: null,
        beds: [{ id: "bed-1", name: "Bed One", sortOrder: 1, active: true, bedType: "SINGLE", notes: null, bunkGroup: null }],
      },
    ],
    bookings: [
      {
        id: "booking-1",
        status: "CONFIRMED",
        holdsCapacity: true,
        createdAt: "2026-06-01",
        checkIn: "2026-07-01",
        checkOut: "2026-07-03",
        memberName: "Ken King",
        requestedRoom: null,
        parentBookingId: null,
        wholeLodgeHold: false,
        overlapsExclusiveHold: false,
        guests: [{ id: "guest-1", stayStart: "2026-07-01", stayEnd: "2026-07-03" }],
      },
    ],
    // One draft bed night, so approving has something to approve.
    allocations: [
      {
        id: "alloc-1",
        bookingId: "booking-1",
        bookingGuestId: "guest-2",
        guestName: "Placed Guest",
        guestAgeTier: "ADULT",
        roomId: "room-1",
        roomName: "Example Room",
        bedId: "bed-1",
        bedName: "Bed One",
        stayDate: "2026-07-01",
        source: "AUTO",
        approvedAt: null,
        approvedByName: null,
        bookingStatus: "CONFIRMED",
        holdsCapacity: true,
        isSecondOccupant: false,
      },
    ],
    unallocatedGuestNights: [
      {
        bookingId: "booking-1",
        bookingGuestId: "guest-1",
        guestName: "Waiting Guest",
        guestAgeTier: "ADULT",
        memberName: "Ken King",
        stayDate: "2026-07-02",
      },
    ],
    exclusiveHolds: [],
    custodianHolds: [],
    // One suggestion, so Run Auto Allocation is enabled.
    suggestedAllocations: [
      { bookingId: "booking-1", bookingGuestId: "guest-1", roomId: "room-1", bedId: "bed-1", stayDate: "2026-07-02" },
    ],
    suggestedUnallocatedGuestNights: [],
    warnings: [],
    focusedBooking: null,
    scopedLodgeId: "lodge-1",
    ...overrides,
  };
  return base as unknown as DashboardPayload;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  access.canEdit = true;
});

type Answer = () => Response | Promise<Response>;
const dropped: Answer = () => Promise.reject(new TypeError("Failed to fetch"));
const unreadableOk: Answer = () => new Response("<html>not json</html>", { status: 200 });
const json = (body: unknown, status = 200): Answer => () => Response.json(body, { status });

/** The board read answers `boardRead`; every write answers `write`. */
function serve({ boardRead = json(payload()), write }: { boardRead?: Answer; write?: Answer }) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) =>
    String(input).startsWith("/api/admin/bed-allocation?") ? boardRead() : (write ?? json({}))(),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}
async function openLodge() {
  render(<AdminBedAllocationPage />);
  fireEvent.click(screen.getByRole("button", { name: "Pick lodge one" }));
}
const errorShown = (expected: string) =>
  waitFor(() => expect(toastMocks.error).toHaveBeenCalledWith(expected));
const notTheBrowsersWords = () => {
  for (const call of toastMocks.error.mock.calls) expect(call[0]).not.toMatch(/Failed to fetch|Forbidden/);
};

describe("loading the board", () => {
  it.each(loadRefusalCases("Failed to load bed allocation", BOARD_VIEW_FORBIDDEN))("%s", async (_n, answer, expected) => {
    serve({ boardRead: answer });
    await openLodge();
    expect(await screen.findByText(expected)).toBeInTheDocument();
    notTheBrowsersWords();
  });
  it.each([
    ["a dropped connection", dropped],
    ["a success reply that cannot be read", unreadableOk],
  ])("%s shows the screen's own message", async (_n, answer) => {
    serve({ boardRead: answer });
    await openLodge();
    expect(await screen.findByText("Failed to load bed allocation")).toBeInTheDocument();
    notTheBrowsersWords();
  });
  it("names the permission the board read needs: Bookings view", () => {
    expect(BOARD_VIEW_FORBIDDEN).toMatch(/Bookings view access is required/);
  });
  it("still reads the lodge-mismatch 409 by its code, and shows its own explanation", async () => {
    serve({ boardRead: json({ error: "Some other words", code: BOARD_LODGE_MISMATCH_CODE }, 409) });
    await openLodge();
    expect((await screen.findAllByText(BOARD_LODGE_MISMATCH_MESSAGE)).length).toBeGreaterThan(0);
    expect(screen.queryByText("Some other words")).not.toBeInTheDocument();
  });
  it("shows a 409 with another code as the route's own sentence", async () => {
    serve({ boardRead: json({ error: "That window is not allowed.", code: "SOMETHING_ELSE" }, 409) });
    await openLodge();
    expect(await screen.findByText("That window is not allowed.")).toBeInTheDocument();
    expect(screen.queryByText(BOARD_LODGE_MISMATCH_MESSAGE)).not.toBeInTheDocument();
  });
});

describe("running auto allocation and approving", () => {
  const run = async (name: string) => {
    await openLodge();
    fireEvent.click(await screen.findByRole("button", { name }));
  };
  it.each(contendedRefusalCases("Request failed"))("auto allocation: %s", async (_n, answer, expected) => {
    serve({ write: answer });
    await run("Run Auto Allocation");
    await errorShown(expected);
    notTheBrowsersWords();
  });
  it.each(contendedRefusalCases("Request failed"))("approving: %s", async (_n, answer, expected) => {
    serve({ write: answer });
    await run("Approve Visible");
    await errorShown(expected);
  });
  it("auto allocation: a dropped connection says it could not be confirmed", async () => {
    serve({ write: dropped });
    await run("Run Auto Allocation");
    await errorShown(BOARD_WRITE_UNCONFIRMED.auto);
    notTheBrowsersWords();
  });
  it("approving: a dropped connection says it could not be confirmed", async () => {
    serve({ write: dropped });
    await run("Approve Visible");
    await errorShown(BOARD_WRITE_UNCONFIRMED.approve);
    notTheBrowsersWords();
  });
});

describe("allocating a waiting guest", () => {
  /** Drops guest-1 on a bed night, as the drag library would. */
  const drop = async (singleNight: boolean) => {
    await openLodge();
    await screen.findByText("Waiting Guest");
    if (singleNight) fireEvent.click(screen.getByRole("checkbox", { name: /Single-night drag mode/ }));
    await act(async () => {
      drag.onDragEnd?.({
        active: { data: { current: { type: "bucket-guest", bookingGuestId: "guest-1" } } },
        over: { data: { current: { type: "cell", bedId: "bed-1", stayDate: "2026-07-02" } } },
      });
    });
  };
  // Both routes write their audit entry after the commit, so a server fault
  // other than the busy 503 may follow a saved bed: unconfirmed, not "Failed".
  const ALLOCATE_FAILED = "Failed to allocate bed";
  const allocateCases = contendedRefusalCases(ALLOCATE_FAILED).map(([name, answer, expected]) => [
    name, answer, expected === ALLOCATE_FAILED && answer().status >= 500 ? BOARD_WRITE_UNCONFIRMED.allocate : expected,
  ] as const);
  it.each(allocateCases)("full stay: %s", async (_n, answer, expected) => {
    serve({ write: answer });
    await drop(false);
    await errorShown(expected);
  });
  it.each(allocateCases.filter(([name]) => !/^a 4xx/.test(name)))(
    "one night: %s",
    async (_n, answer, expected) => {
      serve({ write: answer });
      await drop(true);
      await errorShown(expected);
    },
  );
  it("one night: a 409 still says the bed was just taken", async () => {
    serve({ write: json({ error: "Bed taken" }, 409) });
    await drop(true);
    await waitFor(() =>
      expect(toastMocks.warning).toHaveBeenCalledWith("That bed was just taken for 2026-07-02 — refreshing the board"),
    );
  });
  it("one night: a 4xx other than 409 shows the route's sentence", async () => {
    serve({ write: json({ error: "That night is not bookable." }, 400) });
    await drop(true);
    await errorShown("That night is not bookable.");
  });
  it.each([
    ["full stay", false],
    ["one night", true],
  ])("%s: a dropped connection says the allocation could not be confirmed", async (_n, singleNight) => {
    serve({ write: dropped });
    await drop(singleNight);
    await errorShown(BOARD_WRITE_UNCONFIRMED.allocate);
    notTheBrowsersWords();
  });
  it("full stay: a success reply that cannot be read says the allocation could not be confirmed", async () => {
    serve({ write: unreadableOk });
    await drop(false);
    await errorShown(BOARD_WRITE_UNCONFIRMED.allocate);
  });
});
