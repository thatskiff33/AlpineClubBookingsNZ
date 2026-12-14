import { QUEUE_COUNT_SPOKEN_PATTERN } from "@/lib/admin-queue-count";
import { escapeRegExp } from "@/lib/escape-regexp";

/**
 * The accessible name of a hub menu link or a hub landing's page link called
 * `label`: the label, then its count badge's spoken text when work is waiting
 * ("Home 25 waiting", "Finance 3 waiting, urgent"; `queueCountSpokenText`,
 * whose wording `QUEUE_COUNT_SPOKEN_PATTERN` matches). The
 * visible digits are hidden from assistive technology, so a link's text
 * content ("Home25 waiting25") is not its name.
 */
export function hubLinkName(label: string): RegExp {
  return new RegExp(`^${escapeRegExp(label)}(?: ${QUEUE_COUNT_SPOKEN_PATTERN})?$`);
}
