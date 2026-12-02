/**
 * The refusal "Add to work party" and "Remove from work party" (#5149) answer
 * when a booking's figures moved after the officer saw them: its code and its
 * sentence, in one client-safe home. The service's error carries both, and the
 * two dialogs compare the code (`apiErrorCodeFromBody`) to take the fresh
 * figures, falling back to the same sentence (`apiErrorMessageFromBody`).
 */
export const WORK_PARTY_FIGURES_CHANGED_CODE = "FIGURES_CHANGED";

export const WORK_PARTY_CORRECTION_FIGURES_CHANGED_MESSAGE =
  "The booking changed since the figures were shown. Check the new figures and confirm again.";

/**
 * The same refusal where only where the money goes moved (`quotedRefundRoute`,
 * PR #5634 review, `INV-MOD-064`): no amount on the dialog differs, and with
 * account credit chosen or an organiser's refund no line does either, so the
 * sentence says what changed.
 */
export const WORK_PARTY_CORRECTION_ROUTE_CHANGED_MESSAGE =
  "Where this booking's money would go back changed since the figures were shown, for example a card refund that is now a bank transfer. Check the details and confirm again.";
