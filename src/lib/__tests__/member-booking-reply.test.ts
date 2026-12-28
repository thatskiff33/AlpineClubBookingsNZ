/**
 * `INV-LOCKOUT-066`: a booking route cannot answer a browser with a booking row.
 * The refusals are compile-time, so `pnpm run typecheck` is what checks the
 * `@ts-expect-error` lines: if the type stops refusing one, that line is an
 * unused directive and the check fails.
 */
import type { Booking, BookingEvent, BookingGuest, GroupBooking, GroupBookingJoin, Payment } from "@prisma/client";
import { NextResponse as BaseNextResponse } from "next/server";
import { describe, expect, it } from "vitest";

import { OFFICER_ONLY_BOOKING_VALUES } from "@/lib/__tests__/support/officer-only-booking-fields";
import type { CreatedExceptionRequest } from "@/lib/booking-exception-request-service";
import { ADMIN_BOOKINGS_CALENDAR_CONNECTION_SHAPE as ANY_SHAPE } from "@/lib/connection-shapes/bookings-bookings";
import { connectionJson } from "@/lib/member-booking-connection-reply";
import { memberBookingReply, memberEditReply, NextRequest, NextResponse } from "@/lib/member-booking-reply";

const row = { ...OFFICER_ONLY_BOOKING_VALUES, id: "booking-1", status: "PAID" } as unknown as Booking;
const guest = { id: "guest-1" } as BookingGuest;
const payment = { id: "payment-1" } as Payment;
const group = { id: "group-1" } as GroupBooking;
const join = { id: "join-1" } as GroupBookingJoin;
const event = { id: "event-1" } as BookingEvent;
const created = {} as CreatedExceptionRequest;

describe("a booking route's reply", () => {
  it("does not compile with a row in it, wherever the row sits", () => {
    const request = new NextRequest("http://localhost/api/bookings");
    const untyped = JSON.parse("{}");
    const refused = [
      // @ts-expect-error a whole booking row
      NextResponse.json(row),
      // @ts-expect-error a booking row beside other facts
      NextResponse.json({ booking: row, priceDiffCents: 0 }),
      // @ts-expect-error a list of booking rows
      NextResponse.json({ drafts: [row] }),
      // @ts-expect-error a guest row, which says who answered for the guest
      NextResponse.json({ removedGuest: guest }),
      // @ts-expect-error a payment row, which says who marked it paid
      NextResponse.json({ booking: { id: "booking-1", payment: payment as Payment | null } }),
      // @ts-expect-error one officer-only field, even when it is off
      NextResponse.json({ id: "booking-1", noEmails: false }),
      // @ts-expect-error a group booking row, which says who organises it
      NextResponse.json({ group }),
      // @ts-expect-error a joiner's row, which holds what their email link is checked against
      NextResponse.json({ joins: [join] }),
      // @ts-expect-error a history row, which says who acted
      NextResponse.json({ history: [event] }),
      // @ts-expect-error an edit service's own note that beds were overridden
      NextResponse.json({ capacityOverridden: false }),
      // @ts-expect-error a new exception request with its hash still on it
      NextResponse.json(created),
      // @ts-expect-error a body the compiler knows nothing about
      NextResponse.json(untyped),
      // @ts-expect-error the same row through the AI app projection's browser answer
      connectionJson(request, { booking: row }, ANY_SHAPE),
    ];
    expect(refused).toHaveLength(13);
  });

  it("is the ordinary response for a body the member may see", async () => {
    expect(NextResponse).toBe(BaseNextResponse);
    const res = NextResponse.json({ booking: memberBookingReply(row), checkIn: row.checkIn }, { status: 201 });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ booking: { id: "booking-1", status: "PAID" } });
  });

  it("names what an edit tells the browser, and leaves the rest on the server", () => {
    const reply = memberEditReply({
      booking: row,
      priceDiffCents: 1200,
      promoCoverage: { message: "One guest is not covered." },
      capacityOverridden: true,
      stripeRefundId: "refund-1",
      additionalPaymentClientSecret: "for the payer's page",
      bookingModificationId: "modification-1",
    });
    expect(reply).toEqual({
      booking: { id: "booking-1", status: "PAID" },
      priceDiffCents: 1200,
      promoCoverage: { message: "One guest is not covered." },
    });
  });
});
