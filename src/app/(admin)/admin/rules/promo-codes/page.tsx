import { redirect } from "next/navigation";
import { effectiveAdminPermission } from "@/lib/effective-admin-permission";
import { PromoCodesPageClient } from "./promo-codes-page-client";

// Thin server wrapper. This page is bookings area, but its create/edit form
// pulls Xero reference data (chart-of-accounts + items) from the finance area.
// The matrix is computed server-side (definition-backed roles live in the DB and
// cannot be resolved client-side) and passed down so the form only fetches Xero
// data for a finance viewer and degrades to manual code entry otherwise, instead
// of erroring on a 403 (#1598 / #1591 pattern). The layout already gates admin
// access; the session check here is belt-and-braces.
export default async function PromoCodesPage() {
  // The previewed role, at view level, during a role preview (#4812).
  const effective = await effectiveAdminPermission();

  if (!effective) {
    redirect("/login");
  }

  const permissionMatrix = effective.matrix;

  return <PromoCodesPageClient permissionMatrix={permissionMatrix} />;
}
