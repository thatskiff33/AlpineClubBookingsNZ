/**
 * Which planned moves and placements survive a row being dropped between the plan
 * and the write (`INV-CAP-009`, ALP-1354). What the lifecycle then writes is
 * proved on PostgreSQL in `bed-allocation-linked-halves.realdb.test.ts`.
 */
import { describe, expect, it } from "vitest";

import type { BedAllocationDisplacement } from "@/lib/bed-allocation";
import type { BedAllocationAgeTier } from "@/lib/bed-allocation-age-mix";
import { settlePlannedMoves, type PlannedMoveOccupant } from "@/lib/bed-allocation-planned-moves";
import { parseDateOnly } from "@/lib/date-only";

const NIGHT = "2026-07-10";
const NEXT = "2026-07-11";

/** A bed id is its room's letter and a number; a booking has one guest, named after it. */
const row = (guest: string, bedId: string, night = NIGHT) => ({
  bookingId: `${guest}-booking`, bookingGuestId: guest, roomId: bedId[0]!, bedId, stayDate: parseDateOnly(night),
});
const sleeping = (guest: string, ageTier: BedAllocationAgeTier, bedId: string, night = NIGHT): PlannedMoveOccupant =>
  ({ ...row(guest, bedId, night), isSecondOccupant: false, bookingGuest: { ageTier } });
const moving = (guest: string, fromBedId: string, toBedId?: string, stayDate = NIGHT): BedAllocationDisplacement => ({
  type: toBedId ? "MOVE" : "UNALLOCATE", bookingId: `${guest}-booking`, bookingGuestId: guest, stayDate, fromBedId, fromRoomId: fromBedId[0]!,
  ...(toBedId ? { toBedId, toRoomId: toBedId[0]! } : {}), displacedByBookingId: "newcomers",
});

/** Newcomers are adults unless `children` names them. */
function settle(input: {
  rows: ReturnType<typeof row>[];
  moves: BedAllocationDisplacement[];
  occupants: PlannedMoveOccupant[];
  children?: string[];
  parties?: Record<string, string>;
}) {
  const settled = settlePlannedMoves({
    rows: input.rows,
    displacements: input.moves,
    occupants: input.occupants,
    ageTierByGuestId: new Map(input.rows.map(({ bookingGuestId: id }) => [id, input.children?.includes(id) ? "CHILD" : "ADULT"])),
    partyIdByBookingId: new Map(Object.entries(input.parties ?? {})),
  });
  return {
    placed: settled.rows.map((placed) => `${placed.bookingGuestId} in ${placed.bedId}`),
    moved: settled.displacements.map((move) => `${move.bookingGuestId} ${move.stayDate}`),
  };
}

describe("settling planned moves against the rows still being written", () => {
  it.each([
    ["a child cleared for an adult", { rows: [row("man", "a0")], moves: [moving("kid", "a2", "b0")], occupants: [sleeping("kid", "CHILD", "a2")] }, "man in a0", "kid"],
    ["an adult cleared for a child", { rows: [row("girl", "a0")], children: ["girl"], moves: [moving("woman", "a2", "b0")], occupants: [sleeping("woman", "ADULT", "a2")] }, "girl in a0", "woman"],
  ])("keeps the move of %s who takes another bed in the room", (_name, input, placed, moved) => {
    expect(settle(input)).toEqual({ placed: [placed], moved: [`${moved} ${NIGHT}`] });
  });

  it("keeps an adult's move when only their bed is needed by another adult", () => {
    expect(settle({
      rows: [row("man", "a1")],
      moves: [moving("woman", "a1", "b0")],
      occupants: [sleeping("woman", "ADULT", "a1")],
    })).toEqual({ placed: ["man in a1"], moved: [`woman ${NIGHT}`] });
  });

  it("drops only the move whose own reason went, of two bookings moved out of one room", () => {
    // `woman`'s bed was wanted by a second newcomer whose row a re-check dropped.
    expect(settle({
      rows: [row("man", "a0")],
      moves: [moving("woman", "a1", "b0"), moving("kid", "a2", "c0")],
      occupants: [sleeping("woman", "ADULT", "a1"), sleeping("kid", "CHILD", "a2")],
    })).toEqual({ placed: ["man in a0"], moved: [`kid ${NIGHT}`] });
  });

  it("does not count the same room on another night as a reason", () => {
    expect(settle({
      rows: [row("man", "a0", NEXT)],
      moves: [moving("kid", "a2", "b0")],
      occupants: [sleeping("kid", "CHILD", "a2")],
    })).toEqual({ placed: [`man in a0`], moved: [] });
  });

  it("keeps a displaced stay whole when only one of its nights is still needed", () => {
    expect(settle({
      rows: [row("man", "a0")],
      moves: [moving("kid", "a2", "b0"), moving("kid", "a2", "b0", NEXT)],
      occupants: [sleeping("kid", "CHILD", "a2"), sleeping("kid", "CHILD", "a2", NEXT)],
    }).moved).toEqual([`kid ${NIGHT}`, `kid ${NEXT}`]);
  });

  it("places nobody whose child could not move, because the adult in the next room is staying after all", () => {
    // The plan emptied room b first; the row that needed `woman` gone was dropped.
    expect(settle({
      rows: [row("man", "a0")],
      moves: [moving("woman", "b1"), moving("kid", "a2", "b0")],
      occupants: [sleeping("woman", "ADULT", "b1"), sleeping("kid", "CHILD", "a2")],
    })).toEqual({ placed: [], moved: [] });
  });

  it("places nobody in a room with another party's child the plan did not know was there", () => {
    expect(settle({
      rows: [row("man", "a0"), row("man", "c0", NEXT)],
      moves: [moving("woman", "a1", "b0")],
      occupants: [sleeping("woman", "ADULT", "a1"), sleeping("kid", "CHILD", "a2")],
    })).toEqual({ placed: ["man in c0"], moved: [] });
  });

  it("moves nobody for a bed they have already left", () => {
    expect(settle({
      rows: [row("man", "a1")],
      moves: [moving("woman", "a1", "b0"), moving("woman", "a1", "b0", NEXT)],
      occupants: [sleeping("woman", "ADULT", "c0"), sleeping("woman", "ADULT", "a1", NEXT)],
    })).toEqual({ placed: ["man in a1"], moved: [] });
  });

  it("never moves a child out for an adult of their own party", () => {
    expect(settle({
      rows: [row("mum", "a0")],
      moves: [moving("kid", "a2", "b0")],
      occupants: [sleeping("kid", "CHILD", "a2")],
      parties: { "kid-booking": "mum-booking" },
    })).toEqual({ placed: ["mum in a0"], moved: [] });
  });
});
