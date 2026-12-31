/**
 * The email-registry entries of the officers' alerts about bank-transfer
 * money on a booking's Xero invoice: the recorded amount needs checking
 * (`admin-bank-transfer-settlement-figure`, #3979), and a cancelled booking's
 * invoice holds money the app cannot place (`admin-late-cash-after-cancel`,
 * ALP-1131, ALP-1136, `INV-PAY-184`, `INV-PAY-188`); and a bank transfer refund
 * waits for an officer's check (`admin-bank-refund-held`, ALP-1230,
 * `INV-PAY-195`). Defined here, beside each other, so
 * `email-message-registry.ts`, past its size ceiling, spreads each kind once
 * (the `email-message-external-alerts.ts` pattern). Each sample is the sender's
 * own wording.
 */
import { heldRefundNote } from "@/lib/bank-refund-held-note";
import { ibSettlementFigureParagraph } from "@/lib/ib-settlement-figure-note";
import { lateCashAfterCancelParagraph } from "@/lib/late-cash-after-cancel-note";

/** Default subjects and bodies, for the audit defaults' base map. */
export const BANK_TRANSFER_ALERT_DEFAULTS = {
  // #3979 (`INV-PAY-125`): a recorded bank-transfer amount that needs a person.
  "admin-bank-transfer-settlement-figure": {
    "defaultSubject": "Bank transfer amount needs checking: {{memberName}}",
    "defaultBody": "Bank Transfer Amount Needs Checking\n\nThe amount recorded for this booking's bank transfer needs a person to check it.\n\n{{settlementFigureNote}}\n\nMember: {{memberName}}\nCheck-in: {{checkIn}}\nCheck-out: {{checkOut}}\nBooking: {{bookingId}}\nAmount recorded: {{amount}}\nCash Xero shows: {{paidAmount}}\nBooking owes: {{amountOwing}}\nXero invoice: {{xeroInvoiceNumber}}\nOpen the invoice in Xero: {{xeroObjectUrl}}\n\nOpen Booking: {{bookingUrl}}\nView Payments: {{reviewUrl}}"
  },
  // ALP-1131 (`INV-PAY-184`): money on a cancelled booking's invoice the app can't place.
  "admin-late-cash-after-cancel": {
    "defaultSubject": "Money on a cancelled booking's invoice: {{memberName}}",
    "defaultBody": "Money on a Cancelled Booking's Invoice\n\nThis booking's invoice holds bank transfer money the app can't place. The app has not refunded or credited that money, so a person needs to check it.\n\n{{lateCashNote}}\n\nMember: {{memberName}}\nCheck-in: {{checkIn}}\nCheck-out: {{checkOut}}\nBooking reference: {{bookingReference}}\nAmount to check: {{amount}}\nInvoice shows: {{paidAmount}}\nXero invoice: {{xeroInvoiceNumber}}\nOpen the invoice in Xero: {{xeroObjectUrl}}\n\nOpen Booking: {{bookingUrl}}\nView Payments: {{reviewUrl}}"
  },
  // ALP-1230 (`INV-PAY-195`): a bank transfer refund waits for an officer's check.
  "admin-bank-refund-held": {
    "defaultSubject": "Bank transfer refund to check: {{memberName}}",
    "defaultBody": "Bank Transfer Refund to Check\n\nThis refund needs a person to check the club's bank account.\n\n{{heldRefundNote}}\n\nMember: {{memberName}}\nCheck-in: {{checkIn}}\nCheck-out: {{checkOut}}\nBooking reference: {{bookingReference}}\nRefund to check: {{amount}}\n\nOpen the refund: {{reviewUrl}}\nOpen Booking: {{bookingUrl}}"
  },
} as const;

/** The tokens an override of each alert's body must keep. */
export const BANK_TRANSFER_ALERT_REQUIRED_TOKENS = {
  // #3979: {{settlementFigureNote}} says what needs a person (the figure kept,
  // the member over- or under-paid) and who corrects a recorded figure.
  "admin-bank-transfer-settlement-figure": [
    "memberName",
    "reviewUrl",
    "settlementFigureNote",
    "xeroObjectUrl",
  ],
  // ALP-1131, ALP-1136: {{lateCashNote}} says why the app can't place the money,
  // what an earlier notice covered, and what to do about it.
  "admin-late-cash-after-cancel": [
    "bookingReference",
    "lateCashNote",
    "memberName",
    "reviewUrl",
    "xeroInvoiceNumber",
    "xeroObjectUrl",
  ],
  // ALP-1230: {{heldRefundNote}} names the credit notes, what to check and the two answers.
  "admin-bank-refund-held": ["bookingReference", "heldRefundNote", "memberName", "reviewUrl"],
};

/** When each alert goes and how often, for the registry's `TEMPLATE_TRIGGER_METADATA`. */
export const BANK_TRANSFER_ALERT_TRIGGERS = {
  "admin-bank-transfer-settlement-figure": {
    triggerSummary:
      "Xero reported a booking's bank-transfer invoice paid, and the app either kept the amount it had recorded instead of the cash the invoice collected, or the cash is not what the booking owes; or a Xero credit note the app had counted as refunded on the transfer stopped counting and left the recorded amount above the booking",
    frequency:
      "Once per booking and invoice, when the payment is first recorded - the record is written with the payment, and the email is re-sent on a later Xero delivery only if it had not gone out. For a credit note that stopped counting, once each time that leaves the recorded amount above the booking, from the Xero inbound job, usually within half an hour",
  },
  "admin-late-cash-after-cancel": {
    triggerSummary:
      "Xero reported a cancelled booking's bank-transfer invoice paid, and the app cannot place some of the money on it - the invoice shows more than the app's receipts hold and the app cannot tell how much was paid before the cancellation, or the money rests on a refund task closed as Raised in error and the payments on the invoice may have changed since - so it raised no refund task for that money and credited none of it",
    frequency:
      "Once for each invoice and higher total, and again when a new payment appears on the invoice after a refund task was closed as Raised in error. If nobody received it, it is sent again on a later Xero delivery or by the Xero inbound job, up to three times in all; after that the Stuck states page shows the booking",
  },
  "admin-bank-refund-held": {
    triggerSummary:
      "A cancellation or a booking change would refund a bank transfer payment, and a credit note in Xero may be the paperwork for a refund already made or for a second one - so that part of the refund is on hold on the Refund requests page, or on the refund list with a check to make before it is paid",
    frequency:
      "Once for each refund put on hold or on the list to check, within about 40 minutes. If nobody received it, it is sent again by the Xero inbound job, up to three times in all; after that the Stuck states page shows the booking",
  },
};

/** The tokens these alerts add to the registry's approved list. */
export const BANK_TRANSFER_ALERT_TOKENS = [
  // #3979: the bank-transfer settlement alert's what-needs-a-person sentence.
  "settlementFigureNote",
  // ALP-1131: the late-cash notice's figures and instruction.
  "lateCashNote",
  // ALP-1230: the held refund's credit notes, the check and the two answers.
  "heldRefundNote",
] as const;

/** The preview sample for one of these tokens, or undefined for any other token. */
export function bankTransferAlertSampleValue(token: string): string | undefined {
  // #3979: previewed as the kept-figure arm - the case the alert exists for;
  // the owed-only arm is the sender's other branch.
  if (token === "settlementFigureNote") {
    return ibSettlementFigureParagraph({ keptReason: "folded-refund", owed: null, hasSupplementaryInvoice: false });
  }
  // ALP-1131: previewed as a second notice, the arm that names every figure.
  if (token === "lateCashNote") {
    return lateCashAfterCancelParagraph({ invoiceCash: "$170.00", receipts: "$100.00", justRecorded: null, toldOf: "$150.00", sinceTold: "$20.00", newMoney: "$20.00", otherInvoice: false, sharedInvoice: false, closedTask: null });
  }
  // ALP-1230: previewed as a held refund, the usual case.
  if (token === "heldRefundNote") {
    return heldRefundNote({ held: true, amount: "$200.00", notes: [{ number: "CN-0042", amount: "$200.00", recordedOn: "3 Jul 2026" }], refundRaisedOn: "1 Jul 2026", onRecordAsAt: "3 Jul 2026", onRecord: [{ how: "by-hand", phrase: "$200.00 by bank transfer or in cash, marked paid 2 Jul 2026" }] });
  }
  return undefined;
}
