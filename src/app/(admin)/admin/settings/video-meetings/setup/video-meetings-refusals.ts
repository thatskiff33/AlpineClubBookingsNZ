import type { WriteWording } from "@/hooks/refused-write";
import { MIROTALK_CREDENTIAL_LABELS, type MirotalkCredentialKey } from "@/lib/mirotalk-settings-shared";

/**
 * What the video meetings setup screen says when a write is refused or its
 * outcome is unknown (#5347 step 13), for `sendWrite`: storing or clearing one of
 * the three host sign-in values, and saving the settings. All are Full Admin only.
 * A sentence names a value by its label and never by what was typed or stored: a
 * value is never read back, and none may reach a message.
 *
 * The credentials route writes the value and its audit row in one transaction, and
 * its 500 can follow a write that committed. A repeat is safe, because each write
 * carries the version the screen saw: a repeated store is refused as out of date,
 * and a repeated clear finds nothing to remove and succeeds.
 *
 * After a store the badge reads "stored" whether or not the value was replaced, so
 * the officer checks the time in "Last changed", which every store moves and a
 * first store adds. After a clear the badge does answer it.
 */

const CHECK_STORE =
  'Reload the page before you try again. If "Last changed" under the value shows the time of this attempt, a value was stored then, by you or by another Full Admin.';
const CHECK_CLEAR =
  'Reload the page before you try again. If the badge beside the value says "not set", or that it comes from the environment, it was cleared.';

export function videoMeetingWrite(key: MirotalkCredentialKey, action: "store" | "clear"): WriteWording {
  const label = MIROTALK_CREDENTIAL_LABELS[key].toLowerCase();
  return action === "store"
    ? { failed: "Could not store that value.", outcome: `the ${label} was stored`, check: CHECK_STORE, fullAdmin: true }
    : { failed: "Could not clear that value.", outcome: `the ${label} was cleared`, check: CHECK_CLEAR, fullAdmin: true };
}

/**
 * The settings save. Moving the address clears the stored host sign-in values
 * before the settings are written, so a fault between the two leaves only those
 * changed: the officer checks both.
 */
export const VIDEO_MEETING_SETTINGS_WRITE: WriteWording = {
  failed: "Could not save these settings.",
  outcome: "these settings were saved",
  check:
    "What you entered is still in the form. Note it down if you need it, then reload the page to see which settings and host sign-in values are stored now.",
  fullAdmin: true,
};
