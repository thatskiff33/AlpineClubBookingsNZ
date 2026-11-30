"use client"

import { BackLink } from "@/components/admin/back-link"
import { getAdminPage } from "@/lib/admin-hubs"

/**
 * The member page's body before a member is shown: while it loads, when the
 * member is not found, and when the read fails. The member's name is the h1
 * once it has loaded; until then the page still needs its one level-1 heading
 * (`INV-PUB-006`), so this carries the page's own name out of sight.
 *
 * It renders inside the page's own wrapper, after the view-only banner and the
 * Xero recovery alert, never around them: the alert has to stay mounted, and
 * keep keyboard focus, while the page moves between these states and the
 * loaded member.
 */
export function MemberPageUnavailable({
  loading,
  error,
  backHref,
  backLabel,
}: {
  loading: boolean
  error: string
  backHref: string
  backLabel: string
}) {
  return (
    <>
      <h1 className="sr-only">{getAdminPage("member-detail").label}</h1>
      {loading ? (
        <div className="py-12 text-center">
          <p className="text-sm text-muted-foreground">Loading member details...</p>
        </div>
      ) : (
        <div className="space-y-4">
          <BackLink href={backHref} label={backLabel} />
          <div className="p-3 bg-danger-3 border border-danger-6 text-danger-11 rounded-md text-sm">
            {error || "Member not found"}
          </div>
        </div>
      )}
    </>
  )
}
