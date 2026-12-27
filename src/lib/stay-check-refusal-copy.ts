/**
 * What the member booking page and the booking desk say when chosen dates could
 * not be checked: no answer came, or it was refused or could not be read. Nothing
 * is known about the dates, so it never says they are free, full or allowed. The
 * way on is the same everywhere, to choose the dates again. A 429 gets its own
 * words, because its limit clears in a minute and the connection is not at fault.
 *
 * `beds` is `GET /api/availability/check`; `rules` is
 * `GET /api/booking-policies/check`, which the booking desk does not ask.
 */
const CHECKED = { beds: "free beds", rules: "booking rules" } as const;

export type StayCheck = keyof typeof CHECKED;

/** The sentence for a check refused with this status; no status when it got no answer. */
export function stayNotChecked(check: StayCheck, status?: number): string {
  const what = CHECKED[check];
  return status === 429
    ? `We could not check the ${what} for these dates, because too many checks were made in a short time. Wait a minute, then choose the dates again.`
    : `The ${what} for these dates could not be checked. Check your connection, then choose the dates again. If this keeps happening, reload the page.`;
}

/** Whether a page is showing one of those for this check, which goes when the dates it is about do. */
export const isStayNotChecked = (check: StayCheck, message: string) =>
  message === stayNotChecked(check) || message === stayNotChecked(check, 429);
