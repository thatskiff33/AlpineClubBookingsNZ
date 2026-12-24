"use client";

import { AuditTimeline } from "@/components/audit-timeline";
import { MEMBER_AUDIT_TIMELINE_CATEGORY_OPTIONS } from "@/lib/audit-query";
import { MEMBER_ACTIVITY_VIEW_FORBIDDEN } from "@/lib/member-refusal-copy";

/**
 * The profile's Account Activity timeline: the member's own rows from
 * `GET /api/member/audit-log`, with the member's own wording for a bare 403
 * (#5347) so the page does not carry it.
 */
export function AccountActivityTimeline() {
  return (
    <AuditTimeline
      endpoint="/api/member/audit-log"
      viewForbiddenReason={MEMBER_ACTIVITY_VIEW_FORBIDDEN}
      categoryOptions={MEMBER_AUDIT_TIMELINE_CATEGORY_OPTIONS}
      showMetadata={false}
    />
  );
}
