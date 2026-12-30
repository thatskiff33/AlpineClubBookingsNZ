import { readFileSync } from "fs";
import path from "path";
import { describe, expect, it, vi } from "vitest";
import { parseDateOnly } from "@/lib/date-only";
import {
  BED_ALLOCATION_MAX_MATCHING_LAYOUTS,
  buildFirstFitBedAllocationPlan,
  replaceBedAllocationsForBooking,
  type BedAllocationBooking,
  type BedAllocationRoom,
} from "@/lib/bed-allocation";
import type { BedAllocationAgeTier } from "@/lib/bed-allocation-age-mix";
import { BED_ALLOCATION_PRIORITY_VOCABULARY } from "@/lib/bed-allocation-settings";

const rooms: BedAllocationRoom[] = [
  {
    id: "room-b",
    name: "Room B",
    sortOrder: 2,
    beds: [
      { id: "bed-b1", roomId: "room-b", name: "B1", sortOrder: 1 },
    ],
  },
  {
    id: "room-a",
    name: "Room A",
    sortOrder: 1,
    beds: [
      { id: "bed-a2", roomId: "room-a", name: "A2", sortOrder: 2 },
      { id: "bed-a1", roomId: "room-a", name: "A1", sortOrder: 1 },
    ],
  },
];

function booking(
  id: string,
  createdAt: string,
  guestId: string,
  requestedRoomId: string | null = null,
): BedAllocationBooking {
  return {
    id,
    createdAt: new Date(createdAt),
    requestedRoomId,
    guests: [
      {
        id: guestId,
        bookingId: id,
        stayStart: parseDateOnly("2026-07-01"),
        stayEnd: parseDateOnly("2026-07-03"),
      },
    ],
  };
}

function multiGuestBooking(
  id: string,
  createdAt: string,
  guests: Array<{
    id: string;
    ageTier?: BedAllocationAgeTier;
    familyGroupIds?: string[];
    stayStart?: string;
    stayEnd?: string;
  }>,
  requestedRoomId: string | null = null,
): BedAllocationBooking {
  return {
    id,
    createdAt: new Date(createdAt),
    requestedRoomId,
    guests: guests.map((guest) => ({
      id: guest.id,
      bookingId: id,
      ageTier: guest.ageTier ?? "ADULT",
      familyGroupIds: guest.familyGroupIds,
      stayStart: parseDateOnly(guest.stayStart ?? "2026-07-01"),
      stayEnd: parseDateOnly(guest.stayEnd ?? "2026-07-02"),
    })),
  };
}

function readRepoFile(relativePath: string) {
  // Test helper: reads a fixed repo file under process.cwd(); relativePath is test-controlled, not user input.
  return readFileSync(path.resolve(process.cwd(), relativePath), "utf8");
}

function permutations<T>(values: readonly T[]): T[][] {
  if (values.length === 0) return [[]];
  return values.flatMap((value, index) =>
    permutations(values.filter((_, candidateIndex) => candidateIndex !== index)).map(
      (rest) => [value, ...rest],
    ),
  );
}

type ArrayFilter = (
  this: unknown[],
  predicate: (value: unknown, index: number, array: unknown[]) => unknown,
  thisArg?: unknown,
) => unknown[];

function isAllocationRow(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row.bookingId === "string" &&
    typeof row.bookingGuestId === "string" &&
    typeof row.roomId === "string" &&
    typeof row.bedId === "string" &&
    typeof row.stayDate === "string" &&
    (row.source === "AUTO" || row.source === "MANUAL")
  );
}

function measureAllocationFilterVisits<T>(
  maxVisits: number,
  run: () => T,
): { result: T; visits: number } {
  const descriptor = Object.getOwnPropertyDescriptor(Array.prototype, "filter");
  if (!descriptor || typeof descriptor.value !== "function") {
    throw new Error("Array.prototype.filter is not available to instrument");
  }
  const originalFilter = descriptor.value as ArrayFilter;
  let visits = 0;
  const measuredFilter: ArrayFilter = function (predicate, thisArg) {
    if (this.length > 0 && isAllocationRow(this[0])) {
      visits += this.length;
      if (visits > maxVisits) {
        throw new Error(
          `Allocation-row filter work reached ${visits} visits and exceeded the deterministic ${maxVisits}-visit budget`,
        );
      }
    }
    return Reflect.apply(originalFilter, this, [predicate, thisArg]) as unknown[];
  };

  Object.defineProperty(Array.prototype, "filter", {
    ...descriptor,
    value: measuredFilter,
  });
  try {
    return { result: run(), visits };
  } finally {
    Object.defineProperty(Array.prototype, "filter", descriptor);
  }
}

describe("bed allocation planner", () => {
  it("does nothing when the module is disabled", () => {
    expect(
      buildFirstFitBedAllocationPlan({
        enabled: false,
        rooms,
        bookings: [booking("booking-1", "2026-06-01", "guest-1")],
      }),
    ).toEqual({ allocations: [], unallocatedGuestNights: [] });
  });

  it("allocates guest nights to active beds in room and bed sort order", () => {
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      rooms,
      bookings: [booking("booking-1", "2026-06-01", "guest-1")],
    });

    expect(plan.unallocatedGuestNights).toEqual([]);
    expect(plan.allocations).toEqual([
      {
        bookingId: "booking-1",
        bookingGuestId: "guest-1",
        roomId: "room-a",
        bedId: "bed-a1",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
      {
        bookingId: "booking-1",
        bookingGuestId: "guest-1",
        roomId: "room-a",
        bedId: "bed-a1",
        stayDate: "2026-07-02",
        source: "AUTO",
      },
    ]);
  });

  it("allocates bookings FIFO and reports unallocated guest nights when beds are full", () => {
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      rooms: [
        {
          id: "room-a",
          name: "Room A",
          beds: [{ id: "bed-a1", roomId: "room-a", name: "A1" }],
        },
      ],
      bookings: [
        booking("booking-newer", "2026-06-02", "guest-newer"),
        booking("booking-older", "2026-06-01", "guest-older"),
      ],
      occupiedBedNights: [{ bedId: "bed-a1", stayDate: "2026-07-02" }],
    });

    expect(plan.allocations).toEqual([
      {
        bookingId: "booking-older",
        bookingGuestId: "guest-older",
        roomId: "room-a",
        bedId: "bed-a1",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
    ]);
    expect(plan.unallocatedGuestNights).toEqual([
      {
        bookingId: "booking-older",
        bookingGuestId: "guest-older",
        stayDate: "2026-07-02",
        reason: "NO_BED_AVAILABLE",
      },
      {
        bookingId: "booking-newer",
        bookingGuestId: "guest-newer",
        stayDate: "2026-07-01",
        reason: "NO_BED_AVAILABLE",
      },
      {
        bookingId: "booking-newer",
        bookingGuestId: "guest-newer",
        stayDate: "2026-07-02",
        reason: "NO_BED_AVAILABLE",
      },
    ]);
  });

  it("keeps booking guests together in one room when capacity allows", () => {
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      rooms: [
        {
          id: "room-a",
          name: "Room A",
          sortOrder: 1,
          beds: [
            { id: "bed-a1", roomId: "room-a", name: "A1", sortOrder: 1 },
            { id: "bed-a2", roomId: "room-a", name: "A2", sortOrder: 2 },
            { id: "bed-a3", roomId: "room-a", name: "A3", sortOrder: 3 },
          ],
        },
        {
          id: "room-b",
          name: "Room B",
          sortOrder: 2,
          beds: [
            { id: "bed-b1", roomId: "room-b", name: "B1", sortOrder: 1 },
            { id: "bed-b2", roomId: "room-b", name: "B2", sortOrder: 2 },
            { id: "bed-b3", roomId: "room-b", name: "B3", sortOrder: 3 },
          ],
        },
      ],
      bookings: [
        multiGuestBooking("booking-family", "2026-06-01", [
          { id: "adult-1", ageTier: "ADULT" },
          { id: "adult-2", ageTier: "ADULT" },
          { id: "child-1", ageTier: "CHILD" },
        ]),
      ],
    });

    expect(plan.unallocatedGuestNights).toEqual([]);
    expect(plan.allocations).toEqual([
      {
        bookingId: "booking-family",
        bookingGuestId: "adult-1",
        roomId: "room-a",
        bedId: "bed-a1",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
      {
        bookingId: "booking-family",
        bookingGuestId: "adult-2",
        roomId: "room-a",
        bedId: "bed-a2",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
      {
        bookingId: "booking-family",
        bookingGuestId: "child-1",
        roomId: "room-a",
        bedId: "bed-a3",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
    ]);
  });

  it("splits adults with minors when no single room can fit the booking", () => {
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      rooms: [
        {
          id: "room-a",
          name: "Room A",
          sortOrder: 1,
          beds: [
            { id: "bed-a1", roomId: "room-a", name: "A1", sortOrder: 1 },
            { id: "bed-a2", roomId: "room-a", name: "A2", sortOrder: 2 },
          ],
        },
        {
          id: "room-b",
          name: "Room B",
          sortOrder: 2,
          beds: [
            { id: "bed-b1", roomId: "room-b", name: "B1", sortOrder: 1 },
            { id: "bed-b2", roomId: "room-b", name: "B2", sortOrder: 2 },
          ],
        },
      ],
      bookings: [
        multiGuestBooking("booking-family", "2026-06-01", [
          { id: "adult-1", ageTier: "ADULT" },
          { id: "adult-2", ageTier: "ADULT" },
          { id: "child-1", ageTier: "CHILD" },
          { id: "youth-1", ageTier: "YOUTH" },
        ]),
      ],
    });

    expect(plan.unallocatedGuestNights).toEqual([]);
    expect(plan.allocations).toEqual([
      {
        bookingId: "booking-family",
        bookingGuestId: "adult-1",
        roomId: "room-a",
        bedId: "bed-a1",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
      {
        bookingId: "booking-family",
        bookingGuestId: "child-1",
        roomId: "room-a",
        bedId: "bed-a2",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
      {
        bookingId: "booking-family",
        bookingGuestId: "adult-2",
        roomId: "room-b",
        bedId: "bed-b1",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
      {
        bookingId: "booking-family",
        bookingGuestId: "youth-1",
        roomId: "room-b",
        bedId: "bed-b2",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
    ]);
    // No single room fits the party of four, so the per-night split fallback
    // fired and the booking is reported for room-continuity visibility (#1677).
    expect(plan.roomContinuityFallbackBookingIds).toEqual(["booking-family"]);
  });

  it("does not allocate minors when no booking adult is staying that night", () => {
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      rooms,
      bookings: [
        multiGuestBooking("booking-youth", "2026-06-01", [
          { id: "youth-1", ageTier: "YOUTH" },
        ]),
      ],
    });

    expect(plan.allocations).toEqual([]);
    expect(plan.unallocatedGuestNights).toEqual([
      {
        bookingId: "booking-youth",
        bookingGuestId: "youth-1",
        stayDate: "2026-07-01",
        reason: "NO_BOOKING_ADULT",
      },
    ]);
  });

  it("overflows a minor into a minors-only room when the adult's room is full (#1768)", () => {
    // Pre-#1768 this stranded the child (NO_BED_AVAILABLE) even though room B
    // sat empty. The booking's adult is on-site tonight (Phase 0 satisfied),
    // so the child may take a room of its own.
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      rooms: [
        {
          id: "room-a",
          name: "Room A",
          sortOrder: 1,
          beds: [{ id: "bed-a1", roomId: "room-a", name: "A1" }],
        },
        {
          id: "room-b",
          name: "Room B",
          sortOrder: 2,
          beds: [{ id: "bed-b1", roomId: "room-b", name: "B1" }],
        },
      ],
      bookings: [
        multiGuestBooking("booking-family", "2026-06-01", [
          { id: "adult-1", ageTier: "ADULT" },
          { id: "child-1", ageTier: "CHILD" },
        ]),
      ],
    });

    expect(plan.allocations).toEqual([
      {
        bookingId: "booking-family",
        bookingGuestId: "adult-1",
        roomId: "room-a",
        bedId: "bed-a1",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
      {
        bookingId: "booking-family",
        bookingGuestId: "child-1",
        roomId: "room-b",
        bedId: "bed-b1",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
    ]);
    expect(plan.unallocatedGuestNights).toEqual([]);
  });

  it("uses existing adult allocations when filling a missing minor guest-night", () => {
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      rooms,
      bookings: [
        multiGuestBooking("booking-family", "2026-06-01", [
          {
            id: "adult-1",
            ageTier: "ADULT",
            stayStart: "2026-07-01",
            stayEnd: "2026-07-02",
          },
          {
            id: "child-1",
            ageTier: "CHILD",
            stayStart: "2026-07-01",
            stayEnd: "2026-07-02",
          },
        ]),
      ],
      occupiedBedNights: [
        {
          bedId: "bed-a1",
          roomId: "room-a",
          bookingId: "booking-family",
          bookingGuestId: "adult-1",
          ageTier: "ADULT",
          stayDate: "2026-07-01",
        },
      ],
    });

    expect(plan.unallocatedGuestNights).toEqual([]);
    expect(plan.allocations).toEqual([
      {
        bookingId: "booking-family",
        bookingGuestId: "child-1",
        roomId: "room-a",
        bedId: "bed-a2",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
    ]);
  });

  it("keeps a booking in one room for the whole stay (issue #1677)", () => {
    // Room A can host the family on night 1 but not night 2 (A2 is taken).
    // The old per-night planner dropped the family into room A on night 1 and
    // forced a mid-stay move to room B on night 2. Whole-stay planning places
    // the family in room B for BOTH nights — no one changes rooms.
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      rooms: [
        {
          id: "room-a",
          name: "Room A",
          sortOrder: 1,
          beds: [
            { id: "bed-a1", roomId: "room-a", name: "A1", sortOrder: 1 },
            { id: "bed-a2", roomId: "room-a", name: "A2", sortOrder: 2 },
          ],
        },
        {
          id: "room-b",
          name: "Room B",
          sortOrder: 2,
          beds: [
            { id: "bed-b1", roomId: "room-b", name: "B1", sortOrder: 1 },
            { id: "bed-b2", roomId: "room-b", name: "B2", sortOrder: 2 },
          ],
        },
      ],
      bookings: [
        multiGuestBooking("booking-family", "2026-06-01", [
          {
            id: "adult-1",
            ageTier: "ADULT",
            stayStart: "2026-07-01",
            stayEnd: "2026-07-03",
          },
          {
            id: "child-1",
            ageTier: "CHILD",
            stayStart: "2026-07-01",
            stayEnd: "2026-07-03",
          },
        ]),
      ],
      occupiedBedNights: [{ bedId: "bed-a2", stayDate: "2026-07-02" }],
    });

    expect(plan.unallocatedGuestNights).toEqual([]);
    expect(plan.roomContinuityFallbackBookingIds).toBeUndefined();
    expect(plan.allocations).toEqual([
      {
        bookingId: "booking-family",
        bookingGuestId: "adult-1",
        roomId: "room-b",
        bedId: "bed-b1",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
      {
        bookingId: "booking-family",
        bookingGuestId: "child-1",
        roomId: "room-b",
        bedId: "bed-b2",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
      {
        bookingId: "booking-family",
        bookingGuestId: "adult-1",
        roomId: "room-b",
        bedId: "bed-b1",
        stayDate: "2026-07-02",
        source: "AUTO",
      },
      {
        bookingId: "booking-family",
        bookingGuestId: "child-1",
        roomId: "room-b",
        bedId: "bed-b2",
        stayDate: "2026-07-02",
        source: "AUTO",
      },
    ]);
  });

  it("prefers a booking's requested room over default first-fit ordering", () => {
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      rooms,
      bookings: [
        multiGuestBooking(
          "booking-1",
          "2026-06-01",
          [{ id: "guest-1", stayStart: "2026-07-01", stayEnd: "2026-07-02" }],
          "room-b",
        ),
      ],
    });

    expect(plan.unallocatedGuestNights).toEqual([]);
    expect(plan.allocations).toEqual([
      {
        bookingId: "booking-1",
        bookingGuestId: "guest-1",
        roomId: "room-b",
        bedId: "bed-b1",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
    ]);
  });

  it("lets requested-room-first split an equal-count placement when booking cohesion is omitted", () => {
    const input = {
      enabled: true,
      rooms,
      bookings: [
        multiGuestBooking(
          "booking-1",
          "2026-06-01",
          [{ id: "guest-1" }, { id: "guest-2" }],
          "room-b",
        ),
      ],
    };

    const cohesive = buildFirstFitBedAllocationPlan(input);
    const requestedFirst = buildFirstFitBedAllocationPlan({
      ...input,
      allocationPriorityOrder: ["REQUESTED_ROOM"],
    });
    const tiedContinuityThenRequested = buildFirstFitBedAllocationPlan({
      ...input,
      allocationPriorityOrder: [
        "STAY_CONTINUITY",
        "REQUESTED_ROOM",
        "BOOKING_COHESION",
      ],
    });

    expect(cohesive.allocations).toHaveLength(2);
    expect(new Set(cohesive.allocations.map((row) => row.roomId))).toEqual(
      new Set(["room-a"]),
    );
    expect(requestedFirst.allocations).toHaveLength(2);
    expect(requestedFirst.allocations[0]).toMatchObject({
      bookingGuestId: "guest-1",
      roomId: "room-b",
    });
    expect(new Set(requestedFirst.allocations.map((row) => row.roomId))).toEqual(
      new Set(["room-a", "room-b"]),
    );
    expect(
      new Set(tiedContinuityThenRequested.allocations.map((row) => row.roomId)),
    ).toEqual(new Set(["room-a", "room-b"]));
  });

  it("does not use stable-bed continuity when that preference is disabled", () => {
    const continuityRooms: BedAllocationRoom[] = [
      {
        id: "room-a",
        name: "Room A",
        sortOrder: 1,
        beds: [
          { id: "bed-a1", roomId: "room-a", name: "A1", sortOrder: 1 },
          { id: "bed-a2", roomId: "room-a", name: "A2", sortOrder: 2 },
        ],
      },
    ];
    const input = {
      enabled: true,
      rooms: continuityRooms,
      bookings: [booking("booking-1", "2026-06-01", "guest-1")],
      occupiedBedNights: [
        { bedId: "bed-a1", stayDate: "2026-07-02", ageTier: "ADULT" as const },
      ],
    };

    const withContinuity = buildFirstFitBedAllocationPlan(input);
    const neutral = buildFirstFitBedAllocationPlan({
      ...input,
      allocationPriorityOrder: [],
    });

    expect(withContinuity.allocations.map((row) => row.bedId)).toEqual([
      "bed-a2",
      "bed-a2",
    ]);
    expect(neutral.allocations.map((row) => row.bedId)).toEqual([
      "bed-a1",
      "bed-a2",
    ]);
  });

  it("maximizes mixed-party placement under every saved priority permutation", () => {
    const priorityOrders = permutations(BED_ALLOCATION_PRIORITY_VOCABULARY);
    expect(priorityOrders).toHaveLength(24);
    const constrainedRooms: BedAllocationRoom[] = [
      {
        id: "flexible",
        name: "Flexible",
        sortOrder: 1,
        beds: [{ id: "flex-1", roomId: "flexible", name: "F1", sortOrder: 1 }],
      },
      {
        id: "adult-only",
        name: "Adult only tonight",
        sortOrder: 2,
        beds: [
          { id: "adult-1", roomId: "adult-only", name: "A1", sortOrder: 1 },
          { id: "adult-2", roomId: "adult-only", name: "A2", sortOrder: 2 },
        ],
      },
    ];
    const mixed = multiGuestBooking("mixed", "2026-06-01", [
      { id: "adult", ageTier: "ADULT" },
      { id: "minor-1", ageTier: "CHILD" },
      { id: "minor-2", ageTier: "YOUTH" },
    ]);

    for (const allocationPriorityOrder of priorityOrders) {
      const plan = buildFirstFitBedAllocationPlan({
        enabled: true,
        rooms: constrainedRooms,
        bookings: [mixed],
        allocationPriorityOrder,
        occupiedBedNights: [
          {
            bedId: "adult-1",
            roomId: "adult-only",
            bookingId: "other",
            bookingGuestId: "other-adult",
            ageTier: "ADULT",
            stayDate: "2026-07-01",
          },
        ],
      });

      expect(plan.allocations, allocationPriorityOrder.join(" > ")).toEqual([
        {
          bookingId: "mixed",
          bookingGuestId: "adult",
          roomId: "adult-only",
          bedId: "adult-2",
          stayDate: "2026-07-01",
          source: "AUTO",
        },
        {
          bookingId: "mixed",
          bookingGuestId: "minor-1",
          roomId: "flexible",
          bedId: "flex-1",
          stayDate: "2026-07-01",
          source: "AUTO",
        },
      ]);
      expect(plan.unallocatedGuestNights).toEqual([
        {
          bookingId: "mixed",
          bookingGuestId: "minor-2",
          stayDate: "2026-07-01",
          reason: "NO_BED_AVAILABLE",
        },
      ]);
    }
  });

  it("keeps a held booking's maximum partial match before displacing only the remainder", () => {
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      prioritizeCapacityHolding: true,
      rooms: [
        {
          id: "flexible",
          name: "Flexible",
          sortOrder: 1,
          beds: [
            { id: "flex-1", roomId: "flexible", name: "F1", sortOrder: 1 },
          ],
        },
        {
          id: "adult-only",
          name: "Adult only tonight",
          sortOrder: 2,
          beds: [
            { id: "adult-1", roomId: "adult-only", name: "A1", sortOrder: 1 },
            { id: "adult-2", roomId: "adult-only", name: "A2", sortOrder: 2 },
          ],
        },
      ],
      bookings: [
        {
          ...multiGuestBooking("held-mixed", "2026-06-01", [
            { id: "held-adult", ageTier: "ADULT" },
            { id: "held-minor-1", ageTier: "CHILD" },
            { id: "held-minor-2", ageTier: "YOUTH" },
          ]),
          holdsCapacity: true,
        },
      ],
      occupiedBedNights: [
        {
          bedId: "adult-1",
          roomId: "adult-only",
          ageTier: "ADULT",
          stayDate: "2026-07-01",
        },
      ],
    });

    expect(plan.allocations).toHaveLength(2);
    expect(plan.allocations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          bookingGuestId: "held-adult",
          bedId: "adult-2",
        }),
        expect.objectContaining({
          bookingGuestId: "held-minor-1",
          bedId: "flex-1",
        }),
      ]),
    );
    expect(plan.unallocatedGuestNights).toEqual([
      {
        bookingId: "held-mixed",
        bookingGuestId: "held-minor-2",
        stayDate: "2026-07-01",
        reason: "NO_BED_AVAILABLE",
      },
    ]);
  });

  it("preserves a multi-night partial match and displaces only its attributed remainder", () => {
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      prioritizeCapacityHolding: true,
      rooms: [
        {
          id: "room",
          name: "Room",
          sortOrder: 1,
          beds: [
            { id: "free-1", roomId: "room", name: "1", sortOrder: 1 },
            { id: "free-2", roomId: "room", name: "2", sortOrder: 2 },
            { id: "blocked", roomId: "room", name: "3", sortOrder: 3 },
          ],
        },
      ],
      bookings: [
        {
          ...multiGuestBooking("held", "2026-06-01", [
            { id: "held-1", stayEnd: "2026-07-03" },
            { id: "held-2", stayEnd: "2026-07-03" },
            { id: "held-3", stayEnd: "2026-07-03" },
          ]),
          holdsCapacity: true,
        },
      ],
      occupiedBedNights: ["2026-07-01", "2026-07-02"].map((stayDate) => ({
        bedId: "blocked",
        roomId: "room",
        bookingId: "provisional",
        bookingGuestId: "provisional-guest",
        ageTier: "ADULT" as const,
        holdsCapacity: false,
        bookingCreatedAt: "2026-06-02T00:00:00.000Z",
        stayExtendsBeyondWindow: false,
        stayDate,
      })),
    });

    expect(plan.allocations).toHaveLength(6);
    expect(plan.allocations.map((row) => row.stayDate)).toEqual([
      "2026-07-01",
      "2026-07-01",
      "2026-07-01",
      "2026-07-02",
      "2026-07-02",
      "2026-07-02",
    ]);
    expect(
      plan.allocations.filter((row) => row.bedId !== "blocked"),
    ).toHaveLength(4);
    expect(
      plan.allocations.filter((row) => row.bedId === "blocked"),
    ).toHaveLength(2);
    expect(plan.displacements).toEqual(
      ["2026-07-01", "2026-07-02"].map((stayDate) => ({
        type: "UNALLOCATE",
        bookingId: "provisional",
        bookingGuestId: "provisional-guest",
        fromRoomId: "room",
        fromBedId: "blocked",
        stayDate,
        displacedByBookingId: "held",
      })),
    );
    expect(plan.unallocatedGuestNights).toEqual([]);
  });

  it("preserves school separation after maximizing a constrained mixed party", () => {
    const school = {
      ...multiGuestBooking("school", "2026-06-01", [
        { id: "teacher", ageTier: "ADULT" },
        { id: "student-1", ageTier: "CHILD" },
        { id: "student-2", ageTier: "YOUTH" },
      ]),
      isSchoolGroup: true,
    };
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      rooms: [
        {
          id: "student-room",
          name: "Student room",
          sortOrder: 1,
          beds: [{ id: "s1", roomId: "student-room", name: "S1" }],
        },
        {
          id: "adult-room",
          name: "Adult room",
          sortOrder: 2,
          beds: [
            { id: "a1", roomId: "adult-room", name: "A1" },
            { id: "a2", roomId: "adult-room", name: "A2" },
          ],
        },
      ],
      bookings: [school],
      occupiedBedNights: [
        {
          bedId: "a1",
          roomId: "adult-room",
          bookingId: "other",
          bookingGuestId: "other-adult",
          ageTier: "ADULT",
          stayDate: "2026-07-01",
        },
      ],
    });

    expect(plan.allocations).toHaveLength(2);
    expect(plan.unallocatedGuestNights).toHaveLength(1);
    expect(
      plan.allocations.find((row) => row.bookingGuestId === "teacher")?.roomId,
    ).toBe("adult-room");
    expect(
      new Set(plan.allocations.filter((row) => row.bookingGuestId.startsWith("student-")).map((row) => row.roomId)),
    ).toEqual(new Set(["student-room"]));
  });

  it("groups direct family pairs that share only a later or overlapping group", () => {
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      allocationPriorityOrder: ["FAMILY_COHESION"],
      rooms: [
        {
          id: "r1",
          name: "R1",
          sortOrder: 1,
          beds: [
            { id: "r1-1", roomId: "r1", name: "1" },
            { id: "r1-2", roomId: "r1", name: "2" },
          ],
        },
        {
          id: "r2",
          name: "R2",
          sortOrder: 2,
          beds: [
            { id: "r2-1", roomId: "r2", name: "1" },
            { id: "r2-2", roomId: "r2", name: "2" },
          ],
        },
      ],
      bookings: [
        multiGuestBooking("families", "2026-06-01", [
          { id: "a", familyGroupIds: ["a-only", "shared-ab"] },
          { id: "c", familyGroupIds: ["shared-cd"] },
          { id: "b", familyGroupIds: ["shared-ab", "overlap"] },
          { id: "d", familyGroupIds: ["overlap", "shared-cd"] },
        ]),
      ],
    });
    const roomByGuest = new Map(
      plan.allocations.map((row) => [row.bookingGuestId, row.roomId]),
    );

    expect(roomByGuest.get("a")).toBe(roomByGuest.get("b"));
    expect(roomByGuest.get("c")).toBe(roomByGuest.get("d"));
  });

  it("clusters three interleaved family subsets in one bounded layout", () => {
    const familyRooms: BedAllocationRoom[] = Array.from(
      { length: 3 },
      (_, roomIndex) => ({
        id: `family-room-${roomIndex}`,
        name: `Family room ${roomIndex}`,
        sortOrder: roomIndex,
        beds: Array.from({ length: 2 }, (_, bedIndex) => ({
          id: `family-bed-${roomIndex}-${bedIndex}`,
          roomId: `family-room-${roomIndex}`,
          name: `Bed ${bedIndex}`,
          sortOrder: bedIndex,
        })),
      }),
    );
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      allocationPriorityOrder: ["FAMILY_COHESION"],
      rooms: familyRooms,
      bookings: [
        multiGuestBooking("three-families", "2026-06-01", [
          { id: "a", familyGroupIds: ["family-ab"] },
          { id: "c", familyGroupIds: ["family-cd"] },
          { id: "e", familyGroupIds: ["family-ef"] },
          { id: "b", familyGroupIds: ["family-ab"] },
          { id: "d", familyGroupIds: ["family-cd"] },
          { id: "f", familyGroupIds: ["family-ef"] },
        ]),
      ],
    });
    const roomByGuest = new Map(
      plan.allocations.map((row) => [row.bookingGuestId, row.roomId]),
    );

    expect(roomByGuest.get("a")).toBe(roomByGuest.get("b"));
    expect(roomByGuest.get("c")).toBe(roomByGuest.get("d"));
    expect(roomByGuest.get("e")).toBe(roomByGuest.get("f"));
  });

  it("pairs the maximum number of direct-family edges in every disconnected chain", () => {
    const chainRooms: BedAllocationRoom[] = Array.from(
      { length: 4 },
      (_, roomIndex) => ({
        id: `chain-room-${roomIndex}`,
        name: `Chain room ${roomIndex}`,
        sortOrder: roomIndex,
        beds: Array.from({ length: 2 }, (_, bedIndex) => ({
          id: `chain-bed-${roomIndex}-${bedIndex}`,
          roomId: `chain-room-${roomIndex}`,
          name: `Bed ${bedIndex}`,
          sortOrder: bedIndex,
        })),
      }),
    );
    const groupsByGuest: Record<string, string[]> = {
      a: ["ab"],
      b: ["ab", "bc"],
      c: ["bc", "cd"],
      d: ["cd"],
      e: ["ef"],
      f: ["ef", "fg"],
      g: ["fg", "gh"],
      h: ["gh"],
    };
    const input = {
      enabled: true,
      allocationPriorityOrder: ["FAMILY_COHESION" as const],
      rooms: chainRooms,
      bookings: [
        multiGuestBooking(
          "family-chains",
          "2026-06-01",
          ["c", "g", "b", "e", "d", "h", "f", "a"].map((id) => ({
            id,
            familyGroupIds: groupsByGuest[id],
          })),
        ),
      ],
    };
    const plan = buildFirstFitBedAllocationPlan(input);
    const roomByGuest = new Map(
      plan.allocations.map((row) => [row.bookingGuestId, row.roomId]),
    );

    expect(roomByGuest.get("a")).toBe(roomByGuest.get("b"));
    expect(roomByGuest.get("c")).toBe(roomByGuest.get("d"));
    expect(roomByGuest.get("e")).toBe(roomByGuest.get("f"));
    expect(roomByGuest.get("g")).toBe(roomByGuest.get("h"));
    expect(buildFirstFitBedAllocationPlan(input)).toEqual(plan);
  });

  it("keeps pair blocks from later components ahead of unmatched guests", () => {
    const pairRooms: BedAllocationRoom[] = Array.from(
      { length: 4 },
      (_, roomIndex) => ({
        id: `pair-block-room-${roomIndex}`,
        name: `Pair block room ${roomIndex}`,
        sortOrder: roomIndex,
        beds: Array.from({ length: 2 }, (_, bedIndex) => ({
          id: `pair-block-bed-${roomIndex}-${bedIndex}`,
          roomId: `pair-block-room-${roomIndex}`,
          name: `Bed ${bedIndex}`,
          sortOrder: bedIndex,
        })),
      }),
    );
    const groupsByGuest: Record<string, string[]> = {
      g0: ["g0-g7"],
      g1: [],
      g2: ["g2-g3"],
      g3: ["g2-g3"],
      g4: [],
      g5: ["g5-g6"],
      g6: ["g5-g6"],
      g7: ["g0-g7"],
    };
    const input = {
      enabled: true,
      allocationPriorityOrder: ["FAMILY_COHESION" as const],
      rooms: pairRooms,
      bookings: [
        multiGuestBooking(
          "pair-blocks",
          "2026-06-01",
          ["g7", "g0", "g4", "g2", "g6", "g3", "g1", "g5"].map(
            (id) => ({ id, familyGroupIds: groupsByGuest[id] }),
          ),
        ),
      ],
    };
    const plan = buildFirstFitBedAllocationPlan(input);
    const roomByGuest = new Map(
      plan.allocations.map((row) => [row.bookingGuestId, row.roomId]),
    );

    expect(roomByGuest.get("g0")).toBe(roomByGuest.get("g7"));
    expect(roomByGuest.get("g2")).toBe(roomByGuest.get("g3"));
    expect(roomByGuest.get("g5")).toBe(roomByGuest.get("g6"));
    expect(buildFirstFitBedAllocationPlan(input)).toEqual(plan);
  });

  it("reserves the maximum direct-edge matching candidate above the sampling cap", () => {
    const denseRooms: BedAllocationRoom[] = Array.from(
      { length: 4 },
      (_, roomIndex) => ({
        id: `dense-room-${roomIndex}`,
        name: `Dense room ${roomIndex}`,
        sortOrder: roomIndex,
        beds: Array.from({ length: 2 }, (_, bedIndex) => ({
          id: `dense-bed-${roomIndex}-${bedIndex}`,
          roomId: `dense-room-${roomIndex}`,
          name: `Bed ${bedIndex}`,
          sortOrder: bedIndex,
        })),
      }),
    );
    const edges = [
      ["g0", "g1"],
      ["g0", "g3"],
      ["g0", "g7"],
      ["g1", "g2"],
      ["g1", "g3"],
      ["g1", "g4"],
      ["g1", "g7"],
      ["g2", "g4"],
      ["g3", "g4"],
      ["g4", "g5"],
    ] as const;
    const familyGroupIds = Object.fromEntries(
      Array.from({ length: 8 }, (_, index) => [`g${index}`, [] as string[]]),
    );
    for (const [left, right] of edges) {
      const groupId = `${left}-${right}`;
      familyGroupIds[left].push(groupId);
      familyGroupIds[right].push(groupId);
    }
    const input = {
      enabled: true,
      allocationPriorityOrder: ["FAMILY_COHESION" as const],
      rooms: denseRooms,
      bookings: [
        multiGuestBooking(
          "dense-family",
          "2026-06-01",
          ["g4", "g2", "g0", "g5", "g1", "g3", "g6", "g7"].map(
            (id) => ({ id, familyGroupIds: familyGroupIds[id] }),
          ),
        ),
      ],
    };
    const plan = buildFirstFitBedAllocationPlan(input);
    const roomByGuest = new Map(
      plan.allocations.map((row) => [row.bookingGuestId, row.roomId]),
    );
    const preservedEdges = edges.filter(
      ([left, right]) => roomByGuest.get(left) === roomByGuest.get(right),
    );

    expect(preservedEdges).toHaveLength(3);
    expect(roomByGuest.get("g4")).toBe(roomByGuest.get("g5"));
    expect(roomByGuest.get("g2")).toBe(roomByGuest.get("g1"));
    expect(roomByGuest.get("g0")).toBe(roomByGuest.get("g3"));
    expect(buildFirstFitBedAllocationPlan(input)).toEqual(plan);
  });

  it("uses room-capacity family blocks when pair matching leaves avoidable splits", () => {
    const capacityThreeRooms: BedAllocationRoom[] = Array.from(
      { length: 3 },
      (_, roomIndex) => ({
        id: `capacity-three-room-${roomIndex}`,
        name: `Capacity three room ${roomIndex}`,
        sortOrder: roomIndex,
        beds: Array.from({ length: 3 }, (_, bedIndex) => ({
          id: `capacity-three-bed-${roomIndex}-${bedIndex}`,
          roomId: `capacity-three-room-${roomIndex}`,
          name: `Bed ${bedIndex}`,
          sortOrder: bedIndex,
        })),
      }),
    );
    const edges = [
      ["g0", "g1"],
      ["g0", "g3"],
      ["g0", "g4"],
      ["g1", "g2"],
      ["g1", "g8"],
      ["g2", "g5"],
      ["g2", "g6"],
      ["g3", "g6"],
      ["g4", "g7"],
      ["g4", "g8"],
      ["g5", "g7"],
      ["g7", "g8"],
    ] as const;
    const familyGroupIds = Object.fromEntries(
      Array.from({ length: 9 }, (_, index) => [`g${index}`, [] as string[]]),
    );
    for (const [left, right] of edges) {
      const groupId = `${left}-${right}`;
      familyGroupIds[left].push(groupId);
      familyGroupIds[right].push(groupId);
    }
    const input = {
      enabled: true,
      allocationPriorityOrder: ["FAMILY_COHESION" as const],
      rooms: capacityThreeRooms,
      bookings: [
        multiGuestBooking(
          "capacity-three-family",
          "2026-06-01",
          ["g5", "g0", "g4", "g7", "g1", "g6", "g3", "g2", "g8"].map(
            (id) => ({ id, familyGroupIds: familyGroupIds[id] }),
          ),
        ),
      ],
    };
    const plan = buildFirstFitBedAllocationPlan(input);
    const roomByGuest = new Map(
      plan.allocations.map((row) => [row.bookingGuestId, row.roomId]),
    );
    const preservedEdges = edges.filter(
      ([left, right]) => roomByGuest.get(left) === roomByGuest.get(right),
    );

    expect(preservedEdges).toHaveLength(7);
    expect(buildFirstFitBedAllocationPlan(input)).toEqual(plan);
  });

  it("aligns family blocks to unequal room capacities", () => {
    const variableRooms: BedAllocationRoom[] = [4, 3, 2].map(
      (capacity, roomIndex) => ({
        id: `variable-room-${roomIndex}`,
        name: `Variable room ${roomIndex}`,
        sortOrder: roomIndex,
        beds: Array.from({ length: capacity }, (_, bedIndex) => ({
          id: `variable-bed-${roomIndex}-${bedIndex}`,
          roomId: `variable-room-${roomIndex}`,
          name: `Bed ${bedIndex}`,
          sortOrder: bedIndex,
        })),
      }),
    );
    const groupByGuest: Record<string, string[]> = {
      a0: ["family-a"],
      a1: ["family-a"],
      a2: ["family-a"],
      a3: ["family-a"],
      b0: ["family-b"],
      b1: ["family-b"],
      b2: ["family-b"],
      c0: ["family-c"],
      c1: ["family-c"],
    };
    const input = {
      enabled: true,
      allocationPriorityOrder: ["FAMILY_COHESION" as const],
      rooms: variableRooms,
      bookings: [
        multiGuestBooking(
          "variable-capacity-family",
          "2026-06-01",
          ["b0", "a0", "c0", "b1", "a1", "c1", "b2", "a2", "a3"].map(
            (id) => ({ id, familyGroupIds: groupByGuest[id] }),
          ),
        ),
      ],
    };
    const plan = buildFirstFitBedAllocationPlan(input);
    const roomByGuest = new Map(
      plan.allocations.map((row) => [row.bookingGuestId, row.roomId]),
    );

    for (const prefix of ["a", "b", "c"]) {
      expect(
        new Set(
          [...roomByGuest]
            .filter(([guestId]) => guestId.startsWith(prefix))
            .map(([, roomId]) => roomId),
        ).size,
      ).toBe(1);
    }
    expect(buildFirstFitBedAllocationPlan(input)).toEqual(plan);
  });

  it("weights capacity-aware family edges by overlapping guest nights", () => {
    const weightedRooms: BedAllocationRoom[] = [3, 2, 2].map(
      (capacity, roomIndex) => ({
        id: `weighted-room-${roomIndex}`,
        name: `Weighted room ${roomIndex}`,
        sortOrder: roomIndex,
        beds: Array.from({ length: capacity }, (_, bedIndex) => ({
          id: `weighted-bed-${roomIndex}-${bedIndex}`,
          roomId: `weighted-room-${roomIndex}`,
          name: `Bed ${bedIndex}`,
          sortOrder: bedIndex,
        })),
      }),
    );
    const edges = [
      ["a", "d"],
      ["b", "d"],
      ["c", "f"],
      ["d", "f"],
      ["e", "f"],
      ["f", "g"],
    ] as const;
    const familyGroupIds = Object.fromEntries(
      ["a", "b", "c", "d", "e", "f", "g"].map((id) => [
        id,
        [] as string[],
      ]),
    );
    for (const [left, right] of edges) {
      const groupId = `${left}-${right}`;
      familyGroupIds[left].push(groupId);
      familyGroupIds[right].push(groupId);
    }
    const ranges: Record<string, [string, string]> = {
      a: ["2026-07-04", "2026-07-05"],
      b: ["2026-07-02", "2026-07-04"],
      c: ["2026-07-03", "2026-07-05"],
      d: ["2026-07-02", "2026-07-04"],
      e: ["2026-07-02", "2026-07-03"],
      f: ["2026-07-03", "2026-07-05"],
      g: ["2026-07-02", "2026-07-05"],
    };
    const input = {
      enabled: true,
      allocationPriorityOrder: ["FAMILY_COHESION" as const],
      rooms: weightedRooms,
      bookings: [
        multiGuestBooking(
          "weighted-family",
          "2026-06-01",
          ["a", "b", "c", "d", "e", "f", "g"].map((id) => ({
            id,
            familyGroupIds: familyGroupIds[id],
            stayStart: ranges[id][0],
            stayEnd: ranges[id][1],
          })),
        ),
      ],
    };
    const plan = buildFirstFitBedAllocationPlan(input);
    const roomByGuestNight = new Map(
      plan.allocations.map((row) => [
        `${row.bookingGuestId}:${row.stayDate}`,
        row.roomId,
      ]),
    );
    const preservedEdgeNights = [
      "2026-07-02",
      "2026-07-03",
      "2026-07-04",
    ]
      .flatMap((stayDate) =>
        edges.map(([left, right]) => ({ left, right, stayDate })),
      )
      .filter(({ left, right, stayDate }) => {
        const leftRoom = roomByGuestNight.get(`${left}:${stayDate}`);
        return (
          leftRoom !== undefined &&
          leftRoom === roomByGuestNight.get(`${right}:${stayDate}`)
        );
      });

    expect(preservedEdgeNights).toHaveLength(6);
    for (const stayDate of ["2026-07-03", "2026-07-04"]) {
      expect(
        new Set(
          ["c", "f", "g"].map((guestId) =>
            roomByGuestNight.get(`${guestId}:${stayDate}`),
          ),
        ).size,
      ).toBe(1);
    }
    for (const stayDate of ["2026-07-02", "2026-07-03"]) {
      expect(roomByGuestNight.get(`b:${stayDate}`)).toBe(
        roomByGuestNight.get(`d:${stayDate}`),
      );
    }
    expect(roomByGuestNight.get("d:2026-07-03")).not.toBe(
      roomByGuestNight.get("f:2026-07-03"),
    );
    expect(buildFirstFitBedAllocationPlan(input)).toEqual(plan);
  });

  it("retains a direct-pair choice inside an overlapping family chain", () => {
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      allocationPriorityOrder: ["FAMILY_COHESION"],
      rooms: [
        {
          id: "pair-room",
          name: "Pair room",
          sortOrder: 1,
          beds: [
            { id: "pair-1", roomId: "pair-room", name: "1" },
            { id: "pair-2", roomId: "pair-room", name: "2" },
          ],
        },
        {
          id: "single-room",
          name: "Single room",
          sortOrder: 2,
          beds: [{ id: "single-1", roomId: "single-room", name: "1" }],
        },
      ],
      bookings: [
        multiGuestBooking("overlap-chain", "2026-06-01", [
          { id: "left", familyGroupIds: ["left-middle"] },
          { id: "right", familyGroupIds: ["middle-right"] },
          {
            id: "middle",
            familyGroupIds: ["left-middle", "middle-right"],
          },
        ]),
      ],
    });
    const roomByGuest = new Map(
      plan.allocations.map((row) => [row.bookingGuestId, row.roomId]),
    );

    expect(
      roomByGuest.get("middle") === roomByGuest.get("left") ||
        roomByGuest.get("middle") === roomByGuest.get("right"),
    ).toBe(true);
  });

  it("reaches family-aware guest variants before rotating across 25 rooms", () => {
    const manyRooms: BedAllocationRoom[] = Array.from(
      { length: 25 },
      (_, roomIndex) => ({
        id: `room-${roomIndex}`,
        name: `Room ${roomIndex}`,
        sortOrder: roomIndex,
        beds: Array.from({ length: 2 }, (_, bedIndex) => ({
          id: `bed-${roomIndex}-${bedIndex}`,
          roomId: `room-${roomIndex}`,
          name: `Bed ${bedIndex}`,
          sortOrder: bedIndex,
        })),
      }),
    );
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      allocationPriorityOrder: ["FAMILY_COHESION"],
      rooms: manyRooms,
      bookings: [
        multiGuestBooking("many-room-families", "2026-06-01", [
          { id: "a", familyGroupIds: ["family-ab"] },
          { id: "c", familyGroupIds: ["family-cd"] },
          { id: "b", familyGroupIds: ["family-ab"] },
          { id: "d", familyGroupIds: ["family-cd"] },
        ]),
      ],
    });
    const roomByGuest = new Map(
      plan.allocations.map((row) => [row.bookingGuestId, row.roomId]),
    );

    expect(roomByGuest.get("a")).toBe(roomByGuest.get("b"));
    expect(roomByGuest.get("c")).toBe(roomByGuest.get("d"));
  });

  it("samples the high-sorted family endpoint when candidates exceed the cap", () => {
    const guestCount = 30;
    const targetIndexes = new Set([0, 5, 11, 17, 23, 28]);
    const guests = Array.from({ length: guestCount }, (_, index) => ({
      id: `guest-${String(index).padStart(2, "0")}`,
      familyGroupIds: [
        ...(index > 0 ? [`chain-${String(index - 1).padStart(2, "0")}`] : []),
        ...(index < guestCount - 1
          ? [`chain-${String(index).padStart(2, "0")}`]
          : []),
        ...(targetIndexes.has(index) ? ["zz-target-family"] : []),
      ],
    }));
    const capRooms: BedAllocationRoom[] = Array.from(
      { length: 5 },
      (_, roomIndex) => ({
        id: `cap-room-${roomIndex}`,
        name: `Cap room ${roomIndex}`,
        sortOrder: roomIndex,
        beds: Array.from({ length: 6 }, (_, bedIndex) => ({
          id: `cap-bed-${roomIndex}-${bedIndex}`,
          roomId: `cap-room-${roomIndex}`,
          name: `Bed ${bedIndex}`,
          sortOrder: bedIndex,
        })),
      }),
    );
    const input = {
      enabled: true,
      allocationPriorityOrder: ["FAMILY_COHESION" as const],
      rooms: capRooms,
      bookings: [
        multiGuestBooking("capped-families", "2026-06-01", guests),
      ],
    };
    const plan = buildFirstFitBedAllocationPlan(input);
    const targetRooms = new Set(
      plan.allocations
        .filter((row) =>
          targetIndexes.has(Number(row.bookingGuestId.slice("guest-".length))),
        )
        .map((row) => row.roomId),
    );

    expect(BED_ALLOCATION_MAX_MATCHING_LAYOUTS).toBe(24);
    expect(guestCount).toBeGreaterThan(BED_ALLOCATION_MAX_MATCHING_LAYOUTS);
    expect(targetRooms).toEqual(new Set(["cap-room-0"]));
    expect(buildFirstFitBedAllocationPlan(input)).toEqual(plan);
  });

  it("uses allocation context outside the planned nights for continuity", () => {
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      allocationPriorityOrder: ["STAY_CONTINUITY"],
      rooms,
      bookings: [
        multiGuestBooking("booking-1", "2026-06-01", [
          { id: "guest-1", stayStart: "2026-07-01", stayEnd: "2026-07-02" },
        ]),
      ],
      occupiedBedNights: [
        {
          bedId: "bed-b1",
          roomId: "room-b",
          bookingId: "booking-1",
          bookingGuestId: "guest-1",
          ageTier: "ADULT",
          stayDate: "2026-06-30",
        },
      ],
    });

    expect(plan.allocations).toHaveLength(1);
    expect(plan.allocations[0].bedId).toBe("bed-b1");
  });

  it("reassigns an earlier guest so a returning guest keeps the only continuous bed", () => {
    const continuityRooms: BedAllocationRoom[] = [
      {
        id: "room-a",
        name: "A",
        sortOrder: 1,
        beds: [{ id: "bed-a", roomId: "room-a", name: "A" }],
      },
      {
        id: "room-b",
        name: "B",
        sortOrder: 2,
        beds: [{ id: "bed-b", roomId: "room-b", name: "B" }],
      },
    ];
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      allocationPriorityOrder: ["STAY_CONTINUITY"],
      rooms: continuityRooms,
      bookings: [
        multiGuestBooking("booking-1", "2026-06-01", [
          { id: "g1" },
          { id: "g2" },
        ]),
      ],
      occupiedBedNights: [
        {
          bedId: "bed-a",
          roomId: "room-a",
          bookingId: "booking-1",
          bookingGuestId: "g2",
          ageTier: "ADULT",
          stayDate: "2026-06-30",
        },
      ],
    });
    const bedByGuest = new Map(
      plan.allocations.map((row) => [row.bookingGuestId, row.bedId]),
    );

    expect(bedByGuest).toEqual(
      new Map([
        ["g1", "bed-b"],
        ["g2", "bed-a"],
      ]),
    );
  });

  it("reverses meaningful layout conflicts when priority order is reversed", () => {
    const twoGuests = multiGuestBooking(
      "booking-1",
      "2026-06-01",
      [
        { id: "g1", familyGroupIds: ["family"] },
        { id: "g2", familyGroupIds: ["family"] },
      ],
      "room-b",
    );
    const planFor = (allocationPriorityOrder: Array<(typeof BED_ALLOCATION_PRIORITY_VOCABULARY)[number]>) =>
      buildFirstFitBedAllocationPlan({
        enabled: true,
        rooms,
        bookings: [twoGuests],
        allocationPriorityOrder,
      });

    expect(
      new Set(
        planFor(["BOOKING_COHESION", "REQUESTED_ROOM"]).allocations.map(
          (row) => row.roomId,
        ),
      ),
    ).toEqual(new Set(["room-a"]));
    expect(
      new Set(
        planFor(["REQUESTED_ROOM", "BOOKING_COHESION"]).allocations.map(
          (row) => row.roomId,
        ),
      ),
    ).toEqual(new Set(["room-a", "room-b"]));

    for (const allocationPriorityOrder of permutations(
      BED_ALLOCATION_PRIORITY_VOCABULARY,
    )) {
      const firstLayoutPriority = allocationPriorityOrder.find((priority) =>
        ["BOOKING_COHESION", "FAMILY_COHESION", "REQUESTED_ROOM"].includes(
          priority,
        ),
      );
      const allocatedRooms = new Set(
        planFor(allocationPriorityOrder).allocations.map((row) => row.roomId),
      );
      expect(
        allocatedRooms,
        allocationPriorityOrder.join(" > "),
      ).toEqual(
        firstLayoutPriority === "REQUESTED_ROOM"
          ? new Set(["room-a", "room-b"])
          : new Set(["room-a"]),
      );
    }
    expect(
      new Set(
        planFor(["FAMILY_COHESION", "REQUESTED_ROOM"]).allocations.map(
          (row) => row.roomId,
        ),
      ),
    ).toEqual(new Set(["room-a"]));
    expect(
      new Set(
        planFor(["REQUESTED_ROOM", "FAMILY_COHESION"]).allocations.map(
          (row) => row.roomId,
        ),
      ),
    ).toEqual(new Set(["room-a", "room-b"]));

    const returning = multiGuestBooking(
      "returning",
      "2026-06-01",
      [{ id: "returning-guest" }],
      "room-b",
    );
    const continuityInput = {
      enabled: true,
      rooms,
      bookings: [returning],
      occupiedBedNights: [
        {
          bedId: "bed-a1",
          roomId: "room-a",
          bookingId: "returning",
          bookingGuestId: "returning-guest",
          ageTier: "ADULT" as const,
          stayDate: "2026-06-30",
        },
      ],
    };
    expect(
      buildFirstFitBedAllocationPlan({
        ...continuityInput,
        allocationPriorityOrder: ["STAY_CONTINUITY", "REQUESTED_ROOM"],
      }).allocations[0].roomId,
    ).toBe("room-a");
    expect(
      buildFirstFitBedAllocationPlan({
        ...continuityInput,
        allocationPriorityOrder: ["REQUESTED_ROOM", "STAY_CONTINUITY"],
      }).allocations[0].roomId,
    ).toBe("room-b");
    for (const allocationPriorityOrder of permutations(
      BED_ALLOCATION_PRIORITY_VOCABULARY,
    )) {
      const firstRelevant = allocationPriorityOrder.find((priority) =>
        ["STAY_CONTINUITY", "REQUESTED_ROOM"].includes(priority),
      );
      expect(
        buildFirstFitBedAllocationPlan({
          ...continuityInput,
          allocationPriorityOrder,
        }).allocations[0].roomId,
        allocationPriorityOrder.join(" > "),
      ).toBe(firstRelevant === "STAY_CONTINUITY" ? "room-a" : "room-b");
    }
  });

  it("reverses booking-cohesion versus continuity layouts", () => {
    const conflictRooms: BedAllocationRoom[] = [
      {
        id: "room-a",
        name: "A",
        sortOrder: 1,
        beds: [
          { id: "a-1", roomId: "room-a", name: "1", sortOrder: 1 },
          { id: "a-2", roomId: "room-a", name: "2", sortOrder: 2 },
        ],
      },
      {
        id: "room-b",
        name: "B",
        sortOrder: 2,
        beds: [
          { id: "b-1", roomId: "room-b", name: "1", sortOrder: 1 },
          { id: "b-2", roomId: "room-b", name: "2", sortOrder: 2 },
        ],
      },
    ];
    const conflictBooking = multiGuestBooking("conflict", "2026-06-01", [
      { id: "guest-a" },
      { id: "guest-b" },
    ]);
    const occupiedBedNights = [
      {
        bedId: "a-1",
        roomId: "room-a",
        bookingId: "conflict",
        bookingGuestId: "guest-a",
        ageTier: "ADULT" as const,
        stayDate: "2026-06-30",
      },
      {
        bedId: "b-1",
        roomId: "room-b",
        bookingId: "conflict",
        bookingGuestId: "guest-b",
        ageTier: "ADULT" as const,
        stayDate: "2026-06-30",
      },
    ];
    const currentRooms = (allocationPriorityOrder: Array<(typeof BED_ALLOCATION_PRIORITY_VOCABULARY)[number]>) =>
      new Set(
        buildFirstFitBedAllocationPlan({
          enabled: true,
          rooms: conflictRooms,
          bookings: [conflictBooking],
          occupiedBedNights,
          allocationPriorityOrder,
        }).allocations.map((row) => row.roomId),
      );

    expect(
      currentRooms(["BOOKING_COHESION", "STAY_CONTINUITY"]),
    ).toHaveLength(1);
    expect(
      currentRooms(["STAY_CONTINUITY", "BOOKING_COHESION"]),
    ).toEqual(new Set(["room-a", "room-b"]));
  });

  it("reverses family-cohesion versus continuity layouts", () => {
    const conflictRooms: BedAllocationRoom[] = [
      {
        id: "room-a",
        name: "A",
        sortOrder: 1,
        beds: [
          { id: "a-1", roomId: "room-a", name: "1", sortOrder: 1 },
          { id: "a-2", roomId: "room-a", name: "2", sortOrder: 2 },
        ],
      },
      {
        id: "room-b",
        name: "B",
        sortOrder: 2,
        beds: [
          { id: "b-1", roomId: "room-b", name: "1", sortOrder: 1 },
          { id: "b-2", roomId: "room-b", name: "2", sortOrder: 2 },
        ],
      },
    ];
    const conflictBooking = multiGuestBooking("family-conflict", "2026-06-01", [
      { id: "guest-a", familyGroupIds: ["family"] },
      { id: "guest-b", familyGroupIds: ["family"] },
    ]);
    const occupiedBedNights = [
      {
        bedId: "a-1",
        roomId: "room-a",
        bookingId: "family-conflict",
        bookingGuestId: "guest-a",
        ageTier: "ADULT" as const,
        familyGroupIds: ["family"],
        stayDate: "2026-06-30",
      },
      {
        bedId: "b-1",
        roomId: "room-b",
        bookingId: "family-conflict",
        bookingGuestId: "guest-b",
        ageTier: "ADULT" as const,
        familyGroupIds: ["family"],
        stayDate: "2026-06-30",
      },
    ];
    const currentRooms = (allocationPriorityOrder: Array<(typeof BED_ALLOCATION_PRIORITY_VOCABULARY)[number]>) =>
      new Set(
        buildFirstFitBedAllocationPlan({
          enabled: true,
          rooms: conflictRooms,
          bookings: [conflictBooking],
          occupiedBedNights,
          allocationPriorityOrder,
        }).allocations.map((row) => row.roomId),
      );

    expect(
      currentRooms(["FAMILY_COHESION", "STAY_CONTINUITY"]),
    ).toHaveLength(1);
    expect(
      currentRooms(["STAY_CONTINUITY", "FAMILY_COHESION"]),
    ).toEqual(new Set(["room-a", "room-b"]));
  });

  it("rejects duplicate and unknown priority values at the planner boundary", () => {
    const input = {
      enabled: true,
      rooms,
      bookings: [booking("booking-1", "2026-06-01", "guest-1")],
    };
    expect(() =>
      buildFirstFitBedAllocationPlan({
        ...input,
        allocationPriorityOrder: [
          "BOOKING_COHESION",
          "BOOKING_COHESION",
        ] as never,
      }),
    ).toThrow(/duplicate/i);
    expect(() =>
      buildFirstFitBedAllocationPlan({
        ...input,
        allocationPriorityOrder: ["NOT_A_PRIORITY"] as never,
      }),
    ).toThrow(/unknown/i);
  });

  it("bounds repeated allocation-row filtering in a realistic school plan", () => {
    expect(BED_ALLOCATION_MAX_MATCHING_LAYOUTS).toBe(24);
    const expectedAllocationCount = 100 * 31;
    const allocationFilterVisitBudget =
      BED_ALLOCATION_MAX_MATCHING_LAYOUTS * 31 * expectedAllocationCount * 4;
    const largeRooms: BedAllocationRoom[] = Array.from(
      { length: 20 },
      (_, roomIndex) => ({
        id: `large-room-${roomIndex}`,
        name: `Large room ${roomIndex}`,
        sortOrder: roomIndex,
        beds: Array.from({ length: 5 }, (_, bedIndex) => ({
          id: `large-bed-${roomIndex}-${bedIndex}`,
          roomId: `large-room-${roomIndex}`,
          name: `Bed ${bedIndex}`,
          sortOrder: bedIndex,
        })),
      }),
    );
    const largeBooking = multiGuestBooking(
      "large-booking",
      "2026-06-01",
      Array.from({ length: 100 }, (_, index) => ({
        id: `large-guest-${index}`,
        ageTier: index < 10 ? ("ADULT" as const) : ("CHILD" as const),
        stayStart: "2026-08-01",
        stayEnd: "2026-09-01",
        familyGroupIds: [`family-${index % 25}`],
      })),
    );
    largeBooking.isSchoolGroup = true;
    const { result: plan, visits } = measureAllocationFilterVisits(
      allocationFilterVisitBudget,
      () =>
        buildFirstFitBedAllocationPlan({
          enabled: true,
          rooms: largeRooms,
          bookings: [largeBooking],
        }),
    );

    expect(plan.allocations).toHaveLength(expectedAllocationCount);
    // Runtime instrumentation catches aliases as well as direct access without
    // inspecting planner source. Four complete allocation-array scans per
    // matching layout and lodge-night leave ample room for efficient refactors;
    // the former per-guest/per-night scan visits 111,600,000 rows and fails this
    // 9,225,600-visit budget early. This is deliberately a regression guard for
    // repeated allocation filtering, not a universal complexity proof.
    expect(visits).toBeLessThanOrEqual(allocationFilterVisitBudget);
  }, 15_000);

  it("falls back silently to first-fit when the requested room is full", () => {
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      rooms,
      bookings: [
        multiGuestBooking(
          "booking-1",
          "2026-06-01",
          [{ id: "guest-1", stayStart: "2026-07-01", stayEnd: "2026-07-02" }],
          "room-b",
        ),
      ],
      occupiedBedNights: [{ bedId: "bed-b1", stayDate: "2026-07-01" }],
    });

    expect(plan.unallocatedGuestNights).toEqual([]);
    expect(plan.allocations).toEqual([
      {
        bookingId: "booking-1",
        bookingGuestId: "guest-1",
        roomId: "room-a",
        bedId: "bed-a1",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
    ]);
  });

  it("leaves bookings without a requested room unaffected by another booking's request", () => {
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      rooms,
      bookings: [
        multiGuestBooking("booking-no-request", "2026-06-01", [
          { id: "guest-no-request", stayStart: "2026-07-01", stayEnd: "2026-07-02" },
        ]),
        multiGuestBooking(
          "booking-with-request",
          "2026-06-02",
          [{ id: "guest-with-request", stayStart: "2026-07-01", stayEnd: "2026-07-02" }],
          "room-b",
        ),
      ],
    });

    expect(plan.unallocatedGuestNights).toEqual([]);
    expect(plan.allocations).toEqual([
      {
        bookingId: "booking-no-request",
        bookingGuestId: "guest-no-request",
        roomId: "room-a",
        bedId: "bed-a1",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
      {
        bookingId: "booking-with-request",
        bookingGuestId: "guest-with-request",
        roomId: "room-b",
        bedId: "bed-b1",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
    ]);
  });

  it("treats a missing or inactive requested room as no preference without erroring", () => {
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      rooms,
      bookings: [
        multiGuestBooking(
          "booking-1",
          "2026-06-01",
          [{ id: "guest-1", stayStart: "2026-07-01", stayEnd: "2026-07-02" }],
          "room-now-inactive",
        ),
      ],
    });

    expect(plan.unallocatedGuestNights).toEqual([]);
    expect(plan.allocations).toEqual([
      {
        bookingId: "booking-1",
        bookingGuestId: "guest-1",
        roomId: "room-a",
        bedId: "bed-a1",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
    ]);
  });

  it("replaces persisted booking allocations with parsed date-only values", async () => {
    const deleteMany = vi.fn().mockResolvedValue({ count: 1 });
    const createMany = vi.fn().mockResolvedValue({ count: 1 });

    await expect(
      replaceBedAllocationsForBooking(
        { bedAllocation: { deleteMany, createMany } },
        "booking-1",
        [
          {
            bookingId: "booking-1",
            bookingGuestId: "guest-1",
            roomId: "room-a",
            bedId: "bed-a1",
            stayDate: "2026-07-01",
            source: "MANUAL",
          },
        ],
      ),
    ).resolves.toEqual({ count: 1 });

    expect(deleteMany).toHaveBeenCalledWith({
      where: { bookingId: "booking-1" },
    });
    expect(createMany).toHaveBeenCalledWith({
      data: [
        {
          bookingId: "booking-1",
          bookingGuestId: "guest-1",
          roomId: "room-a",
          bedId: "bed-a1",
          stayDate: parseDateOnly("2026-07-01"),
          source: "MANUAL",
        },
      ],
    });
  });
});

// Issue #1677: booking-first, whole-stay-first planning. A booking party gets
// ONE room for the entire stay; per-night splitting is a reported last resort.
describe("bed allocation whole-stay room continuity (issue #1677)", () => {
  it("hosts staggered per-guest ranges in one room for the whole stay", () => {
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      rooms: [
        {
          id: "room-a",
          name: "Room A",
          sortOrder: 1,
          beds: [
            { id: "bed-a1", roomId: "room-a", name: "A1", sortOrder: 1 },
            { id: "bed-a2", roomId: "room-a", name: "A2", sortOrder: 2 },
          ],
        },
      ],
      bookings: [
        multiGuestBooking("booking-staggered", "2026-06-01", [
          {
            id: "adult-1",
            ageTier: "ADULT",
            stayStart: "2026-07-01",
            stayEnd: "2026-07-04",
          },
          {
            id: "adult-2",
            ageTier: "ADULT",
            stayStart: "2026-07-02",
            stayEnd: "2026-07-04",
          },
        ]),
      ],
    });

    expect(plan.unallocatedGuestNights).toEqual([]);
    expect(plan.roomContinuityFallbackBookingIds).toBeUndefined();
    // Everyone in room A; each guest keeps ONE bed across its own range.
    expect(plan.allocations).toEqual([
      {
        bookingId: "booking-staggered",
        bookingGuestId: "adult-1",
        roomId: "room-a",
        bedId: "bed-a1",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
      {
        bookingId: "booking-staggered",
        bookingGuestId: "adult-1",
        roomId: "room-a",
        bedId: "bed-a1",
        stayDate: "2026-07-02",
        source: "AUTO",
      },
      {
        bookingId: "booking-staggered",
        bookingGuestId: "adult-2",
        roomId: "room-a",
        bedId: "bed-a2",
        stayDate: "2026-07-02",
        source: "AUTO",
      },
      {
        bookingId: "booking-staggered",
        bookingGuestId: "adult-1",
        roomId: "room-a",
        bedId: "bed-a1",
        stayDate: "2026-07-03",
        source: "AUTO",
      },
      {
        bookingId: "booking-staggered",
        bookingGuestId: "adult-2",
        roomId: "room-a",
        bedId: "bed-a2",
        stayDate: "2026-07-03",
        source: "AUTO",
      },
    ]);
  });

  it("plans a non-contiguous stay (#713) on its included nights only, leaving the gap night free", () => {
    // The same guest id arrives as two per-night pseudo-entries (nights 07-01
    // and 07-03) — the callers' shape for a #713 night set with a gap.
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      rooms: [
        {
          id: "room-a",
          name: "Room A",
          sortOrder: 1,
          beds: [{ id: "bed-a1", roomId: "room-a", name: "A1", sortOrder: 1 }],
        },
      ],
      bookings: [
        multiGuestBooking("booking-gap", "2026-06-01", [
          {
            id: "guest-1",
            stayStart: "2026-07-01",
            stayEnd: "2026-07-02",
          },
          {
            id: "guest-1",
            stayStart: "2026-07-03",
            stayEnd: "2026-07-04",
          },
        ]),
        // A later booking takes the gap night — the bed really is free then.
        multiGuestBooking("booking-mid", "2026-06-02", [
          {
            id: "guest-2",
            stayStart: "2026-07-02",
            stayEnd: "2026-07-03",
          },
        ]),
      ],
    });

    expect(plan.unallocatedGuestNights).toEqual([]);
    expect(plan.allocations).toEqual([
      {
        bookingId: "booking-gap",
        bookingGuestId: "guest-1",
        roomId: "room-a",
        bedId: "bed-a1",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
      {
        bookingId: "booking-gap",
        bookingGuestId: "guest-1",
        roomId: "room-a",
        bedId: "bed-a1",
        stayDate: "2026-07-03",
        source: "AUTO",
      },
      {
        bookingId: "booking-mid",
        bookingGuestId: "guest-2",
        roomId: "room-a",
        bedId: "bed-a1",
        stayDate: "2026-07-02",
        source: "AUTO",
      },
    ]);
  });

  it("uses a stable bed in another room when cohesion ties and continuity decides", () => {
    // A1 is taken on night 2 and A2 on night 1, while B1 spans the whole stay.
    // stay, but room A still hosts every night — the guest stays in ONE room
    // and switches beds, never rooms.
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      rooms: [
        {
          id: "room-a",
          name: "Room A",
          sortOrder: 1,
          beds: [
            { id: "bed-a1", roomId: "room-a", name: "A1", sortOrder: 1 },
            { id: "bed-a2", roomId: "room-a", name: "A2", sortOrder: 2 },
          ],
        },
        {
          id: "room-b",
          name: "Room B",
          sortOrder: 2,
          beds: [{ id: "bed-b1", roomId: "room-b", name: "B1", sortOrder: 1 }],
        },
      ],
      bookings: [
        multiGuestBooking("booking-1", "2026-06-01", [
          { id: "guest-1", stayStart: "2026-07-01", stayEnd: "2026-07-03" },
        ]),
      ],
      occupiedBedNights: [
        { bedId: "bed-a1", stayDate: "2026-07-02" },
        { bedId: "bed-a2", stayDate: "2026-07-01" },
      ],
    });

    expect(plan.unallocatedGuestNights).toEqual([]);
    expect(plan.roomContinuityFallbackBookingIds).toBeUndefined();
    expect(plan.allocations).toEqual([
      {
        bookingId: "booking-1",
        bookingGuestId: "guest-1",
        roomId: "room-b",
        bedId: "bed-b1",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
      {
        bookingId: "booking-1",
        bookingGuestId: "guest-1",
        roomId: "room-b",
        bedId: "bed-b1",
        stayDate: "2026-07-02",
        source: "AUTO",
      },
    ]);
  });

  it("pins a date-extension to the booking's existing room and keeps the guest's bed", () => {
    // guest-1 already holds B2 on night 1 (existing allocation). The added
    // night 2 must land in room B (not first-fit room A) and on the SAME bed
    // B2 (not room B's lower-sorted free B1).
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      rooms: [
        {
          id: "room-a",
          name: "Room A",
          sortOrder: 1,
          beds: [{ id: "bed-a1", roomId: "room-a", name: "A1", sortOrder: 1 }],
        },
        {
          id: "room-b",
          name: "Room B",
          sortOrder: 2,
          beds: [
            { id: "bed-b1", roomId: "room-b", name: "B1", sortOrder: 1 },
            { id: "bed-b2", roomId: "room-b", name: "B2", sortOrder: 2 },
          ],
        },
      ],
      bookings: [
        multiGuestBooking("booking-1", "2026-06-01", [
          { id: "guest-1", stayStart: "2026-07-01", stayEnd: "2026-07-03" },
        ]),
      ],
      occupiedBedNights: [
        {
          bedId: "bed-b2",
          roomId: "room-b",
          bookingId: "booking-1",
          bookingGuestId: "guest-1",
          stayDate: "2026-07-01",
          ageTier: "ADULT",
        },
      ],
    });

    expect(plan.unallocatedGuestNights).toEqual([]);
    expect(plan.allocations).toEqual([
      {
        bookingId: "booking-1",
        bookingGuestId: "guest-1",
        roomId: "room-b",
        bedId: "bed-b2",
        stayDate: "2026-07-02",
        source: "AUTO",
      },
    ]);
  });

  it("pins a minors-only stay to the one room holding the booking's existing adult, for the whole stay", () => {
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      rooms: [
        {
          id: "room-a",
          name: "Room A",
          sortOrder: 1,
          beds: [
            { id: "bed-a1", roomId: "room-a", name: "A1", sortOrder: 1 },
            { id: "bed-a2", roomId: "room-a", name: "A2", sortOrder: 2 },
          ],
        },
        {
          id: "room-b",
          name: "Room B",
          sortOrder: 2,
          beds: [
            { id: "bed-b1", roomId: "room-b", name: "B1", sortOrder: 1 },
            { id: "bed-b2", roomId: "room-b", name: "B2", sortOrder: 2 },
          ],
        },
      ],
      bookings: [
        multiGuestBooking("booking-family", "2026-06-01", [
          {
            id: "child-1",
            ageTier: "CHILD",
            stayStart: "2026-07-01",
            stayEnd: "2026-07-03",
          },
        ]),
      ],
      occupiedBedNights: [
        {
          bedId: "bed-b1",
          roomId: "room-b",
          bookingId: "booking-family",
          bookingGuestId: "adult-1",
          stayDate: "2026-07-01",
          ageTier: "ADULT",
        },
        {
          bedId: "bed-b1",
          roomId: "room-b",
          bookingId: "booking-family",
          bookingGuestId: "adult-1",
          stayDate: "2026-07-02",
          ageTier: "ADULT",
        },
      ],
    });

    expect(plan.unallocatedGuestNights).toEqual([]);
    // Room A sorts first and has space, but only room B holds the booking's
    // adult on every night — the child's whole stay pins there.
    expect(plan.allocations).toEqual([
      {
        bookingId: "booking-family",
        bookingGuestId: "child-1",
        roomId: "room-b",
        bedId: "bed-b2",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
      {
        bookingId: "booking-family",
        bookingGuestId: "child-1",
        roomId: "room-b",
        bedId: "bed-b2",
        stayDate: "2026-07-02",
        source: "AUTO",
      },
    ]);
  });
});

describe("cross-booking age mix and minors-only rooms (#1768)", () => {
  function roomOf(id: string, sortOrder: number, bedCount: number): BedAllocationRoom {
    return {
      id,
      name: `Room ${id.toUpperCase()}`,
      sortOrder,
      beds: Array.from({ length: bedCount }, (_, index) => ({
        id: `bed-${id}-${index + 1}`,
        roomId: id,
        name: `${id.toUpperCase()}${index + 1}`,
        sortOrder: index + 1,
      })),
    };
  }

  function schoolGroupBooking(isSchoolGroup: boolean | undefined) {
    const guests = [
      { id: "teacher-1", ageTier: "ADULT" as const },
      { id: "teacher-2", ageTier: "ADULT" as const },
      ...Array.from({ length: 28 }, (_, index) => ({
        id: `student-${index + 1}`,
        ageTier: (index % 2 === 0 ? "YOUTH" : "CHILD") as BedAllocationAgeTier,
      })),
    ];
    return {
      ...multiGuestBooking("booking-school", "2026-06-01", guests),
      isSchoolGroup,
    };
  }

  const SIX_ROOMS_SIX_BEDS = [1, 2, 3, 4, 5, 6].map((n) =>
    roomOf(`r${n}`, n, 6),
  );

  it("places a whole school group: 2 adults + 28 minors fill rooms with none stranded (family layout)", () => {
    // The pre-#1768 planner allocated exactly two rooms (one per adult) and
    // reported the other 18 minors NO_BED_AVAILABLE with four rooms empty.
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      rooms: SIX_ROOMS_SIX_BEDS,
      bookings: [schoolGroupBooking(undefined)],
    });

    expect(plan.unallocatedGuestNights).toEqual([]);
    expect(plan.allocations).toHaveLength(30);
    // Family layout: one adult heads each of the first two rooms, minors
    // overflow into rooms of their own after that.
    const roomsByGuest = new Map(
      plan.allocations.map((allocation) => [
        allocation.bookingGuestId,
        allocation.roomId,
      ]),
    );
    expect(roomsByGuest.get("teacher-1")).toBe("r1");
    expect(roomsByGuest.get("teacher-2")).toBe("r2");
    const occupiedRooms = new Set(plan.allocations.map((a) => a.roomId));
    expect([...occupiedRooms].sort()).toEqual(["r1", "r2", "r3", "r4", "r5"]);
  });

  it("rooms a school group's teachers together and its students separately (isSchoolGroup)", () => {
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      rooms: SIX_ROOMS_SIX_BEDS,
      bookings: [schoolGroupBooking(true)],
    });

    expect(plan.unallocatedGuestNights).toEqual([]);
    expect(plan.allocations).toHaveLength(30);
    const teacherRooms = new Set(
      plan.allocations
        .filter((a) => a.bookingGuestId.startsWith("teacher-"))
        .map((a) => a.roomId),
    );
    const studentRooms = new Set(
      plan.allocations
        .filter((a) => a.bookingGuestId.startsWith("student-"))
        .map((a) => a.roomId),
    );
    // Both teachers share ONE room and no student rooms with them.
    expect(teacherRooms.size).toBe(1);
    for (const room of studentRooms) {
      expect(teacherRooms.has(room)).toBe(false);
    }
  });

  it("family regression: one adult + five minors across three 2-bed rooms, none unallocated", () => {
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      rooms: [roomOf("r1", 1, 2), roomOf("r2", 2, 2), roomOf("r3", 3, 2)],
      bookings: [
        multiGuestBooking("booking-family", "2026-06-01", [
          { id: "adult-1", ageTier: "ADULT" },
          { id: "minor-1", ageTier: "CHILD" },
          { id: "minor-2", ageTier: "CHILD" },
          { id: "minor-3", ageTier: "YOUTH" },
          { id: "minor-4", ageTier: "YOUTH" },
          { id: "minor-5", ageTier: "CHILD" },
        ]),
      ],
    });

    expect(plan.unallocatedGuestNights).toEqual([]);
    expect(plan.allocations).toHaveLength(6);
    // The adult still heads a room with a minor (family pairing preserved).
    const adultRoom = plan.allocations.find(
      (a) => a.bookingGuestId === "adult-1",
    )?.roomId;
    expect(
      plan.allocations.some(
        (a) => a.roomId === adultRoom && a.bookingGuestId.startsWith("minor-"),
      ),
    ).toBe(true);
  });

  it("Phase-0 pin: a night with no booking adult on-site stays NO_BOOKING_ADULT even with rooms free", () => {
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      rooms: [roomOf("r1", 1, 4)],
      bookings: [
        multiGuestBooking("booking-family", "2026-06-01", [
          {
            id: "adult-1",
            ageTier: "ADULT",
            stayStart: "2026-07-01",
            stayEnd: "2026-07-02",
          },
          {
            id: "minor-1",
            ageTier: "CHILD",
            stayStart: "2026-07-01",
            stayEnd: "2026-07-03",
          },
        ]),
      ],
    });

    expect(plan.unallocatedGuestNights).toEqual([
      {
        bookingId: "booking-family",
        bookingGuestId: "minor-1",
        stayDate: "2026-07-02",
        reason: "NO_BOOKING_ADULT",
      },
    ]);
    // The covered night still allocates both guests together.
    expect(
      plan.allocations.filter((a) => a.stayDate === "2026-07-01"),
    ).toHaveLength(2);
  });

  it("never places a minor into a room-night holding another booking's adult (seeded occupancy)", () => {
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      rooms: [roomOf("r1", 1, 2), roomOf("r2", 2, 2)],
      bookings: [
        multiGuestBooking("booking-family", "2026-06-01", [
          { id: "adult-1", ageTier: "ADULT" },
          { id: "minor-1", ageTier: "CHILD" },
          { id: "minor-2", ageTier: "CHILD" },
        ]),
      ],
      occupiedBedNights: [
        {
          bedId: "bed-r1-1",
          roomId: "r1",
          bookingId: "booking-other",
          bookingGuestId: "other-adult",
          ageTier: "ADULT",
          stayDate: "2026-07-01",
        },
      ],
    });

    // r1's free bed is beside another booking's adult: no minor may take it.
    const minorAllocations = plan.allocations.filter((a) =>
      a.bookingGuestId.startsWith("minor-"),
    );
    for (const allocation of minorAllocations) {
      expect(allocation.roomId).toBe("r2");
    }
    // Maximum-cardinality matching moves the adult into r1's remaining bed and
    // keeps both minors together in r2, placing all three without cross-booking
    // adult/minor mixing.
    expect(plan.unallocatedGuestNights).toEqual([]);
    expect(plan.allocations).toEqual([
      {
        bookingId: "booking-family",
        bookingGuestId: "adult-1",
        roomId: "r1",
        bedId: "bed-r1-2",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
      {
        bookingId: "booking-family",
        bookingGuestId: "minor-1",
        roomId: "r2",
        bedId: "bed-r2-1",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
      {
        bookingId: "booking-family",
        bookingGuestId: "minor-2",
        roomId: "r2",
        bedId: "bed-r2-2",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
    ]);
  });

  it("never places an adult into a room-night holding another booking's minor — seeded and same-run", () => {
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      rooms: [roomOf("r1", 1, 3), roomOf("r2", 2, 2), roomOf("r3", 3, 1)],
      bookings: [
        // First booking: a family (adult + minor) lands in r1 whole-stay.
        multiGuestBooking("booking-family", "2026-06-01", [
          { id: "fam-adult", ageTier: "ADULT" },
          { id: "fam-minor", ageTier: "CHILD" },
        ]),
        // Second booking: a lone adult must skip r1's free bed (same-run
        // minor) AND r2's free bed (seeded minor) and land in r3.
        multiGuestBooking("booking-solo", "2026-06-02", [
          { id: "solo-adult", ageTier: "ADULT" },
        ]),
      ],
      occupiedBedNights: [
        {
          bedId: "bed-r2-1",
          roomId: "r2",
          bookingId: "booking-other",
          bookingGuestId: "other-minor",
          ageTier: "CHILD",
          stayDate: "2026-07-01",
        },
      ],
    });

    expect(plan.unallocatedGuestNights).toEqual([]);
    const soloAllocation = plan.allocations.find(
      (a) => a.bookingGuestId === "solo-adult",
    );
    expect(soloAllocation?.roomId).toBe("r3");
  });

  it("spreads leftover adults only into rooms without another booking's minors", () => {
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      rooms: [roomOf("r1", 1, 2), roomOf("r2", 2, 2)],
      bookings: [
        multiGuestBooking("booking-adults", "2026-06-01", [
          { id: "adult-1", ageTier: "ADULT" },
          { id: "adult-2", ageTier: "ADULT" },
          { id: "adult-3", ageTier: "ADULT" },
        ]),
      ],
      occupiedBedNights: [
        {
          bedId: "bed-r1-1",
          roomId: "r1",
          bookingId: "booking-other",
          bookingGuestId: "other-minor",
          ageTier: "CHILD",
          stayDate: "2026-07-01",
        },
      ],
    });

    // r1 has a free bed but hosts another booking's minor: the third adult is
    // reported rather than placed beside it.
    const adultRooms = plan.allocations.map((a) => a.roomId);
    expect(adultRooms).toEqual(["r2", "r2"]);
    expect(plan.unallocatedGuestNights).toEqual([
      {
        bookingId: "booking-adults",
        bookingGuestId: "adult-3",
        stayDate: "2026-07-01",
        reason: "NO_BED_AVAILABLE",
      },
    ]);
  });

  it("treats an unknown occupant as an adult: blocks minors, not adults", () => {
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      rooms: [roomOf("r1", 1, 3), roomOf("r2", 2, 2)],
      bookings: [
        multiGuestBooking("booking-family", "2026-06-01", [
          { id: "adult-1", ageTier: "ADULT" },
          { id: "minor-1", ageTier: "CHILD" },
        ]),
        multiGuestBooking("booking-solo", "2026-06-02", [
          { id: "solo-adult", ageTier: "ADULT" },
        ]),
      ],
      // A bed-night with no booking attribution (legacy row): conservative.
      occupiedBedNights: [
        { bedId: "bed-r1-1", roomId: "r1", stayDate: "2026-07-01" },
      ],
    });

    expect(plan.unallocatedGuestNights).toEqual([]);
    const familyRooms = new Set(
      plan.allocations
        .filter((a) => a.bookingId === "booking-family")
        .map((a) => a.roomId),
    );
    // The family's minor cannot share r1 with the unknown occupant, so the
    // family lands whole in r2...
    expect([...familyRooms]).toEqual(["r2"]);
    // ...while the lone adult may still take a bed beside the unknown row.
    const soloAllocation = plan.allocations.find(
      (a) => a.bookingGuestId === "solo-adult",
    );
    expect(soloAllocation?.roomId).toBe("r1");
  });

  it("held family evicts a conflicting adult to give its minor a minors-only room; the evictee is not moved beside minors (#1768 displacement)", () => {
    // r1 (1 bed) holds a displaceable provisional adult; r2 (1 bed) holds the
    // held booking's own adult. The held minor may claim r1 only by evicting
    // the whole provisional booking — and that booking cannot be MOVEd into
    // r2 (a room-night with... no, r2 is full) nor left in place; with no
    // clean destination its whole stay is UNALLOCATEd.
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      prioritizeCapacityHolding: true,
      rooms: [roomOf("r1", 1, 1), roomOf("r2", 2, 1)],
      bookings: [
        {
          ...multiGuestBooking("booking-held", "2026-06-01", [
            { id: "held-minor", ageTier: "CHILD" },
          ]),
          holdsCapacity: true,
        },
      ],
      occupiedBedNights: [
        {
          bedId: "bed-r2-1",
          roomId: "r2",
          bookingId: "booking-held",
          bookingGuestId: "held-adult",
          ageTier: "ADULT",
          stayDate: "2026-07-01",
        },
        {
          bedId: "bed-r1-1",
          roomId: "r1",
          bookingId: "booking-prov",
          bookingGuestId: "prov-adult",
          ageTier: "ADULT",
          stayDate: "2026-07-01",
          holdsCapacity: false,
          bookingCreatedAt: "2026-06-05T00:00:00.000Z",
        },
      ],
    });

    // The held minor takes r1 as a minors-only room (its own adult is
    // on-site in r2 — Phase 0 satisfied, no adult-in-room requirement).
    expect(plan.allocations).toEqual([
      {
        bookingId: "booking-held",
        bookingGuestId: "held-minor",
        roomId: "r1",
        bedId: "bed-r1-1",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
    ]);
    expect(plan.displacements).toEqual([
      {
        type: "UNALLOCATE",
        bookingId: "booking-prov",
        bookingGuestId: "prov-adult",
        stayDate: "2026-07-01",
        fromBedId: "bed-r1-1",
        fromRoomId: "r1",
        displacedByBookingId: "booking-held",
      },
    ]);
  });

  it("never relocates a displaced provisional family into a room-night holding another booking's adult (falls back to UNALLOCATE)", () => {
    // Held booking (3 adults) needs the whole of r1, evicting the provisional
    // minors. Their only alternative room r2 has TWO free beds — enough for
    // both minors — but already hosts a third booking's adult, so the minors
    // are UNALLOCATEd rather than moved beside a stranger.
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      prioritizeCapacityHolding: true,
      rooms: [roomOf("r1", 1, 3), roomOf("r2", 2, 3)],
      bookings: [
        {
          ...multiGuestBooking("booking-held", "2026-06-01", [
            { id: "held-adult-1", ageTier: "ADULT" },
            { id: "held-adult-2", ageTier: "ADULT" },
            { id: "held-adult-3", ageTier: "ADULT" },
          ]),
          holdsCapacity: true,
        },
      ],
      occupiedBedNights: [
        {
          bedId: "bed-r1-1",
          roomId: "r1",
          bookingId: "booking-prov",
          bookingGuestId: "prov-minor-1",
          ageTier: "CHILD",
          stayDate: "2026-07-01",
          holdsCapacity: false,
          bookingCreatedAt: "2026-06-05T00:00:00.000Z",
        },
        {
          bedId: "bed-r1-2",
          roomId: "r1",
          bookingId: "booking-prov",
          bookingGuestId: "prov-minor-2",
          ageTier: "CHILD",
          stayDate: "2026-07-01",
          holdsCapacity: false,
          bookingCreatedAt: "2026-06-05T00:00:00.000Z",
        },
        {
          bedId: "bed-r2-1",
          roomId: "r2",
          bookingId: "booking-x",
          bookingGuestId: "x-adult",
          ageTier: "ADULT",
          stayDate: "2026-07-01",
          holdsCapacity: true,
        },
      ],
    });

    const heldRooms = new Set(
      plan.allocations
        .filter((a) => a.bookingId === "booking-held")
        .map((a) => a.roomId),
    );
    expect([...heldRooms]).toEqual(["r1"]);
    expect(plan.displacements).toHaveLength(2);
    for (const displacement of plan.displacements ?? []) {
      expect(displacement.type).toBe("UNALLOCATE");
      expect(displacement.bookingId).toBe("booking-prov");
    }
  });
});

describe("bed allocation schema contract", () => {
  it("adds current allocation tables with one bed per guest-night and one guest per bed-night", () => {
    const schema = readRepoFile("prisma/schema.prisma");
    const migration = readRepoFile(
      "prisma/migrations/20260607133000_add_bed_allocation_inventory/migration.sql",
    );

    expect(schema).toContain("model LodgeRoom");
    expect(schema).toContain("model LodgeBed");
    expect(schema).toContain("model BedAllocation");
    expect(schema).toContain("@@unique([bedId, stayDate])");
    expect(schema).toContain("@@unique([bookingGuestId, stayDate])");
    expect(migration).toContain('CREATE TABLE IF NOT EXISTS "LodgeRoom"');
    expect(migration).toContain(
      'CREATE UNIQUE INDEX IF NOT EXISTS "BedAllocation_bedId_stayDate_key"',
    );
    expect(migration).toContain(
      'CREATE UNIQUE INDEX IF NOT EXISTS "BedAllocation_bookingGuestId_stayDate_key"',
    );
  });
});

describe("bed allocation lodge isolation", () => {
  // Two lodges' rooms pooled into one planner call — the shape the club-wide
  // board auto-allocation produces (no lodgeId scope on the query). The matcher
  // must keep each booking in its own lodge's beds regardless.
  const twoLodgeRooms: BedAllocationRoom[] = [
    {
      id: "room-a1",
      name: "Lodge A Room 1",
      sortOrder: 1,
      lodgeId: "lodge-a",
      beds: [{ id: "bed-a1", roomId: "room-a1", name: "A1", sortOrder: 1 }],
    },
    {
      id: "room-b1",
      name: "Lodge B Room 1",
      sortOrder: 2,
      lodgeId: "lodge-b",
      beds: [{ id: "bed-b1", roomId: "room-b1", name: "B1", sortOrder: 1 }],
    },
  ];

  function lodgeBooking(
    id: string,
    lodgeId: string | null,
    guestId: string,
  ): BedAllocationBooking {
    return {
      id,
      createdAt: new Date("2026-06-01"),
      lodgeId,
      requestedRoomId: null,
      guests: [
        {
          id: guestId,
          bookingId: id,
          stayStart: parseDateOnly("2026-07-01"),
          stayEnd: parseDateOnly("2026-07-02"),
        },
      ],
    };
  }

  it("places a lodge-A booking only in lodge-A beds even when lodge-B rooms are pooled in", () => {
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      rooms: twoLodgeRooms,
      bookings: [lodgeBooking("booking-a", "lodge-a", "guest-a")],
    });

    expect(plan.unallocatedGuestNights).toEqual([]);
    expect(plan.allocations).toHaveLength(1);
    // The only allocation must be a lodge-A bed — never bed-b1.
    expect(plan.allocations[0]).toMatchObject({
      bookingId: "booking-a",
      roomId: "room-a1",
      bedId: "bed-a1",
    });
    expect(
      plan.allocations.some((a) => a.roomId === "room-b1" || a.bedId === "bed-b1"),
    ).toBe(false);
  });

  it("leaves a lodge-A booking unallocated rather than borrowing a lodge-B bed", () => {
    // Only lodge B has a free bed; a lodge-A booking must NOT take it.
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      rooms: twoLodgeRooms,
      bookings: [lodgeBooking("booking-a", "lodge-a", "guest-a")],
      occupiedBedNights: [{ bedId: "bed-a1", stayDate: "2026-07-01" }],
    });

    expect(plan.allocations).toEqual([]);
    expect(plan.unallocatedGuestNights).toEqual([
      {
        bookingId: "booking-a",
        bookingGuestId: "guest-a",
        stayDate: "2026-07-01",
        reason: "NO_BED_AVAILABLE",
      },
    ]);
  });

  it("keeps two same-date bookings in their own lodges from one pooled plan", () => {
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      rooms: twoLodgeRooms,
      bookings: [
        lodgeBooking("booking-a", "lodge-a", "guest-a"),
        lodgeBooking("booking-b", "lodge-b", "guest-b"),
      ],
    });

    const byBooking = Object.fromEntries(
      plan.allocations.map((a) => [a.bookingId, a]),
    );
    expect(byBooking["booking-a"]).toMatchObject({ bedId: "bed-a1" });
    expect(byBooking["booking-b"]).toMatchObject({ bedId: "bed-b1" });
  });

  it("treats a null-lodge booking as club-wide (expand-release tolerance)", () => {
    // Before the contract release enforces NOT NULL, a booking with a null
    // lodgeId must still be placeable in any lodge's bed.
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      rooms: [twoLodgeRooms[1]], // only lodge-B room available
      bookings: [lodgeBooking("booking-legacy", null, "guest-legacy")],
    });

    expect(plan.unallocatedGuestNights).toEqual([]);
    expect(plan.allocations[0]).toMatchObject({ bedId: "bed-b1" });
  });

  it("never relocates a blocking provisional across lodges under prioritizeCapacityHolding (#1387 × lodge isolation)", () => {
    // A held booking at lodge A is blocked by a provisional occupying lodge A's
    // only bed, while lodge B has a free bed pooled into the same planner call.
    // The #1387 displacement search must stay within lodge A: the provisional is
    // UNALLOCATED (no free lodge-A bed to move it to) and the held booking takes
    // the vacated lodge-A bed. The provisional must NEVER be moved onto lodge B's
    // bed — that cross-lodge relocation is the bug this guards.
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      prioritizeCapacityHolding: true,
      rooms: twoLodgeRooms,
      bookings: [
        {
          id: "held-a",
          createdAt: new Date("2026-06-01"),
          lodgeId: "lodge-a",
          holdsCapacity: true,
          requestedRoomId: null,
          guests: [
            {
              id: "held-a-g1",
              bookingId: "held-a",
              ageTier: "ADULT",
              stayStart: parseDateOnly("2026-07-01"),
              stayEnd: parseDateOnly("2026-07-02"),
            },
          ],
        },
      ],
      occupiedBedNights: [
        {
          bedId: "bed-a1",
          roomId: "room-a1",
          bookingId: "prov",
          bookingGuestId: "prov-g1",
          stayDate: "2026-07-01",
          ageTier: "ADULT",
          holdsCapacity: false,
        },
      ],
    });

    // The held booking claims the vacated lodge-A bed.
    expect(plan.allocations).toEqual([
      {
        bookingId: "held-a",
        bookingGuestId: "held-a-g1",
        roomId: "room-a1",
        bedId: "bed-a1",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
    ]);
    // The provisional is unallocated, not moved — no free bed exists in ITS lodge.
    expect(plan.displacements).toHaveLength(1);
    expect(plan.displacements?.[0]).toMatchObject({
      type: "UNALLOCATE",
      bookingId: "prov",
      bookingGuestId: "prov-g1",
      fromBedId: "bed-a1",
    });
    // Hard guard against the cross-lodge leak: nothing lands on lodge B's bed.
    expect(
      (plan.displacements ?? []).some(
        (d) => d.type === "MOVE" && d.toBedId === "bed-b1",
      ),
    ).toBe(false);
    expect(plan.allocations.some((a) => a.bedId === "bed-b1")).toBe(false);
  });
});

// Issue #1387: capacity-holding bookings get first claim. Held bookings are
// allocated before provisional ones, and a held booking blocked only by a
// provisional allocation moves it aside (MOVE) or unallocates it (UNALLOCATE).
describe("bed allocation first-claim displacement (issue #1387)", () => {
  const twoRooms: BedAllocationRoom[] = [
    {
      id: "room-a",
      name: "Room A",
      sortOrder: 1,
      beds: [
        { id: "bed-a1", roomId: "room-a", name: "A1", sortOrder: 1 },
        { id: "bed-a2", roomId: "room-a", name: "A2", sortOrder: 2 },
      ],
    },
    {
      id: "room-b",
      name: "Room B",
      sortOrder: 2,
      beds: [
        { id: "bed-b1", roomId: "room-b", name: "B1", sortOrder: 1 },
        { id: "bed-b2", roomId: "room-b", name: "B2", sortOrder: 2 },
      ],
    },
  ];

  function heldBooking(
    id: string,
    createdAt: string,
    guests: Array<{ id: string; ageTier?: BedAllocationAgeTier }>,
    holdsCapacity: boolean,
  ): BedAllocationBooking {
    return {
      id,
      createdAt: new Date(createdAt),
      requestedRoomId: null,
      holdsCapacity,
      guests: guests.map((guest) => ({
        id: guest.id,
        bookingId: id,
        ageTier: guest.ageTier ?? "ADULT",
        stayStart: parseDateOnly("2026-07-01"),
        stayEnd: parseDateOnly("2026-07-02"),
      })),
    };
  }

  it("does not preserve a displaced booking's bed when continuity is disabled", () => {
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      prioritizeCapacityHolding: true,
      rooms: twoRooms,
      bookings: [
        heldBooking(
          "held-new",
          "2026-07-01",
          [
            { id: "held-adult", ageTier: "ADULT" },
            { id: "held-child", ageTier: "CHILD" },
          ],
          true,
        ),
      ],
      occupiedBedNights: [
        {
          bedId: "bed-a2",
          roomId: "room-a",
          bookingId: "provisional",
          bookingGuestId: "provisional-guest",
          stayDate: "2026-07-01",
          ageTier: "ADULT",
          holdsCapacity: false,
        },
        {
          bedId: "bed-b2",
          roomId: "room-b",
          bookingId: "provisional",
          bookingGuestId: "provisional-guest",
          stayDate: "2026-07-02",
          ageTier: "ADULT",
          holdsCapacity: false,
        },
      ],
      allocationPriorityOrder: [],
    });

    expect(plan.displacements).toEqual([
      expect.objectContaining({ stayDate: "2026-07-01", toBedId: "bed-b1" }),
      expect.objectContaining({ stayDate: "2026-07-02", toBedId: "bed-b1" }),
    ]);
  });

  it("emits no displacements when the flag is off: a provisional-occupied bed still blocks a held booking", () => {
    // Planning is whole-stay-first for every caller (#1677), but displacement
    // stays exclusive to the prioritizeCapacityHolding lifecycle path: with
    // the flag off a held booking never evicts a provisional occupant and the
    // plan carries no displacements, so the admin board stays a pure preview.
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      rooms: [
        {
          id: "room-a",
          name: "Room A",
          sortOrder: 1,
          beds: [{ id: "bed-a1", roomId: "room-a", name: "A1", sortOrder: 1 }],
        },
      ],
      bookings: [heldBooking("held", "2026-07-01", [{ id: "hn" }], true)],
      occupiedBedNights: [
        {
          bedId: "bed-a1",
          roomId: "room-a",
          bookingId: "prov",
          bookingGuestId: "prov-g1",
          stayDate: "2026-07-01",
          ageTier: "ADULT",
          holdsCapacity: false,
        },
      ],
    });

    expect(plan.allocations).toEqual([]);
    expect(plan).not.toHaveProperty("displacements");
    expect(plan.unallocatedGuestNights).toEqual([
      {
        bookingId: "held",
        bookingGuestId: "hn",
        stayDate: "2026-07-01",
        reason: "NO_BED_AVAILABLE",
      },
    ]);
  });

  it("scores every relocation destination using read-only occupant booking context", () => {
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      prioritizeCapacityHolding: true,
      allocationPriorityOrder: ["REQUESTED_ROOM"],
      rooms: [
        ...twoRooms,
        {
          id: "room-c",
          name: "Room C",
          sortOrder: 3,
          beds: [{ id: "bed-c1", roomId: "room-c", name: "C1" }],
        },
      ],
      bookings: [
        heldBooking(
          "held-new",
          "2026-07-01",
          [{ id: "held-1" }, { id: "held-2" }],
          true,
        ),
      ],
      occupiedBedNights: [
        {
          bedId: "bed-a2",
          roomId: "room-a",
          bookingId: "provisional",
          bookingGuestId: "provisional-guest",
          stayDate: "2026-07-01",
          ageTier: "ADULT",
          holdsCapacity: false,
          bookingRequestedRoomId: "room-c",
        },
      ],
    });

    expect(plan.displacements).toEqual([
      {
        type: "MOVE",
        bookingId: "provisional",
        bookingGuestId: "provisional-guest",
        stayDate: "2026-07-01",
        fromBedId: "bed-a2",
        fromRoomId: "room-a",
        toRoomId: "room-c",
        toBedId: "bed-c1",
        displacedByBookingId: "held-new",
      },
    ]);
  });

  it("relocates a blocking provisional to a free bed (MOVE) so a held family fits", () => {
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      prioritizeCapacityHolding: true,
      rooms: twoRooms,
      bookings: [
        heldBooking(
          "held-new",
          "2026-07-01",
          [
            { id: "hn-adult", ageTier: "ADULT" },
            { id: "hn-child", ageTier: "CHILD" },
          ],
          true,
        ),
      ],
      occupiedBedNights: [
        {
          bedId: "bed-a2",
          roomId: "room-a",
          bookingId: "prov",
          bookingGuestId: "prov-g1",
          stayDate: "2026-07-01",
          ageTier: "ADULT",
          holdsCapacity: false,
        },
        {
          bedId: "bed-b1",
          roomId: "room-b",
          bookingId: "held-ex",
          bookingGuestId: "he-g1",
          stayDate: "2026-07-01",
          ageTier: "ADULT",
          holdsCapacity: true,
        },
      ],
    });

    expect(plan.allocations).toEqual([
      {
        bookingId: "held-new",
        bookingGuestId: "hn-adult",
        roomId: "room-a",
        bedId: "bed-a1",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
      {
        bookingId: "held-new",
        bookingGuestId: "hn-child",
        roomId: "room-a",
        bedId: "bed-a2",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
    ]);
    expect(plan.displacements).toEqual([
      {
        type: "MOVE",
        bookingId: "prov",
        bookingGuestId: "prov-g1",
        stayDate: "2026-07-01",
        fromBedId: "bed-a2",
        fromRoomId: "room-a",
        toBedId: "bed-b2",
        toRoomId: "room-b",
        displacedByBookingId: "held-new",
      },
    ]);
    expect(plan.unallocatedGuestNights).toEqual([]);
  });

  it("unallocates a blocking provisional (UNALLOCATE) when no free bed exists", () => {
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      prioritizeCapacityHolding: true,
      rooms: [
        {
          id: "room-a",
          name: "Room A",
          sortOrder: 1,
          beds: [
            { id: "bed-a1", roomId: "room-a", name: "A1", sortOrder: 1 },
            { id: "bed-a2", roomId: "room-a", name: "A2", sortOrder: 2 },
          ],
        },
      ],
      bookings: [heldBooking("held-new", "2026-07-01", [{ id: "hn-adult" }], true)],
      occupiedBedNights: [
        {
          bedId: "bed-a1",
          roomId: "room-a",
          bookingId: "held-ex",
          bookingGuestId: "he-g1",
          stayDate: "2026-07-01",
          ageTier: "ADULT",
          holdsCapacity: true,
        },
        {
          bedId: "bed-a2",
          roomId: "room-a",
          bookingId: "prov",
          bookingGuestId: "prov-g1",
          stayDate: "2026-07-01",
          ageTier: "ADULT",
          holdsCapacity: false,
        },
      ],
    });

    expect(plan.allocations).toEqual([
      {
        bookingId: "held-new",
        bookingGuestId: "hn-adult",
        roomId: "room-a",
        bedId: "bed-a2",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
    ]);
    expect(plan.displacements).toEqual([
      {
        type: "UNALLOCATE",
        bookingId: "prov",
        bookingGuestId: "prov-g1",
        stayDate: "2026-07-01",
        fromBedId: "bed-a2",
        fromRoomId: "room-a",
        displacedByBookingId: "held-new",
      },
    ]);
    expect(plan.unallocatedGuestNights).toEqual([]);
  });

  it("never displaces a capacity-holding occupant", () => {
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      prioritizeCapacityHolding: true,
      rooms: [
        {
          id: "room-a",
          name: "Room A",
          sortOrder: 1,
          beds: [{ id: "bed-a1", roomId: "room-a", name: "A1", sortOrder: 1 }],
        },
      ],
      bookings: [heldBooking("held-new", "2026-07-01", [{ id: "hn-adult" }], true)],
      occupiedBedNights: [
        {
          bedId: "bed-a1",
          roomId: "room-a",
          bookingId: "held-ex",
          bookingGuestId: "he-g1",
          stayDate: "2026-07-01",
          ageTier: "ADULT",
          holdsCapacity: true,
        },
      ],
    });

    expect(plan.allocations).toEqual([]);
    expect(plan).not.toHaveProperty("displacements");
    expect(plan.unallocatedGuestNights).toEqual([
      {
        bookingId: "held-new",
        bookingGuestId: "hn-adult",
        stayDate: "2026-07-01",
        reason: "NO_BED_AVAILABLE",
      },
    ]);
  });

  it("allocates the last free bed to the held booking over an earlier provisional one", () => {
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      prioritizeCapacityHolding: true,
      rooms: [
        {
          id: "room-a",
          name: "Room A",
          sortOrder: 1,
          beds: [{ id: "bed-a1", roomId: "room-a", name: "A1", sortOrder: 1 }],
        },
      ],
      bookings: [
        // Provisional created earlier — would win under pure FIFO order.
        heldBooking("prov-new", "2026-06-01", [{ id: "pn-adult" }], false),
        heldBooking("held-new", "2026-07-01", [{ id: "hn-adult" }], true),
      ],
    });

    expect(plan.allocations).toEqual([
      {
        bookingId: "held-new",
        bookingGuestId: "hn-adult",
        roomId: "room-a",
        bedId: "bed-a1",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
    ]);
    expect(plan.unallocatedGuestNights).toEqual([
      {
        bookingId: "prov-new",
        bookingGuestId: "pn-adult",
        stayDate: "2026-07-01",
        reason: "NO_BED_AVAILABLE",
      },
    ]);
    expect(plan).not.toHaveProperty("displacements");
  });

  it("never displaces an admin-approved provisional allocation", () => {
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      prioritizeCapacityHolding: true,
      rooms: [
        {
          id: "room-a",
          name: "Room A",
          sortOrder: 1,
          beds: [
            { id: "bed-a1", roomId: "room-a", name: "A1", sortOrder: 1 },
            { id: "bed-a2", roomId: "room-a", name: "A2", sortOrder: 2 },
          ],
        },
      ],
      bookings: [heldBooking("held-new", "2026-07-01", [{ id: "hn-adult" }], true)],
      occupiedBedNights: [
        {
          bedId: "bed-a1",
          roomId: "room-a",
          bookingId: "held-ex",
          bookingGuestId: "he-g1",
          stayDate: "2026-07-01",
          ageTier: "ADULT",
          holdsCapacity: true,
        },
        {
          bedId: "bed-a2",
          roomId: "room-a",
          bookingId: "prov",
          bookingGuestId: "prov-g1",
          stayDate: "2026-07-01",
          ageTier: "ADULT",
          holdsCapacity: false,
          // Admin-approved (#776 lock) — must not be displaced.
          approvedAt: "2026-07-05",
        },
      ],
    });

    expect(plan.allocations).toEqual([]);
    expect(plan).not.toHaveProperty("displacements");
    expect(plan.unallocatedGuestNights).toEqual([
      {
        bookingId: "held-new",
        bookingGuestId: "hn-adult",
        stayDate: "2026-07-01",
        reason: "NO_BED_AVAILABLE",
      },
    ]);
  });

  it("consolidates a displaced provisional family into ONE room, keeping its minor with its adult (#1677)", () => {
    // Rooms A(A1,A2) B(B1) C(C1,C2). Provisional family: child at A2, adult at
    // C1. A held family (adult+child) claims room A whole, evicting the
    // provisional BOOKING as one unit. Its whole-stay re-plan lands in room C
    // (the room already holding most of the family): the adult keeps C1
    // (unchanged, so no record) and the child MOVEs to C2 — never to room B,
    // which would strand it away from its adult.
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      prioritizeCapacityHolding: true,
      rooms: [
        {
          id: "room-a",
          name: "Room A",
          sortOrder: 1,
          beds: [
            { id: "bed-a1", roomId: "room-a", name: "A1", sortOrder: 1 },
            { id: "bed-a2", roomId: "room-a", name: "A2", sortOrder: 2 },
          ],
        },
        {
          id: "room-b",
          name: "Room B",
          sortOrder: 2,
          beds: [{ id: "bed-b1", roomId: "room-b", name: "B1", sortOrder: 1 }],
        },
        {
          id: "room-c",
          name: "Room C",
          sortOrder: 3,
          beds: [
            { id: "bed-c1", roomId: "room-c", name: "C1", sortOrder: 1 },
            { id: "bed-c2", roomId: "room-c", name: "C2", sortOrder: 2 },
          ],
        },
      ],
      bookings: [
        heldBooking(
          "held-new",
          "2026-07-01",
          [
            { id: "hn-adult", ageTier: "ADULT" },
            { id: "hn-child", ageTier: "CHILD" },
          ],
          true,
        ),
      ],
      occupiedBedNights: [
        {
          bedId: "bed-a2",
          roomId: "room-a",
          bookingId: "prov",
          bookingGuestId: "prov-child",
          stayDate: "2026-07-01",
          ageTier: "CHILD",
          holdsCapacity: false,
        },
        {
          bedId: "bed-c1",
          roomId: "room-c",
          bookingId: "prov",
          bookingGuestId: "prov-adult",
          stayDate: "2026-07-01",
          ageTier: "ADULT",
          holdsCapacity: false,
        },
      ],
    });

    // Held adult on A1, held child on the vacated A2.
    expect(plan.allocations).toEqual([
      {
        bookingId: "held-new",
        bookingGuestId: "hn-adult",
        roomId: "room-a",
        bedId: "bed-a1",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
      {
        bookingId: "held-new",
        bookingGuestId: "hn-child",
        roomId: "room-a",
        bedId: "bed-a2",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
    ]);
    // Provisional child MOVED to C2 (the family's one destination room), NOT
    // to B1; the adult keeps C1, so it needs no record — the booking ends the
    // plan wholly in room C.
    expect(plan.displacements).toEqual([
      {
        type: "MOVE",
        bookingId: "prov",
        bookingGuestId: "prov-child",
        stayDate: "2026-07-01",
        fromBedId: "bed-a2",
        fromRoomId: "room-a",
        toBedId: "bed-c2",
        toRoomId: "room-c",
        displacedByBookingId: "held-new",
      },
    ]);
  });

  it("claims a whole room for a held family by evicting whole provisional stays, newest booking first (#1677 Phase 2)", () => {
    // Rooms A(A1,A2) B(B1,B2), all four beds held by distinct provisional
    // adults, no free bed. Whole-stay displacement (Phase 2) evicts BOTH
    // room-A provisionals (newest booking id first on equal createdAt) and
    // places the family together in room A, adults first, even though the
    // family lists the child before the adult.
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      prioritizeCapacityHolding: true,
      rooms: twoRooms,
      bookings: [
        heldBooking(
          "held-new",
          "2026-07-01",
          [
            { id: "hn-child", ageTier: "CHILD" },
            { id: "hn-adult", ageTier: "ADULT" },
          ],
          true,
        ),
      ],
      occupiedBedNights: [
        {
          bedId: "bed-a1",
          roomId: "room-a",
          bookingId: "prov-1",
          bookingGuestId: "prov-1-adult",
          stayDate: "2026-07-01",
          ageTier: "ADULT",
          holdsCapacity: false,
        },
        {
          bedId: "bed-a2",
          roomId: "room-a",
          bookingId: "prov-2",
          bookingGuestId: "prov-2-adult",
          stayDate: "2026-07-01",
          ageTier: "ADULT",
          holdsCapacity: false,
        },
        {
          bedId: "bed-b1",
          roomId: "room-b",
          bookingId: "prov-3",
          bookingGuestId: "prov-3-adult",
          stayDate: "2026-07-01",
          ageTier: "ADULT",
          holdsCapacity: false,
        },
        {
          bedId: "bed-b2",
          roomId: "room-b",
          bookingId: "prov-4",
          bookingGuestId: "prov-4-adult",
          stayDate: "2026-07-01",
          ageTier: "ADULT",
          holdsCapacity: false,
        },
      ],
    });

    // Both held guests are placed in room A (adult first, then child).
    expect(plan.allocations).toEqual([
      {
        bookingId: "held-new",
        bookingGuestId: "hn-adult",
        roomId: "room-a",
        bedId: "bed-a1",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
      {
        bookingId: "held-new",
        bookingGuestId: "hn-child",
        roomId: "room-a",
        bedId: "bed-a2",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
    ]);
    // Two UNALLOCATEs (no free bed to relocate to): the two room-A
    // provisionals, evicted newest-first (prov-2 before prov-1 — equal
    // createdAt ties break on booking id, descending).
    expect(plan.displacements).toHaveLength(2);
    expect(
      plan.displacements?.map((displacement) => ({
        type: displacement.type,
        bookingGuestId: displacement.bookingGuestId,
      })),
    ).toEqual([
      { type: "UNALLOCATE", bookingGuestId: "prov-2-adult" },
      { type: "UNALLOCATE", bookingGuestId: "prov-1-adult" },
    ]);
    // Whole-room claim, no per-night fallback.
    expect(plan.roomContinuityFallbackBookingIds).toBeUndefined();
  });

  it("places a held family adults-first in the per-night fallback so a child ordered before its adult still fits (#1677 Phase 3)", () => {
    // Two nights. Night 1: every bed is taken (room A by two displaceable
    // single-night provisionals, room B by held bookings). Night 2: room A is
    // blocked by a held booking and an APPROVED provisional (pinned), room B is
    // free. No single room can host the whole stay even with displacement, so
    // the plan falls back to per-night logic. On night 1, adults-first
    // displacement seats the held ADULT first (establishing its room), then
    // the child — even though the family lists the child first. Each displaced
    // provisional is evicted as a whole booking (single-night stays here) and
    // unallocated because no free bed remains that night.
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      prioritizeCapacityHolding: true,
      rooms: twoRooms,
      bookings: [
        {
          id: "held-new",
          createdAt: new Date("2026-07-01"),
          requestedRoomId: null,
          holdsCapacity: true,
          guests: [
            {
              id: "hn-child",
              bookingId: "held-new",
              ageTier: "CHILD",
              stayStart: parseDateOnly("2026-07-01"),
              stayEnd: parseDateOnly("2026-07-03"),
            },
            {
              id: "hn-adult",
              bookingId: "held-new",
              ageTier: "ADULT",
              stayStart: parseDateOnly("2026-07-01"),
              stayEnd: parseDateOnly("2026-07-03"),
            },
          ],
        },
      ],
      occupiedBedNights: [
        // Night 1: all four beds taken.
        {
          bedId: "bed-a1",
          roomId: "room-a",
          bookingId: "prov-1",
          bookingGuestId: "prov-1-adult",
          stayDate: "2026-07-01",
          ageTier: "ADULT",
          holdsCapacity: false,
        },
        {
          bedId: "bed-a2",
          roomId: "room-a",
          bookingId: "prov-2",
          bookingGuestId: "prov-2-adult",
          stayDate: "2026-07-01",
          ageTier: "ADULT",
          holdsCapacity: false,
        },
        {
          bedId: "bed-b1",
          roomId: "room-b",
          bookingId: "held-ex-1",
          bookingGuestId: "he-g1",
          stayDate: "2026-07-01",
          ageTier: "ADULT",
          holdsCapacity: true,
        },
        {
          bedId: "bed-b2",
          roomId: "room-b",
          bookingId: "held-ex-2",
          bookingGuestId: "he-g2",
          stayDate: "2026-07-01",
          ageTier: "ADULT",
          holdsCapacity: true,
        },
        // Night 2: room A blocked (held + approved provisional), room B free.
        {
          bedId: "bed-a1",
          roomId: "room-a",
          bookingId: "held-ex-3",
          bookingGuestId: "he-g3",
          stayDate: "2026-07-02",
          ageTier: "ADULT",
          holdsCapacity: true,
        },
        {
          bedId: "bed-a2",
          roomId: "room-a",
          bookingId: "prov-3",
          bookingGuestId: "prov-3-adult",
          stayDate: "2026-07-02",
          ageTier: "ADULT",
          holdsCapacity: false,
          approvedAt: "2026-06-20",
        },
      ],
    });

    // Night 1 in room A (adult displaced-in first, then the child beside it);
    // night 2 whole-night in room B (input order) — a mid-stay switch, but
    // only as the last resort, and the booking is reported as a
    // room-continuity fallback.
    expect(plan.allocations).toEqual([
      {
        bookingId: "held-new",
        bookingGuestId: "hn-adult",
        roomId: "room-a",
        bedId: "bed-a1",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
      {
        bookingId: "held-new",
        bookingGuestId: "hn-child",
        roomId: "room-a",
        bedId: "bed-a2",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
      {
        bookingId: "held-new",
        bookingGuestId: "hn-child",
        roomId: "room-b",
        bedId: "bed-b1",
        stayDate: "2026-07-02",
        source: "AUTO",
      },
      {
        bookingId: "held-new",
        bookingGuestId: "hn-adult",
        roomId: "room-b",
        bedId: "bed-b2",
        stayDate: "2026-07-02",
        source: "AUTO",
      },
    ]);
    expect(plan.roomContinuityFallbackBookingIds).toEqual(["held-new"]);
    // The two night-1 provisionals are unallocated whole (their entire visible
    // stay is that one night); the approved night-2 provisional is untouched.
    expect(
      plan.displacements?.map((displacement) => ({
        type: displacement.type,
        bookingGuestId: displacement.bookingGuestId,
      })),
    ).toEqual([
      { type: "UNALLOCATE", bookingGuestId: "prov-1-adult" },
      { type: "UNALLOCATE", bookingGuestId: "prov-2-adult" },
    ]);
    expect(plan.unallocatedGuestNights).toEqual([]);
  });

  it("emits zero displacements when every guest-night is already allocated (idempotent)", () => {
    // The planner sees a held booking whose guest-night already has a bed and a
    // provisional occupant on another bed. Nothing is unallocated, so nothing is
    // placed and NO displacement is emitted — a second run cannot re-displace.
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      prioritizeCapacityHolding: true,
      rooms: [
        {
          id: "room-a",
          name: "Room A",
          sortOrder: 1,
          beds: [
            { id: "bed-a1", roomId: "room-a", name: "A1", sortOrder: 1 },
            { id: "bed-a2", roomId: "room-a", name: "A2", sortOrder: 2 },
          ],
        },
      ],
      bookings: [heldBooking("held-new", "2026-07-01", [{ id: "hn-adult" }], true)],
      occupiedBedNights: [
        {
          bedId: "bed-a1",
          roomId: "room-a",
          bookingId: "held-new",
          bookingGuestId: "hn-adult",
          stayDate: "2026-07-01",
          ageTier: "ADULT",
          holdsCapacity: true,
        },
        {
          bedId: "bed-a2",
          roomId: "room-a",
          bookingId: "prov",
          bookingGuestId: "prov-g1",
          stayDate: "2026-07-01",
          ageTier: "ADULT",
          holdsCapacity: false,
        },
      ],
    });

    expect(plan.allocations).toEqual([]);
    expect(plan.unallocatedGuestNights).toEqual([]);
    expect(plan).not.toHaveProperty("displacements");
  });

  it("moves a multi-night provisional stay WHOLE to one destination room (#1677)", () => {
    // Prov holds A2 on both nights; a held family needs room A whole. The
    // provisional's entire stay MOVEs to room B (same bed both nights) — one
    // destination room, no night left behind, no mixing with UNALLOCATE.
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      prioritizeCapacityHolding: true,
      rooms: twoRooms,
      bookings: [
        {
          id: "held-new",
          createdAt: new Date("2026-07-01"),
          requestedRoomId: null,
          holdsCapacity: true,
          guests: [
            {
              id: "hn-adult",
              bookingId: "held-new",
              ageTier: "ADULT",
              stayStart: parseDateOnly("2026-07-01"),
              stayEnd: parseDateOnly("2026-07-03"),
            },
            {
              id: "hn-child",
              bookingId: "held-new",
              ageTier: "CHILD",
              stayStart: parseDateOnly("2026-07-01"),
              stayEnd: parseDateOnly("2026-07-03"),
            },
          ],
        },
      ],
      occupiedBedNights: [
        {
          bedId: "bed-a2",
          roomId: "room-a",
          bookingId: "prov",
          bookingGuestId: "prov-g1",
          stayDate: "2026-07-01",
          ageTier: "ADULT",
          holdsCapacity: false,
        },
        {
          bedId: "bed-a2",
          roomId: "room-a",
          bookingId: "prov",
          bookingGuestId: "prov-g1",
          stayDate: "2026-07-02",
          ageTier: "ADULT",
          holdsCapacity: false,
        },
        {
          bedId: "bed-b1",
          roomId: "room-b",
          bookingId: "held-ex",
          bookingGuestId: "he-g1",
          stayDate: "2026-07-01",
          ageTier: "ADULT",
          holdsCapacity: true,
        },
        {
          bedId: "bed-b1",
          roomId: "room-b",
          bookingId: "held-ex",
          bookingGuestId: "he-g1",
          stayDate: "2026-07-02",
          ageTier: "ADULT",
          holdsCapacity: true,
        },
      ],
    });

    expect(plan.allocations).toEqual([
      {
        bookingId: "held-new",
        bookingGuestId: "hn-adult",
        roomId: "room-a",
        bedId: "bed-a1",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
      {
        bookingId: "held-new",
        bookingGuestId: "hn-child",
        roomId: "room-a",
        bedId: "bed-a2",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
      {
        bookingId: "held-new",
        bookingGuestId: "hn-adult",
        roomId: "room-a",
        bedId: "bed-a1",
        stayDate: "2026-07-02",
        source: "AUTO",
      },
      {
        bookingId: "held-new",
        bookingGuestId: "hn-child",
        roomId: "room-a",
        bedId: "bed-a2",
        stayDate: "2026-07-02",
        source: "AUTO",
      },
    ]);
    expect(plan.displacements).toEqual([
      {
        type: "MOVE",
        bookingId: "prov",
        bookingGuestId: "prov-g1",
        stayDate: "2026-07-01",
        fromBedId: "bed-a2",
        fromRoomId: "room-a",
        toBedId: "bed-b2",
        toRoomId: "room-b",
        displacedByBookingId: "held-new",
      },
      {
        type: "MOVE",
        bookingId: "prov",
        bookingGuestId: "prov-g1",
        stayDate: "2026-07-02",
        fromBedId: "bed-a2",
        fromRoomId: "room-a",
        toBedId: "bed-b2",
        toRoomId: "room-b",
        displacedByBookingId: "held-new",
      },
    ]);
    expect(plan.unallocatedGuestNights).toEqual([]);
    expect(plan.roomContinuityFallbackBookingIds).toBeUndefined();
  });

  it("unallocates a multi-night provisional stay WHOLE when no single room can host it (#1677)", () => {
    // One room only. Prov holds A2 on both nights; a held adult books both
    // nights. With nowhere to move the provisional whole, its ENTIRE stay is
    // UNALLOCATED — all-MOVE or all-UNALLOCATE, never a mix, never a
    // night-split.
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      prioritizeCapacityHolding: true,
      rooms: [
        {
          id: "room-a",
          name: "Room A",
          sortOrder: 1,
          beds: [
            { id: "bed-a1", roomId: "room-a", name: "A1", sortOrder: 1 },
            { id: "bed-a2", roomId: "room-a", name: "A2", sortOrder: 2 },
          ],
        },
      ],
      bookings: [
        {
          id: "held-new",
          createdAt: new Date("2026-07-01"),
          requestedRoomId: null,
          holdsCapacity: true,
          guests: [
            {
              id: "hn-adult",
              bookingId: "held-new",
              ageTier: "ADULT",
              stayStart: parseDateOnly("2026-07-01"),
              stayEnd: parseDateOnly("2026-07-03"),
            },
          ],
        },
      ],
      occupiedBedNights: [
        {
          bedId: "bed-a1",
          roomId: "room-a",
          bookingId: "held-ex",
          bookingGuestId: "he-g1",
          stayDate: "2026-07-01",
          ageTier: "ADULT",
          holdsCapacity: true,
        },
        {
          bedId: "bed-a1",
          roomId: "room-a",
          bookingId: "held-ex",
          bookingGuestId: "he-g1",
          stayDate: "2026-07-02",
          ageTier: "ADULT",
          holdsCapacity: true,
        },
        {
          bedId: "bed-a2",
          roomId: "room-a",
          bookingId: "prov",
          bookingGuestId: "prov-g1",
          stayDate: "2026-07-01",
          ageTier: "ADULT",
          holdsCapacity: false,
        },
        {
          bedId: "bed-a2",
          roomId: "room-a",
          bookingId: "prov",
          bookingGuestId: "prov-g1",
          stayDate: "2026-07-02",
          ageTier: "ADULT",
          holdsCapacity: false,
        },
      ],
    });

    expect(plan.allocations).toEqual([
      {
        bookingId: "held-new",
        bookingGuestId: "hn-adult",
        roomId: "room-a",
        bedId: "bed-a2",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
      {
        bookingId: "held-new",
        bookingGuestId: "hn-adult",
        roomId: "room-a",
        bedId: "bed-a2",
        stayDate: "2026-07-02",
        source: "AUTO",
      },
    ]);
    expect(plan.displacements).toEqual([
      {
        type: "UNALLOCATE",
        bookingId: "prov",
        bookingGuestId: "prov-g1",
        stayDate: "2026-07-01",
        fromBedId: "bed-a2",
        fromRoomId: "room-a",
        displacedByBookingId: "held-new",
      },
      {
        type: "UNALLOCATE",
        bookingId: "prov",
        bookingGuestId: "prov-g1",
        stayDate: "2026-07-02",
        fromBedId: "bed-a2",
        fromRoomId: "room-a",
        displacedByBookingId: "held-new",
      },
    ]);
    expect(plan.unallocatedGuestNights).toEqual([]);
  });

  it("one approved night ANYWHERE pins the provisional booking's whole stay against displacement (#1677)", () => {
    // Prov holds the only bed on both nights; only night 2 is admin-approved.
    // Displacement operates on whole stays, so the approval pins night 1 too —
    // the held booking stays awaiting.
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      prioritizeCapacityHolding: true,
      rooms: [
        {
          id: "room-a",
          name: "Room A",
          sortOrder: 1,
          beds: [{ id: "bed-a1", roomId: "room-a", name: "A1", sortOrder: 1 }],
        },
      ],
      bookings: [heldBooking("held-new", "2026-07-01", [{ id: "hn-adult" }], true)],
      occupiedBedNights: [
        {
          bedId: "bed-a1",
          roomId: "room-a",
          bookingId: "prov",
          bookingGuestId: "prov-g1",
          stayDate: "2026-07-01",
          ageTier: "ADULT",
          holdsCapacity: false,
        },
        {
          bedId: "bed-a1",
          roomId: "room-a",
          bookingId: "prov",
          bookingGuestId: "prov-g1",
          stayDate: "2026-07-02",
          ageTier: "ADULT",
          holdsCapacity: false,
          approvedAt: "2026-06-20",
        },
      ],
    });

    expect(plan.allocations).toEqual([]);
    expect(plan).not.toHaveProperty("displacements");
    expect(plan.unallocatedGuestNights).toEqual([
      {
        bookingId: "held-new",
        bookingGuestId: "hn-adult",
        stayDate: "2026-07-01",
        reason: "NO_BED_AVAILABLE",
      },
    ]);
  });

  it("never displaces a provisional stay that extends beyond the loaded window (#1677)", () => {
    // The occupant's booking continues past the planner's window, so only part
    // of its stay is visible: a whole-stay move is impossible and the booking
    // is pinned.
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      prioritizeCapacityHolding: true,
      rooms: [
        {
          id: "room-a",
          name: "Room A",
          sortOrder: 1,
          beds: [{ id: "bed-a1", roomId: "room-a", name: "A1", sortOrder: 1 }],
        },
      ],
      bookings: [heldBooking("held-new", "2026-07-01", [{ id: "hn-adult" }], true)],
      occupiedBedNights: [
        {
          bedId: "bed-a1",
          roomId: "room-a",
          bookingId: "prov",
          bookingGuestId: "prov-g1",
          stayDate: "2026-07-01",
          ageTier: "ADULT",
          holdsCapacity: false,
          stayExtendsBeyondWindow: true,
        },
      ],
    });

    expect(plan.allocations).toEqual([]);
    expect(plan).not.toHaveProperty("displacements");
    expect(plan.unallocatedGuestNights).toEqual([
      {
        bookingId: "held-new",
        bookingGuestId: "hn-adult",
        stayDate: "2026-07-01",
        reason: "NO_BED_AVAILABLE",
      },
    ]);
  });

  it("evicts the NEWEST provisional booking first (bookingCreatedAt) and leaves older ones in place (#1677)", () => {
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      prioritizeCapacityHolding: true,
      rooms: [
        {
          id: "room-a",
          name: "Room A",
          sortOrder: 1,
          beds: [
            { id: "bed-a1", roomId: "room-a", name: "A1", sortOrder: 1 },
            { id: "bed-a2", roomId: "room-a", name: "A2", sortOrder: 2 },
          ],
        },
        {
          id: "room-b",
          name: "Room B",
          sortOrder: 2,
          beds: [{ id: "bed-b1", roomId: "room-b", name: "B1", sortOrder: 1 }],
        },
      ],
      bookings: [heldBooking("held-new", "2026-07-01", [{ id: "hn-adult" }], true)],
      occupiedBedNights: [
        {
          bedId: "bed-a1",
          roomId: "room-a",
          bookingId: "prov-old",
          bookingGuestId: "prov-old-g1",
          stayDate: "2026-07-01",
          ageTier: "ADULT",
          holdsCapacity: false,
          bookingCreatedAt: "2026-06-01T00:00:00.000Z",
        },
        {
          bedId: "bed-a2",
          roomId: "room-a",
          bookingId: "prov-new",
          bookingGuestId: "prov-new-g1",
          stayDate: "2026-07-01",
          ageTier: "ADULT",
          holdsCapacity: false,
          bookingCreatedAt: "2026-06-05T00:00:00.000Z",
        },
        {
          bedId: "bed-b1",
          roomId: "room-b",
          bookingId: "held-ex",
          bookingGuestId: "he-g1",
          stayDate: "2026-07-01",
          ageTier: "ADULT",
          holdsCapacity: true,
        },
      ],
    });

    // Only ONE bed is needed: the newest provisional (prov-new) is evicted;
    // the older one keeps its bed. With every other bed full, the evicted
    // booking is unallocated whole.
    expect(plan.allocations).toEqual([
      {
        bookingId: "held-new",
        bookingGuestId: "hn-adult",
        roomId: "room-a",
        bedId: "bed-a2",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
    ]);
    expect(plan.displacements).toEqual([
      {
        type: "UNALLOCATE",
        bookingId: "prov-new",
        bookingGuestId: "prov-new-g1",
        stayDate: "2026-07-01",
        fromBedId: "bed-a2",
        fromRoomId: "room-a",
        displacedByBookingId: "held-new",
      },
    ]);
  });

  it("never MOVEs a displaced booking onto a bed another displaced booking has not yet vacated (apply-order safety, #1677)", () => {
    // Rooms R(r1,r2) and Q(q1,q2). Night N: r1 = P1, r2 = P2-guest-A,
    // q1 = P2-guest-B, q2 free. A held pair claims room R whole, evicting P1
    // and P2. P1's re-plan must NOT target q1 — P2's row still occupies it in
    // the DATABASE, and the lifecycle applies displacements row by row against
    // @@unique([bedId, stayDate]), so a chained MOVE would conflict mid-apply.
    // P1 moves to the genuinely-free q2; P2 (needing two beds with only q1
    // left) is wholly unallocated.
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      prioritizeCapacityHolding: true,
      rooms: [
        {
          id: "room-r",
          name: "Room R",
          sortOrder: 1,
          beds: [
            { id: "bed-r1", roomId: "room-r", name: "R1", sortOrder: 1 },
            { id: "bed-r2", roomId: "room-r", name: "R2", sortOrder: 2 },
          ],
        },
        {
          id: "room-q",
          name: "Room Q",
          sortOrder: 2,
          beds: [
            { id: "bed-q1", roomId: "room-q", name: "Q1", sortOrder: 1 },
            { id: "bed-q2", roomId: "room-q", name: "Q2", sortOrder: 2 },
          ],
        },
      ],
      bookings: [
        heldBooking(
          "held-new",
          "2026-07-01",
          [{ id: "hn-a1" }, { id: "hn-a2" }],
          true,
        ),
      ],
      occupiedBedNights: [
        {
          bedId: "bed-r1",
          roomId: "room-r",
          bookingId: "prov-1",
          bookingGuestId: "p1-g1",
          stayDate: "2026-07-01",
          ageTier: "ADULT",
          holdsCapacity: false,
          bookingCreatedAt: "2026-06-05T00:00:00.000Z",
        },
        {
          bedId: "bed-r2",
          roomId: "room-r",
          bookingId: "prov-2",
          bookingGuestId: "p2-ga",
          stayDate: "2026-07-01",
          ageTier: "ADULT",
          holdsCapacity: false,
          bookingCreatedAt: "2026-06-01T00:00:00.000Z",
        },
        {
          bedId: "bed-q1",
          roomId: "room-q",
          bookingId: "prov-2",
          bookingGuestId: "p2-gb",
          stayDate: "2026-07-01",
          ageTier: "ADULT",
          holdsCapacity: false,
          bookingCreatedAt: "2026-06-01T00:00:00.000Z",
        },
      ],
    });

    // Held pair takes room R whole.
    expect(plan.allocations).toEqual([
      {
        bookingId: "held-new",
        bookingGuestId: "hn-a1",
        roomId: "room-r",
        bedId: "bed-r1",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
      {
        bookingId: "held-new",
        bookingGuestId: "hn-a2",
        roomId: "room-r",
        bedId: "bed-r2",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
    ]);
    // P1 (evicted first, newest) MOVEs to q2 — never q1, which P2's row still
    // holds in the database; P2 is unallocated whole.
    expect(plan.displacements).toEqual([
      {
        type: "MOVE",
        bookingId: "prov-1",
        bookingGuestId: "p1-g1",
        stayDate: "2026-07-01",
        fromBedId: "bed-r1",
        fromRoomId: "room-r",
        toBedId: "bed-q2",
        toRoomId: "room-q",
        displacedByBookingId: "held-new",
      },
      {
        type: "UNALLOCATE",
        bookingId: "prov-2",
        bookingGuestId: "p2-gb",
        stayDate: "2026-07-01",
        fromBedId: "bed-q1",
        fromRoomId: "room-q",
        displacedByBookingId: "held-new",
      },
      {
        type: "UNALLOCATE",
        bookingId: "prov-2",
        bookingGuestId: "p2-ga",
        stayDate: "2026-07-01",
        fromBedId: "bed-r2",
        fromRoomId: "room-r",
        displacedByBookingId: "held-new",
      },
    ]);
    // Global apply-order safety: no MOVE destination may equal any other
    // displaced row's original bed-night — otherwise the row-by-row apply
    // would trip the unique constraint.
    const vacated = new Set(
      (plan.displacements ?? []).map(
        (displacement) => `${displacement.fromBedId}:${displacement.stayDate}`,
      ),
    );
    for (const displacement of plan.displacements ?? []) {
      if (displacement.type !== "MOVE" || !displacement.toBedId) continue;
      expect(
        vacated.has(`${displacement.toBedId}:${displacement.stayDate}`),
      ).toBe(false);
    }
  });

  it("re-plans a displaced provisional only within its own lodge, even when another lodge's beds sort first (#1677)", () => {
    // Lodge B's room sorts FIRST and has free beds, but the displaced lodge-A
    // provisional must relocate within lodge A (room A2), never across lodges.
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      prioritizeCapacityHolding: true,
      rooms: [
        {
          id: "room-b1",
          name: "Lodge B Room 1",
          sortOrder: 0,
          lodgeId: "lodge-b",
          beds: [
            { id: "bed-b1", roomId: "room-b1", name: "B1", sortOrder: 1 },
            { id: "bed-b2", roomId: "room-b1", name: "B2", sortOrder: 2 },
          ],
        },
        {
          id: "room-a1",
          name: "Lodge A Room 1",
          sortOrder: 1,
          lodgeId: "lodge-a",
          beds: [
            { id: "bed-a1", roomId: "room-a1", name: "A1", sortOrder: 1 },
            { id: "bed-a2", roomId: "room-a1", name: "A2", sortOrder: 2 },
          ],
        },
        {
          id: "room-a2",
          name: "Lodge A Room 2",
          sortOrder: 2,
          lodgeId: "lodge-a",
          beds: [{ id: "bed-a3", roomId: "room-a2", name: "A3", sortOrder: 1 }],
        },
      ],
      bookings: [
        {
          id: "held-a",
          createdAt: new Date("2026-06-01"),
          lodgeId: "lodge-a",
          holdsCapacity: true,
          requestedRoomId: null,
          guests: [
            {
              id: "held-a-g1",
              bookingId: "held-a",
              ageTier: "ADULT",
              stayStart: parseDateOnly("2026-07-01"),
              stayEnd: parseDateOnly("2026-07-02"),
            },
            {
              id: "held-a-g2",
              bookingId: "held-a",
              ageTier: "ADULT",
              stayStart: parseDateOnly("2026-07-01"),
              stayEnd: parseDateOnly("2026-07-02"),
            },
          ],
        },
      ],
      occupiedBedNights: [
        {
          bedId: "bed-a2",
          roomId: "room-a1",
          bookingId: "prov",
          bookingGuestId: "prov-g1",
          stayDate: "2026-07-01",
          ageTier: "ADULT",
          holdsCapacity: false,
        },
      ],
    });

    expect(plan.allocations).toEqual([
      {
        bookingId: "held-a",
        bookingGuestId: "held-a-g1",
        roomId: "room-a1",
        bedId: "bed-a1",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
      {
        bookingId: "held-a",
        bookingGuestId: "held-a-g2",
        roomId: "room-a1",
        bedId: "bed-a2",
        stayDate: "2026-07-01",
        source: "AUTO",
      },
    ]);
    // The provisional MOVEs within lodge A — never onto lodge B's free beds.
    expect(plan.displacements).toEqual([
      {
        type: "MOVE",
        bookingId: "prov",
        bookingGuestId: "prov-g1",
        stayDate: "2026-07-01",
        fromBedId: "bed-a2",
        fromRoomId: "room-a1",
        toBedId: "bed-a3",
        toRoomId: "room-a2",
        displacedByBookingId: "held-a",
      },
    ]);
    expect(
      plan.allocations.some((allocation) => allocation.roomId === "room-b1"),
    ).toBe(false);
  });
});

/**
 * Shared DOUBLE beds (#2656).
 *
 * A `DOUBLE` bed may legitimately hold TWO occupant rows on one night (#1701) —
 * possibly from two DIFFERENT bookings, when the two members hold a CONFIRMED
 * `MemberPartnerLink`. Until #2656 the planner had never been unit-tested with
 * that shape at all: every `occupiedBedNights` fixture in this file put at most
 * one row on a `bedId`+`stayDate`.
 *
 * The planner's occupant view was keyed by bed-night alone, so the second row
 * overwrote the first — one map entry for two database rows — and eviction
 * released the whole bed-night whenever it removed a booking off it. Every test
 * below fails on that code.
 */
describe("shared double beds (#2656)", () => {
  const NIGHT = "2026-07-01";
  const NEXT = "2026-07-02";
  const AFTER_NEXT = "2026-07-03";

  function sharedRoom(id: string, sortOrder: number, bedIds: string[]) {
    return {
      id,
      name: id.toUpperCase(),
      sortOrder,
      beds: bedIds.map((bedId, index) => ({
        id: bedId,
        roomId: id,
        name: bedId,
        sortOrder: index + 1,
      })),
    };
  }

  function occupant(input: {
    bedId: string;
    roomId: string;
    bookingId: string;
    bookingGuestId: string;
    ageTier?: BedAllocationAgeTier;
    holdsCapacity?: boolean;
    approvedAt?: string;
    bookingCreatedAt?: string;
    stayDate?: string;
  }) {
    return {
      stayDate: input.stayDate ?? NIGHT,
      ageTier: input.ageTier ?? ("ADULT" as BedAllocationAgeTier),
      holdsCapacity: input.holdsCapacity ?? false,
      ...input,
    };
  }

  function party(
    id: string,
    guests: Array<{ id: string; ageTier?: BedAllocationAgeTier }>,
    options: {
      holdsCapacity?: boolean;
      createdAt?: string;
      /** Exclusive check-out; defaults to a single night on NIGHT. */
      stayEnd?: string;
    } = {},
  ): BedAllocationBooking {
    return {
      id,
      createdAt: new Date(options.createdAt ?? "2026-06-10"),
      requestedRoomId: null,
      holdsCapacity: options.holdsCapacity ?? true,
      guests: guests.map((guest) => ({
        id: guest.id,
        bookingId: id,
        ageTier: guest.ageTier ?? ("ADULT" as BedAllocationAgeTier),
        stayStart: parseDateOnly(NIGHT),
        stayEnd: parseDateOnly(options.stayEnd ?? NEXT),
      })),
    };
  }

  /**
   * The output invariant the #2669 adversarial review fuzzed for, kept as a
   * reusable assertion: once a plan's OWN displacements are applied, no
   * allocation it drafted may sit on a bed-night that still has an occupant.
   * That is the defect this whole change removes, stated directly rather than
   * inferred from an expected bed list.
   */
  function expectNoAllocationOntoOccupiedBedNight(
    plan: ReturnType<typeof buildFirstFitBedAllocationPlan>,
    seeded: ReturnType<typeof occupant>[],
  ) {
    // Where each displaced row ends up: a new bed for a MOVE, nowhere for an
    // UNALLOCATE.
    const destinationByGuestNight = new Map<string, string>();
    for (const displacement of plan.displacements ?? []) {
      destinationByGuestNight.set(
        `${displacement.bookingGuestId}:${displacement.stayDate}`,
        displacement.type === "MOVE"
          ? (displacement.toBedId ?? displacement.fromBedId)
          : "",
      );
    }
    const occupiedAfterPlan = new Set<string>();
    for (const row of seeded) {
      const guestNight = `${row.bookingGuestId}:${row.stayDate}`;
      const bedId = destinationByGuestNight.has(guestNight)
        ? destinationByGuestNight.get(guestNight)
        : row.bedId;
      if (bedId) occupiedAfterPlan.add(`${bedId}:${row.stayDate}`);
    }
    for (const allocation of plan.allocations) {
      expect({
        allocation: `${allocation.bookingGuestId}@${allocation.bedId}`,
        stayDate: allocation.stayDate,
        landsOnOccupiedBedNight: occupiedAfterPlan.has(
          `${allocation.bedId}:${allocation.stayDate}`,
        ),
      }).toEqual({
        allocation: `${allocation.bookingGuestId}@${allocation.bedId}`,
        stayDate: allocation.stayDate,
        landsOnOccupiedBedNight: false,
      });
    }
  }

  // -- The occupant view ---------------------------------------------------

  it("keeps BOTH occupants of a shared double in the occupant view, whatever order they arrive in", () => {
    // Fails on pre-#2656 code: the second setOccupant overwrites the first, so
    // the recount sees one occupant where the composition index counted two and
    // assertRoomNightAgeMixConsistent throws "roomNightAgeMix out of sync".
    // Also pins the recount as PER ROW: de-duplicating it per bed-night would
    // count this double once and diverge again.
    for (const order of [
      ["booking-a", "booking-b"],
      ["booking-b", "booking-a"],
    ]) {
      const plan = buildFirstFitBedAllocationPlan({
        enabled: true,
        prioritizeCapacityHolding: true,
        rooms: [sharedRoom("room-d", 1, ["bed-d1", "bed-d2"])],
        bookings: [party("booking-h", [{ id: "h1" }])],
        occupiedBedNights: order.map((bookingId) =>
          occupant({
            bedId: "bed-d1",
            roomId: "room-d",
            bookingId,
            bookingGuestId: bookingId + "-g1",
            holdsCapacity: true,
          }),
        ),
      });
      // The double is full; the incoming guest takes the OTHER bed.
      expect(plan.allocations).toEqual([
        {
          bookingId: "booking-h",
          bookingGuestId: "h1",
          roomId: "room-d",
          bedId: "bed-d2",
          stayDate: NIGHT,
          source: "AUTO",
        },
      ]);
      expect(plan.displacements).toBeUndefined();
    }
  });

  it("counts BOTH occupants of a same-booking shared double in the composition index", () => {
    // The other shape of the same defect: one booking's two guests in one
    // double. Pre-#2656 the second overwrote the first and the recount threw.
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      prioritizeCapacityHolding: true,
      rooms: [sharedRoom("room-s", 1, ["bed-s1", "bed-s2"])],
      bookings: [party("booking-h", [{ id: "h1" }])],
      occupiedBedNights: [
        occupant({
          bedId: "bed-s1",
          roomId: "room-s",
          bookingId: "booking-p",
          bookingGuestId: "p1",
        }),
        occupant({
          bedId: "bed-s1",
          roomId: "room-s",
          bookingId: "booking-p",
          bookingGuestId: "p2",
        }),
      ],
    });
    expect(plan.allocations.map((row) => row.bedId)).toEqual(["bed-s2"]);
  });

  // -- Eviction never frees an occupied bed --------------------------------

  // Both seed orders on purpose. The old bed-night-keyed map kept whichever row
  // arrived LAST, and the database returns these two rows in no guaranteed
  // order, so each ordering breaks a different way: pinned-last hides the
  // defect, displaceable-last hands the bed away. The outcome must not depend
  // on which one the loader saw first.
  const pinnedOccupant = {
    "capacity-holding (#1387)": { holdsCapacity: true },
    "admin-approved (#776)": { approvedAt: "2026-06-20T00:00:00.000Z" },
  } as const;

  for (const [label, pin] of Object.entries(pinnedOccupant)) {
    for (const pinnedFirst of [true, false]) {
      it(`never frees a shared double whose OTHER occupant is ${label} (pinned occupant seeded ${pinnedFirst ? "first" : "last"})`, () => {
        // The production capacity hole: the held booking evicts the provisional
        // occupant, the whole bed-night is released, and the plan puts the held
        // guest into a bed the pinned occupant is still in.
        const pinned = occupant({
          bedId: "bed-d1",
          roomId: "room-d",
          bookingId: "booking-a",
          bookingGuestId: "a1",
          ...pin,
        });
        const provisional = occupant({
          bedId: "bed-d1",
          roomId: "room-d",
          bookingId: "booking-b",
          bookingGuestId: "b1",
        });
        const plan = buildFirstFitBedAllocationPlan({
          enabled: true,
          prioritizeCapacityHolding: true,
          rooms: [sharedRoom("room-d", 1, ["bed-d1"])],
          bookings: [party("booking-h", [{ id: "h1" }])],
          occupiedBedNights: pinnedFirst
            ? [pinned, provisional]
            : [provisional, pinned],
        });
        expect(plan.allocations).toEqual([]);
        expect(plan.displacements).toBeUndefined();
        expect(plan.unallocatedGuestNights).toEqual([
          {
            bookingId: "booking-h",
            bookingGuestId: "h1",
            stayDate: NIGHT,
            reason: "NO_BED_AVAILABLE",
          },
        ]);
      });
    }
  }

  it("keeps a shared double occupied when the booking evicted off it also held another bed", () => {
    // The eviction guard itself, exercised: booking-x IS legitimately evicted
    // (it frees bed-k2 on its own), and it also holds half of the shared double
    // bed-k1. Releasing the physical bed-night per ROW rather than per remaining
    // OCCUPANT would hand bed-k1 to the incoming held guest while booking-a is
    // still in it. The held guest must take bed-k2 — the bed that emptied.
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      prioritizeCapacityHolding: true,
      rooms: [sharedRoom("room-k", 1, ["bed-k1", "bed-k2"])],
      bookings: [party("booking-h", [{ id: "h1" }])],
      occupiedBedNights: [
        occupant({
          bedId: "bed-k1",
          roomId: "room-k",
          bookingId: "booking-a",
          bookingGuestId: "a1",
          holdsCapacity: true,
        }),
        occupant({
          bedId: "bed-k1",
          roomId: "room-k",
          bookingId: "booking-x",
          bookingGuestId: "x1",
        }),
        occupant({
          bedId: "bed-k2",
          roomId: "room-k",
          bookingId: "booking-x",
          bookingGuestId: "x2",
        }),
      ],
    });
    expect(plan.allocations.map((row) => row.bedId)).toEqual(["bed-k2"]);
    expect(
      (plan.displacements ?? []).map((row) => row.bookingId),
    ).toEqual(["booking-x", "booking-x"]);
  });

  it("DOES free a bed-night whose sole occupant is evicted - the fix must not over-block", () => {
    // The paired control for the two tests above. Dropping the slot bookkeeping
    // on eviction would make a bed-night that genuinely emptied look occupied
    // forever, silently turning off #1387/#1677 displacement altogether.
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      prioritizeCapacityHolding: true,
      rooms: [sharedRoom("room-d", 1, ["bed-d1"])],
      bookings: [party("booking-h", [{ id: "h1" }])],
      occupiedBedNights: [
        occupant({
          bedId: "bed-d1",
          roomId: "room-d",
          bookingId: "booking-b",
          bookingGuestId: "b1",
        }),
      ],
    });
    expect(plan.allocations).toEqual([
      {
        bookingId: "booking-h",
        bookingGuestId: "h1",
        roomId: "room-d",
        bedId: "bed-d1",
        stayDate: NIGHT,
        source: "AUTO",
      },
    ]);
    expect(plan.displacements).toEqual([
      {
        type: "UNALLOCATE",
        bookingId: "booking-b",
        bookingGuestId: "b1",
        stayDate: NIGHT,
        fromBedId: "bed-d1",
        fromRoomId: "room-d",
        displacedByBookingId: "booking-h",
      },
    ]);
  });

  // -- Displacement counts physical beds, not rows or bookings -------------

  it("frees a shared double only when BOTH of its occupants are evicted, and counts it as ONE bed", () => {
    // Owner directive 4. Both occupants are wholly displaceable, so the room IS
    // feasible - but only once the eviction set removes both. A candidate scan
    // that reads a single occupant per bed-night finds one of them and gives up.
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      prioritizeCapacityHolding: true,
      rooms: [sharedRoom("room-e", 1, ["bed-e1", "bed-e2"])],
      bookings: [party("booking-h", [{ id: "h1" }, { id: "h2" }])],
      occupiedBedNights: [
        occupant({
          bedId: "bed-e1",
          roomId: "room-e",
          bookingId: "booking-p",
          bookingGuestId: "p1",
          bookingCreatedAt: "2026-06-02T00:00:00.000Z",
        }),
        occupant({
          bedId: "bed-e1",
          roomId: "room-e",
          bookingId: "booking-q",
          bookingGuestId: "q1",
          bookingCreatedAt: "2026-06-03T00:00:00.000Z",
        }),
      ],
    });
    expect(plan.allocations.map((row) => row.bedId).sort()).toEqual([
      "bed-e1",
      "bed-e2",
    ]);
    expect(plan.unallocatedGuestNights).toEqual([]);
    expect(
      (plan.displacements ?? [])
        .map((row) => row.type + ":" + row.bookingGuestId)
        .sort(),
    ).toEqual(["UNALLOCATE:p1", "UNALLOCATE:q1"]);
  });

  it("credits a room NOTHING for evicting one occupant of a still-shared double", () => {
    // Owner directive 2. Evicting booking-p frees no bed at all: its only row
    // in the room shares bed-g1 with a capacity-holding occupant. Crediting it
    // would declare the room feasible with displacement, then seat fewer guests
    // than promised - and displace (and audit) booking-p for nothing.
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      prioritizeCapacityHolding: true,
      rooms: [sharedRoom("room-g", 1, ["bed-g1", "bed-g2", "bed-g3"])],
      bookings: [
        party("booking-h", [{ id: "h1" }, { id: "h2" }, { id: "h3" }]),
      ],
      occupiedBedNights: [
        occupant({
          bedId: "bed-g1",
          roomId: "room-g",
          bookingId: "booking-a",
          bookingGuestId: "a1",
          holdsCapacity: true,
        }),
        occupant({
          bedId: "bed-g1",
          roomId: "room-g",
          bookingId: "booking-p",
          bookingGuestId: "p1",
          bookingCreatedAt: "2026-06-02T00:00:00.000Z",
        }),
        occupant({
          bedId: "bed-g2",
          roomId: "room-g",
          bookingId: "booking-r",
          bookingGuestId: "r1",
          bookingCreatedAt: "2026-06-05T00:00:00.000Z",
        }),
        occupant({
          bedId: "bed-g3",
          roomId: "room-g",
          bookingId: "booking-r",
          bookingGuestId: "r2",
          bookingCreatedAt: "2026-06-05T00:00:00.000Z",
        }),
      ],
    });
    // booking-p is never touched: displacing it frees nothing.
    expect((plan.displacements ?? []).map((row) => row.bookingId)).not.toContain(
      "booking-p",
    );
    // Only the two beds booking-r actually vacates are claimable; the third
    // held guest-night is reported honestly instead of silently dropped.
    expect(plan.allocations.map((row) => row.bedId).sort()).toEqual([
      "bed-g2",
      "bed-g3",
    ]);
    expect(plan.unallocatedGuestNights).toEqual([
      {
        bookingId: "booking-h",
        bookingGuestId: "h3",
        stayDate: NIGHT,
        reason: "NO_BED_AVAILABLE",
      },
    ]);
  });

  it("counts a same-booking shared double as ONE freed bed, not two", () => {
    // The credit is per physical bed-night, so a booking whose two guests share
    // one double frees one bed by leaving, not two. Counting rows would declare
    // room-s feasible for three and then seat two.
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      prioritizeCapacityHolding: true,
      rooms: [sharedRoom("room-s", 1, ["bed-s1", "bed-s2", "bed-s3"])],
      bookings: [
        party("booking-h", [{ id: "h1" }, { id: "h2" }, { id: "h3" }]),
      ],
      occupiedBedNights: [
        occupant({
          bedId: "bed-s1",
          roomId: "room-s",
          bookingId: "booking-p",
          bookingGuestId: "p1",
        }),
        occupant({
          bedId: "bed-s1",
          roomId: "room-s",
          bookingId: "booking-p",
          bookingGuestId: "p2",
        }),
        occupant({
          bedId: "bed-s2",
          roomId: "room-s",
          bookingId: "booking-p",
          bookingGuestId: "p3",
        }),
        occupant({
          bedId: "bed-s3",
          roomId: "room-s",
          bookingId: "booking-a",
          bookingGuestId: "a1",
          holdsCapacity: true,
        }),
      ],
    });
    // Evicting booking-p yields bed-s1 + bed-s2 = two beds for three guests, so
    // the third is reported rather than quietly lost.
    expect(plan.allocations.map((row) => row.bedId).sort()).toEqual([
      "bed-s1",
      "bed-s2",
    ]);
    expect(plan.unallocatedGuestNights.map((row) => row.bookingGuestId)).toEqual(
      ["h3"],
    );
  });

  // -- #1768 composition, pinned unchanged ---------------------------------

  it("blocks another booking's minor from a room-night the same way whether the double is shared or not (#1768)", () => {
    // The established finding: roomNightAgeMix is fed by the lossless per-guest
    // index, so the guard was already correct on a shared double. A shared
    // double contributes EACH occupant to the room-night composition under that
    // occupant's OWN booking key - sharing a bed grants no composition
    // exemption - and fixing the occupant view must not alter this.
    const build = (occupiedBedNights: ReturnType<typeof occupant>[]) =>
      buildFirstFitBedAllocationPlan({
        enabled: true,
        prioritizeCapacityHolding: true,
        rooms: [sharedRoom("room-m", 1, ["bed-m1", "bed-m3"])],
        bookings: [
          party("booking-c", [{ id: "c1" }, { id: "c2", ageTier: "CHILD" }]),
        ],
        occupiedBedNights,
      });

    const strangerAdult = occupant({
      bedId: "bed-m1",
      roomId: "room-m",
      bookingId: "booking-a",
      bookingGuestId: "a1",
      holdsCapacity: true,
    });
    const partnerAdult = occupant({
      bedId: "bed-m1",
      roomId: "room-m",
      bookingId: "booking-b",
      bookingGuestId: "b1",
      holdsCapacity: true,
    });

    const oneAdult = build([strangerAdult]);
    const sharedDouble = build([strangerAdult, partnerAdult]);

    // Identical outcome in both worlds: booking-c's own adult takes the free
    // bed, and its minor is refused the room-night an unrelated booking's adult
    // is in - the #1768 invariant, unchanged by the shared double.
    for (const plan of [oneAdult, sharedDouble]) {
      expect(plan.allocations).toEqual([
        {
          bookingId: "booking-c",
          bookingGuestId: "c1",
          roomId: "room-m",
          bedId: "bed-m3",
          stayDate: NIGHT,
          source: "AUTO",
        },
      ]);
      expect(plan.displacements).toBeUndefined();
      expect(plan.unallocatedGuestNights).toEqual([
        {
          bookingId: "booking-c",
          bookingGuestId: "c2",
          stayDate: NIGHT,
          reason: "NO_BED_AVAILABLE",
        },
      ]);
    }
  });

  // -- Production diagnostics ----------------------------------------------

  it("never reports an invariant violation for a healthy plan", () => {
    const onInvariantViolation = vi.fn();
    buildFirstFitBedAllocationPlan({
      enabled: true,
      prioritizeCapacityHolding: true,
      onInvariantViolation,
      rooms: [sharedRoom("room-d", 1, ["bed-d1", "bed-d2"])],
      bookings: [party("booking-h", [{ id: "h1" }])],
      occupiedBedNights: [
        occupant({
          bedId: "bed-d1",
          roomId: "room-d",
          bookingId: "booking-a",
          bookingGuestId: "a1",
          holdsCapacity: true,
        }),
        occupant({
          bedId: "bed-d1",
          roomId: "room-d",
          bookingId: "booking-b",
          bookingGuestId: "b1",
          holdsCapacity: true,
        }),
      ],
    });
    expect(onInvariantViolation).not.toHaveBeenCalled();
  });

  it("reports a held guest-night the room could not seat, rather than losing it (#2669 F2)", () => {
    // The per-bed-night dedupe in the displacement credit is load-bearing, and
    // this is the shape that proves it — a shared double across TWO bookings,
    // not the same-booking double its docstring used to cite.
    //
    // Without the dedupe, `remainingAfter` credits bed-1-1 twice, so room-1
    // reads as feasible for two guests when evicting both its occupants frees
    // exactly one bed. `placePartyInRoom` then seats one,
    // `tryWholeStayWithDisplacement` returns true regardless, phase 2
    // `continue`s, and the third guest-night — already stripped from
    // `unallocatedGuestNights` by the partial-free-space adoption — is neither
    // allocated nor reported. A paid member's night simply disappears.
    const seeded = [
      occupant({
        bedId: "bed-1-1",
        roomId: "room-1",
        bookingId: "occ-c",
        bookingGuestId: "g4",
      }),
      occupant({
        bedId: "bed-1-1",
        roomId: "room-1",
        bookingId: "occ-b",
        bookingGuestId: "g5",
      }),
    ];
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      prioritizeCapacityHolding: true,
      rooms: [
        sharedRoom("room-0", 1, ["bed-0-1"]),
        sharedRoom("room-1", 2, ["bed-1-1"]),
      ],
      bookings: [
        party("booking-h", [{ id: "h0" }, { id: "h1" }, { id: "h2" }]),
      ],
      occupiedBedNights: seeded,
    });

    expect(
      plan.allocations.map((row) => `${row.bookingGuestId}@${row.bedId}`),
    ).toEqual(["h0@bed-0-1"]);
    // Every demanded guest-night is accounted for: one placed, two reported.
    expect(
      plan.unallocatedGuestNights
        .map((row) => `${row.bookingGuestId}:${row.reason}`)
        .sort(),
    ).toEqual(["h1:NO_BED_AVAILABLE", "h2:NO_BED_AVAILABLE"]);
    expect(plan.displacements).toBeUndefined();
    expectNoAllocationOntoOccupiedBedNight(plan, seeded);
  });

  it("does not displace a booking whose eviction frees nothing (#2669 F3)", () => {
    // The prune pass, which had no coverage. `helps` is deliberately loose —
    // one occupant of a shared double must be able to enter the eviction set
    // BEFORE the occupant that makes it pay off — so without the prune, occ-d
    // stays in the set it never earned: unallocated, and audited as displaced
    // "so a capacity-holding booking could claim it", having freed no bed.
    const seeded = [
      occupant({
        bedId: "bed-0-0",
        roomId: "room-0",
        bookingId: "occ-b",
        bookingGuestId: "g1",
      }),
      occupant({
        bedId: "bed-0-1",
        roomId: "room-0",
        bookingId: "occ-c",
        bookingGuestId: "g5",
      }),
      occupant({
        bedId: "bed-0-1",
        roomId: "room-0",
        bookingId: "occ-d",
        bookingGuestId: "g6",
      }),
      occupant({
        bedId: "bed-0-2",
        roomId: "room-0",
        bookingId: "occ-c",
        bookingGuestId: "g9",
      }),
    ];
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      prioritizeCapacityHolding: true,
      rooms: [sharedRoom("room-0", 1, ["bed-0-0", "bed-0-1", "bed-0-2"])],
      bookings: [
        party("booking-h", [{ id: "h0" }], { stayEnd: AFTER_NEXT }),
      ],
      occupiedBedNights: seeded,
    });

    expect(
      plan.allocations.map(
        (row) => `${row.bookingGuestId}@${row.bedId}:${row.stayDate}`,
      ),
    ).toEqual([`h0@bed-0-2:${NIGHT}`, `h0@bed-0-2:${NEXT}`]);
    // occ-d shares bed-0-1 with occ-c; displacing it on its own frees nothing,
    // so it is never displaced.
    expect(
      [...new Set((plan.displacements ?? []).map((row) => row.bookingId))],
    ).toEqual(["occ-c"]);
    expectNoAllocationOntoOccupiedBedNight(plan, seeded);
  });

  it("does not leak a discarded planning trial's evictions into the plan that wins (#2669 F4)", () => {
    // The deep clone of `occupantSlotsByBedNight`, pinned behaviourally.
    //
    // Every candidate room's displacement trial is cloned from the same parent
    // state. With a shallow `new Map(...)` the inner Sets are shared, so a
    // trial the planner DISCARDS still deletes occupant slots from the state
    // the winning trial reads — and a bed-night whose slots were emptied by a
    // trial that never happened reads as free. Here that puts a held guest on
    // bed-1-2 on the second night while occ-c's g13 is still in it: the exact
    // capacity hole this change closes, reintroduced through the clone.
    const seeded = [
      occupant({
        bedId: "bed-0-0",
        roomId: "room-0",
        bookingId: "occ-d",
        bookingGuestId: "g1",
      }),
      occupant({
        bedId: "bed-0-0",
        roomId: "room-0",
        bookingId: "occ-c",
        bookingGuestId: "g3",
        stayDate: NEXT,
      }),
      occupant({
        bedId: "bed-0-1",
        roomId: "room-0",
        bookingId: "occ-a",
        bookingGuestId: "g5",
        stayDate: NEXT,
      }),
      occupant({
        bedId: "bed-1-0",
        roomId: "room-1",
        bookingId: "occ-d",
        bookingGuestId: "g8",
      }),
      occupant({
        bedId: "bed-1-1",
        roomId: "room-1",
        bookingId: "occ-a",
        bookingGuestId: "g11",
        stayDate: NEXT,
      }),
      // The shared double across two bookings, on the second night.
      occupant({
        bedId: "bed-1-2",
        roomId: "room-1",
        bookingId: "occ-a",
        bookingGuestId: "g12",
        stayDate: NEXT,
      }),
      occupant({
        bedId: "bed-1-2",
        roomId: "room-1",
        bookingId: "occ-c",
        bookingGuestId: "g13",
        stayDate: NEXT,
      }),
    ];
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      prioritizeCapacityHolding: true,
      rooms: [
        sharedRoom("room-0", 1, ["bed-0-0", "bed-0-1", "bed-0-2"]),
        sharedRoom("room-1", 2, ["bed-1-0", "bed-1-1", "bed-1-2"]),
      ],
      bookings: [
        party("booking-h", [{ id: "h0" }, { id: "h1" }], {
          stayEnd: AFTER_NEXT,
        }),
      ],
      occupiedBedNights: seeded,
    });

    // The invariant first — this is what the leak breaks, and it holds however
    // the scorer breaks ties.
    expectNoAllocationOntoOccupiedBedNight(plan, seeded);
    expect(
      plan.allocations.map(
        (row) => `${row.bookingGuestId}@${row.bedId}:${row.stayDate}`,
      ),
    ).toEqual([
      `h0@bed-0-2:${NIGHT}`,
      `h1@bed-0-1:${NIGHT}`,
      `h0@bed-0-2:${NEXT}`,
      `h1@bed-0-0:${NEXT}`,
    ]);
    expect(
      [...new Set((plan.displacements ?? []).map((row) => row.bookingId))],
    ).toEqual(["occ-c"]);
  });
});

// ---------------------------------------------------------------------------
// pseudo-guest envelope (#2628)
// ---------------------------------------------------------------------------

describe("pseudo-guest envelope (#2628)", () => {
  // THIS IS A MUTATION PROBE, NOT DECORATION.
  //
  // Both real callers feed this planner ONE PSEUDO-GUEST PER NIGHT: one entry
  // per still-unallocated (guest, night) pair, carrying `stayStart = night` and
  // `stayEnd = night + 1` (`candidateGuestBookings` in `bed-allocation-board-records.ts`
  // and the `plannerBookings` map in `bed-allocation-lifecycle.ts`). #2628 was
  // about six places expanding a stay into nights and disagreeing, and the
  // obvious-looking repair — "make the envelope branch inclusive so it stops
  // dropping the last night" — is catastrophic HERE and nowhere else: every
  // pseudo-guest grows a phantom second night, so the planner claims the
  // morning-after bed while its real occupant is still in it.
  //
  // `expandStayEnvelopeToNightKeys` (booking-guest-stay-ranges.ts) is the one
  // definition of that expansion. Change `key < endKey` to `key <= endKey` there
  // and every test below fails.
  const NIGHT_1 = "2026-07-01";
  const NIGHT_2 = "2026-07-02";

  const oneBedRoom: BedAllocationRoom[] = [
    {
      id: "room-a",
      name: "Room A",
      sortOrder: 1,
      beds: [{ id: "bed-a1", roomId: "room-a", name: "A1", sortOrder: 1 }],
    },
  ];

  /**
   * Exactly the shape `candidateGuestBookings` emits for one unallocated
   * guest-night. `withNights: false` drops the explicit night list so the
   * envelope branch — the hazard — is the code under test.
   */
  function pseudoGuestBooking(
    bookingId: string,
    createdAt: string,
    guestId: string,
    night: string,
    withNights: boolean,
  ): BedAllocationBooking {
    const stayStart = parseDateOnly(night);
    const stayEnd = parseDateOnly(night);
    stayEnd.setUTCDate(stayEnd.getUTCDate() + 1);
    return {
      id: bookingId,
      createdAt: new Date(createdAt),
      requestedRoomId: null,
      guests: [
        {
          id: guestId,
          bookingId,
          ageTier: "ADULT",
          stayStart,
          stayEnd,
          ...(withNights ? { nights: [night] } : {}),
        },
      ],
    };
  }

  for (const withNights of [false, true]) {
    const label = withNights
      ? "with the explicit night list the real feed carries"
      : "on the bare stayStart/stayEnd envelope branch";

    it(`gives a pseudo-guest exactly its own night, ${label}`, () => {
      const plan = buildFirstFitBedAllocationPlan({
        enabled: true,
        rooms: oneBedRoom,
        bookings: [
          pseudoGuestBooking("booking-1", "2026-06-01", "guest-1", NIGHT_1, withNights),
        ],
      });

      expect(plan.unallocatedGuestNights).toEqual([]);
      expect(
        plan.allocations.map((row) => `${row.bookingGuestId}@${row.stayDate}`),
      ).toEqual([`guest-1@${NIGHT_1}`]);
      // Said again as the thing that actually matters: no row on the morning
      // after. `stayEnd` is a departure morning, never an occupied night.
      expect(plan.allocations.some((row) => row.stayDate === NIGHT_2)).toBe(false);
    });

    it(`does not claim the morning-after bed out from under its next occupant, ${label}`, () => {
      // One bed, back-to-back turnover: guest-1 sleeps the 1st, guest-2 the 2nd.
      // INV-DATE-003 says this needs no special case, precisely because the
      // check-out date is a departure morning rather than an occupied night.
      // With an inclusive envelope guest-1 takes bed-a1 on BOTH nights and
      // guest-2 — a different booking, a real person with a real bed-night —
      // comes back unallocated. That is the double booking.
      const plan = buildFirstFitBedAllocationPlan({
        enabled: true,
        rooms: oneBedRoom,
        bookings: [
          pseudoGuestBooking("booking-1", "2026-06-01", "guest-1", NIGHT_1, withNights),
          pseudoGuestBooking("booking-2", "2026-06-02", "guest-2", NIGHT_2, withNights),
        ],
      });

      expect(plan.unallocatedGuestNights).toEqual([]);
      expect(
        plan.allocations.map(
          (row) => `${row.bookingGuestId}@${row.bedId}:${row.stayDate}`,
        ),
      ).toEqual([`guest-1@bed-a1:${NIGHT_1}`, `guest-2@bed-a1:${NIGHT_2}`]);
    });
  }

  it("keeps an explicitly EMPTY night list meaning 'no demand', not 'use the envelope'", () => {
    // The other half of `guestStayNights`'s contract. Both callers build their
    // entries from BookingGuestNight rows, so a guest with none must contribute
    // nothing; falling back to the envelope would have the planner place a
    // guest that `pruneAllocationsForBooking` sweeps straight back off.
    const plan = buildFirstFitBedAllocationPlan({
      enabled: true,
      rooms: oneBedRoom,
      bookings: [
        {
          id: "booking-1",
          createdAt: new Date("2026-06-01"),
          requestedRoomId: null,
          guests: [
            {
              id: "guest-1",
              bookingId: "booking-1",
              ageTier: "ADULT",
              stayStart: parseDateOnly(NIGHT_1),
              stayEnd: parseDateOnly("2026-07-05"),
              nights: [],
            },
          ],
        },
      ],
    });

    expect(plan.allocations).toEqual([]);
    expect(plan.unallocatedGuestNights).toEqual([]);
  });

  it("SOURCE CONTRACT: the planner expands an envelope only through the canonical helper", () => {
    // If a local `eachDateOnlyInRange(guest.stayStart, guest.stayEnd)` ever
    // comes back into this module, the hazard comment above stops guarding
    // anything, because the code it describes is no longer the code that runs.
    const source = readRepoFile("src/lib/bed-allocation.ts");
    expect(source).toContain("expandStayEnvelopeToNightKeys(guest.stayStart, guest.stayEnd)");
    expect(source).not.toContain("eachDateOnlyInRange(guest.stayStart, guest.stayEnd)");

    // And the definition itself is half-open. Spelled out here so the probe
    // fails on the EDIT as well as on the behaviour.
    const helper = readRepoFile("src/lib/booking-guest-stay-ranges.ts").slice(
      readRepoFile("src/lib/booking-guest-stay-ranges.ts").indexOf(
        "export function expandStayEnvelopeToNightKeys(",
      ),
    );
    expect(helper.slice(0, 400)).toContain("key < endKey;");
  });
});
