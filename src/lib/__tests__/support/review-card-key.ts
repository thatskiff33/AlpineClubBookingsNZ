/**
 * The key the officer's approvals page sends back with a decision (`INV-HOST-056`):
 * the page as it reads now, so a suite can approve what is on the booking.
 */
export async function reviewCardKey(bookingId: string): Promise<string | undefined> {
  const { prisma } = await import("@/lib/prisma");
  const { loadSupervisionReviewCards } = await import("@/lib/adult-supervision-card");
  return (await loadSupervisionReviewCards(prisma, [bookingId])).get(bookingId)?.key;
}
