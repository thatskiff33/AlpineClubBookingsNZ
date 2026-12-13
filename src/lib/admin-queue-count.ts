/**
 * How an officer work queue's count is worded for a screen reader, and capped
 * for the eye (ALP-897, `INV-SSOT`). Every place that draws a queue count (the
 * hub menu, a hub's landing list, the dashboard's attention cards and the legacy
 * sidebar after a rollback) renders it through `QueueCountBadge`, which reads
 * both from here, so the wording cannot drift between them.
 *
 * Client-safe on purpose: no Prisma, no server-only import.
 */
import { escapeRegExp } from "@/lib/escape-regexp";

/** A queue's number, and whether it needs action soon (`tone === "danger"`). */
export interface QueueCount {
  readonly count: number;
  readonly danger: boolean;
}

/** The largest number drawn in a pill; a bigger one reads "99+". */
const QUEUE_COUNT_PILL_CAP = 99;

/** The number as a pill draws it. The spoken text always carries the real count. */
export function queueCountPillText(count: number): string {
  return count > QUEUE_COUNT_PILL_CAP ? `${QUEUE_COUNT_PILL_CAP}+` : String(count);
}

// The two phrases of the spoken wording. The formatter and the pattern below are
// both built from these, so neither can change without the other (INV-SSOT-002).
const SPOKEN_WAITING = "waiting";
const SPOKEN_URGENT_SUFFIX = ", urgent";

/**
 * What a screen reader hears for a count, beside its queue, page or hub name.
 * The danger colour marks a queue that needs action soon (a refund owed, a
 * deletion request, a broken sync), so it is said, not only shown.
 */
export function queueCountSpokenText(queueCount: QueueCount): string {
  return `${queueCount.count} ${SPOKEN_WAITING}${
    queueCount.danger ? SPOKEN_URGENT_SUFFIX : ""
  }`;
}

/**
 * The `RegExp` source that matches what `queueCountSpokenText` produces, in
 * either tone, for any count. The browser specs name a link by its label and
 * this text (`hubLinkName`, e2e/helpers/hub-link-name.ts).
 */
export const QUEUE_COUNT_SPOKEN_PATTERN = `\\d+ ${escapeRegExp(SPOKEN_WAITING)}(?:${escapeRegExp(
  SPOKEN_URGENT_SUFFIX,
)})?`;
