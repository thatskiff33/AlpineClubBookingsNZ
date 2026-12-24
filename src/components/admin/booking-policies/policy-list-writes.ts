import type { WriteWording } from "@/hooks/refused-write";

/**
 * What the minimum stay and booking period lists share when a write is saved, or
 * may have been (#5347): both reload their list after a save, and both send the
 * officer back to that list to find out.
 */

/** The check for a write from the open editor, which keeps what was typed. */
export const CHECK_FORM =
  "What you entered is still in the form. Note it down if you need it, then reload the page and check the list before trying again.";
/** The check for a write from a row's own button. */
export const CHECK_LIST = "Reload the page and check the list before trying again.";

/** A write that was saved, when only the reload of the list after it failed. */
export const savedNotReloaded = (write: WriteWording, whatNow: string) =>
  `Saved: ${write.outcome}. The list could not be reloaded, ${whatNow}`;

/**
 * After a saved write: reload the list, and call `sayNotReloaded` if only that
 * failed. A scope change drops the reload; the new scope's load speaks for itself.
 */
export async function reloadAfterSaved(
  reload: () => Promise<boolean>,
  inScope: () => boolean,
  sayNotReloaded: () => void,
): Promise<boolean> {
  const reloaded = await reload();
  if (!reloaded && inScope()) sayNotReloaded();
  return reloaded;
}
