import type { BedAllocationDb } from "@/lib/bed-allocation-admin-contract";
import type { BedAllocationDisplacement } from "@/lib/bed-allocation";
import {
  isAdultAgeTier,
  roomNightBlocksAdults,
  roomNightBlocksMinors,
  roomNightMixKey,
  trackRoomNightOccupant,
  type BedAllocationAgeTier,
  type RoomNightAgeMixState,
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
    roomNights.set(roomNightMixKey(roomId, formatDateOnly(stayDate)), { roomId, stayDate });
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
  partyIdByBookingId,
}: {
  rows: readonly TRow[];
  displacements: readonly BedAllocationDisplacement[];
  occupants: readonly PlannedMoveOccupant[];
  ageTierByGuestId: ReadonlyMap<string, BedAllocationAgeTier>;
  partyIdByBookingId: Map<string, string>;
}): { rows: TRow[]; displacements: BedAllocationDisplacement[] } {
  interface Sleeper {
    bookingId: string;
    roomId: string;
    bedId: string;
    night: string;
    ageTier: BedAllocationAgeTier | undefined;
  }
  // The planner's own rule, asked of the rows about to be true.
  const mixOf = (sleepers: readonly Sleeper[]): RoomNightAgeMixState => {
    const mix = { roomNightAgeMix: new Map(), partyIdByBookingId };
    for (const { roomId, night, bookingId, ageTier } of sleepers) {
      trackRoomNightOccupant(mix, roomId, night, bookingId, ageTier, 1);
    }
    return mix;
  };
  const isBlocked = (mix: RoomNightAgeMixState, sleeper: Sleeper) =>
    (isAdultAgeTier(sleeper.ageTier) ? roomNightBlocksAdults : roomNightBlocksMinors)(
      mix, sleeper.roomId, sleeper.night, sleeper.bookingId,
    );

  const newcomers = rows.map((row) => ({
    row,
    bookingId: row.bookingId,
    roomId: row.roomId,
    bedId: row.bedId,
    night: formatDateOnly(row.stayDate),
    ageTier: ageTierByGuestId.get(row.bookingGuestId),
  }));
  const sleepers = new Map<string, Sleeper>(
    occupants.map((row) => {
      const night = formatDateOnly(row.stayDate);
      const { ageTier } = row.bookingGuest;
      return [`${row.bookingGuestId}:${night}`, { ...row, night, ageTier }];
    }),
  );
  const moves = displacements.map((move) => {
    const key = `${move.bookingGuestId}:${move.stayDate}`;
    const from = sleepers.get(key);
    return { move, key, from, mixThere: mixOf(from ? [from] : []) };
  });
  const needs = (
    newcomer: (typeof newcomers)[number],
    { from, mixThere }: (typeof moves)[number],
  ) =>
    (newcomer.bedId === from?.bedId && newcomer.night === from.night) ||
    isBlocked(mixThere, newcomer);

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

    const mixStaying = mixOf(staying);
    const mixAfter = mixOf([...staying, ...arriving]);
    const spoiledBookingIds = new Set(
      arriving
        .filter((mover) => isBlocked(mixStaying, mover))
        .map((mover) => mover.bookingId),
    );
    const spoiledMoves = applicable.filter(({ move }) =>
      spoiledBookingIds.has(move.bookingId),
    );
    const settled = writable.filter(
      (newcomer) =>
        !isBlocked(mixAfter, newcomer) &&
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
