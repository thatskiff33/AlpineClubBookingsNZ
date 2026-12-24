import type { WriteWording } from "@/hooks/refused-write";
import { CHECK_FORM, CHECK_LIST, savedNotReloaded } from "./policy-list-writes";

/**
 * What the booking periods screen says when its list cannot be read, or a write
 * is refused or its outcome is unknown (#5347 step 14), the writes for
 * `sendWrite`.
 *
 * The period routes write first, then the audit entry and the public pages, so
 * their generic 500 ("Failed to create booking period") can follow a saved
 * change. They refuse no duplicate or overlapping period, so a repeated create
 * adds a second one: its check says so. A repeated change stores the same values
 * again, and a repeated delete is refused as "Period not found".
 */

export const PERIODS_LOAD_FAILED = "Could not load the booking periods.";
export const PERIODS_VIEW_FORBIDDEN =
  "Your admin role cannot view booking periods. Bookings view access is required. Refresh the page to see the latest permissions.";

export type PeriodWrite = "create" | "update" | "delete" | "activate" | "deactivate";

export const PERIOD_WRITES: Record<PeriodWrite, WriteWording> = {
  create: {
    failed: "Failed to save period",
    outcome: "the booking period was created",
    check: `${CHECK_FORM} If it is listed, do not create it again: that would add a second period.`,
  },
  update: { failed: "Failed to save period", outcome: "the booking period was updated", check: CHECK_FORM },
  // A hard delete: the row leaves the list.
  delete: {
    failed: "Failed to delete",
    outcome: "the booking period was deleted",
    check: `${CHECK_LIST} A deleted period is no longer listed.`,
  },
  activate: { failed: "Failed to update", outcome: "the booking period was activated", check: CHECK_LIST },
  deactivate: { failed: "Failed to update", outcome: "the booking period was deactivated", check: CHECK_LIST },
};

/** The list stays on screen after a failed reload, so an editor open on another row keeps its draft. */
export const periodSavedNotReloaded = (write: PeriodWrite) =>
  savedNotReloaded(PERIOD_WRITES[write], "so what it shows may be out of date. Reload the page to see it.");
