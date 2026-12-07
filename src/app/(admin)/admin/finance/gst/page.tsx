import { AdminPageHeader } from "@/components/admin/admin-page-header"

import { ClubTaxCard } from "./_components/club-tax-card"

/**
 * Finance › GST (ALP-757): the club's GST registration history, one dated
 * period at a time. Not gated on the Xero module: the member-money journal and
 * the app's own booking invoice read the same schedule whether Xero is on or
 * off. Finance view reads; changing it is Full Admin, enforced by
 * `/api/admin/club-tax`.
 */
export default function GstPage() {
  return (
    <div className="max-w-6xl space-y-6 p-6">
      <AdminPageHeader
        eyebrow="Finance"
        title="GST"
        description="Whether the club is GST-registered, at what rate, and how it files its GST returns, for every period since the club started taking bookings in the app."
      />
      <ClubTaxCard />
    </div>
  )
}
