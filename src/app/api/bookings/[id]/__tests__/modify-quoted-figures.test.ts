import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { EditPriceChangedError, unchangedPriceQuotedFigures } from "@/lib/edit-quoted-figures";

// #4924 (`INV-MOD-062`): the save door's half of "an edit settles only the
// figures the member was shown". The comparison itself is pinned by
// `booking-modify-quoted-figures.test.ts` and, against real writers, by
// `edit-quoted-figures.realdb.test.ts`; this pins what the route carries in and
// what a refusal looks like on the wire.

const h = vi.hoisted(() => ({
  auth: vi.fn(),
  requireActiveSessionUser: vi.fn(),
  authorizationRole: vi.fn(),
  modifyBookingBatch: vi.fn(),
  adminShiftBookingDates: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth: h.auth }));
vi.mock("@/lib/session-guards", () => ({
  requireActiveSessionUser: h.requireActiveSessionUser,
}));
vi.mock("@/lib/admin-permissions", () => ({
  bookingManagementAuthorizationRole: h.authorizationRole,
}));
vi.mock("@/lib/booking-batch-modification-service", () => ({
  modifyBookingBatch: h.modifyBookingBatch,
}));
vi.mock("@/lib/booking-date-modification-service", () => ({
  adminShiftBookingDates: h.adminShiftBookingDates,
}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/logger", () => ({
  default: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));

import { PUT } from "@/app/api/bookings/[id]/modify/route";

function req(body: unknown) {
  return new NextRequest("http://localhost/api/bookings/b1/modify", {
    method: "PUT",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
}

const params = Promise.resolve({ id: "b1" });
const previewed = {
  newFinalPriceCents: 30_000,
  priceDiffCents: -12_000,
  changeFeeCents: 0,
  netChargeCents: -12_000,
  unpaidAskOffsetCents: 0,
  refundOfferCents: 12_000,
  creditOfferCents: 12_000,
  appliedCreditGiveBackCents: 0,
  quotedRefundRoute: "CARD" as const,
};
const fresh = { ...previewed, changeFeeCents: 3_000, netChargeCents: -9_000 };

beforeEach(() => {
  vi.clearAllMocks();
  h.auth.mockResolvedValue({ user: { id: "u1" } });
  h.requireActiveSessionUser.mockResolvedValue(null);
  h.authorizationRole.mockReturnValue("USER");
  h.modifyBookingBatch.mockResolvedValue({ priceDiffCents: 4000, booking: { id: "b1", status: "PAID" } });
  h.adminShiftBookingDates.mockResolvedValue({ priceDiffCents: 0, booking: { id: "b1", status: "PAID" } });
});

describe("PUT /api/bookings/[id]/modify quoted figures (#4924)", () => {
  it("hands the previewed figures to the save and returns its result", async () => {
    const res = await PUT(req({ checkOut: "2026-08-03", quotedFigures: previewed }), { params });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ priceDiffCents: 4000, booking: { id: "b1", status: "PAID" } });
    expect(h.modifyBookingBatch.mock.calls[0]?.[0].input.quotedFigures).toEqual(previewed);
  });

  it("refuses a save without figures, as an out-of-date page sends none (#5238)", async () => {
    const res = await PUT(req({ checkOut: "2026-08-03" }), { params });

    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toEqual({
      code: "EDIT_FIGURES_REQUIRED",
      error: "This page is out of date. Reload it, check the price and save again.",
    });
    expect(h.modifyBookingBatch).not.toHaveBeenCalled();
    expect(h.adminShiftBookingDates).not.toHaveBeenCalled();
  });

  it("asks a page that previewed the price alone to reload, as the split is bound too (#5516)", async () => {
    const { newFinalPriceCents, priceDiffCents, changeFeeCents, netChargeCents } = previewed;
    const priceOnly = { newFinalPriceCents, priceDiffCents, changeFeeCents, netChargeCents };
    const res = await PUT(req({ checkOut: "2026-08-03", quotedFigures: priceOnly }), { params });

    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({ code: "EDIT_FIGURES_REQUIRED" });
    expect(h.modifyBookingBatch).not.toHaveBeenCalled();
  });

  it("refuses an admin date shift without figures too (#5238)", async () => {
    h.authorizationRole.mockReturnValue("ADMIN");
    const res = await PUT(req({ adminOverride: true, pricingMode: "shift", checkIn: "2026-09-12" }), { params });

    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({ code: "EDIT_FIGURES_REQUIRED" });
    expect(h.adminShiftBookingDates).not.toHaveBeenCalled();
  });

  it("answers a changed price with 409 EDIT_PRICE_CHANGED and the save's fresh figures", async () => {
    h.modifyBookingBatch.mockRejectedValue(new EditPriceChangedError(fresh));

    const res = await PUT(req({ checkOut: "2026-08-03", quotedFigures: previewed }), { params });

    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toEqual({
      code: "EDIT_PRICE_CHANGED",
      error: "The price changed since you previewed it. Review and save again.",
      figures: fresh,
    });
  });

  it("binds the admin date shift too", async () => {
    h.authorizationRole.mockReturnValue("ADMIN");
    const shiftFigures = unchangedPriceQuotedFigures(30_000);
    h.adminShiftBookingDates.mockRejectedValue(
      new EditPriceChangedError({ ...shiftFigures, newFinalPriceCents: 31_000 }),
    );

    const res = await PUT(
      req({ adminOverride: true, pricingMode: "shift", checkIn: "2026-09-12", quotedFigures: shiftFigures }),
      { params },
    );

    expect(h.adminShiftBookingDates.mock.calls[0]?.[0].input.quotedFigures).toEqual(shiftFigures);
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({ code: "EDIT_PRICE_CHANGED" });
  });

  it("refuses figures that are not integer cents before any save runs", async () => {
    const res = await PUT(
      req({ checkOut: "2026-08-03", quotedFigures: { ...previewed, changeFeeCents: 0.5 } }),
      { params },
    );

    expect(res.status).toBe(400);
    expect(h.modifyBookingBatch).not.toHaveBeenCalled();
  });

  it("refuses a split that is not integer cents before any save runs (#5516)", async () => {
    const res = await PUT(
      req({ checkOut: "2026-08-03", quotedFigures: { ...previewed, refundOfferCents: 0.5 } }),
      { params },
    );

    expect(res.status).toBe(400);
    expect(h.modifyBookingBatch).not.toHaveBeenCalled();
  });
});
