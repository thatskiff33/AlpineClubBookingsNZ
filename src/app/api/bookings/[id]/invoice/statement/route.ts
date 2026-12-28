import { NextRequest, NextResponse } from "@/lib/member-booking-reply";

import { prepareBookingInvoiceDownload } from "@/app/(authenticated)/bookings/[id]/_lib/booking-invoice-download";
import { bookingInvoicePdfResponse } from "@/app/(authenticated)/bookings/[id]/_lib/booking-invoice-pdf-response";
import { auth } from "@/lib/auth";
import { BOOKING_INVOICE_DOWNLOAD_BOOKING_LIMIT, BOOKING_INVOICE_DOWNLOAD_MEMBER_LIMIT } from "@/lib/booking-invoice-rate-limits";
import { checkRateLimit, getClientIp, rateLimitedResponse } from "@/lib/rate-limit";
import { requireActiveSessionUser } from "@/lib/session-guards";

/**
 * GET /api/bookings/[id]/invoice/statement (#5292)
 *
 * Downloads the booking statement: one PDF of the invoice number, each credit
 * note, the payments and the balance, from the app's own records. Offered only
 * beside the booking's Xero invoice (`XERO_INVOICE`), for exactly the viewers
 * the booking page offers that invoice to; anything else is `404`. Takes no id
 * but the booking's, calls nothing outside the app, and writes one audit row per
 * successful download.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorised" }, { status: 401 });
  }
  const inactiveResponse = await requireActiveSessionUser(session.user.id, {
    sessionUser: session.user,
  });
  if (inactiveResponse) return inactiveResponse;

  // The same budgets as the invoice and credit notes: the per-member one first;
  // the per-booking one (shared with them) only once the caller is authorised
  // and the statement is on offer.
  const memberLimit = await checkRateLimit(BOOKING_INVOICE_DOWNLOAD_MEMBER_LIMIT, session.user.id);
  if (!memberLimit.success) return rateLimitedResponse(memberLimit);

  const download = await prepareBookingInvoiceDownload(id, session, { kind: "STATEMENT" }, {
    ipAddress: getClientIp(request),
    chargeBookingLimit: () => checkRateLimit(BOOKING_INVOICE_DOWNLOAD_BOOKING_LIMIT, id),
  });
  return bookingInvoicePdfResponse(download, "statement");
}
