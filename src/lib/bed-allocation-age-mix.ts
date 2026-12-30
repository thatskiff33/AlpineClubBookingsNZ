import type { AgeTier } from "@prisma/client";

/**
 * Who may share a room-night (`INV-CAP-009`): the bed planner's live count of the
 * adults and minors each booking has in a room, and the party comparison that
 * decides whose adults and minors may mix (#1768, ALP-1354). Pure; the planner
 * (`bed-allocation.ts`) owns the state and says when it changes.
 */

// Matches the DB enum so freshly-read guest rows type-check. Guests are
// people, so NOT_APPLICABLE (the organisation tier, #1440) cannot enter
// through validated inputs; if legacy data ever carries it, the guest is
// simply grouped as a non-adult by isAdultAgeTier.
export type BedAllocationAgeTier = AgeTier;

export function isAdultAgeTier(ageTier?: BedAllocationAgeTier | null): boolean {
  return !ageTier || ageTier === "ADULT";
}

export interface RoomNightAgeCounts {
  adults: number;
  minors: number;
}

export interface RoomNightAgeMixState {
  /**
   * Live room-night age composition (#1768): roomId|date → bookingId →
   * {adults, minors}, maintained at every occupancy COMMIT (seeding, new
   * allocations, evictions, relocation re-adds) and never inside trial or
   * rollback paths. Backs the owner's hard invariant: a room-night holding
   * minors from booking X never also holds an adult from a different booking
   * — in either placement direction. Occupant rows without a bookingId are
   * keyed "" (unknown): they can never be evicted, and an unknown row with no
   * age tier counts as an adult (blocking minors, not adults — conservative).
   */
  roomNightAgeMix: Map<string, Map<string, RoomNightAgeCounts>>;
  /**
   * Party of every booking seen, planned or occupying (ALP-1354). Only the age-mix
   * COMPARISONS read it: `roomNightAgeMix` itself stays keyed by booking, so an
   * eviction removes exactly one booking's rows.
   */
  partyIdByBookingId: Map<string, string>;
}

/**
 * Whether two booking keys are one party. An unknown occupant ("") has no booking,
 * so it is only ever its own party and never matches a real one.
 */
export function isSameParty(
  state: RoomNightAgeMixState,
  bookingKey: string,
  bookingId: string,
): boolean {
  const partyOf = (id: string) => state.partyIdByBookingId.get(id) ?? id;
  return partyOf(bookingKey) === partyOf(bookingId);
}

export function roomNightMixKey(roomId: string, stayDate: string) {
  return `${roomId}:${stayDate}`;
}

/** Each night a child of one linked half shares a room with an adult of the other. */
function childrenWithLinkedAdults(state: RoomNightAgeMixState): Set<string> {
  const together = new Set<string>();
  for (const [roomNight, byBooking] of state.roomNightAgeMix) {
    const night = roomNight.slice(roomNight.lastIndexOf(":"));
    for (const [child, { minors }] of byBooking) {
      for (const [adult, { adults }] of byBooking) {
        if (minors > 0 && adults > 0 && child !== adult && isSameParty(state, child, adult)) {
          together.add(`${child}:${adult}${night}`);
        }
      }
    }
  }
  return together;
}

/**
 * Whether a trial layout parts a child from the adult of their linked half
 * (ALP-1354): they share a room on some night `before`, and none `after`. A pair
 * moved together is not parted, and halves of one age group have no reason to share.
 */
export function partsLinkedHalves(
  before: RoomNightAgeMixState,
  after: RoomNightAgeMixState,
): boolean {
  const still = childrenWithLinkedAdults(after);
  return [...childrenWithLinkedAdults(before)].some((pair) => !still.has(pair));
}

/**
 * Adjusts the live composition index for one occupant row (#1768). `delta`
 * is +1 on commit (seed, allocation, relocation re-add) and -1 on eviction.
 * Rows whose room cannot be resolved are skipped — they cannot collide with
 * planner placements, which only ever use active-room beds.
 */
export function trackRoomNightOccupant(
  state: RoomNightAgeMixState,
  roomId: string,
  stayDate: string,
  bookingId: string | null,
  ageTier: BedAllocationAgeTier | null | undefined,
  delta: 1 | -1,
) {
  if (!roomId) return;
  const key = roomNightMixKey(roomId, stayDate);
  const bookingKey = bookingId ?? "";
  let byBooking = state.roomNightAgeMix.get(key);
  if (!byBooking) {
    if (delta < 0) return;
    byBooking = new Map();
    state.roomNightAgeMix.set(key, byBooking);
  }
  let counts = byBooking.get(bookingKey);
  if (!counts) {
    if (delta < 0) return;
    counts = { adults: 0, minors: 0 };
    byBooking.set(bookingKey, counts);
  }
  if (isAdultAgeTier(ageTier)) {
    counts.adults += delta;
  } else {
    counts.minors += delta;
  }
  if (counts.adults <= 0 && counts.minors <= 0) {
    byBooking.delete(bookingKey);
    if (byBooking.size === 0) state.roomNightAgeMix.delete(key);
  }
}

/**
 * Whether placing a MINOR of `bookingId` into this room-night would break the
 * cross-booking invariant (#1768): true when any OTHER party's booking (or an
 * unknown occupant) holds an adult there.
 */
export function roomNightBlocksMinors(
  state: RoomNightAgeMixState,
  roomId: string,
  stayDate: string,
  bookingId: string,
): boolean {
  const byBooking = state.roomNightAgeMix.get(roomNightMixKey(roomId, stayDate));
  if (!byBooking) return false;
  for (const [key, counts] of byBooking) {
    if (counts.adults > 0 && !isSameParty(state, key, bookingId)) return true;
  }
  return false;
}

/**
 * Whether placing an ADULT of `bookingId` into this room-night would break the
 * cross-booking invariant (#1768): true when any OTHER party's booking (or an
 * unknown occupant) holds a minor there.
 */
export function roomNightBlocksAdults(
  state: RoomNightAgeMixState,
  roomId: string,
  stayDate: string,
  bookingId: string,
): boolean {
  const byBooking = state.roomNightAgeMix.get(roomNightMixKey(roomId, stayDate));
  if (!byBooking) return false;
  for (const [key, counts] of byBooking) {
    if (counts.minors > 0 && !isSameParty(state, key, bookingId)) return true;
  }
  return false;
}

/**
 * The OTHER parties' bookings (or "" for unknown occupants) contributing `tier` rows to
 * this room-night (#1768). The per-night displacement path may only evict its
 * way past a composition conflict when this list is exactly the one booking
 * being evicted.
 */
export function otherRoomNightBookingsWith(
  state: RoomNightAgeMixState,
  roomId: string,
  stayDate: string,
  bookingId: string,
  tier: keyof RoomNightAgeCounts,
): string[] {
  const byBooking = state.roomNightAgeMix.get(roomNightMixKey(roomId, stayDate));
  if (!byBooking) return [];
  const conflicting: string[] = [];
  for (const [key, counts] of byBooking) {
    if (counts[tier] > 0 && !isSameParty(state, key, bookingId)) {
      conflicting.push(key);
    }
  }
  return conflicting;
}

/**
 * Rooms the linked half holds on each night, when this demand brings a minor
 * (ALP-1354): BOOKING_COHESION then puts a child in with their linked adult
 * rather than alone next door. Empty for an adults-only demand, whose two halves
 * have no reason to share.
 */
export function linkedHalfRoomsByNight(
  state: RoomNightAgeMixState & { activeRooms: ReadonlyArray<{ id: string }> },
  bookingId: string,
  demand: {
    guests: ReadonlyArray<{ ageTier?: BedAllocationAgeTier | null }>;
    nights: readonly string[];
  },
): Map<string, Set<string>> {
  const roomsByNight = new Map<string, Set<string>>();
  if (demand.guests.every((guest) => isAdultAgeTier(guest.ageTier))) {
    return roomsByNight;
  }
  for (const night of demand.nights) {
    for (const room of state.activeRooms) {
      const byBooking = state.roomNightAgeMix.get(
        roomNightMixKey(room.id, night),
      );
      for (const key of byBooking?.keys() ?? []) {
        if (key === bookingId || !isSameParty(state, key, bookingId)) continue;
        const rooms = roomsByNight.get(night) ?? new Set<string>();
        rooms.add(room.id);
        roomsByNight.set(night, rooms);
      }
    }
  }
  return roomsByNight;
}
