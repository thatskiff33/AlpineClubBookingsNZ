import { useCallback, useState } from "react";
import type { WriteWording } from "@/hooks/refused-write";

/**
 * What the minimum stay and booking period lists share when a write is saved, or
 * may have been (#5347): both reload their list after a save, and both send the
 * officer back to that list to find out.
 */

/**
 * A reload puts the "Rules for" select back to the club-wide list, where a
 * lodge's own rows are missing whatever happened to them. So the advice for a
 * selected lodge says to choose it again; a club whose page shows no select is
 * never told about lodges.
 */
export const afterReload = (lodgeSelected: boolean) =>
  lodgeSelected ? 'reload the page, choose the same lodge under "Rules for" again' : "reload the page";

const sentence = (words: string) => words.charAt(0).toUpperCase() + words.slice(1);

/** The check for a write from the open editor, which keeps what was typed. */
export const checkForm = (lodgeSelected: boolean) =>
  `What you entered is still in the form. Note it down if you need it, then ${afterReload(lodgeSelected)} and check the list before trying again.`;
/** The check for a write from a row's own button. */
export const checkList = (lodgeSelected: boolean) =>
  `${sentence(afterReload(lodgeSelected))} and check the list before trying again.`;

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

/**
 * Whether a write, its reload included, is still running. The "Rules for" select
 * is disabled meanwhile: a switch part-way would drop the outcome, or show it
 * over another lodge's list. A count, because two rows can be written at once.
 */
export function useWriteInFlight() {
  const [inFlight, setInFlight] = useState(0);
  const track = useCallback(async <T>(write: () => Promise<T>): Promise<T> => {
    setInFlight((count) => count + 1);
    try {
      return await write();
    } finally {
      setInFlight((count) => count - 1);
    }
  }, []);
  return { writing: inFlight > 0, track };
}
