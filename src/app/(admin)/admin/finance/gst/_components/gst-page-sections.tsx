import { ClubTaxCard } from "./club-tax-card"
import { GstNumberCard } from "./gst-number-card"
import { StripeFeeTaxCard } from "./stripe-fee-tax-card"

/**
 * The Finance GST page's three cards. Each keeps its own view-only banner:
 * they are siblings, and a shared banner would need a fresh owner decision
 * (`docs/ARCHITECTURE.md`, the sibling-banner rule).
 */
export function GstPageSections() {
  return (
    <div className="space-y-6">
      <ClubTaxCard />
      <GstNumberCard />
      <StripeFeeTaxCard />
    </div>
  )
}
