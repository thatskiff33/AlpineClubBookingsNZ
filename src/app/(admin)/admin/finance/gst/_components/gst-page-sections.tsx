"use client"

import { AdminViewOnlySectionBanner } from "@/components/admin/view-only-action"
import { useFullAdminEditAccess } from "@/hooks/use-admin-area-edit-access"

import { ClubTaxCard } from "./club-tax-card"
import { StripeFeeTaxCard } from "./stripe-fee-tax-card"

/**
 * The Finance GST page's two cards under one view-only banner. Each card can
 * show its own banner when rendered alone; here a second copy would repeat the
 * same Full Admin explanation.
 */
export function GstPageSections() {
  const canEdit = useFullAdminEditAccess()
  return (
    <div className="space-y-6">
      <AdminViewOnlySectionBanner canEdit={canEdit}>
        Every finance admin can see the club&apos;s GST history and where the GST on Stripe&apos;s fee is recorded,
        but changing either needs Full Admin. Ask a Full Admin if either looks wrong.
      </AdminViewOnlySectionBanner>
      <ClubTaxCard renderViewOnlyBanner={false} ancestorRendersViewOnlyBanner />
      <StripeFeeTaxCard renderViewOnlyBanner={false} ancestorRendersViewOnlyBanner />
    </div>
  )
}
