import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { LodgeOption } from "@/components/lodge-select";
import { checkBookingRules } from "../_lib/stay-checks";

/**
 * Which other lodges the stay is too short for, and the server's reason
 * (`INV-CAP-046`). Asked only while the member can join the waitlist, and again
 * whenever the dates or the lodge change. A tick on a lodge the stay is too
 * short for comes off, so it does not return by itself.
 *
 * An unanswered or failed check blocks nothing: the offer pass applies the same
 * rule before it offers a bed.
 */
export function useAlternateLodgeRules({
  waitlistOpen,
  lodges,
  lodgeId,
  checkIn,
  checkOut,
  selectedIds,
  setSelectedIds,
}: {
  waitlistOpen: boolean;
  lodges: LodgeOption[];
  lodgeId: string | null;
  checkIn: string | null;
  checkOut: string | null;
  selectedIds: string[];
  setSelectedIds: Dispatch<SetStateAction<string[]>>;
}) {
  const alternateIds = lodges.map((lodge) => lodge.id).filter((id) => id !== lodgeId);
  // A string, so an equal list in a new array does not ask again. An answer is
  // kept with the question it was for, so one for other dates is never shown.
  const question =
    waitlistOpen && lodgeId && checkIn && checkOut && alternateIds.length > 0
      ? JSON.stringify({ checkIn, checkOut, alternateIds })
      : null;
  const [answers, setAnswers] = useState<{
    question: string | null;
    tooShort: Record<string, string>;
    /** Lodges whose tick an answer took off, for the chooser to announce. */
    takenOffIds: string[];
  }>({ question: null, tooShort: {}, takenOffIds: [] });
  const ticked = useRef(selectedIds);
  useEffect(() => {
    ticked.current = selectedIds;
  }, [selectedIds]);

  useEffect(() => {
    if (!question) return;
    const asked = JSON.parse(question) as { checkIn: string; checkOut: string; alternateIds: string[] };
    const controller = new AbortController();
    for (const id of asked.alternateIds) {
      checkBookingRules({ checkIn: asked.checkIn, checkOut: asked.checkOut, lodgeId: id }, controller.signal).then(
        ({ notMet }) => {
          if (controller.signal.aborted) return;
          const takenOff = notMet !== null && ticked.current.includes(id);
          // An allowed lodge drops an older refusal too: the same dates can be asked about again.
          setAnswers((current) => {
            const same = current.question === question;
            const tooShort = { ...(same ? current.tooShort : {}) };
            const takenOffIds = (same ? current.takenOffIds : []).filter((one) => one !== id || notMet !== null);
            if (notMet === null) delete tooShort[id];
            else tooShort[id] = notMet;
            return { question, tooShort, takenOffIds: takenOff ? [...takenOffIds, id] : takenOffIds };
          });
          if (notMet !== null) setSelectedIds((current) => current.filter((selected) => selected !== id));
        },
        () => {},
      );
    }
    return () => controller.abort();
  }, [question, setSelectedIds]);

  const tooShortReasons = answers.question === question ? answers.tooShort : {};
  return {
    takenOffIds: answers.question === question ? answers.takenOffIds : [],
    tooShortReasons,
    /** What may be sent: a tick restored or made before the answer is left out. */
    selectableIds: selectedIds.filter((id) => !(id in tooShortReasons)),
  };
}
