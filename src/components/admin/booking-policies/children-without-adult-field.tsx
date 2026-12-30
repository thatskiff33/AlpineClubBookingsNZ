"use client"

import { FieldHint, useFieldHint } from "@/components/ui/field-hint"
import { Label } from "@/components/ui/label"

/** The choices this rule has. Refusing the booking is not one of them yet. */
export type ChildrenWithoutAdultChoice = "INHERIT" | "DISABLED" | "ADMIN_REVIEW_REQUIRED"

const CHILDREN_LABELS: Record<Exclude<ChildrenWithoutAdultChoice, "INHERIT">, string> = {
  DISABLED: "Allowed, no adult needed",
  ADMIN_REVIEW_REQUIRED: "Send to a Booking Officer to approve",
}

/** What is in force for children at this scope, in a sentence. */
export function describeChildrenRule(mode: Exclude<ChildrenWithoutAdultChoice, "INHERIT">): string {
  return mode === "DISABLED"
    ? "Children: a child may stay a night with no adult."
    : "Children: a booking where a child has a night with no adult goes to a Booking Officer. Any adult on the booking who has agreed to come counts, member or not."
}

/**
 * What the server sent, as this control shows it. The club's row can hold nothing,
 * which is the built-in answer; anything stricter than officer approval is applied
 * as officer approval. Null when an older server sent nothing at all: the control
 * is not drawn, and the save leaves the choice alone.
 */
export function childrenChoiceFrom(
  stored: string | null | undefined,
  effective: string | undefined,
): ChildrenWithoutAdultChoice | null {
  if (effective === undefined) return null
  const value = stored ?? effective
  return value === "INHERIT" || value === "DISABLED" ? value : "ADMIN_REVIEW_REQUIRED"
}

/** The children's rule (`INV-HOST-054`), beside the hosting rule and separate from it. */
export function ChildrenWithoutAdultField({
  value,
  forLodge,
  disabled,
  onChange,
}: {
  value: ChildrenWithoutAdultChoice
  forLodge: boolean
  disabled: boolean
  onChange: (value: ChildrenWithoutAdultChoice) => void
}) {
  const hint = useFieldHint()
  return (
    <div className="space-y-2 max-w-md">
      <Label htmlFor="childrenWithoutAdult">Children without an adult</Label>
      <select
        id="childrenWithoutAdult"
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value as ChildrenWithoutAdultChoice)}
        className="h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm disabled:bg-muted disabled:text-muted-foreground"
        {...hint.fieldProps}
      >
        {forLodge ? <option value="INHERIT">Use the club-wide setting</option> : null}
        <option value="DISABLED">{CHILDREN_LABELS.DISABLED}</option>
        <option value="ADMIN_REVIEW_REQUIRED">{CHILDREN_LABELS.ADMIN_REVIEW_REQUIRED}</option>
      </select>
      <FieldHint {...hint.hintProps}>
        Choose what happens when a child, youth or infant would stay a night with
        no adult on their booking who has agreed to come. Any adult counts, member
        or not. An adult on another booking does not count for children yet, even
        where it counts for non-member guests. Changing this does not re-open or
        change bookings already made.
      </FieldHint>
    </div>
  )
}
