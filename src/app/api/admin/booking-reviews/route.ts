import { NextRequest, NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { requireAdmin } from "@/lib/session-guards";
import { loadSupervisionReviewCards } from "@/lib/adult-supervision-card";
import { buildBookingReviewListWhere, reviewAwaitsOfficer } from "@/lib/booking-request-queue-where";
import {
  bookingReviewReasonCodes,
  bookingReviewReasonSentences,
} from "@/lib/booking-review";
import { bookingHoldsCapacity } from "@/lib/booking-status";
import { adminListPage, adminQueueCreatedOrder } from "@/lib/admin-list-page";
import { adminBookingReviewQueueQuerySchema } from "@/lib/admin-bookings-schemas/review-queues";
import {
  ADMIN_BOOKING_REVIEW_QUEUE_CONNECTION_SHAPE,
  type AdminBookingReviewQueueAnswer,
} from "@/lib/connection-shapes/bookings-review-queues";
import { connectionJson } from "@/lib/mcp-connection-request";

/**
 * GET /api/admin/booking-reviews — bookings held for an officer's review.
 * Also the AI app action `list_booking_reviews` (ALP-719).
 */
export async function GET(req: NextRequest) {
  const guard = await requireAdmin();
  if (!guard.ok) return guard.response;

  const parsed = adminBookingReviewQueueQuerySchema.safeParse(Object.fromEntries(req.nextUrl.searchParams));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid query parameters", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const { status, page, pageSize, bookingId } = parsed.data;
  // Each where below starts from the Approvals tab's shared clause, which its
  // pending badge also reads (#4969).
  const skip = (page - 1) * pageSize;
  const include = {
    member: {
      select: { id: true, firstName: true, lastName: true, email: true },
    },
    // ALP-1161: the owner of a booking no member owns, whose name the card heads itself with (`bookingOwner`).
    organisation: { select: { name: true, email: true } },
    adminReviewedBy: {
      select: { id: true, firstName: true, lastName: true },
    },
    // Read for `holdsBeds` only; not answered.
    originBookingRequest: { select: { id: true } },
    guests: {
      select: { id: true, firstName: true, lastName: true, ageTier: true, isMember: true },
    },
  } as const;
  const idFilter = bookingId ? { id: bookingId } : {};

  /*
    INV-OPS-020: PENDING reads oldest first so the longest wait is on page 1.
    ALL keeps every PENDING row ahead of the decided ones — PENDING oldest
    first, then APPROVED/REJECTED newest first — by reading the two groups
    separately and slicing the one page across them.
  */
  let rows;
  let total: number;
  if (status === "ALL") {
    const pendingWhere: Prisma.BookingWhereInput = {
      ...buildBookingReviewListWhere("PENDING"),
      ...idFilter,
    };
    const decidedWhere: Prisma.BookingWhereInput = {
      ...buildBookingReviewListWhere("ALL"),
      adminReviewStatus: { in: ["APPROVED", "REJECTED"] },
      ...idFilter,
    };
    const [pendingTotal, decidedTotal] = await Promise.all([
      prisma.booking.count({ where: pendingWhere }),
      prisma.booking.count({ where: decidedWhere }),
    ]);
    total = pendingTotal + decidedTotal;
    const pendingTake = Math.max(0, Math.min(pageSize, pendingTotal - skip));
    const decidedTake = pageSize - pendingTake;
    const [pendingRows, decidedRows] = await Promise.all([
      pendingTake > 0
        ? prisma.booking.findMany({
            where: pendingWhere,
            include,
            orderBy: [{ createdAt: adminQueueCreatedOrder(true) }, { id: adminQueueCreatedOrder(true) }],
            skip,
            take: pendingTake,
          })
        : Promise.resolve([]),
      decidedTake > 0 && skip + pendingTake < total
        ? prisma.booking.findMany({
            where: decidedWhere,
            include,
            orderBy: [{ createdAt: adminQueueCreatedOrder(false) }, { id: adminQueueCreatedOrder(false) }],
            skip: Math.max(0, skip - pendingTotal),
            take: decidedTake,
          })
        : Promise.resolve([]),
    ]);
    rows = [...pendingRows, ...decidedRows];
  } else {
    const where = { ...buildBookingReviewListWhere(status), ...idFilter };
    const direction = adminQueueCreatedOrder(status === "PENDING");
    [rows, total] = await Promise.all([
      prisma.booking.findMany({
        where,
        include,
        orderBy: [{ createdAt: direction }, { id: direction }],
        skip,
        take: pageSize,
      }),
      prisma.booking.count({ where }),
    ]);
  }

  /*
    #2364: a booking can carry two review hazards at once — the minors-only rule
    and the adult-member hosting policy — and they are stored separately on
    purpose, because several booking paths wipe the minors columns the moment
    that rule stops applying. An admin deciding one of them needs to see the
    other, so each row is answered with both, as structured CODES plus their
    sentences rather than one overloaded prose field.

    The QUERY is deliberately unchanged: it still selects on `adminReviewStatus`,
    so this endpoint lists exactly the bookings it always did. Listing a
    hosting-only booking here would put a row in front of an admin that the
    decision route (`PATCH .../review`) cannot action — a dead end. #2365 owns
    broadening the queue together with the decision path that makes it usable.
  */
  const cards = await loadSupervisionReviewCards(
    prisma,
    rows.filter(reviewAwaitsOfficer).map((booking) => booking.id),
  );
  const data = rows.map(({ originBookingRequest, ...booking }) => {
    const codes = bookingReviewReasonCodes(booking);
    return {
      ...booking,
      holdsBeds: bookingHoldsCapacity({
        status: booking.status,
        isRequestConverted: Boolean(originBookingRequest),
        hasAdminCapacityHold: Boolean(booking.adminCapacityHoldAt),
      }),
      reviewReasonCodes: codes,
      reviewReasons: bookingReviewReasonSentences(codes),
      /** The nights the officer is asked about; null once decided. */
      reviewCard: cards.get(booking.id) ?? null,
    };
  });

  const answer: AdminBookingReviewQueueAnswer = { data, ...adminListPage({ page, pageSize, total }) };
  return connectionJson(req, answer, ADMIN_BOOKING_REVIEW_QUEUE_CONNECTION_SHAPE);
}
