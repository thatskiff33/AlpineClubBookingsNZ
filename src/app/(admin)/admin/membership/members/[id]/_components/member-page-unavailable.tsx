"use client"

import type { ReactNode } from "react"
import { getAdminPage } from "@/lib/admin-hubs"

/**
 * The member page before a member is shown: while it loads, when the member
 * is not found, and when the read fails. The member's name is the h1 once it
 * has loaded; until then the page still needs its one level-1 heading
 * (`INV-PUB-006`), so this carries the page's own name out of sight.
 */
export function MemberPageUnavailable({
  banner,
  alert,
  children,
}: {
  banner: ReactNode
  alert: ReactNode
  children: ReactNode
}) {
  return (
    <div>
      {banner}
      {alert}
      <h1 className="sr-only">{getAdminPage("member-detail").label}</h1>
      {children}
    </div>
  )
}
