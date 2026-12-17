/**
 * Read-only audit of guests whose stored stay range disagrees with their nights
 * (`INV-DATE-012`, `INV-DATE-020`).
 *
 * A guest's `BookingGuest.stayStart`/`stayEnd` is a DERIVED copy of its
 * `BookingGuestNight` rows: the earliest night to the morning after the latest
 * (`deriveStayEnvelopeFromNights`). Before #5821 a booking edit took the FIRST
 * and LAST element of the nights as read, in no particular order, so nights
 * returned as 10, 12, 11 stored 10 to 12 and left night 12 outside the range.
 * Neither the database CHECK (start before end) nor the envelope triggers
 * (guest inside booking) refuses that. Whether any install holds such a row is
 * not known; this LISTS them so the owner can decide on a repair.
 *
 * WHAT COUNTS AS DRIFT. A stored start or end that differs from the range the
 * guest's own nights imply, either way: a range too short leaves a night out,
 * and one too long claims a day with no night. A guest with no night rows is
 * counted and skipped, since its stored range is the only record of its stay.
 * Cancelled and soft-deleted bookings are included and marked, because their
 * rows can still be restored or read.
 *
 * REPORT ONLY - IT NEVER WRITES AND NEVER REPAIRS. Typed Prisma reads
 * (`INV-OPS-001`) in ONE read-only snapshot (`withReadOnlySnapshot`). It
 * returns booking and guest ids, statuses and dates: no name, email or member
 * id.
 */
import type { BookingStatus, Prisma } from "@prisma/client";

import { formatBookingReference } from "@/lib/booking-reference";
import { deriveStayEnvelopeFromNights } from "@/lib/stay-envelope-from-nights";
import { formatDateOnly } from "@/lib/date-only";
import { prisma } from "@/lib/prisma";
import { withReadOnlySnapshot } from "@/lib/read-only-snapshot";

/** Guests read per page by default: bounded memory however large the install. */
const DEFAULT_PAGE_SIZE = 500;

/** A half-open stay range as `yyyy-mm-dd` dates: first night, morning after the last. */
export interface StayRangeDates {
  stayStart: string;
  stayEnd: string;
}

export interface GuestStayRangeDrift {
  /** The short reference officers see beside the booking. */
  reference: string;
  bookingId: string;
  guestId: string;
  status: BookingStatus;
  /** The booking is soft-deleted (`deletedAt` set). */
  deleted: boolean;
  /** What `BookingGuest.stayStart`/`stayEnd` hold. */
  stored: StayRangeDates;
  /** What the guest's `BookingGuestNight` rows imply. */
  fromNights: StayRangeDates;
}

export interface GuestStayRangeDriftAuditResult {
  /** Every guest read, with or without nights. */
  guestsChecked: number;
  /** Guests with no night rows: nothing to compare, so not judged. */
  guestsWithoutNights: number;
  drifted: GuestStayRangeDrift[];
}

const guestSelect = {
  id: true,
  stayStart: true,
  stayEnd: true,
  nights: { select: { stayDate: true } },
  booking: { select: { id: true, status: true, deletedAt: true } },
} satisfies Prisma.BookingGuestSelect;

async function auditInSnapshot(
  tx: Prisma.TransactionClient,
  pageSize: number,
): Promise<GuestStayRangeDriftAuditResult> {
  const result: GuestStayRangeDriftAuditResult = {
    guestsChecked: 0,
    guestsWithoutNights: 0,
    drifted: [],
  };
  let cursor: string | undefined;
  for (;;) {
    const page = await tx.bookingGuest.findMany({
      select: guestSelect,
      orderBy: { id: "asc" },
      take: pageSize,
      ...(cursor === undefined ? {} : { cursor: { id: cursor }, skip: 1 }),
    });
    for (const guest of page) {
      result.guestsChecked += 1;
      const fromNights = deriveStayEnvelopeFromNights(
        guest.nights.map((night) => night.stayDate),
      );
      if (fromNights === null) {
        result.guestsWithoutNights += 1;
        continue;
      }
      // Both sides are `@db.Date` values encoded at UTC midnight, so the day
      // keys compare exactly.
      const stored = {
        stayStart: formatDateOnly(guest.stayStart),
        stayEnd: formatDateOnly(guest.stayEnd),
      };
      const implied = {
        stayStart: formatDateOnly(fromNights.stayStart),
        stayEnd: formatDateOnly(fromNights.stayEnd),
      };
      if (stored.stayStart === implied.stayStart && stored.stayEnd === implied.stayEnd) {
        continue;
      }
      result.drifted.push({
        reference: formatBookingReference(guest.booking.id),
        bookingId: guest.booking.id,
        guestId: guest.id,
        status: guest.booking.status,
        deleted: guest.booking.deletedAt !== null,
        stored,
        fromNights: implied,
      });
    }
    const last = page.at(-1);
    if (page.length < pageSize || last === undefined) break;
    cursor = last.id;
  }
  return result;
}

/** List every guest whose stored stay range disagrees with its nights. Never writes. */
export async function auditGuestStayRangeDrift(
  options: {
    db?: typeof prisma;
    /** Guests per page (default 500); the real-database test pages by 2. */
    pageSize?: number;
  } = {},
): Promise<GuestStayRangeDriftAuditResult> {
  const pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
  if (!Number.isInteger(pageSize) || pageSize < 1) {
    throw new Error(`auditGuestStayRangeDrift: pageSize must be a positive integer, got ${pageSize}.`);
  }
  return withReadOnlySnapshot(options.db ?? prisma, (tx) => auditInSnapshot(tx, pageSize), {
    maxWait: 10_000,
    timeout: 120_000,
  });
}
