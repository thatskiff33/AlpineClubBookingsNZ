/**
 * ALP-1376 (`INV-PAY-194`): what the two notices of a lodge-full cancellation say
 * about the money and about whose place it was, as things stand when each is sent;
 * the keyed delivery and the sweep's own steps over an in-memory table; and the
 * fallbacks no database case reaches: a payload nobody can read, and a
 * cancellation that could not be keyed. The doors, the figures against the real
 * money and the sweep are in `lodge-full-cancellation-notices.realdb.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createOwedNoticeStore } from "./support/owed-notice-store";

const mocks = vi.hoisted(() => ({ cardRefund: vi.fn(), member: vi.fn(), officers: vi.fn(), booking: vi.fn(), emailRow: vi.fn(), createMany: vi.fn(), outcome: vi.fn(), pastCutoff: vi.fn(), unsent: vi.fn() }));
const owed = vi.hoisted(() => ({ store: null as unknown as ReturnType<typeof import("./support/owed-notice-store").createOwedNoticeStore> }));
vi.mock("@/lib/prisma", () => ({ prisma: { get owedNotice() { return owed.store.delegate; }, booking: { findUnique: mocks.booking }, emailLog: { findUnique: mocks.emailRow } } }));
vi.mock("@/lib/cancel-card-refund-shortfall-status", () => ({ readCancelledCardRefund: mocks.cardRefund }));
vi.mock("@/lib/email/lodge-full-cancelled", () => ({ sendBookingLodgeFullCancelledEmail: mocks.member, sendAdminLodgeFullBookingCancelledAlert: mocks.officers }));
vi.mock("@/lib/owed-notice/member-email", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/owed-notice/member-email")),
  owedMemberEmailOutcome: mocks.outcome,
  owedMemberEmailPastCutoff: mocks.pastCutoff,
}));
vi.mock("@/lib/booking-notice-unsent-alert", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/booking-notice-unsent-alert")),
  alertOfficersBookingNoticeUnsent: mocks.unsent,
}));
vi.mock("@/lib/club-format-server", async () => ({ clubFormatValues: async () => (await import("./support/club-format-fixture")).CLUB_FORMAT_TEST }));
vi.mock("@/lib/club-time-zone-runtime", () => ({ readClubTimeZoneOutsideRequest: async () => "Pacific/Auckland" }));

import type { Prisma } from "@prisma/client";

import { lodgeFullGoingBack, lodgeFullRefundMessage, type LodgeFullCancellationFigures } from "@/lib/lodge-full-cancellation-figures";
import { deliverLodgeFullNotices, LODGE_FULL_NOTICE_DELIVERERS, lodgeFullCancelledEmailStillWanted, recordLodgeFullNoticesOwed } from "@/lib/lodge-full-cancellation-notices";
import { formatCents } from "@/lib/utils";
import { owedNoticeTableSource, sweepOwedNotice, type OwedNoticeDeliverer } from "@/lib/owed-notice/deliver";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const money = (cents: number) => formatCents(cents, CLUB_FORMAT_TEST);
const AT = new Date("2026-06-30T00:00:00.000Z");
const CARD: LodgeFullCancellationFigures = { method: "card_pending", refundCents: 30_000, checkCents: 6_000, creditRestoredCents: 0 };
const BOOKING = {
  id: "bk", status: "CANCELLED", deletedAt: null, lodgeId: "lodge", checkIn: new Date("2026-09-01"), checkOut: new Date("2026-09-04"), finalPriceCents: 30_000,
  memberId: "mem", parentBookingId: null, parentBooking: null as object | null, groupBookingJoin: null as object | null, member: { firstName: "Sam", lastName: "Member", email: "sam@example.org", canLogin: true }, organisation: null, guests: [{ id: "g" }],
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
  owed.store = createOwedNoticeStore();
  mocks.outcome.mockResolvedValue("settled");
  mocks.pastCutoff.mockResolvedValue("settled");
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
    ["taken, then failed later", { cardRefundState: "settled", cardRefundFailedLater: [{ amountCents: 24_000, state: "stalled" }] }],
    ["not on record", {}],
  ])("%s: all of it is to check, and nothing is said to be on its way", async (_name, standing) => {
    mocks.cardRefund.mockResolvedValue(standing);
    const figures = await sentWith({ ...CARD });
    expect(figures).toEqual({ ...CARD, checkCents: 30_000 });
    expect(lodgeFullRefundMessage(figures, money)).toBe("The club will be in touch about the $300.00 refund.");
    expect(lodgeFullGoingBack(figures, money)).toBe("$300.00 for the club to check");
  });

  const on = (state: string, amountCents: number, more = {}) => ({ state, amountCents, ...more });
  it.each([
    ["paid back another way in full", { cardRefundState: "paid-another-way", cardRefundClose: { paidBackCents: 24_000, unpaidCents: 0, madeCents: 0 } },
      "$240.00 could not go back to your card and was paid back to you another way; the club will be in touch about the remaining $60.00.", "$240.00 already paid back another way, $60.00 for the club to check"],
    ["closed that way by an older record with no figures", { cardRefundState: "paid-another-way" },
      "$240.00 could not go back to your card and was paid back to you another way; the club will be in touch about the remaining $60.00.", "$240.00 already paid back another way, $60.00 for the club to check"],
    ["part made, part paid back another way, part closed", { cardRefundState: "paid-another-way", cardRefundClose: { paidBackCents: 8_000, unpaidCents: 6_000, madeCents: 10_000 } },
      "$100.00 is on its way to your original payment method; $80.00 could not go back to your card and was paid back to you another way; the club checked the remaining $60.00 and closed it; the club will be in touch about the remaining $60.00.",
      "$100.00 to the card, $80.00 already paid back another way, $60.00 checked and closed, $60.00 for the club to check"],
    ["part paid back another way, the rest still owed", { cardRefundState: "paid-another-way", cardRefundClose: { paidBackCents: 8_000, unpaidCents: 0, madeCents: 0, stillOwed: on("stalled", 16_000) } },
      "$80.00 could not go back to your card and was paid back to you another way; the club will be in touch about the remaining $220.00.", "$80.00 already paid back another way, $220.00 for the club to check"],
    ["taken, failed later, then paid back another way", { cardRefundState: "settled", cardRefundFailedLater: [on("paid-another-way", 24_000, { paidBackCents: 24_000 })] },
      "$240.00 could not go back to your card and was paid back to you another way; the club will be in touch about the remaining $60.00.", "$240.00 already paid back another way, $60.00 for the club to check"],
    ["taken, then a part failed later and is stuck", { cardRefundState: "settled", cardRefundFailedLater: [on("stalled", 4_000)] },
      "A refund of $200.00 is on its way to your original payment method, and the club will be in touch about the remaining $100.00.", "$200.00 to the card, $100.00 for the club to check"],
    ["taken, failed later and being sent again", { cardRefundState: "settled", cardRefundFailedLater: [on("on-its-way", 24_000)] },
      "A refund of $240.00 is on its way to your original payment method, and the club will be in touch about the remaining $60.00.", "$240.00 to the card, $60.00 for the club to check"],
  ])("%s: each part says where it is", async (_name, standing, toMember, toOfficers) => {
    mocks.cardRefund.mockResolvedValue(standing);
    const figures = await sentWith({ ...CARD });
    expect(lodgeFullRefundMessage(figures, money)).toBe(toMember);
    expect(lodgeFullGoingBack(figures, money)).toBe(toOfficers);
  });

  it("is not looked up for a bank transfer", async () => {
    const credit: LodgeFullCancellationFigures = { method: "credit", refundCents: 12_000, checkCents: 0, creditRestoredCents: 500 };
    expect(await sentWith({ ...credit })).toEqual(credit);
    expect(mocks.cardRefund).not.toHaveBeenCalled();
  });
});

it("an organisation's bank transfer goes back by hand", () => {
  const figures: LodgeFullCancellationFigures = { method: "manual", refundCents: 30_000, checkCents: 0, creditRestoredCents: 0 };
  expect(lodgeFullRefundMessage(figures, money)).toContain("The club will arrange your refund of $300.00 directly");
  expect(lodgeFullGoingBack(figures, money)).toBe("$300.00 for the club to refund by hand");
});

it.each([
  ["none", null],
  ["a method this release does not know", { ...CARD, method: "voucher" }],
  ["a missing figure", { method: "credit", refundCents: 100 }],
  ["a figure that is not whole cents", { ...CARD, refundCents: 1.5 }],
])("a payload that cannot be read (%s) names no figure", async (_name, payload) => {
  const figures = await sentWith(payload as Prisma.JsonValue);
  expect(lodgeFullRefundMessage(figures, money)).toBe("The club will check your bank transfer for this booking and will be in touch about any refund.");
  expect(lodgeFullGoingBack(figures, money)).toBe("The bank transfer is for the club to check");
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

describe("whose place was cancelled", () => {
  const own = (status: string, more = {}) => ({ id: "own", memberId: "mem", status, deletedAt: null, ...more });
  it.each([
    ["the member's own booking", null, null, "whole"],
    ["guests of a paid own half", own("PAID"), null, "guests-own-confirmed"],
    ["guests of a confirmed own half", own("CONFIRMED"), null, "guests-own-confirmed"],
    ["guests of an unpaid own half", own("PAYMENT_PENDING"), null, "guests-own-unsettled"],
    ["guests of a cancelled own half", own("CANCELLED"), null, "whole"],
    ["guests of a bumped own half", own("BUMPED"), null, "whole"],
    ["guests of a deleted own half", own("PAID", { deletedAt: AT }), null, "whole"],
    ["a joiner of another member's group", own("PAID", { memberId: "organiser" }), { id: "join" }, "whole"],
    ["a joiner since merged into the organiser", own("PAID"), { id: "join" }, "whole"],
  ])("%s: %s", async (_name, parentBooking, groupBookingJoin, place) => {
    const booking = { ...BOOKING, parentBookingId: parentBooking && "own", parentBooking, groupBookingJoin };
    mocks.outcome.mockImplementation(async ({ alertOfficers }) => alertOfficers());
    mocks.unsent.mockResolvedValue("settled");
    for (const deliverer of LODGE_FULL_NOTICE_DELIVERERS) {
      await deliverer.deliver({ booking: booking as never, format: CLUB_FORMAT_TEST, zone: "Pacific/Auckland" as never }, { id: "m", kind: deliverer.kind, subjectId: "bk", eventAt: AT, variant: null, payload: { ...CARD } }, { job: "test", now: AT, idempotencyKey: "bk:1" });
    }
    expect(mocks.member.mock.calls[0]![0].place).toBe(place);
    expect(mocks.officers.mock.calls[0]![0].place).toBe(place);
    expect(mocks.unsent.mock.calls[0]![1]).toBe(place === "whole" ? "lodge-full-cancelled" : "lodge-full-guests-cancelled");
  });

  it.each([
    ["still stands", own("PAID"), true],
    ["was cancelled since", own("CANCELLED"), "the member's own booking is no longer confirmed"],
  ])("a failed copy saying the own half remains confirmed, when it %s", async (_name, parentBooking, wanted) => {
    mocks.booking.mockResolvedValue({ ...BOOKING, parentBookingId: "own", parentBooking });
    mocks.emailRow.mockResolvedValue({ htmlBody: "<p>your own booking is unaffected and remains confirmed.</p>", bookingRetryHtmlBody: null });
    expect(await lodgeFullCancelledEmailStillWanted({ id: "row", bookingId: "bk", reportedSuppressionId: null, reportedBlockLiftCount: null, createdAt: AT })).toBe(wanted);
  });
});

describe("the recorded notices", () => {
  const MINUTE = 60_000;
  const record = () => recordLodgeFullNoticesOwed({ owedNotice: owed.store.delegate } as never, { bookingId: "bk", figures: CARD });
  /** One sweep, `minutes` after the cancel: what became of each notice due, the member's first. */
  async function sweep(minutes: number) {
    const now = new Date(Date.now() + minutes * MINUTE);
    const outcomes: string[] = [];
    for (const deliverer of LODGE_FULL_NOTICE_DELIVERERS as readonly OwedNoticeDeliverer[]) {
      const dueBefore = new Date(now.getTime() - deliverer.sweepAfterMs);
      for (const ref of await owedNoticeTableSource.listDue(deliverer, { dueBefore, now })) outcomes.push(await sweepOwedNotice(deliverer, ref, dueBefore, now, "test"));
    }
    return outcomes;
  }

  it("are sent once after the cancel, the member's by its key, and cleared", async () => {
    const recorded = await record();
    expect(recorded.recorded).toBe(true);
    expect(owed.store.rows.size).toBe(2);
    await deliverLodgeFullNotices(recorded, CLUB_FORMAT_TEST);
    expect(mocks.member).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ idempotencyKey: `bk:${recorded.cancelledAt.getTime()}` }), CLUB_FORMAT_TEST);
    expect(mocks.officers).toHaveBeenCalledOnce();
    expect(owed.store.rows.size).toBe(0);
    await deliverLodgeFullNotices(recorded, CLUB_FORMAT_TEST);
    expect(mocks.member).toHaveBeenCalledOnce();
  });

  it("wait half an hour for a sweep, which reads the booking again and sends each", async () => {
    await record();
    expect(await sweep(29)).toEqual([]);
    expect(await sweep(31)).toEqual(["delivered", "delivered"]);
    expect(mocks.member).toHaveBeenCalledOnce();
    expect(mocks.officers).toHaveBeenCalledOnce();
    expect(owed.store.rows.size).toBe(0);
  });

  it.each([
    ["is gone", null],
    ["was deleted", { ...BOOKING, deletedAt: AT }],
    ["was put right", { ...BOOKING, status: "PAID" }],
  ])("are cleared unsent when the booking %s", async (_name, booking) => {
    await record();
    mocks.booking.mockResolvedValue(booking);
    expect(await sweep(31)).toEqual(["cleared", "cleared"]);
    expect(mocks.member).not.toHaveBeenCalled();
    expect(mocks.officers).not.toHaveBeenCalled();
  });

  it("past the end of the check-out day, the member's asks whether the officers must be told, and theirs still goes", async () => {
    await record();
    mocks.booking.mockResolvedValue({ ...BOOKING, checkOut: new Date("2026-06-30") });
    mocks.pastCutoff.mockImplementation(async ({ alertOfficers }) => alertOfficers());
    mocks.unsent.mockResolvedValue("settled");
    expect(await sweep(31)).toEqual(["expired", "delivered"]);
    expect(mocks.member).not.toHaveBeenCalled();
    expect(mocks.unsent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ subjectId: "bk" }), "lodge-full-cancelled", expect.objectContaining({ id: "bk" }));
    expect(mocks.officers).toHaveBeenCalledOnce();
  });

  it("past seven days neither goes", async () => {
    await record();
    expect(await sweep(8 * 24 * 60)).toEqual(["expired", "expired"]);
    expect(mocks.member).not.toHaveBeenCalled();
    expect(mocks.officers).not.toHaveBeenCalled();
    expect(mocks.pastCutoff).toHaveBeenCalledOnce();
  });
});
