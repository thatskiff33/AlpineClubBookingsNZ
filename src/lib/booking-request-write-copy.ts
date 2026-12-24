/**
 * Worded 500s of the officer's booking request routes that the screen keeps
 * (#5347 step 12b): each tells the officer something the screen's own message
 * does not. Shared by the route that sends it and the screen that reads it.
 */

/** A change request or policy exception approval that failed before it could finish. */
export const REQUEST_APPROVAL_NOT_COMPLETED_MESSAGE =
  "The approval could not be completed. The request is still pending.";

/** A request correction that was written but could not be read back. */
export const CORRECTION_NOT_RELOADED_MESSAGE = "Corrected booking request could not be reloaded";
