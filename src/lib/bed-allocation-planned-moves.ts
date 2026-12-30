import type { BedAllocationDb } from "@/lib/bed-allocation-admin-contract";
import type { BedAllocationDisplacement } from "@/lib/bed-allocation";
import {
  isAdultAgeTier,
  type BedAllocationAgeTier,
} from "@/lib/bed-allocation-age-mix";
import { formatDateOnly, parseDateOnly } from "@/lib/date-only";

/**
 * Which rows and which planned moves survive to the write (`INV-CAP-009`,
 * ALP-1354).
 *
 * The planner moves a provisional booking out of a room for one of two reasons:
 * a newcomer takes one of its beds, or the room must be cleared because an adult
 * and another party's child may not share it. The write-time re-checks can then
 * drop newcomer rows one at a time, so a move may have lost its reason, and a
 * newcomer may have lost the move that made the room theirs. This settles the two
 * lists against each other and against the rows the database holds.
 */

interface PlacementRow {
  bookingId: string;
  bookingGuestId: string;
  roomId: string;
  bedId: string;
  stayDate: Date;
}

/** One row the database holds in a room-night the plan touches. */
export interface PlannedMoveOccupant extends PlacementRow {
  isSecondOccupant: boolean;
  bookingGuest: { ageTier: BedAllocationAgeTier };
}

/** Every row in the room-nights this plan writes to, moves from or moves into. */
export async function loadPlannedMoveOccupants(
  db: BedAllocationDb,
  rows: readonly PlacementRow[],
  displacements: readonly BedAllocationDisplacement[],
): Promise<PlannedMoveOccupant[]> {
  const roomNights = new Map<string, { roomId: string; stayDate: Date }>();
  const add = (roomId: string, stayDate: Date) =>
    roomNights.set(`${roomId}:${formatDateOnly(stayDate)}`, { roomId, stayDate });
  for (const row of rows) add(row.roomId, row.stayDate);
  for (const move of displacements) {
    const stayDate = parseDateOnly(move.stayDate);
    add(move.fromRoomId, stayDate);
    if (move.toRoomId) add(move.toRoomId, stayDate);
  }
  return db.bedAllocation.findMany({
    where: { OR: [...roomNights.values()] },
    select: {
      bookingId: true,
      bookingGuestId: true,
      roomId: true,
      bedId: true,
      stayDate: true,
      isSecondOccupant: true,
      bookingGuest: { select: { ageTier: true } },
    },
  });
}

/**
 * Drops moves nobody needs any more, and newcomers whose room was not cleared.
 *
 * A move is judged by its reason, read from the rows still being written, never by
 * the room alone: of two bookings moved out of one room, only the one the lost
 * newcomer needed gone stays put. The unit is the whole displaced booking, because
 * #1677 never splits a stay. A booking that stays put can in turn spoil a move into
 * its room; that move is not made, and neither is the placement that needed it. So
 * the two lists are settled until nothing more drops.
 */
export function settlePlannedMoves<TRow extends PlacementRow>({
  rows,
  displacements,
  occupants,
  ageTierByGuestId,
  partyIdOf,
}: {
  rows: readonly TRow[];
  displacements: readonly BedAllocationDisplacement[];
  occupants: readonly PlannedMoveOccupant[];
  ageTierByGuestId: ReadonlyMap<string, BedAllocationAgeTier>;
  partyIdOf: (bookingId: string) => string;
}): { rows: TRow[]; displacements: BedAllocationDisplacement[] } {
  interface Sleeper {
    bookingId: string;
    bookingGuestId: string;
    roomId: string;
    night: string;
    isAdult: boolean;
  }
  /** An adult and another party's child, in one room on one night. */
  const mayNotShare = (a: Sleeper, b: Sleeper) =>
    a.roomId === b.roomId &&
    a.night === b.night &&
    a.isAdult !== b.isAdult &&
    partyIdOf(a.bookingId) !== partyIdOf(b.bookingId);

  const newcomers = rows.map((row) => ({
    row,
    bookingId: row.bookingId,
    bookingGuestId: row.bookingGuestId,
    roomId: row.roomId,
    bedId: row.bedId,
    night: formatDateOnly(row.stayDate),
    isAdult: isAdultAgeTier(ageTierByGuestId.get(row.bookingGuestId)),
  }));
  const sleepers = new Map<string, Sleeper>(
    occupants.map((row) => {
      const night = formatDateOnly(row.stayDate);
      const isAdult = isAdultAgeTier(row.bookingGuest.ageTier);
      return [`${row.bookingGuestId}:${night}`, { ...row, night, isAdult }];
    }),
  );
  const moves = displacements.map((move) => {
    const key = `${move.bookingGuestId}:${move.stayDate}`;
    return { move, key, from: sleepers.get(key) };
  });
  const needs = (
    newcomer: (typeof newcomers)[number],
    { move, from }: (typeof moves)[number],
  ) =>
    (newcomer.bedId === move.fromBedId && newcomer.night === move.stayDate) ||
    (from !== undefined && mayNotShare(newcomer, from));

  let writable = newcomers;
  for (;;) {
    const neededBookingIds = new Set(
      moves
        .filter((move) => writable.some((newcomer) => needs(newcomer, move)))
        .map(({ move }) => move.bookingId),
    );
    const applicable = moves.filter(({ move }) =>
      neededBookingIds.has(move.bookingId),
    );
    const leaving = new Set(applicable.map(({ key }) => key));
    const staying = [...sleepers].flatMap(([key, row]) =>
      leaving.has(key) ? [] : [row],
    );
    const arriving = applicable.flatMap(({ move, from }) =>
      move.type === "MOVE" && move.toRoomId && from
        ? [{ ...from, roomId: move.toRoomId }]
        : [],
    );

    const spoiledBookingIds = new Set(
      arriving
        .filter((mover) => staying.some((row) => mayNotShare(mover, row)))
        .map((mover) => mover.bookingId),
    );
    const spoiledMoves = applicable.filter(({ move }) =>
      spoiledBookingIds.has(move.bookingId),
    );
    const settled = writable.filter(
      (newcomer) =>
        ![...staying, ...arriving].some((row) => mayNotShare(newcomer, row)) &&
        !spoiledMoves.some((move) => needs(newcomer, move)),
    );
    if (settled.length === writable.length) {
      return {
        rows: writable.map(({ row }) => row),
        displacements: applicable.map(({ move }) => move),
      };
    }
    writable = settled;
  }
}
