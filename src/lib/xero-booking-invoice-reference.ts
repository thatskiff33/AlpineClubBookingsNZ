/**
 * THE REFERENCE A BOOKING'S XERO INVOICE CARRIES, written and read in one place
 * (`INV-SSOT-001`, `INV-INT-058`, ALP-1198). Each names its booking, or its
 * group, by the short id as stored.
 *
 * It is read where an officer gives an invoice by number: two $200.00 invoices of
 * one member look the same by contact and amount, and the reference is all that
 * says whose each is. The words are on invoices already in Xero, so a form that
 * is no longer written stays here to be read. The reference of a member's joining
 * fee is here for the same reading, and a subscription's is on its charge.
 */
import { SHORT_BOOKING_ID_LENGTH, storedShortBookingId } from "@/lib/booking-reference";
import { prisma } from "@/lib/prisma";
import { exactPrefix } from "@/lib/prisma-exact-prefix";
import { invoicesOfAppCharges, type NamedInvoice } from "@/lib/subscription-cover-facts";

/** What stands before the short id in each reference the app writes. */
const BEFORE_BOOKING = {
  own: "Booking",
  extra: "Supplementary for booking",
  furtherExtra: "Further supplementary for booking",
  organiserExtra: "Group place",
  keptLatePayment: "Kept late payment for booking",
  refundReversal: "Failed card refund back in Stripe, booking",
} as const;
const BEFORE_GROUP = "Group settlement";

const originalInvoice = (invoiceId: string | null | undefined) => (invoiceId ? ` (original: ${invoiceId})` : "");
const names = (before: string, id: string) => `${before} ${storedShortBookingId(id)}`;

export const bookingInvoiceReference = (bookingId: string) => names(BEFORE_BOOKING.own, bookingId);
export const extraInvoiceReference = (bookingId: string, originalInvoiceId: string | null | undefined) => `${names(BEFORE_BOOKING.extra, bookingId)}${originalInvoice(originalInvoiceId)}`;
export const furtherExtraInvoiceReference = (bookingId: string, originalInvoiceId: string | null | undefined) => `${names(BEFORE_BOOKING.furtherExtra, bookingId)}${originalInvoice(originalInvoiceId)}`;
/** A joiner's extra, billed to the group's organiser. */
export const organiserExtraInvoiceReference = (bookingId: string, combinedInvoiceId: string | null) => `${names(BEFORE_BOOKING.organiserExtra, bookingId)} extra (combined invoice: ${combinedInvoiceId})`;
export const keptLatePaymentInvoiceReference = (bookingId: string) => names(BEFORE_BOOKING.keptLatePayment, bookingId);
/** The close day stays in it even when the invoice is dated the next open day. */
export const refundReversalInvoiceReference = (bookingId: string, closedOn: string) => `${names(BEFORE_BOOKING.refundReversal, bookingId)}, closed ${closedOn}`;
export const groupInvoiceReference = (groupBookingId: string) => names(BEFORE_GROUP, groupBookingId);

/** One of the forms above, whatever follows it. Either case, as a person may copy the id from a screen that shows it in capitals. */
const NAMES_AN_ID = new RegExp(`^\\s*(${[...Object.values(BEFORE_BOOKING), BEFORE_GROUP].join("|")}) ([a-z0-9]{${SHORT_BOOKING_ID_LENGTH}})(?![a-z0-9])`, "i");

/** The booking, or the group, a reference names in one of the forms above, where this app holds it. */
async function heldBookingNamedBy(reference: string | null | undefined): Promise<{ kind: "booking" | "group"; shortId: string } | null> {
  const [, before, id] = NAMES_AN_ID.exec(reference ?? "") ?? [];
  if (!before || !id) return null;
  const held = { OR: [...new Set([id, id.toLowerCase()])].map((shortId) => ({ id: exactPrefix(shortId) })) };
  const kind = before.toLowerCase() === BEFORE_GROUP.toLowerCase() ? "group" : "booking";
  const found = kind === "group"
    ? await prisma.groupBooking.findFirst({ where: held, select: { id: true } })
    : await prisma.booking.findFirst({ where: held, select: { id: true } });
  return found && { kind, shortId: id.toLowerCase() };
}

/**
 * Whether an invoice's reference names a booking or a group this app holds. Only an
 * id it holds counts, so a person's own words ("Booking transfer") name nobody.
 */
export const namesABooking = async (reference: string | null | undefined): Promise<boolean> => (await heldBookingNamedBy(reference)) !== null;

/**
 * Whether an invoice's reference names some other booking than `bookingId`, or a
 * whole group, by the same lookup. Bookings made within about 36 milliseconds of
 * each other share a short id, and are not told apart.
 */
export async function namesAnotherBooking(reference: string | null | undefined, bookingId: string): Promise<boolean> {
  const named = await heldBookingNamedBy(reference);
  return named !== null && (named.kind === "group" || named.shortId !== storedShortBookingId(bookingId).toLowerCase());
}

const BEFORE_JOINING_FEE = "Entrance fee (";
/** The FULL member id, not a short one: another member's joining fee is found by this reference (#1886). */
export const joiningFeeInvoiceReference = (categoryLabel: string, memberId: string) => `${BEFORE_JOINING_FEE}${categoryLabel}) - ${memberId}`;

/** Whether an invoice's reference is one the app gives a member's joining fee or subscription. Their own Retry looks it up by that reference, so it is never a booking's. */
export async function billsAMembershipFee(reference: string | null | undefined): Promise<boolean> {
  return (await membershipFeeInvoices([{ reference }])).size > 0;
}

/** Which of these invoices the app raised for a joining fee or a subscription, whoever's contact each is on: none of them was made by hand (ALP-1396). */
export async function membershipFeeInvoices<T extends NamedInvoice>(invoices: readonly T[]): Promise<ReadonlySet<T>> {
  const ofCharges = await invoicesOfAppCharges(prisma, invoices);
  return new Set(invoices.filter((invoice) => ofCharges.has(invoice) || invoice.reference?.startsWith(BEFORE_JOINING_FEE)));
}
