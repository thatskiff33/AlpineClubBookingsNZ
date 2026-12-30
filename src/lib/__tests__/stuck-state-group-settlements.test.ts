/**
 * ALP-1144: which groups Stuck States counts as overdue. That the count matches
 * what the clean-up then does is proved on PostgreSQL in
 * `group-settlement-invoice-binding-races.realdb.test.ts`; the queries' filters
 * are part of that proof, and these are the rules applied to what they return.
 */
import { BookingStatus, GroupBookingStatus, PaymentStatus } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { loadOverdueGroups } from "@/lib/stuck-state-group-settlements";

const NOW = new Date();
const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * 60 * 60 * 1000);
const CHECK_IN = hoursAgo(-30 * 24);
const LONG_AGO = hoursAgo(100);

type Row = Record<string, unknown>;
const joiner = (status: BookingStatus, over: Row = {}) => ({
  status,
  createdAt: hoursAgo(200),
  groupPlaceSince: LONG_AGO as Date | null,
  // Saved since by their member, which changes no answer here (ALP-1164).
  updatedAt: NOW,
  finalPriceCents: 4500,
  payment: null,
  checkIn: CHECK_IN,
  deletedAt: null,
  adminReviewStatus: null,
  ...over,
});
const holding = (over: Row = {}) => joiner(BookingStatus.CONFIRMED, over);
const waiting = (over: Row = {}) => joiner(BookingStatus.PAYMENT_PENDING, over);
const organiser = (linkedBookings: Row[], checkIn = CHECK_IN) => ({ checkIn, linkedBookings, name: "Aroha" });

const settlement = (status: PaymentStatus, joiners: Row[], over: Row = {}, checkIn = CHECK_IN) => ({
  id: "settle-1",
  status,
  amountCents: 9000,
  updatedAt: LONG_AGO,
  cardPaymentReusedAt: null,
  xeroInvoiceId: null,
  groupBooking: { status: GroupBookingStatus.OPEN, organiserBooking: organiser(joiners, checkIn) },
  ...over,
});

function load(settlements: Row[], claims: Row[] = []) {
  const db = {
    groupBookingSettlement: { findMany: vi.fn().mockResolvedValue(settlements) },
    groupBooking: { findMany: vi.fn().mockResolvedValue(claims) },
  };
  // The clubs' day as a UTC-midnight date, as the clean-up reads it.
  const loadClubToday = async () => new Date(`${NOW.toISOString().slice(0, 10)}T00:00:00.000Z`);
  return loadOverdueGroups<{ name: string }>({ db, loadClubToday }, NOW, {});
}

const { PENDING, FAILED, REFUNDED } = PaymentStatus;
const YESTERDAY = hoursAgo(36);

describe("loadOverdueGroups", () => {
  it.each([
    ["an unpaid settlement past its deadline", settlement(PENDING, [holding()])],
    ["one with nobody left on it, which the clean-up still closes", settlement(PENDING, [])],
    ["a declined payment whose joiners still hold beds", settlement(FAILED, [holding()])],
    ["a declined payment whose joiners' time is up", settlement(FAILED, [waiting()])],
    ["the same past its check-in day, which only a refund is kept for", settlement(FAILED, [waiting()], {}, YESTERDAY)],
    ["a declined payment whose joiner's review nobody answered by the end of check-in day", settlement(FAILED, [waiting({ adminReviewStatus: "PENDING", checkIn: YESTERDAY })], {}, YESTERDAY)],
    ["a declined payment whose joiner's review was approved long ago", settlement(FAILED, [waiting({ adminReviewStatus: "APPROVED" })])],
    ["a declined payment with an old invoice to retire", settlement(FAILED, [], { xeroInvoiceId: "inv-1" })],
    ["a refunded group still holding beds", settlement(REFUNDED, [holding()])],
    ["a refunded group kept past its check-in day with beds held", settlement(REFUNDED, [holding()], {}, YESTERDAY)],
    ["a refunded group whose joiners' time is up", settlement(REFUNDED, [waiting()])],
    ["a payment handed back two hours past its deadline", settlement(PENDING, [holding()], { updatedAt: hoursAgo(50), cardPaymentReusedAt: hoursAgo(2) })],
  ])("counts %s", async (_label, row) => {
    await expect(load([row])).resolves.toEqual([
      expect.objectContaining({ id: "settle-1", hasSettlement: true, amountCents: 9000 }),
    ]);
  });

  it.each([
    ["an unpaid settlement inside its time", settlement(PENDING, [holding()], { updatedAt: hoursAgo(47) })],
    ["one whose payment was handed back an hour ago", settlement(PENDING, [holding()], { updatedAt: hoursAgo(49), cardPaymentReusedAt: hoursAgo(1) })],
    ["one whose beds were claimed a moment ago by the only clock an unstamped joiner has", settlement(PENDING, [holding({ groupPlaceSince: null })])],
    ["one whose beds were claimed a moment ago", settlement(PENDING, [holding(), holding({ groupPlaceSince: hoursAgo(1) })])],
    ["a declined payment with nobody left on it", settlement(FAILED, [])],
    ["a declined payment with only a free joiner confirmed", settlement(FAILED, [holding({ finalPriceCents: 0 })])],
    ["a declined payment with only a recent joiner", settlement(FAILED, [waiting({ groupPlaceSince: hoursAgo(1) })])],
    ["a declined payment whose only joiner's review waits for an officer (ALP-1350)", settlement(FAILED, [waiting({ adminReviewStatus: "PENDING" })])],
    ["a declined payment closed an hour ago", settlement(FAILED, [waiting()], { updatedAt: hoursAgo(1) })],
    ["a cancelled group's old invoice", settlement(FAILED, [], { xeroInvoiceId: "inv-1", groupBooking: { status: GroupBookingStatus.CANCELLED, organiserBooking: organiser([]) } })],
    ["a refunded group joined since", settlement(REFUNDED, [waiting({ createdAt: hoursAgo(99) })])],
    ["a refunded group past its check-in day with no bed held", settlement(REFUNDED, [waiting()], {}, YESTERDAY)],
  ])("leaves out %s", async (_label, row) => {
    await expect(load([row])).resolves.toEqual([]);
  });

  it("counts beds held with no settlement from the last claim, worth what they owe", async () => {
    const claim = (id: string, ...joiners: Row[]) => ({ id, organiserBooking: organiser(joiners) });
    await expect(
      load([], [
        claim("group-due", holding(), holding({ finalPriceCents: 0, groupPlaceSince: hoursAgo(1) }), waiting()),
        claim("group-claimed-again", holding(), holding({ groupPlaceSince: hoursAgo(47) })),
      ])
    ).resolves.toEqual([
      {
        id: "group-due",
        hasSettlement: false,
        amountCents: 4500,
        deadline: hoursAgo(52),
        organiserBooking: expect.objectContaining({ name: "Aroha" }),
      },
    ]);
  });

  it("puts the longest overdue first", async () => {
    const overdue = await load(
      [
        settlement(PENDING, [], { id: "b", updatedAt: hoursAgo(60) }),
        settlement(PENDING, [], { id: "c", updatedAt: hoursAgo(60) }),
      ].reverse(),
      [{ id: "a", organiserBooking: organiser([holding()]) }]
    );
    expect(overdue.map((group) => group.id)).toEqual(["a", "b", "c"]);
  });
});
