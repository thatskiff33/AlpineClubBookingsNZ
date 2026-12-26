"use client";

import { useClubFormat } from "@/components/club-format-provider";
import { useClubTime } from "@/components/club-time-provider";
import { formatStayDateOrNull } from "@/lib/club-time";
import { formatPayloadInstantDate } from "@/lib/payload-instant";
import { formatCents } from "@/lib/utils";

/** What a mark that an overlap was sorted in Xero names (#5682), as the credit request reads send it. */
export interface OverlapMarkDetailFields {
  overlapGrantRequest?: { amountCents: number; createdAt: string; reviewedAt: string | null } | null;
  overlapXeroCashCredit?: { kind: "OVERPAYMENT" | "PREPAYMENT"; documentDate: string | null; totalCents: number } | null;
}

/** The grant and the Xero document a mark names, for the officer deciding it. Nothing for any other request. */
export function OverlapMarkDetails({ request }: { request: OverlapMarkDetailFields }) {
  const format = useClubFormat();
  const clubTime = useClubTime();
  const { overlapGrantRequest: grant, overlapXeroCashCredit: document } = request;
  if (!grant || !document) return null;
  const date = formatStayDateOrNull(document.documentDate, format);
  return (
    <span className="block text-sm">
      {`Grant of ${formatCents(grant.amountCents, format)} on ${formatPayloadInstantDate(clubTime, grant.reviewedAt ?? grant.createdAt)}, beside the Xero ${document.kind === "OVERPAYMENT" ? "overpayment" : "prepayment"} of ${formatCents(document.totalCents, format)}${date ? ` dated ${date}` : ""}. Approve only if finance already refunded or applied this money in Xero.`}
    </span>
  );
}
