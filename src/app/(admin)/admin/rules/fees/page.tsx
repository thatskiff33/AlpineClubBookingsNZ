import { redirect } from "next/navigation";
import {
  canAccessConsolidatedFeesPage,
  getFirstAccessibleAdminHref,
} from "@/lib/admin-permissions";
import { effectiveAdminPermission } from "@/lib/effective-admin-permission";
import { feesSectionEditAccess } from "./_components/fees-access";
import { FeesPageClient } from "./_components/fees-page-client";

// Consolidated fee console (#1933, E7). Admission is OR (bookings OR finance
// view); the layout already enforces it, and this server guard is belt-and-
// braces. The permission matrix is resolved server-side (definition-backed roles
// live in the DB) so each section receives the right per-area edit flag.
export default async function FeesPage() {
  // The previewed role during a role preview (#4812), which is view only.
  const effective = await effectiveAdminPermission();
  if (!effective) {
    redirect("/login");
  }

  if (!canAccessConsolidatedFeesPage(effective.matrix)) {
    redirect(getFirstAccessibleAdminHref(effective.input) ?? "/dashboard");
  }

  const { hutFeesCanEdit, financeCanEdit } = effective.previewing
    ? { hutFeesCanEdit: false, financeCanEdit: false }
    : feesSectionEditAccess(effective.matrix);

  return (
    <FeesPageClient
      hutFeesCanEdit={hutFeesCanEdit}
      financeCanEdit={financeCanEdit}
    />
  );
}
