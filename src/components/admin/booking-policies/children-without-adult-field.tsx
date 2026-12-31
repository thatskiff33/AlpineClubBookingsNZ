"use client"

import { FieldHint, useFieldHint } from "@/components/ui/field-hint"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"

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

/**
 * What a save sends of it: nothing when it was not changed. The control may be
 * showing the built-in answer, and saving the hosting settings must not store that
 * as the club's own choice.
 */
export function changedChildrenChoice(
  choice: ChildrenWithoutAdultChoice | null,
  read: ChildrenWithoutAdultChoice | null,
): { supervisionMode?: ChildrenWithoutAdultChoice } {
  return choice !== null && choice !== read ? { supervisionMode: choice } : {}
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
      <Select value={value} disabled={disabled} onValueChange={(next) => onChange(next as ChildrenWithoutAdultChoice)}>
        <SelectTrigger id="childrenWithoutAdult" className="w-full" {...hint.fieldProps}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {forLodge ? <SelectItem value="INHERIT">Use the club-wide setting</SelectItem> : null}
          <SelectItem value="DISABLED">{CHILDREN_LABELS.DISABLED}</SelectItem>
          <SelectItem value="ADMIN_REVIEW_REQUIRED">{CHILDREN_LABELS.ADMIN_REVIEW_REQUIRED}</SelectItem>
        </SelectContent>
      </Select>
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
