import { beforeEach, describe, expect, it, vi } from "vitest";

const { count } = vi.hoisted(() => ({ count: vi.fn() }));
vi.mock("@/lib/capacity", () => ({ checkCapacityForGuestRanges: count }));

import { checkBedsForHeldParty } from "@/lib/held-party-bed-check";

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const FRI = day("2026-08-07");
const SAT = day("2026-08-08");
const SUN = day("2026-08-09");
const CAPACITY = 4;
type Night = { others: number; wholeLodge?: boolean };

/** The engine's two answers: this party in the hold's place, then the lodge as it stands. */
async function ask(held: number, party: number, nights: Night[]) {
  const answer = (beds: number) => {
    const nightDetails = nights.map(({ others, wholeLodge = false }, i) => ({
      date: [FRI, SAT][i]!, occupiedBeds: others + beds, wholeLodgeHeld: wholeLodge,
      availableBeds: wholeLodge ? 0 : CAPACITY - others - beds,
    }));
    return { available: nightDetails.every((n) => !n.wholeLodgeHeld && n.availableBeds >= 0), minAvailable: 0, nightDetails };
  };
  count.mockImplementation(async (_l, _i, _o, guests: unknown[], exclude?: string) => answer(exclude ? guests.length : held));
  const guests = Array.from({ length: party }, () => ({ stayStart: FRI, stayEnd: SUN, memberId: null }));
  const { available, refusedNights } = await checkBedsForHeldParty({} as never, "lodge", { id: "held" }, { checkIn: FRI, checkOut: SUN, guests });
  return { available, refused: refusedNights.map((night) => night.date) };
}
const GOES_THROUGH = { available: true, refused: [] };

describe("checkBedsForHeldParty (ALP-1374)", () => {
  beforeEach(() => count.mockReset());

  it.each([
    ["same party, overbooked", 2, 2, [{ others: 4 }, { others: 4 }], GOES_THROUGH],
    ["smaller party, overbooked", 3, 2, [{ others: 4 }, { others: 4 }], GOES_THROUGH],
    ["larger party, room for the extra", 2, 3, [{ others: 1 }, { others: 1 }], GOES_THROUGH],
    ["larger party, one night full", 2, 3, [{ others: 1 }, { others: 2 }], { available: false, refused: [SAT] }],
    ["same party, whole lodge held by another", 2, 2, [{ others: 1, wholeLodge: true }, { others: 0 }], GOES_THROUGH],
    ["larger party with room, whole lodge held by another", 2, 3, [{ others: 1, wholeLodge: true }, { others: 0 }], { available: false, refused: [FRI] }],
    ["a hold that no longer has its beds", 0, 2, [{ others: 4 }, { others: 0 }], { available: false, refused: [FRI] }],
  ] as const)("%s", async (_name, held, party, nights, expected) => {
    expect(await ask(held, party, [...nights])).toEqual(expected);
  });
});
