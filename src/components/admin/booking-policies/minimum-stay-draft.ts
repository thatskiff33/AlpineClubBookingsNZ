import { dateOnlyFromIsoString } from "@/lib/date-only"
import type { MinStayPolicy } from "./types"

/**
 * One open minimum-stay editor's draft. Like the booking-periods section, the
 * section's own snapshot is a LIST, so the draft/snapshot pair that
 * `useSectionEditState` owns is scoped to the ROW being edited: the form
 * mounts one hook instance per open editor, keyed on the row id.
 */
export interface MinStayDraft {
  name: string
  startDate: string
  endDate: string
  triggerDays: number[]
  minimumNights: number
  /** Empty only for a new row: the admin must make an explicit decision. */
  capacityMode: "" | "HOLD" | "NO_HOLD"
  /** Immutable CAS token carried by the open editor, not an editable field. */
  version: number | null
}

export const NEW_MIN_STAY_DRAFT: MinStayDraft = {
  name: "",
  startDate: "",
  endDate: "",
  triggerDays: [6], // default Saturday
  minimumNights: 2,
  capacityMode: "",
  version: null,
}

export function toDraft(policy: MinStayPolicy): MinStayDraft {
  return {
    name: policy.name,
    startDate: dateOnlyFromIsoString(policy.startDate),
    endDate: dateOnlyFromIsoString(policy.endDate),
    triggerDays: [...policy.triggerDays].sort((a, b) => a - b),
    minimumNights: policy.minimumNights,
    capacityMode: policy.capacityMode,
    version: policy.version,
  }
}

/** Accept only a complete server row that is safe to render and re-seed. */
export function parseMinStayPolicy(value: unknown): MinStayPolicy | null {
  if (!value || typeof value !== "object") return null
  const row = value as Record<string, unknown>
  if (
    typeof row.id !== "string" ||
    typeof row.name !== "string" ||
    typeof row.startDate !== "string" ||
    typeof row.endDate !== "string" ||
    !Array.isArray(row.triggerDays) ||
    !row.triggerDays.every((day) => Number.isInteger(day)) ||
    !Number.isInteger(row.minimumNights) ||
    (row.capacityMode !== "HOLD" && row.capacityMode !== "NO_HOLD") ||
    !Number.isInteger(row.version) ||
    typeof row.active !== "boolean"
  ) {
    return null
  }
  return row as unknown as MinStayPolicy
}

export function draftsEqual(a: MinStayDraft, b: MinStayDraft) {
  return (
    a.name === b.name &&
    a.startDate === b.startDate &&
    a.endDate === b.endDate &&
    a.minimumNights === b.minimumNights &&
    a.capacityMode === b.capacityMode &&
    // Both sides are kept sorted ascending, so index-wise comparison is a set
    // comparison here — ticking a day and unticking it again is not a change.
    a.triggerDays.length === b.triggerDays.length &&
    a.triggerDays.every((day, i) => day === b.triggerDays[i])
  )
}
