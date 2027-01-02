import { AdminPageHeader } from "@/components/admin/admin-page-header"

import { GstPageSections } from "./_components/gst-page-sections"

/**
 * Finance › GST (ALP-757): the club's GST registration history, one dated
 * period at a time, its GST number (#5291), and where the GST Stripe charges on
 * its fee is recorded (#4520). Not gated on the Xero module. Finance view reads.
 * The number is finance edit (`/api/admin/club-gst-number`); the other two are
 * Full Admin (`/api/admin/club-tax`, `/api/admin/stripe-fee-tax`).
 */
export default function GstPage() {
  return (
    <div className="max-w-6xl space-y-6 p-6">
      <AdminPageHeader
        eyebrow="Finance"
        title="GST"
        description="Whether the club is GST-registered, at what rate, and how it files its GST returns, the GST number on the tax invoices this app makes, and where the GST Stripe charges on its fee is recorded."
      />
      <GstPageSections />
    </div>
  )
}
