import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  requireActiveSessionUser: vi.fn(),
  bookingFindMany: vi.fn(),
  bookingCount: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));

vi.mock("@/lib/session-guards", async () => ({
  requireAdmin: (await import("./helpers/require-admin-mock"))
    .evaluateRequireAdminMock,
  requireActiveSessionUser: mocks.requireActiveSessionUser,
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    booking: { findMany: mocks.bookingFindMany, count: mocks.bookingCount },
  },
}));

vi.mock("@/lib/booking-review", () => ({
  bookingReviewReasonCodes: () => [],
  bookingReviewReasonSentences: () => [],
}));

import { GET } from "@/app/api/admin/booking-reviews/route";

function request(path: string) {
  return new NextRequest(`http://localhost${path}`);
}

function rows(prefix: string, count: number) {
  return Array.from({ length: count }, (_, index) => ({ id: `${prefix}-${index}` }));
}

const pendingWhere = {
  deletedAt: null,
  adminReviewStatus: "PENDING",
  status: { notIn: ["CANCELLED", "BUMPED"] },
};
const decidedStatuses = { adminReviewStatus: { in: ["APPROVED", "REJECTED"] } };
/** The ALL clause (waiting, or decided) narrowed to its decided half. */
const decidedWhere = {
  OR: [pendingWhere, { deletedAt: null, ...decidedStatuses }],
  ...decidedStatuses,
};

/**
 * #4960 / INV-OPS-020: the booking approvals queue pages to every row, reads
 * PENDING oldest first, and on ALL keeps PENDING ahead of decided rows.
 */
describe("GET /api/admin/booking-reviews paging and order", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.auth.mockResolvedValue({
      user: { id: "admin-1", role: "ADMIN", accessRoles: [{ role: "ADMIN" }] },
    });
    mocks.requireActiveSessionUser.mockResolvedValue(null);
    mocks.bookingFindMany.mockResolvedValue([]);
    mocks.bookingCount.mockResolvedValue(0);
  });

  it("reads PENDING oldest first and answers the shared page envelope", async () => {
    mocks.bookingFindMany.mockResolvedValue(rows("pending", 25));
    mocks.bookingCount.mockResolvedValue(40);

    const response = await GET(request("/api/admin/booking-reviews?status=PENDING"));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(mocks.bookingFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: pendingWhere,
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        skip: 0,
        take: 25,
      }),
    );
    expect(body).toMatchObject({ page: 1, pageSize: 25, total: 40, totalPages: 2 });
    expect(body).not.toHaveProperty("pagination");
  });

  it.each([
    ["a draft", { status: "DRAFT" }, false],
    ["a parked booking", { status: "AWAITING_REVIEW" }, true],
    ["an unpaid booking", { status: "PAYMENT_PENDING", adminCapacityHoldAt: null }, false],
    ["an unpaid booking an officer holds", { status: "PAYMENT_PENDING", adminCapacityHoldAt: new Date() }, true],
    ["a provisional booking", { status: "PENDING", originBookingRequest: null }, false],
    ["an unpaid approved request", { status: "PENDING", originBookingRequest: { id: "request-1" } }, true],
  ])("says whether %s holds its beds, and answers no request (ALP-1283)", async (_name, row, holdsBeds) => {
    mocks.bookingFindMany.mockResolvedValue([{ id: "b1", ...row }]);
    mocks.bookingCount.mockResolvedValue(1);

    const { data } = await (await GET(request("/api/admin/booking-reviews?status=PENDING"))).json();

    expect(data[0]).toMatchObject({ id: "b1", holdsBeds });
    expect(data[0]).not.toHaveProperty("originBookingRequest");
  });

  it("reads a decided filter newest first", async () => {
    await GET(request("/api/admin/booking-reviews?status=APPROVED&page=3&pageSize=10"));

    expect(mocks.bookingFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { deletedAt: null, adminReviewStatus: "APPROVED" },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: 20,
        take: 10,
      }),
    );
  });

  it("slices ALL across PENDING (oldest first) then decided (newest first)", async () => {
    mocks.bookingCount.mockImplementation(async ({ where }) =>
      where.adminReviewStatus === "PENDING" ? 12 : 30,
    );
    mocks.bookingFindMany.mockImplementation(async ({ where, take }) =>
      rows(where.adminReviewStatus === "PENDING" ? "pending" : "decided", take),
    );

    const response = await GET(
      request("/api/admin/booking-reviews?status=ALL&page=2&pageSize=10"),
    );
    const body = await response.json();

    expect(mocks.bookingFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: pendingWhere,
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        skip: 10,
        take: 2,
      }),
    );
    expect(mocks.bookingFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: decidedWhere,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: 0,
        take: 8,
      }),
    );
    expect(body.data.map((row: { id: string }) => row.id.split("-")[0])).toEqual([
      "pending",
      "pending",
      ...Array(8).fill("decided"),
    ]);
    expect(body).toMatchObject({ page: 2, pageSize: 10, total: 42, totalPages: 5 });
  });

  it("skips the PENDING read once ALL has paged past it", async () => {
    mocks.bookingCount.mockImplementation(async ({ where }) =>
      where.adminReviewStatus === "PENDING" ? 3 : 30,
    );

    await GET(request("/api/admin/booking-reviews?status=ALL&page=2&pageSize=10"));

    expect(mocks.bookingFindMany).toHaveBeenCalledTimes(1);
    expect(mocks.bookingFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: decidedWhere, skip: 7, take: 10 }),
    );
  });

  it("MUTATION: loads the organisation that owns a booking no member does, on every filter (ALP-1161)", async () => {
    mocks.bookingCount.mockResolvedValue(10);
    for (const status of ["REJECTED", "ALL"]) await GET(request(`/api/admin/booking-reviews?status=${status}`));

    expect(mocks.bookingFindMany.mock.calls.length).toBeGreaterThan(1);
    for (const [query] of mocks.bookingFindMany.mock.calls) {
      expect(query.include).toMatchObject({ organisation: { select: { name: true, email: true } } });
    }
  });

  it("reads one focused booking inside the review scope", async () => {
    await GET(
      request("/api/admin/booking-reviews?status=PENDING&bookingId=booking-77"),
    );

    expect(mocks.bookingFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { ...pendingWhere, id: "booking-77" } }),
    );
    expect(mocks.bookingCount).toHaveBeenCalledWith({
      where: { ...pendingWhere, id: "booking-77" },
    });
  });
});
