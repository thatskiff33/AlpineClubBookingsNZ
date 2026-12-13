"use client";

import { adminMenuPath } from "@/lib/admin-menu-path";
import { useEffectiveIsFullAdmin } from "@/hooks/use-effective-is-full-admin";
import { AccessRoleManager } from "./_components/access-role-manager";

export default function AccessRolesPage() {
  const actorIsFullAdmin = useEffectiveIsFullAdmin();

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold">Access Roles</h1>
        <p className="text-sm text-muted-foreground">
          Configure the admin access roles that can be assigned from {adminMenuPath("members")}. Editing a role applies to every member holding it on their
          next request.
        </p>
      </div>
      <AccessRoleManager actorIsFullAdmin={actorIsFullAdmin} />
    </div>
  );
}
