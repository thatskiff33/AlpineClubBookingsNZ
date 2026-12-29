"use client";

import {
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";
import { MEMBER_SIGN_OUT_EVENT } from "@/lib/member-sign-out";
import type { LodgeOption } from "@/components/lodge-select";
import type { CalendarDate } from "@/lib/club-time";
import {
  clearWizardWork,
  loadWizardWork,
  peekWizardWork,
  reconcileRestoredWork,
  saveWizardWork,
  type SavedWizardWork,
} from "@/lib/booking-wizard-work";

/**
 * How long the wizard waits after the last change before writing it to the
 * tab. Short, because a pending write is also flushed on unmount and on
 * `pagehide`, so nothing typed just before leaving is lost.
 */
const SAVE_DEBOUNCE_MS = 250;

/**
 * How long kept work holds the dates back, once the lodges are listed, for a
 * sign-in check that has not answered. That check is one small read, so this is
 * well past a slow one, and it is only ever reached with work kept in the tab.
 */
export const MEMBER_WAIT_LIMIT_MS = 8_000;

/**
 * What the member is told about work brought back from the tab: `kept` when it
 * came back whole, `datesDropped` when the dates had to go (they have passed or
 * no longer make a range) and the party was kept, `notBroughtBack` when the
 * sign-in check failed or took too long, so whose work it is was never known.
 */
export type RestoredWorkNotice = "kept" | "datesDropped" | "notBroughtBack";

/** The wizard's own inputs; this hook adds whose they are and the attempt key. */
type KeepableWork = Omit<SavedWizardWork, "memberId" | "attemptKey">;

/**
 * A copy holding only the lodge and the member themselves is what a fresh visit
 * would show anyway, so nothing is said about it.
 */
function worthMentioning(saved: SavedWizardWork): boolean {
  return (
    saved.checkIn !== null ||
    saved.notes.trim() !== "" ||
    saved.guests.some((guest) => guest.memberId !== saved.memberId)
  );
}

/**
 * Keeps the booking wizard's inputs in this tab and brings them back (#4950).
 *
 * The storage rules live in `src/lib/booking-wizard-work.ts`; this hook decides
 * WHEN: restore once, after the member and the bookable lodges are known; save
 * (debounced) only after that, so a fresh mount never overwrites the copy it is
 * about to read; and stop for good once the booking has left the wizard.
 *
 * Disabled for a `?replaceRequest=` visit: replacing an exception request is
 * its own entry path, and a kept copy must never override it.
 *
 * `freshEntry` is a `?workParty=` visit (#5148): "Join Work Party" fills in the
 * work party's stay, so a kept copy is NOT brought back over it, but the Join
 * work IS kept, so a detour (to the profile's family group, say) that returns
 * to plain `/book` brings back the Join dates, guests and working-bee tick. It
 * starts keeping only once the visit has dates: a Join that fills nothing in
 * (a finished work party, an unbookable lodge) leaves the older kept copy as
 * it was for the next plain visit.
 *
 * It also holds the key of the create press the server has not answered for yet
 * (`INV-PAY-182`, `use-booking-attempt.ts`), so a reload presses with the same one.
 * A Join visit takes over that key and nothing else.
 *
 * The lodge list alone can open the calendar, so while there is a kept copy and
 * no member yet, `bringingBack` holds the dates back: dates chosen then would be
 * replaced by the kept ones (ALP-1247). The wait always ends. A sign-in check
 * that fails, or has not answered within {@link MEMBER_WAIT_LIMIT_MS} of the
 * lodges being listed, turns this into a fresh visit as above: the member is
 * told, a late answer brings nothing back over their choice, and the kept copy
 * stays as it was until this visit has dates.
 */
export function useWizardWorkPersistence({
  enabled,
  freshEntry = false,
  memberId,
  memberUnavailable,
  lodges,
  lodgesLoading,
  lodgesFailed,
  lodgesForbidden,
  today,
  work,
  onRestore,
}: {
  enabled: boolean;
  /** Bring back only the press key, and keep this visit's work once it has dates. */
  freshEntry?: boolean;
  memberId: string | null;
  /** The sign-in check has ended without saying who the member is. */
  memberUnavailable: boolean;
  lodges: readonly LodgeOption[];
  lodgesLoading: boolean;
  lodgesFailed: boolean;
  lodgesForbidden: boolean;
  today: CalendarDate;
  /** The inputs to keep now, or null when there is nothing worth keeping. */
  work: KeepableWork | null;
  onRestore: (work: SavedWizardWork) => void;
}) {
  const [restoreSettled, setRestoreSettled] = useState(false);
  const [restoredWorkNotice, setRestoredWorkNotice] =
    useState<RestoredWorkNotice | null>(null);
  const stoppedRef = useRef(false);
  /** The same, for what the page says: a sentence on screen must change when the keeping ends. */
  const [stopped, setStopped] = useState(false);
  const [copyFound, setCopyFound] = useState(false);
  const [gaveUp, setGaveUp] = useState(false);
  const startsFresh = freshEntry || gaveUp;
  // Asked of the visit as it is now: the page stays mounted when only its query changes.
  const bringingBack =
    enabled && !startsFresh && copyFound && !restoreSettled && !stopped;
  const leftRef = useRef(false);
  const pendingSaveRef = useRef<Omit<SavedWizardWork, "attemptKey"> | null>(null);
  /** The inputs as last rendered, saved or not, for a save that cannot wait. */
  const currentWorkRef = useRef<Omit<SavedWizardWork, "attemptKey"> | null>(null);
  const attemptKeyRef = useRef<string | null>(null);
  const applyRestoredWork = useEffectEvent(onRestore);

  // In an effect, not while rendering: the server cannot see the tab, and a
  // wizard being left writes its last change as it unmounts, just before this.
  useEffect(() => {
    if (peekWizardWork()) setCopyFound(true);
  }, []);

  // With no lodge list there are no dates to hold back, so no time is counted.
  const waitingForMember =
    bringingBack && !memberId && !lodgesLoading && !lodgesFailed && !lodgesForbidden;
  useEffect(() => {
    if (!waitingForMember) return;
    function giveUp() {
      const kept = peekWizardWork();
      if (kept && worthMentioning(kept)) setRestoredWorkNotice("notBroughtBack");
      setGaveUp(true);
    }
    if (memberUnavailable) return giveUp();
    const timer = window.setTimeout(giveUp, MEMBER_WAIT_LIMIT_MS);
    return () => window.clearTimeout(timer);
  }, [waitingForMember, memberUnavailable]);

  useEffect(() => {
    if (restoreSettled || !enabled || stoppedRef.current) return;
    if (startsFresh) {
      if (!memberId) return;
      const saved = loadWizardWork(memberId);
      // A press already made on this visit keeps the key it was sent with.
      attemptKeyRef.current ??= saved?.attemptKey ?? null;
      // It was another member's, so it was never this one's to be told about.
      if (!saved) setRestoredWorkNotice(null);
      setRestoreSettled(true);
      return;
    }
    // A failed lodge list is transient: wait for the retry rather than throw
    // the member's work away. A refusal (forbidden) means no lodge is bookable.
    if (!memberId || lodgesLoading || lodgesFailed) return;
    const saved = loadWizardWork(memberId);
    // Kept even when the rest is thrown away: the press may still have booked.
    if (saved) attemptKeyRef.current = saved.attemptKey;
    const restored =
      saved && !lodgesForbidden
        ? reconcileRestoredWork(saved, {
            bookableLodgeIds: lodges.map((lodge) => lodge.id),
            today,
          })
        : null;
    // A copy still holding a key stays until the next save writes over it.
    if (saved && !restored && saved.attemptKey === null) clearWizardWork();
    if (saved && restored) {
      applyRestoredWork(restored);
      const datesDropped = saved.checkIn !== null && restored.checkIn === null;
      if (worthMentioning(saved)) {
        setRestoredWorkNotice(datesDropped ? "datesDropped" : "kept");
      }
    }
    setRestoreSettled(true);
  }, [
    restoreSettled,
    enabled,
    startsFresh,
    memberId,
    lodges,
    lodgesLoading,
    lodgesFailed,
    lodgesForbidden,
    today,
  ]);

  useEffect(() => {
    function stopOnSignOut() {
      stoppedRef.current = true;
      setStopped(true);
      pendingSaveRef.current = null;
    }
    window.addEventListener(MEMBER_SIGN_OUT_EVENT, stopOnSignOut);
    return () => window.removeEventListener(MEMBER_SIGN_OUT_EVENT, stopOnSignOut);
  }, []);

  const flushPendingSave = useCallback(() => {
    const pending = pendingSaveRef.current;
    pendingSaveRef.current = null;
    // Every way of stopping empties the pending save, so none is left here.
    if (!pending) return;
    saveWizardWork({ ...pending, attemptKey: attemptKeyRef.current });
    // This visit's work has now taken the place of the copy the notice is about.
    setRestoredWorkNotice((current) => (current === "notBroughtBack" ? null : current));
  }, []);

  // Serialised so the save effect runs when the CONTENT changes, not on every
  // render that rebuilds the object.
  const serialisedWork =
    restoreSettled && memberId && work && (!startsFresh || work.checkIn !== null)
      ? JSON.stringify({ ...work, memberId })
      : null;
  useEffect(() => {
    if (serialisedWork === null || stoppedRef.current) {
      pendingSaveRef.current = null;
      currentWorkRef.current = null;
      return;
    }
    pendingSaveRef.current = JSON.parse(serialisedWork) as SavedWizardWork;
    currentWorkRef.current = pendingSaveRef.current;
    const timer = window.setTimeout(flushPendingSave, SAVE_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [serialisedWork, flushPendingSave]);

  // Leaving by a link unmounts the wizard; leaving by refresh or close fires
  // `pagehide`. Either way the last change is written before it is lost.
  useEffect(() => {
    leftRef.current = false;
    window.addEventListener("pagehide", flushPendingSave);
    return () => {
      window.removeEventListener("pagehide", flushPendingSave);
      flushPendingSave();
      leftRef.current = true;
    };
  }, [flushPendingSave]);

  const readAttemptKey = useCallback(() => attemptKeyRef.current, []);

  /**
   * Hold the press's key, or null once the server has answered for it. Written
   * straight away, not after the delay: the caller is about to send a request
   * whose reply a reload can lose. A reply that lands after the member has left
   * the page changes nothing here, though they are told it: the kept key must
   * still find a booking that was made, and a newer visit may own the kept work.
   * So after a late "press again" the first press back repeats the kept key and
   * is refused the same way; the next one books.
   */
  const keepAttemptKey = useCallback((attemptKey: string | null) => {
    if (leftRef.current) return;
    attemptKeyRef.current = attemptKey;
    if (currentWorkRef.current && !stoppedRef.current) {
      saveWizardWork({ ...currentWorkRef.current, attemptKey });
    }
  }, []);

  /**
   * The booking has left the wizard (submitted, waitlisted, saved as a draft,
   * or sent as an exception request): forget the work and keep nothing more
   * for the rest of this visit. Not once the member has left with a press
   * unanswered: the card step they never saw is reached by pressing again.
   */
  const stopKeepingWork = useCallback(() => {
    stoppedRef.current = true;
    setStopped(true);
    pendingSaveRef.current = null;
    if (leftRef.current && attemptKeyRef.current !== null) return;
    clearWizardWork();
    setRestoredWorkNotice(null);
  }, []);

  /**
   * The restored dates were refused by the date check that runs on return, so
   * the notice must say the dates went, not that the work came back whole.
   */
  const noteDatesDropped = useCallback(() => {
    setRestoredWorkNotice((current) => (current === null ? current : "datesDropped"));
  }, []);

  /** The member chose to throw the kept work away: forget it and reload empty. */
  const startAgain = useCallback(() => {
    stopKeepingWork();
    // A full load is the reset: every piece of wizard state starts fresh, which
    // a client-side push to the same route would not do.
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination
    window.location.assign("/book");
  }, [stopKeepingWork]);

  return {
    /** Has the member gone to another page, so that this one can no longer show them anything? */
    hasLeft: () => leftRef.current,
    restoreSettled,
    /** Kept work may still replace the dates, so none are to be offered yet. */
    bringingBack,
    // Both of the others ask for new dates, so they have had their say once the
    // member has chosen some.
    restoredWorkNotice:
      restoredWorkNotice !== "kept" && work?.checkIn ? null : restoredWorkNotice,
    noteDatesDropped,
    readAttemptKey,
    keepAttemptKey,
    stopKeepingWork,
    /** False on a visit that keeps nothing, and once the work has left the wizard. */
    keepingWork: enabled && !stopped,
    startAgain,
  };
}
