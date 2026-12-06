import { beforeEach, describe, expect, it, vi } from "vitest";

// The Fees-page fill is for a club whose currency is the central server's
// only (ALP-877). The fill's own behaviour is in other-lodge-fees-sync.test.ts;
// here only the currency guard, with the club's currency switched per test.
const mocks = vi.hoisted(() => ({
  currency: "NZD",
  loadServerNzSettings: vi.fn(),
  membershipTypeFindUnique: vi.fn(),
  otherLodgeFindUnique: vi.fn(),
  otherLodgeUpdateMany: vi.fn(),
  seasonFindMany: vi.fn(),
  resolveLocalLodgeForCentralId: vi.fn(),
  createAuditLog: vi.fn(),
  today: vi.fn(),
}));

vi.mock("@/lib/club-format-server", () => ({
  clubFormatValues: async () => ({ currencyCode: mocks.currency, locale: "en-NZ" }),
}));
vi.mock("@/lib/servernz-settings", () => ({ loadServerNzSettings: mocks.loadServerNzSettings }));
vi.mock("@/lib/central-lodge-link", () => ({ resolveLocalLodgeForCentralId: mocks.resolveLocalLodgeForCentralId }));
vi.mock("@/lib/audit", () => ({ createAuditLog: mocks.createAuditLog }));
vi.mock("@/lib/club-time/server", () => ({ clubTodayDateOnlyInstant: mocks.today }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    membershipType: { findUnique: mocks.membershipTypeFindUnique },
    otherLodge: { findUnique: mocks.otherLodgeFindUnique, updateMany: mocks.otherLodgeUpdateMany },
    season: { findMany: mocks.seasonFindMany },
  },
}));

import {
  FEES_FILL_PROBLEM_TEXT,
  otherLodgeFeesProblem,
  syncOwnOtherLodgesFromFees,
} from "@/lib/other-lodge-fees-sync";
import { FEES_FILL_NOT_NZD_TEXT } from "@/lib/servernz-rate";

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const NM = "type-non-member";
const owned = [{ id: "c-1", name: "Waiopehu Hut" }];

// A lodge whose stored winter adult rate differs from the Fees page's, so a
// fill WOULD write: not writing is the guard's doing.
const stored = {
  id: "ol-1",
  name: "Waiopehu Hut",
  hiddenAt: null,
  ratesFromFees: true,
  updatedAt: day("2026-10-01"),
  winterRateAdultCents: 1,
};
const winter = {
  type: "WINTER",
  startDate: day("2026-06-01"),
  endDate: day("2026-09-30"),
  membershipTypeRates: [{ membershipTypeId: NM, ageTier: "ADULT", pricePerNightCents: 4500 }],
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.currency = "NZD";
  mocks.loadServerNzSettings.mockResolvedValue({ otherLodgesOwnedLodges: owned });
  mocks.membershipTypeFindUnique.mockResolvedValue({ id: NM });
  mocks.otherLodgeFindUnique.mockResolvedValue(stored);
  mocks.otherLodgeUpdateMany.mockResolvedValue({ count: 1 });
  mocks.resolveLocalLodgeForCentralId.mockResolvedValue("lodge-1");
  mocks.today.mockResolvedValue(day("2026-07-01"));
  mocks.seasonFindMany.mockResolvedValue([winter]);
});

describe("the Fees-page fill by the club's currency (ALP-877)", () => {
  it("fills an NZD club as before", async () => {
    expect(await syncOwnOtherLodgesFromFees("upload")).toEqual([
      { otherLodgeId: "ol-1", name: "Waiopehu Hut", problem: null, changed: true },
    ]);
    expect(mocks.otherLodgeUpdateMany).toHaveBeenCalledTimes(1);
  });

  it("does not fill a euro club, even with its switch stored on, and says why", async () => {
    mocks.currency = "EUR";
    expect(await syncOwnOtherLodgesFromFees("upload")).toEqual([
      { otherLodgeId: "ol-1", name: "Waiopehu Hut", problem: "currency-not-nzd", changed: false },
    ]);
    expect(mocks.otherLodgeUpdateMany).not.toHaveBeenCalled();
    expect(mocks.createAuditLog).not.toHaveBeenCalled();
    // Refused before any Fees page read, so no figure of the club's currency is looked at.
    expect(mocks.seasonFindMany).not.toHaveBeenCalled();
  });

  it("gives the reason in words an officer can read", () => {
    expect(FEES_FILL_PROBLEM_TEXT["currency-not-nzd"]).toBe(FEES_FILL_NOT_NZD_TEXT);
    expect(FEES_FILL_NOT_NZD_TEXT).toBe(
      "The Fees-page fill is only for clubs whose currency is NZD: the central server takes New Zealand dollars, so enter this lodge's rates in NZD by hand.",
    );
  });

  it("shows that reason beside the switch for a euro club, and none for an NZD club", async () => {
    expect(await otherLodgeFeesProblem({ centralId: "c-1", ratesFromFees: true }, owned)).toBeNull();
    mocks.currency = "EUR";
    expect(await otherLodgeFeesProblem({ centralId: "c-1", ratesFromFees: true }, owned)).toBe(FEES_FILL_NOT_NZD_TEXT);
    // Switch off: nothing to explain.
    expect(await otherLodgeFeesProblem({ centralId: "c-1", ratesFromFees: false }, owned)).toBeNull();
  });
});
