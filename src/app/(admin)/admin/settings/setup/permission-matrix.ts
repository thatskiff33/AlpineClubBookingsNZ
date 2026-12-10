import { redirect } from "next/navigation";
import { effectiveAdminPermission } from "@/lib/effective-admin-permission";

/** The setup pages' matrix: the previewed role, at view level, during a role preview (#4812). */
export async function loadAdminSetupPermissionMatrix() {
  const effective = await effectiveAdminPermission();

  if (!effective) {
    redirect("/login");
  }

  return effective.matrix;
}
