"use client";

import { useClubTime } from "@/components/club-time-provider";
import {
  DIAGNOSTICS_RECORD_LOOKUP_LIMIT_DESCRIPTIONS,
  type DiagnosticsRecordLookupLimit,
} from "@/lib/ai-diagnostics-blockers";
import { requireInstant } from "@/lib/club-time";
import type { AiDiagnosticsProvisionRecord } from "@/lib/diagnostics/tools/provision-note";

/**
 * THE "RECORD LOOKUPS" ROW of the status block (ALP-944).
 *
 * It replaces a raw `databaseState` token ("not_configured", "verified") that told
 * an operator neither what the role was nor what to do. Three plain statements
 * instead: what the read-only database role is for, whether lookups work right now
 * (and if not, the same sentence a refused lookup gives the model), and what the
 * deploy last did about it. Detailed tier only: the page renders it for a reader
 * with `support:view`, the same audience that was shown the raw state.
 *
 * A client component only so the "set up on" instant is shown in the club's own
 * timezone through `useClubTime` (INV-CONFIG-002), the same way the key card
 * shows when its key was set.
 */
export function RecordLookupsStatus({
  recordLookups,
  provisioned,
}: {
  recordLookups: DiagnosticsRecordLookupLimit | null;
  provisioned: AiDiagnosticsProvisionRecord | null;
}) {
  const clubTime = useClubTime();
  const setUp = provisioned
    ? `Set up by the deploy on ${clubTime.instantDateTime(requireInstant(provisioned.at))}${
        provisioned.release ? `, release ${provisioned.release}` : ""
      }.`
    : "The deploy has not set this up yet.";

  return (
    <div className="mt-2 flex flex-col gap-1">
      <div className="flex justify-between gap-4 sm:max-w-[calc(50%-0.75rem)]">
        <span className="text-muted-foreground">Record lookups</span>
        <span>{recordLookups === null ? "Working" : "Not available"}</span>
      </div>
      <p className="text-muted-foreground">
        Looking up a booking, member or payment uses a separate read-only database
        login that can see only the fields AI Diagnostics needs. Explaining how the
        system works does not use it, so questions are still answered while it is
        not available.
      </p>
      {recordLookups !== null && (
        <p>{DIAGNOSTICS_RECORD_LOOKUP_LIMIT_DESCRIPTIONS[recordLookups]}</p>
      )}
      <p className="text-muted-foreground">{setUp}</p>
    </div>
  );
}
