"use client";

import { adminMenuPath } from "@/lib/admin-menu-path";
import { XeroSyncNowButton } from "@/components/admin/xero-sync-now-button";
import { Badge } from "@/components/ui/badge";
import { ExternalLink } from "lucide-react";
import { buildXeroContactUrl } from "@/lib/xero-links";
import type { MemberDetail } from "../_types";

export function MemberXeroContactSummary({
  member,
  xeroOrgShortCode,
  onSynced,
}: {
  member: MemberDetail;
  onSynced?: () => void | Promise<void>;
  /**
   * Organisation short code for the contact deep link, or null when
   * unavailable — the link then degrades to the generic session-scoped Xero
   * URL, it is never hidden (#2283).
   */
  xeroOrgShortCode: string | null;
}) {
  return (
    <div className="text-sm">
      <p className="text-muted-foreground">Xero Contact</p>
      <XeroSyncNowButton target={{ scope: "member", id: member.id }} onSynced={onSynced} />
      <div className="mt-1 space-y-2 font-medium">
        <div>
          {member.xeroContactId ? (
            <a
              href={buildXeroContactUrl(member.xeroContactId, {
                shortCode: xeroOrgShortCode,
              })}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-info-11 hover:underline"
            >
              {member.xeroContactId}
              <ExternalLink className="h-3 w-3" />
            </a>
          ) : (
            "Not linked"
          )}
        </div>
        {!member.xeroContactId && (
          <p className="text-xs text-warning-11">
            Membership refresh skips unlinked members. Link or create a Xero
            contact before expecting subscription status to update
            automatically.
          </p>
        )}
        {/*
          #2623 T7: the member merge and account-deletion refusals read the very
          same open-operation predicate. Before this was shown here, a member
          whose Xero link had since been repaired looked completely clean on
          this page while both lifecycle operations kept refusing them, and
          nothing said the remedy lived on the Xero Operations screen.
        */}
        {member.xeroContactLifecycleBlocker && (
          <p className="text-xs text-warning-11" data-testid="xero-lifecycle-blocker">
            Member merge and account deletion are blocked by open Xero contact{" "}
            {member.xeroContactLifecycleBlocker.operationType} operation{" "}
            <span className="font-mono">
              {member.xeroContactLifecycleBlocker.operationId}
            </span>{" "}
            ({member.xeroContactLifecycleBlocker.status}). Wait for it to
            finish, or clear it under {adminMenuPath("xero", { within: ["Xero Operations"] })} with “Resolve
            (fixed in Xero)” once the contact is correct in Xero.
          </p>
        )}
        {member.xeroContactGroups.length > 0 && (
          <div className="flex flex-wrap gap-1">
            {member.xeroContactGroups.map((group) => (
              <Badge
                key={group.id}
                variant="secondary"
                className="bg-success-3 text-success-11 border-success-6"
              >
                {group.name}
              </Badge>
            ))}
          </div>
        )}
        {member.xeroContactId && !member.xeroContactGroupsLoaded && (
          <p className="text-xs text-muted-foreground">
            Cached contact groups have not been refreshed yet.
          </p>
        )}
      </div>
    </div>
  );
}
