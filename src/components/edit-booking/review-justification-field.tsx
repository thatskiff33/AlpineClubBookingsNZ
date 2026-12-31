"use client";

import type { RefObject } from "react";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { UncoveredNightsList } from "@/components/uncovered-nights-list";

const NIGHTS_ID = "edit-review-justification-nights";

/**
 * #2104: the required reason when an edit would leave minors with no adult.
 *
 * Moved out of `edit-booking-panel.tsx` (#2690) with its accessibility wiring
 * intact and unchanged, which is the whole risk of moving a field across a
 * component boundary: the `htmlFor`/`id` pair, the `aria-invalid`, the
 * `aria-describedby` that points at the error's own id, and the `role="alert"`
 * on the error itself. The ref is the panel's, because the latch effect scrolls
 * to it from a hook that does not render anything.
 *
 * The inline error sits WITH the field rather than in the panel's bottom
 * `saveError` slot, so a member cannot miss it.
 */
export function ReviewJustificationField({
  value,
  error,
  fieldRef,
  onChange,
  onClearError,
  childNights,
}: {
  value: string;
  error: string;
  fieldRef: RefObject<HTMLTextAreaElement | null>;
  onChange: (value: string) => void;
  onClearError: () => void;
  /** The nights the preview named; empty when only the save has said so. */
  childNights: ReadonlyArray<{ name: string; nights: readonly string[] }>;
}) {
  return (
    <div className="space-y-2 rounded-md border border-warning/20 bg-warning-muted p-4">
      <Label htmlFor="edit-review-justification" className="text-warning">
        Why is no adult staying with a child? (required)
      </Label>
      <p className="text-sm text-warning">
        This change would leave a child staying with no adult who has agreed to come
        {childNights.length > 0 ? " on these nights:" : "."}
      </p>
      {childNights.length > 0 && (
        <UncoveredNightsList id={NIGHTS_ID} className="text-sm text-warning" childNights={childNights} />
      )}
      <p className="text-sm text-warning">
        Please explain why so an admin can review it. The booking is blocked from
        lodge check-in until an admin approves it.
      </p>
      <Textarea
        id="edit-review-justification"
        ref={fieldRef}
        value={value}
        onChange={(e) => {
          onChange(e.target.value);
          if (error) onClearError();
        }}
        rows={3}
        maxLength={1000}
        placeholder="How will the child be looked after on those nights?"
        aria-invalid={error ? true : undefined}
        aria-describedby={
          [childNights.length > 0 && NIGHTS_ID, error && "edit-review-justification-error"].filter(Boolean).join(" ") ||
          undefined
        }
      />
      {error && (
        <p
          id="edit-review-justification-error"
          role="alert"
          className="text-sm text-destructive"
        >
          {error}
        </p>
      )}
    </div>
  );
}

/** What an officer's save approves (`INV-HOST-056`), shown before they press it. */
export function OfficerUncoveredNightsNotice({
  childNights,
}: {
  childNights: ReadonlyArray<{ name: string; nights: readonly string[] }>;
}) {
  return (
    <div
      role="status"
      className="space-y-2 rounded-md border border-warning-6 bg-warning-3 p-4 text-sm text-warning-11"
    >
      <p className="font-medium">This change leaves a child staying with no adult</p>
      <UncoveredNightsList childNights={childNights} />
      <p>Saving records that you approved these nights.</p>
    </div>
  );
}

/**
 * What a save does to the other half of a split booking (`INV-HOST-055`): the
 * server's sentence, before the save and, when it has changed, after it.
 */
export function OtherHalfNotice({ message, saved = false }: { message: string; saved?: boolean }) {
  return (
    <div role="status" className="rounded-md border border-warning-6 bg-warning-3 p-4 text-sm text-warning-11">
      {saved && <p className="font-medium">Your change is saved</p>}
      <p className={saved ? "mt-1" : undefined}>{message}</p>
    </div>
  );
}
