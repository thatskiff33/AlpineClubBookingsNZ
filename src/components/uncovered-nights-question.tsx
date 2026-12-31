"use client";

import type { ReactNode } from "react";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { UncoveredNightsList } from "@/components/uncovered-nights-list";
import { ADULT_SUPERVISION_REASON_MAX, type UncoveredChildNights } from "@/lib/adult-supervision-question";

/**
 * The nights a booking cannot be confirmed for yet, and the box for a reason
 * (`INV-HOST-058`): the member's draft, its payment step, and an officer's confirm.
 * The caller says what the reason does and owns the button that sends it.
 */
export function UncoveredNightsQuestion({
  id,
  childNights,
  explanation,
  reasonLabel,
  reason,
  onReasonChange,
  disabled,
}: {
  id: string;
  childNights: readonly UncoveredChildNights[];
  explanation: ReactNode;
  reasonLabel: string;
  reason: string;
  onReasonChange: (value: string) => void;
  disabled?: boolean;
}) {
  return (
    <div className="space-y-2 rounded-md border border-warning-6 bg-warning-3 p-4 text-sm text-warning-11">
      <div role="alert" className="space-y-2">
        <p className="font-medium">A child is staying with no adult who has agreed to come</p>
        <UncoveredNightsList id={`${id}-nights`} childNights={childNights} />
        <p>{explanation}</p>
      </div>
      <Label htmlFor={`${id}-reason`}>{reasonLabel}</Label>
      <Textarea
        id={`${id}-reason`}
        aria-describedby={`${id}-nights`}
        className="bg-card"
        rows={3}
        maxLength={ADULT_SUPERVISION_REASON_MAX}
        value={reason}
        disabled={disabled}
        onChange={(event) => onReasonChange(event.target.value)}
      />
    </div>
  );
}
