import { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";

import {
  MEMBER_BOOKING_CHANGE_REQUEST_COLUMNS,
  MEMBER_BOOKING_CHANGE_REQUEST_EXCLUDED_COLUMNS,
  memberBookingChangeRequestSelect,
  projectMemberBookingChangeRequest,
} from "@/lib/booking-change-request-member-view";
import {
  BOOKING_CHANGE_REQUEST_CONNECTION_SHAPE,
  REFUND_APPEAL_CONNECTION_SHAPE,
} from "@/lib/connection-shapes-bookings";
import { MEMBER_REFUND_APPEAL_SELECT } from "@/lib/refund-appeal-outcome";

/**
 * #2562 — the census behind the member-reachable `BookingChangeRequest` read.
 *
 * The leak this guards was not a typo: `GET /api/bookings/[id]/change-requests`
 * read the table with `include:` (every scalar column) and the table then gained
 * `internalNotes`, the officer's private note, which went straight to the member it
 * was written about. The manifest names every column either way; this test proves
 * the naming is EXHAUSTIVE, so the next column added to the model fails here until
 * somebody decides whether a member may read it.
 *
 * `Prisma.BookingChangeRequestScalarFieldEnum` is the authoritative universe: it
 * holds every stored field including the enum-typed ones (`status`, `kind`,
 * `aggregateCapacityMode`), which a DMMF filter on `kind === "scalar"` would miss
 * — that filter fails OPEN, and this one must fail closed.
 */
describe("member BookingChangeRequest column manifest", () => {
  const universe = Object.keys(
    Prisma.BookingChangeRequestScalarFieldEnum,
  ).sort();

  it("classifies every column on the model exactly once", () => {
    const classified = [
      ...MEMBER_BOOKING_CHANGE_REQUEST_COLUMNS,
      ...MEMBER_BOOKING_CHANGE_REQUEST_EXCLUDED_COLUMNS,
    ];
    expect([...classified].sort()).toEqual(universe);
    // Once, not twice: a column in both halves would read as excluded while the
    // select still returned it.
    expect(new Set(classified).size).toBe(classified.length);
  });

  it("never returns the officer's internal note", () => {
    expect(MEMBER_BOOKING_CHANGE_REQUEST_EXCLUDED_COLUMNS).toContain(
      "internalNotes",
    );
    expect(MEMBER_BOOKING_CHANGE_REQUEST_COLUMNS).not.toContain(
      "internalNotes",
    );
    expect(memberBookingChangeRequestSelect).not.toHaveProperty(
      "internalNotes",
    );
  });

  it("still returns the officer's member-facing explanation", () => {
    // The mirror of the rule above: the split is only safe while the member CAN
    // read the decision explanation written for them.
    expect(memberBookingChangeRequestSelect).toHaveProperty("adminNotes", true);
  });

  it("selects every included column with a literal true", () => {
    expect(Object.keys(memberBookingChangeRequestSelect).sort()).toEqual(
      [...MEMBER_BOOKING_CHANGE_REQUEST_COLUMNS].sort(),
    );
    expect(
      Object.values(memberBookingChangeRequestSelect).every(
        (value) => value === true,
      ),
    ).toBe(true);
  });
});

/*
  The website's read and the AI app's shape stay two lists on purpose: a field the
  website's answer gains must be decided for an AI app, never passed on by default
  (INV-MCP-006). They carry the same fields today, so one that moves alone fails here.
*/
describe("what a member and their AI app are sent of one request", () => {
  const fields = (shape: object) => Object.keys(shape).sort();

  it("is the same fields of a change request, down to what was asked", () => {
    const sent = projectMemberBookingChangeRequest({ ...memberBookingChangeRequestSelect, requestedChanges: { requested: {} } });
    const asked = (sent.requestedChanges as { requested: object }).requested;
    const shape = BOOKING_CHANGE_REQUEST_CONNECTION_SHAPE as { requestedChanges: { requested: object } };
    expect(fields(shape)).toEqual(fields(sent));
    expect(fields(shape.requestedChanges)).toEqual(fields(sent.requestedChanges!));
    expect(fields(shape.requestedChanges.requested)).toEqual(fields(asked));
  });

  it("is the same fields of a refund appeal", () => {
    expect(fields(REFUND_APPEAL_CONNECTION_SHAPE)).toEqual(fields(MEMBER_REFUND_APPEAL_SELECT));
  });
});
