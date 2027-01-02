/**
 * The booking an approval has just written, as `booking-request-supervision.ts` reads
 * it back inside the transaction, for a suite whose database double stores nothing: the
 * last `booking.create`, with its guests and their nights as rows. A held booking is
 * rewritten in place, with no create to read, so it is given by the test, or is one
 * adult staying two nights.
 *
 *   vi.mocked(prisma.booking.findUniqueOrThrow).mockImplementation(
 *     readsWrittenBooking(vi.mocked(prisma.booking.create)) as never);
 */
type Row = Record<string, unknown>;
type CreateCalls = { mock: { calls: unknown[][] } };

const ADULT: Row = { id: "guest-1", firstName: "Grown", lastName: "Up", ageTier: "ADULT", member: null, consentStatus: null, stayStart: null, stayEnd: null, nights: [] };

export function readsWrittenBooking(create: CreateCalls, held: readonly Row[] = [ADULT]) {
  return async ({ where }: { where: { id: string } }) => {
    const written = (create.mock.calls.at(-1)?.[0] as { data: Row & { guests?: { create: Row[] } } } | undefined)?.data;
    const guests = written?.guests?.create.map((guest, index) => ({
      consentStatus: null,
      member: null,
      ...guest,
      id: `guest-${index + 1}`,
      nights: (guest.nights as { create: Row[] } | undefined)?.create ?? [],
    }));
    return {
      parentBookingId: null, organisationId: null, requiresAdminReview: false, adminReviewStatus: null,
      checkIn: new Date("2026-08-01T00:00:00.000Z"), checkOut: new Date("2026-08-03T00:00:00.000Z"), lodgeId: "lodge-1", memberId: "member-1",
      ...written,
      id: where.id,
      guests: guests ?? held,
    };
  };
}
