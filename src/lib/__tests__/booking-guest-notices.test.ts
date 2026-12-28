/**
 * ALP-1099: a member-guest or family notice goes out after the booking change it
 * reports is saved, so no step of one may throw. These cases break each step in
 * turn, on the module every door shares and on the two request-pipeline helpers
 * built on it. The doors themselves are driven, with a notifier that cannot be
 * loaded, in their own suites; `member-guest-add-call-sites.test.ts` keeps any
 * other module from loading a notifier.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  memberGuestLoads: vi.fn(),
  familyLoads: vi.fn(),
  sendAdded: vi.fn(),
  sendWithdrawn: vi.fn(),
  sendFamily: vi.fn(),
  loggerError: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/logger", () => ({
  default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: h.loggerError },
}));
vi.mock("@/lib/member-guest-consent-notifications", () => ({
  get sendMemberGuestAddNotifications() {
    h.memberGuestLoads();
    return h.sendAdded;
  },
  get sendMemberGuestWithdrawnNotifications() {
    h.memberGuestLoads();
    return h.sendWithdrawn;
  },
}));
vi.mock("@/lib/family-booking-add-notifications", () => ({
  get sendFamilyMemberBookingAddNotifications() {
    h.familyLoads();
    return h.sendFamily;
  },
}));

import {
  noticeEditWithdrawnMemberGuests,
  noticeFamilyMembersAdded,
  noticeMemberGuestRowsAdded,
  noticeMemberGuestsAdded,
  noticeMemberGuestsWithdrawn,
} from "@/lib/booking-guest-notices";
import { notifyMemberGuestsAfterApproval } from "@/lib/booking-request-approval-shared";
import { notifyMemberGuestsHoldReleased } from "@/lib/booking-request-shared";
import type { MemberGuestConsentWritePlanEntry } from "@/lib/member-guest-add-policy";

const lost = () => {
  throw new Error("module could not be loaded");
};
const ACTOR = { kind: "MEMBER" } as const;
const ROW = {
  bookingGuestId: "bg-1",
  targetMemberId: "m-1",
  notification: "ADDED_NOTICE",
} as const;
const ENTRIES: ReadonlyMap<string, MemberGuestConsentWritePlanEntry> = new Map([
  ["m-1", { targetMemberId: "m-1", notification: "ADDED_NOTICE" } as MemberGuestConsentWritePlanEntry],
]);
const SAVED = { id: "bk-1", guests: [{ id: "bg-1", memberId: "m-1" }] };

beforeEach(() => {
  for (const mock of Object.values(h)) mock.mockReset();
});

const rowsAdded = () => noticeMemberGuestRowsAdded({ bookingId: "bk-1", rows: [ROW], actor: ACTOR });
const matchedAdded = (booking = SAVED) =>
  noticeMemberGuestsAdded({ booking, entriesByMemberId: ENTRIES, actor: ACTOR });
const withdrawn = () =>
  noticeMemberGuestsWithdrawn({ bookingId: "bk-1", targetMemberIds: ["m-1"], context: "TAKEN_OFF" });
const familyAdded = (addedGuests: Array<{ memberId: string | null }> = SAVED.guests) =>
  noticeFamilyMembersAdded({
    bookingId: "bk-1",
    bookerMemberId: "m-owner",
    actorMemberId: "m-admin",
    addedGuests,
  });

const ADD_FAILURE = "Failed to dispatch member-guest add notifications";
const WITHDRAWN_FAILURE = "Failed to dispatch member-guest withdrawal notifications";
const FAMILY_FAILURE = "Failed to dispatch family booking-add notifications";

describe("a notice that breaks is logged and never thrown", () => {
  it.each<[string, () => void, () => Promise<void>, string]>([
    ["matched rows, notifier not loadable", () => h.memberGuestLoads.mockImplementation(lost), rowsAdded, ADD_FAILURE],
    ["matched rows, notifier throws", () => h.sendAdded.mockRejectedValue(new Error("read failed")), rowsAdded, ADD_FAILURE],
    ["saved guests, match fails", () => {}, () => matchedAdded({ id: "bk-1", guests: null as never }), ADD_FAILURE],
    ["saved guests, notifier not loadable", () => h.memberGuestLoads.mockImplementation(lost), matchedAdded, ADD_FAILURE],
    ["withdrawn, notifier not loadable", () => h.memberGuestLoads.mockImplementation(lost), withdrawn, WITHDRAWN_FAILURE],
    ["withdrawn, notifier throws", () => h.sendWithdrawn.mockRejectedValue(new Error("read failed")), withdrawn, WITHDRAWN_FAILURE],
    ["family, guest list unreadable", () => {}, () => familyAdded(null as never), FAMILY_FAILURE],
    ["family, notifier not loadable", () => h.familyLoads.mockImplementation(lost), familyAdded, FAMILY_FAILURE],
    ["family, notifier throws", () => h.sendFamily.mockRejectedValue(new Error("read failed")), familyAdded, FAMILY_FAILURE],
  ])("%s", async (_name, breakNotice, notice, message) => {
    breakNotice();

    await expect(notice()).resolves.toBeUndefined();

    expect(h.loggerError.mock.calls).toEqual([
      [{ err: expect.any(Error), bookingId: "bk-1" }, message],
    ]);
  });
});

describe("who is told, and when nothing is loaded", () => {
  it("hands each notifier the people the change affected", async () => {
    await matchedAdded();
    await withdrawn();
    await familyAdded([{ memberId: "m-1" }, { memberId: null }]);

    expect(h.sendAdded).toHaveBeenCalledExactlyOnceWith({ bookingId: "bk-1", rows: [ROW], actor: ACTOR });
    expect(h.sendWithdrawn).toHaveBeenCalledExactlyOnceWith({
      bookingId: "bk-1",
      targetMemberIds: ["m-1"],
      context: "TAKEN_OFF",
    });
    expect(h.sendFamily).toHaveBeenCalledExactlyOnceWith({
      bookingId: "bk-1",
      bookerMemberId: "m-owner",
      actorMemberId: "m-admin",
      addedMemberIds: ["m-1"],
    });
    expect(h.loggerError).not.toHaveBeenCalled();
  });

  it("tells each guest an edit took off in the words for what happened to them", async () => {
    await noticeEditWithdrawnMemberGuests({
      bookingId: "bk-1",
      withdrawn: [
        { targetMemberId: "m-1", context: "TAKEN_OFF" },
        { targetMemberId: "m-2", context: "REQUEST_CANCELLED" },
        { targetMemberId: "m-3", context: "TAKEN_OFF" },
      ],
    });
    expect(h.sendWithdrawn.mock.calls.map(([sent]) => sent)).toEqual([
      { bookingId: "bk-1", targetMemberIds: ["m-2"], context: "REQUEST_CANCELLED" },
      { bookingId: "bk-1", targetMemberIds: ["m-1", "m-3"], context: "TAKEN_OFF" },
    ]);
  });

  it("loads no notifier when nobody is owed a notice", async () => {
    await noticeMemberGuestRowsAdded({ bookingId: "bk-1", rows: [], actor: ACTOR });
    await noticeMemberGuestsAdded({ booking: SAVED, entriesByMemberId: new Map(), actor: ACTOR });
    await noticeMemberGuestsWithdrawn({ bookingId: "bk-1", targetMemberIds: [], context: "TAKEN_OFF" });
    await noticeEditWithdrawnMemberGuests({ bookingId: "bk-1", withdrawn: [] });
    await familyAdded([{ memberId: null }]);

    expect(h.memberGuestLoads).not.toHaveBeenCalled();
    expect(h.familyLoads).not.toHaveBeenCalled();
    expect(h.loggerError).not.toHaveBeenCalled();
  });
});

describe("notifyMemberGuestsAfterApproval", () => {
  const approve = () =>
    notifyMemberGuestsAfterApproval({
      conversion: {
        bookingId: "bk-1",
        memberGuestNotificationRows: [ROW],
        displacedMemberGuestIds: ["m-2"],
      },
      actor: ACTOR,
      bookingRequestId: "req-1",
      failureLogMessage: "after an approval",
    });

  it("logs each notice it could not prepare, saying which", async () => {
    h.memberGuestLoads.mockImplementation(lost);

    await expect(approve()).resolves.toBeUndefined();

    const line = { err: expect.any(Error), bookingId: "bk-1", bookingRequestId: "req-1" };
    expect(h.loggerError.mock.calls).toEqual([
      [{ ...line, notice: "added" }, "after an approval"],
      [{ ...line, notice: "withdrawn" }, "after an approval"],
    ]);
  });

  it("still tells the people taken off when the added notice fails", async () => {
    h.sendAdded.mockRejectedValue(new Error("read failed"));

    await approve();

    expect(h.sendWithdrawn).toHaveBeenCalledExactlyOnceWith({
      bookingId: "bk-1",
      targetMemberIds: ["m-2"],
      context: "BOOKING_REQUEST_REPLACED",
    });
    expect(h.loggerError).toHaveBeenCalledTimes(1);
  });
});

it("notifyMemberGuestsHoldReleased logs a notice it could not prepare", async () => {
  h.memberGuestLoads.mockImplementation(lost);

  await expect(
    notifyMemberGuestsHoldReleased({
      bookingId: "bk-1",
      targetMemberIds: ["m-1"],
      logContext: { bookingRequestId: "req-1" },
    }),
  ).resolves.toBeUndefined();

  expect(h.loggerError.mock.calls).toEqual([
    [
      { err: expect.any(Error), bookingId: "bk-1", bookingRequestId: "req-1" },
      "Failed to dispatch member-guest withdrawal notifications for a released hold",
    ],
  ]);
});
