import { redirect } from "next/navigation";
import { effectiveAdminPermission } from "@/lib/effective-admin-permission";
import { BackLink } from "@/components/admin/back-link";
import { adminLink } from "@/lib/admin-hubs";
import { RoomsBedsManager } from "@/components/admin/rooms-beds-manager";

// Thin server wrapper. This page lives under the lodge area, but its manager's
// data comes entirely from the bed-allocation APIs, which enforce the BOOKINGS
// area (no route→area remap — see #1548 PR 2 precedent). The matrix is computed
// server-side (definition-backed roles live in the DB and cannot be resolved
// client-side) and passed down so the manager renders permission-aware instead
// of fetching into a 403 (#1598 / #1591 pattern). The layout already gates admin
// access; the session check here is belt-and-braces.
export default async function AdminRoomsBedsPage() {
  // The previewed role, at view level, during a role preview (#4812).
  const effective = await effectiveAdminPermission();

  if (!effective) {
    redirect("/login");
  }

  const permissionMatrix = effective.matrix;

  return (
    <div className="space-y-6">
      <BackLink {...adminLink("bookings-setup")} />
      <RoomsBedsManager permissionMatrix={permissionMatrix} />
    </div>
  );
}
