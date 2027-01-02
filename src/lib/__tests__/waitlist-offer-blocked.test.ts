/**
 * ALP-1327 (`INV-CAP-046`): what a waiting member and an officer are told about
 * lodges the offer pass would skip. The rule itself is real here; only the rows
 * are doubles. `waitlist-stay-refusal.realdb.test.ts` compares the notes with
 * what the pass then does.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  booking: { findMany: vi.fn() },
  waitlistMinimumStayPolicy: { findMany: vi.fn() },
  minimumStayPolicy: { findMany: vi.fn() },
  // Only the paid-up cases below reach these four.
  member: { findMany: vi.fn() },
  memberSubscription: { findMany: vi.fn() },
  seasonalMembershipAssignment: { findMany: vi.fn() },
  membershipType: { findMany: vi.fn() },
  membershipLockoutSettings: { findUnique: vi.fn() },
  ageTierSetting: { findMany: vi.fn() },
}));
const club = vi.hoisted(() => ({ mode: "NO_BLOCK" }));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/member-subscription-eligibility", () => ({ peekSubscriptionLockoutMode: async () => club.mode }));
vi.mock("@/lib/financial-year-server", () => ({ clubFinancialYearEndMonth: async () => 3 }));
const guestPolicy = vi.hoisted(() => ({ approvalRequired: true, membersCanAnswer: true }));
vi.mock("@/lib/member-guest-add-policy", () => ({ loadMemberGuestReplacementPolicy: async () => guestPolicy }));

import { waitlistBlockedLodges, waitlistOfferBlocked, type WaitlistOfferBlockEntry } from "@/lib/waitlist-offer-blocked";

const day = (date: string) => new Date(`${date}T00:00:00.000Z`);
const TODAY = day("2026-07-01");
const A = { id: "a", name: "Lodge A", active: true };
const B = { id: "b", name: "Lodge B", active: true };
const C = { id: "c", name: "Lodge C", active: true };

function entry(change: Partial<WaitlistOfferBlockEntry> = {}): WaitlistOfferBlockEntry {
  return {
    id: "sam", status: "WAITLISTED", memberId: "member-sam", createdById: null,
    checkIn: day("2026-09-01"), checkOut: day("2026-09-03"), waitlistRequestedCheckIn: null,
    guests: [{
      stayStart: day("2026-09-01"), stayEnd: day("2026-09-03"), isMember: true, memberId: "member-sam", consentStatus: null,
      nights: [{ stayDate: day("2026-09-01") }, { stayDate: day("2026-09-02") }],
    }] as WaitlistOfferBlockEntry["guests"],
    ...change,
  };
}
function waitingAt(lodge: typeof A, alternates: (typeof A)[] = [], promoRedemptions: { id: string }[] = []) {
  db.booking.findMany.mockResolvedValue([
    { id: "sam", lodge, waitlistAlternateLodges: alternates.map((other) => ({ lodge: other })), promoRedemptions },
  ]);
}
/** Everyone on the members table, with the season's paid rows for those named. */
function paidUp(...memberIds: string[]) {
  club.mode = "NON_MEMBER_PRICING";
  db.member.findMany.mockImplementation(async ({ where }: { where: { id: { in: string[] } } }) =>
    where.id.in.map((id) => ({ id, role: "USER", ageTier: "ADULT", dateOfBirth: day("1980-01-01"), active: true, cancelledAt: null, archivedAt: null })));
  db.memberSubscription.findMany.mockResolvedValue(memberIds.map((memberId) => ({ memberId, status: "PAID", chargeCoverage: [], ageUpAdjustments: [] })));
}
function threeNightsAt(...lodgeIds: string[]) {
  db.minimumStayPolicy.findMany.mockResolvedValue(lodgeIds.map((lodgeId) => ({
    id: `rule-${lodgeId}`, name: "Three nights", lodgeId, active: true, version: 1, minimumNights: 3,
    startDate: day("2026-08-01"), endDate: day("2026-10-31"), triggerDays: [0, 1, 2, 3, 4, 5, 6],
  })));
}
const notes = async (change?: Partial<WaitlistOfferBlockEntry>, today = TODAY) =>
  (await waitlistOfferBlocked([entry(change)], today)).get("sam");

describe("waitlistOfferBlocked", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    club.mode = "NO_BLOCK";
    for (const model of Object.values(db)) if ("findMany" in model) model.findMany.mockResolvedValue([]);
    db.membershipLockoutSettings.findUnique.mockResolvedValue(null);
    threeNightsAt("b");
    waitingAt(A, [B, C]);
  });

  it("names only the lodge the stay is too short for, and says another is still open", async () => {
    expect(await notes()).toEqual({ reasons: ["Lodge B: this stay is shorter than the lodge’s minimum stay."], otherLodgeOpen: true });
  });

  it("gives the longest minimum the stay falls short of, whichever rule comes first", async () => {
    const rule = (id: string, lodgeId: string, minimumNights: number) => ({
      id, name: id, lodgeId, active: true, version: 1, minimumNights,
      startDate: day("2026-08-01"), endDate: day("2026-10-31"), triggerDays: [0, 1, 2, 3, 4, 5, 6],
    });
    db.minimumStayPolicy.findMany.mockResolvedValue([rule("1", "b", 5), rule("2", "b", 3), rule("3", "c", 3), rule("4", "c", 5)]);
    const blocked = (await waitlistBlockedLodges([entry()], TODAY)).get("sam");
    expect(blocked?.lodges.map(({ rule: refused }) => refused)).toEqual([
      { code: "MINIMUM_STAY", minimumNights: 5 }, { code: "MINIMUM_STAY", minimumNights: 5 },
    ]);
  });

  it("says no other lodge is open when every one is blocked", async () => {
    threeNightsAt("a", "b", "c");
    expect(await notes()).toMatchObject({ reasons: [expect.any(String), expect.any(String), expect.any(String)], otherLodgeOpen: false });
  });

  it("clears once the rule is lifted", async () => {
    expect(await notes()).toBeDefined();
    threeNightsAt();
    expect(await notes()).toBeUndefined();
  });

  it("keeps an officer's short stay at the lodge they booked, and not elsewhere", async () => {
    threeNightsAt("a", "b");
    expect((await notes({ createdById: "officer" }))?.reasons).toEqual([expect.stringMatching(/^Lodge B:/)]);
  });

  it("leaves out a closed lodge, and other lodges for an entry that can only be offered its own", async () => {
    waitingAt(A, [{ ...B, active: false }]);
    expect(await notes()).toBeUndefined();
    waitingAt(A, [B], [{ id: "promo" }]);
    expect(await notes()).toBeUndefined();
  });

  it("holds out no other lodge to a party whose agreed member could not be asked again there", async () => {
    threeNightsAt("a");
    const agreed = { guests: [...entry().guests, { ...entry().guests[0]!, memberId: "member-pat", consentStatus: "CONFIRMED" as const }] };
    expect(await notes(agreed)).toMatchObject({ otherLodgeOpen: true });
    guestPolicy.membersCanAnswer = false;
    try {
      expect(await notes(agreed)).toEqual({ reasons: [expect.stringMatching(/^Lodge A:/)], otherLodgeOpen: false });
    } finally {
      guestPolicy.membersCanAnswer = true;
    }
  });

  it("counts the nights the lodge's own setting says once a night has passed", async () => {
    const three = {
      checkOut: day("2026-09-04"),
      guests: [{ ...entry().guests[0]!, stayEnd: day("2026-09-04"), nights: ["2026-09-01", "2026-09-02", "2026-09-03"].map((night) => ({ stayDate: day(night) })) }],
    };
    expect(await notes(three, day("2026-09-02"))).toBeUndefined();
    db.waitlistMinimumStayPolicy.findMany.mockResolvedValue([{ scopeKey: "b", basis: "NIGHTS_LEFT" }]);
    expect((await notes(three, day("2026-09-02")))?.reasons).toEqual([expect.stringMatching(/^Lodge B:/)]);
  });

  it("says an invited member does not count yet, only at the lodge that would ask them again", async () => {
    threeNightsAt();
    waitingAt(A, [B]);
    paidUp("member-pat");
    const withPat = { guests: [...entry().guests, { ...entry().guests[0]!, memberId: "member-pat", consentStatus: "CONFIRMED" as const }] };
    expect(await notes(withPat)).toEqual({
      reasons: ["Lodge B: this booking needs a paid-up adult member staying with the party. An invited member does not count until they agree to stay at this lodge."],
      otherLodgeOpen: true,
    });
    expect((await notes())?.reasons).toEqual([
      "Lodge A: this booking needs a paid-up adult member staying with the party.",
      "Lodge B: this booking needs a paid-up adult member staying with the party.",
    ]);
  });

  it("reads who is paid up once for the page, however many entries and lodges it judges", async () => {
    threeNightsAt();
    paidUp();
    const readsFor = async (ids: string[], alternates: (typeof A)[]) => {
      vi.clearAllMocks();
      db.booking.findMany.mockResolvedValue(ids.map((id) => (
        { id, lodge: A, waitlistAlternateLodges: alternates.map((lodge) => ({ lodge })), promoRedemptions: [] })));
      const blocks = await waitlistOfferBlocked(ids.map((id) => entry({ id, memberId: `member-${id}` })), TODAY);
      expect([...blocks.values()].map(({ reasons }) => reasons.length)).toEqual(ids.map(() => 1 + alternates.length));
      return Object.entries(db).map(([model, methods]) => [model, ...Object.values(methods).map((method) => method.mock.calls.length)]);
    };
    await readsFor(["sam"], []); // The age tiers' own five-minute cache may fill here.
    const one = await readsFor(["sam"], []);
    expect(await readsFor(["sam", "pat", "gus"], [B, C])).toEqual(one);
    expect(db.memberSubscription.findMany).toHaveBeenCalledTimes(1);
    expect(db.minimumStayPolicy.findMany).toHaveBeenCalledTimes(1);
  });

  it("reads each club setting once however many entries are waiting, and nothing when none is", async () => {
    await waitlistOfferBlocked([entry(), entry({ id: "pat" })], TODAY);
    expect(db.minimumStayPolicy.findMany).toHaveBeenCalledTimes(1);
    expect(db.waitlistMinimumStayPolicy.findMany).toHaveBeenCalledTimes(1);
    vi.clearAllMocks();
    expect(await notes({ status: "WAITLIST_OFFERED" })).toBeUndefined();
    expect(db.booking.findMany).not.toHaveBeenCalled();
  });
});
