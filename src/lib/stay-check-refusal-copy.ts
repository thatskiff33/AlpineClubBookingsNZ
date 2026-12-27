/**
 * What the member booking page and the booking desk say when the check for free
 * beds (`GET /api/availability/check`) answers 429. Nothing is known about the
 * beds, so it never says they are free or full; the limit clears in a minute.
 */
export const STAY_CHECK_RATE_LIMITED =
  "We could not check the free beds for these dates, because too many checks were made in a short time. Wait a minute, then choose the dates again.";
