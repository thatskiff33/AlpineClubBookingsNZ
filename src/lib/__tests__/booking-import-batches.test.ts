/**
 * What the paid-booking import screen reads (#5005 child C): the batch list,
 * one batch beside its reversal preview, and the dry run. Read-only, with the
 * database doubled at the Prisma boundary and the planners doubled at theirs.
 * Totals come from the stored rows grouped by status, so imported plus refused
 * plus reversed plus pending is the file.
 */
import { BookingImportBatchStatus, BookingImportRowStatus } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  prisma: {
    bookingImportBatch: { findMany: vi.fn(), findUnique: vi.fn() },
    bookingImportRow: { groupBy: vi.fn() },
    member: { findMany: vi.fn() },
    lodge: { findUnique: vi.fn() },
  },
}));

vi.mock("@/lib/prisma", () => ({ prisma: h.prisma }));
// June, not the March default, so a preview that dropped the club's month would show.
vi.mock("@/lib/financial-year-server", () => ({ clubFinancialYearEndMonth: vi.fn(async () => 6) }));
vi.mock("@/lib/booking-import/plan", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/booking-import/plan")),
  planBookingImport: vi.fn(),
}));
vi.mock("@/lib/booking-import/reverse", () => ({ planBookingImportReversal: vi.fn() }));

import { getBookingImportBatch, listBookingImportBatches, previewBookingImport } from "@/lib/booking-import/batches";
import { CANCEL_REFUND_REFUSED_MESSAGE, CancelRefundRefusedError } from "@/lib/booking-cancel-refund-refusal";
import { BOOKING_IMPORT_REFUSAL_LABELS } from "@/lib/booking-import/labels";
import { bookingImportBatchKey, planBookingImport } from "@/lib/booking-import/plan";
import { planBookingImportReversal } from "@/lib/booking-import/reverse";

const CONFIRMED = new Date("2026-06-20T01:00:00.000Z");
const COMPLETED = new Date("2026-06-20T01:05:00.000Z");
const REVERSED_AT = new Date("2026-06-25T03:00:00.000Z");

const batch = (id: string, overrides: Record<string, unknown> = {}) => ({
  id, lodgeId: "lodge-1", status: BookingImportBatchStatus.COMPLETED, confirmedAt: CONFIRMED, confirmedByMemberId: "officer-1",
  completedAt: COMPLETED, reversedAt: null, reversedByMemberId: null,
  bookingCount: 4, guestCount: 9, guestNightCount: 18, amountCents: 240_000, lodge: { name: "Ruapehu Lodge" },
  ...overrides,
});

const group = (batchId: string, status: BookingImportRowStatus, bookings: number, guests: number, nights: number, cents: number | null) => ({
  batchId, status, _count: { _all: bookings }, _sum: { guestCount: guests, guestNightCount: nights, amountCents: cents },
});

beforeEach(() => {
  vi.clearAllMocks();
  h.prisma.member.findMany.mockResolvedValue([
    { id: "officer-1", firstName: "Fran", lastName: "Finance" },
    { id: "officer-2", firstName: "Ben", lastName: "" },
  ]);
});

describe("listBookingImportBatches", () => {
  it("reads nothing more when there are no batches", async () => {
    h.prisma.bookingImportBatch.findMany.mockResolvedValueOnce([]);
    expect(await listBookingImportBatches()).toEqual([]);
    expect(h.prisma.bookingImportRow.groupBy).not.toHaveBeenCalled();
    expect(h.prisma.bookingImportBatch.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {}, orderBy: [{ confirmedAt: "desc" }, { id: "desc" }], take: 100,
    }));
  });

  it("totals each batch's rows by status beside the file it confirmed, with its officers' names", async () => {
    h.prisma.bookingImportBatch.findMany.mockResolvedValueOnce([
      batch("b-1"),
      batch("b-2", { status: BookingImportBatchStatus.REVERSED, reversedAt: REVERSED_AT, reversedByMemberId: "officer-2", completedAt: null, confirmedByMemberId: "erased" }),
    ]);
    h.prisma.bookingImportRow.groupBy.mockResolvedValueOnce([
      group("b-1", BookingImportRowStatus.IMPORTED, 3, 7, 14, 180_000),
      group("b-1", BookingImportRowStatus.REFUSED, 1, 2, 4, 60_000),
      group("b-2", BookingImportRowStatus.REVERSED, 2, 3, 6, null),
      group("b-2", BookingImportRowStatus.PENDING, 2, 6, 12, 120_000),
    ]);
    const [first, second] = await listBookingImportBatches();
    expect(h.prisma.member.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: ["officer-1", "erased", "officer-2"] } } }));
    expect(first).toEqual({
      id: "b-1", lodgeId: "lodge-1", lodgeName: "Ruapehu Lodge", status: BookingImportBatchStatus.COMPLETED,
      confirmedAt: CONFIRMED.toISOString(), confirmedByName: "Fran Finance", completedAt: COMPLETED.toISOString(),
      reversedAt: null, reversedByName: null,
      file: { bookings: 4, guests: 9, guestNights: 18, amountCents: 240_000 },
      imported: { bookings: 3, guests: 7, guestNights: 14, amountCents: 180_000 },
      refused: { bookings: 1, guests: 2, guestNights: 4, amountCents: 60_000 },
      reversed: { bookings: 0, guests: 0, guestNights: 0, amountCents: 0 },
      pending: 0,
    });
    expect(second).toMatchObject({
      confirmedByName: null, completedAt: null, reversedAt: REVERSED_AT.toISOString(), reversedByName: "Ben",
      reversed: { bookings: 2, guests: 3, guestNights: 6, amountCents: 0 },
      imported: { bookings: 0 },
      pending: 2,
    });
  });
});

describe("getBookingImportBatch", () => {
  const TODAY = new Date("2026-07-01T00:00:00.000Z");

  it("is null for a batch that does not exist", async () => {
    h.prisma.bookingImportBatch.findMany.mockResolvedValueOnce([]);
    expect(await getBookingImportBatch({ batchId: "nope", today: TODAY })).toBeNull();
    expect(planBookingImportReversal).not.toHaveBeenCalled();
  });

  it("returns the batch's totals beside what a reversal would do", async () => {
    h.prisma.bookingImportBatch.findMany.mockResolvedValueOnce([batch("b-1")]);
    h.prisma.bookingImportRow.groupBy.mockResolvedValueOnce([]);
    const reversal = { batchId: "b-1", rows: [] };
    vi.mocked(planBookingImportReversal).mockResolvedValueOnce(reversal as never);
    const result = await getBookingImportBatch({ batchId: "b-1", today: TODAY });
    expect(h.prisma.bookingImportBatch.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "b-1" } }));
    expect(planBookingImportReversal).toHaveBeenCalledWith(h.prisma, { batchId: "b-1", today: TODAY });
    expect(result).toMatchObject({ batch: { id: "b-1", imported: { bookings: 0 } }, reversal });
  });

  it("is null when the batch went between the two reads", async () => {
    h.prisma.bookingImportBatch.findMany.mockResolvedValueOnce([batch("b-1")]);
    h.prisma.bookingImportRow.groupBy.mockResolvedValueOnce([]);
    vi.mocked(planBookingImportReversal).mockResolvedValueOnce(null);
    expect(await getBookingImportBatch({ batchId: "b-1", today: TODAY })).toBeNull();
  });
});

describe("previewBookingImport", () => {
  const input = { lodgeId: "lodge-1", bookings: [], today: new Date("2026-07-01T00:00:00.000Z"), format: {} as never };

  it("is null for a lodge that does not exist, and plans nothing", async () => {
    h.prisma.lodge.findUnique.mockResolvedValueOnce(null);
    expect(await previewBookingImport(input)).toBeNull();
    expect(planBookingImport).not.toHaveBeenCalled();
  });

  it("plans against the batch the same file already made, so a repeated upload resumes it", async () => {
    h.prisma.lodge.findUnique.mockResolvedValueOnce({ id: "lodge-1" });
    h.prisma.bookingImportBatch.findUnique.mockResolvedValueOnce({ id: "b-1", status: BookingImportBatchStatus.OPEN });
    vi.mocked(planBookingImport).mockResolvedValueOnce({ digest: "d" } as never);
    expect(await previewBookingImport(input)).toEqual({ plan: { digest: "d" }, existingBatch: { id: "b-1", status: BookingImportBatchStatus.OPEN } });
    expect(h.prisma.bookingImportBatch.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { batchKey: bookingImportBatchKey("lodge-1", []) } }));
    expect(planBookingImport).toHaveBeenCalledWith(h.prisma, { ...input, yearEndMonth: 6, batchId: "b-1" });
  });

  it("plans a new file with no batch", async () => {
    h.prisma.lodge.findUnique.mockResolvedValueOnce({ id: "lodge-1" });
    h.prisma.bookingImportBatch.findUnique.mockResolvedValueOnce(null);
    vi.mocked(planBookingImport).mockResolvedValueOnce({ digest: "d" } as never);
    expect(await previewBookingImport(input)).toMatchObject({ existingBatch: null });
    expect(planBookingImport).toHaveBeenCalledWith(h.prisma, { ...input, yearEndMonth: 6, batchId: null });
  });
});

describe("the import's small shared pieces", () => {
  it("names every refusal code, and the cancel's refund refusal carries its code and message", () => {
    expect(Object.values(BOOKING_IMPORT_REFUSAL_LABELS).every((label) => label.length > 0)).toBe(true);
    const error = new CancelRefundRefusedError();
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe("CANCEL_REFUND_REFUSED");
    expect(CANCEL_REFUND_REFUSED_MESSAGE).toMatch(/money to give back/);
  });
});
