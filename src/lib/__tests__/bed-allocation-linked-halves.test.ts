/**
 * The two halves of a split booking (#738) are one party to the bed planner and
 * to the board's warnings (`INV-CAP-009`, ALP-1354). Which bookings are halves,
 * and what the lifecycle writes, is proved on PostgreSQL in
 * `bed-allocation-linked-halves.realdb.test.ts`.
 */
import { describe, expect, it } from "vitest";

import {
  buildFirstFitBedAllocationPlan,
  type BedAllocationBooking,
  type BedAllocationRoom,
} from "@/lib/bed-allocation";
import type { BedAllocationAgeTier } from "@/lib/bed-allocation-age-mix";
import type { DashboardAllocation } from "@/lib/bed-allocation-board-payload";
import { noBookingAdultReason } from "@/lib/bed-allocation-unplaced-reason";
import { buildBedAllocationWarnings } from "@/lib/bed-allocation-warnings";
import { addDaysDateOnly, parseDateOnly } from "@/lib/date-only";
import { isSameOwnerSplitHalf, splitBookingParties } from "@/lib/split-guest-children";

const NIGHTS = ["2026-07-10", "2026-07-11"];
const PARTY = { partyId: "parent", partyAdultNights: new Set(NIGHTS) };

const room = (id: string, sortOrder: number, beds: number): BedAllocationRoom => ({
  id, name: id, sortOrder,
  beds: Array.from({ length: beds }, (_, index) => ({ id: `${id}${index + 1}`, roomId: id, name: `${id}${index + 1}`, sortOrder: index })),
});

const booking = (id: string, guests: Array<[string, BedAllocationAgeTier]>, fields: Partial<BedAllocationBooking> = {}): BedAllocationBooking => ({
  id, createdAt: new Date("2026-06-01T00:00:00.000Z"), requestedRoomId: null,
  guests: guests.map(([guestId, ageTier]) => ({
    id: guestId, bookingId: id, ageTier, nights: NIGHTS, stayStart: parseDateOnly(NIGHTS[0]!), stayEnd: addDaysDateOnly(parseDateOnly(NIGHTS[1]!), 1),
  })),
  ...fields,
});

/** `guest` already in `bedId` on both nights. */
const occupied = (bookingId: string, bookingGuestId: string, ageTier: BedAllocationAgeTier, bedId: string, fields: object = {}) =>
  NIGHTS.map((stayDate) => ({ bookingId, bookingGuestId, ageTier, bedId, stayDate, ...fields }));

const plan = (input: Omit<Parameters<typeof buildFirstFitBedAllocationPlan>[0], "enabled">) => {
  const result = buildFirstFitBedAllocationPlan({ enabled: true, ...input });
  const roomsOf = (guest: string) => result.allocations.filter((row) => row.bookingGuestId === guest).map((row) => row.roomId);
  return { ...result, roomsOf, reasons: result.unallocatedGuestNights.map((row) => row.reason) };
};

describe("placing the halves of a split booking", () => {
  it("puts a child in the room their linked adult already has, not alone in an earlier one", () => {
    const { roomsOf } = plan({
      rooms: [room("a", 1, 2), room("b", 2, 2)],
      bookings: [booking("child", [["kid", "CHILD"]], PARTY)],
      occupiedBedNights: occupied("parent", "adult", "ADULT", "b1", { partyId: "parent" }),
    });
    expect(roomsOf("kid")).toEqual(["b", "b"]);
  });

  it("puts a child in with their linked adult when both halves are placed in one run", () => {
    const { roomsOf } = plan({
      rooms: [room("a", 1, 2), room("b", 2, 2)],
      bookings: [
        booking("parent", [["adult", "ADULT"]], { ...PARTY, requestedRoomId: "b" }),
        booking("child", [["kid", "CHILD"]], { ...PARTY, createdAt: new Date("2026-06-02T00:00:00.000Z") }),
      ],
    });
    expect([roomsOf("adult"), roomsOf("kid")]).toEqual([["b", "b"], ["b", "b"]]);
  });

  it("moves a provisional stranger out of the linked adult's room, not out of an earlier one", () => {
    const provisional = (id: string) => ({ partyId: id, holdsCapacity: false, bookingCreatedAt: "2026-06-05" });
    const { roomsOf, displacements } = plan({
      prioritizeCapacityHolding: true,
      rooms: [room("a", 1, 1), room("b", 2, 2)],
      bookings: [booking("child", [["kid", "CHILD"]], { ...PARTY, holdsCapacity: true })],
      occupiedBedNights: [
        ...occupied("stranger-1", "man", "ADULT", "a1", provisional("stranger-1")),
        ...occupied("parent", "adult", "ADULT", "b1", { partyId: "parent", holdsCapacity: true }),
        ...occupied("stranger-2", "woman", "ADULT", "b2", provisional("stranger-2")),
      ],
    });
    expect(roomsOf("kid")).toEqual(["b", "b"]);
    expect(new Set(displacements?.map((row) => row.bookingId))).toEqual(new Set(["stranger-2"]));
  });

  it("does so too for the one night left after a free bed elsewhere took the other", () => {
    const [first, second] = NIGHTS as [string, string];
    const on = (night: string, id: string, bedId: string, holdsCapacity: boolean) =>
      ({ bookingId: id, bookingGuestId: `${id}-guest`, ageTier: "ADULT" as const, bedId, stayDate: night, partyId: id, holdsCapacity, bookingCreatedAt: "2026-06-05" });
    const { allocations } = plan({
      prioritizeCapacityHolding: true,
      rooms: [room("a", 1, 1), room("b", 2, 2), room("c", 3, 1)],
      bookings: [booking("child", [["kid", "CHILD"]], { ...PARTY, holdsCapacity: true })],
      occupiedBedNights: [
        ...occupied("parent", "adult", "ADULT", "b1", { partyId: "parent", holdsCapacity: true }),
        on(first, "held-1", "a1", true), on(first, "held-2", "b2", true), on(second, "held-3", "c1", true),
        on(second, "stranger-1", "a1", false), on(second, "stranger-2", "b2", false),
      ],
    });
    expect(allocations.map((row) => [row.stayDate, row.roomId])).toEqual([[first, "c"], [second, "b"]]);
  });

  it("puts an adult into the only free bed, beside their linked child", () => {
    const { roomsOf } = plan({
      rooms: [room("a", 1, 2)],
      bookings: [booking("parent", [["adult", "ADULT"]], PARTY)],
      occupiedBedNights: occupied("child", "kid", "CHILD", "a1", { partyId: "parent" }),
    });
    expect(roomsOf("adult")).toEqual(["a", "a"]);
  });

  it("leaves two adults-only halves to first fit, as before", () => {
    const { roomsOf } = plan({
      rooms: [room("a", 1, 2), room("b", 2, 2)],
      bookings: [booking("child", [["friend", "ADULT"]], PARTY)],
      occupiedBedNights: occupied("parent", "adult", "ADULT", "b1", { partyId: "parent" }),
    });
    expect(roomsOf("friend")).toEqual(["a", "a"]);
  });

  it.each([
    ["another party's adult", occupied("stranger", "man", "ADULT", "a1", { partyId: "stranger" })],
    ["an occupant nobody can name", NIGHTS.map((stayDate) => ({ bedId: "a1", stayDate }))],
  ])("still keeps a covered child out of a room with %s", (_name, occupiedBedNights) => {
    const { allocations, reasons } = plan({
      rooms: [room("a", 1, 2)],
      bookings: [booking("child", [["kid", "CHILD"]], PARTY)],
      occupiedBedNights,
    });
    expect(allocations).toEqual([]);
    expect(reasons).toEqual(["NO_BED_AVAILABLE", "NO_BED_AVAILABLE"]);
  });

  it("covers a child only on the nights the linked adult stays", () => {
    const { allocations, unallocatedGuestNights } = plan({
      rooms: [room("a", 1, 2)],
      bookings: [booking("child", [["kid", "CHILD"]], { partyId: "parent", partyAdultNights: new Set([NIGHTS[0]!]) })],
    });
    expect(allocations.map((row) => row.stayDate)).toEqual([NIGHTS[0]]);
    expect(unallocatedGuestNights).toEqual([{ bookingId: "child", bookingGuestId: "kid", stayDate: NIGHTS[1], reason: "NO_BOOKING_ADULT" }]);
  });

  it("splits children across rooms when their linked adult is staying but has no bed yet", () => {
    const { allocations, reasons } = plan({
      rooms: [room("a", 1, 1), room("b", 2, 1)],
      bookings: [booking("child", [["kid-1", "CHILD"], ["kid-2", "CHILD"]], PARTY)],
    });
    expect(allocations).toHaveLength(4);
    expect(reasons).toEqual([]);
  });

  it("does not evict a provisional child to make room for a mix that is allowed", () => {
    const { roomsOf, displacements } = plan({
      prioritizeCapacityHolding: true,
      rooms: [room("a", 1, 3)],
      bookings: [booking("parent", [["adult", "ADULT"]], { ...PARTY, holdsCapacity: true })],
      occupiedBedNights: [
        ...occupied("child", "kid", "CHILD", "a1", { partyId: "parent", holdsCapacity: false }),
        // A provisional stranger is what has to move, and is the only one that does.
        ...occupied("stranger", "man", "ADULT", "a2", { partyId: "stranger", holdsCapacity: false, bookingCreatedAt: "2026-06-05" }),
        ...occupied("stranger", "woman", "ADULT", "a3", { partyId: "stranger", holdsCapacity: false, bookingCreatedAt: "2026-06-05" }),
      ],
    });
    expect(roomsOf("adult")).toEqual(["a", "a"]);
    expect(new Set(displacements?.map((row) => row.bookingId))).toEqual(new Set(["stranger"]));
  });
});

describe("displacing around a linked pair", () => {
  const [first, second] = NIGHTS as [string, string];
  const unpaid = (partyId: string) => ({ partyId, holdsCapacity: false, bookingCreatedAt: "2026-06-05" });
  const evicted = (displacements: ReturnType<typeof plan>["displacements"]) => [...new Set(displacements?.map((row) => row.bookingId))];

  it("evicts strangers for a paid child's half, never the child's own parents", () => {
    const { roomsOf, displacements } = plan({
      prioritizeCapacityHolding: true,
      rooms: [room("a", 1, 2), room("b", 2, 2)],
      bookings: [booking("child", [["baby", "CHILD"]], { ...PARTY, holdsCapacity: true })],
      occupiedBedNights: [
        ...occupied("parent", "mum", "ADULT", "a1", unpaid("parent")), ...occupied("parent", "dad", "ADULT", "a2", unpaid("parent")),
        ...occupied("strangers", "bob", "ADULT", "b1", unpaid("strangers")), ...occupied("strangers", "bill", "ADULT", "b2", unpaid("strangers")),
      ],
    });
    expect(evicted(displacements)).toEqual(["strangers"]);
    expect(roomsOf("baby")).toEqual(["b", "b"]);
  });

  it("waits for a bed rather than evict its own parents on the one night only they are in the way", () => {
    const { allocations, displacements, reasons } = plan({
      prioritizeCapacityHolding: true,
      rooms: [room("a", 1, 2)],
      bookings: [booking("child", [["baby", "CHILD"]], { ...PARTY, holdsCapacity: true })],
      occupiedBedNights: [
        ...["mum", "dad"].map((id, index) => ({ bookingId: "parent", bookingGuestId: id, ageTier: "ADULT" as const, bedId: `a${index + 1}`, stayDate: first, ...unpaid("parent") })),
        // A paid stranger the next night rules the room out for the whole stay, so each night is tried alone.
        { bookingId: "paid", bookingGuestId: "man", ageTier: "ADULT" as const, bedId: "a1", stayDate: second, partyId: "paid", holdsCapacity: true },
      ],
    });
    expect({ allocations, displacements }).toEqual({ allocations: [], displacements: undefined });
    expect(reasons).toEqual(["NO_BED_AVAILABLE", "NO_BED_AVAILABLE"]);
  });

  it("gives a paid adult the bed their own unpaid half holds, when nobody else's can be taken", () => {
    const { roomsOf, displacements, reasons } = plan({
      prioritizeCapacityHolding: true,
      rooms: [room("a", 1, 4)],
      bookings: [booking("parent", [["mum", "ADULT"], ["dad", "ADULT"]], { ...PARTY, holdsCapacity: true })],
      occupiedBedNights: [
        ...occupied("parent", "mum", "ADULT", "a1", { partyId: "parent", holdsCapacity: true }),
        ...occupied("child", "friend", "ADULT", "a2", unpaid("parent")),
        ...occupied("paid", "bob", "ADULT", "a3", { partyId: "paid", holdsCapacity: true }), ...occupied("paid", "bill", "ADULT", "a4", { partyId: "paid", holdsCapacity: true }),
      ],
    });
    expect({ dad: roomsOf("dad"), reasons }).toEqual({ dad: ["a", "a"], reasons: [] });
    expect(displacements?.map((row) => [row.bookingGuestId, row.type, row.stayDate])).toEqual(NIGHTS.map((night) => ["friend", "UNALLOCATE", night]));
  });

  it("takes a stranger's unpaid bed before their own unpaid half's", () => {
    const on = (stayDate: string, id: string, bedId: string, fields: object) => ({ bookingId: id, bookingGuestId: `${id}-guest`, ageTier: "ADULT" as const, bedId, stayDate, ...fields });
    const { allocations, displacements } = plan({
      prioritizeCapacityHolding: true,
      rooms: [room("a", 1, 2)],
      bookings: [booking("parent", [["dad", "ADULT"]], { ...PARTY, holdsCapacity: true })],
      occupiedBedNights: [
        on(first, "child", "a1", unpaid("parent")), on(first, "stranger", "a2", unpaid("stranger")),
        // The second night is full of paid guests, so each night is tried alone.
        on(second, "paid-1", "a1", { partyId: "paid-1", holdsCapacity: true }), on(second, "paid-2", "a2", { partyId: "paid-2", holdsCapacity: true }),
      ],
    });
    expect(allocations.map((row) => [row.stayDate, row.bedId])).toEqual([[first, "a2"]]);
    expect(evicted(displacements)).toEqual(["stranger"]);
  });

  /** A paid stranger arrives where `mum` (paid) and `kid` (unpaid half) share room a. */
  const strangerArrives = (rooms: BedAllocationRoom[], kidsParty = "parent") => plan({
    prioritizeCapacityHolding: true, rooms,
    bookings: [booking("paid", [["man", "ADULT"]], { holdsCapacity: true })],
    occupiedBedNights: [
      ...occupied("parent", "mum", "ADULT", "a1", { partyId: "parent", holdsCapacity: true }),
      ...occupied("child", "kid", "CHILD", "a2", unpaid(kidsParty)),
    ],
  });

  it("takes an empty room rather than part a child from their linked adult", () => {
    const { roomsOf, displacements } = strangerArrives([room("a", 1, 2), room("b", 2, 2)]);
    expect({ man: roomsOf("man"), displacements }).toEqual({ man: ["b", "b"], displacements: undefined });
  });

  it("still parts them when there is no other bed for the booking that holds its place", () => {
    const { roomsOf, displacements } = strangerArrives([room("a", 1, 2)]);
    expect([roomsOf("man"), evicted(displacements)]).toEqual([["a", "a"], ["child"]]);
  });

  it("parts them rather than split the newcomer's stay, when the other room is free for one night only", () => {
    const { roomsOf } = plan({
      prioritizeCapacityHolding: true,
      rooms: [room("a", 1, 2), room("b", 2, 1)],
      bookings: [booking("paid", [["man", "ADULT"]], { holdsCapacity: true })],
      occupiedBedNights: [
        ...occupied("parent", "mum", "ADULT", "a1", { partyId: "parent", holdsCapacity: true }),
        ...occupied("child", "kid", "CHILD", "a2", unpaid("parent")),
        { bookingId: "other", bookingGuestId: "woman", ageTier: "ADULT" as const, bedId: "b1", stayDate: second, partyId: "other", holdsCapacity: true },
      ],
    });
    expect(roomsOf("man")).toEqual(["a", "a"]);
  });

  it("leaves the general preference alone when nobody is parted", () => {
    const { roomsOf, displacements } = strangerArrives([room("a", 1, 2), room("b", 2, 2)], "child");
    expect([roomsOf("man"), evicted(displacements)]).toEqual([["a", "a"], ["child"]]);
  });

  it.each([["two adults", "ADULT"], ["two children", "CHILD"]] as const)("keeps a couple in one room rather than %s in linked halves, who have no reason to share", (_name, tier) => {
    const newcomers = booking("paid", [["man", tier], ["woman", tier]], { holdsCapacity: true, partyAdultNights: new Set(NIGHTS) });
    const { roomsOf } = plan({
      prioritizeCapacityHolding: true,
      rooms: [room("a", 1, 3), room("b", 2, 1)],
      bookings: [newcomers],
      occupiedBedNights: [...occupied("parent", "one", tier, "a1", { partyId: "parent", holdsCapacity: true }), ...occupied("child", "two", tier, "a2", unpaid("parent"))],
    });
    expect([roomsOf("man"), roomsOf("woman")]).toEqual([["a", "a"], ["a", "a"]]);
  });

  it("does not count a pair moved to another room together as parted", () => {
    const { roomsOf, displacements } = plan({
      prioritizeCapacityHolding: true,
      rooms: [room("a", 1, 2), room("b", 2, 2)],
      bookings: [booking("paid", [["man", "ADULT"], ["woman", "ADULT"]], { holdsCapacity: true })],
      occupiedBedNights: [...occupied("parent", "mum", "ADULT", "a1", unpaid("parent")), ...occupied("child", "kid", "CHILD", "a2", unpaid("parent"))],
    });
    expect([roomsOf("man"), roomsOf("woman")]).toEqual([["a", "a"], ["a", "a"]]);
    expect(new Set(displacements?.map((row) => `${row.bookingGuestId} to ${row.toRoomId}`))).toEqual(new Set(["mum to b", "kid to b"]));
  });
});

describe("which bookings are one party", () => {
  const half = (id: string, parentBookingId: string | null, memberId: string | null, adultNights: string[] = []) => ({
    id, parentBookingId, memberId, groupBookingJoin: null as { id: string } | null, lodgeId: "lodge-1",
    guests: [{ ageTier: "ADULT" as const, stayStart: parseDateOnly(NIGHTS[0]!), stayEnd: parseDateOnly("2026-07-12"), nights: adultNights.map((night) => ({ stayDate: parseDateOnly(night) })) }],
  });

  it("joins the same owner's halves and pools their adults' nights", () => {
    const parties = splitBookingParties([half("parent", null, "m1", [NIGHTS[0]!]), half("child", "parent", "m1", [NIGHTS[1]!])]);
    expect(parties.get("child")).toEqual({ partyId: "parent", adultNights: new Set(NIGHTS) });
    expect(parties.get("parent")).toEqual(parties.get("child"));
  });

  it("keeps apart two halves at different lodges, whose adults cannot be there for each other", () => {
    const parties = splitBookingParties([half("parent", null, "m1", NIGHTS), { ...half("child", "parent", "m1"), lodgeId: "lodge-2" }]);
    expect(parties.get("child")).toEqual({ partyId: "child", adultNights: new Set() });
  });

  it("matches an organisation's two halves, which both have no member (#3480)", () => {
    expect(isSameOwnerSplitHalf({ id: "child", parentBookingId: "parent", memberId: null }, { id: "parent", memberId: null })).toBe(true);
  });

  it("keeps apart a Group Trip joiner, also once their account is merged into the organiser's, and a half whose parent was not loaded", () => {
    expect(isSameOwnerSplitHalf({ id: "joiner", parentBookingId: "parent", memberId: "m2" }, { id: "parent", memberId: "m1" })).toBe(false);
    const merged = splitBookingParties([half("parent", null, "m1", NIGHTS), { ...half("joiner", "parent", "m1"), groupBookingJoin: { id: "join-1" } }]);
    expect(merged.get("joiner")).toEqual({ partyId: "joiner", adultNights: new Set() });
    expect(splitBookingParties([half("child", "parent", "m1", NIGHTS)]).get("child")?.partyId).toBe("child");
  });
});

describe("the board's minor warnings", () => {
  const row = (bookingId: string, guest: string, guestAgeTier: "ADULT" | "CHILD", roomId = "a"): DashboardAllocation => ({
    id: guest, bookingId, bookingGuestId: guest, guestName: guest, guestAgeTier, roomId, roomName: roomId, bedId: guest, bedName: guest,
    stayDate: NIGHTS[0]!, source: "AUTO", approvedAt: null, approvedByName: null, isSecondOccupant: false, bookingStatus: "PAID", holdsCapacity: true,
  });
  const parties = new Map(["parent", "child"].map((id) => [id, { partyId: "parent", adultNights: new Set<string>() }]));
  const types = (allocations: DashboardAllocation[]) => buildBedAllocationWarnings({ allocations, parties }).map((warning) => warning.type);

  it("says nothing about a child sharing a room with their linked adult", () => {
    expect(types([row("parent", "adult", "ADULT"), row("child", "kid", "CHILD")])).toEqual([]);
  });

  it("still warns when the adult in the room is a stranger, or the linked adult is in another room", () => {
    expect(types([row("stranger", "man", "ADULT"), row("child", "kid", "CHILD")])).toEqual(["MINOR_WITHOUT_BOOKING_ADULT", "MINOR_ADULT_MIX"]);
    expect(types([row("parent", "adult", "ADULT", "b"), row("child", "kid", "CHILD")])).toEqual(["MINOR_WITHOUT_BOOKING_ADULT"]);
  });
});

describe("the reason an officer reads", () => {
  const night = (stayDate: string, reason = "NO_BOOKING_ADULT", bookingGuestId = "kid") => ({ stayDate, reason, bookingGuestId });

  it("names the nights in runs, for this guest only, and only nights still waiting", () => {
    const suggestions = ["2026-07-10", "2026-07-11", "2026-07-12", "2026-07-14"].map((date) => night(date)).concat(night("2026-07-15", "NO_BOOKING_ADULT", "other"));
    expect(noBookingAdultReason("kid", ["2026-07-10", "2026-07-11", "2026-07-14", "2026-07-15"], suggestions)).toBe(
      "No automatic bed: no adult from this booking or its linked booking is staying on 2026-07-10 to 2026-07-11, 2026-07-14.",
    );
  });

  it("is silent when the lodge is only full, or an older server sent no reasons", () => {
    expect(noBookingAdultReason("kid", ["2026-07-10"], [night("2026-07-10", "NO_BED_AVAILABLE")])).toBeNull();
    expect(noBookingAdultReason("kid", ["2026-07-10"], undefined)).toBeNull();
  });
});
