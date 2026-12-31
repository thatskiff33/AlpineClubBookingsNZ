/**
 * ALP-1376 (`INV-PAY-193`): what the two notices of a lodge-full cancellation say
 * about the money, by where its card refund stands when each is sent, and the
 * fallbacks no database case reaches: a payload nobody can read, and a
 * cancellation that could not be keyed. The doors, the figures against the real
 * money and the sweep are in `lodge-full-cancellation-notices.realdb.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ cardRefund: vi.fn(), member: vi.fn(), officers: vi.fn(), booking: vi.fn(), emailRow: vi.fn(), createMany: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: { booking: { findUnique: mocks.booking }, emailLog: { findUnique: mocks.emailRow } } }));
vi.mock("@/lib/cancel-card-refund-shortfall-status", () => ({ readCancelledCardRefund: mocks.cardRefund }));
vi.mock("@/lib/email/lodge-full-cancelled", () => ({ sendBookingLodgeFullCancelledEmail: mocks.member, sendAdminLodgeFullBookingCancelledAlert: mocks.officers }));
vi.mock("@/lib/owed-notice/member-email", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/owed-notice/member-email")),
  owedMemberEmailOutcome: vi.fn(async () => "settled"),
}));

import type { Prisma } from "@prisma/client";

import { lodgeFullGoingBack, lodgeFullRefundMessage, type LodgeFullCancellationFigures } from "@/lib/lodge-full-cancellation-figures";
import { deliverLodgeFullNotices, LODGE_FULL_NOTICE_DELIVERERS, lodgeFullCancelledEmailStillWanted, recordLodgeFullNoticesOwed } from "@/lib/lodge-full-cancellation-notices";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const AT = new Date("2026-06-30T00:00:00.000Z");
const CARD: LodgeFullCancellationFigures = { method: "card_pending", refundCents: 30_000, checkCents: 6_000, creditRestoredCents: 0 };
const BOOKING = {
  id: "bk", status: "CANCELLED", deletedAt: null, lodgeId: "lodge", checkIn: new Date("2026-09-01"), checkOut: new Date("2026-09-04"), finalPriceCents: 30_000,
  memberId: "mem", parentBookingId: null, member: { firstName: "Sam", lastName: "Member", email: "sam@example.org", canLogin: true }, organisation: null, guests: [{ id: "g" }],
};

/** The figures each notice was sent with, for a marker holding this payload. */
async function sentWith(payload: Prisma.JsonValue | null) {
  for (const deliverer of LODGE_FULL_NOTICE_DELIVERERS) {
    const marker = { id: "m", kind: deliverer.kind, subjectId: "bk", eventAt: AT, variant: null, payload };
    const run = { job: "test", now: AT, idempotencyKey: "bk:1" };
    await deliverer.deliver({ booking: BOOKING as never, format: CLUB_FORMAT_TEST, zone: "Pacific/Auckland" as never }, marker, run);
  }
  const member = mocks.member.mock.calls[0]![0].figures as LodgeFullCancellationFigures;
  expect(mocks.officers.mock.calls[0]![0].figures).toEqual(member);
  return member;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.booking.mockResolvedValue(BOOKING);
  mocks.cardRefund.mockResolvedValue({ cardRefundState: "on-its-way" });
  mocks.officers.mockResolvedValue({ deliveryAllowed: true, recipients: 1, sent: 1, queuedForRetry: 0, notDelivered: 0, failedBeforeLogged: 0 });
});

describe("a card refund's wording when the notice is sent", () => {
  it.each([
    ["still owed by the retry job", { cardRefundState: "on-its-way" }],
    ["taken by Stripe", { cardRefundState: "settled" }],
  ])("%s: only the part no refund carries is to check", async (_name, standing) => {
    mocks.cardRefund.mockResolvedValue(standing);
    expect(await sentWith({ ...CARD })).toEqual(CARD);
  });

  it.each([
    ["given up on", { cardRefundState: "stalled" }],
    ["paid another way", { cardRefundState: "paid-another-way" }],
    ["taken, then failed later", { cardRefundState: "settled", cardRefundFailedLater: [{ amountCents: 24_000, state: "stalled" }] }],
    ["not on record", {}],
  ])("%s: all of it is to check, and nothing is said to be on its way", async (_name, standing) => {
    mocks.cardRefund.mockResolvedValue(standing);
    const figures = await sentWith({ ...CARD });
    expect(figures).toEqual({ ...CARD, checkCents: 30_000 });
    expect(lodgeFullRefundMessage(figures, CLUB_FORMAT_TEST)).toBe("The club will be in touch about the $300.00 refund.");
    expect(lodgeFullGoingBack(figures, CLUB_FORMAT_TEST)).toBe("$300.00 for the club to check");
  });

  it("is not looked up for a bank transfer", async () => {
    const credit: LodgeFullCancellationFigures = { method: "credit", refundCents: 12_000, checkCents: 0, creditRestoredCents: 500 };
    expect(await sentWith({ ...credit })).toEqual(credit);
    expect(mocks.cardRefund).not.toHaveBeenCalled();
  });
});

it("an organisation's bank transfer goes back by hand", () => {
  const figures: LodgeFullCancellationFigures = { method: "manual", refundCents: 30_000, checkCents: 0, creditRestoredCents: 0 };
  expect(lodgeFullRefundMessage(figures, CLUB_FORMAT_TEST)).toContain("The club will arrange your refund of $300.00 directly");
  expect(lodgeFullGoingBack(figures, CLUB_FORMAT_TEST)).toBe("$300.00 for the club to refund by hand");
});

it.each([
  ["none", null],
  ["a method this release does not know", { ...CARD, method: "voucher" }],
  ["a missing figure", { method: "credit", refundCents: 100 }],
  ["a figure that is not whole cents", { ...CARD, refundCents: 1.5 }],
])("a payload that cannot be read (%s) names no figure", async (_name, payload) => {
  const figures = await sentWith(payload as Prisma.JsonValue);
  expect(lodgeFullRefundMessage(figures, CLUB_FORMAT_TEST)).toBe("The club will check your bank transfer for this booking and will be in touch about any refund.");
  expect(lodgeFullGoingBack(figures, CLUB_FORMAT_TEST)).toBe("The bank transfer is for the club to check");
});

it("a cancellation that cannot be keyed commits, and both notices are sent once, unkeyed", async () => {
  const owed = await recordLodgeFullNoticesOwed({ owedNotice: { createMany: mocks.createMany } } as never, { bookingId: "not an id", figures: CARD });
  expect(owed.recorded).toBe(false);
  expect(mocks.createMany).not.toHaveBeenCalled();
  await deliverLodgeFullNotices(owed, CLUB_FORMAT_TEST);
  expect(mocks.member).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ bookingId: "bk", idempotencyKey: undefined }), CLUB_FORMAT_TEST);
  expect(mocks.officers).toHaveBeenCalledOnce();
});

it("an owner who cannot sign in is sent to the club, not to the members' booking page (#2430)", async () => {
  mocks.booking.mockResolvedValue({ ...BOOKING, memberId: null, member: null, organisation: { name: "School", email: "school@example.org" } });
  const owed = await recordLodgeFullNoticesOwed({ owedNotice: { createMany: mocks.createMany } } as never, { bookingId: "not an id", figures: CARD });
  await deliverLodgeFullNotices(owed, CLUB_FORMAT_TEST);
  expect(mocks.member).toHaveBeenCalledWith(expect.objectContaining({ recipientCanBookOnline: false, recipientMemberId: null, firstName: "School" }), CLUB_FORMAT_TEST);
});

it("a booking gone before the delivery sends nothing", async () => {
  mocks.booking.mockResolvedValue(null);
  const owed = await recordLodgeFullNoticesOwed({ owedNotice: { createMany: mocks.createMany } } as never, { bookingId: "not an id", figures: CARD });
  await expect(deliverLodgeFullNotices(owed, CLUB_FORMAT_TEST)).resolves.toBeUndefined();
  expect(mocks.member).not.toHaveBeenCalled();
  expect(mocks.officers).not.toHaveBeenCalled();
});

it("a send that fails keeps each notice owed", async () => {
  mocks.member.mockRejectedValueOnce(new Error("mail is down"));
  mocks.officers.mockRejectedValueOnce(new Error("mail is down"));
  const outcomes = await Promise.all(LODGE_FULL_NOTICE_DELIVERERS.map((deliverer) =>
    deliverer.deliver({ booking: BOOKING as never, format: CLUB_FORMAT_TEST, zone: "Pacific/Auckland" as never }, { id: "m", kind: deliverer.kind, subjectId: "bk", eventAt: AT, variant: null, payload: { ...CARD } }, { job: "test", now: AT, idempotencyKey: "bk:1" })));
  expect(outcomes).toEqual(["threw", "threw"]);
});

describe("whether the retry job may send a failed copy again", () => {
  const ON_ITS_WAY = "<p>A refund of $300.00 is on its way to your original payment method.</p>";
  const ask = (bookingId: string | null = "bk") => lodgeFullCancelledEmailStillWanted({ id: "row", bookingId, reportedSuppressionId: null, reportedBlockLiftCount: null, createdAt: AT });
  const copySays = (htmlBody: string | null, bookingRetryHtmlBody: string | null = null) => mocks.emailRow.mockResolvedValue({ htmlBody, bookingRetryHtmlBody });

  it("yes while the refund it calls on its way still is", async () => {
    copySays(ON_ITS_WAY);
    expect(await ask()).toBe(true);
  });

  it.each([["its body", ON_ITS_WAY, null], ["its booking copy", null, ON_ITS_WAY]])("no once that refund is given up on, read from %s", async (_name, html, retry) => {
    copySays(html, retry);
    mocks.cardRefund.mockResolvedValue({ cardRefundState: "stalled" });
    expect(await ask()).toBe("its card refund is no longer on its way");
  });

  it("yes for a copy that promised no card refund, whatever became of one", async () => {
    copySays("<p>The club will be in touch about the $300.00 refund.</p>");
    mocks.cardRefund.mockResolvedValue({ cardRefundState: "stalled" });
    expect(await ask()).toBe(true);
  });

  it.each([
    ["put right", { ...BOOKING, status: "PAID" }, "the booking is PAID"],
    ["deleted", { ...BOOKING, deletedAt: AT }, "the booking was deleted"],
    ["gone", null, "the booking is gone"],
  ])("no once the booking is %s", async (_name, booking, why) => {
    copySays(ON_ITS_WAY);
    mocks.booking.mockResolvedValue(booking);
    expect(await ask()).toBe(why);
  });

  it("yes for a row with no booking, which nothing here can judge", async () => {
    expect(await ask(null)).toBe(true);
  });
});
