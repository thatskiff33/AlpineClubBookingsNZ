// @vitest-environment jsdom

/**
 * Which waiting-list cards the bed board badges as a linked party (ALP-1364).
 * Booking rows go through the real board builder and into the real list, because
 * the fault was between the two: the list guessed from `parentBookingId`, which
 * a Group Trip joiner's booking carries as well.
 */
import "@testing-library/jest-dom/vitest";
import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { BucketBoard } from "@/app/(admin)/admin/booking-desk/bed-allocation/_components/bucket-board";
import { buildBucketGroups } from "@/app/(admin)/admin/booking-desk/bed-allocation/_components/bucket-groups";
import { getBedAllocationDashboard } from "@/lib/bed-allocation-board";
import { parseDateOnly } from "@/lib/date-only";

vi.mock("@dnd-kit/core", () => ({
  useDroppable: () => ({ setNodeRef: vi.fn(), isOver: false }),
  useDraggable: () => ({ setNodeRef: vi.fn(), attributes: {}, listeners: {}, transform: null, isDragging: false }),
}));

// The board is given its own `db`; this only stops the real client being made on import.
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

const NIGHT = parseDateOnly("2026-07-10");
const CHECK_OUT = parseDateOnly("2026-07-11");
const RANGE = { from: NIGHT, to: CHECK_OUT, fromDate: "2026-07-10", toDate: "2026-07-11" };

const MEMBER_BADGE = "Linked party · member booking";
const NON_MEMBER_BADGE = "Linked party · provisional non-member guests";
const SETTLED_NON_MEMBER_BADGE = "Linked party · non-member guests";

/** One booking row as the board's query returns it, with one guest needing a bed. */
const bookingRow = (id: string, memberId: string | null, fields: object = {}) => ({
  id, memberId, status: "PENDING", createdAt: new Date("2026-06-01T00:00:00.000Z"), checkIn: NIGHT, checkOut: CHECK_OUT,
  lodgeId: "lodge-1", requestedRoomId: null, requestedRoom: null, parentBookingId: null, groupBookingJoin: null,
  originBookingRequest: null, heldForBookingRequest: null, adminCapacityHoldAt: null, wholeLodgeHold: false,
  member: { firstName: id, lastName: "Owner", email: `${id}@example.org` }, organisation: null,
  guests: [{
    id: `${id}-guest`, bookingId: id, firstName: id, lastName: "Guest", ageTier: "ADULT",
    stayStart: NIGHT, stayEnd: CHECK_OUT, nights: [{ stayDate: NIGHT }], member: null,
  }],
  ...fields,
});

/** Renders the waiting list for these rows and returns each card's linked-party badge. */
async function badgesFor(rows: ReturnType<typeof bookingRow>[]) {
  const none = { findMany: vi.fn().mockResolvedValue([]) };
  const dashboard = await getBedAllocationDashboard({
    range: RANGE,
    db: {
      bedAllocationSettings: { findUnique: vi.fn().mockResolvedValue(null) },
      lodgeRoom: none, hutLeaderAssignment: none, bedAllocation: none,
      booking: { findMany: vi.fn(async ({ where }: { where: { wholeLodgeHold?: boolean } }) => (where.wholeLodgeHold ? [] : rows)) },
    } as never,
  });
  const groups = buildBucketGroups(dashboard);
  render(
    <BucketBoard
      bookings={dashboard.bookings}
      groupsByBooking={new Map(rows.map((row) => [row.id, groups.filter((group) => group.bookingId === row.id)]))}
      bedOptions={[]} selectedBeds={{}} onSelectBed={vi.fn()} onAllocate={vi.fn()} onAssignRange={vi.fn()}
      pendingGuestIds={new Set()} highlightedBookingId="" canEdit
    />,
  );
  return Object.fromEntries(rows.map((row) => {
    const card = screen.getAllByTitle(`Booking ${row.id}`)[0]!;
    return [row.id, within(card).queryByText(/^Linked party/)?.textContent ?? null];
  }));
}

describe("the waiting list's linked-party badges (ALP-1364)", () => {
  it("badges neither a Group Trip joiner's booking nor the organiser's", async () => {
    expect(await badgesFor([
      bookingRow("organiser", "member-1"),
      bookingRow("joiner", "member-2", { parentBookingId: "organiser", groupBookingJoin: { id: "join-1" } }),
    ])).toEqual({ organiser: null, joiner: null });
  });

  it("badges both halves of one owner's split booking", async () => {
    expect(await badgesFor([
      bookingRow("member-half", "member-1"),
      bookingRow("guest-half", "member-1", { parentBookingId: "member-half" }),
    ])).toEqual({ "member-half": MEMBER_BADGE, "guest-half": NON_MEMBER_BADGE });
  });

  it.each(["PAID", "CONFIRMED"])("drops \"provisional\" once the guests' half is %s and holds its beds (ALP-1372)", async (status) => {
    expect(await badgesFor([
      bookingRow("member-half", "member-1", { status: "PAID" }),
      bookingRow("guest-half", "member-1", { parentBookingId: "member-half", status }),
    ])).toEqual({ "member-half": MEMBER_BADGE, "guest-half": SETTLED_NON_MEMBER_BADGE });
  });

  it("badges an organiser's own split halves and leaves their joiner out", async () => {
    expect(await badgesFor([
      bookingRow("organiser", "member-1"),
      bookingRow("guest-half", "member-1", { parentBookingId: "organiser" }),
      bookingRow("joiner", "member-2", { parentBookingId: "organiser", groupBookingJoin: { id: "join-1" } }),
    ])).toEqual({ organiser: MEMBER_BADGE, "guest-half": NON_MEMBER_BADGE, joiner: null });
  });
});
