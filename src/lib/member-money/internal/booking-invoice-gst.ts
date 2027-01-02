import type { Prisma } from "@prisma/client";
import type { RecordedBookingGst } from "../../booking-invoice-access";
import { eventPosted, readBookingChargeLegs } from "./booking-journal-read";
import { memberMoneyEventKeys } from "./keys";
import { coverBookingInvoiceLines } from "./primary-invoice-plan";

/**
 * The GST the journal recorded for a booking, for the app's own "Tax invoice"
 * (#5291). A read only. The figure is the live tax of the posted charge legs,
 * summed over the stay and its change fees; it is never worked out again from
 * the total, so it is the journal's to the cent, rounding included.
 *
 * The document's stay and fee cents must be exactly what the journal's charge
 * carries (`coverBookingInvoiceLines`, the match the Xero invoice also takes):
 * `DIFFERS` when they are not, or when a charge carries no tax treatment.
 * `NOT_CHARGED` when the booking's charge (R01) is not in the journal: a booking
 * not charged yet, or one older than the journal (#4521 posts those).
 */
export async function readBookingInvoiceGst(
  db: Pick<Prisma.TransactionClient, "memberMoneyEvent" | "memberMoneyLine">,
  input: { bookingId: string; stayCents: number; feeCents: number },
): Promise<RecordedBookingGst> {
  const { bookingId, stayCents, feeCents } = input;
  if (!(await eventPosted(db, memberMoneyEventKeys.bookingCharge(bookingId)))) return { kind: "NOT_CHARGED" };
  const postedLegs = await readBookingChargeLegs(db, bookingId);
  const covered = coverBookingInvoiceLines({ bookingId, stayCents, feeCents, postedLegs });
  if ("reason" in covered) return { kind: "DIFFERS" };
  if (covered.coverage.some((component) => component.taxCode === null)) return { kind: "DIFFERS" };
  const components = covered.stay ? [covered.stay, ...covered.fees] : covered.fees;
  return { kind: "GST", gstCents: components.reduce((sum, component) => sum + component.taxCents, 0) };
}
