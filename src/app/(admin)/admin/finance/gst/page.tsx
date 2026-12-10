import { AdminPageHeader } from "@/components/admin/admin-page-header"

import { GstPageSections } from "./_components/gst-page-sections"

/**
 * Finance › GST (ALP-757): the club's GST registration history, one dated
 * period at a time, and where the GST Stripe charges on its fee is recorded
 * (#4520). Not gated on the Xero module. Finance view reads; changing either
 * is Full Admin, enforced by `/api/admin/club-tax` and `/api/admin/stripe-fee-tax`.
 */
export default function GstPage() {
  return (
    <div className="max-w-6xl space-y-6 p-6">
      <AdminPageHeader
        eyebrow="Finance"
        title="GST"
        description="Whether the club is GST-registered, at what rate, and how it files its GST returns, and where the GST Stripe charges on its fee is recorded."
      />
      <GstPageSections />
    </div>
  )
}
