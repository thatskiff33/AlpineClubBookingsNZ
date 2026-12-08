import type { Prisma } from "@prisma/client";

/**
 * THE ORDER OF A BOOKING'S GUESTS ON A DOCUMENT (#2266 MED-4).
 *
 * Guests written in one transaction share a `createdAt`: the database stamps
 * `now()` once per transaction, and under the frozen test clock every row
 * ties. PostgreSQL returns that tie in heap order, which an earlier suite in
 * the shared real-database can change. The primary invoice shares the
 * journal's GST across its lines in guest order, earliest line first on a
 * remainder tie (`allocateTaxAcrossLines`), so a different order moves a cent
 * of GST from one line to another and the Xero document is not reproducible.
 *
 * `createdAt`, then `id`. The same order the edit door, the modify quote, the
 * booking page, the held-booking reassignment, the school approval and the
 * admin booking list already used. This is its one home. A cuid is not
 * insertion order, and neither is heap order: `id` only has to be stable.
 * Nights do not need it. A guest's nights are unique per date, and the run
 * splitter sorts them by date.
 *
 * `booking-guest-document-order-census.test.ts` fails a guest read that builds
 * a document's lines and orders guests another way, or not at all. Prisma
 * takes a mutable array, so a query spreads the constant:
 * `orderBy: [...BOOKING_GUESTS_IN_DOCUMENT_ORDER]`.
 */
export const BOOKING_GUESTS_IN_DOCUMENT_ORDER = [
  { createdAt: "asc" },
  { id: "asc" },
] as const satisfies readonly Prisma.BookingGuestOrderByWithRelationInput[];
