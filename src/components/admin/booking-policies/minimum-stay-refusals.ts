import type { WriteWording } from "@/hooks/refused-write";
import { CHECK_FORM, CHECK_LIST, savedNotReloaded } from "./policy-list-writes";

/**
 * What the minimum stay screen says when its list cannot be read, or a write is
 * refused or its outcome is unknown (#5347 step 13), the writes for `sendWrite`.
 *
 * The policy routes commit the change in one transaction and only then write the
 * audit entry and refresh the public pages, so their generic 500 ("Failed to
 * update minimum stay policy") can follow a saved change. A repeat is safe: a
 * change carries the version the list showed, so one that landed is refused as out
 * of date. A repeated create is refused for its duplicate name while the first
 * policy is active; under a changed name it adds a second one, which the list shows.
 */

export const MIN_STAY_LOAD_FAILED = "Could not load the minimum stay policies.";
export const MIN_STAY_VIEW_FORBIDDEN =
  "Your admin role cannot view minimum stay policies. Bookings view access is required. Refresh the page to see the latest permissions.";

export type MinimumStayWrite = "create" | "update" | "delete" | "activate" | "deactivate";

export const MINIMUM_STAY_WRITES: Record<MinimumStayWrite, WriteWording> = {
  create: { failed: "Failed to save", outcome: "the minimum stay policy was created", check: CHECK_FORM },
  update: { failed: "Failed to save", outcome: "the minimum stay policy was updated", check: CHECK_FORM },
  // A soft delete: the row stays on the list.
  delete: {
    failed: "Failed to deactivate",
    outcome: "the minimum stay policy was deleted",
    check: `${CHECK_LIST} A deleted policy stays listed, marked Inactive.`,
  },
  activate: { failed: "Failed to update", outcome: "the minimum stay policy was activated", check: CHECK_LIST },
  deactivate: { failed: "Failed to update", outcome: "the minimum stay policy was deactivated", check: CHECK_LIST },
};

/** A write that was saved, when only the reload of the list after it failed. */
export const minimumStaySavedNotReloaded = (write: MinimumStayWrite) =>
  savedNotReloaded(MINIMUM_STAY_WRITES[write], "so try again below to see it.");
