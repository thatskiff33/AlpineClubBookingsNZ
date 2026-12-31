import { beforeEach, describe, expect, it, vi } from "vitest";

// The ledger credit is the one part of the figure that is a query.
const { deriveBookingAppliedCreditCents } = vi.hoisted(() => ({
  deriveBookingAppliedCreditCents: vi.fn(),
}));
vi.mock("@/lib/member-credit", () => ({ deriveBookingAppliedCreditCents }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import {
  DASHBOARD_PAYMENT_ASK_WHERE,
  loadDashboardPaymentSnapshots,
  summarizeMemberPaymentOwed,
  type DashboardPaymentRow,
} from "../member-dashboard";

describe("summarizeMemberPaymentOwed", () => {
  it("adds outstanding initial and additional booking payments", () => {
    const summary = summarizeMemberPaymentOwed([
      {
        id: "booking-1",
        status: "CONFIRMED",
        amountDueCents: 12000,
        payment: null,
      },
      {
        id: "booking-2",
        status: "PAID",
        amountDueCents: 9000,
        payment: {
          status: "SUCCEEDED",
          additionalAmountCents: 3000,
          additionalPaymentStatus: "PENDING",
        },
      },
      {
        id: "booking-3",
        status: "CONFIRMED",
        amountDueCents: 8000,
        payment: {
          status: "PENDING",
          additionalAmountCents: 1000,
          additionalPaymentStatus: "PENDING",
        },
      },
    ]);

    expect(summary).toEqual({
      bookingIds: ["booking-1", "booking-2", "booking-3"],
      totalCents: 24000,
    });
  });

  it("ignores bookings without any actionable amount due", () => {
    const summary = summarizeMemberPaymentOwed([
      {
        id: "booking-1",
        status: "PENDING",
        amountDueCents: 7000,
        payment: {
          status: "PENDING",
          additionalAmountCents: 0,
          additionalPaymentStatus: null,
        },
      },
      {
        id: "booking-2",
        status: "CONFIRMED",
        amountDueCents: 7000,
        payment: {
          status: "SUCCEEDED",
          additionalAmountCents: 0,
          additionalPaymentStatus: null,
        },
      },
      {
        id: "booking-3",
        status: "PAID",
        amountDueCents: 7000,
        payment: {
          status: "SUCCEEDED",
          additionalAmountCents: 2000,
          additionalPaymentStatus: "SUCCEEDED",
        },
      },
    ]);

    expect(summary).toEqual({
      bookingIds: [],
      totalCents: 0,
    });
  });

  it("names the booking an outstanding additional ask leaves owing, and not a settled one", () => {
    const ask = (id: string, additionalPaymentStatus: string) => ({
      id,
      status: "PAID",
      amountDueCents: 0,
      payment: {
        status: "SUCCEEDED",
        additionalAmountCents: 3500,
        additionalPaymentStatus,
      },
    });

    expect(
      summarizeMemberPaymentOwed([
        ask("booking-owed", "PENDING"),
        ask("booking-settled", "SUCCEEDED"),
      ]).bookingIds,
    ).toEqual(["booking-owed"]);
  });

  it("does not treat zero-dollar unpaid bookings as payment-owed targets", () => {
    const booking = {
      id: "booking-zero",
      status: "CONFIRMED",
      amountDueCents: 0,
      payment: null,
    };

    expect(summarizeMemberPaymentOwed([booking])).toEqual({
      bookingIds: [],
      totalCents: 0,
    });
  });
});

// #4944 (`INV-PAY-119`): the card quotes what the booking page's Amount due
// quotes - the one read's floored figure - not the bare price.
describe("loadDashboardPaymentSnapshots", () => {
  const unpaid = (overrides: Partial<DashboardPaymentRow> = {}): DashboardPaymentRow => ({
    id: "booking-1",
    status: "PAYMENT_PENDING",
    finalPriceCents: 30000,
    requiresAdminReview: false,
    adminReviewStatus: null,
    hasNonMembers: false,
    organiserSettled: false,
    payment: null,
    ...overrides,
  });

  beforeEach(() => {
    deriveBookingAppliedCreditCents.mockReset();
  });

  it("nets the credit applied to a $300 booking to $200", async () => {
    deriveBookingAppliedCreditCents.mockResolvedValue(10000);
    const row = unpaid();

    const snapshots = await loadDashboardPaymentSnapshots([row]);

    expect(deriveBookingAppliedCreditCents).toHaveBeenCalledWith("booking-1", expect.anything());
    expect(summarizeMemberPaymentOwed(snapshots)).toEqual({
      bookingIds: ["booking-1"],
      totalCents: 20000,
    });
  });

  // ALP-1276 (`INV-MOD-013`): the pay doors refuse it, so the card does not ask for it.
  it("leaves out a booking an open review keeps from being paid, until an officer approves", async () => {
    deriveBookingAppliedCreditCents.mockResolvedValue(0);
    const owedWhile = async (adminReviewStatus: string) =>
      summarizeMemberPaymentOwed(await loadDashboardPaymentSnapshots([unpaid({ requiresAdminReview: true, adminReviewStatus })]));

    expect(await owedWhile("PENDING")).toEqual({ bookingIds: [], totalCents: 0 });
    expect(await owedWhile("APPROVED")).toEqual({ bookingIds: ["booking-1"], totalCents: 30000 });
  });

  // ALP-1385 (`INV-HOST-058`): the booking page asks for this payment, so the card counts it too.
  it("counts a hold whose last non-member has gone, net of credit and with its change fee", async () => {
    deriveBookingAppliedCreditCents.mockResolvedValue(4000);
    const hold = unpaid({
      status: "PENDING",
      finalPriceCents: 20000,
      payment: { status: "PENDING", additionalAmountCents: 0, additionalPaymentStatus: null, changeFeeCents: 2500 },
    });
    const owed = async (overrides: Partial<DashboardPaymentRow>) =>
      summarizeMemberPaymentOwed(await loadDashboardPaymentSnapshots([{ ...hold, ...overrides }]));

    expect(await owed({})).toEqual({ bookingIds: ["booking-1"], totalCents: 18500 });
    // The page has to read the booking first.
    expect(DASHBOARD_PAYMENT_ASK_WHERE).toContainEqual({ status: "PENDING", hasNonMembers: false, organiserSettled: false });
    // Not while a non-member keeps it on hold, its organiser pays for it, or an officer is deciding.
    expect(await owed({ hasNonMembers: true })).toEqual({ bookingIds: [], totalCents: 0 });
    expect(await owed({ organiserSettled: true })).toEqual({ bookingIds: [], totalCents: 0 });
    expect(await owed({ requiresAdminReview: true, adminReviewStatus: "PENDING" })).toEqual({ bookingIds: [], totalCents: 0 });
  });

  it("adds a change fee recorded on an unpaid payment", async () => {
    deriveBookingAppliedCreditCents.mockResolvedValue(0);
    const row = unpaid({
      status: "CONFIRMED",
      payment: {
        status: "PENDING",
        additionalAmountCents: 0,
        additionalPaymentStatus: null,
        changeFeeCents: 2500,
      },
    });

    const snapshots = await loadDashboardPaymentSnapshots([row]);

    expect(deriveBookingAppliedCreditCents).toHaveBeenCalledWith("booking-1", expect.anything());
    expect(summarizeMemberPaymentOwed(snapshots).totalCents).toBe(32500);
  });

  it("neither counts nor links a booking its credit covers, nor lets surplus credit lower another", async () => {
    deriveBookingAppliedCreditCents.mockImplementation(async (bookingId: string) =>
      bookingId === "covered" ? 35000 : 0,
    );

    const snapshots = await loadDashboardPaymentSnapshots([
      unpaid({ id: "covered" }),
      unpaid({ id: "owing", finalPriceCents: 10000 }),
    ]);

    expect(summarizeMemberPaymentOwed(snapshots)).toEqual({
      bookingIds: ["owing"],
      totalCents: 10000,
    });
    // Floored: a negative figure would cancel an additional ask on the same booking.
    expect(snapshots.map((s) => s.amountDueCents)).toEqual([0, 10000]);
  });

  it("still adds an outstanding additional ask on a paid booking, without reading its price", async () => {
    const snapshots = await loadDashboardPaymentSnapshots([
      unpaid({
        status: "PAID",
        payment: {
          status: "SUCCEEDED",
          additionalAmountCents: 4000,
          additionalPaymentStatus: "PENDING",
          changeFeeCents: null,
        },
      }),
    ]);

    expect(deriveBookingAppliedCreditCents).not.toHaveBeenCalled();
    expect(summarizeMemberPaymentOwed(snapshots)).toEqual({
      bookingIds: ["booking-1"],
      totalCents: 4000,
    });
  });

  it("adds nothing from the price once the payment has succeeded", async () => {
    const snapshots = await loadDashboardPaymentSnapshots([
      unpaid({
        status: "CONFIRMED",
        payment: {
          status: "SUCCEEDED",
          additionalAmountCents: 0,
          additionalPaymentStatus: null,
          changeFeeCents: null,
        },
      }),
    ]);

    expect(deriveBookingAppliedCreditCents).not.toHaveBeenCalled();
    expect(summarizeMemberPaymentOwed(snapshots)).toEqual({
      bookingIds: [],
      totalCents: 0,
    });
  });
});
