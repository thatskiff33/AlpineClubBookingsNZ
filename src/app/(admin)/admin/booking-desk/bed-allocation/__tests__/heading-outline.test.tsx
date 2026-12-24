// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DashboardPayload } from "@/app/(admin)/admin/booking-desk/bed-allocation/_components/types";
import { expectSoundOutline } from "@/lib/__tests__/support/heading-outline";

/**
 * Bed Allocation's heading outline in every state it renders (#5216,
 * `INV-PUB-006`): the "Bed Allocation" h1, and the preferences, drag-controls,
 * awaiting-allocation and board cards each a level 2 under it. The real board
 * renders (bucket, room table, chips); the drag library and the closed
 * dialogs are stubbed as bed-allocation-board-all-lodges-readonly.test.tsx
 * stubs them, and they draw no heading.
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
vi.mock("@dnd-kit/core", () => ({
  DndContext: ({ children }: { children: ReactNode }) => <div>{children}</div>,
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
vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));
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

function payload(overrides: Partial<DashboardPayload> = {}): DashboardPayload {
  return {
    settings: { autoAllocationEnabled: true, allocationPriorityOrder: [], updatedAt: null, updatedByMemberId: null },
    range: { fromDate: "2026-07-01", toDate: "2026-07-08" },
    rooms: [
      {
        id: "room-1",
        name: "Example Room",
        sortOrder: 1,
        active: true,
        notes: null,
        beds: [
          { id: "bed-1", name: "Bed One", sortOrder: 1, active: true, bedType: "SINGLE", notes: null, bunkGroup: null },
        ],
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
    allocations: [],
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
    suggestedAllocations: [],
    suggestedUnallocatedGuestNights: [],
    warnings: [],
    focusedBooking: null,
    scopedLodgeId: "lodge-1",
    ...overrides,
  } as unknown as DashboardPayload;
}

function serve(answer: () => Response | Promise<Response>) {
  vi.stubGlobal("fetch", vi.fn(async () => answer()));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  access.canEdit = true;
});

const H1 = "Bed Allocation";
const CARDS = [
  "Allocation preferences",
  "Board drag controls",
  "Bookings approved, awaiting allocation",
  "Allocation Board",
];

async function openLodge() {
  render(<AdminBedAllocationPage />);
  fireEvent.click(screen.getByRole("button", { name: "Pick lodge one" }));
}

describe("/admin/booking-desk/bed-allocation heading outline (#5216)", () => {
  it("loading", () => {
    serve(() => new Promise<Response>(() => {}));
    render(<AdminBedAllocationPage />);
    expectSoundOutline(H1);
  });

  it.each([
    ["an officer who can edit", true],
    ["a view-only officer", false],
  ])("loaded, for %s", async (_who, canEdit) => {
    access.canEdit = canEdit;
    serve(() => Response.json(payload()));
    await openLodge();
    await screen.findByText("Waiting Guest");
    for (const name of CARDS) {
      expect(screen.getByRole("heading", { level: 2, name })).toBeInTheDocument();
    }
    expectSoundOutline(H1);
  });

  it("a lodge with no rooms", async () => {
    serve(() => Response.json(payload({ rooms: [] })));
    await openLodge();
    await screen.findByRole("heading", { level: 2, name: "Allocation Board" });
    expectSoundOutline(H1);
  });

  it("the board failed to load", async () => {
    serve(() => Response.json({ error: "Board unavailable" }, { status: 500 }));
    await openLodge();
    await screen.findByText(/Failed to load bed allocation/);
    expectSoundOutline(H1);
  });
});
