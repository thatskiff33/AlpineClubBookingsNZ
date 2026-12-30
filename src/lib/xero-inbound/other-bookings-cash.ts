import type { Prisma } from "@prisma/client";
import { sumInternetBankingMintedCentsForBookings } from "@/lib/internet-banking-late-cash-credit";
import { readNoteOnlyRefunds } from "@/lib/xero-inbound/note-only-refunds";

/**
 * The part of an invoice's cash that is spoken for by the OTHER bookings matched to it, so no two of them are given one
 * cent (#1505): what they were credited for late cash, and what they were refunded that only a Xero note records
 * (ALP-1245, `INV-PAY-192`), as far as it is proved: a refund of
 * theirs in doubt is left out without a word, a stated limit. With one booking matched it is nothing. Read under the caller's locks, `lock(1)` among them.
 */
export async function cashOfOtherBookings(
  tx: Prisma.TransactionClient,
  payments: ReadonlyArray<{ id: string; bookingId: string }>,
  bookingId: string,
): Promise<number> {
  const others = payments.filter((payment) => payment.bookingId !== bookingId);
  let cents = await sumInternetBankingMintedCentsForBookings(tx, [...new Set(others.map((payment) => payment.bookingId))]);
  for (const other of others) cents += (await readNoteOnlyRefunds(tx, other.id)).cents;
  return cents;
}
