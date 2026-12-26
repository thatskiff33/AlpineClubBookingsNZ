/**
 * The email-registry entries of the two "needs a manual invoice" alerts: an
 * approved school booking and an approved member whole-lodge booking that no
 * Xero invoice was raised for. Defined here, beside each other, so
 * `email-message-registry.ts`, past its size budget, spreads each kind once
 * (the `email-message-external-alerts.ts` pattern).
 */

/**
 * ALP-1143: `{{manualInvoiceNote}}` says why no Xero invoice was raised (Xero is
 * off, or its setting could not be read); an override without it could not.
 */
export const MANUAL_INVOICE_ALERT_REQUIRED_TOKENS = {
  "admin-school-manual-invoice": ["manualInvoiceNote"],
  "admin-whole-lodge-manual-invoice": ["manualInvoiceNote"],
};

/** When each alert goes and how often, for the registry's `TEMPLATE_TRIGGER_METADATA`. */
export const MANUAL_INVOICE_ALERT_TRIGGERS = {
  "admin-school-manual-invoice": {
    triggerSummary:
      "Approved school booking-request converted while the Xero module is off or its setting could not be read, so no invoice was raised",
    frequency:
      "Once per conversion, to admins opted into public booking-request alerts",
  },
  "admin-whole-lodge-manual-invoice": {
    triggerSummary:
      "Approved member whole-lodge request converted while the Xero module is off or its setting could not be read, so no invoice was raised for the confirmed booking",
    frequency:
      "Once per conversion, to admins opted into public booking-request alerts",
  },
};
