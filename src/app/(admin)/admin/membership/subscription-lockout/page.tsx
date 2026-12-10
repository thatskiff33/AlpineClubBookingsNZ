import { redirect } from "next/navigation";
import { effectiveAdminPermission } from "@/lib/effective-admin-permission";
import { BackLink } from "@/components/admin/back-link";
import { SubscriptionLiabilityRuleSection } from "@/components/admin/subscription-liability-rule-section";
import { SubscriptionLockoutSettingsPanel } from "@/components/admin/subscription-lockout-settings-panel";
import { adminLink, getAdminPage } from "@/lib/admin-hubs";

// Thin server wrapper. This page (support area) embeds a panel whose backing
// APIs enforce OTHER areas — membership-lockout-settings (membership), the four
// Xero endpoints (finance), and age-tier-settings (bookings). The matrix is
// computed server-side because definition-backed roles live in the DB and cannot
// be resolved client-side (same reason the layout precomputes it for the
// sidebar); it is passed down so the panel hides cross-area sections instead of
// fetching into a 403 or stalling on "Loading settings…" (#1598 / #1591 pattern).
// The layout already gates admin access; the session check here is
// belt-and-braces.
export default async function AdminSubscriptionLockoutPage() {
  // The previewed role, at view level, during a role preview (#4812).
  const effective = await effectiveAdminPermission();

  if (!effective) {
    redirect("/login");
  }

  const permissionMatrix = effective.matrix;

  return (
    <div className="space-y-8">
      <div>
        <BackLink {...adminLink("membership-setup")} />
        <h1 className="mt-2 text-2xl font-bold">{getAdminPage("subscription-lockout").label}</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Turn the unpaid-subscription booking lockout on or off, set the
          financial year, configure how a paid subscription is detected in
          Xero, and choose who owes a subscription.
        </p>
      </div>

      <SubscriptionLockoutSettingsPanel permissionMatrix={permissionMatrix} />

      {/* #5190: its own section, with its own Edit and banner, because choosing
          the rule needs membership AND finance edit. Its reads need membership
          view, like the panel above. */}
      {permissionMatrix.membership !== "none" ? (
        <SubscriptionLiabilityRuleSection />
      ) : null}
    </div>
  );
}
