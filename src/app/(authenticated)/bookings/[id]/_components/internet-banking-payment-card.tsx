import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import type { BoundClubFormat } from "@/lib/club-format-bound";
import { CHANGE_INVOICE_FOLLOWS_SENTENCE, CHANGE_INVOICE_LABEL, CHANGE_INVOICES_BILLED_SEPARATELY_SENTENCE } from "@/lib/booking-modified-email-copy";
import { xeroInvoiceDisplayName } from "@/lib/xero-invoice-display";
import { loadBookingDetailChangeInvoices } from "../_lib/booking-detail-change-invoices";
import type { BookingDetailRecord } from "../_lib/load-booking-detail";
import type { BookingDetailViewer } from "../_lib/booking-detail-viewer";
import type { BookingDetailEditAccess } from "../_lib/booking-detail-edit-access";
import type { BookingDetailPayment } from "../_lib/booking-detail-payment";

/**
 * The member's Internet Banking card, rendered by `BookingPaymentCards` while
 * the booking's own payment is owed. Its amount due and Xero invoice are the
 * primary invoice's.
 *
 * #5528 (`INV-PAY-169`, owner decision 27 Nov 2026, "invoice to follow"): a
 * change billed on a supplementary invoice of its own is named once Xero has
 * raised it, and said to follow until then, in the "Booking Modified" email's
 * own words (`CHANGE_INVOICE_FOLLOWS_SENTENCE`). Each raised one is listed
 * with its amount where known, and said to be billed apart from "Amount due"
 * (#5528 review). An async server component so it reads those invoices only
 * when the card renders.
 */
export async function InternetBankingPaymentCard({
  booking,
  viewer,
  access,
  payment,
  money,
  description,
}: {
  booking: BookingDetailRecord;
  viewer: BookingDetailViewer;
  access: BookingDetailEditAccess;
  payment: BookingDetailPayment;
  money: BoundClubFormat;
  /** The club's rendered "Internet Banking pending" message (`renderBookingDetailMessages`). */
  description: string;
}) {
  const internetBankingPayment = payment.internetBankingPayment;
  if (!internetBankingPayment) return null;
  const changeInvoices = await loadBookingDetailChangeInvoices({ booking, viewer, access, payment });
  return (
    <Card className="border-warning-6 bg-warning-3">
      <CardHeader>
        <CardTitle headingLevel={2} className="text-warning-11">Internet Banking Payment</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm text-warning-11">
        <p>
          {description}
        </p>
        <div className="grid gap-2 sm:grid-cols-2">
          <div>
            <span className="text-warning-11">Amount due:</span>{" "}
            <span className="font-medium">
              {money.cents(internetBankingPayment.amountCents)}
            </span>
          </div>
          {internetBankingPayment.reference ? (
            <div>
              <span className="text-warning-11">Reference:</span>{" "}
              <span className="font-medium">{internetBankingPayment.reference}</span>
            </div>
          ) : null}
          {internetBankingPayment.xeroInvoiceId ? (
            <div>
              <span className="text-warning-11">Xero invoice:</span>{" "}
              <span className="font-medium">
                {xeroInvoiceDisplayName({ number: internetBankingPayment.xeroInvoiceNumber, id: internetBankingPayment.xeroInvoiceId })}
              </span>
            </div>
          ) : internetBankingPayment.xeroInvoiceNumber ? (
            <div>
              <span className="text-warning-11">Xero invoice:</span>{" "}
              <span className="font-medium">{internetBankingPayment.xeroInvoiceNumber}</span>
            </div>
          ) : null}
          {changeInvoices?.invoices.map((invoice) => (
            <div key={invoice.name}>
              <span className="text-warning-11">{CHANGE_INVOICE_LABEL}:</span>{" "}
              <span className="font-medium">{invoice.name}</span>
              {invoice.amountCents !== null ? ` (${money.cents(invoice.amountCents)})` : null}
            </div>
          ))}
        </div>
        {changeInvoices?.invoices.length ? <p>{CHANGE_INVOICES_BILLED_SEPARATELY_SENTENCE}</p> : null}
        {changeInvoices?.awaitingInvoice ? <p>{CHANGE_INVOICE_FOLLOWS_SENTENCE}</p> : null}
      </CardContent>
    </Card>
  );
}
