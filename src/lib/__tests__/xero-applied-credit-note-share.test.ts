/**
 * ALP-1430 (`INV-PAY-198`): which of a member's credits an allocation came from, and
 * how a change Xero shows is shared over them. The rows are held in memory; the free
 * cents are worked out by the engine's own `freeCreditLots`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CreditType } from "@prisma/client";
import { freeCreditLots } from "@/lib/xero-applied-credit-plan";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

type Lot = { id: string; amountCents: number; type: CreditType; xeroCreditNoteId: string | null; xeroCashCreditId: string | null; openingCreditBatchId: null; memberId: string; restoredFromBookingId: string | null };
const rows = vi.hoisted(() => ({ lots: [] as unknown[], drawnElsewhere: new Map<string, number>(), slices: [] as unknown[] }));
const waits = vi.hoisted(() => ({ receipts: vi.fn(), grantNotes: vi.fn() }));

vi.mock("@/lib/xero-applied-credit-lots", () => ({
  loadFreeCreditLots: async (_db: unknown, [memberId]: string[]) => {
    const drawn = new Map(rows.drawnElsewhere);
    for (const slice of rows.slices as Slice[]) drawn.set(slice.memberCreditId, (drawn.get(slice.memberCreditId) ?? 0) + slice.amountCents);
    return new Map([[memberId, freeCreditLots((rows.lots as Lot[]).filter((lot) => lot.memberId === memberId), drawn, new Map())]]);
  },
}));
vi.mock("@/lib/own-money-receipt", () => ({ assertPlannedLotsHaveReceipts: waits.receipts }));
vi.mock("@/lib/admin-grant-credit-note", () => ({ assertMintSlicesWaitForAdminGrantNotes: waits.grantNotes }));

import { type CreditNoteSlice as Slice, shareNoteTarget } from "@/lib/xero-applied-credit-note-share";

const NOTE = "note-made-by-the-app";
/** Lots are given oldest first, as the loader returns them. */
const lot = (id: string, amountCents: number, over: Partial<Lot> = {}): Lot => ({
  id, amountCents, type: "CANCELLATION_REFUND", xeroCreditNoteId: null, xeroCashCreditId: null, openingCreditBatchId: null, memberId: "member-1", restoredFromBookingId: null, ...over,
});
const slice = (memberCreditId: string, amountCents: number, minute = 0, xeroCreditNoteId = NOTE): Slice => ({
  id: `slice-${memberCreditId}`, memberCreditId, xeroCreditNoteId, amountCents, createdAt: new Date(Date.UTC(2026, 5, 1, 0, minute)),
});
const db = {
  memberCredit: {
    findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
      const lots = rows.lots as Lot[];
      const ids = (where.id as { in: string[] } | undefined)?.in;
      if (ids) return lots.filter((one) => ids.includes(one.id));
      if (where.OR) return lots.filter((one) => one.restoredFromBookingId === "booking-1");
      return lots.filter((one) => one.memberId === where.memberId && one.xeroCreditNoteId === where.xeroCreditNoteId);
    }),
  },
};

/** What each lot gives after Xero shows the note at `targetCents`, by lot. */
async function shared(targetCents: number, minted = true, note = NOTE) {
  const shares = await shareNoteTarget(db as never, {
    bookingId: "booking-1", memberId: "member-1", xeroCreditNoteId: note, targetCents, bookingSlices: rows.slices as Slice[], minted, format: CLUB_FORMAT_TEST,
  });
  return Object.fromEntries(shares.map((share) => [share.memberCreditId, share.amountCents]));
}
function given(lots: Lot[], slices: Slice[], drawnElsewhere: Record<string, number> = {}) {
  rows.lots = lots;
  rows.slices = slices;
  rows.drawnElsewhere = new Map(Object.entries(drawnElsewhere));
}

beforeEach(() => {
  vi.clearAllMocks();
  given([lot("older", 5_000), lot("newer", 3_000)], [slice("older", 5_000), slice("newer", 3_000, 1)]);
});

describe("$50 and then $30 of credit on one $80 note", () => {
  it("MUTATION: the same total moves nothing, even where another split would add up to it", async () => {
    given([lot("older", 5_000), lot("newer", 3_000)], [slice("older", 3_000), slice("newer", 1_000, 1)]);
    expect(await shared(4_000)).toEqual({ older: 3_000, newer: 1_000 });
    expect(waits.receipts).not.toHaveBeenCalled();
  });

  it.each([
    { to: 6_000, share: { older: 5_000, newer: 1_000 } },
    { to: 4_000, share: { older: 4_000, newer: 0 } },
    { to: 0, share: { older: 0, newer: 0 } },
  ])("MUTATION: cut to $to cents: off the newest slice first", async ({ to, share }) => {
    expect(await shared(to)).toEqual(share);
  });

  it("two slices of one instant: the higher id gives first, as the app's own give-back does", async () => {
    given([lot("a", 5_000), lot("b", 3_000)], [slice("a", 5_000), slice("b", 3_000)]);
    expect(await shared(6_000)).toEqual({ a: 5_000, b: 1_000 });
  });

  it("$60 raised to $80 returns to $50 and $30", async () => {
    given([lot("older", 5_000), lot("newer", 3_000)], [slice("older", 5_000), slice("newer", 1_000, 1)]);
    expect(await shared(8_000)).toEqual({ older: 5_000, newer: 3_000 });
  });

  it("MUTATION: a rise fills the oldest credit first, and draws a credit the note has no slice of", async () => {
    given([lot("older", 5_000), lot("newer", 3_000)], [slice("newer", 1_000)]);
    expect(await shared(5_000)).toEqual({ newer: 1_000, older: 4_000 });
    given([lot("older", 5_000), lot("newer", 3_000)], []);
    expect(await shared(6_000)).toEqual({ older: 5_000, newer: 1_000 });
  });
});

describe("a rise is refused whole", () => {
  it("MUTATION: past the free cents: another booking has drawn part of the older credit", async () => {
    given([lot("older", 5_000), lot("newer", 3_000)], [slice("older", 1_000)], { older: 3_000 });
    expect(await shared(5_000)).toEqual({ older: 2_000, newer: 3_000 });
    await expect(shared(5_001)).rejects.toThrow("Xero allocates $40.01 more of it than is recorded, which exceeds remaining funding lot $40.00");
  });

  it.each([
    { name: "a credit with a Xero note of its own", other: lot("other", 9_000, { xeroCreditNoteId: "its-own-note" }) },
    { name: "a credit an overpayment backs", other: lot("other", 9_000, { xeroCashCreditId: "overpayment-1" }) },
    { name: "a booking's own give-back row, which is no credit granted", other: lot("other", 9_000, { type: "BOOKING_APPLIED" }) },
    { name: "the row that gave this booking's credit back", other: lot("other", 9_000, { restoredFromBookingId: "booking-1" }) },
    { name: "another member's credit", other: lot("other", 9_000, { memberId: "member-2" }) },
  ])("MUTATION: never drawn from $name", async ({ other }) => {
    given([other, lot("older", 5_000)], [slice("older", 5_000)]);
    await expect(shared(6_000)).rejects.toThrow("exceeds remaining funding lot $0.00");
  });

  it("MUTATION: never drawn from a credit another note already draws for this booking", async () => {
    given([lot("older", 5_000), lot("newer", 3_000)], [slice("older", 2_000, 0, "another-note"), slice("newer", 3_000)]);
    await expect(shared(4_000)).rejects.toThrow("exceeds remaining funding lot $0.00");
  });

  it("while the credit drawn waits for a document of its own", async () => {
    given([lot("older", 5_000), lot("newer", 3_000)], [slice("older", 5_000)]);
    waits.receipts.mockRejectedValueOnce(new Error("receipt still being recorded"));
    await expect(shared(6_000)).rejects.toThrow("receipt still being recorded");
    waits.grantNotes.mockRejectedValueOnce(new Error("note still being raised"));
    await expect(shared(6_000)).rejects.toThrow("note still being raised");
    // Asked only of the credit it draws.
    expect(waits.grantNotes).toHaveBeenLastCalledWith([{ memberCreditId: "newer" }], db);
  });
});

describe("a slice that is not the member's", () => {
  it("MUTATION: another member's credit is refused, whatever Xero shows", async () => {
    given([lot("older", 5_000, { memberId: "member-2" })], [slice("older", 5_000)]);
    for (const cents of [5_000, 0]) await expect(shared(cents)).rejects.toThrow("invalid funding provenance");
  });

  it("a credit stamped since with a note of its own keeps its slice of the app's note, and gives no more to it", async () => {
    given([lot("older", 5_000, { xeroCreditNoteId: "raised-later" })], [slice("older", 3_000)]);
    expect(await shared(1_000)).toEqual({ older: 1_000 });
    await expect(shared(4_000)).rejects.toThrow("exceeds remaining funding lot $0.00");
    await expect(shared(3_000, false)).rejects.toThrow("invalid funding provenance");
  });
});

describe("a note the app did not make", () => {
  it("draws its one funding lot and no other credit", async () => {
    given([lot("free", 9_000), lot("noted", 5_000, { xeroCreditNoteId: "cn-1" })], []);
    expect(await shared(4_000, false, "cn-1")).toEqual({ noted: 4_000 });
    await expect(shared(5_001, false, "cn-1")).rejects.toThrow("exceeds remaining funding lot $50.00");
  });

  it("is refused where two credits carry it and none is on the booking, and shared where both already are", async () => {
    const lots = [lot("one", 5_000, { xeroCreditNoteId: "cn-1" }), lot("two", 5_000, { xeroCreditNoteId: "cn-1" })];
    given(lots, []);
    await expect(shared(1_000, false, "cn-1")).rejects.toThrow("expected one positive funding lot, found 2");
    given(lots, [slice("one", 4_000, 0, "cn-1"), slice("two", 3_000, 1, "cn-1")]);
    expect(await shared(6_000, false, "cn-1")).toEqual({ one: 4_000, two: 2_000 });
    expect(await shared(9_000, false, "cn-1")).toEqual({ one: 5_000, two: 4_000 });
  });

  it("another note's slices on the booking are left out of its total", async () => {
    given([lot("one", 5_000, { xeroCreditNoteId: "cn-1" }), lot("two", 5_000)], [slice("one", 4_000, 0, "cn-1"), slice("two", 3_000, 1)]);
    expect(await shared(4_000, false, "cn-1")).toEqual({ one: 4_000 });
  });
});
