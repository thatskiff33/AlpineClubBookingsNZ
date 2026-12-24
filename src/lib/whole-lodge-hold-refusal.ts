/**
 * The refusal an officer gets when a night is exclusively held for another
 * booking (ADR-001 decision 5, #118): no confirm clears it. The code and its one
 * sentence live here, free of server imports, because the server's
 * `WholeLodgeHoldBlockedError` carries both and three routes answer with the
 * code alone (capacity hold, confirm pending guests, force confirm), which the
 * screens must word.
 */
export const WHOLE_LODGE_HOLD_BLOCKED_CODE = "WHOLE_LODGE_HOLD_BLOCKED";
export const WHOLE_LODGE_HOLD_BLOCKED_MESSAGE =
  "One or more nights are exclusively held for another booking and cannot be overbooked.";

/** The reply's body with the sentence in `error` where the route sent the bare code; any other body unchanged. */
export function wordWholeLodgeHoldRefusal<T>(body: T): T | { error: string } {
  const error = body && typeof body === "object" ? (body as { error?: unknown }).error : undefined;
  return error === WHOLE_LODGE_HOLD_BLOCKED_CODE ? { ...body, error: WHOLE_LODGE_HOLD_BLOCKED_MESSAGE } : body;
}
