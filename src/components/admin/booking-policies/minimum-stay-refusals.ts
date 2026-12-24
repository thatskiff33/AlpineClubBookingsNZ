import type { WriteWording } from "@/hooks/refused-write";
import { checkForm, checkList, savedNotReloaded } from "./policy-list-writes";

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
export const MIN_STAY_SAVE_FAILED = "Failed to save";
export const MIN_STAY_VIEW_FORBIDDEN =
  "Your admin role cannot view minimum stay policies. Bookings view access is required. Refresh the page to see the latest permissions.";

export type MinimumStayWrite = "create" | "update" | "delete" | "activate" | "deactivate";

/** The writes, for the club-wide list or for a lodge chosen under "Rules for". */
export function minimumStayWrites(lodgeSelected: boolean): Record<MinimumStayWrite, WriteWording> {
  const form = checkForm(lodgeSelected);
  const list = checkList(lodgeSelected);
  return {
    create: { failed: MIN_STAY_SAVE_FAILED, outcome: "the minimum stay policy was created", check: form },
    update: { failed: MIN_STAY_SAVE_FAILED, outcome: "the minimum stay policy was updated", check: form },
    // A soft delete: the row stays on the list.
    delete: {
      failed: "Failed to deactivate",
      outcome: "the minimum stay policy was deleted",
      check: `${list} A deleted policy stays listed, marked Inactive.`,
    },
    activate: { failed: "Failed to update", outcome: "the minimum stay policy was activated", check: list },
    deactivate: { failed: "Failed to update", outcome: "the minimum stay policy was deactivated", check: list },
  };
}

/** A write that was saved, when only the reload of the list after it failed: "Try again" keeps the lodge. */
export const minimumStaySavedNotReloaded = (write: MinimumStayWrite) =>
  savedNotReloaded(minimumStayWrites(false)[write], "so try again below to see it.");
